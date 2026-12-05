import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RowDataPacket } from "mysql2/promise";
import { all, run, getPool } from "@/server/db";
import { viewer } from "@/server/auth";
import { hrdoViewer } from "@/server/hrdo/auth";
import {
  getMyAttendance,
  getAttendanceAdmin,
  ingestSheetsSnapshot,
  submitAttendanceClaim,
  approveAttendanceClaim,
  respondToAttendanceIncident,
} from "@/server/attendance";
import { handleSheetsSync } from "@/server/attendance-webhook";
import { recordWorkbookSyncAuditEvent } from "@/server/attendance-workbook-sync-audit";
import {
  consumeAttendanceWorkbookLaunch,
  createAttendanceWorkbookLaunch,
  downloadAttendanceWorkbookConnectorVersion,
  getAttendanceWorkbookConnectorState,
  issueAttendanceWorkbookConnector,
  listAttendanceWorkbookRegistry,
  listAttendanceTrackers,
  loadRegisteredAttendanceWorkbook,
  manageAttendanceWorkbookLease,
  registerAttendanceWorkbook,
  revokeAttendanceWorkbookConnector,
  syncAttendanceWorkbookConnector,
} from "@/server/attendance-workbook-registry";
import { markAttendanceNotificationRead } from "@/server/late-absences";
import { incidentResponseSchema } from "@/lib/attendance";
import type { Viewer } from "@/lib/types";
import type { HrdoViewer } from "@/lib/hrdo";

vi.mock("@/server/auth", () => ({ viewer: vi.fn() }));
vi.mock("@/server/hrdo/auth", () => ({ hrdoViewer: vi.fn() }));
// Business-operation fixtures supply a verified attendance session. Real cookie
// separation and account provisioning are exercised in attendance-auth.integration.
vi.mock("@/server/attendance-auth", () => {
  const current = async () => {
    const main = await viewer();
    if (main)
      return {
        ...main,
        accountRole: main.role,
        hrdoUserId: null,
        canChangePassword: true,
        role: main.isSuperAdmin ? "SUPER_ADMIN" : "EMPLOYEE",
      };
    const h = await hrdoViewer();
    if (!h || h.isExternal)
      throw new Error(
        "Only HRDO administrators can manage attendance; sign in with an institutional account.",
      );
    return {
      ...h,
      accountRole: "requisitioner",
      hrdoUserId: h.id,
      isInternalHrdoStaff: h.role === "hrdo_staff" && !h.mustChangePassword,
      canChangePassword: true,
      needsProfileCompletion: false,
      role: h.role === "hrdo_admin" ? "HRDO_ADMIN" : "EMPLOYEE",
    };
  };
  return { requireAttendanceSession: current, attendanceViewer: current };
});
// Laragon's disposable local test DB may use the default empty root password;
// production keeps its existing nonempty-password requirement.
vi.mock("@/server/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/env")>();
  return {
    ...actual,
    serverEnv: (key: string) =>
      key === "DB_PASSWORD" ? (process.env["DB_PASSWORD"] ?? "") : actual.serverEnv(key),
  };
});
const safe =
  process.env["ATTENDANCE_TEST_DB_SAFE"] === "1" &&
  /^loa_attendance_test_[a-f0-9]{16}$/.test(process.env["DB_NAME"] ?? "");
const employee: Viewer = {
  id: randomUUID(),
  name: "Carl Christian Concepcion",
  email: "carl.concepcion@lyceumalabang.edu.ph",
  role: "requisitioner",
  department: "College",
  isSuperAdmin: false,
  mustChangePassword: false,
  needsProfileCompletion: false,
};
const other: Viewer = {
  ...employee,
  id: randomUUID(),
  name: "Lariza G Concepcion",
  email: "lariza.concepcion@lyceumalabang.edu.ph",
};
const superAdmin: Viewer = {
  ...employee,
  id: randomUUID(),
  role: "admin",
  email: "super@lyceumalabang.edu.ph",
  isSuperAdmin: true,
};
const hr: HrdoViewer = {
  id: randomUUID(),
  name: "HR Allysa",
  email: "allysa@lyceumalabang.edu.ph",
  role: "hrdo_admin",
  department: "HRDO",
  mustChangePassword: false,
  isExternal: false,
};
const spreadsheetId = "test_non_teaching_spreadsheet_123456789";
let sequence = 0;

it("retains the incident-response validation contract", () => {
  const valid = {
    incidentId: randomUUID(),
    revision: 1,
    explanation: " Reviewed ",
  };
  expect(incidentResponseSchema.parse(valid)).toEqual({
    ...valid,
    explanation: "Reviewed",
  });
  expect(
    incidentResponseSchema.safeParse({
      ...valid,
      revision: 0,
    }).success,
  ).toBe(false);
  expect(
    incidentResponseSchema.safeParse({
      ...valid,
      explanation: "no",
    }).success,
  ).toBe(false);
});

