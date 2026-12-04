import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RowDataPacket } from "mysql2/promise";
import {
  validateWorkbookLeaveCode,
  workbookDateToColumn,
} from "@/lib/attendance-workbook-calendar";
import type { StaffGroup } from "@/lib/late-absences";
import { all, run, withTransaction, type Db } from "./db";
import { extractAttendanceWorkbook } from "./attendance-workbook-extract";
import {
  isMappingWriteAllowed,
  verifyWorkbookEmployeeMapping,
} from "./attendance-employee-mapping";
import { syncVerifiedWorkbookRecords } from "./attendance-workbook-record-sync";

type ApprovedLeaveRow = RowDataPacket & {
  id: string;
  profile_id: string;
  status: string;
  credited: number;
  sync_status: string;
  code: string;
  dates: string | string[];
  department_group: StaffGroup;
  sheet_row_number: number;
  full_name: string;
};

type LatestWorkbookRow = RowDataPacket & {
  workbook_id: string;
  cycle_id: string;
  version_id: string;
  version_number: number;
  sha256: string;
  original_filename: string;
  created_at: string;
};

export type VerifiedExcelLeavePlan = {
  requestId: string;
  workbookId: string;
  cycleId: string;
  baseVersionId: string;
  baseVersionNumber: number;
  baseSha256: string;
  originalFilename: string;
  group: StaffGroup;
  row: number;
  fullName: string;
  code: string;
  cycleStart: string;
  cycleEnd: string;
  edits: Array<{ date: string; cell: string; code: string }>;
};

/**
 * Resolves an approved credited leave request to its verified registered Excel workbook
 * across BASIC_ED, COLLEGE, or NON_TEACHING without Google Sheets or hardcoded dates/rows.
 */
export async function planVerifiedExcelLeaveWriteBack(input: {
  requestId: string;
  root: string;
  workbookId?: string;
  allowPendingHr?: boolean;
  db?: Db;
}): Promise<VerifiedExcelLeavePlan> {
  const [request] = await all<ApprovedLeaveRow[]>(
    `SELECT r.id,r.profile_id,r.status,r.credited,r.sync_status,r.code,r.dates,
            p.department_group,p.sheet_row_number,p.full_name
     FROM leave_requests r
     JOIN hr_sheet_profiles p ON p.id=r.profile_id
     WHERE r.id=?`,
    [input.requestId],
    input.db,
  );
  if (!request) throw new Error("Leave request not found.");
  const validStatus =
    (request.status === "approved" && Number(request.credited) === 1) ||
    (input.allowPendingHr === true && request.status === "pending_hr");
  if (!validStatus) {
    throw new Error("Only HR-approved credited leave requests can write back to Excel.");
  }
  const codeCheck = validateWorkbookLeaveCode(request.code);
  if (!codeCheck.ok) throw new Error(codeCheck.reason);
  const dates: unknown =
    typeof request.dates === "string" ? JSON.parse(request.dates) : request.dates;
  if (!Array.isArray(dates) || dates.length < 1 || new Set(dates).size !== dates.length) {
    throw new Error("Leave request dates are invalid or contain duplicates.");
  }

  const latestQuery = input.workbookId
    ? all<LatestWorkbookRow[]>(
        `SELECT r.id AS workbook_id,r.cycle_id,v.id AS version_id,v.version_number,
                v.sha256,v.original_filename,v.created_at
         FROM attendance_workbook_registry r
         JOIN attendance_workbook_versions v ON v.workbook_id=r.id
         WHERE r.id=? AND r.department_group=?
         ORDER BY v.version_number DESC LIMIT 1`,
        [input.workbookId, request.department_group],
      )
    : all<LatestWorkbookRow[]>(
        `SELECT r.id AS workbook_id,r.cycle_id,v.id AS version_id,v.version_number,
                v.sha256,v.original_filename,v.created_at
         FROM attendance_workbook_registry r
         JOIN attendance_workbook_cycles c ON c.id=r.cycle_id
         JOIN attendance_workbook_versions v ON v.workbook_id=r.id
         WHERE r.department_group=?
         ORDER BY c.starts_on DESC,v.version_number DESC LIMIT 1`,
        [request.department_group],
      );
  const [latest] = await latestQuery;
  if (!latest) {
    throw new Error(`No registered workbook exists for ${request.department_group}.`);
  }

  const verified = await verifyWorkbookEmployeeMapping({
    workbookId: latest.workbook_id,
    versionId: latest.version_id,
    group: request.department_group,
    row: request.sheet_row_number,
    profileId: request.profile_id,
    root: input.root,
  });
  if (!verified.ok) throw new Error(verified.reason);

  const filePath = path.join(
    input.root,
    "registered",
    latest.cycle_id,
    latest.workbook_id,
    `${latest.version_id}.xlsm`,
  );
  const bytes = await readFile(filePath);
  const extracted = await extractAttendanceWorkbook(bytes, {
    group: request.department_group,
    version: latest.sha256,
    capturedAt: new Date(String(latest.created_at)).toISOString(),
  });
  const blockingIssues = extracted.issues.filter(
    (issue) => issue.row <= 3 || issue.row === request.sheet_row_number,
  );
  if (blockingIssues.length > 0) {
    throw new Error(
      `Workbook has ${blockingIssues.length} unresolved validation issue(s) affecting this employee (${blockingIssues[0]!.cell}: ${blockingIssues[0]!.reason}); refusing write-back.`,
    );
  }
  const employee = extracted.snapshot.employees.find(
    (item) => item.sheetRowNumber === request.sheet_row_number,
  );
  if (!employee) throw new Error("Verified employee row could not be extracted from workbook.");
  const occupiedDates = new Set(employee.incidents.map((item) => item.date));

  const edits: Array<{ date: string; cell: string; code: string }> = [];
  for (const rawDate of dates) {
    if (typeof rawDate !== "string") throw new Error("Invalid leave date.");
    const mapped = workbookDateToColumn(extracted.startMonth, extracted.startYear, rawDate);
    if (!mapped) {
      throw new Error(
        `Leave date ${rawDate} is outside the registered workbook cycle (${extracted.cycleStart}..${extracted.cycleEnd}).`,
      );
    }
    if (extracted.workdays[rawDate] !== true) {
      throw new Error(`Leave date ${rawDate} is not a working day in this workbook.`);
    }
    if (occupiedDates.has(rawDate)) {
      throw new Error(`Occupied STAFF!${mapped.column}${request.sheet_row_number} on ${rawDate}.`);
    }
    edits.push({
      date: rawDate,
      cell: `${mapped.column}${request.sheet_row_number}`,
      code: request.code.trim().toUpperCase(),
    });
  }

  return {
    requestId: request.id,
    workbookId: latest.workbook_id,
    cycleId: latest.cycle_id,
    baseVersionId: latest.version_id,
    baseVersionNumber: latest.version_number,
    baseSha256: latest.sha256,
    originalFilename: latest.original_filename,
    group: request.department_group,
    row: request.sheet_row_number,
    fullName: verified.mapping.fullName,
    code: request.code.trim().toUpperCase(),
    cycleStart: extracted.cycleStart,
    cycleEnd: extracted.cycleEnd,
    edits,
  };
}

