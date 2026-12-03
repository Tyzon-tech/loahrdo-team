import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({
  list: vi.fn(),
  trackers: vi.fn(),
  register: vi.fn(),
  load: vi.fn(),
  devices: vi.fn(),
  browser: vi.fn(),
  launch: vi.fn(),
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
  attendanceExcelDeviceAdminFn: server.devices,
  attendanceExcelBrowserFn: server.browser,
  createAttendanceWorkbookLaunchFn: server.launch,
  revokeAttendanceWorkbookConnectorFn: server.revokeConnector,
}));

import { AttendanceWorkbookRegistry } from "@/components/attendance/AttendanceWorkbookRegistry";

import { AttendanceTracker } from "@/components/attendance/AttendanceTracker";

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

function tracker(editing: string) {
  return {
    ok: true,
    data: [
      {
        cycleId: "cycle",
        cycleType: "CALENDAR_YEAR",
        cycleLabel: "2028",
        workbookId: "workbook-id",
        group: "BASIC_ED",
        filename: "staff.xlsm",
        currentUploadVerified: false,
        lastFileSyncAt: null,
        editing,
      },
    ],
  };
}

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

it("blocks editing while leased and does not count availability as synchronization", async () => {
  server.trackers.mockResolvedValue(tracker("in-use"));
  renderWithQuery(<AttendanceTracker actorId="staff" />);
  expect(await screen.findByText("In use")).toBeInTheDocument();
  expect(screen.getByText(/synchronization unverified/)).toBeInTheDocument();
  expect(screen.queryByText("Last successful file upload")).toBeNull();
  expect(screen.getByRole("button", { name: "Open in Microsoft Excel" })).toBeDisabled();
  expect(screen.queryByText(/SHA-256|workbook-id|workstation name|PowerShell/i)).toBeNull();
});

it("opens a ready personnel workbook through the loa-excel protocol", async () => {
  server.trackers.mockResolvedValue(tracker("available"));
  server.launch.mockResolvedValue({
    ok: true,
    data: {
      token: "t".repeat(43),
      uri: `loa-excel://open?token=${"t".repeat(43)}&workbook=workbook-id`,
      expiresInSeconds: 300,
    },
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  renderWithQuery(<AttendanceTracker actorId="staff" />);

  fireEvent.click(await screen.findByRole("button", { name: "Open in Microsoft Excel" }));
  await waitFor(() =>
    expect(server.launch).toHaveBeenCalledWith({
      data: { workbookId: "workbook-id", origin: window.location.origin },
    }),
  );
  expect(click).toHaveBeenCalled();
  expect(await screen.findByText(/Launch request sent/)).toBeInTheDocument();
  click.mockRestore();
});

it("uses one paired workstation to open a tracker with no legacy connector", async () => {
  server.trackers.mockResolvedValue(tracker("unavailable"));
  server.browser.mockImplementation(async ({ data }) => {
    if (data.action === "server-identity") {
      return { ok: true, data: { serverId: "a".repeat(64) } };
    }
    if (data.action === "pair") {
      return {
        ok: true,
        data: {
          id: "pair",
          serverId: "a".repeat(64),
          uri: "loa-excel://pair?ticket=disposable&origin=http%3A%2F%2Flocalhost%3A8080",
        },
      };
    }
    if (data.action === "pair-status" || data.action === "device-status") {
      return { ok: true, data: { deviceId: "device", online: true } };
    }
    return { ok: true, data: { uri: "loa-excel://session?ticket=disposable" } };
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  renderWithQuery(<AttendanceTracker actorId="staff" />);

  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Authorize this workstation" })).toBeEnabled(),
  );
  fireEvent.click(screen.getByRole("button", { name: "Authorize this workstation" }));
  expect(await screen.findByText("Workstation authorized")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Open in Microsoft Excel" }));
  await waitFor(() =>
    expect(server.browser).toHaveBeenCalledWith({
      data: {
        action: "launch",
        deviceId: "device",
        workbookId: "workbook-id",
        origin: window.location.origin,
      },
    }),
  );
  expect(server.launch).not.toHaveBeenCalled();
  expect(await screen.findByText(/Launch request sent/)).toBeInTheDocument();
  expect(click).toHaveBeenCalledTimes(2);
});