function snapshot(names = ["CONCEPCION, CARL CHRISTIAN", "CONCEPCION, LARIZA G."]) {
  const values = Array.from({ length: 7 + names.length }, () => Array<string>(395).fill(""));
  values[0]![0] = "11";
  values[1]![0] = "2026";
  values[2]!.fill("true", 1, 373);
  for (const [i, name] of names.entries()) {
    const row = values[7 + i]!;
    row[0] = name;
    row[1] = "L";
    row[32] = "HE";
    row[373] = "1";
    row[374] = "1.5";
    row[379] = "0";
    row[386] = "4.5";
    row[387] = "5";
    row[388] = "5";
  }
  return {
    snapshotId: randomUUID(),
    departmentGroup: "NON_TEACHING" as const,
    spreadsheetId,
    sheetName: "STAFF" as const,
    capturedAt: new Date(Date.now() - 86400000 + sequence++ * 1000).toISOString(),
    values,
  };
}
async function workbookBytes(marker: string) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  zip.file("xl/workbook.xml", "<workbook/>");
  zip.file("xl/_rels/workbook.xml.rels", "<Relationships/>");
  zip.file("xl/vbaProject.bin", marker);
  return zip.generateAsync({ type: "nodebuffer" });
}
function claim() {
  return submitAttendanceClaim({
    firstName: "Carl Christian",
    middleInitial: "",
    lastName: "Concepcion",
    departmentGroup: "NON_TEACHING",
  });
}
async function approveFirst() {
  vi.mocked(viewer).mockResolvedValue(employee);
  await claim();
  vi.mocked(viewer).mockResolvedValue(null);
  vi.mocked(hrdoViewer).mockResolvedValue(hr);
  const panel = await getAttendanceAdmin();
  const pending = panel.claims.find((c) => c.email === employee.email)!;
  await approveAttendanceClaim({ claimId: pending.id, profileId: pending.candidates[0]!.id });
  vi.mocked(viewer).mockResolvedValue(employee);
  vi.mocked(hrdoViewer).mockResolvedValue(null);
}

