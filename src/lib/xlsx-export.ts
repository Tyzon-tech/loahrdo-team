import JSZip from "jszip";

export type XlsxRow =
  | { kind: "data"; cells: readonly string[] }
  | { kind: "section"; label: string }
  | { kind: "spacer" };

export interface XlsxSheet {
  name: string;
  headers: readonly string[];
  minWidths?: readonly number[];
  rows: readonly XlsxRow[];
}

function xmlEscape(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function safeCellText(value: string) {
  // Neutralize Excel formula injection on user-supplied values.
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

function colRef(index: number) {
  let n = index + 1;
  let letters = "";
  while (n > 0) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function sanitizeSheetName(name: string, used: Set<string>) {
  const base =
    name
      .replace(/[\\/?*[\]:]/g, " ")
      .trim()
      .slice(0, 31) || "Sheet";
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    const tag = ` ${suffix++}`;
    candidate = `${base.slice(0, 31 - tag.length)}${tag}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function buildStylesXml() {
  // Style indices (cellXfs):
  // 0 = default body, 1 = table header (bold white on navy), 2 = section banner (bold dark on light tint), 3 = bordered data cell
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="3">
    <font><sz val="11"/><name val="Calibri"/><color rgb="FF1F2937"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/><color rgb="FFFFFFFF"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/><color rgb="FF1E3A5F"/></font>
  </fonts>
  <fills count="4">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E3A5F"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF5"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFD9E1EC"/></left>
      <right style="thin"><color rgb="FFD9E1EC"/></right>
      <top style="thin"><color rgb="FFD9E1EC"/></top>
      <bottom style="thin"><color rgb="FFD9E1EC"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="4">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" indent="1"/>
    </xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" indent="1"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" indent="1"/>
    </xf>
  </cellXfs>
</styleSheet>`;
}

function buildWorksheetXml(sheet: XlsxSheet) {
  const colCount = sheet.headers.length;
  const widths = sheet.headers.map((h, i) => Math.max(h.length + 6, sheet.minWidths?.[i] ?? 14));
  for (const row of sheet.rows) {
    if (row.kind !== "data") continue;
    for (let i = 0; i < colCount; i += 1) {
      const len = (row.cells[i] ?? "").length + 5;
      if (len > widths[i]!) widths[i] = len;
    }
  }
  const colsXml = widths
    .map(
      (w, i) =>
        `<col min="${i + 1}" max="${i + 1}" width="${Math.min(w, 48).toFixed(2)}" customWidth="1"/>`,
    )
    .join("");

  const xmlRows: string[] = [];
  // Row 1: Header
  const headerCells = sheet.headers
    .map(
      (h, colIdx) =>
        `<c r="${colRef(colIdx)}1" s="1" t="inlineStr"><is><t>${xmlEscape(h)}</t></is></c>`,
    )
    .join("");
  xmlRows.push(`<row r="1" ht="26" customHeight="1">${headerCells}</row>`);

  let rowNum = 2;
  for (const row of sheet.rows) {
    if (row.kind === "spacer") {
      xmlRows.push(`<row r="${rowNum}" ht="10" customHeight="1"/>`);
      rowNum += 1;
      continue;
    }
    if (row.kind === "section") {
      const sectionCells = Array.from({ length: colCount }, (_, colIdx) => {
        if (colIdx === 0) {
          return `<c r="A${rowNum}" s="2" t="inlineStr"><is><t>${xmlEscape(safeCellText(row.label))}</t></is></c>`;
        }
        return `<c r="${colRef(colIdx)}${rowNum}" s="2"/>`;
      }).join("");
      xmlRows.push(`<row r="${rowNum}" ht="22" customHeight="1">${sectionCells}</row>`);
      rowNum += 1;
      continue;
    }
    const dataCells = Array.from({ length: colCount }, (_, colIdx) => {
      const text = safeCellText(row.cells[colIdx] ?? "");
      return `<c r="${colRef(colIdx)}${rowNum}" s="3" t="inlineStr"><is><t>${xmlEscape(text)}</t></is></c>`;
    }).join("");
    xmlRows.push(`<row r="${rowNum}" ht="21" customHeight="1">${dataCells}</row>`);
    rowNum += 1;
  }

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews>
    <sheetView workbookViewId="0">
      <pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>
    </sheetView>
  </sheetViews>
  <sheetFormatPr defaultRowHeight="20"/>
  <cols>${colsXml}</cols>
  <sheetData>${xmlRows.join("")}</sheetData>
</worksheet>`;
}

export async function buildXlsxWorkbook(sheets: readonly XlsxSheet[]): Promise<Uint8Array> {
  const usedNames = new Set<string>();
  const normalized = sheets.map((s) => ({ ...s, name: sanitizeSheetName(s.name, usedNames) }));

  const zip = new JSZip();
  const sheetOverrides = normalized
    .map(
      (_, i) =>
        `  <Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )
    .join("\n");

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${sheetOverrides}
</Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
  );
  zip.file("xl/styles.xml", buildStylesXml());

  const sheetNodes = normalized
    .map((s, i) => `    <sheet name="${xmlEscape(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join("\n");
  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
${sheetNodes}
  </sheets>
</workbook>`,
  );

  const sheetRels = normalized
    .map(
      (_, i) =>
        `  <Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
    )
    .join("\n");
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${sheetRels}
  <Relationship Id="rId${normalized.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
  );

  normalized.forEach((sheet, i) => {
    zip.file(`xl/worksheets/sheet${i + 1}.xml`, buildWorksheetXml(sheet));
  });

  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

export async function buildXlsxBlob(
  sheetName: string,
  headers: readonly string[],
  rows: ReadonlyArray<readonly string[]>,
): Promise<Uint8Array> {
  return buildXlsxWorkbook([
    {
      name: sheetName,
      headers,
      rows: rows.map((cells) => ({ kind: "data", cells })),
    },
  ]);
}
