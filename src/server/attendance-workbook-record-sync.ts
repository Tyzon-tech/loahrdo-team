import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { normalizeAttendanceName } from "@/lib/attendance";
import { attendanceLeaveType } from "@/lib/late-absences";
import type { StaffGroup } from "@/lib/late-absences";
import {
  prepareWorkbookSyncPlan,
  type WorkbookSyncPlan,
  type WorkbookSyncSnapshot,
} from "@/lib/attendance-workbook-sync";
import { all, run, withTransaction } from "./db";
import { extractAttendanceWorkbook } from "./attendance-workbook-extract";
import { recordWorkbookSyncAuditEvent } from "./attendance-workbook-sync-audit";

type Version = RowDataPacket & {
  id: string;
  sha256: string;
  version_number: number;
  created_at: string;
  cycle_id: string;
  starts_on: string;
  ends_on: string;
  cycle_type: string;
};

type Profile = RowDataPacket & {
  id: string;
  department_group: StaffGroup;
  sheet_row_number: number;
  normalized_full_name: string;
};

type SyncProfile = RowDataPacket & {
  id: string;
  department_group: StaffGroup;
  sheet_row_number: number;
  full_name: string;
  normalized_full_name: string;
  is_active: number;
  cycle_start: string;
  cycle_end: string;
  leaves_this_month: string;
  leaves_this_year: string;
  remaining_el: string;
  remaining_sl: string;
  remaining_vl: string;
  remaining_bl: string;
};

type SyncIncident = RowDataPacket & {
  id: string;
  profile_id: string;
  incident_date: string;
  code: string;
  credited_days: string;
  revision: number;
  is_active: number;
  acknowledged_at: string | null;
};

class WorkbookSyncConflictError extends Error {}

const acceptanceRootKey = "LOA_PHASE5_ACCEPTANCE_ROOT";
const formulaColumns = [
  "NJ",
  "NK",
  "NL",
  "NM",
  "NN",
  "NO",
  "NP",
  "NQ",
  "NR",
  "NS",
  "NT",
  "NU",
  "NV",
  "NW",
  "NX",
  "NY",
] as const;
const fixtureNames = [
  "records-v1.xlsm",
  "records-v2.xlsm",
  "records-v3.xlsm",
  "records-invalid.xlsm",
] as const;
const fixtureExpected = {
  "records-v1.xlsm": {
    incidents: [
      { date: "2026-01-01", code: "V", creditedDays: 1 },
      { date: "2026-02-01", code: "S", creditedDays: 1 },
    ],
    formulaResults: { NJ8: 0, NK8: 2, NW8: 6, NX8: 4, NY8: 4 },
  },
  "records-v2.xlsm": {
    incidents: [
      { date: "2026-01-01", code: "E", creditedDays: 1 },
      { date: "2026-02-01", code: "S", creditedDays: 1 },
      { date: "2026-02-02", code: "V", creditedDays: 1 },
    ],
    formulaResults: { NJ8: 0, NK8: 3, NW8: 5, NX8: 4, NY8: 4 },
  },
  "records-v3.xlsm": {
    incidents: [
      { date: "2026-01-01", code: "E", creditedDays: 1 },
      { date: "2026-02-02", code: "V", creditedDays: 1 },
    ],
    formulaResults: { NJ8: 0, NK8: 2, NW8: 5, NX8: 5, NY8: 4 },
  },
  "records-invalid.xlsm": {
    incidents: [],
    formulaResults: { NJ8: 0, NK8: 2, NW8: 5, NX8: 5, NY8: 5 },
  },
} as const;
const proofSchema = z
  .object({
    workbook: z.enum(fixtureNames),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    excelVersion: z.string().regex(/^\d+(?:\.\d+)+$/),
    calculationState: z.literal(0),
    formulasSha256Before: z.string().regex(/^[a-f0-9]{64}$/),
    formulasSha256After: z.string().regex(/^[a-f0-9]{64}$/),
    formulaResults: z.record(z.string(), z.number()),
    dateMappingFixture: z.object({
      B8: z.literal("2026-01-01"),
      AG8: z.literal("2026-02-01"),
      AH8: z.literal("2026-02-02"),
      BI8: z.literal("invalid day slot: 2026-02-29"),
    }),
  })
  .strict();

