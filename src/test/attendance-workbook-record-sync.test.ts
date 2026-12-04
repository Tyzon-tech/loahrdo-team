import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { all } from "@/server/db";
import { extractAttendanceWorkbook } from "@/server/attendance-workbook-extract";
import { auditUploadedWorkbookRecords } from "@/server/attendance-workbook-record-sync";
import { recordWorkbookSyncAuditEvent } from "@/server/attendance-workbook-sync-audit";

vi.mock("@/server/db", () => ({ all: vi.fn() }));
vi.mock("@/server/attendance-workbook-extract", () => ({ extractAttendanceWorkbook: vi.fn() }));
vi.mock("@/server/attendance-workbook-sync-audit", () => ({
  recordWorkbookSyncAuditEvent: vi.fn(),
}));

const workbookId = randomUUID();
const versionId = randomUUID();
const actorId = randomUUID();
const operationId = randomUUID();
const fixtureBytes = Buffer.from("disposable-fixture");
const version = createHash("sha256").update(fixtureBytes).digest("hex");
const current = {
  id: versionId,
  sha256: version,
  version_number: 2,
  created_at: "2026-12-03 14:00:00.000",
  cycle_id: randomUUID(),
  starts_on: "2026-01-01",
  ends_on: "2026-12-31",
  cycle_type: "CALENDAR_YEAR",
};
const employee = {
  sheetRowNumber: 8,
  fullName: "DOE, JANE",
  cycleStart: "2026-01-01",
  cycleEnd: "2026-12-31",
  balances: {
    leavesThisMonth: 1,
    leavesThisYear: 1,
    remainingEl: 4,
    remainingSl: 5,
    remainingVl: 5,
    remainingBl: null,
  },
  incidents: [{ date: "2026-01-01", code: "S", creditedDays: 1 }],
};
const snapshot = {
  group: "NON_TEACHING" as const,
  version,
  capturedAt: "2026-12-03T00:00:00.000Z",
  employees: [employee],
};
const request = {
  root: "",
  workbookId,
  versionId,
  actorId,
  operationId,
  group: "NON_TEACHING" as const,
  bytes: fixtureBytes,
};
let recorded = false;

beforeAll(async () => {
  request.root = await mkdtemp(path.join(tmpdir(), "loa-record-audit-"));
  const directory = path.join(request.root, "registered", current.cycle_id, workbookId);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, `${versionId}.xlsm`), fixtureBytes);
});

afterAll(async () => {
  if (request.root) await rm(request.root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.resetAllMocks();
  recorded = false;
  vi.mocked(all).mockImplementation(async (sql) => {
    if (sql.includes("WHERE operation_id=? AND event_key=?"))
      return (
        recorded
          ? [
              {
                event_type: "BLOCKED",
                message:
                  "Workbook Synced; Records Pending Validation. Employee records were not changed.",
              },
            ]
          : []
      ) as never;
    if (sql.includes("event_type='APPLIED'")) return [] as never;
    if (sql.includes("ORDER BY version_number DESC LIMIT 1")) return [{ id: versionId }] as never;
    if (sql.includes("WHERE v.id=? AND v.workbook_id=?")) return [current] as never;
    if (sql.includes("version_number <")) return [] as never;
    return [
      {
        id: randomUUID(),
        department_group: "NON_TEACHING",
        sheet_row_number: 8,
        normalized_full_name: "DOE, JANE",
      },
    ] as never;
  });
  vi.mocked(extractAttendanceWorkbook).mockResolvedValue({
    snapshot,
    namedRows: [],
    sectionLabels: [],
    startMonth: 1,
    startYear: 2026,
    selectedMonth: 1,
    selectedMonthIso: "2026-01",
    workdays: {},
    issues: [],
    rowsSeen: 1,
    cycleStart: "2026-01-01",
    cycleEnd: "2026-12-31",
  });
  vi.mocked(recordWorkbookSyncAuditEvent).mockImplementation(async () => {
    recorded = true;
    return { duplicate: false };
  });
});

it("plans a validated employee and records an idempotent, held record audit without employee writes", async () => {
  await auditUploadedWorkbookRecords(request);
  await auditUploadedWorkbookRecords(request);
  const events = vi.mocked(recordWorkbookSyncAuditEvent).mock.calls.map(([event]) => event);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    operationId,
    eventKey: `records:${versionId}`,
    eventType: "BLOCKED",
    rowsSeen: 1,
    details: {
      validatedRows: 1,
      changedKeys: expect.arrayContaining(["incident:8:2026-01-01:code"]),
      blockers: expect.arrayContaining([
        "HR_CALENDAR_VALIDATION_REQUIRED",
        "ATTENDANCE_SOURCE_ARBITRATION_REQUIRED",
        "HR_LEAVE_CALCULATION_FRESHNESS_REQUIRED",
        "HR_BIRTHDAY_BALANCE_VALIDATION_REQUIRED",
      ]),
    },
  });
  expect(all).toHaveBeenCalledTimes(7); // Initial and replay lookups, four registry reads, applied-version lookup.
});

it("keeps a partially invalid workbook blocked without treating omitted rows as removals", async () => {
  vi.mocked(extractAttendanceWorkbook).mockResolvedValue({
    snapshot: { ...snapshot, employees: [] },
    namedRows: [],
    sectionLabels: [],
    startMonth: 1,
    startYear: 2026,
    selectedMonth: 1,
    selectedMonthIso: "2026-01",
    workdays: {},
    issues: [{ row: 8, cell: "BI8", reason: "Code appears in a nonexistent calendar day." }],
    rowsSeen: 1,
    cycleStart: "2026-01-01",
    cycleEnd: "2026-12-31",
  });
  await auditUploadedWorkbookRecords(request);
  expect(recordWorkbookSyncAuditEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      eventType: "BLOCKED",
      rowsSeen: 1,
      changesDetected: 0,
      details: expect.objectContaining({
        issueCount: 1,
        validatedRows: 0,
        blockers: expect.arrayContaining(["WORKBOOK_EXTRACTION_REVIEW_REQUIRED"]),
      }),
    }),
  );
});

it("audits malformed XLSM contents as failed while retaining the immutable version", async () => {
  vi.mocked(extractAttendanceWorkbook).mockRejectedValue(new Error("Untrusted cell value"));
  await auditUploadedWorkbookRecords(request);
  expect(recordWorkbookSyncAuditEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      eventType: "FAILED",
      rowsSeen: 0,
      details: expect.objectContaining({
        blockers: expect.arrayContaining(["WORKBOOK_EXTRACTION_FAILED"]),
      }),
    }),
  );
});
