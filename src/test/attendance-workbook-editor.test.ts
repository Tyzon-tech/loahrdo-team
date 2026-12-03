import { createHash } from "node:crypto";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { compareWorkbookParts, fingerprintWorkbook } from "../../scripts/attendance-workbooks.mjs";
import { patchWorkbookCells } from "../../scripts/attendance-workbook-editor.mjs";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function sampleWorkbook() {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  zip.file(
    "xl/workbook.xml",
    '<workbook xmlns:r="r"><sheets><sheet name="STAFF" r:id="rId1"/><sheet name="Holidays" r:id="rId2"/></sheets></workbook>',
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
  );
  zip.file(
    "xl/worksheets/sheet1.xml",
    '<worksheet><cols><col min="1" max="1" width="31" customWidth="1"/><col min="2" max="373" width="3.7" hidden="1" customWidth="1"/><col min="374" max="374" width="9" customWidth="1"/></cols><sheetData><row r="1"><c r="A1" s="1"><v>6</v></c><c r="B1" s="2"/><c r="C1" s="4"/></row><row r="2"><c r="A2" s="3"/></row><row r="3"><c r="A3" s="5"><v>6</v></c></row></sheetData></worksheet>',
  );
  zip.file(
    "xl/worksheets/sheet2.xml",
    '<worksheet><sheetData><row r="1"/></sheetData></worksheet>',
  );
  zip.file("xl/vbaProject.bin", Buffer.from([0, 1, 2, 255]));
  zip.file("xl/drawings/drawing1.xml", "<drawing/>");
  return zip.generateAsync({ type: "nodebuffer" });
}

describe("lossless attendance workbook cell patching", () => {
  it("patches values and formulas in place while preserving all unrelated package parts", async () => {
    const source = await sampleWorkbook();
    const original = await fingerprintWorkbook(source);
    const output = await patchWorkbookCells(source, [
      { sheetName: "STAFF", reference: "A1", value: "  HR & staff  " },
      { sheetName: "STAFF", reference: "B1", value: 12.5 },
      { sheetName: "STAFF", reference: "C1", formula: '=A1&"!"', value: "  HR & staff  !" },
      { sheetName: "STAFF", reference: "D1", value: true },
      { sheetName: "STAFF", reference: "A2", value: null },
      { sheetName: "Holidays", reference: "B2", value: "2026-07-04" },
    ]);
    const candidate = await fingerprintWorkbook(output);
    const zip = await JSZip.loadAsync(output);
    const staffXml = await zip.file("xl/worksheets/sheet1.xml")!.async("string");
    const holidaysXml = await zip.file("xl/worksheets/sheet2.xml")!.async("string");

    expect(staffXml).toContain(
      '<c r="A1" s="1" t="inlineStr"><is><t xml:space="preserve">  HR &amp; staff  </t></is></c>',
    );
    expect(staffXml).toContain('<c r="B1" s="2"><v>12.5</v></c>');
    expect(staffXml).toContain(
      '<c r="C1" s="4" t="str"><f>A1&amp;"!"</f><v>  HR &amp; staff  !</v></c>',
    );
    expect(staffXml).toContain('<c r="D1" t="b"><v>1</v></c>');
    expect(staffXml).toContain('<c r="A2" s="3"/>');
    expect(holidaysXml).toContain(
      '<row r="2"><c r="B2" t="inlineStr"><is><t>2026-07-04</t></is></c></row>',
    );
    expect(compareWorkbookParts(original, candidate)).toEqual({
      removed: [],
      added: [],
      changed: ["xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"],
    });
    expect(candidate.parts["xl/vbaProject.bin"]).toBe(original.parts["xl/vbaProject.bin"]);
    expect(candidate.parts["xl/drawings/drawing1.xml"]).toBe(
      original.parts["xl/drawings/drawing1.xml"],
    );
    expect(candidate.sha256).toBe(hash(output));
  });

  it("rejects malformed or out-of-range references and unsupported cell values", async () => {
    const source = await sampleWorkbook();
    await expect(
      patchWorkbookCells(source, [{ sheetName: "STAFF", reference: "A0", value: "x" }]),
    ).rejects.toThrow("Invalid spreadsheet cell reference");
    await expect(
      patchWorkbookCells(source, [{ sheetName: "STAFF", reference: "XFE1", value: "x" }]),
    ).rejects.toThrow("outside Excel limits");
    await expect(
      patchWorkbookCells(source, [{ sheetName: "STAFF", reference: "A1", value: Number.NaN }]),
    ).rejects.toThrow("Unsupported workbook cell value");
    await expect(
      patchWorkbookCells(source, [{ sheetName: "Missing", reference: "A1", value: "x" }]),
    ).rejects.toThrow("worksheet not found");
    await expect(
      patchWorkbookCells(source, [{ sheetName: "STAFF", reference: "A3", value: 13 }]),
    ).rejects.toThrow("STAFF!A3 must remain");
  });

  it("persists the selected month using the original 31-column visibility rules", async () => {
    const source = await sampleWorkbook();
    const output = await patchWorkbookCells(source, [
      { sheetName: "STAFF", reference: "A3", value: 7 },
    ]);
    const zip = await JSZip.loadAsync(output);
    const staffXml = await zip.file("xl/worksheets/sheet1.xml")!.async("string");
    const cols = staffXml.match(/<cols>[\s\S]*?<\/cols>/)?.[0];
    expect(cols).toContain('<col min="2" max="187" width="3.7" hidden="1" customWidth="1"/>');
    expect(cols).toContain('<col min="188" max="218" width="3.7" customWidth="1"/>');
    expect(cols).toContain('<col min="219" max="373" width="3.7" hidden="1" customWidth="1"/>');
  });
});