function fixtureOperationId(version: string) {
  const hex = version.slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 3) | 8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function assertExpectedCurrent(
  expected: WorkbookSyncSnapshot | null,
  profiles: readonly SyncProfile[],
  incidents: readonly SyncIncident[],
) {
  if (!expected) {
    if (incidents.some((incident) => incident.is_active)) {
      throw new WorkbookSyncConflictError(
        "Initial synthetic profile already has active attendance incidents.",
      );
    }
    return;
  }
  const byRow = new Map(expected.employees.map((employee) => [employee.sheetRowNumber, employee]));
  const actualRows = new Set<number>();
  for (const profile of profiles) {
    const employee = byRow.get(profile.sheet_row_number);
    if (
      !employee ||
      normalizeAttendanceName(profile.full_name) !== normalizeAttendanceName(employee.fullName) ||
      profile.cycle_start !== employee.cycleStart ||
      profile.cycle_end !== employee.cycleEnd
    ) {
      throw new WorkbookSyncConflictError(
        "Workbook profile identity changed since the validated baseline.",
      );
    }
    actualRows.add(profile.sheet_row_number);
    const expectedBalances = employee.balances;
    for (const [actual, value] of [
      [profile.leaves_this_month, expectedBalances.leavesThisMonth],
      [profile.leaves_this_year, expectedBalances.leavesThisYear],
      [profile.remaining_el, expectedBalances.remainingEl],
      [profile.remaining_sl, expectedBalances.remainingSl],
      [profile.remaining_vl, expectedBalances.remainingVl],
    ] as const) {
      if (Number(actual) !== value)
        throw new WorkbookSyncConflictError(
          "Workbook balances changed since the validated baseline.",
        );
    }
  }
  if (actualRows.size !== byRow.size) {
    throw new WorkbookSyncConflictError(
      "Workbook profile set changed since the validated baseline.",
    );
  }
  const actualByDate = new Map(
    incidents
      .filter((incident) => incident.is_active)
      .map((incident) => [
        String(incident.incident_date).slice(0, 10),
        { code: incident.code, creditedDays: Number(incident.credited_days) },
      ]),
  );
  const expectedIncidents = new Map(
    expected.employees.flatMap((employee) =>
      employee.incidents.map(
        (incident) =>
          [incident.date, { code: incident.code, creditedDays: incident.creditedDays }] as const,
      ),
    ),
  );
  if (JSON.stringify([...actualByDate].sort()) !== JSON.stringify([...expectedIncidents].sort())) {
    throw new WorkbookSyncConflictError(
      "Attendance records changed since the validated workbook baseline.",
    );
  }
}

