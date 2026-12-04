import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { normalizeAttendanceName, sheetNameKey } from "@/lib/attendance";
import { AppError, parseInput } from "@/lib/errors";
import { STAFF_GROUPS, type StaffGroup } from "@/lib/late-absences";
import { requireAttendanceAdmin } from "./attendance";
import { all, run, withTransaction } from "./db";
import { extractAttendanceWorkbook } from "./attendance-workbook-extract";
import { recordWorkbookSyncAuditEvent } from "./attendance-workbook-sync-audit";
import { privateWorkbookRoot } from "../../scripts/attendance-workbooks.mjs";

type LatestVersionRow = RowDataPacket & {
  id: string;
  workbook_id: string;
  cycle_id: string;
  department_group: StaffGroup;
  version_number: number;
  sha256: string;
  created_at: string;
};

type ProfileRow = RowDataPacket & {
  id: string;
  department_group: StaffGroup;
  sheet_row_number: number;
  full_name: string;
  normalized_full_name: string;
  claimed_by_user_id: string | null;
  is_active: number;
};

export type VerifiedEmployeeMapping = {
  profileId: string;
  workbookId: string;
  cycleId: string;
  versionId: string;
  group: StaffGroup;
  row: number;
  fullName: string;
  validated: boolean;
};

export const mappingActionSchema = z.object({
  action: z.enum(["CONFIRM", "CORRECT_CLASSIFICATION", "CREATE_PROFILE", "MOVE_ROW"]),
  workbookId: z.string().uuid(),
  versionId: z.string().uuid(),
  group: z.enum(STAFF_GROUPS),
  row: z.number().int().min(8).max(5000),
  expectedFullName: z.string().trim().min(2).max(190),
  profileId: z.string().uuid().optional(),
});

async function loadLatestVerifiedWorkbook(
  workbookId: string,
  versionId: string,
  group: StaffGroup,
  rootOverride?: string,
) {
  const [latest] = await all<LatestVersionRow[]>(
    `SELECT v.id,v.workbook_id,v.version_number,v.sha256,v.created_at,r.cycle_id,r.department_group
     FROM attendance_workbook_versions v
     JOIN attendance_workbook_registry r ON r.id=v.workbook_id
     WHERE v.workbook_id=? AND r.department_group=?
     ORDER BY v.version_number DESC LIMIT 1`,
    [workbookId, group],
  );
  if (!latest) throw new AppError("No registered workbook version exists for this classification.");
  if (latest.id !== versionId) {
    throw new AppError(
      "This workbook mapping is stale because a newer registered version exists. Revalidate first.",
    );
  }
  const root = rootOverride ?? (await privateWorkbookRoot());
  const filePath = path.join(
    root,
    "registered",
    latest.cycle_id,
    latest.workbook_id,
    `${latest.id}.xlsm`,
  );
  const bytes = await readFile(filePath);
  const extracted = await extractAttendanceWorkbook(bytes, {
    group,
    version: latest.sha256,
    capturedAt: new Date(String(latest.created_at)).toISOString(),
  });
  return { latest, extracted };
}

/**
 * Verifies that an existing MySQL profile still matches the latest hash-verified registered
 * workbook version, classification, and STAFF row without duplicate identities.
 */
