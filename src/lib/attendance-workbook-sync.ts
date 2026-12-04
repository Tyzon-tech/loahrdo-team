import { createHash } from "node:crypto";
import { normalizeAttendanceName } from "@/lib/attendance";
import { ATTENDANCE_CODES, STAFF_GROUPS, type StaffGroup } from "@/lib/late-absences";
import { z } from "zod";

import {
  validateWorkbookLeaveCode,
  workbookCycleRange,
  workbookDateToColumn,
  workbookOffsetToDate,
} from "@/lib/attendance-workbook-calendar";
export {
  validateWorkbookLeaveCode,
  workbookCycleRange,
  workbookDateToColumn,
  workbookOffsetToDate,
};

// Do not remove until HR and management approve the XLSM-versus-Sheets source of truth.
const SOURCE_ARBITRATION_BLOCKER = "ATTENDANCE_SOURCE_ARBITRATION_REQUIRED";

const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "Use a real calendar date in YYYY-MM-DD format.");

const tenthSchema = z
  .number()
  .finite()
  .refine((value) => Math.abs(value * 10 - Math.round(value * 10)) < 1e-8);

const employeeSchema = z
  .object({
    sheetRowNumber: z.number().int().min(8).max(5000),
    fullName: z
      .string()
      .min(1)
      .max(190)
      .refine((value) => value.trim().length > 0, "Employee name cannot be blank."),
    cycleStart: isoDateSchema,
    cycleEnd: isoDateSchema,
    balances: z
      .object({
        leavesThisMonth: tenthSchema,
        leavesThisYear: tenthSchema,
        remainingEl: tenthSchema,
        remainingSl: tenthSchema,
        remainingVl: tenthSchema,
        remainingBl: tenthSchema.nullable(),
      })
      .strict(),
    incidents: z
      .array(
        z
          .object({
            date: isoDateSchema,
            code: z
              .string()
              .min(1)
              .max(12)
              .refine((code) => Object.hasOwn(ATTENDANCE_CODES, code)),
            creditedDays: tenthSchema,
          })
          .strict(),
      )
      .max(372),
  })
  .strict()
  .superRefine((employee, context) => {
    if (employee.cycleStart > employee.cycleEnd) {
      context.addIssue({
        code: "custom",
        path: ["cycleEnd"],
        message: "Cycle end precedes start.",
      });
    }
    const dates = new Set<string>();
    for (const [index, incident] of employee.incidents.entries()) {
      if (incident.date < employee.cycleStart || incident.date > employee.cycleEnd) {
        context.addIssue({
          code: "custom",
          path: ["incidents", index, "date"],
          message: "Incident date falls outside the employee cycle.",
        });
      }
      if (dates.has(incident.date)) {
        context.addIssue({
          code: "custom",
          path: ["incidents", index, "date"],
          message: "An employee cannot have duplicate incident dates.",
        });
      }
      dates.add(incident.date);
    }
  });

export const workbookSyncSnapshotSchema = z
  .object({
    group: z.enum(STAFF_GROUPS),
    version: z.string().regex(/^[a-f0-9]{64}$/),
    capturedAt: z.iso.datetime(),
    employees: z.array(employeeSchema).max(5000),
  })
  .strict()
  .superRefine((snapshot, context) => {
    const rows = new Set<number>();
    for (const [index, employee] of snapshot.employees.entries()) {
      if (rows.has(employee.sheetRowNumber)) {
        context.addIssue({
          code: "custom",
          path: ["employees", index, "sheetRowNumber"],
          message: "Workbook employee rows must be unique.",
        });
      }
      rows.add(employee.sheetRowNumber);
    }
  });

export type WorkbookSyncEmployee = z.infer<typeof employeeSchema>;
export type WorkbookSyncSnapshot = z.infer<typeof workbookSyncSnapshotSchema>;

export interface WorkbookProfileMapping {
  group: StaffGroup;
  profileId: string;
  sheetRowNumber: number;
  normalizedFullName: string;
}

export interface EmployeeMappingResult {
  mappings: Array<{
    sheetRowNumber: number;
    profileId: string | null;
    status: "MATCHED" | "NEW_ROW_REQUIRES_HR_MAPPING" | "IDENTITY_CHANGED";
  }>;
  duplicateNameRows: number[][];
}

