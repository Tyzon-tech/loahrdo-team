import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  commitWorkbookSave,
  findWorkbookSave,
  recoverWorkbookSave,
} from "@/server/attendance-workbook-journal";

let directory: string;
let live: string;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const original = Buffer.from("original package");
const edited = Buffer.from("edited package");
function receipt() {
  return {
    operationId: randomUUID(),
    actorId: "hr",
    requestHash: "payload",
    baseVersion: hash(original),
    version: hash(edited),
    savedCells: 2,
  };
}
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "attendance-journal-"));
  live = path.join(directory, "tracker.xlsm");
  await writeFile(live, original);
});
afterEach(async () => {
  expect(path.dirname(await realpath(directory))).toBe(await realpath(os.tmpdir()));
  await rm(directory, { recursive: true, force: true });
});

it("retains a durable acknowledgement and rejects altered replays or another actor", async () => {
  const saved = receipt();
  await commitWorkbookSave(live, edited, saved);
  expect(await readFile(live)).toEqual(edited);
  expect(await findWorkbookSave(live, saved.operationId, "hr", "payload")).toEqual(saved);
  await expect(findWorkbookSave(live, saved.operationId, "other", "payload")).rejects.toThrow(
    "different request",
  );
  await expect(findWorkbookSave(live, saved.operationId, "hr", "changed")).rejects.toThrow(
    "different request",
  );
  await recoverWorkbookSave(live);
  expect(await readFile(live)).toEqual(edited);
});

it.each([false, true])(
  "recovers an interrupted commit with live replacement already applied=%s",
  async (applied) => {
    const saved = receipt();
    await commitWorkbookSave(live, edited, saved);
    await rm(path.join(`${live}.operations`, `${saved.operationId}.json`));
    await writeFile(`${live}.pending.json`, JSON.stringify(saved));
    if (!applied) await writeFile(live, original);
    await recoverWorkbookSave(live);
    expect(await readFile(live)).toEqual(edited);
    expect(await findWorkbookSave(live, saved.operationId, "hr", "payload")).toEqual(saved);
  },
);

it("does not overwrite an external edit during recovery", async () => {
  const saved = receipt();
  await commitWorkbookSave(live, edited, saved);
  await writeFile(`${live}.pending.json`, JSON.stringify(saved));
  await writeFile(live, "external edit");
  await expect(recoverWorkbookSave(live)).rejects.toThrow("external change");
  expect(await readFile(live, "utf8")).toBe("external edit");
});
