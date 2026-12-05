import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { normalizeAttendanceName } from "@/lib/attendance";
import { ATTENDANCE_CODES, attendanceLeaveType } from "@/lib/late-absences";
import type { StaffGroup } from "@/lib/late-absences";
import {
  prepareWorkbookSyncPlan,
  type WorkbookSyncPlan,
  type WorkbookSyncSnapshot,
} from "@/lib/attendance-workbook-sync";
import { all, run, withTransaction } from "./db";
import { extractAttendanceWorkbook } from "./attendance-workbook-extract";
import { recordWorkbookSyncAuditEvent } from "./attendance-workbook-sync-audit";
import {
  isExcelAuthoritative,
  isIsolatedMappingEnvironment,
  isMappingWriteAllowed,
} from "./attendance-employee-mapping";
export { verifyWorkbookEmployeeMapping } from "./attendance-employee-mapping";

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

const phase5AcceptanceRootKey = "LOA_PHASE5_ACCEPTANCE_ROOT";
const phase6AcceptanceRootKey = "LOA_PHASE6_ACCEPTANCE_ROOT";
const isolatedRecordDatabase = "loa_attendance_test_ac0836fd7f4cd77d";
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
export const isolatedLeaveCellByDate: Readonly<Record<string, string>> = {
  "2026-01-01": "B8",
  "2026-01-31": "AF8",
  "2026-02-01": "AG8",
  "2026-02-02": "AH8",
  "2026-02-03": "AI8",
  "2026-02-28": "BH8",
  "2026-03-01": "BL8",
};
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
    incidents: [{ date: "2026-01-01", code: "E", creditedDays: 1 }],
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
    syntheticDateCells: z.record(z.string(), z.string()).optional(),
  })
  .strict();
const registeredProofSchema = z
  .object({
    requestId: z.string().uuid(),
    employee: z.literal("PHASE5TEST, EMPLOYEE"),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    code: z.enum(["E", "S", "V"]),
    cell: z.string().regex(/^[A-Z]{1,3}8$/),
    dates: z
      .array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/))
      .min(1)
      .optional(),
    cells: z
      .array(z.string().regex(/^[A-Z]{1,3}8$/))
      .min(1)
      .optional(),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    formulaSha256: z.string().regex(/^[a-f0-9]{64}$/),
    formulasSha256Before: z.string().regex(/^[a-f0-9]{64}$/),
    formulasSha256After: z.string().regex(/^[a-f0-9]{64}$/),
    excelVersion: z.string().regex(/^\d+(?:\.\d+)+$/),
    calculationState: z.literal(0),
    formulaResults: z.record(z.string(), z.number()),
    balances: z.record(z.string(), z.number()),
  })
  .strict();

type RecordSyncStatus = "PENDING_VALIDATION" | "APPLIED" | "FAILED";
type RecordSyncOutcome = { status: RecordSyncStatus; message: string };

function recordSyncStatus(eventType: string): RecordSyncStatus {
  if (eventType === "APPLIED") return "APPLIED";
  if (eventType === "FAILED" || eventType === "CONFLICT") return "FAILED";
  return "PENDING_VALIDATION";
}

function outcomeFromAudit(eventType: string, message: string | null): RecordSyncOutcome {
  return {
    status: recordSyncStatus(eventType),
    message: message ?? "Workbook records are awaiting review.",
  };
}

function fixtureOperationId(version: string) {
  const hex = version.slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 3) | 8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