export function mapWorkbookEmployees(
  group: StaffGroup,
  employees: readonly WorkbookSyncSnapshot["employees"][number][],
  profiles: readonly WorkbookProfileMapping[],
): EmployeeMappingResult {
  const profilesByRow = new Map<number, WorkbookProfileMapping>();
  for (const profile of profiles) {
    if (profile.group !== group) {
      throw new Error("Employee mappings must belong to the incoming staff group.");
    }
    if (profilesByRow.has(profile.sheetRowNumber)) {
      throw new Error(
        `Multiple existing profiles are mapped to STAFF row ${profile.sheetRowNumber}.`,
      );
    }
    profilesByRow.set(profile.sheetRowNumber, profile);
  }

  const nameRows = new Map<string, number[]>();
  for (const employee of employees) {
    const key = normalizeAttendanceName(employee.fullName);
    nameRows.set(key, [...(nameRows.get(key) ?? []), employee.sheetRowNumber]);
  }

  return {
    mappings: employees.map((employee) => {
      const current = profilesByRow.get(employee.sheetRowNumber);
      if (!current) {
        return {
          sheetRowNumber: employee.sheetRowNumber,
          profileId: null,
          status: "NEW_ROW_REQUIRES_HR_MAPPING",
        };
      }
      if (
        normalizeAttendanceName(current.normalizedFullName) !==
        normalizeAttendanceName(employee.fullName)
      ) {
        return {
          sheetRowNumber: employee.sheetRowNumber,
          profileId: null,
          status: "IDENTITY_CHANGED",
        };
      }
      return {
        sheetRowNumber: employee.sheetRowNumber,
        profileId: current.profileId,
        status: "MATCHED",
      };
    }),
    duplicateNameRows: [...nameRows.values()].filter((rows) => rows.length > 1),
  };
}

export interface WorkbookSyncChange {
  key: string;
  before: unknown;
  after: unknown;
  kind: "EMPLOYEE" | "INCIDENT";
}

export interface WorkbookSyncConflict {
  key: string;
  base: unknown;
  current: unknown;
  incoming: unknown;
}

function flattenSnapshot(snapshot: WorkbookSyncSnapshot | null) {
  const fields = new Map<string, unknown>();
  if (!snapshot) return fields;
  for (const employee of snapshot.employees) {
    const prefix = `employee:${employee.sheetRowNumber}`;
    fields.set(`${prefix}:present`, true);
    fields.set(`${prefix}:fullName`, employee.fullName);
    fields.set(`${prefix}:cycleStart`, employee.cycleStart);
    fields.set(`${prefix}:cycleEnd`, employee.cycleEnd);
    for (const [name, value] of Object.entries(employee.balances)) {
      fields.set(`${prefix}:balance:${name}`, value);
    }
    for (const incident of employee.incidents) {
      const incidentPrefix = `incident:${employee.sheetRowNumber}:${incident.date}`;
      fields.set(`${incidentPrefix}:code`, incident.code);
      fields.set(`${incidentPrefix}:creditedDays`, incident.creditedDays);
    }
  }
  return fields;
}

function equalValue(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function detectWorkbookSyncChanges(
  current: WorkbookSyncSnapshot | null,
  incoming: WorkbookSyncSnapshot,
): WorkbookSyncChange[] {
  const before = flattenSnapshot(current);
  const after = flattenSnapshot(incoming);
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys]
    .filter((key) => !equalValue(before.get(key), after.get(key)))
    .sort()
    .map((key) => ({
      key,
      before: before.get(key),
      after: after.get(key),
      kind: key.startsWith("incident:") ? "INCIDENT" : "EMPLOYEE",
    }));
}

export function detectWorkbookSyncConflicts(
  baseline: WorkbookSyncSnapshot | null,
  current: WorkbookSyncSnapshot | null,
  incoming: WorkbookSyncSnapshot,
): WorkbookSyncConflict[] {
  const baseFields = flattenSnapshot(baseline);
  const currentFields = flattenSnapshot(current);
  const incomingFields = flattenSnapshot(incoming);
  const keys = new Set([...baseFields.keys(), ...currentFields.keys(), ...incomingFields.keys()]);
  return [...keys]
    .filter((key) => {
      const base = baseFields.get(key);
      const currentValue = currentFields.get(key);
      const incomingValue = incomingFields.get(key);
      return (
        !equalValue(base, currentValue) &&
        !equalValue(base, incomingValue) &&
        !equalValue(currentValue, incomingValue)
      );
    })
    .sort()
    .map((key) => ({
      key,
      base: baseFields.get(key),
      current: currentFields.get(key),
      incoming: incomingFields.get(key),
    }));
}

function canonicalSnapshot(snapshot: WorkbookSyncSnapshot) {
  return JSON.stringify({
    group: snapshot.group,
    version: snapshot.version,
    capturedAt: snapshot.capturedAt,
    employees: [...snapshot.employees]
      .sort((left, right) => left.sheetRowNumber - right.sheetRowNumber)
      .map((employee) => ({
        ...employee,
        incidents: [...employee.incidents].sort((left, right) =>
          left.date.localeCompare(right.date),
        ),
      })),
  });
}

export function workbookSyncPayloadHash(snapshot: WorkbookSyncSnapshot) {
  const validated = workbookSyncSnapshotSchema.parse(snapshot);
  return createHash("sha256").update(canonicalSnapshot(validated)).digest("hex");
}

