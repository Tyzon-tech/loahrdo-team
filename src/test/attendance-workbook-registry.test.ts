import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import {
  inspectRegisteredWorkbook,
  sanitizeWorkbookFilename,
  workbookCycleSchema,
} from "@/lib/attendance-workbook-registry";

async function xlsm(marker = "original", includeVba = true) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  zip.file("xl/workbook.xml", "<workbook/>");
  zip.file("xl/_rels/workbook.xml.rels", "<Relationships/>");
  if (includeVba) zip.file("xl/vbaProject.bin", marker);
  return zip.generateAsync({ type: "nodebuffer" });
}

describe("attendance workbook registry validation", () => {
  it("accepts dynamically supplied calendar years, including leap-year 2028", () => {
    expect(
      workbookCycleSchema.parse({
        cycleType: "CALENDAR_YEAR",
        cycleLabel: "2028",
        startsOn: "2028-01-01",
        endsOn: "2028-12-31",
      }),
    ).toMatchObject({ cycleLabel: "2028" });
  });



  it("supports academic cycles containing February 29 and rejects impossible dates", () => {
    expect(
      workbookCycleSchema.parse({
        cycleType: "ACADEMIC_CYCLE",
        cycleLabel: "Leap-year academic cycle",
        startsOn: "2028-02-29",
        endsOn: "2029-02-28",
      }).startsOn,
    ).toBe("2028-02-29");
    expect(() =>
      workbookCycleSchema.parse({
        cycleType: "ACADEMIC_CYCLE",
        cycleLabel: "Invalid cycle",
        startsOn: "2027-02-29",
        endsOn: "2028-02-28",
      }),
    ).toThrow();
  });

  it("requires complete calendar-year ranges and valid chronological periods", () => {
    expect(() =>
      workbookCycleSchema.parse({
        cycleType: "CALENDAR_YEAR",
        cycleLabel: "2028",
        startsOn: "2028-01-01",
        endsOn: "2028-06-30",
      }),
    ).toThrow();
    expect(() =>
      workbookCycleSchema.parse({
        cycleType: "ACADEMIC_CYCLE",
        cycleLabel: "Reversed",
        startsOn: "2030-01-01",
        endsOn: "2029-12-31",
      }),
    ).toThrow();
  });

  it("sanitizes Windows upload paths while requiring an XLSM extension", () => {
    expect(sanitizeWorkbookFilename("C:\\HR\\2028 tracker.xlsm")).toBe("2028 tracker.xlsm");
    expect(() => sanitizeWorkbookFilename("tracker.xlsx")).toThrow("valid filename");
  });

  it("accepts intact XLSM packages, preserves their bytes, and rejects missing VBA projects", async () => {
    const bytes = await xlsm();
    const upload = await inspectRegisteredWorkbook("tracker.xlsm", bytes.toString("base64"));
    expect(upload.bytes).toEqual(bytes);
    expect(upload.fingerprint.parts["xl/vbaProject.bin"]).toBeDefined();

    const withoutVba = await xlsm("no-vba", false);
    await expect(
      inspectRegisteredWorkbook("tracker.xlsm", withoutVba.toString("base64")),
    ).rejects.toThrow("xl/vbaProject.bin");
  });
});