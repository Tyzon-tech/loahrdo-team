import { access, readFile } from "node:fs/promises";
import path from "node:path";
import type { RowDataPacket } from "mysql2/promise";
import { STAFF_GROUPS, type StaffGroup } from "@/lib/late-absences";
import {
  reconcileEmployees,
  type ExcelEmployeeRow,
  type MysqlEmployeeProfile,
} from "@/lib/attendance-employee-reconciliation";
import { requireAttendanceAdmin } from "./attendance";
import { all } from "./db";
import { extractAttendanceWorkbook } from "./attendance-workbook-extract";
import { isMappingWriteAllowed } from "./attendance-employee-mapping";
import { privateWorkbookRoot } from "../../scripts/attendance-workbooks.mjs";

type VersionRow = RowDataPacket & {
  id: string;
  workbook_id: string;
  cycle_id: string;
  department_group: StaffGroup;
  version_number: number;
  sha256: string;
  created_at: string;
  starts_on: string;
};

/**
 * Read-only: compares the latest registered workbook of each classification with MySQL profiles.
 * Never writes MySQL, workbook files or Google Sheets.
 */
export async function previewAttendanceEmployeeReconciliation() {
  await requireAttendanceAdmin();
  const root = await privateWorkbookRoot();
  const [versions, profiles] = await Promise.all([
    all<VersionRow[]>(
      `SELECT v.id,v.workbook_id,v.version_number,v.sha256,v.created_at,r.cycle_id,r.department_group,c.starts_on
       FROM attendance_workbook_versions v
       JOIN attendance_workbook_registry r ON r.id=v.workbook_id
       JOIN attendance_workbook_cycles c ON c.id=r.cycle_id
       ORDER BY c.starts_on DESC,v.version_number DESC`,
    ),
    all<Array<RowDataPacket & MysqlEmployeeProfile>>(
      `SELECT id,department_group AS \`group\`,sheet_row_number AS \`row\`,full_name AS fullName
       FROM hr_sheet_profiles WHERE is_active=1`,
    ),
  ]);
  const missingFiles: Array<{
    group: StaffGroup;
    workbookId: string;
    versionId: string;
    version: number;
  }> = [];
  const latest = new Map<StaffGroup, VersionRow>();
  const filePath = (v: VersionRow) =>
    path.join(root, "registered", v.cycle_id, v.workbook_id, `${v.id}.xlsm`);
  for (const version of versions) {
    try {
      await access(filePath(version));
    } catch {
      missingFiles.push({
        group: version.department_group,
        workbookId: version.workbook_id,
        versionId: version.id,
        version: version.version_number,
      });
      continue;
    }
    if (!latest.has(version.department_group)) latest.set(version.department_group, version);
  }
  const workbooks = [];
  const excelRows: ExcelEmployeeRow[] = [];
  for (const group of STAFF_GROUPS) {
    const version = latest.get(group);
    if (!version) {
      workbooks.push({ group, status: "NOT_REGISTERED" as const });
      continue;
    }
    try {
      const extracted = await extractAttendanceWorkbook(await readFile(filePath(version)), {
        group,
        version: version.sha256,
        capturedAt: new Date(String(version.created_at)).toISOString(),
      });
      const invalid = new Set(extracted.issues.map((issue) => issue.row));
      for (const { row, fullName } of extracted.namedRows) {
        excelRows.push({
          group,
          workbookId: version.workbook_id,
          cycleId: version.cycle_id,
          versionId: version.id,
          row,
          fullName,
          validated: !invalid.has(row),
        });
      }
      workbooks.push({
        group,
        status: "READ" as const,
        workbookId: version.workbook_id,
        versionId: version.id,
        version: version.version_number,
        namedRows: extracted.rowsSeen,
        validatedRows: extracted.snapshot.employees.length,
        issues: extracted.issues.length,
      });
    } catch (error) {
      workbooks.push({
        group,
        status: "UNREADABLE" as const,
        message: error instanceof Error ? error.message : "Workbook could not be read.",
      });
    }
  }
  // Only compare profiles of classifications whose workbook was read; otherwise every profile of an
  // unregistered group would be falsely reported as missing.
  const readGroups = new Set(excelRows.map((row) => row.group));
  const items = reconcileEmployees(excelRows, profiles).filter(
    (item) => item.status !== "MISSING_FROM_EXCEL" || readGroups.has(item.mysql!.group),
  );
  const counts: Record<string, number> = {};
  for (const item of items) counts[item.status] = (counts[item.status] ?? 0) + 1;
  const actionsAllowed = await isMappingWriteAllowed();
  return { workbooks, missingFiles, counts, items, actionsAllowed };
}
