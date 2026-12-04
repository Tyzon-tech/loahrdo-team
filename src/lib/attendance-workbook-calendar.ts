import { ATTENDANCE_CODES, type AttendanceCode } from "./late-absences";

export const WORKBOOK_DAILY_COLUMNS = 372;

const WORKBOOK_SECTION_LABELS = new Set(["RESIGNED", "INACTIVE", "SEPARATED", "RETIRED"]);

/**
 * Recognizes confirmed non-employee section divider labels (e.g. "RESIGNED") when a row has no
 * comma-formatted person name. Callers still inspect daily cells so no attendance code is dropped.
 */
export function isWorkbookSectionLabel(value: string) {
  return WORKBOOK_SECTION_LABELS.has(value.trim().toUpperCase());
}

/**
 * Reconciles STAFF!A3 (1..12 month selector within the 12-month cycle) with STAFF!A1/A2 so
 * callers get the exact calendar year and month (YYYY-MM) for that selector slot.
 */
export function workbookSelectedMonthIso(
  startMonth: number,
  startYear: number,
  selectedMonth: number,
) {
  assertStart(startMonth, startYear);
  if (!Number.isInteger(selectedMonth) || selectedMonth < 1 || selectedMonth > 12) return null;
  const absMonth = startMonth - 1 + (selectedMonth - 1);
  const year = startYear + Math.floor(absMonth / 12);
  const month = (absMonth % 12) + 1;
  return `${year}-${String(month).padStart(2, "0")}`;
}

export function columnLetters(columnNumber: number) {
  let result = "";
  for (let current = columnNumber; current > 0; current = Math.floor((current - 1) / 26)) {
    result = String.fromCharCode(65 + ((current - 1) % 26)) + result;
  }
  return result;
}

function assertStart(startMonth: number, startYear: number) {
  if (
    !Number.isInteger(startMonth) ||
    startMonth < 1 ||
    startMonth > 12 ||
    !Number.isInteger(startYear) ||
    startYear < 2000 ||
    startYear > 2100
  ) {
    throw new Error("STAFF!A1/A2 must identify a valid start month (1-12) and year (2000-2100).");
  }
}

/**
 * Computes the exact 12-month cycle start and end dates from STAFF!A1 (startMonth) and STAFF!A2
 * (startYear), handling academic-cycle year rollover (e.g. A1=6, A2=2026 -> 2026-06-01..2027-05-31)
 * and leap years dynamically for any future year.
 */
export function workbookCycleRange(startMonth: number, startYear: number) {
  assertStart(startMonth, startYear);
  const start = new Date(Date.UTC(startYear, startMonth - 1, 1));
  const end = new Date(Date.UTC(startYear, startMonth - 1 + 12, 0));
  return {
    cycleStart: start.toISOString().slice(0, 10),
    cycleEnd: end.toISOString().slice(0, 10),
    rollsOverYear: startMonth > 1,
  };
}

/**
 * Maps a 0-based daily column offset (0..371, corresponding to STAFF!B..NI) to its ISO date
 * using the workbook's actual A1/A2 formula semantics, or null if the slot is a nonexistent day
 * (e.g. Feb 29 in a non-leap year, Feb 30/31, Apr/Jun/Sep/Nov 31).
 */
export function workbookOffsetToDate(
  startMonth: number,
  startYear: number,
  offset: number,
): string | null {
  assertStart(startMonth, startYear);
  if (!Number.isInteger(offset) || offset < 0 || offset >= WORKBOOK_DAILY_COLUMNS) return null;
  const block = Math.floor(offset / 31);
  const day = (offset % 31) + 1;
  const absMonth = startMonth - 1 + block;
  const year = startYear + Math.floor(absMonth / 12);
  const monthIndex = absMonth % 12;
  const date = new Date(Date.UTC(year, monthIndex, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== monthIndex ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date.toISOString().slice(0, 10);
}

/**
 * Exact inverse of workbookOffsetToDate: resolves an ISO date within the workbook's 12-month cycle
 * to its STAFF column letter and 0-based offset, or null if outside the cycle or not a real date.
 */
export function workbookDateToColumn(
  startMonth: number,
  startYear: number,
  isoDate: string,
): { column: string; offset: number } | null {
  assertStart(startMonth, startYear);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const block = (year - startYear) * 12 + (month - startMonth);
  if (block < 0 || block >= 12) return null;
  const offset = block * 31 + (day - 1);
  return { column: columnLetters(offset + 2), offset };
}

export function validateWorkbookLeaveCode(
  rawValue: string,
): { ok: true; code: AttendanceCode; creditedDays: number } | { ok: false; reason: string } {
  const raw = rawValue.trim().toUpperCase();
  const code = raw === "L" ? "LATE" : raw === "A" ? "ABSENT" : raw;
  if (Object.hasOwn(ATTENDANCE_CODES, code)) {
    const typed = code as AttendanceCode;
    return { ok: true, code: typed, creditedDays: ATTENDANCE_CODES[typed].creditedDays };
  }
  if (/^\d{5}(?:\.\d+)?$/.test(raw)) {
    return {
      ok: false,
      reason: "Cell contains an Excel serial date number instead of an attendance or leave code.",
    };
  }
  return { ok: false, reason: "Attendance or leave code is unsupported." };
}

/**
 * Returns the institutional YYYY-MM-DD date in Asia/Manila regardless of server or workstation timezone.
 */
export function manilaTodayIso(now: Date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}