async function isolatedRecordAcceptanceRoot() {
  const acceptanceEnabled =
    process.env["NODE_ENV"] === "test" ||
    process.env["LOA_PHASE5_ISOLATED_ACCEPTANCE"] === "true" ||
    process.env["LOA_PHASE6_ISOLATED_ACCEPTANCE"] === "true";
  if (!acceptanceEnabled) return null;
  if (process.env["DB_NAME"] !== isolatedRecordDatabase) {
    if (
      process.env["LOA_PHASE5_ISOLATED_ACCEPTANCE"] === "true" ||
      process.env["LOA_PHASE6_ISOLATED_ACCEPTANCE"] === "true"
    ) {
      throw new Error("Isolated record acceptance cannot run against this database.");
    }
    return null;
  }
  const configuredRoot =
    process.env[phase6AcceptanceRootKey] ?? process.env[phase5AcceptanceRootKey];
  if (!configuredRoot) return null;
  const acceptanceRoot = path.resolve(configuredRoot);
  if (
    !acceptanceRoot.toLowerCase().includes(`${path.sep}attendance-desktop${path.sep}acceptance-`)
  ) {
    throw new Error("Isolated record acceptance root is outside the approved test directory.");
  }
  const state = JSON.parse(
    (await readFile(path.join(acceptanceRoot, "isolated-db.json"), "utf8")).replace(/^\uFEFF/, ""),
  ) as { database: string; host: string; port: number; user: string };
  if (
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
  return acceptanceRoot;
}

async function hasVerifiedIsolatedFixture(input: {
  group: StaffGroup;
  version: string;
  bytes: Buffer;
  snapshot: WorkbookSyncSnapshot;
  profiles: Profile[];
  issues: Array<{ reason: string }>;
}) {
  const acceptanceRoot = await isolatedRecordAcceptanceRoot();
  if (!acceptanceRoot) return false;
  if (input.group !== "NON_TEACHING" || input.profiles.length !== 1) return false;
  const [profile] = input.profiles;
  if (
    profile?.sheet_row_number !== 8 ||
    profile.department_group !== "NON_TEACHING" ||
    normalizeAttendanceName(profile.normalized_full_name) !== "PHASE5TEST EMPLOYEE"
  ) {
    return false;
  }
  const fixtureDirectory = path.join(acceptanceRoot, "phase5-test", "fixtures");
  const actualHash = createHash("sha256").update(input.bytes).digest("hex");
  for (const fixture of fixtureNames) {
    let rawProof: string;
    try {
      rawProof = await readFile(path.join(fixtureDirectory, `${fixture}.proof.json`), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    let proof: z.infer<typeof proofSchema>;
    try {
      proof = proofSchema.parse(JSON.parse(rawProof.replace(/^\uFEFF/, "")));
    } catch {
      continue;
    }
    if (proof.sha256 !== actualHash || proof.sha256 !== input.version) continue;
    if (
      proof.workbook !== fixture ||
      proof.excelVersion !== "16.0" ||
      proof.formulasSha256Before !== proof.formulasSha256After ||
      formulaColumns.some((column) => typeof proof.formulaResults[`${column}8`] !== "number")
    ) {
      throw new Error("Native Excel calculation proof is incomplete or inconsistent.");
    }
    const expected = fixtureExpected[fixture];
    if (
      Object.entries(expected.formulaResults).some(
        ([cell, value]) => proof.formulaResults[cell] !== value,
      )
    ) {
      throw new Error("Native Excel results do not match the independent fixture balances.");
    }
    if (fixture === "records-invalid.xlsm") {
      if (
        !input.issues.some((issue) => issue.reason === "Attendance or leave code is unsupported.")
      ) {
        throw new Error(
          "Invalid-code fixture did not produce the expected extraction review issue.",
        );
      }
      return true;
    }
    const employee = input.snapshot.employees[0];
    if (input.snapshot.employees.length !== 1) {
      throw new Error("Extracted employee count differs from the fixture.");
    }
    if (employee?.sheetRowNumber !== 8 || employee.fullName !== "PHASE5TEST, EMPLOYEE") {
      throw new Error("Extracted employee identity differs from the fixture.");
    }
    if (employee.cycleStart !== "2026-01-01" || employee.cycleEnd !== "2026-12-31") {
      throw new Error("Extracted calendar differs from the fixture.");
    }
    if (JSON.stringify(employee.incidents) !== JSON.stringify(expected.incidents)) {
      throw new Error("Extracted attendance codes differ from the fixture.");
    }
    if (
      employee.balances.leavesThisMonth !== expected.formulaResults.NJ8 ||
      employee.balances.leavesThisYear !== expected.formulaResults.NK8 ||
      employee.balances.remainingEl !== expected.formulaResults.NW8 ||
      employee.balances.remainingSl !== expected.formulaResults.NX8 ||
      employee.balances.remainingVl !== expected.formulaResults.NY8
    ) {
      throw new Error("Extracted balance results differ from the native Excel proof.");
    }
    return true;
  }
  return false;
}

async function hasVerifiedRegisteredLeave(input: {
  proof: unknown;
  version: string;
  versionId: string;
  group: StaffGroup;
  snapshot: WorkbookSyncSnapshot;
  previous: WorkbookSyncSnapshot | null;
  previousSha256: string | null;
  profiles: Profile[];
  issues: Array<{ reason: string }>;
}) {
  const acceptanceRoot = await isolatedRecordAcceptanceRoot();
  if (!acceptanceRoot) return false;
  const parsedProof = registeredProofSchema.safeParse(input.proof);
  if (!parsedProof.success) {
    throw new Error("Native Excel calculation proof is missing or malformed.");
  }
  const proof = parsedProof.data;
  if (proof.requestId !== input.versionId || proof.sha256 !== input.version) {
    throw new Error("Native Excel proof is not bound to the registered workbook version.");
  }
  if (!input.previousSha256 || proof.sourceSha256 !== input.previousSha256) {
    throw new Error("Native Excel proof base version does not match the preceding registration.");
  }
  if (
    proof.formulasSha256Before !== proof.formulasSha256After ||
    proof.formulaSha256 !== proof.formulasSha256After
  ) {
    throw new Error("Native Excel formula evidence is inconsistent.");
  }
  const fixtureProof = proofSchema.parse(
    JSON.parse(
      (
        await readFile(
          path.join(acceptanceRoot, "phase5-test", "fixtures", "records-v1.xlsm.proof.json"),
          "utf8",
        )
      ).replace(/^\uFEFF/, ""),
    ),
  );
  if (
    fixtureProof.workbook !== "records-v1.xlsm" ||
    fixtureProof.formulasSha256After !== proof.formulaSha256 ||
    proof.excelVersion !== fixtureProof.excelVersion ||
    proof.calculationState !== fixtureProof.calculationState
  ) {
    throw new Error("Native Excel calculation evidence differs from the validated fixture.");
  }
  const result = (column: string) => {
    const value = proof.formulaResults[`${column}8`];
    if (typeof value !== "number") {
      throw new Error("Native Excel formula results are incomplete.");
    }
    return value;
  };
  const expectedBalances = {
    leavesThisMonth: result("NJ"),
    leavesThisYear: result("NK"),
    remainingEl: result("NW"),
    remainingSl: result("NX"),
    remainingVl: result("NY"),
  };
  for (const column of formulaColumns) {
    if (typeof proof.formulaResults[`${column}8`] !== "number") {
      throw new Error("Native Excel formula results are incomplete.");
    }
  }
  if (
    proof.balances["NJ"] !== expectedBalances.leavesThisMonth ||
    proof.balances["NK"] !== expectedBalances.leavesThisYear ||
    proof.balances["NW"] !== expectedBalances.remainingEl ||
    proof.balances["NX"] !== expectedBalances.remainingSl ||
    proof.balances["NY"] !== expectedBalances.remainingVl
  ) {
    throw new Error("Native Excel stored balance evidence is inconsistent.");
  }
  if (input.group !== "NON_TEACHING" || input.profiles.length !== 1) {
    throw new Error("Native Excel employee mapping is ambiguous.");
  }
  const [profile] = input.profiles;
  if (
    profile?.sheet_row_number !== 8 ||
    profile.department_group !== "NON_TEACHING" ||
    normalizeAttendanceName(profile.normalized_full_name) !== "PHASE5TEST EMPLOYEE" ||
    input.issues.length
  ) {
    throw new Error("Native Excel employee mapping differs from the isolated fixture.");
  }
  const employee = input.snapshot.employees[0];
  if (
    input.snapshot.employees.length !== 1 ||
    employee?.sheetRowNumber !== 8 ||
    employee.fullName !== "PHASE5TEST, EMPLOYEE" ||
    employee.cycleStart !== "2026-01-01" ||
    employee.cycleEnd !== "2026-12-31"
  ) {
    throw new Error("Native Excel extracted employee differs from the isolated fixture.");
  }
  if (
    employee.balances.leavesThisMonth !== expectedBalances.leavesThisMonth ||
    employee.balances.leavesThisYear !== expectedBalances.leavesThisYear ||
    employee.balances.remainingEl !== expectedBalances.remainingEl ||
    employee.balances.remainingSl !== expectedBalances.remainingSl ||
    employee.balances.remainingVl !== expectedBalances.remainingVl
  ) {
    throw new Error("Native Excel extracted balances differ from the calculation proof.");
  }
  const proofDates = proof.dates ?? [proof.date];
  const proofCells = proof.cells ?? [proof.cell];
  if (
    proofDates.length !== proofCells.length ||
    proof.date !== proofDates[0] ||
    proof.cell !== proofCells[0] ||
    proofDates.some((date, index) => proofCells[index] !== isolatedLeaveCellByDate[date]) ||
    new Set(proofDates).size !== proofDates.length
  ) {
    throw new Error("Native Excel proof dates and cells do not match the validated mapping.");
  }
  const priorIncidents = input.previous?.employees[0]?.incidents ?? [];
  const priorDates = new Set(priorIncidents.map((incident) => incident.date));
  if (proofDates.some((date) => priorDates.has(date))) {
    throw new Error("Native Excel proof repeats an existing attendance date.");
  }
  const expectedIncidents = [
    ...priorIncidents,
    ...proofDates.map((date) => ({
      date,
      code: proof.code,
      creditedDays: ATTENDANCE_CODES[proof.code].creditedDays,
    })),
  ].sort((left, right) => left.date.localeCompare(right.date));
  const actualIncidents = [...employee.incidents].sort((left, right) =>
    left.date.localeCompare(right.date),
  );
  if (JSON.stringify(actualIncidents) !== JSON.stringify(expectedIncidents)) {
    throw new Error("Native Excel extracted attendance codes differ from the calculation proof.");
  }
  return true;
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
  const rowByProfileId = new Map(profiles.map((p) => [p.id, p.sheet_row_number]));
  const actualBySlot = new Map(
    incidents
      .filter((incident) => incident.is_active)
      .map((incident) => [
        `${rowByProfileId.get(incident.profile_id) ?? incident.profile_id}:${String(incident.incident_date).slice(0, 10)}`,
        { code: incident.code, creditedDays: Number(incident.credited_days) },
      ]),
  );
  const expectedBySlot = new Map(
    expected.employees.flatMap((employee) =>
      employee.incidents.map(
        (incident) =>
          [
            `${employee.sheetRowNumber}:${incident.date}`,
            { code: incident.code, creditedDays: incident.creditedDays },
          ] as const,
      ),
    ),
  );
  const sortEntries = (map: Map<string, { code: string; creditedDays: number }>) =>
    [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  if (JSON.stringify(sortEntries(actualBySlot)) !== JSON.stringify(sortEntries(expectedBySlot))) {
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
  workbookId?: string;
  versionId?: string;
  releaseLeaveRequestId?: string;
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
        if (input.releaseLeaveRequestId) {
          await run(
            `UPDATE leave_requests SET sync_status='excel_synced',sync_error=NULL
             WHERE id=? AND status='approved' AND credited=1
               AND sync_status IN ('excel_registered','excel_synced')`,
            [input.releaseLeaveRequestId],
            db,
          );
        }
        return;
      }
      if (input.workbookId && input.versionId) {
        const [latest] = await all<Array<RowDataPacket & { id: string }>>(
          `SELECT id FROM attendance_workbook_versions
           WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1 FOR UPDATE`,
          [input.workbookId],
          db,
        );
        if (latest?.id !== input.versionId) {
          throw new WorkbookSyncConflictError(
            "The registered workbook version changed before records could be applied.",
          );
        }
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

      const storedByProfile = new Map<string, (typeof storedIncidents)[number][]>();
      for (const incident of storedIncidents) {
        const list = storedByProfile.get(incident.profile_id);
        if (list) list.push(incident);
        else storedByProfile.set(incident.profile_id, [incident]);
      }

      for (const employee of input.incoming.employees) {
        const profile = profileByRow.get(employee.sheetRowNumber)!;
        const profileChanged =
          String(profile.cycle_start).slice(0, 10) !== employee.cycleStart ||
          String(profile.cycle_end).slice(0, 10) !== employee.cycleEnd ||
          Number(profile.leaves_this_month) !== employee.balances.leavesThisMonth ||
          Number(profile.leaves_this_year) !== employee.balances.leavesThisYear ||
          Number(profile.remaining_el) !== employee.balances.remainingEl ||
          Number(profile.remaining_sl) !== employee.balances.remainingSl ||
          Number(profile.remaining_vl) !== employee.balances.remainingVl ||
          (employee.balances.remainingBl !== null &&
            Number(profile.remaining_bl) !== employee.balances.remainingBl);
        if (profileChanged) {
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
        }
        const profileIncidents = storedByProfile.get(profile.id) ?? [];
        const oldByDate = new Map(
          profileIncidents.map((incident) => [
            String(incident.incident_date).slice(0, 10),
            incident,
          ]),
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
        for (const old of profileIncidents) {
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
      if (input.releaseLeaveRequestId) {
        const released = await run(
          `UPDATE leave_requests SET sync_status='excel_synced',sync_error=NULL
           WHERE id=? AND status='approved' AND credited=1 AND sync_status='excel_registered'`,
          [input.releaseLeaveRequestId],
          db,
        );
        if (released.affectedRows !== 1) {
          throw new Error("The approved leave request is not awaiting record synchronization.");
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
  const configuredRoot = process.env[phase5AcceptanceRootKey];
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
  nativeProof?: unknown;
  releaseLeaveRequestId?: string;
}): Promise<RecordSyncOutcome> {
  const eventKey = `records:${input.versionId}`;
  const previousAttempt = await all<
    Array<RowDataPacket & { event_type: string; message: string | null }>
  >(
    `SELECT event_type,message FROM attendance_workbook_sync_audit_events
     WHERE operation_id=? AND event_key=?`,
    [input.operationId, eventKey],
  );
  if (previousAttempt[0]) {
    return outcomeFromAudit(previousAttempt[0].event_type, previousAttempt[0].message);
  }

  const [versions, previous, profiles, latest] = await Promise.all([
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
       FROM hr_sheet_profiles WHERE department_group=? AND is_active=1`,
      [input.group],
    ),
    all<Array<RowDataPacket & { id: string }>>(
      `SELECT id FROM attendance_workbook_versions
       WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1`,
      [input.workbookId],
    ),
  ]);
  const current = versions[0];
  if (!current) throw new Error("The registered workbook version is missing.");
  const capturedAt = (version: Version) =>
    new Date(version.created_at.replace(" ", "T")).toISOString();
  const common = {
    operationId: input.operationId,
    eventKey,
    group: input.group,
    actorId: input.actorId,
    sourceVersion: current.sha256,
  };
  const alreadyApplied = await all<
    Array<
      RowDataPacket & {
        operation_id: string;
        payload_hash: string;
        rows_seen: number;
        message: string | null;
      }
    >
  >(
    `SELECT operation_id,payload_hash,rows_seen,message
     FROM attendance_workbook_sync_audit_events
     WHERE event_key=? AND source_version=? AND department_group=? AND event_type='APPLIED'
     ORDER BY created_at DESC LIMIT 1`,
    [eventKey, current.sha256, input.group],
  );
  if (alreadyApplied[0]) {
    const message =
      "This registered workbook version was already applied; no repeat writes were made.";
    await recordWorkbookSyncAuditEvent({
      ...common,
      payloadHash: alreadyApplied[0].payload_hash,
      eventType: "APPLIED",
      rowsSeen: alreadyApplied[0].rows_seen,
      changesDetected: 0,
      details: {
        workbookId: input.workbookId,
        versionId: input.versionId,
        duplicateVersion: true,
        appliedOperationId: alreadyApplied[0].operation_id,
      },
      message,
    });
    if (input.releaseLeaveRequestId) {
      await run(
        `UPDATE leave_requests SET sync_status='excel_synced',sync_error=NULL
         WHERE id=? AND status='approved' AND credited=1
           AND sync_status IN ('excel_registered','excel_error','excel_synced')`,
        [input.releaseLeaveRequestId],
      );
    }
    return { status: "APPLIED", message };
  }
  if (latest[0]?.id !== input.versionId) {
    const message = "A newer registered workbook version exists; this version was not applied.";
    await recordWorkbookSyncAuditEvent({
      ...common,
      payloadHash: current.sha256,
      eventType: "CONFLICT",
      rowsSeen: 0,
      changesDetected: 0,
      details: {
        workbookId: input.workbookId,
        versionId: input.versionId,
        latestVersionId: latest[0]?.id ?? null,
        blockers: ["STALE_WORKBOOK_VERSION"],
      },
      message,
    });
    return { status: "FAILED", message };
  }

  const uploadedHash = createHash("sha256").update(input.bytes).digest("hex");
  const storedPath = path.join(
    input.root,
    "registered",
    current.cycle_id,
    input.workbookId,
    `${current.id}.xlsm`,
  );
  const storedBytes = await readFile(storedPath);
  const storedHash = createHash("sha256").update(storedBytes).digest("hex");
  if (
    current.id !== input.versionId ||
    current.sha256 !== uploadedHash ||
    current.sha256 !== storedHash
  ) {
    const message = "Registered workbook bytes failed version integrity verification.";
    await recordWorkbookSyncAuditEvent({
      ...common,
      payloadHash: current.sha256,
      eventType: "FAILED",
      rowsSeen: 0,
      changesDetected: 0,
      details: { workbookId: input.workbookId, versionId: input.versionId },
      message,
    });
    return { status: "FAILED", message };
  }

  let extraction: Awaited<ReturnType<typeof extractAttendanceWorkbook>>;
  try {
    extraction = await extractAttendanceWorkbook(storedBytes, {
      group: input.group,
      version: current.sha256,
      capturedAt: capturedAt(current),
    });
  } catch {
    const message =
      "Excel record extraction failed; the workbook version is saved and records were not applied.";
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
      message,
    });
    return { status: "FAILED", message };
  }
  const cycleMismatch =
    !["CALENDAR_YEAR", "ACADEMIC_CYCLE"].includes(current.cycle_type) ||
    extraction.cycleStart !== String(current.starts_on).slice(0, 10) ||
    extraction.cycleEnd !== String(current.ends_on).slice(0, 10);
  if (cycleMismatch) {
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
    try {
      const bytes = await readFile(file);
      if (createHash("sha256").update(bytes).digest("hex") !== previous[0].sha256) {
        throw new Error("The prior registered workbook failed its integrity check.");
      }
      prior = await extractAttendanceWorkbook(bytes, {
        group: input.group,
        version: previous[0].sha256,
        capturedAt: capturedAt(previous[0]),
      });
    } catch {
      baselineError = true;
    }
  }

  let isolatedFixture = false;
  try {
    isolatedFixture =
      input.nativeProof !== undefined
        ? await hasVerifiedRegisteredLeave({
            proof: input.nativeProof,
            version: current.sha256,
            versionId: input.versionId,
            group: input.group,
            snapshot: extraction.snapshot,
            previous: prior?.snapshot ?? null,
            previousSha256: previous[0]?.sha256 ?? null,
            profiles,
            issues: extraction.issues,
          })
        : await hasVerifiedIsolatedFixture({
            group: input.group,
            version: current.sha256,
            bytes: storedBytes,
            snapshot: extraction.snapshot,
            profiles,
            issues: extraction.issues,
          });
  } catch (error) {
    const reason =
      error instanceof Error &&
      /^(?:Native Excel|Extracted employee|Extracted calendar|Extracted attendance codes|Extracted balance results)/.test(
        error.message,
      )
        ? error.message
        : "Isolated proof integrity check failed.";
    const message = `${reason} No records were applied.`;
    await recordWorkbookSyncAuditEvent({
      ...common,
      payloadHash: current.sha256,
      eventType: "FAILED",
      rowsSeen: extraction.rowsSeen,
      changesDetected: 0,
      details: {
        workbookId: input.workbookId,
        versionId: input.versionId,
        proofFailure: reason,
      },
      message,
    });
    return { status: "FAILED", message };
  }

  if (isExcelAuthoritative() && input.actorId !== null && !cycleMismatch) {
    try {
      const synced = await syncVerifiedWorkbookRecords({
        root: input.root,
        workbookId: input.workbookId,
        versionId: input.versionId,
        operationId: input.operationId,
        actorId: input.actorId,
        group: input.group,
        ...(input.releaseLeaveRequestId
          ? { releaseLeaveRequestId: input.releaseLeaveRequestId }
          : {}),
        allowPartialValidatedRows: true,
      });
      const skipped = synced.skippedRows.length;
      return {
        status: "APPLIED",
        message:
          skipped > 0
            ? `Workbook Synced; ${synced.employeesSynced} validated employees applied (${skipped} unresolved rows held for HR).`
            : `Workbook Synced; ${synced.employeesSynced} validated Excel records applied.`,
      };
    } catch (error) {
      return {
        status: "FAILED",
        message: error instanceof Error ? error.message : "Excel record synchronization failed.",
      };
    }
  }

  const generalizedIsolated =
    process.env["LOA_EXCEL_GENERALIZED_ISOLATED"] === "1" &&
    (await isIsolatedMappingEnvironment()) &&
    extraction.issues.length === 0 &&
    !baselineError &&
    !prior?.issues.length &&
    !cycleMismatch;
  const allowApply = isolatedFixture || generalizedIsolated;
  const profileMappings = profiles.map((profile) => ({
    group: profile.department_group,
    profileId: profile.id,
    sheetRowNumber: profile.sheet_row_number,
    normalizedFullName: profile.normalized_full_name,
  }));
  const plan = prepareWorkbookSyncPlan({
    operationId: input.operationId,
    actorId: input.actorId,
    expectedTargetVersion: previous[0]?.sha256 ?? current.sha256,
    currentTargetVersion: previous[0]?.sha256 ?? current.sha256,
    baseline: prior?.snapshot ?? null,
    current: prior?.snapshot ?? null,
    incoming: extraction.snapshot,
    profiles: profileMappings,
    calendarMappingValidated: allowApply,
    leaveCalculationFreshnessValidated: allowApply,
    sourceArbitrationValidated: allowApply,
    preserveUnknownBirthdayBalance: allowApply,
  });
  const reviewBlockers = [...plan.blockers];
  if (extraction.issues.length) reviewBlockers.push("WORKBOOK_EXTRACTION_REVIEW_REQUIRED");
  if (baselineError || prior?.issues.length) {
    reviewBlockers.push("BASELINE_EXTRACTION_REVIEW_REQUIRED");
  }
  const hasReviewIssues =
    extraction.issues.length > 0 || baselineError || Boolean(prior?.issues.length) || cycleMismatch;
  const canApply = plan.status === "READY" && !hasReviewIssues && input.actorId !== null;

  if (canApply) {
    try {
      await applyWorkbookSyncPlan({
        plan,
        incoming: extraction.snapshot,
        expectedCurrent: prior?.snapshot ?? null,
        actorId: input.actorId!,
        eventKey,
        workbookId: input.workbookId,
        versionId: input.versionId,
        ...(input.releaseLeaveRequestId
          ? { releaseLeaveRequestId: input.releaseLeaveRequestId }
          : {}),
        ...(process.env["LOA_PHASE5_TEST_FAIL_AFTER_MUTATIONS"] === "1"
          ? { failAfterMutations: 1 }
          : {}),
      });
      if (generalizedIsolated) {
        const workingDates = Object.entries(extraction.workdays)
          .filter(([, isWorkday]) => isWorkday)
          .map(([date]) => date)
          .sort();
        await run(
          `INSERT INTO attendance_workday_calendars
           (department_group,cycle_start,cycle_end,working_dates,synced_at)
           VALUES (?,?,?,?,CURRENT_TIMESTAMP(3))
           ON DUPLICATE KEY UPDATE cycle_start=VALUES(cycle_start),cycle_end=VALUES(cycle_end),
             working_dates=VALUES(working_dates),synced_at=CURRENT_TIMESTAMP(3)`,
          [input.group, extraction.cycleStart, extraction.cycleEnd, JSON.stringify(workingDates)],
        );
      }
      return {
        status: "APPLIED",
        message: "Workbook Synced; validated Excel records were applied transactionally.",
      };
    } catch (error) {
      const conflict = error instanceof WorkbookSyncConflictError;
      const message = conflict
        ? "Records Sync Failed: the database baseline or workbook version changed; no partial writes were committed."
        : "Records Sync Failed: the MySQL transaction rolled back; the workbook version remains saved.";
      await recordWorkbookSyncAuditEvent({
        ...common,
        payloadHash: plan.payloadHash,
        eventType: conflict ? "CONFLICT" : "FAILED",
        rowsSeen: extraction.rowsSeen,
        changesDetected: plan.changes.length,
        details: {
          workbookId: input.workbookId,
          versionId: input.versionId,
          reason: conflict ? "baseline_or_version_conflict" : "transaction_rolled_back",
        },
        message,
      });
      return { status: "FAILED", message };
    }
  }

  const eventType = plan.status === "CONFLICT" ? "CONFLICT" : "BLOCKED";
  const message =
    plan.status === "CONFLICT"
      ? "Records Sync Failed: concurrent workbook or employee data changes require review."
      : "Workbook Synced; Records Pending Validation. Employee records were not changed.";
  await recordWorkbookSyncAuditEvent({
    ...common,
    payloadHash: plan.payloadHash,
    eventType,
    rowsSeen: extraction.rowsSeen,
    changesDetected: plan.changes.length,
    details: {
      workbookId: input.workbookId,
      versionId: input.versionId,
      validatedRows: extraction.snapshot.employees.length,
      blockers: [...new Set(reviewBlockers)],
      issues: extraction.issues.slice(0, 20),
      issueCount: extraction.issues.length,
      baselineIssueCount: baselineError ? 1 : (prior?.issues.length ?? 0),
      changedKeys: plan.changes.map((change) => change.key).slice(0, 100),
      conflictKeys: plan.conflicts.map((conflict) => conflict.key).slice(0, 100),
      employeeMappings: plan.employeeMappings.mappings
        .map(({ sheetRowNumber, status }) => ({ sheetRowNumber, status }))
        .slice(0, 100),
    },
    message,
  });
  return outcomeFromAudit(eventType, message);
}

/**
 * Generalized Excel-to-MySQL record synchronization across BASIC_ED, COLLEGE, and NON_TEACHING.
 * Reuses extractAttendanceWorkbook, prepareWorkbookSyncPlan, and applyWorkbookSyncPlan without
 * synthetic-only employee/date hardcoding. Enforces server-side isolated execution guard while
 * HR_CALENDAR_VALIDATION_REQUIRED and ATTENDANCE_SOURCE_ARBITRATION_REQUIRED remain active.
 */
export async function syncVerifiedWorkbookRecords(input: {
  root: string;
  workbookId: string;
  versionId: string;
  operationId: string;
  actorId: string;
  group: StaffGroup;
  releaseLeaveRequestId?: string;
  allowPartialValidatedRows?: boolean;
}) {
  if (!(await isMappingWriteAllowed())) {
    throw new Error(
      "Generalized Excel record synchronization is held while HR_CALENDAR_VALIDATION_REQUIRED and ATTENDANCE_SOURCE_ARBITRATION_REQUIRED remain active.",
    );
  }
  const eventKey = `records:${input.versionId}`;
  const [alreadyApplied] = await all<Array<RowDataPacket & { event_type: string }>>(
    `SELECT event_type FROM attendance_workbook_sync_audit_events
     WHERE operation_id=? AND event_key=? AND event_type='APPLIED' LIMIT 1`,
    [input.operationId, eventKey],
  );
  if (alreadyApplied) {
    return {
      duplicate: true,
      cycleStart: "",
      cycleEnd: "",
      selectedMonthIso: null,
      sectionLabels: [],
      employeesSynced: 0,
      skippedRows: [],
    };
  }
  const [latest] = await all<Version[]>(
    `SELECT v.id,v.sha256,v.version_number,v.created_at,r.cycle_id,c.starts_on,c.ends_on,c.cycle_type
     FROM attendance_workbook_versions v
     JOIN attendance_workbook_registry r ON r.id=v.workbook_id
     JOIN attendance_workbook_cycles c ON c.id=r.cycle_id
     WHERE v.workbook_id=? AND r.department_group=?
     ORDER BY v.version_number DESC LIMIT 1`,
    [input.workbookId, input.group],
  );
  if (!latest) throw new Error("No registered workbook version exists for this classification.");
  if (latest.id !== input.versionId) {
    throw new WorkbookSyncConflictError(
      "The registered workbook version is stale; revalidate against the latest version.",
    );
  }
  const filePath = path.join(
    input.root,
    "registered",
    latest.cycle_id,
    input.workbookId,
    `${latest.id}.xlsm`,
  );
  const bytes = await readFile(filePath);
  const extracted = await extractAttendanceWorkbook(bytes, {
    group: input.group,
    version: latest.sha256,
    capturedAt: new Date(String(latest.created_at)).toISOString(),
  });
  if (extracted.issues.length > 0 && !input.allowPartialValidatedRows) {
    throw new Error(
      `Workbook has ${extracted.issues.length} unresolved validation issue(s) (${extracted.issues[0]!.cell}: ${extracted.issues[0]!.reason}).`,
    );
  }
  const activeProfiles = await all<SyncProfile[]>(
    `SELECT * FROM hr_sheet_profiles WHERE department_group=? AND is_active=1 ORDER BY sheet_row_number`,
    [input.group],
  );
  const byRow = new Map(activeProfiles.map((p) => [p.sheet_row_number, p]));
  const nameCounts = new Map<string, number>();
  for (const emp of extracted.snapshot.employees) {
    const norm = normalizeAttendanceName(emp.fullName);
    nameCounts.set(norm, (nameCounts.get(norm) ?? 0) + 1);
  }
  const matchedProfiles: SyncProfile[] = [];
  const validatedEmployees: WorkbookSyncSnapshot["employees"] = [];
  const skippedRows: Array<{ row: number; reason: string }> = [];
  for (const emp of extracted.snapshot.employees) {
    const norm = normalizeAttendanceName(emp.fullName);
    if ((nameCounts.get(norm) ?? 0) > 1) {
      if (input.allowPartialValidatedRows) {
        skippedRows.push({ row: emp.sheetRowNumber, reason: "duplicate_normalized_name" });
        continue;
      }
      throw new Error(`Duplicate normalized employee name in workbook: ${emp.fullName}.`);
    }
    const profile = byRow.get(emp.sheetRowNumber);
    if (!profile || normalizeAttendanceName(profile.normalized_full_name) !== norm) {
      if (input.allowPartialValidatedRows) {
        skippedRows.push({ row: emp.sheetRowNumber, reason: "unverified_employee_mapping" });
        continue;
      }
      throw new Error(
        `Unverified employee mapping at ${input.group} STAFF row ${emp.sheetRowNumber} (${emp.fullName}).`,
      );
    }
    matchedProfiles.push(profile);
    validatedEmployees.push(emp);
  }
  const filteredIncoming: WorkbookSyncSnapshot = {
    ...extracted.snapshot,
    employees: validatedEmployees,
  };
  const storedIncidents = matchedProfiles.length
    ? await all<SyncIncident[]>(
        `SELECT * FROM attendance_leave_incidents
         WHERE profile_id IN (${matchedProfiles.map(() => "?").join(",")})
           AND is_active=1 AND incident_date BETWEEN ? AND ?`,
        [...matchedProfiles.map((p) => p.id), extracted.cycleStart, extracted.cycleEnd],
      )
    : [];
  const currentSnapshot: WorkbookSyncSnapshot = {
    group: input.group,
    version: latest.sha256,
    capturedAt: extracted.snapshot.capturedAt,
    employees: matchedProfiles.map((p) => ({
      sheetRowNumber: p.sheet_row_number,
      fullName: p.full_name,
      cycleStart: String(p.cycle_start).slice(0, 10),
      cycleEnd: String(p.cycle_end).slice(0, 10),
      balances: {
        leavesThisMonth: Number(p.leaves_this_month),
        leavesThisYear: Number(p.leaves_this_year),
        remainingEl: Number(p.remaining_el),
        remainingSl: Number(p.remaining_sl),
        remainingVl: Number(p.remaining_vl),
        remainingBl: null,
      },
      incidents: storedIncidents
        .filter((i) => i.profile_id === p.id)
        .map((i) => ({
          date: String(i.incident_date).slice(0, 10),
          code: i.code as WorkbookSyncSnapshot["employees"][number]["incidents"][number]["code"],
          creditedDays: Number(i.credited_days),
        })),
    })),
  };
  const plan = prepareWorkbookSyncPlan({
    operationId: input.operationId,
    actorId: input.actorId,
    expectedTargetVersion: latest.sha256,
    currentTargetVersion: latest.sha256,
    baseline: currentSnapshot,
    current: currentSnapshot,
    incoming: filteredIncoming,
    profiles: matchedProfiles.map((p) => ({
      group: p.department_group,
      profileId: p.id,
      sheetRowNumber: p.sheet_row_number,
      normalizedFullName: p.normalized_full_name,
    })),
    calendarMappingValidated: true,
    leaveCalculationFreshnessValidated: true,
    preserveUnknownBirthdayBalance: true,
    sourceArbitrationValidated: true,
  });
  const applied = await applyWorkbookSyncPlan({
    plan,
    incoming: filteredIncoming,
    expectedCurrent: currentSnapshot,
    actorId: input.actorId,
    eventKey: `records:${latest.id}`,
    workbookId: input.workbookId,
    versionId: latest.id,
    ...(input.releaseLeaveRequestId ? { releaseLeaveRequestId: input.releaseLeaveRequestId } : {}),
  });
  // Persist the workbook's verified workday calendar for this classification/cycle.
  const workingDates = Object.entries(extracted.workdays)
    .filter(([, isWorkday]) => isWorkday)
    .map(([date]) => date)
    .sort();
  await run(
    `INSERT INTO attendance_workday_calendars
     (department_group,cycle_start,cycle_end,working_dates,synced_at)
     VALUES (?,?,?,?,CURRENT_TIMESTAMP(3))
     ON DUPLICATE KEY UPDATE cycle_start=VALUES(cycle_start),cycle_end=VALUES(cycle_end),
       working_dates=VALUES(working_dates),synced_at=CURRENT_TIMESTAMP(3)`,
    [input.group, extracted.cycleStart, extracted.cycleEnd, JSON.stringify(workingDates)],
  );
  return {
    ...applied,
    cycleStart: extracted.cycleStart,
    cycleEnd: extracted.cycleEnd,
    selectedMonthIso: extracted.selectedMonthIso,
    sectionLabels: extracted.sectionLabels,
    employeesSynced: validatedEmployees.length,
    skippedRows,
  };
}