export async function verifyWorkbookEmployeeMapping(input: {
  workbookId: string;
  versionId: string;
  group: StaffGroup;
  row: number;
  profileId: string;
  root?: string;
}): Promise<{ ok: true; mapping: VerifiedEmployeeMapping } | { ok: false; reason: string }> {
  try {
    const { latest, extracted } = await loadLatestVerifiedWorkbook(
      input.workbookId,
      input.versionId,
      input.group,
      input.root,
    );
    const excelRow = extracted.namedRows.find((r) => r.row === input.row);
    if (!excelRow) {
      return {
        ok: false,
        reason: `STAFF row ${input.row} has no employee in the latest workbook.`,
      };
    }
    const normalizedExcel = normalizeAttendanceName(excelRow.fullName);
    const duplicates = extracted.namedRows.filter(
      (r) => normalizeAttendanceName(r.fullName) === normalizedExcel,
    );
    if (duplicates.length > 1) {
      return {
        ok: false,
        reason: "Duplicate employee identity exists in the registered workbook.",
      };
    }
    const [profile] = await all<ProfileRow[]>(
      `SELECT id,department_group,sheet_row_number,full_name,normalized_full_name,claimed_by_user_id,is_active
       FROM hr_sheet_profiles WHERE id=? AND is_active=1`,
      [input.profileId],
    );
    if (!profile) return { ok: false, reason: "The attendance profile is missing or inactive." };
    if (profile.department_group !== input.group || profile.sheet_row_number !== input.row) {
      return {
        ok: false,
        reason: "Profile classification or STAFF row does not match the registered workbook.",
      };
    }
    if (normalizeAttendanceName(profile.normalized_full_name) !== normalizedExcel) {
      return {
        ok: false,
        reason: "Profile identity does not match the employee at this registered STAFF row.",
      };
    }
    const invalidRows = new Set(extracted.issues.map((i) => i.row));
    return {
      ok: true,
      mapping: {
        profileId: profile.id,
        workbookId: latest.workbook_id,
        cycleId: latest.cycle_id,
        versionId: latest.id,
        group: input.group,
        row: input.row,
        fullName: excelRow.fullName,
        validated: !invalidRows.has(input.row),
      },
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : "Workbook employee mapping check failed.",
    };
  }
}

const ISOLATED_DB = "loa_attendance_test_ac0836fd7f4cd77d";

export function isExcelAuthoritative() {
  return process.env["ATTENDANCE_EXCEL_AUTHORITATIVE"] === "true";
}

export async function isIsolatedMappingEnvironment() {
  if (!process.env["LOA_PHASE6_ACCEPTANCE_ROOT"]) return false;
  const [row] = await all<Array<RowDataPacket & { db: string | null }>>("SELECT DATABASE() AS db");
  return row?.db === ISOLATED_DB;
}

export async function isMappingWriteAllowed() {
  return isExcelAuthoritative() || (await isIsolatedMappingEnvironment());
}

/**
 * HR-authorized mapping action against the latest hash-verified registered XLSM version.
 * Enforces server-side HR admin auth and production holds (mutations allowed only in the
 * verified isolated environment while HR_CALENDAR_VALIDATION_REQUIRED and
 * ATTENDANCE_SOURCE_ARBITRATION_REQUIRED remain active).
 * Preserves profile ID, claimed user account, balances, historical incidents, leave requests,
 * and audit logs. Never auto-merges different identities or duplicates.
 */
