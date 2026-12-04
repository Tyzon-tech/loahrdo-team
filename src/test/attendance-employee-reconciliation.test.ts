import { describe, expect, it } from "vitest";
import {
  reconcileEmployees,
  type ExcelEmployeeRow,
} from "@/lib/attendance-employee-reconciliation";

const excel = (
  group: ExcelEmployeeRow["group"],
  row: number,
  fullName: string,
  validated = true,
) => ({
  group,
  workbookId: `wb-${group}`,
  cycleId: "c1",
  versionId: `v-${group}`,
  row,
  fullName,
  validated,
});

describe("reconcileEmployees", () => {
  it("classifies every Excel row and MySQL profile without name-only mapping", () => {
    const items = reconcileEmployees(
      [
        excel("BASIC_ED", 8, "ADOLFO, STEPHANIE JOY A."),
        excel("BASIC_ED", 9, "CRUZ, ANA"),
        excel("BASIC_ED", 10, "REYES, BEN", false),
        excel("COLLEGE", 8, "LIM, CARL"),
        excel("COLLEGE", 9, "DUP, ONE"),
        excel("NON_TEACHING", 8, "DUP, ONE"),
        excel("NON_TEACHING", 9, "NEW, PERSON"),
        excel("NON_TEACHING", 12, "MOVE, ROW"),
        excel("NON_TEACHING", 13, "OTHER, NAME"),
      ],
      [
        { id: "p1", group: "NON_TEACHING", row: 8, fullName: "ADOLFO, STEPHANIE JOY A." },
        { id: "p2", group: "BASIC_ED", row: 9, fullName: "CRUZ, ANA" },
        { id: "p3", group: "BASIC_ED", row: 10, fullName: "REYES, BEN" },
        { id: "p4", group: "NON_TEACHING", row: 11, fullName: "MOVE, ROW" },
        { id: "p5", group: "NON_TEACHING", row: 13, fullName: "SOMEONE, ELSE" },
        { id: "p6", group: "COLLEGE", row: 30, fullName: "GONE, PERSON" },
      ],
    );
    const status = (name: string) =>
      items.filter((i) => (i.excel ?? i.mysql)!.fullName === name).map((i) => i.status);
    expect(status("ADOLFO, STEPHANIE JOY A.")).toEqual(["LEGACY_CLASSIFICATION"]);
    expect(status("CRUZ, ANA")).toEqual(["MATCHED"]);
    expect(status("REYES, BEN")).toEqual(["NEEDS_ROW_VALIDATION"]);
    expect(status("LIM, CARL")).toEqual(["NEW_IN_EXCEL"]);
    expect(status("DUP, ONE")).toEqual(["DUPLICATE_IDENTITY", "DUPLICATE_IDENTITY"]);
    expect(status("MOVE, ROW")).toEqual(["ROW_CHANGED"]);
    expect(status("OTHER, NAME")).toEqual(["ROW_CONFLICT"]);
    expect(status("GONE, PERSON")).toEqual(["MISSING_FROM_EXCEL"]);
    expect(items.filter((i) => i.mappingReady).map((i) => i.mysql?.id)).toEqual(["p2"]);
  });
});
