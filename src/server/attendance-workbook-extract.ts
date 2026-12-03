import { createHash } from "node:crypto";
import path from "node:path";
import JSZip from "jszip";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { ATTENDANCE_CODES, type StaffGroup } from "@/lib/late-absences";
import {
  workbookSyncSnapshotSchema,
  type WorkbookSyncEmployee,
} from "@/lib/attendance-workbook-sync";

const spreadsheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const officeRelNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageRelNs = "http://schemas.openxmlformats.org/package/2006/relationships";
const dailyColumns = 372;

type Cell = { value: string; kind: string; formula: boolean };
export type WorkbookExtractionIssue = { row: number; cell: string; reason: string };

function walkXml(
  xml: string,
  open: (tag: SaxesTagNS) => void,
  text: (value: string) => void,
  close: (tag: SaxesTagNS) => void,
) {
  if (xml.length > 60_000_000) throw new Error("Workbook XML is too large to inspect safely.");
  const parser = new SaxesParser({ xmlns: true });
  parser.on("opentag", open);
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", close);
  parser.write(xml).close();
}

function column(number: number) {
  let result = "";
  for (let current = number; current > 0; current = Math.floor((current - 1) / 26)) {
    result = String.fromCharCode(65 + ((current - 1) % 26)) + result;
  }
  return result;
}

function columnNumber(address: string) {
  const letters = /^([A-Z]{1,3})[1-9]\d*$/.exec(address)?.[1];
  if (!letters) throw new Error("The workbook contains an invalid cell address.");
  return [...letters].reduce((number, letter) => number * 26 + letter.charCodeAt(0) - 64, 0);
}

async function part(zip: JSZip, name: string) {
  const file = zip.file(name);
  if (!file) throw new Error(`Workbook part is missing: ${name}.`);
  const xml = await file.async("string");
  if (xml.length > 60_000_000) throw new Error("Workbook XML is too large to inspect safely.");
  return xml;
}

async function staffPart(zip: JSZip) {
  let relationshipId: string | undefined;
  walkXml(
    await part(zip, "xl/workbook.xml"),
    (tag) => {
      if (
        tag.uri === spreadsheetNs &&
        tag.local === "sheet" &&
        tag.attributes["name"]?.value === "STAFF"
      ) {
        if (relationshipId) throw new Error("Workbook has duplicate STAFF sheets.");
        relationshipId = Object.values(tag.attributes).find(
          (attribute) => attribute.uri === officeRelNs && attribute.local === "id",
        )?.value;
      }
    },
    () => {},
    () => {},
  );
  if (!relationshipId) throw new Error("Workbook STAFF sheet is missing.");
  let target: string | undefined;
  walkXml(
    await part(zip, "xl/_rels/workbook.xml.rels"),
    (tag) => {
      if (
        tag.uri === packageRelNs &&
        tag.local === "Relationship" &&
        tag.attributes["Id"]?.value === relationshipId
      ) {
        target = tag.attributes["Target"]?.value;
      }
    },
    () => {},
    () => {},
  );
  if (!target || /^[a-z]+:/i.test(target))
    throw new Error("Workbook STAFF sheet relationship is invalid.");
  const name = path.posix.normalize(target.startsWith("/") ? target.slice(1) : `xl/${target}`);
  if (!/^xl\/worksheets\/[^/]+\.xml$/.test(name)) {
    throw new Error("Workbook STAFF sheet points outside its worksheet directory.");
  }
  return name;
}

async function sharedStrings(zip: JSZip) {
  if (!zip.file("xl/sharedStrings.xml")) return [];
  const strings: string[] = [];
  let value: string | null = null;
  let inText = false;
  walkXml(
    await part(zip, "xl/sharedStrings.xml"),
    (tag) => {
      if (tag.uri !== spreadsheetNs) return;
      if (tag.local === "si") value = "";
      if (tag.local === "t" && value !== null) inText = true;
    },
    (text) => {
      if (inText && value !== null) value += text;
    },
    (tag) => {
      if (tag.uri !== spreadsheetNs) return;
      if (tag.local === "t") inText = false;
      if (tag.local === "si" && value !== null) {
        strings.push(value);
        value = null;
      }
    },
  );
  return strings;
}

