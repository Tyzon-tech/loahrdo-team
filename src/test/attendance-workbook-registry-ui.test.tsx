import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({
  list: vi.fn(),
  trackers: vi.fn(),
  register: vi.fn(),
  load: vi.fn(),
  downloadTracker: vi.fn(),
  uploadTracker: vi.fn(),
  devices: vi.fn(),
  browser: vi.fn(),
  launch: vi.fn(),
  webdavLaunch: vi.fn(),
  revokeConnector: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => (
    <a href="/leaves/workbook-settings">{children}</a>
  ),
}));

vi.mock("@/server-functions", () => ({
  listAttendanceTrackersFn: server.trackers,
  listAttendanceWorkbookRegistryFn: server.list,
  registerAttendanceWorkbookFn: server.register,
  loadRegisteredAttendanceWorkbookFn: server.load,
  downloadAttendanceTrackerWorkbookFn: server.downloadTracker,
  uploadAttendanceTrackerWorkbookFn: server.uploadTracker,
  attendanceExcelDeviceAdminFn: server.devices,
  attendanceExcelBrowserFn: server.browser,
  createAttendanceWorkbookLaunchFn: server.launch,
  createAttendanceWebDavLaunchFn: server.webdavLaunch,
  revokeAttendanceWorkbookConnectorFn: server.revokeConnector,
}));

import { AttendanceWorkbookRegistry } from "@/components/attendance/AttendanceWorkbookRegistry";

import { AttendanceTracker } from "@/components/attendance/AttendanceTracker";

beforeEach(() => {
  server.browser.mockResolvedValue({ ok: true, data: { serverId: "server-id" } });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  window.localStorage?.clear();
  vi.restoreAllMocks();
});

function renderRegistry(settings = false) {
  if (settings && !server.devices.getMockImplementation())
    server.devices.mockResolvedValue({ ok: true, data: [] });
  return renderWithQuery(<AttendanceWorkbookRegistry settings={settings} />);
}

function renderWithQuery(component: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{component}</QueryClientProvider>);
}

function workbook(overrides: Record<string, unknown> = {}) {
  return {
    id: "workbook-id",
    group: "BASIC_ED",
    connectorLastSeenAt: null,
    connectorCreatedAt: null,
    connectors: [],
    lease: null,
    syncLog: [],
    versions: [
      {
        id: "version-id",
        filename: "staff.xlsm",
        sha256: "a".repeat(64),
        bytes: 42,
        createdAt: "2026-12-01",
      },
    ],
    ...overrides,
  };
}

function catalog(workbookValue = workbook()) {
  return {
    ok: true,
    data: [
      {
        id: "cycle",
        cycleType: "CALENDAR_YEAR",
        cycleLabel: "2028",
        startsOn: "2028-01-01",
        endsOn: "2028-12-31",
        workbooks: [workbookValue],
      },
    ],
  };
}

it("derives year options from registered cycles rather than a fixed year list", async () => {
  server.list.mockResolvedValue({
    ok: true,
    data: [
      {
        id: "cycle",
        cycleType: "ACADEMIC_CYCLE",
        cycleLabel: "2042–2043",
        startsOn: "2042-06-01",
        endsOn: "2043-05-31",
        workbooks: [],
      },
    ],
  });
  renderRegistry();

  const yearFilter = await screen.findByLabelText("Filter by start year");
  expect(yearFilter).toHaveDisplayValue("All years");
  expect(screen.getByRole("option", { name: "2042" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "2042–2043" })).toBeInTheDocument();
});

it("registers an uploaded calendar-year XLSM with a dynamically entered year", async () => {
  server.list.mockResolvedValue({ ok: true, data: [] });
  server.register.mockResolvedValue({
    ok: true,
    data: { cycleId: "cycle", workbookId: "workbook", versionId: "version", duplicate: false },
  });
  renderRegistry();

  fireEvent.click(await screen.findByRole("button", { name: "Import Excel" }));
  fireEvent.change(await screen.findByLabelText("Calendar year"), {
    target: { value: "2028" },
  });
  const fileInput = screen.getByLabelText("Original XLSM workbook (maximum 25 MiB)");
  Object.defineProperty(fileInput, "files", {
    configurable: true,
    value: [new File(["sample"], "source.xlsm")],
  });
  fireEvent.change(fileInput);
  fireEvent.submit(screen.getByRole("dialog").querySelector("form")!);

  await waitFor(() =>
    expect(server.register).toHaveBeenCalledWith({
      data: expect.objectContaining({
        cycleType: "CALENDAR_YEAR",
        cycleLabel: "2028",
        startsOn: "2028-01-01",
        endsOn: "2028-12-31",
        group: "BASIC_ED",
        filename: "source.xlsm",
        fileBase64: "c2FtcGxl",
      }),
    }),
  );
  expect(server.register).toHaveBeenCalledTimes(1);
  expect(
    await screen.findByText(/registered and retained as an immutable original/),
  ).toBeInTheDocument();
});

