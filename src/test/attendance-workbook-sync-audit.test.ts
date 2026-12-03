import { beforeEach, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  all: vi.fn(),
  run: vi.fn(),
}));

vi.mock("@/server/db", () => database);

import { recordWorkbookSyncAuditEvent } from "@/server/attendance-workbook-sync-audit";

const event = {
  operationId: "123e4567-e89b-42d3-a456-426614174010",
  eventKey: "plan:1234567890abcdef",
  group: "BASIC_ED" as const,
  actorId: "123e4567-e89b-42d3-a456-426614174011",
  sourceVersion: "a".repeat(64),
  payloadHash: "b".repeat(64),
  eventType: "BLOCKED" as const,
  rowsSeen: 12,
  changesDetected: 2,
  details: { blockers: ["HR_CALENDAR_VALIDATION_REQUIRED"], conflictKeys: [] },
  message: "HR_CALENDAR_VALIDATION_REQUIRED",
};

beforeEach(() => {
  vi.resetAllMocks();
  let storedEventHash: unknown;
  database.run.mockImplementation(async (_sql: string, parameters: unknown[]) => {
    if (storedEventHash === undefined) storedEventHash = parameters[7];
    return { affectedRows: 1 };
  });
  database.all.mockImplementation(async () => [{ event_hash: storedEventHash }]);
});

it("writes a separate idempotent audit event without touching attendance records", async () => {
  await expect(recordWorkbookSyncAuditEvent(event)).resolves.toEqual({ duplicate: false });
  const [sql, parameters] = database.run.mock.calls[0]!;
  expect(sql).toContain("attendance_workbook_sync_audit_events");
  expect(sql).not.toContain("hr_sheet_profiles");
  expect(sql).not.toContain("attendance_leave_incidents");
  expect(parameters[1]).toBe(event.operationId);
  expect(parameters[2]).toBe(event.eventKey);
});

it("rejects reuse of an audit idempotency key with changed event contents", async () => {
  await recordWorkbookSyncAuditEvent(event);
  await expect(
    recordWorkbookSyncAuditEvent({ ...event, message: "Different audit event" }),
  ).rejects.toThrow("already used for different event contents");
});