async function applyWorkbookSyncPlan(input: {
  plan: WorkbookSyncPlan;
  incoming: WorkbookSyncSnapshot;
  expectedCurrent: WorkbookSyncSnapshot | null;
  actorId: string;
  eventKey: string;
  failAfterMutations?: number;
}) {
  if (input.plan.status !== "READY")
    throw new Error("Only a ready isolated workbook plan can be applied.");
  let duplicate = false;
  let mutationCount = 0;
  const event = {
    operationId: input.plan.operationId,
    eventKey: input.eventKey,
    group: input.plan.group,
    actorId: input.actorId,
    sourceVersion: input.incoming.version,
    payloadHash: input.plan.payloadHash,
    eventType: "APPLIED" as const,
    rowsSeen: input.incoming.employees.length,
    changesDetected: input.plan.changes.length,
    details: {
      appliedProfiles: input.plan.employeeMappings.mappings.length,
      changes: input.plan.changes.length,
      isolatedAcceptance: true,
    },
    message: "Validated synthetic Excel records applied to the isolated attendance database.",
  };
  try {
    await withTransaction(async (db) => {
      const audit = await recordWorkbookSyncAuditEvent(event, db);
      if (audit.duplicate) {
        duplicate = true;
        return;
      }
      const profileIds = input.plan.employeeMappings.mappings.map((mapping) => mapping.profileId);
      if (profileIds.some((id) => !id)) throw new Error("Isolated profile mapping is incomplete.");
      const validProfileIds = profileIds.filter((id): id is string => id !== null);
      const placeholders = validProfileIds.map(() => "?").join(",");
      const profiles = await all<SyncProfile[]>(
        `SELECT * FROM hr_sheet_profiles WHERE id IN (${placeholders}) FOR UPDATE`,
        validProfileIds,
        db,
      );
      if (
        profiles.length !== input.incoming.employees.length ||
        profiles.some(
          (profile) => profile.department_group !== input.incoming.group || !profile.is_active,
        )
      ) {
        throw new Error("Mapped isolated employee profiles are missing or inactive.");
      }
      const orderedProfiles = [...profiles].sort(
        (left, right) => left.sheet_row_number - right.sheet_row_number,
      );
      for (const profile of orderedProfiles) {
        const incoming = input.incoming.employees.find(
          (employee) => employee.sheetRowNumber === profile.sheet_row_number,
        );
        if (
          !incoming ||
          normalizeAttendanceName(profile.full_name) !==
            normalizeAttendanceName(incoming.fullName) ||
          normalizeAttendanceName(profile.normalized_full_name) !==
            normalizeAttendanceName(incoming.fullName)
        ) {
          throw new WorkbookSyncConflictError(
            "Mapped employee identity does not match the validated Excel row.",
          );
        }
      }
      const profileByRow = new Map(
        orderedProfiles.map((profile) => [profile.sheet_row_number, profile]),
      );
      const storedIncidents = await all<SyncIncident[]>(
        `SELECT i.* FROM attendance_leave_incidents i
         WHERE i.profile_id IN (${placeholders}) AND i.incident_date BETWEEN ? AND ? FOR UPDATE`,
        [
          ...orderedProfiles.map((profile) => profile.id),
          input.incoming.employees[0]!.cycleStart,
          input.incoming.employees[0]!.cycleEnd,
        ],
        db,
      );
      assertExpectedCurrent(input.expectedCurrent, orderedProfiles, storedIncidents);

      for (const employee of input.incoming.employees) {
        const profile = profileByRow.get(employee.sheetRowNumber)!;
        await run(
          `UPDATE hr_sheet_profiles SET cycle_start=?,cycle_end=?,leaves_this_month=?,
           leaves_this_year=?,remaining_el=?,remaining_sl=?,remaining_vl=?,
           remaining_bl=IF(? IS NULL,remaining_bl,?),synced_at=CURRENT_TIMESTAMP(3)
           WHERE id=? AND department_group=? AND sheet_row_number=?`,
          [
            employee.cycleStart,
            employee.cycleEnd,
            employee.balances.leavesThisMonth,
            employee.balances.leavesThisYear,
            employee.balances.remainingEl,
            employee.balances.remainingSl,
            employee.balances.remainingVl,
            employee.balances.remainingBl,
            employee.balances.remainingBl,
            profile.id,
            input.incoming.group,
            employee.sheetRowNumber,
          ],
          db,
        );
        mutationCount++;
        if (input.failAfterMutations === mutationCount) {
          throw new Error("Injected isolated acceptance transaction failure.");
        }
        const oldByDate = new Map(
          storedIncidents
            .filter((incident) => incident.profile_id === profile.id)
            .map((incident) => [String(incident.incident_date).slice(0, 10), incident]),
        );
        const incomingDates = new Set(employee.incidents.map((incident) => incident.date));
        for (const incident of employee.incidents) {
          const old = oldByDate.get(incident.date);
          if (
            old?.is_active &&
            old.code === incident.code &&
            Number(old.credited_days) === incident.creditedDays
          )
            continue;
          if (old?.acknowledged_at) {
            await run(
              `INSERT INTO attendance_incident_responses
               (incident_id,incident_revision,user_id,code,acknowledged_at,explanation)
               SELECT id,revision,acknowledged_by_user_id,code,acknowledged_at,explanation
               FROM attendance_leave_incidents WHERE id=? AND acknowledged_at IS NOT NULL
               ON DUPLICATE KEY UPDATE explanation=VALUES(explanation)`,
              [old.id],
              db,
            );
          }
          await run(
            `INSERT INTO attendance_leave_incidents
             (id,profile_id,incident_date,code,leave_type,credited_days,synced_at)
             VALUES (?,?,?,?,?,?,CURRENT_TIMESTAMP(3))
             ON DUPLICATE KEY UPDATE code=VALUES(code),leave_type=VALUES(leave_type),
               credited_days=VALUES(credited_days),is_active=1,revision=revision+1,
               acknowledged_at=NULL,acknowledged_by_user_id=NULL,explanation=NULL,
               synced_at=CURRENT_TIMESTAMP(3)`,
            [
              old?.id ?? randomUUID(),
              profile.id,
              incident.date,
              incident.code,
              attendanceLeaveType(incident.code),
              incident.creditedDays,
            ],
            db,
          );
          mutationCount++;
          if (input.failAfterMutations === mutationCount) {
            throw new Error("Injected isolated acceptance transaction failure.");
          }
        }
        for (const old of storedIncidents.filter(
          (incident) => incident.profile_id === profile.id,
        )) {
          const date = String(old.incident_date).slice(0, 10);
          if (!old.is_active || incomingDates.has(date)) continue;
          if (old.acknowledged_at) {
            await run(
              `INSERT INTO attendance_incident_responses
               (incident_id,incident_revision,user_id,code,acknowledged_at,explanation)
               SELECT id,revision,acknowledged_by_user_id,code,acknowledged_at,explanation
               FROM attendance_leave_incidents WHERE id=? AND acknowledged_at IS NOT NULL
               ON DUPLICATE KEY UPDATE explanation=VALUES(explanation)`,
              [old.id],
              db,
            );
          }
          await run(
            `UPDATE attendance_leave_incidents SET is_active=0,revision=revision+1,
             synced_at=CURRENT_TIMESTAMP(3) WHERE id=? AND is_active=1`,
            [old.id],
            db,
          );
          mutationCount++;
          if (input.failAfterMutations === mutationCount) {
            throw new Error("Injected isolated acceptance transaction failure.");
          }
        }
      }
    });
  } catch (error) {
    const conflict = error instanceof WorkbookSyncConflictError;
    const failureKey = `${conflict ? "conflict" : "failure"}:${input.incoming.version.slice(0, 24)}:${randomUUID().slice(0, 8)}`;
    await recordWorkbookSyncAuditEvent({
      ...event,
      eventKey: failureKey,
      eventType: conflict ? "CONFLICT" : "FAILED",
      details: {
        isolatedAcceptance: true,
        reason: conflict ? "baseline_changed" : "transaction_rolled_back",
      },
      message: conflict
        ? "Isolated Excel record conflict was detected; no record writes were applied."
        : "Isolated Excel record transaction failed and was rolled back.",
    });
    throw error;
  }
  return { duplicate, changesApplied: duplicate ? 0 : mutationCount };
}