export interface WorkbookSyncPlanInput {
  operationId: string;
  actorId: string | null;
  expectedTargetVersion: string;
  currentTargetVersion: string;
  baseline: WorkbookSyncSnapshot | null;
  current: WorkbookSyncSnapshot | null;
  incoming: WorkbookSyncSnapshot;
  profiles: readonly WorkbookProfileMapping[];
  calendarMappingValidated?: boolean;
  leaveCalculationFreshnessValidated?: boolean;
  sourceArbitrationValidated?: boolean;
  preserveUnknownBirthdayBalance?: boolean;
}

export interface WorkbookSyncPlan {
  operationId: string;
  group: StaffGroup;
  actorId: string | null;
  payloadHash: string;
  incomingVersion: string;
  status: "READY" | "BLOCKED" | "CONFLICT";
  blockers: string[];
  changes: WorkbookSyncChange[];
  conflicts: WorkbookSyncConflict[];
  employeeMappings: EmployeeMappingResult;
  auditEvent: {
    operationId: string;
    eventKey: string;
    group: StaffGroup;
    actorId: string | null;
    sourceVersion: string;
    payloadHash: string;
    eventType: "PREPARED" | "BLOCKED" | "CONFLICT";
    rowsSeen: number;
    changesDetected: number;
    details: Record<string, unknown>;
    message: string | null;
  };
}

export interface ApprovedLeaveWorkbookPlanInput {
  requestId: string;
  status: "approved";
  credited: true;
  group: StaffGroup;
  profileId: string;
  sheetRowNumber: number;
  leaveCode: string;
  dates: string[];
  cycle: {
    cycleId: string;
    startsOn: string;
    endsOn: string;
    workbookId: string | null;
    latestVersionId: string | null;
    latestVersionHash: string | null;
    group: StaffGroup;
  };
  calendarMappingValidated?: boolean;
}

export interface ApprovedLeaveWorkbookPlan {
  requestId: string;
  group: StaffGroup;
  profileId: string;
  cycleId: string;
  workbookId: string | null;
  expectedVersionId: string | null;
  expectedVersionHash: string | null;
  sheetRowNumber: number;
  leaveCode: string;
  dates: string[];
  status: "BLOCKED";
  blockers: string[];
  workbookCells: null;
}

/** Plans leave placement only; without validated date-to-cell semantics it cannot produce writes. */
export function prepareApprovedLeaveWorkbookPlan(
  input: ApprovedLeaveWorkbookPlanInput,
): ApprovedLeaveWorkbookPlan {
  z.string().uuid().parse(input.requestId);
  z.string().uuid().parse(input.profileId);
  z.string().uuid().parse(input.cycle.cycleId);
  if (input.cycle.workbookId) z.string().uuid().parse(input.cycle.workbookId);
  if (input.cycle.latestVersionId) z.string().uuid().parse(input.cycle.latestVersionId);
  if (
    !/^[1-9]\d{0,5}$/.test(String(input.sheetRowNumber)) ||
    input.cycle.group !== input.group ||
    !Object.hasOwn(ATTENDANCE_CODES, input.leaveCode)
  ) {
    throw new Error("Approved leave does not match a valid workbook employee mapping.");
  }
  const startsOn = isoDateSchema.parse(input.cycle.startsOn);
  const endsOn = isoDateSchema.parse(input.cycle.endsOn);
  if (startsOn > endsOn || input.dates.length === 0 || input.dates.length > 366) {
    throw new Error("Approved leave dates do not fit a valid workbook cycle.");
  }
  const dates = [...new Set(input.dates.map((date) => isoDateSchema.parse(date)))].sort();
  if (
    dates.length !== input.dates.length ||
    dates.some((date) => date < startsOn || date > endsOn)
  ) {
    throw new Error("Approved leave dates must be unique and fall within the registered cycle.");
  }
  if (input.status !== "approved" || input.credited !== true) {
    throw new Error("Only fully approved, credited leave can be planned for workbook write-back.");
  }
  const blockers = ["HR_CALENDAR_VALIDATION_REQUIRED", SOURCE_ARBITRATION_BLOCKER];
  if (!input.cycle.workbookId || !input.cycle.latestVersionId || !input.cycle.latestVersionHash) {
    blockers.push("REGISTERED_WORKBOOK_VERSION_REQUIRED");
  }
  if (!/^[a-f0-9]{64}$/.test(input.cycle.latestVersionHash ?? "")) {
    if (!blockers.includes("REGISTERED_WORKBOOK_VERSION_REQUIRED")) {
      blockers.push("REGISTERED_WORKBOOK_VERSION_REQUIRED");
    }
  }
  return {
    requestId: input.requestId,
    group: input.group,
    profileId: input.profileId,
    cycleId: input.cycle.cycleId,
    workbookId: input.cycle.workbookId,
    expectedVersionId: input.cycle.latestVersionId,
    expectedVersionHash: input.cycle.latestVersionHash,
    sheetRowNumber: input.sheetRowNumber,
    leaveCode: input.leaveCode,
    dates,
    status: "BLOCKED",
    blockers,
    workbookCells: null,
  };
}