it("revokes a workstation from restricted settings without rendering credentials", async () => {
  server.list.mockResolvedValue(catalog());
  server.devices.mockResolvedValue({
    ok: true,
    data: [{ id: "device-id", name: "HR-PC-01", lastSeen: "2026-12-01", revokedAt: null }],
  });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  renderRegistry(true);
  expect(await screen.findByText("HR-PC-01")).toBeInTheDocument();
  expect(screen.queryByText(/ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Revoke workstation" }));
  await waitFor(() =>
    expect(server.devices).toHaveBeenCalledWith({ data: { revoke: "device-id" } }),
  );
});

it("keeps historical downloads and connector diagnostics in settings", async () => {
  server.list.mockResolvedValue(catalog());
  renderRegistry();
  expect(await screen.findByText("staff.xlsm")).toBeInTheDocument();
  expect(screen.queryByText(/SHA-256/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Download original version" })).toBeNull();
  cleanup();
  renderRegistry(true);
  expect(
    await screen.findByRole("button", { name: "Download original version" }),
  ).toBeInTheDocument();
  expect(screen.getByText(/SHA-256/)).toBeInTheDocument();
});

it("shows an actionable server error when tracker data cannot load", async () => {
  server.trackers.mockResolvedValue({
    ok: false,
    error:
      "Attendance tracker setup is incomplete. Contact an administrator to apply attendance migrations.",
  });
  renderWithQuery(<AttendanceTracker actorId="staff" />);

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Attendance tracker setup is incomplete. Contact an administrator to apply attendance migrations.",
  );
});

function tracker(editing: "available" | "in-use" | "unavailable") {
  return {
    ok: true as const,
    data: [
      {
        cycleId: "cycle",
        cycleType: "CALENDAR_YEAR" as const,
        cycleLabel: "2028",
        workbookId: "workbook-id",
        latestVersionId: "11111111-1111-4111-8111-111111111111",
        versionNumber: 2,
        group: "BASIC_ED" as const,
        filename: "staff.xlsm",
        currentUploadVerified: false,
        lastFileSyncAt: null,
        editing,
      },
    ],
  };
}

it("blocks editing while leased and does not count availability as synchronization", async () => {
  server.trackers.mockResolvedValue(tracker("in-use"));
  renderWithQuery(<AttendanceTracker actorId="staff" />);
  expect(await screen.findByText("In use")).toBeInTheDocument();
  expect(screen.getByText(/synchronization unverified/)).toBeInTheDocument();
  expect(screen.queryByText("Last successful file upload")).toBeNull();
  expect(screen.getByRole("button", { name: "Open in Microsoft Excel" })).toBeDisabled();
  expect(screen.queryByText(/SHA-256|workbook-id|workstation name|PowerShell/i)).toBeNull();
});

it("opens first-time setup with the single-file installer when clicking Open in Microsoft Excel", async () => {
  server.trackers.mockResolvedValue(tracker("unavailable"));
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  renderWithQuery(<AttendanceTracker actorId="staff" />);
  const open = await screen.findByRole("button", { name: "Open in Microsoft Excel" });
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.click(open);
  expect(await screen.findByRole("link", { name: "Download Excel Connector" })).toHaveAttribute(
    "href",
    "/downloads/LOA-Excel-Connector-Setup.exe",
  );
  expect(screen.getByRole("button", { name: "Authorize this workstation" })).toBeEnabled();
  expect(server.webdavLaunch).not.toHaveBeenCalled();
});

it("pairs once and automatically resumes opening through the signed native connector", async () => {
  server.trackers.mockResolvedValue(tracker("unavailable"));
  server.browser.mockImplementation(async ({ data }) => {
    switch (data.action) {
      case "server-identity":
        return { ok: true, data: { serverId: "server-id" } };
      case "pair":
        return {
          ok: true,
          data: { id: "ticket-id", serverId: "server-id", uri: "loa-excel://pair?ticket=test" },
        };
      case "pair-status":
        return { ok: true, data: { deviceId: "device-id" } };
      case "device-status":
        return { ok: true, data: { deviceId: "device-id", online: true } };
      case "launch":
        return { ok: true, data: { uri: "loa-excel://session?ticket=test" } };
    }
    throw new Error("Unexpected action");
  });
  const uris: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    uris.push(this.href);
  });
  renderWithQuery(<AttendanceTracker actorId="staff" />);
  const open = await screen.findByRole("button", { name: "Open in Microsoft Excel" });
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.click(open);
  expect(await screen.findByText("Workstation authorized")).toBeInTheDocument();
  await waitFor(() =>
    expect(server.browser).toHaveBeenCalledWith({
      data: {
        action: "launch",
        workbookId: "workbook-id",
        origin: window.location.origin,
        deviceId: "device-id",
      },
    }),
  );
  expect(uris).toEqual(["loa-excel://pair?ticket=test", "loa-excel://session?ticket=test"]);
  expect(server.webdavLaunch).not.toHaveBeenCalled();
  expect(await screen.findByText(/Opening in Microsoft Excel/)).toBeInTheDocument();
});

it("does not launch a revoked remembered workstation and restarts authorization instead", async () => {
  window.localStorage.setItem("loa-attendance-workstation:server-id", "revoked");
  server.trackers.mockResolvedValue(tracker("available"));
  server.browser.mockImplementation(async ({ data }) => {
    if (data.action === "server-identity") return { ok: true, data: { serverId: "server-id" } };
    if (data.action === "pair") {
      return {
        ok: true,
        data: { id: "ticket-id", serverId: "server-id", uri: "loa-excel://pair?ticket=reauth" },
      };
    }
    return { ok: true, data: { deviceId: null } };
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  renderWithQuery(<AttendanceTracker actorId="staff" />);
  await waitFor(() =>
    expect(server.browser).toHaveBeenCalledWith({
      data: { action: "device-status", id: "revoked" },
    }),
  );
  const open = screen.getByRole("button", { name: "Open in Microsoft Excel" });
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.click(open);
  await waitFor(() =>
    expect(server.browser).toHaveBeenCalledWith({
      data: { action: "pair", origin: window.location.origin },
    }),
  );
  expect(server.browser).not.toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ action: "launch" }) }),
  );
});