export async function applyHrEmployeeMappingAction(
  rawInput: unknown,
  options?: { actorId?: string | null; root?: string },
): Promise<VerifiedEmployeeMapping> {
  const actorId =
    options && "actorId" in options
      ? (options.actorId ?? null)
      : (await requireAttendanceAdmin()).userId;
  if (!(await isMappingWriteAllowed())) {
    throw new AppError(
      "Employee mapping writes are held while HR_CALENDAR_VALIDATION_REQUIRED and ATTENDANCE_SOURCE_ARBITRATION_REQUIRED remain active.",
    );
  }
  const input = parseInput(mappingActionSchema, rawInput);
  const { latest, extracted } = await loadLatestVerifiedWorkbook(
    input.workbookId,
    input.versionId,
    input.group,
    options?.root,
  );
  const excelRow = extracted.namedRows.find((r) => r.row === input.row);
  if (!excelRow) {
    throw new AppError(`STAFF row ${input.row} does not exist in the latest registered workbook.`);
  }
  const normalizedExcel = normalizeAttendanceName(excelRow.fullName);
  if (normalizedExcel !== normalizeAttendanceName(input.expectedFullName)) {
    throw new AppError(
      `STAFF row ${input.row} changed in the registered workbook; refresh and revalidate first.`,
    );
  }
  const duplicates = extracted.namedRows.filter(
    (r) => normalizeAttendanceName(r.fullName) === normalizedExcel,
  );
  if (duplicates.length > 1) {
    throw new AppError(
      "Duplicate normalized employee name in the registered workbook must be resolved before mapping.",
    );
  }
  const invalidRows = new Set(extracted.issues.map((i) => i.row));

  const profileId = await withTransaction(async (db) => {
    const [occupant] = await all<ProfileRow[]>(
      `SELECT id,department_group,sheet_row_number,full_name,normalized_full_name,claimed_by_user_id,is_active
       FROM hr_sheet_profiles WHERE department_group=? AND sheet_row_number=? FOR UPDATE`,
      [input.group, input.row],
      db,
    );

    if (input.action === "CREATE_PROFILE") {
      if (occupant) {
        throw new AppError(
          `${input.group} STAFF row ${input.row} is already assigned to another profile.`,
        );
      }
      const id = randomUUID();
      const validatedEmp = extracted.snapshot.employees.find((e) => e.sheetRowNumber === input.row);
      await run(
        `INSERT INTO hr_sheet_profiles
         (id,department_group,sheet_row_number,full_name,normalized_full_name,name_key,
          claimed_by_user_id,is_active,cycle_start,cycle_end,
          leaves_this_month,leaves_this_year,remaining_el,remaining_sl,remaining_vl,synced_at)
         VALUES (?,?,?,?,?,?,NULL,1,?,?,?,?,?,?,?,CURRENT_TIMESTAMP(3))`,
        [
          id,
          input.group,
          input.row,
          excelRow.fullName,
          normalizedExcel,
          sheetNameKey(excelRow.fullName),
          extracted.cycleStart,
          extracted.cycleEnd,
          validatedEmp?.balances.leavesThisMonth ?? 0,
          validatedEmp?.balances.leavesThisYear ?? 0,
          validatedEmp?.balances.remainingEl ?? 0,
          validatedEmp?.balances.remainingSl ?? 0,
          validatedEmp?.balances.remainingVl ?? 0,
        ],
        db,
      );
      return id;
    }

    if (!input.profileId) {
      throw new AppError("An explicit attendance profile ID is required for this mapping action.");
    }
    const [profile] = await all<ProfileRow[]>(
      `SELECT id,department_group,sheet_row_number,full_name,normalized_full_name,claimed_by_user_id,is_active
       FROM hr_sheet_profiles WHERE id=? AND is_active=1 FOR UPDATE`,
      [input.profileId],
      db,
    );
    if (!profile) throw new AppError("The selected attendance profile does not exist.");
    if (normalizeAttendanceName(profile.normalized_full_name) !== normalizedExcel) {
      throw new AppError(
        "The selected profile name does not match the registered Excel row; refusing to merge.",
      );
    }
    if (occupant && occupant.id !== profile.id) {
      throw new AppError(
        `${input.group} STAFF row ${input.row} is already occupied by another employee profile.`,
      );
    }

    if (input.action === "CONFIRM") {
      if (profile.department_group !== input.group || profile.sheet_row_number !== input.row) {
        throw new AppError(
          "Profile classification and row do not match; use correction or row move.",
        );
      }
      return profile.id;
    }

    // CORRECT_CLASSIFICATION or MOVE_ROW: update only classification/row/name on the existing
    // profile ID so claimed_by_user_id, incidents, leave_requests, and balances stay intact.
    await run(
      `UPDATE hr_sheet_profiles
       SET department_group=?,sheet_row_number=?,full_name=?,normalized_full_name=?,name_key=?,
           synced_at=CURRENT_TIMESTAMP(3)
       WHERE id=?`,
      [
        input.group,
        input.row,
        excelRow.fullName,
        normalizedExcel,
        sheetNameKey(excelRow.fullName),
        profile.id,
      ],
      db,
    );
    return profile.id;
  });

  const operationId = randomUUID();
  await recordWorkbookSyncAuditEvent({
    operationId,
    eventKey: `mapping:${latest.workbook_id.slice(0, 8)}:${input.row}:${profileId}`,
    group: input.group,
    actorId,
    sourceVersion: latest.sha256,
    payloadHash: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
    eventType: "APPLIED",
    rowsSeen: 1,
    changesDetected: input.action === "CONFIRM" ? 0 : 1,
    details: {
      action: input.action,
      workbookId: latest.workbook_id,
      cycleId: latest.cycle_id,
      versionId: latest.id,
      row: input.row,
      profileId,
    },
    message: `HR mapping action ${input.action} applied for ${input.group} STAFF row ${input.row}.`,
  });

  return {
    profileId,
    workbookId: latest.workbook_id,
    cycleId: latest.cycle_id,
    versionId: latest.id,
    group: input.group,
    row: input.row,
    fullName: excelRow.fullName,
    validated: !invalidRows.has(input.row),
  };
}