export function prepareWorkbookSyncPlan(input: WorkbookSyncPlanInput): WorkbookSyncPlan {
  const incoming = workbookSyncSnapshotSchema.parse(input.incoming);
  const baseline = input.baseline ? workbookSyncSnapshotSchema.parse(input.baseline) : null;
  const current = input.current ? workbookSyncSnapshotSchema.parse(input.current) : null;
  z.string().uuid().parse(input.operationId);
  if (
    !/^[a-f0-9]{64}$/.test(input.expectedTargetVersion) ||
    !/^[a-f0-9]{64}$/.test(input.currentTargetVersion)
  ) {
    throw new Error("Workbook sync target versions must be SHA-256 fingerprints.");
  }
  if ([baseline, current].some((snapshot) => snapshot && snapshot.group !== incoming.group)) {
    throw new Error("All workbook sync snapshots must use the same staff group.");
  }

  if (input.actorId) z.string().uuid().parse(input.actorId);
  const employeeMappings = mapWorkbookEmployees(incoming.group, incoming.employees, input.profiles);
  const conflicts = detectWorkbookSyncConflicts(baseline, current, incoming);
  if (input.expectedTargetVersion !== input.currentTargetVersion) {
    conflicts.unshift({
      key: "target:version",
      base: input.expectedTargetVersion,
      current: input.currentTargetVersion,
      incoming: incoming.version,
    });
  }
  for (const mapping of employeeMappings.mappings) {
    if (mapping.status === "IDENTITY_CHANGED") {
      conflicts.push({
        key: `employee:${mapping.sheetRowNumber}:identity`,
        base: null,
        current: "existing profile identity",
        incoming: "workbook identity differs",
      });
    }
  }

  const blockers: string[] = [];
  if (input.calendarMappingValidated !== true) blockers.push("HR_CALENDAR_VALIDATION_REQUIRED");
  if (input.sourceArbitrationValidated !== true) blockers.push(SOURCE_ARBITRATION_BLOCKER);
  if (input.leaveCalculationFreshnessValidated !== true) {
    blockers.push("HR_LEAVE_CALCULATION_FRESHNESS_REQUIRED");
  }
  if (
    input.preserveUnknownBirthdayBalance !== true &&
    incoming.employees.some((employee) => employee.balances.remainingBl === null)
  ) {
    blockers.push("HR_BIRTHDAY_BALANCE_VALIDATION_REQUIRED");
  }
  if (
    employeeMappings.mappings.some((mapping) => mapping.status === "NEW_ROW_REQUIRES_HR_MAPPING")
  ) {
    blockers.push("HR_EMPLOYEE_MAPPING_REQUIRED");
  }
  if (employeeMappings.duplicateNameRows.length)
    blockers.push("DUPLICATE_EMPLOYEE_NAMES_REQUIRE_HR_REVIEW");

  const changes = detectWorkbookSyncChanges(current, incoming);
  const status = conflicts.length ? "CONFLICT" : blockers.length ? "BLOCKED" : "READY";
  const payloadHash = workbookSyncPayloadHash(incoming);
  const eventType =
    status === "CONFLICT" ? "CONFLICT" : status === "BLOCKED" ? "BLOCKED" : "PREPARED";
  const message = [...blockers, ...conflicts.map((conflict) => conflict.key)]
    .join("; ")
    .slice(0, 500);
  return {
    operationId: input.operationId,
    group: incoming.group,
    actorId: input.actorId,
    payloadHash,
    incomingVersion: incoming.version,
    status,
    blockers,
    changes,
    conflicts,
    employeeMappings,
    auditEvent: {
      operationId: input.operationId,
      eventKey: `plan:${input.currentTargetVersion.slice(0, 16)}`,
      group: incoming.group,
      actorId: input.actorId,
      sourceVersion: incoming.version,
      payloadHash,
      eventType,
      rowsSeen: incoming.employees.length,
      changesDetected: changes.length,
      details: {
        blockers,
        conflictKeys: conflicts.map((conflict) => conflict.key),
        newRows: employeeMappings.mappings
          .filter((mapping) => mapping.status === "NEW_ROW_REQUIRES_HR_MAPPING")
          .map((mapping) => mapping.sheetRowNumber),
        duplicateNameRows: employeeMappings.duplicateNameRows,
      },
      message: message || null,
    },
  };
}
