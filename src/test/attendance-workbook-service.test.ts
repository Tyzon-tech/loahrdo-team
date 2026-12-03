import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import JSZip from "jszip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  importOriginals,
  privateWorkbookRoot,
  trackerFiles,
} from "../../scripts/attendance-workbooks.mjs";
import { requireAttendanceAdmin } from "@/server/attendance";
import { loadAttendanceWorkbook, saveAttendanceWorkbook } from "@/server/attendance-workbooks";

vi.mock("@/server/attendance", () => ({ requireAttendanceAdmin: vi.fn() }));
vi.mock("@/server/env", () => ({ serverEnvOptional: () => "true" }));
vi.mock("@/server/db", () => ({
  getPool: async () => ({
    getConnection: async () => ({
      query: async () => [[{ acquired: 1 }]],
      release: vi.fn(),
      destroy: vi.fn(),
    }),
  }),
}));
vi.mock("../../scripts/attendance-workbooks.mjs", async (original) => ({
  ...(await original<typeof import("../../scripts/attendance-workbooks.mjs")>()),
  privateWorkbookRoot: vi.fn(),
}));
let root: string;
let bytes: Buffer;
beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "development");
  vi.mocked(requireAttendanceAdmin).mockResolvedValue({ userId: "hr", hrdoUserId: null });
  root = await mkdtemp(path.join(os.tmpdir(), "attendance-service-"));
  vi.mocked(privateWorkbookRoot).mockResolvedValue(root);
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  zip.file("xl/vbaProject.bin", Buffer.from([1, 2, 3]));
  zip.file(
    "xl/workbook.xml",
    '<workbook><sheets><sheet name="STAFF" r:id="s1"/></sheets></workbook>',
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    '<Relationships><Relationship Id="s1" Type="x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  );
  zip.file(
    "xl/worksheets/sheet1.xml",
    '<worksheet><sheetData><row r="3"><c r="A3"><v>6</v></c></row><row r="8"><c r="B8"/></row></sheetData></worksheet>',
  );
  bytes = await zip.generateAsync({ type: "nodebuffer" });
  for (const filename of Object.values(trackerFiles))
    await writeFile(path.join(root, filename), bytes);
  await importOriginals(root, root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  expect(path.dirname(await realpath(root))).toBe(await realpath(os.tmpdir()));
  await rm(root, { recursive: true, force: true });
});

it("loads, saves, reopens and acknowledges a lost response without applying it twice", async () => {
  const loaded = await loadAttendanceWorkbook("BASIC_ED");
  const request = {
    group: "BASIC_ED",
    version: loaded.version,
    operationId: randomUUID(),
    changes: [{ sheetName: "STAFF", reference: "B8", value: "S" }],
  };
  const saved = await saveAttendanceWorkbook(request);
  expect(await saveAttendanceWorkbook(request)).toEqual(saved);
  const reopened = await loadAttendanceWorkbook("BASIC_ED");
  expect(reopened.version).toBe(saved.version);
  const zip = await JSZip.loadAsync(Buffer.from(reopened.base64, "base64"));
  const staffXml = await zip.file("xl/worksheets/sheet1.xml")!.async("string");
  expect(staffXml).toContain("<t>S</t>");
  expect(staffXml).toContain('<c r="A3"><v>6</v></c>');
  expect(await zip.file("xl/vbaProject.bin")!.async("nodebuffer")).toEqual(Buffer.from([1, 2, 3]));
  expect(await readFile(path.join(root, "masters", trackerFiles.BASIC_ED))).toEqual(bytes);
  expect(await readFile(path.join(root, "working", trackerFiles.BASIC_ED))).toEqual(bytes);
  await expect(
    saveAttendanceWorkbook({
      ...request,
      changes: [{ sheetName: "STAFF", reference: "B8", value: "V" }],
    }),
  ).rejects.toThrow("different request");
  await expect(saveAttendanceWorkbook({ ...request, operationId: randomUUID() })).rejects.toThrow(
    "another session",
  );
});

it("rejects calendar configuration atomically, including alongside attendance edits", async () => {
  const loaded = await loadAttendanceWorkbook("BASIC_ED");
  await expect(
    saveAttendanceWorkbook({
      group: "BASIC_ED",
      version: loaded.version,
      operationId: randomUUID(),
      changes: [
        { sheetName: "STAFF", reference: "A3", value: 7 },
        { sheetName: "STAFF", reference: "B8", value: "S" },
      ],
    }),
  ).rejects.toThrow("read-only pending HR date-cycle validation");

  const reopened = await loadAttendanceWorkbook("BASIC_ED");
  expect(reopened.version).toBe(loaded.version);
  const zip = await JSZip.loadAsync(Buffer.from(reopened.base64, "base64"));
  const staffXml = await zip.file("xl/worksheets/sheet1.xml")!.async("string");
  expect(staffXml).not.toContain("<t>S</t>");
});

it("does not expose workbooks or replay receipts to an unauthorized actor", async () => {
  vi.mocked(requireAttendanceAdmin).mockRejectedValue(new Error("not authorized"));
  await expect(loadAttendanceWorkbook("BASIC_ED")).rejects.toThrow("not authorized");
  await expect(saveAttendanceWorkbook({})).rejects.toThrow("not authorized");
});

it("keeps both load and save disabled in production", async () => {
  vi.stubEnv("NODE_ENV", "production");
  await expect(loadAttendanceWorkbook("BASIC_ED")).rejects.toThrow("development mode");
  await expect(saveAttendanceWorkbook({})).rejects.toThrow("development mode");
});
