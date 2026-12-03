import { describe, expect, it } from "vitest";
import {
  attendanceDateForColumn,
  isWorkbookCalendarConfigurationCell,
  monthNavigationTarget,
  persistableWorkbookChanges,
  selectedMonthColumns,
  spreadsheetCellReference,
  workbookRangeTouchesCalendarConfiguration,
} from "@/lib/attendance-workbook-editor";

describe("workbook editor control mapping", () => {
  it("maps spreadsheet coordinates and the original 31-column month blocks", () => {
    expect(spreadsheetCellReference(0, 0)).toBe("A1");
    expect(spreadsheetCellReference(39, 161)).toBe("FF40");
    expect(spreadsheetCellReference(0, 372)).toBe("NI1");
    expect(selectedMonthColumns(1)).toEqual({ first: 1, last: 31 });
    expect(selectedMonthColumns(12)).toEqual({ first: 342, last: 372 });
  });

  it("clamps Previous Month and Next Month to the original 1-12 control range", () => {
    expect(monthNavigationTarget(1, "previous")).toBe(1);
    expect(monthNavigationTarget(1, "next")).toBe(2);
    expect(monthNavigationTarget(12, "next")).toBe(12);
    expect(monthNavigationTarget(12, "previous")).toBe(11);
    expect(() => monthNavigationTarget(0, "next")).toThrow("outside its supported range");
  });

  it("matches the original tracker date formulas across year rollover and skips invalid days", () => {
    expect(attendanceDateForColumn(2026, 6, 1)).toBe("2026-06-01");
    expect(attendanceDateForColumn(2026, 6, 32)).toBe("2026-07-01");
    expect(attendanceDateForColumn(2026, 6, 156)).toBe("2027-11-01");
    expect(attendanceDateForColumn(2026, 6, 187)).toBe("2027-12-01");
    expect(attendanceDateForColumn(2026, 6, 218)).toBe("2027-01-01");
    expect(attendanceDateForColumn(2026, 6, 342)).toBe("2027-05-01");
    expect(attendanceDateForColumn(2026, 6, 372)).toBe("2027-05-31");
    expect(attendanceDateForColumn(2026, 6, 31)).toBeNull();
    expect(attendanceDateForColumn(2027, 6, 277)).toBe("2028-02-29");
    expect(() => attendanceDateForColumn(2026, 6, 373)).toThrow("outside its supported range");
  });

  it("marks calendar settings read-only while keeping attendance cells editable", () => {
    for (const reference of ["A1", "A2", "A3", "OD7", "OE20"]) {
      expect(isWorkbookCalendarConfigurationCell("STAFF", reference)).toBe(true);
    }
    expect(isWorkbookCalendarConfigurationCell("STAFF", "B8")).toBe(false);
    expect(isWorkbookCalendarConfigurationCell("Holidays", "A2")).toBe(true);
    expect(isWorkbookCalendarConfigurationCell("Sheet3", "A1")).toBe(true);
    expect(workbookRangeTouchesCalendarConfiguration("STAFF", 7, 1, 1, 372)).toBe(false);
    expect(workbookRangeTouchesCalendarConfiguration("STAFF", 7, 1, 1, 393)).toBe(true);
    expect(workbookRangeTouchesCalendarConfiguration("Holidays", 0, 0, 1, 1)).toBe(true);
    expect(
      persistableWorkbookChanges([
        { sheetName: "STAFF", reference: "A3", value: 7 },
        { sheetName: "STAFF", reference: "B8", value: "S" },
      ]),
    ).toEqual([{ sheetName: "STAFF", reference: "B8", value: "S" }]);
  });
});