describe.skipIf(!safe)("attendance acceptance against isolated MySQL", () => {
  beforeEach(async () => {
    vi.mocked(viewer).mockResolvedValue(employee);
    vi.mocked(hrdoViewer).mockResolvedValue(null);
    for (const table of [
      "attendance_incident_responses",
      "attendance_notifications",
      "attendance_workbook_launch_tokens",
      "attendance_workbook_leases",
      "attendance_workbook_connector_operations",
      "attendance_workbook_connectors",
      "attendance_workbook_versions",
      "attendance_workbook_registry",
      "attendance_workbook_cycles",
      "attendance_workbook_sync_audit_events",
      "attendance_profile_claims",
      "attendance_leave_incidents",
      "attendance_workday_calendars",
      "hr_sheet_profiles",
      "sync_audit_logs",
      "sheet_sources",
      "users",
      "hrdo_users",
    ]) {
      await run(`DELETE FROM ${table}`);
    }
    for (const user of [
      employee,
      other,
      superAdmin,
      { ...employee, id: hr.id, email: hr.email, name: hr.name },
    ])
      await run(
        "INSERT INTO users (id, name, email, password_hash, role, is_super_admin) VALUES (?, ?, ?, 'test', ?, ?)",
        [user.id, user.name, user.email, user.role, Number(user.isSuperAdmin)],
      );
    await run(
      "INSERT INTO hrdo_users (id, name, email, password_hash, role) VALUES (?, ?, ?, 'test', 'hrdo_admin')",
      [hr.id, hr.name, hr.email],
    );
    await run(
      "INSERT INTO sheet_sources (id, staff_group, spreadsheet_id) VALUES (?, 'NON_TEACHING', ?)",
      [randomUUID(), spreadsheetId],
    );
  });
  afterAll(async () => {
    await (await getPool()).end();
  });

  it("persists workbook sync audit events idempotently without writing attendance rows", async () => {
    const event = {
      operationId: randomUUID(),
      eventKey: "plan:baseline",
      group: "BASIC_ED" as const,
      actorId: superAdmin.id,
      sourceVersion: "a".repeat(64),
      payloadHash: "b".repeat(64),
      eventType: "BLOCKED" as const,
      rowsSeen: 1,
      changesDetected: 0,
      details: { blockers: ["HR_CALENDAR_VALIDATION_REQUIRED"] },
      message: "HR_CALENDAR_VALIDATION_REQUIRED",
    };

    await expect(recordWorkbookSyncAuditEvent(event)).resolves.toEqual({ duplicate: false });
    await expect(recordWorkbookSyncAuditEvent(event)).resolves.toEqual({ duplicate: true });
    await expect(
      recordWorkbookSyncAuditEvent({ ...event, message: "different event" }),
    ).rejects.toThrow("already used for different event contents");
    const stored = await all<Array<RowDataPacket & { event_type: string; details: unknown }>>(
      "SELECT event_type, details FROM attendance_workbook_sync_audit_events WHERE operation_id = ?",
      [event.operationId],
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]!.event_type).toBe("BLOCKED");
    expect(JSON.stringify(stored[0]!.details)).toContain("HR_CALENDAR_VALIDATION_REQUIRED");
    expect(await all("SELECT id FROM hr_sheet_profiles")).toHaveLength(0);
    expect(await all("SELECT id FROM attendance_leave_incidents")).toHaveLength(0);
  });

  it("registers future calendar and academic cycles with immutable historical XLSM versions", async () => {
    vi.mocked(viewer).mockResolvedValue(superAdmin);
    const root = await mkdtemp(path.join(os.tmpdir(), "attendance-registry-"));
    vi.stubEnv("ATTENDANCE_WORKBOOK_DIR", root);
    try {
      const original = await workbookBytes("original");
      const first = {
        cycleType: "CALENDAR_YEAR",
        cycleLabel: "2028",
        startsOn: "2028-01-01",
        endsOn: "2028-12-31",
        group: "BASIC_ED",
        filename: "calendar.xlsm",
        fileBase64: original.toString("base64"),
      };
      const initial = await registerAttendanceWorkbook(first);
      vi.mocked(viewer).mockResolvedValue(null);
      vi.mocked(hrdoViewer).mockResolvedValue({ ...hr, role: "hrdo_staff" });
      const [tracker] = await listAttendanceTrackers();
      expect(tracker).toEqual({
        cycleId: initial.cycleId,
        cycleLabel: "2028",
        cycleType: "CALENDAR_YEAR",
        workbookId: initial.workbookId,
        latestVersionId: initial.versionId,
        versionNumber: 1,
        group: "BASIC_ED",
        filename: "calendar.xlsm",
        currentUploadVerified: false,
        lastFileSyncAt: expect.any(String),
        editing: "unavailable",
      });
      await expect(listAttendanceWorkbookRegistry()).rejects.toThrow("Only HRDO administrators");
      await expect(registerAttendanceWorkbook(first)).rejects.toThrow("Only HRDO administrators");
      await expect(
        loadRegisteredAttendanceWorkbook({ versionId: initial.versionId }),
      ).rejects.toThrow("Only HRDO administrators");
      await expect(
        issueAttendanceWorkbookConnector({ workbookId: initial.workbookId }),
      ).rejects.toThrow("Only HRDO administrators");
      vi.mocked(viewer).mockResolvedValue(employee);
      await expect(listAttendanceTrackers()).rejects.toThrow("Only authorized HRDO personnel");
      await expect(
        createAttendanceWorkbookLaunch({
          workbookId: initial.workbookId,
          origin: "http://127.0.0.1:8081",
        }),
      ).rejects.toThrow("Only authorized HRDO personnel");
      vi.mocked(viewer).mockResolvedValue(superAdmin);
      await expect(registerAttendanceWorkbook(first)).resolves.toMatchObject({
        versionId: initial.versionId,
        duplicate: true,
      });

      const candidates = [
        await workbookBytes("concurrent-edit-a"),
        await workbookBytes("concurrent-edit-b"),
      ];
      const attempts = await Promise.allSettled(
        candidates.map(async (candidate) => ({
          candidate,
          result: await registerAttendanceWorkbook({
            ...first,
            expectedVersionId: initial.versionId,
            fileBase64: candidate.toString("base64"),
          }),
        })),
      );
      const winner = attempts.find((attempt) => attempt.status === "fulfilled");
      const conflict = attempts.find((attempt) => attempt.status === "rejected");
      expect(winner?.status).toBe("fulfilled");
      expect(conflict?.status).toBe("rejected");
      if (winner?.status !== "fulfilled" || conflict?.status !== "rejected") {
        throw new Error("The workbook version lock did not resolve a concurrent update.");
      }
      expect(conflict.reason).toMatchObject({
        message: expect.stringContaining("changed since the Desktop copy was opened"),
      });
      const { result: next, candidate: committedBytes } = winner.value;
      await expect(
        registerAttendanceWorkbook({
          ...first,
          expectedVersionId: initial.versionId,
          fileBase64: (await workbookBytes("stale-conflicting-edit")).toString("base64"),
        }),
      ).rejects.toThrow("changed since the Desktop copy was opened");
      await expect(
        registerAttendanceWorkbook({
          ...first,
          expectedVersionId: initial.versionId,
          fileBase64: committedBytes.toString("base64"),
        }),
      ).resolves.toMatchObject({ versionId: next.versionId, duplicate: true });
      for (const group of ["COLLEGE", "NON_TEACHING"] as const) {
        await registerAttendanceWorkbook({ ...first, group });
      }
      await registerAttendanceWorkbook({
        cycleType: "ACADEMIC_CYCLE",
        cycleLabel: "2042–2043",
        startsOn: "2042-06-01",
        endsOn: "2043-05-31",
        group: "COLLEGE",
        filename: "academic.xlsm",
        fileBase64: committedBytes.toString("base64"),
      });

      const nonTeaching = catalogCycleWorkbookId(
        await listAttendanceWorkbookRegistry(),
        "2028",
        "NON_TEACHING",
      );
      const enrollment = await issueAttendanceWorkbookConnector({ workbookId: nonTeaching.id });
      const connectorState = await getAttendanceWorkbookConnectorState(enrollment.token);
      expect(connectorState).toMatchObject({
        workbookId: nonTeaching.id,
        versionId: enrollment.versionId,
        sha256: enrollment.sha256,
      });
      const connectedEdit = await workbookBytes("desktop-edited");
      const connectorRequest = {
        operationId: randomUUID(),
        baseVersionId: enrollment.versionId,
        fileBase64: connectedEdit.toString("base64"),
      };
      const connectorSaved = await syncAttendanceWorkbookConnector(
        enrollment.token,
        connectorRequest,
      );
      expect(
        (
          await downloadAttendanceWorkbookConnectorVersion(
            enrollment.token,
            connectorSaved.versionId,
          )
        ).bytes,
      ).toEqual(connectedEdit);
      await expect(
        downloadAttendanceWorkbookConnectorVersion(enrollment.token, initial.versionId),
      ).rejects.toThrow("not found for this connector");
      await expect(
        downloadAttendanceWorkbookConnectorVersion("x".repeat(43), connectorSaved.versionId),
      ).rejects.toThrow("invalid, revoked, or no longer authorized");
      const [connectorAudit] = await all<Array<RowDataPacket & { event_type: string }>>(
        "SELECT event_type FROM attendance_workbook_sync_audit_events WHERE operation_id=?",
        [connectorRequest.operationId],
      );
      expect(connectorAudit?.event_type).toBe("BLOCKED");
      const synced = (await listAttendanceTrackers()).find(
        (row) => row.workbookId === nonTeaching.id,
      );
      expect(synced).toMatchObject({
        currentUploadVerified: true,
        lastFileSyncAt: expect.any(String),
      });
      await expect(
        syncAttendanceWorkbookConnector(enrollment.token, connectorRequest),
      ).resolves.toMatchObject({ ...connectorSaved, duplicate: true });
      await expect(
        syncAttendanceWorkbookConnector(enrollment.token, {
          ...connectorRequest,
          fileBase64: (await workbookBytes("different-replay")).toString("base64"),
        }),
      ).rejects.toThrow("reused for different workbook contents");
      await expect(
        syncAttendanceWorkbookConnector(enrollment.token, {
          ...connectorRequest,
          operationId: randomUUID(),
          fileBase64: (await workbookBytes("stale-offline-edit")).toString("base64"),
        }),
      ).rejects.toThrow("Connector conflict");
      const refreshedConnectorState = await getAttendanceWorkbookConnectorState(enrollment.token);
      expect(refreshedConnectorState.versionId).toBe(connectorSaved.versionId);

      const revokedEnrollment = await issueAttendanceWorkbookConnector({
        workbookId: nonTeaching.id,
      });
      await expect(getAttendanceWorkbookConnectorState(enrollment.token)).rejects.toThrow(
        "invalid, revoked, or no longer authorized",
      );
      await expect(
        downloadAttendanceWorkbookConnectorVersion(enrollment.token, connectorSaved.versionId),
      ).rejects.toThrow("invalid, revoked, or no longer authorized");
      expect(await getAttendanceWorkbookConnectorState(revokedEnrollment.token)).toMatchObject({
        workbookId: nonTeaching.id,
      });

      const catalog = await listAttendanceWorkbookRegistry();
      const yearCycle = catalog.find((cycle) => cycle.cycleLabel === "2028")!;
      expect(yearCycle.workbooks.map((book) => book.group).sort()).toEqual([
        "BASIC_ED",
        "COLLEGE",
        "NON_TEACHING",
      ]);
      const basic = yearCycle.workbooks.find((book) => book.group === "BASIC_ED")!;
      expect(basic.versions.map((version) => version.id)).toEqual([
        next.versionId,
        initial.versionId,
      ]);
      expect(catalog.some((cycle) => cycle.cycleLabel === "2042–2043")).toBe(true);

      await expect(
        loadRegisteredAttendanceWorkbook({ versionId: initial.versionId }),
      ).resolves.toMatchObject({ filename: "calendar.xlsm", base64: original.toString("base64") });
      await expect(
        loadRegisteredAttendanceWorkbook({ versionId: next.versionId }),
      ).resolves.toMatchObject({ base64: committedBytes.toString("base64") });
      expect(await all("SELECT id FROM hr_sheet_profiles")).toHaveLength(0);
      expect(await all("SELECT id FROM attendance_leave_incidents")).toHaveLength(0);
      expect(await all("SELECT id FROM leave_requests")).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  function catalogCycleWorkbookId(
    cycles: Awaited<ReturnType<typeof listAttendanceWorkbookRegistry>>,
    label: string,
    group: "BASIC_ED" | "COLLEGE" | "NON_TEACHING",
  ) {
    const workbook = cycles
      .find((cycle) => cycle.cycleLabel === label)
      ?.workbooks.find((entry) => entry.group === group);
    if (!workbook) throw new Error(`Missing registered test workbook for ${label}/${group}.`);
    return workbook;
  }

  it("issues independent workstation credentials, single-use launch links, and editing leases", async () => {
    vi.mocked(viewer).mockResolvedValue(superAdmin);
    const root = await mkdtemp(path.join(os.tmpdir(), "attendance-launch-"));
    vi.stubEnv("ATTENDANCE_WORKBOOK_DIR", root);
    try {
      const bytes = await workbookBytes("launch-test");
      await registerAttendanceWorkbook({
        cycleType: "CALENDAR_YEAR",
        cycleLabel: "2031",
        startsOn: "2031-01-01",
        endsOn: "2031-12-31",
        group: "BASIC_ED",
        filename: "launch.xlsm",
        fileBase64: bytes.toString("base64"),
      });
      const catalog = await listAttendanceWorkbookRegistry();
      const workbook = catalog
        .find((cycle) => cycle.cycleLabel === "2031")
        ?.workbooks.find((entry) => entry.group === "BASIC_ED");
      if (!workbook) throw new Error("Missing launch-test workbook.");

      const first = await issueAttendanceWorkbookConnector({
        workbookId: workbook.id,
        workstationName: "HR-PC-01",
      });
      const second = await issueAttendanceWorkbookConnector({
        workbookId: workbook.id,
        workstationName: "HR-PC-02",
      });
      await expect(getAttendanceWorkbookConnectorState(first.token)).resolves.toMatchObject({
        workbookId: workbook.id,
        workstationName: "HR-PC-01",
      });
      await expect(getAttendanceWorkbookConnectorState(second.token)).resolves.toMatchObject({
        workbookId: workbook.id,
        workstationName: "HR-PC-02",
      });

      await run(
        "INSERT INTO hrdo_users (id,name,email,password_hash,role) VALUES (?, ?, ?, 'test', 'hrdo_staff')",
        [other.id, other.name, other.email],
      );
      vi.mocked(viewer).mockResolvedValue(null);
      vi.mocked(hrdoViewer).mockResolvedValue({ ...hr, ...other, role: "hrdo_staff" });
      expect((await listAttendanceTrackers())[0]).toMatchObject({
        editing: "available",
        currentUploadVerified: false,
        lastFileSyncAt: expect.any(String),
      });
      const launch = await createAttendanceWorkbookLaunch({
        workbookId: workbook.id,
        origin: "https://hr.example.edu.ph",
      });
      await expect(
        consumeAttendanceWorkbookLaunch(first.token, {
          token: launch.token,
          origin: "https://hr.example.edu.ph",
        }),
      ).resolves.toMatchObject({ workbookId: workbook.id, versionId: first.versionId });
      const revokedStaffLaunch = await createAttendanceWorkbookLaunch({
        workbookId: workbook.id,
        origin: "https://hr.example.edu.ph",
      });
      await run("UPDATE hrdo_users SET is_external=1 WHERE id=?", [other.id]);
      await expect(
        consumeAttendanceWorkbookLaunch(first.token, {
          token: revokedStaffLaunch.token,
          origin: "https://hr.example.edu.ph",
        }),
      ).rejects.toThrow("invalid, expired, or already used");
      vi.mocked(viewer).mockResolvedValue(superAdmin);
      await expect(
        consumeAttendanceWorkbookLaunch(first.token, {
          token: launch.token,
          origin: "https://hr.example.edu.ph",
        }),
      ).rejects.toThrow("invalid, expired, or already used");
      await expect(
        consumeAttendanceWorkbookLaunch(second.token, {
          token: launch.token,
          origin: "https://other.example.edu.ph",
        }),
      ).rejects.toThrow("invalid, expired, or already used");

      const lease = await manageAttendanceWorkbookLease(first.token, { action: "acquire" });
      expect((await listAttendanceTrackers())[0]?.editing).toBe("in-use");
      await expect(
        manageAttendanceWorkbookLease(second.token, { action: "acquire" }),
      ).rejects.toThrow("Workbook is in use by HR-PC-01");
      await expect(
        manageAttendanceWorkbookLease(first.token, {
          action: "renew",
          leaseId: lease.leaseId,
        }),
      ).resolves.toMatchObject({ leaseId: lease.leaseId, released: false });
      await expect(
        manageAttendanceWorkbookLease(first.token, {
          action: "release",
          leaseId: lease.leaseId,
        }),
      ).resolves.toMatchObject({ released: true });
      const secondLease = await manageAttendanceWorkbookLease(second.token, { action: "acquire" });
      expect(secondLease.leaseId).not.toBe(lease.leaseId);

      await revokeAttendanceWorkbookConnector({ connectorId: first.connectorId });
      await expect(getAttendanceWorkbookConnectorState(first.token)).rejects.toThrow(
        "invalid, revoked, or no longer authorized",
      );
      await expect(getAttendanceWorkbookConnectorState(second.token)).resolves.toMatchObject({
        workbookId: workbook.id,
      });
      const catalogAfter = await listAttendanceWorkbookRegistry();
      const active = catalogAfter
        .find((cycle) => cycle.cycleLabel === "2031")
        ?.workbooks.find((entry) => entry.group === "BASIC_ED");
      expect(active?.connectors).toEqual([
        expect.objectContaining({ workstationName: "HR-PC-02" }),
      ]);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("restricts registry listing, registration, and historical downloads to HR administrators", async () => {
    vi.mocked(viewer).mockResolvedValue(employee);
    await expect(listAttendanceWorkbookRegistry()).rejects.toThrow("Only HRDO administrators");
    await expect(registerAttendanceWorkbook({})).rejects.toThrow("Only HRDO administrators");
    await expect(loadRegisteredAttendanceWorkbook({ versionId: randomUUID() })).rejects.toThrow(
      "Only HRDO administrators",
    );
  });

  it("ingests all rows before accounts are claimed, then links only the exact given name", async () => {
    const result = await ingestSheetsSnapshot(snapshot());
    expect(result.rowsSeen).toBe(2);
    expect((await getMyAttendance()).profile).toBeNull();
    expect((await getMyAttendance()).logs).toEqual([]);
    await approveFirst();
    const mine = await getMyAttendance();
    expect(mine.profile?.fullName).toBe("CONCEPCION, CARL CHRISTIAN");
    expect(mine.profile?.remainingEl).toBe(4.5);
    expect(mine.logs.map((i) => [i.date, i.code, i.days])).toEqual([
      ["2026-02-01", "HE", 0.5],
      ["2026-01-01", "LATE", 0],
    ]);
    expect(mine.notifications).toHaveLength(1);
    vi.mocked(viewer).mockResolvedValue(other);
    expect((await getMyAttendance()).profile).toBeNull();
    expect((await getMyAttendance()).logs).toHaveLength(0);
  });

  it("mirrors every tracker date in the calendar year and retires entries removed from the sheet", async () => {
    const initial = snapshot();
    initial.values[7]![370] = "";
    initial.values[7]![371] = "";
    initial.values[7]![372] = "";
    await ingestSheetsSnapshot(initial);
    const profiles = await all<Array<RowDataPacket & { id: string }>>(
      "SELECT id FROM hr_sheet_profiles WHERE sheet_row_number=8",
    );
    await run(
      `INSERT INTO attendance_leave_incidents
       (id,profile_id,incident_date,code,leave_type,credited_days,synced_at)
       VALUES
         (?,?,'2026-12-29','V','Vacation',1,NOW()),
         (?,?,'2026-12-30','ABSENT','Unexcused Absence',0,NOW()),
         (?,?,'2026-12-31','ABSENT','Unexcused Absence',0,NOW())`,
      [randomUUID(), profiles[0]!.id, randomUUID(), profiles[0]!.id, randomUUID(), profiles[0]!.id],
    );
    await approveFirst();

    const updated = snapshot();
    updated.values[7]![369] = "L";
    updated.values[7]![370] = "V";
    updated.values[7]![371] = "";
    updated.values[7]![372] = "V";
    await ingestSheetsSnapshot(updated);

    const future = await all<
      Array<RowDataPacket & { incident_date: string; code: string; is_active: number }>
    >(
      `SELECT incident_date,code,is_active FROM attendance_leave_incidents
       WHERE profile_id=? AND incident_date BETWEEN '2026-12-28' AND '2026-12-31'
       ORDER BY incident_date`,
      [profiles[0]!.id],
    );
    expect(future).toEqual([
      { incident_date: "2026-12-28", code: "LATE", is_active: 1 },
      { incident_date: "2026-12-29", code: "V", is_active: 1 },
      { incident_date: "2026-12-30", code: "ABSENT", is_active: 0 },
      { incident_date: "2026-12-31", code: "V", is_active: 1 },
    ]);
    const mine = await getMyAttendance();
    const futureLog = mine.logs.find((log) => log.date === "2026-12-28")!;
    expect(mine.logs.some((log) => ["2026-12-29", "2026-12-31"].includes(log.date))).toBe(true);
    expect(mine.logs.some((log) => log.date === "2026-12-30")).toBe(false);
    expect(futureLog).toMatchObject({ code: "LATE" });
    await expect(
      respondToAttendanceIncident({
        incidentId: futureLog.id,
        revision: futureLog.revision,
        explanation: "Please review this date.",
      }),
    ).resolves.toMatchObject({ ok: true });
    const audit = await all<Array<RowDataPacket & { message: string | null }>>(
      "SELECT message FROM sync_audit_logs WHERE id=?",
      [updated.snapshotId],
    );
    expect(audit[0]!.message).toBeNull();
  });

  it("does not show stored history outside the current tracker cycle", async () => {
    await ingestSheetsSnapshot(snapshot());
    await approveFirst();
    const profiles = await all<Array<RowDataPacket & { id: string }>>(
      "SELECT id FROM hr_sheet_profiles WHERE sheet_row_number=8",
    );
    await run(
      `INSERT INTO attendance_leave_incidents
       (id,profile_id,incident_date,code,leave_type,credited_days,synced_at)
       VALUES (?,?,'2025-12-31','V','Vacation',1,NOW())`,
      [randomUUID(), profiles[0]!.id],
    );

    expect((await getMyAttendance()).logs.map((log) => log.date)).not.toContain("2025-12-31");
  });

  it("retires records outside the tracker year on sync while preserving them in storage", async () => {
    await ingestSheetsSnapshot(snapshot());
    await approveFirst();
    const profiles = await all<Array<RowDataPacket & { id: string }>>(
      "SELECT id FROM hr_sheet_profiles WHERE sheet_row_number=8",
    );
    await run(
      `INSERT INTO attendance_leave_incidents
       (id,profile_id,incident_date,code,leave_type,credited_days,synced_at)
       VALUES
         (?,?,'2025-12-31','V','Vacation',1,NOW()),
         (?,?,'2027-04-13','E','Emergency',1,NOW()),
         (?,?,'2027-04-14','E','Emergency',1,NOW())`,
      [randomUUID(), profiles[0]!.id, randomUUID(), profiles[0]!.id, randomUUID(), profiles[0]!.id],
    );

    const beforeSync = (await getMyAttendance()).logs.map((log) => log.date);
    expect(beforeSync).not.toContain("2025-12-31");
    expect(beforeSync).not.toContain("2027-04-13");
    expect(beforeSync).not.toContain("2027-04-14");

    await ingestSheetsSnapshot(snapshot());

    const history = (await getMyAttendance()).logs.map((log) => log.date);
    expect(history).not.toContain("2025-12-31");
    expect(history).not.toContain("2027-04-13");
    expect(history).not.toContain("2027-04-14");
    const retained = await all<Array<RowDataPacket & { incident_date: string; is_active: number }>>(
      `SELECT DATE_FORMAT(incident_date,'%Y-%m-%d') AS incident_date,is_active
       FROM attendance_leave_incidents WHERE profile_id=?
         AND incident_date IN ('2025-12-31','2027-04-13','2027-04-14')
       ORDER BY incident_date`,
      [profiles[0]!.id],
    );
    expect(retained.map((row) => [row.incident_date, row.is_active])).toEqual([
      ["2025-12-31", 0],
      ["2027-04-13", 0],
      ["2027-04-14", 0],
    ]);
  });

  it("updates every credit summary without changing unchanged attendance incidents", async () => {
    await ingestSheetsSnapshot(snapshot());
    await approveFirst();
    const before = await getMyAttendance();
    const edited = snapshot();
    edited.values[7]![373] = "2.5";
    edited.values[7]![374] = "8";
    edited.values[7]![379] = "1";
    edited.values[7]![386] = "9.5";
    edited.values[7]![387] = "3.5";
    edited.values[7]![388] = "4";
    await ingestSheetsSnapshot(edited);
    const after = await getMyAttendance();
    expect(after.profile).toMatchObject({
      leavesThisMonth: 2.5,
      leavesThisYear: 0,
      remainingEl: 9.5,
      remainingSl: 3.5,
      remainingVl: 4,
      remainingBl: 0,
    });
    expect(after.logs).toEqual(before.logs);
  });

  it("requires explicit HRDO selection for identical duplicate rows", async () => {
    await ingestSheetsSnapshot(
      snapshot(["CONCEPCION, CARL CHRISTIAN", "CONCEPCION, CARL CHRISTIAN"]),
    );
    expect(await claim()).toEqual({ status: "DUPLICATE_REVIEW_REQUIRED" });
    vi.mocked(viewer).mockResolvedValue(superAdmin);
    const pending = (await getAttendanceAdmin()).claims[0]!;
    expect(pending.candidates.map((p) => p.row)).toEqual([8, 9]);
    await approveAttendanceClaim({ claimId: pending.id, profileId: pending.candidates[1]!.id });
    const links = await all(
      "SELECT sheet_row_number FROM hr_sheet_profiles WHERE claimed_by_user_id = ?",
      [employee.id],
    );
    expect(links[0]!["sheet_row_number"]).toBe(9);
    await approveAttendanceClaim({ claimId: pending.id, profileId: pending.candidates[1]!.id });
    expect(
      await all("SELECT id FROM attendance_notifications WHERE user_id = ?", [employee.id]),
    ).toHaveLength(1);
  });

  it("rejects approving a different person with the same surname", async () => {
    await ingestSheetsSnapshot(snapshot());
    await claim();
    const wrong = await all("SELECT id FROM hr_sheet_profiles WHERE sheet_row_number = 9");
    const claims = await all("SELECT id FROM attendance_profile_claims");
    vi.mocked(viewer).mockResolvedValue(superAdmin);
    await expect(
      approveAttendanceClaim({ claimId: claims[0]!["id"], profileId: wrong[0]!["id"] }),
    ).rejects.toThrow("matching this claim");
    expect(
      await all("SELECT id FROM hr_sheet_profiles WHERE claimed_by_user_id IS NOT NULL"),
    ).toHaveLength(0);
  });

  it("does not expose candidate names or balances in a claim response", async () => {
    await ingestSheetsSnapshot(snapshot());
    expect(await claim()).toEqual({ status: "PENDING_REVIEW" });
    expect((await getMyAttendance()).claim).toEqual({
      status: "PENDING_REVIEW",
      firstName: "Carl Christian",
      middleInitial: "",
      lastName: "Concepcion",
      departmentGroup: "NON_TEACHING",
    });
    await expect(
      submitAttendanceClaim({
        firstName: "Carl Christian",
        lastName: "Concepcion",
        middleInitial: "",
        departmentGroup: "NON_TEACHING",
        profileId: randomUUID(),
      }),
    ).rejects.toThrow();
  });

  it("keeps a no-match claim for HRDO without binding a partial given name", async () => {
    await ingestSheetsSnapshot(snapshot());
    expect(
      await submitAttendanceClaim({
        firstName: "Carl",
        middleInitial: "",
        lastName: "Concepcion",
        departmentGroup: "NON_TEACHING",
      }),
    ).toEqual({ status: "NO_MATCH_REVIEW_REQUIRED" });
    expect((await getMyAttendance()).profile).toBeNull();
  });

  it("serializes simultaneous claim approvals so a row cannot be claimed twice", async () => {
    await ingestSheetsSnapshot(snapshot());
    await claim();
    vi.mocked(viewer).mockResolvedValue(other);
    await claim();
    vi.mocked(viewer).mockResolvedValue(superAdmin);
    const claims = (await getAttendanceAdmin()).claims;
    const profileId = claims[0]!.candidates[0]!.id;
    const results = await Promise.allSettled(
      claims.map((c) => approveAttendanceClaim({ claimId: c.id, profileId })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(
      await all("SELECT id FROM hr_sheet_profiles WHERE claimed_by_user_id IS NOT NULL"),
    ).toHaveLength(1);
  });

  it("deduplicates retries and identical resyncs without clearing acknowledgment", async () => {
    const payload = snapshot();
    await ingestSheetsSnapshot(payload);
    await approveFirst();
    const late = (await getMyAttendance()).logs.find((i) => i.code === "LATE")!;
    await respondToAttendanceIncident({
      incidentId: late.id,
      revision: late.revision,
      explanation: "Traffic delay at the gate.",
    });
    expect((await ingestSheetsSnapshot(payload)).duplicate).toBe(true);
    await ingestSheetsSnapshot(snapshot());
    const current = (await getMyAttendance()).logs.find((i) => i.id === late.id)!;
    expect(current.acknowledgedAt).toBeTruthy();
    expect(current.explanation).toContain("Traffic");
    expect((await getMyAttendance()).notifications).toHaveLength(1);
  });

  it("rejects another employee's incident ID and forged profile identity", async () => {
    await ingestSheetsSnapshot(snapshot());
    await approveFirst();
    const late = (await getMyAttendance()).logs.find((i) => i.code === "LATE")!;
    vi.mocked(viewer).mockResolvedValue(other);
    await expect(
      respondToAttendanceIncident({ incidentId: late.id, revision: late.revision }),
    ).rejects.toThrow("unavailable");
    vi.mocked(viewer).mockResolvedValue(employee);
    await expect(
      respondToAttendanceIncident({
        incidentId: late.id,
        revision: late.revision,
        profileId: randomUUID(),
      }),
    ).rejects.toThrow();
    expect((await getMyAttendance()).logs.find((i) => i.id === late.id)!.acknowledgedAt).toBeNull();
  });

  it("resets acknowledgment after a code correction and retains the previous explanation", async () => {
    await ingestSheetsSnapshot(snapshot());
    await approveFirst();
    const late = (await getMyAttendance()).logs.find((i) => i.code === "LATE")!;
    await respondToAttendanceIncident({
      incidentId: late.id,
      revision: late.revision,
      explanation: "Original late explanation.",
    });
    const next = snapshot();
    next.values[7]![1] = "ABSENT";
    await ingestSheetsSnapshot(next);
    const changed = (await getMyAttendance()).logs.find((i) => i.id === late.id)!;
    expect(changed.revision).toBe(late.revision + 1);
    expect(changed.acknowledgedAt).toBeNull();
    expect(changed.explanation).toBeNull();
    await expect(
      respondToAttendanceIncident({ incidentId: late.id, revision: late.revision }),
    ).rejects.toThrow("changed");
    expect((await getMyAttendance()).notifications).toHaveLength(2);
    vi.mocked(viewer).mockResolvedValue(superAdmin);
    expect((await getAttendanceAdmin()).explanations[0]).toMatchObject({
      explanation: "Original late explanation.",
      current: false,
    });
  });

  it("soft-removes cleared incidents and hides missing profiles without rebinding", async () => {
    await ingestSheetsSnapshot(snapshot());
    await approveFirst();
    const next = snapshot();
    next.values[7]![1] = "";
    await ingestSheetsSnapshot(next);
    expect((await getMyAttendance()).logs.some((i) => i.code === "LATE")).toBe(false);
    expect(await all("SELECT id FROM attendance_leave_incidents WHERE is_active = 0")).toHaveLength(
      1,
    );
    const missing = snapshot();
    missing.values[7]![0] = "";
    await ingestSheetsSnapshot(missing);
    expect((await getMyAttendance()).profile?.active).toBe(false);
    expect((await getMyAttendance()).logs).toHaveLength(0);
    await expect(claim()).rejects.toThrow("already has");
  });

  it("rejects row identity changes atomically and logs the failed snapshot", async () => {
    await ingestSheetsSnapshot(snapshot());
    await approveFirst();
    const next = snapshot();
    next.values[7]![386] = "0";
    next.values[8]![0] = "CONCEPCION, ANOTHER PERSON";
    await expect(ingestSheetsSnapshot(next)).rejects.toThrow("Identity changed");
    expect((await getMyAttendance()).profile?.remainingEl).toBe(4.5);
    expect(
      (await all("SELECT status FROM sync_audit_logs WHERE id = ?", [next.snapshotId]))[0]![
        "status"
      ],
    ).toBe("FAILED");
  });

  it("rejects unknown codes and bad balances without overwriting good data", async () => {
    await ingestSheetsSnapshot(snapshot());
    const bad = snapshot();
    bad.values[7]![386] = "#REF!";
    await expect(ingestSheetsSnapshot(bad)).rejects.toThrow("invalid balance");
    const unknown = snapshot();
    unknown.values[7]![1] = "UNKNOWN";
    await expect(ingestSheetsSnapshot(unknown)).rejects.toThrow("Unsupported code");
    expect(await all("SELECT id FROM attendance_leave_incidents WHERE is_active = 1")).toHaveLength(
      4,
    );
  });

  it("ignores stale snapshots, forbids UUID content reuse, and checks tracker ownership", async () => {
    const old = snapshot(),
      newer = snapshot();
    await ingestSheetsSnapshot(newer);
    expect((await ingestSheetsSnapshot(old)).stale).toBe(true);
    newer.values[7]![386] = "0";
    await expect(ingestSheetsSnapshot(newer)).rejects.toThrow("different contents");
    await expect(
      ingestSheetsSnapshot({ ...snapshot(), spreadsheetId: "different_tracker_id_123456789" }),
    ).rejects.toThrow("configured department");
  });

  it("authenticates the webhook before JSON parsing and accepts the pushed grid", async () => {
    const make = (body: string, secret?: string) =>
      new Request("https://hrdo.example/api/webhooks/sheets-sync", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(secret ? { "x-hrdo-webhook-secret": secret } : {}),
        },
        body,
      });
    expect((await handleSheetsSync(make("invalid"))).status).toBe(401);
    expect((await handleSheetsSync(make("invalid", "wrong"))).status).toBe(401);
    const secret = process.env["HRDO_SHEETS_WEBHOOK_SECRET"]!;
    expect((await handleSheetsSync(make("invalid", secret))).status).toBe(400);
    const response = await handleSheetsSync(make(JSON.stringify(snapshot()), secret));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, result: { rowsSeen: 2 } });
    const tooBig = make("{}", secret);
    tooBig.headers.set("content-length", String(9 * 1024 * 1024));
    expect((await handleSheetsSync(tooBig)).status).toBe(413);
  });

  it("scopes notification reads to the authenticated account", async () => {
    await ingestSheetsSnapshot(snapshot());
    await approveFirst();
    const id = (await getMyAttendance()).notifications[0]!.id;
    vi.mocked(viewer).mockResolvedValue(other);
    await expect(markAttendanceNotificationRead(id)).rejects.toThrow("not found");
    vi.mocked(viewer).mockResolvedValue(employee);
    await markAttendanceNotificationRead(id);
    expect((await getMyAttendance()).notifications.find((n) => n.id === id)?.read).toBe(true);
  });

  it("isolates identical names and row numbers across trackers", async () => {
    await ingestSheetsSnapshot(snapshot());
    await run(
      "INSERT INTO sheet_sources (id, staff_group, spreadsheet_id) VALUES (?, 'COLLEGE', ?)",
      [randomUUID(), "test_college_spreadsheet_123456789"],
    );
    const college = {
      ...snapshot(["CONCEPCION, CARL CHRISTIAN"]),
      departmentGroup: "COLLEGE",
      spreadsheetId: "test_college_spreadsheet_123456789",
    };
    await ingestSheetsSnapshot(college);
    expect(await claim()).toEqual({ status: "PENDING_REVIEW" });
    expect(await all("SELECT id FROM hr_sheet_profiles WHERE sheet_row_number = 8")).toHaveLength(
      2,
    );
  });

  it("serializes concurrent snapshots and keeps the newest balances", async () => {
    const older = snapshot(),
      newer = snapshot();
    older.values[7]![386] = "3";
    newer.values[7]![386] = "4";
    await Promise.all([ingestSheetsSnapshot(older), ingestSheetsSnapshot(newer)]);
    const rows = await all("SELECT remaining_el FROM hr_sheet_profiles WHERE sheet_row_number = 8");
    expect(Number(rows[0]!["remaining_el"])).toBe(4);
  });

  it("denies employees, external accounts and HRDO staff access to the admin queue", async () => {
    await expect(getAttendanceAdmin()).rejects.toThrow("Only HRDO");
    vi.mocked(hrdoViewer).mockResolvedValue({ ...hr, role: "hrdo_staff" });
    await expect(getAttendanceAdmin()).rejects.toThrow("Only HRDO");
    vi.mocked(hrdoViewer).mockResolvedValue({ ...hr, isExternal: true });
    await expect(getAttendanceAdmin()).rejects.toThrow("Only HRDO");
    vi.mocked(viewer).mockResolvedValue({ ...employee, email: "person@gmail.com" });
    await expect(getMyAttendance()).rejects.toThrow("institutional");
    vi.mocked(viewer).mockResolvedValue(null);
    vi.mocked(hrdoViewer).mockResolvedValue(hr);
    await expect(getMyAttendance()).rejects.toThrow("administration panel");
    expect((await getAttendanceAdmin()).sources).toHaveLength(3);
  });
});