export async function applyIsolatedAttendanceWorkbookFixture(input: {
  fixture: (typeof fixtureNames)[number];
  actorId: string;
}) {
  if (process.env["NODE_ENV"] !== "test") {
    throw new Error("The isolated workbook writer is available only to automated tests.");
  }
  const configuredRoot = process.env[acceptanceRootKey];
  if (!configuredRoot || process.env["DB_NAME"] !== "loa_attendance_test_ac0836fd7f4cd77d") {
    throw new Error("The isolated attendance database and acceptance root are required.");
  }
  const root = path.resolve(configuredRoot);
  if (!root.toLowerCase().includes(`${path.sep}attendance-desktop${path.sep}acceptance-`)) {
    throw new Error("The acceptance root is outside the isolated attendance storage directory.");
  }
  const statePath = path.join(root, "isolated-db.json");
  const state = JSON.parse((await readFile(statePath, "utf8")).replace(/^\uFEFF/, "")) as {
    database: string;
    host: string;
    port: number;
    user: string;
  };
  if (
    state.database !== "loa_attendance_test_ac0836fd7f4cd77d" ||
    state.database !== process.env["DB_NAME"] ||
    state.host !== process.env["DB_HOST"] ||
    String(state.port) !== process.env["DB_PORT"] ||
    state.user !== process.env["DB_USER"]
  ) {
    throw new Error("Database configuration does not match the isolated acceptance identity.");
  }
  const [identity] = await all<Array<RowDataPacket & { database_name: string }>>(
    "SELECT DATABASE() AS database_name",
  );
  if (identity?.database_name !== state.database) {
    throw new Error("The active MySQL connection is not the isolated acceptance database.");
  }
  const directory = path.join(root, "phase5-test", "fixtures");
  const file = path.join(directory, input.fixture);
  const proofFile = path.join(directory, `${input.fixture}.proof.json`);
  const proof = proofSchema.parse(
    JSON.parse((await readFile(proofFile, "utf8")).replace(/^\uFEFF/, "")),
  );
  if (
    proof.workbook !== input.fixture ||
    proof.formulasSha256Before !== proof.formulasSha256After ||
    formulaColumns.some((column) => typeof proof.formulaResults[`${column}8`] !== "number")
  ) {
    throw new Error("The disposable workbook lacks matching native Excel calculation proof.");
  }
  const bytes = await readFile(file);
  const version = createHash("sha256").update(bytes).digest("hex");
  if (version !== proof.sha256)
    throw new Error("The Excel proof does not match the fixture bytes.");
  const expectedFixture = fixtureExpected[input.fixture];
  if (
    Object.entries(expectedFixture.formulaResults).some(
      ([cell, value]) => proof.formulaResults[cell] !== value,
    )
  ) {
    throw new Error(
      "Native Excel results do not match the independently defined fixture balances.",
    );
  }
  const capturedAt = (await stat(file)).mtime.toISOString();
  const extracted = await extractAttendanceWorkbook(bytes, {
    group: "NON_TEACHING",
    version,
    capturedAt,
  });
  if (input.fixture === "records-invalid.xlsm") {
    const operationId = fixtureOperationId(version);
    await recordWorkbookSyncAuditEvent({
      operationId,
      eventKey: `blocked:${version.slice(0, 32)}`,
      group: "NON_TEACHING",
      actorId: input.actorId,
      sourceVersion: version,
      payloadHash: version,
      eventType: "BLOCKED",
      rowsSeen: extracted.rowsSeen,
      changesDetected: 0,
      details: {
        blockers: ["WORKBOOK_EXTRACTION_REVIEW_REQUIRED"],
        issues: extracted.issues,
        isolatedAcceptance: true,
      },
      message: "Invalid-code test fixture was rejected before employee-data writes.",
    });
    return { status: "BLOCKED" as const, issues: extracted.issues };
  }
  if (
    extracted.issues.length ||
    extracted.snapshot.employees.length !== 1 ||
    extracted.snapshot.employees[0]?.sheetRowNumber !== 8 ||
    extracted.snapshot.employees[0]?.fullName !== "PHASE5TEST, EMPLOYEE" ||
    JSON.stringify(extracted.snapshot.employees[0]?.incidents) !==
      JSON.stringify(expectedFixture.incidents)
  ) {
    throw new Error("The disposable fixture did not extract the expected synthetic employee.");
  }
  const balances = extracted.snapshot.employees[0]!.balances;
  if (
    balances.leavesThisMonth !== expectedFixture.formulaResults.NJ8 ||
    balances.leavesThisYear !== expectedFixture.formulaResults.NK8 ||
    balances.remainingEl !== expectedFixture.formulaResults.NW8 ||
    balances.remainingSl !== expectedFixture.formulaResults.NX8 ||
    balances.remainingVl !== expectedFixture.formulaResults.NY8
  ) {
    throw new Error("Extracted balances differ from the native Excel calculation proof.");
  }
  const profiles = await all<Profile[]>(
    `SELECT id,department_group,sheet_row_number,normalized_full_name
     FROM hr_sheet_profiles WHERE department_group='NON_TEACHING' AND sheet_row_number=8`,
  );
  if (profiles.length !== 1 || profiles[0]!.normalized_full_name !== "PHASE5TEST EMPLOYEE") {
    throw new Error("The isolated synthetic employee mapping is missing or ambiguous.");
  }
  let expectedCurrent: WorkbookSyncSnapshot | null = null;
  if (input.fixture !== "records-v1.xlsm") {
    const priorName = input.fixture === "records-v2.xlsm" ? "records-v1.xlsm" : "records-v2.xlsm";
    const priorBytes = await readFile(path.join(directory, priorName));
    const priorVersion = createHash("sha256").update(priorBytes).digest("hex");
    const priorProof = proofSchema.parse(
      JSON.parse(
        (await readFile(path.join(directory, `${priorName}.proof.json`), "utf8")).replace(
          /^\uFEFF/,
          "",
        ),
      ),
    );
    if (
      priorProof.sha256 !== priorVersion ||
      priorProof.formulasSha256Before !== priorProof.formulasSha256After
    ) {
      throw new Error("The preceding workbook version has no matching Excel calculation proof.");
    }
    const priorStat = await stat(path.join(directory, priorName));
    const previous = await extractAttendanceWorkbook(priorBytes, {
      group: "NON_TEACHING",
      version: priorVersion,
      capturedAt: priorStat.mtime.toISOString(),
    });
    if (previous.issues.length)
      throw new Error("The preceding synthetic workbook fixture is invalid.");
    expectedCurrent = previous.snapshot;
  }
  const plan = prepareWorkbookSyncPlan({
    operationId: fixtureOperationId(version),
    actorId: input.actorId,
    expectedTargetVersion: expectedCurrent?.version ?? version,
    currentTargetVersion: expectedCurrent?.version ?? version,
    baseline: expectedCurrent,
    current: expectedCurrent,
    incoming: extracted.snapshot,
    profiles: profiles.map((profile) => ({
      group: profile.department_group,
      profileId: profile.id,
      sheetRowNumber: profile.sheet_row_number,
      normalizedFullName: profile.normalized_full_name,
    })),
    calendarMappingValidated: true,
    leaveCalculationFreshnessValidated: true,
    sourceArbitrationValidated: true,
    preserveUnknownBirthdayBalance: true,
  });
  const eventKey = `records:${version.slice(0, 32)}`;
  if (plan.status !== "READY") {
    await recordWorkbookSyncAuditEvent({
      ...plan.auditEvent,
      eventKey: `blocked:${version.slice(0, 32)}`,
      eventType: plan.status === "CONFLICT" ? "CONFLICT" : "BLOCKED",
      details: { ...plan.auditEvent.details, isolatedAcceptance: true },
    });
    return { status: plan.status, blockers: plan.blockers };
  }
  const result = await applyWorkbookSyncPlan({
    plan,
    incoming: extracted.snapshot,
    expectedCurrent,
    actorId: input.actorId,
    eventKey,
    ...(process.env["LOA_PHASE5_TEST_FAIL_AFTER_MUTATIONS"] === "1"
      ? { failAfterMutations: 1 }
      : {}),
  });
  return { status: "APPLIED" as const, ...result, snapshot: extracted.snapshot };
}

