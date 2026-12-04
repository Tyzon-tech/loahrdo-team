import { normalizeAttendanceName } from "@/lib/attendance";
import type { StaffGroup } from "@/lib/late-absences";

export type ExcelEmployeeRow = {
  group: StaffGroup;
  workbookId: string;
  cycleId: string;
  versionId: string;
  row: number;
  fullName: string;
  /** False when the extractor reported a cell issue for this row. */
  validated: boolean;
};

export type MysqlEmployeeProfile = {
  id: string;
  group: StaffGroup;
  row: number;
  fullName: string;
};

export type ReconciliationStatus =
  | "MATCHED"
  | "ROW_CHANGED"
  | "LEGACY_CLASSIFICATION"
  | "NEW_IN_EXCEL"
  | "DUPLICATE_IDENTITY"
  | "ROW_CONFLICT"
  | "NEEDS_ROW_VALIDATION"
  | "MISSING_FROM_EXCEL";

export type ReconciliationItem = {
  status: ReconciliationStatus;
  excel: Omit<ExcelEmployeeRow, "validated"> | null;
  mysql: MysqlEmployeeProfile | null;
  /** Only MATCHED rows with validated cells are mapping-ready; everything else needs HR review. */
  mappingReady: boolean;
  note: string;
};

// Name equality is never enough to map an identity: name-only correspondences are surfaced as
// HR review candidates (ROW_CHANGED, LEGACY_CLASSIFICATION) and are never mapping-ready.
export function reconcileEmployees(
  excelRows: ExcelEmployeeRow[],
  profiles: MysqlEmployeeProfile[],
): ReconciliationItem[] {
  const key = (name: string) => normalizeAttendanceName(name);
  const excelCount = new Map<string, number>();
  for (const row of excelRows)
    excelCount.set(key(row.fullName), (excelCount.get(key(row.fullName)) ?? 0) + 1);
  const bySlot = new Map(profiles.map((p) => [`${p.group}:${p.row}`, p]));
  const byName = new Map<string, MysqlEmployeeProfile[]>();
  for (const profile of profiles) {
    const list = byName.get(key(profile.fullName)) ?? [];
    list.push(profile);
    byName.set(key(profile.fullName), list);
  }
  const used = new Set<string>();
  const items: ReconciliationItem[] = [];
  for (const row of excelRows) {
    const { validated, ...excel } = row;
    const name = key(row.fullName);
    const slot = bySlot.get(`${row.group}:${row.row}`);
    const sameName = byName.get(name) ?? [];
    const push = (
      status: ReconciliationStatus,
      mysql: MysqlEmployeeProfile | null,
      note: string,
    ) => {
      if (mysql) used.add(mysql.id);
      items.push({ status, excel, mysql, mappingReady: status === "MATCHED", note });
    };
    if ((excelCount.get(name) ?? 0) > 1) {
      push(
        "DUPLICATE_IDENTITY",
        null,
        "The same normalized name appears on more than one Excel row.",
      );
    } else if (slot && key(slot.fullName) === name) {
      if (validated) push("MATCHED", slot, "Classification, STAFF row and name agree.");
      else
        push(
          "NEEDS_ROW_VALIDATION",
          slot,
          "Identity agrees, but the row has workbook cell issues.",
        );
    } else if (slot) {
      push(
        "ROW_CONFLICT",
        slot,
        "MySQL holds a different employee at this classification and row.",
      );
    } else if (sameName.length === 1 && sameName[0]!.group === row.group) {
      push(
        "ROW_CHANGED",
        sameName[0]!,
        "Same classification, different STAFF row; confirm the row move.",
      );
    } else if (sameName.length === 1) {
      push(
        "LEGACY_CLASSIFICATION",
        sameName[0]!,
        "MySQL records this name under a different classification; confirm transfer or legacy mislabel.",
      );
    } else if (sameName.length > 1) {
      push("DUPLICATE_IDENTITY", null, "Several MySQL profiles share this normalized name.");
    } else {
      push("NEW_IN_EXCEL", null, "No MySQL profile exists for this Excel row.");
    }
  }
  for (const profile of profiles) {
    if (!used.has(profile.id)) {
      items.push({
        status: "MISSING_FROM_EXCEL",
        excel: null,
        mysql: profile,
        mappingReady: false,
        note: "No registered Excel row corresponds to this MySQL profile.",
      });
    }
  }
  return items;
}
