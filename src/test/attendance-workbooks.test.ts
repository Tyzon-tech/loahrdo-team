import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";
import * as books from "../../scripts/attendance-workbooks.mjs";
const {
  assertExactWorkbook,
  compareWorkbookParts,
  fingerprintWorkbook,
  importOriginals,
  privateWorkbookRoot,
  relocatePublicWorkbooks,
  trackerFiles,
  verifyOriginals,
} = books;

async function workbook(marker = "original") {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  zip.file("xl/workbook.xml", "<workbook/>");
  zip.file("xl/worksheets/sheet1.xml", `<worksheet>${marker}</worksheet>`);
  zip.file("xl/vbaProject.bin", Buffer.from([0, 1, 2, 255]));
  zip.file("xl/drawings/drawing1.xml", "<drawing/>");
  return zip.generateAsync({ type: "nodebuffer" });
}

describe("private attendance workbook preservation", () => {
  it("keeps XLSM workbooks out of public assets", async () => {
    const publicFiles = await readdir(path.resolve("public"), { recursive: true });
    expect(publicFiles.filter((filename) => filename.toLowerCase().endsWith(".xlsm"))).toEqual([]);
  });

  it("rejects storage under the public web root", async () => {
    vi.stubEnv("ATTENDANCE_WORKBOOK_DIR", path.resolve("public/private-attendance"));
    try {
      await expect(privateWorkbookRoot()).rejects.toThrow("outside the web root");
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("detects changed cells and removed drawings without losing VBA evidence", async () => {
    const bytes = await workbook();
    const original = await fingerprintWorkbook(bytes);
    expect(() => assertExactWorkbook(original, original)).not.toThrow();
    const edited = await JSZip.loadAsync(bytes);
    edited.file("xl/worksheets/sheet1.xml", "<worksheet>edited</worksheet>");
    edited.remove("xl/drawings/drawing1.xml");
    const candidate = await fingerprintWorkbook(await edited.generateAsync({ type: "nodebuffer" }));
    expect(compareWorkbookParts(original, candidate)).toEqual({
      removed: ["xl/drawings/drawing1.xml"],
      added: [],
      changed: ["xl/worksheets/sheet1.xml"],
    });
    expect(() => assertExactWorkbook(original, candidate)).toThrow("Workbook bytes differ");
    edited.remove("xl/vbaProject.bin");
    await expect(
      fingerprintWorkbook(await edited.generateAsync({ type: "nodebuffer" })),
    ).rejects.toThrow("vbaProject.bin");
  });

  it("copies originals byte-for-byte, resumes safely and refuses to overwrite changed copies", async () => {
    const source = await mkdtemp(path.join(os.tmpdir(), "attendance-source-"));
    const target = await mkdtemp(path.join(os.tmpdir(), "attendance-private-"));
    try {
      const bytes = await workbook();
      for (const filename of Object.values(trackerFiles) as string[])
        await writeFile(path.join(source, filename), bytes);
      await importOriginals(source, target);
      await importOriginals(source, target);
      await verifyOriginals(target);
      const filename = trackerFiles.BASIC_ED;
      expect(await readFile(path.join(target, "masters", filename))).toEqual(bytes);
      const changed = await workbook("changed");
      await writeFile(path.join(target, "working", filename), changed);
      await expect(verifyOriginals(target)).rejects.toThrow("Workbook bytes differ");
      await expect(importOriginals(source, target)).rejects.toThrow("Workbook bytes differ");
      expect(await readFile(path.join(target, "working", filename))).toEqual(changed);
      expect(await readFile(path.join(target, "masters", filename))).toEqual(bytes);
    } finally {
      const temp = await realpath(os.tmpdir());
      expect(path.dirname(await realpath(source))).toBe(temp);
      expect(path.dirname(await realpath(target))).toBe(temp);
      await rm(source, { recursive: true, force: true });
      await rm(target, { recursive: true, force: true });
    }
  });

  it("backs up all three public copies before removal and refuses mismatched operational files", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "attendance-relocate-"));
    const source = path.join(root, "source");
    const target = path.join(root, "private");
    await Promise.all([mkdir(source), mkdir(target)]);
    try {
      const samples = await Promise.all(
        (Object.values(trackerFiles) as string[]).map(async (filename, index) => ({
          filename,
          bytes: await workbook(`original-${index}`),
        })),
      );
      for (const sample of samples)
        await writeFile(path.join(source, sample.filename), sample.bytes);
      await importOriginals(source, target);
      const revised = await workbook("saved-in-excel");
      await writeFile(path.join(source, trackerFiles.BASIC_ED), revised);
      samples[0]!.bytes = revised;
      const operational = path.join(target, "operational");
      await mkdir(operational);
      await writeFile(path.join(operational, trackerFiles.BASIC_ED), await workbook("different"));
      await expect(relocatePublicWorkbooks(source, target)).rejects.toThrow(
        "Workbook bytes differ",
      );
      expect(await readdir(source)).toHaveLength(3);
      await rm(path.join(operational, trackerFiles.BASIC_ED));
      const moved = await relocatePublicWorkbooks(source, target);
      expect(await readdir(source)).toEqual([]);
      for (const { filename, bytes } of samples) {
        expect(await readFile(path.join(moved.backupDirectory, filename))).toEqual(bytes);
        expect(await readFile(path.join(operational, filename))).toEqual(bytes);
      }
      await verifyOriginals(target);
      expect(await readFile(path.join(target, "masters", trackerFiles.BASIC_ED))).not.toEqual(
        revised,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