export async function auditUploadedWorkbookRecords(input: {
  root: string;
  workbookId: string;
  versionId: string;
  operationId: string;
  actorId: string | null;
  group: StaffGroup;
  bytes: Buffer;
}) {
  const existing = await all<RowDataPacket[]>(
    "SELECT event_hash FROM attendance_workbook_sync_audit_events WHERE operation_id=? AND event_key=?",
    [input.operationId, `records:${input.versionId}`],
  );
  if (existing.length) return;
  const [versions, previous, profiles] = await Promise.all([
    all<Version[]>(
      `SELECT v.id,v.sha256,v.version_number,v.created_at,r.cycle_id,c.starts_on,c.ends_on,c.cycle_type
       FROM attendance_workbook_versions v JOIN attendance_workbook_registry r ON r.id=v.workbook_id
       JOIN attendance_workbook_cycles c ON c.id=r.cycle_id
       WHERE v.id=? AND v.workbook_id=?`,
      [input.versionId, input.workbookId],
    ),
    all<Version[]>(
      `SELECT v.id,v.sha256,v.version_number,v.created_at,r.cycle_id,c.starts_on,c.ends_on,c.cycle_type
       FROM attendance_workbook_versions v JOIN attendance_workbook_registry r ON r.id=v.workbook_id
       JOIN attendance_workbook_cycles c ON c.id=r.cycle_id
       WHERE v.workbook_id=? AND v.version_number < (
         SELECT version_number FROM attendance_workbook_versions WHERE id=? AND workbook_id=?
       ) ORDER BY v.version_number DESC LIMIT 1`,
      [input.workbookId, input.versionId, input.workbookId],
    ),
    all<Profile[]>(
      `SELECT id,department_group,sheet_row_number,normalized_full_name
       FROM hr_sheet_profiles WHERE department_group=?`,
      [input.group],
    ),
  ]);
  const current = versions[0];
  if (!current) throw new Error("The registered workbook version is missing.");
  const capturedAt = (version: Version) =>
    new Date(version.created_at.replace(" ", "T")).toISOString();
  const common = {
    operationId: input.operationId,
    eventKey: `records:${input.versionId}`,
    group: input.group,
    actorId: input.actorId,
    sourceVersion: current.sha256,
  };
  let extraction: Awaited<ReturnType<typeof extractAttendanceWorkbook>>;
  try {
    extraction = await extractAttendanceWorkbook(input.bytes, {
      group: input.group,
      version: current.sha256,
      capturedAt: capturedAt(current),
    });
  } catch {
    await recordWorkbookSyncAuditEvent({
      ...common,
      payloadHash: current.sha256,
      eventType: "FAILED",
      rowsSeen: 0,
      changesDetected: 0,
      details: {
        workbookId: input.workbookId,
        versionId: input.versionId,
        blockers: [
          "WORKBOOK_EXTRACTION_FAILED",
          "HR_CALENDAR_VALIDATION_REQUIRED",
          "ATTENDANCE_SOURCE_ARBITRATION_REQUIRED",
        ],
      },
      message:
        "Excel record extraction failed; preserved the workbook version for review and retry.",
    });
    return;
  }
  if (
    current.cycle_type !== "CALENDAR_YEAR" ||
    extraction.cycleStart !== current.starts_on ||
    extraction.cycleEnd !== current.ends_on
  ) {
    extraction.issues.push({
      row: 2,
      cell: "A2",
      reason: "Registered cycle and Excel calendar need HR review.",
    });
  }
  let prior: Awaited<ReturnType<typeof extractAttendanceWorkbook>> | null = null;
  let baselineError = false;
  if (previous[0]) {
    const file = path.join(
      input.root,
      "registered",
      previous[0].cycle_id,
      input.workbookId,
      `${previous[0].id}.xlsm`,
    );
    const bytes = await readFile(file);
    try {
      prior = await extractAttendanceWorkbook(bytes, {
        group: input.group,
        version: previous[0].sha256,
        capturedAt: capturedAt(previous[0]),
      });
    } catch {
      baselineError = true;
    }
  }

  const blockers = ["HR_CALENDAR_VALIDATION_REQUIRED", "ATTENDANCE_SOURCE_ARBITRATION_REQUIRED"];
  if (extraction.issues.length) blockers.push("WORKBOOK_EXTRACTION_REVIEW_REQUIRED");
  if (baselineError || prior?.issues.length) blockers.push("BASELINE_EXTRACTION_REVIEW_REQUIRED");
  const plan =
    blockers.length === 2
      ? prepareWorkbookSyncPlan({
          operationId: input.operationId,
          actorId: input.actorId,
          expectedTargetVersion: previous[0]?.sha256 ?? current.sha256,
          currentTargetVersion: previous[0]?.sha256 ?? current.sha256,
          baseline: prior?.snapshot ?? null,
          current: prior?.snapshot ?? null,
          incoming: extraction.snapshot,
          profiles: profiles.map((profile) => ({
            group: profile.department_group,
            profileId: profile.id,
            sheetRowNumber: profile.sheet_row_number,
            normalizedFullName: profile.normalized_full_name,
          })),
          calendarMappingValidated: false,
        })
      : null;
  await recordWorkbookSyncAuditEvent({
    ...common,
    payloadHash: plan?.payloadHash ?? current.sha256,
    eventType: plan?.status === "CONFLICT" ? "CONFLICT" : "BLOCKED",
    rowsSeen: extraction.rowsSeen,
    changesDetected: plan?.changes.length ?? 0,
    // shortcut: audit previews cap at 20 issues and 100 keys/rows; add staged-record storage when HR approves full review and operational writes.
    details: {
      workbookId: input.workbookId,
      versionId: input.versionId,
      validatedRows: extraction.snapshot.employees.length,
      blockers: plan?.blockers ?? blockers,
      issues: extraction.issues.slice(0, 20),
      issueCount: extraction.issues.length,
      baselineIssueCount: baselineError ? 1 : (prior?.issues.length ?? 0),
      changedKeys: plan?.changes.map((change) => change.key).slice(0, 100) ?? [],
      conflictKeys: plan?.conflicts.map((conflict) => conflict.key).slice(0, 100) ?? [],
      employeeMappings:
        plan?.employeeMappings.mappings
          .map(({ sheetRowNumber, status }) => ({ sheetRowNumber, status }))
          .slice(0, 100) ?? [],
    },
    message:
      extraction.issues.length || baselineError || prior?.issues.length
        ? "Excel records require cell or baseline review; attendance and leave writes remain disabled."
        : "Excel records extracted and planned; HR calendar, calculation freshness and source arbitration block operational writes.",
  });
}