/**
 * Executes a generalized Excel-only leave write-back: verifies holds/isolation, checks active
 * editing leases, writes the next immutable registered version via the supplied Excel writer,
 * and automatically synchronizes MySQL records via syncVerifiedWorkbookRecords.
 */
export async function applyVerifiedExcelLeaveWriteBack(input: {
  requestId: string;
  root: string;
  actorId: string;
  workbookId?: string;
  writeWorkbook: (baseBytes: Buffer, plan: VerifiedExcelLeavePlan) => Promise<Buffer>;
}) {
  if (!(await isMappingWriteAllowed())) {
    throw new Error(
      "Generalized Excel leave write-back is held while HR_CALENDAR_VALIDATION_REQUIRED and ATTENDANCE_SOURCE_ARBITRATION_REQUIRED remain active.",
    );
  }
  const plan = await planVerifiedExcelLeaveWriteBack({
    requestId: input.requestId,
    root: input.root,
    ...(input.workbookId ? { workbookId: input.workbookId } : {}),
  });
  const basePath = path.join(
    input.root,
    "registered",
    plan.cycleId,
    plan.workbookId,
    `${plan.baseVersionId}.xlsm`,
  );
  const baseBytes = await readFile(basePath);
  if (createHash("sha256").update(baseBytes).digest("hex") !== plan.baseSha256) {
    throw new Error("Registered base workbook bytes failed SHA-256 verification.");
  }

  const nextBytes = await input.writeWorkbook(baseBytes, plan);
  const nextSha256 = createHash("sha256").update(nextBytes).digest("hex");
  const nextVersionId = input.requestId;
  const nextPath = path.join(
    input.root,
    "registered",
    plan.cycleId,
    plan.workbookId,
    `${nextVersionId}.xlsm`,
  );
  await mkdir(path.dirname(nextPath), { recursive: true });
  await writeFile(nextPath, nextBytes, { flag: "wx" });

  await withTransaction(async (db) => {
    const [activeLease] = await all<Array<RowDataPacket & { id: string }>>(
      `SELECT id FROM attendance_workbook_leases
       WHERE workbook_id=? AND released_at IS NULL AND expires_at>CURRENT_TIMESTAMP(3) LIMIT 1 FOR UPDATE`,
      [plan.workbookId],
      db,
    );
    if (activeLease) {
      throw new Error("Workbook is currently leased by an HR workstation; retry after release.");
    }
    const [latest] = await all<Array<RowDataPacket & { id: string; version_number: number }>>(
      `SELECT id,version_number FROM attendance_workbook_versions
       WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1 FOR UPDATE`,
      [plan.workbookId],
      db,
    );
    if (latest?.id !== plan.baseVersionId) {
      throw new Error("Workbook version changed during write-back; retry against latest version.");
    }
    await run(
      `INSERT INTO attendance_workbook_versions
       (id,workbook_id,version_number,original_filename,sha256,byte_size,created_by)
       VALUES (?,?,?,?,?,?,?)`,
      [
        nextVersionId,
        plan.workbookId,
        latest.version_number + 1,
        plan.originalFilename,
        nextSha256,
        nextBytes.length,
        input.actorId,
      ],
      db,
    );
    await run(
      `UPDATE leave_requests SET sync_status='excel_registered',sync_error=NULL WHERE id=?`,
      [input.requestId],
      db,
    );
  });

  const synced = await syncVerifiedWorkbookRecords({
    root: input.root,
    workbookId: plan.workbookId,
    versionId: nextVersionId,
    operationId: randomUUID(),
    actorId: input.actorId,
    group: plan.group,
    releaseLeaveRequestId: input.requestId,
    allowPartialValidatedRows: true,
  });

  return {
    plan,
    versionId: nextVersionId,
    versionNumber: plan.baseVersionNumber + 1,
    sha256: nextSha256,
    synced,
  };
}