function staffCells(xml: string, strings: string[]) {
  const cells = new Map<string, Cell>();
  let row = 0;
  let active: { address: string; kind: string; raw: string; formula: boolean } | null = null;
  let reading: "v" | "t" | null = null;
  walkXml(
    xml,
    (tag) => {
      if (tag.uri !== spreadsheetNs) return;
      if (tag.local === "row") row = Number(tag.attributes["r"]?.value);
      if (tag.local === "c" && row) {
        const address = tag.attributes["r"]?.value ?? "";
        const found = /^([A-Z]{1,3})([1-9]\d*)$/.exec(address);
        if (!found || Number(found[2]) !== row)
          throw new Error("Workbook has an invalid STAFF cell address.");
        active = { address, kind: tag.attributes["t"]?.value ?? "n", raw: "", formula: false };
        if (cells.has(address)) throw new Error("Workbook has duplicate STAFF cells.");
      }
      if (active && tag.local === "f") active.formula = true;
      if (active && (tag.local === "v" || (tag.local === "t" && active.kind === "inlineStr")))
        reading = tag.local;
    },
    (value) => {
      if (active && reading) active.raw += value;
    },
    (tag) => {
      if (tag.uri !== spreadsheetNs) return;
      if (tag.local === reading) reading = null;
      if (tag.local === "c" && active) {
        let value = active.raw;
        if (active.kind === "s") {
          const index = Number(value);
          if (!/^\d+$/.test(value) || index >= strings.length)
            throw new Error("Workbook shared string index is invalid.");
          value = strings[index]!;
        }
        if (columnNumber(active.address) <= 389 && (row <= 3 || row >= 8)) {
          cells.set(active.address, { value, kind: active.kind, formula: active.formula });
        }
        active = null;
      }
      if (tag.local === "row") row = 0;
    },
  );
  return cells;
}

