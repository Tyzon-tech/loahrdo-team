export function spreadsheetCellReference(rowIndex: number, columnIndex: number) {
  if (
    !Number.isInteger(rowIndex) ||
    rowIndex < 0 ||
    !Number.isInteger(columnIndex) ||
    columnIndex < 0
  ) {
    throw new Error("Spreadsheet coordinates must be non-negative integers.");
  }
  let column = columnIndex + 1;
  let letters = "";
  while (column > 0) {
    const remainder = (column - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    column = Math.floor((column - 1) / 26);
  }
  return `${letters}${rowIndex + 1}`;
}

export function monthNavigationTarget(current: number, direction: "previous" | "next") {
  if (!Number.isInteger(current) || current < 1 || current > 12) {
    throw new Error("The workbook month control is outside its supported range.");
  }
  return direction === "previous" ? Math.max(1, current - 1) : Math.min(12, current + 1);
}

export function selectedMonthColumns(month: number) {
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error("The workbook month control is outside its supported range.");
  }
  return { first: 1 + (month - 1) * 31, last: month * 31 };
}

export function attendanceDateForColumn(startYear: number, startMonth: number, column: number) {
  if (!Number.isInteger(startYear) || startYear < 2000 || startYear > 2100) {
    throw new Error("The workbook cycle year is outside its supported range.");
  }
  if (!Number.isInteger(startMonth) || startMonth < 1 || startMonth > 12) {
    throw new Error("The workbook cycle start month is outside its supported range.");
  }
  if (!Number.isInteger(column) || column < 1 || column > 372) {
    throw new Error("The workbook attendance column is outside its supported range.");
  }

  const offset = column - 1;
  const selector = Math.floor(offset / 31) + 1;
  const monthIndex = startMonth + selector - 1;
  const year = startYear + Math.floor((selector + startMonth) / 12);
  const month = ((monthIndex - 1) % 12) + 1;
  const day = (offset % 31) + 1;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1) return null;
  return date.toISOString().slice(0, 10);
}

function intersects(
  row: number,
  column: number,
  rowCount: number,
  columnCount: number,
  firstRow: number,
  lastRow: number,
  firstColumn: number,
  lastColumn: number,
) {
  return (
    row <= lastRow &&
    row + rowCount - 1 >= firstRow &&
    column <= lastColumn &&
    column + columnCount - 1 >= firstColumn
  );
}

export function workbookRangeTouchesCalendarConfiguration(
  sheetName: string,
  row: number,
  column: number,
  rowCount: number,
  columnCount: number,
) {
  if (
    !Number.isInteger(row) ||
    row < 0 ||
    !Number.isInteger(column) ||
    column < 0 ||
    !Number.isInteger(rowCount) ||
    rowCount < 1 ||
    !Number.isInteger(columnCount) ||
    columnCount < 1
  ) {
    return false;
  }
  if (sheetName === "Holidays" || sheetName === "Sheet3") return true;
  if (sheetName !== "STAFF") return false;

  return (
    intersects(row, column, rowCount, columnCount, 0, 2, 0, 0) ||
    intersects(row, column, rowCount, columnCount, 6, 19, 393, 394)
  );
}

export function isWorkbookCalendarConfigurationCell(sheetName: string, reference: string) {
  const match = /^([A-Z]{1,3})([1-9]\d*)$/.exec(reference);
  if (!match) return false;
  let column = 0;
  for (const character of match[1]!) {
    column = column * 26 + character.charCodeAt(0) - 64;
  }
  const row = Number(match[2]) - 1;
  return workbookRangeTouchesCalendarConfiguration(sheetName, row, column - 1, 1, 1);
}

export function persistableWorkbookChanges<T extends { sheetName: string; reference: string }>(
  changes: readonly T[],
) {
  return changes.filter(
    (change) => !isWorkbookCalendarConfigurationCell(change.sheetName, change.reference),
  );
}
