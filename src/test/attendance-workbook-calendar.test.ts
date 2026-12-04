import { describe, expect, it } from "vitest";
import {
  validateWorkbookLeaveCode,
  workbookCycleRange,
  workbookDateToColumn,
  workbookOffsetToDate,
} from "@/lib/attendance-workbook-calendar";

describe("attendance workbook calendar & leave code validation", () => {
  it("handles calendar year (A1=1) and academic-cycle year rollover (A1=6)", () => {
    expect(workbookCycleRange(1, 2026)).toEqual({
      cycleStart: "2026-01-01",
      cycleEnd: "2026-12-31",
      rollsOverYear: false,
    });
    expect(workbookCycleRange(6, 2026)).toEqual({
      cycleStart: "2026-06-01",
      cycleEnd: "2027-05-31",
      rollsOverYear: true,
    });
    // In A1=6, A2=2026, block 1 (AG..BK) is July 2026, so BI/BJ/BK are July 29/30/31.
    expect(workbookDateToColumn(6, 2026, "2026-06-01")).toEqual({ column: "B", offset: 0 });
    expect(workbookOffsetToDate(6, 2026, 30)).toBeNull(); // June 31 does not exist
    expect(workbookDateToColumn(6, 2026, "2026-07-29")).toEqual({ column: "BI", offset: 59 });
    expect(workbookDateToColumn(6, 2026, "2026-07-30")).toEqual({ column: "BJ", offset: 60 });
    expect(workbookDateToColumn(6, 2026, "2026-07-31")).toEqual({ column: "BK", offset: 61 });
    expect(workbookOffsetToDate(6, 2026, 61)).toBe("2026-07-31");
    // Academic rollover into 2027
    const jan2027 = workbookDateToColumn(6, 2026, "2027-01-01");
    expect(jan2027).not.toBeNull();
    expect(workbookOffsetToDate(6, 2026, jan2027!.offset)).toBe("2027-01-01");
    expect(workbookDateToColumn(6, 2026, "2027-02-29")).toBeNull();
  });

  it("supports future years and leap-year February 29 dynamically", () => {
    expect(workbookCycleRange(6, 2027)).toEqual({
      cycleStart: "2027-06-01",
      cycleEnd: "2028-05-31",
      rollsOverYear: true,
    });
    const leap = workbookDateToColumn(6, 2027, "2028-02-29");
    expect(leap).not.toBeNull();
    expect(workbookOffsetToDate(6, 2027, leap!.offset)).toBe("2028-02-29");
    expect(workbookDateToColumn(1, 2028, "2028-02-29")).toEqual({ column: "BI", offset: 59 });
    expect(workbookDateToColumn(1, 2029, "2029-02-29")).toBeNull();
  });

  it("validates attendance/leave codes and flags Excel serial dates like CI33", () => {
    expect(validateWorkbookLeaveCode("v")).toEqual({ ok: true, code: "V", creditedDays: 1 });
    expect(validateWorkbookLeaveCode("HV")).toEqual({ ok: true, code: "HV", creditedDays: 0.5 });
    expect(validateWorkbookLeaveCode("L")).toEqual({ ok: true, code: "LATE", creditedDays: 0 });
    expect(validateWorkbookLeaveCode("A")).toEqual({ ok: true, code: "ABSENT", creditedDays: 0 });
    expect(validateWorkbookLeaveCode("B")).toEqual({ ok: true, code: "B", creditedDays: 1 });
    const serial = validateWorkbookLeaveCode("46260");
    expect(serial.ok).toBe(false);
    if (!serial.ok) expect(serial.reason).toContain("Excel serial date");
  });
});