export async function extractAttendanceWorkbook(
  bytes: Buffer,
  input: { group: StaffGroup; version: string; capturedAt: string },
) {
  if (
    bytes.length > 26_000_000 ||
    createHash("sha256").update(bytes).digest("hex") !== input.version
  ) {
    throw new Error("Workbook bytes do not match the registered version.");
  }
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  if (!zip.file("xl/vbaProject.bin")) throw new Error("Workbook VBA project is missing.");
  const cells = staffCells(await part(zip, await staffPart(zip)), await sharedStrings(zip));
  const issues: WorkbookExtractionIssue[] = [];
  const issue = (row: number, cell: string, reason: string) => {
    if (issues.length >= 1000) throw new Error("Workbook needs too many cell reviews.");
    issues.push({ row, cell, reason });
  };
  const value = (address: string) => cells.get(address)?.value.trim() ?? "";
  const year = Number(value("A2"));
  const month = Number(value("A1"));
  if (
    !Number.isInteger(year) ||
    year < 2000 ||
    year > 2100 ||
    !Number.isInteger(month) ||
    month < 1 ||
    month > 12
  ) {
    throw new Error("STAFF!A1/A2 must identify a valid month and calendar year.");
  }
  const start = `${year}-01-01`;
  const end = `${year}-12-31`;
  const selectedMonth = Number(value("A3"));
  if (!Number.isInteger(selectedMonth) || selectedMonth < 1 || selectedMonth > 12) {
    issue(3, "A3", "Selected workbook month is invalid.");
  }
  for (let offset = 0; offset < dailyColumns; offset++) {
    const date = new Date(Date.UTC(year, Math.floor(offset / 31), (offset % 31) + 1));
    if (date.getUTCMonth() !== Math.floor(offset / 31)) continue;
    const address = `${column(offset + 2)}3`;
    if (!["0", "1", "true", "false"].includes(value(address).toLowerCase())) {
      issue(3, address, "Calculated workday flag is missing or invalid.");
    }
  }
  const rows = [...cells.keys()]
    .filter((address) => /^A(?:[8-9]|[1-9]\d{1,3})$/.test(address) && value(address))
    .map((address) => Number(address.slice(1)))
    .sort((left, right) => left - right);
  const namedRows = new Set(rows);
  const unnamedRows = new Set<number>();
  for (const [address, cell] of cells) {
    const row = Number(/\d+$/.exec(address)?.[0]);
    const col = columnNumber(address);
    if (
      row >= 8 &&
      col >= 2 &&
      col <= 373 &&
      cell.value.trim() &&
      !cell.formula &&
      !namedRows.has(row)
    ) {
      unnamedRows.add(row);
    }
  }
  for (const row of unnamedRows) issue(row, `A${row}`, "Attendance entry has no employee name.");
  const employees: WorkbookSyncEmployee[] = [];
  const numberAt = (row: number, col: string) => {
    const address = `${col}${row}`;
    const cell = cells.get(address);
    const raw = cell?.value.trim() ?? "";
    const number = Number(raw);
    if (
      !raw ||
      cell?.kind === "e" ||
      !Number.isFinite(number) ||
      Math.abs(number) > 9999 ||
      Math.abs(number * 10 - Math.round(number * 10)) > 1e-8
    ) {
      issue(row, address, "Calculated leave result is missing or invalid.");
      return null;
    }
    return number;
  };
  for (const row of rows) {
    const before = issues.length;
    const fullName = value(`A${row}`);
    if (fullName.length > 190 || !fullName.includes(",")) {
      issue(row, `A${row}`, "Employee name needs HR identity review.");
    }
    const incidents: WorkbookSyncEmployee["incidents"] = [];
    for (let offset = 0; offset < dailyColumns; offset++) {
      const address = `${column(offset + 2)}${row}`;
      const cell = cells.get(address);
      const raw = cell?.value.trim().toUpperCase() ?? "";
      if (!raw) continue;
      const date = new Date(Date.UTC(year, Math.floor(offset / 31), (offset % 31) + 1));
      if (date.getUTCMonth() !== Math.floor(offset / 31)) {
        issue(row, address, "Code appears in a nonexistent calendar day.");
        continue;
      }
      const code = raw === "L" ? "LATE" : raw === "A" ? "ABSENT" : raw;
      if (cell?.formula || cell?.kind === "e" || !Object.hasOwn(ATTENDANCE_CODES, code)) {
        issue(row, address, "Attendance or leave code is unsupported.");
        continue;
      }
      incidents.push({
        date: date.toISOString().slice(0, 10),
        code,
        creditedDays: ATTENDANCE_CODES[code as keyof typeof ATTENDANCE_CODES].creditedDays,
      });
    }
    // Read Excel's saved calculation results. Never recompute its leave-breakup or remaining-credit formulas.
    const calculated = new Map(
      [
        "NJ",
        "NK",
        "NL",
        "NM",
        "NN",
        "NO",
        "NP",
        "NQ",
        "NR",
        "NS",
        "NT",
        "NU",
        "NV",
        "NW",
        "NX",
        "NY",
      ].map((col) => [col, numberAt(row, col)] as const),
    );
    if (issues.length !== before) continue;
    employees.push({
      sheetRowNumber: row,
      fullName,
      cycleStart: start,
      cycleEnd: end,
      balances: {
        leavesThisMonth: calculated.get("NJ")!,
        leavesThisYear: calculated.get("NK")!,
        remainingEl: calculated.get("NW")!,
        remainingSl: calculated.get("NX")!,
        remainingVl: calculated.get("NY")!,
        remainingBl: null,
      },
      incidents,
    });
  }
  const snapshot = workbookSyncSnapshotSchema.parse({ ...input, employees });
  return { snapshot, issues, rowsSeen: rows.length, cycleStart: start, cycleEnd: end };
}
