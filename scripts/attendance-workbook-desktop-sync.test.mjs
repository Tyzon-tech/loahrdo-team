import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { test } from "node:test";
import JSZip from "jszip";
import {
  assertSafeDesktopPath,
  pullDesktopVersion,
  queuePendingWorkbook,
  sendPendingWorkbook,
} from "./attendance-workbook-desktop-sync.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("an expired session preserves a queued edit for a fresh authorized session", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "loa-queued-edit-"));
  const endpoint = new URL("http://127.0.0.1:8081/api/attendance/workbook-connector");
  const pending = await queuePendingWorkbook(
    root,
    { baseVersionId: "base" },
    Buffer.from("edited"),
  );
  const send = (token) =>
    sendPendingWorkbook({ endpoint, token, pending, stateRoot: root, workbookId: "workbook" });
  const fetchMock = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(new Response(null, { status: 401 })),
  );
  try {
    await assert.rejects(send("expired"), { status: 401 });
    assert.equal(await readFile(pending.filePath, "utf8"), "edited");
    fetchMock.mock.mockImplementation(async (_url, request) => {
      assert.equal(request.headers.authorization, "Bearer renewed");
      assert.equal(JSON.parse(request.body).operationId, pending.operationId);
      return Response.json({ versionId: "v2", sha256: pending.sha256, version: 2 });
    });
    assert.equal((await send("renewed")).baseVersionId, "v2");
    assert.deepEqual(await readdir(root), ["connector-state.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("never watch a public or protected original", () => {
  const publicRoot = "C:\\laragon\\www\\app\\public";
  const privateRoot = "C:\\Users\\HR\\attendance-workbooks";
  for (const file of [
    path.join(publicRoot, "DOCUMENTS EXCEL TEMPLATE", "staff.xlsm"),
    path.join(privateRoot, "masters", "staff.xlsm"),
    path.join(privateRoot, "working", "staff.xlsm"),
  ]) {
    assert.throws(() => assertSafeDesktopPath(file, publicRoot, privateRoot), /private disposable/);
  }
  assert.doesNotThrow(() =>
    assertSafeDesktopPath("C:\\Users\\HR\\Desktop\\staff.xlsm", publicRoot, privateRoot),
  );
});

test("remote workbook pulls preserve original, reject tampering and never replace an open or edited copy", async () => {
  const root = await mkdtemp(
    path.join(process.env.LOCALAPPDATA || os.tmpdir(), "loa-desktop-test-"),
  );
  const originalFetch = globalThis.fetch;
  try {
    const workbook = async (marker) => {
      const zip = new JSZip();
      zip.file("[Content_Types].xml", "<Types/>");
      zip.file("xl/workbook.xml", "<workbook/>");
      zip.file("xl/vbaProject.bin", Buffer.from("unchanged-vba"));
      zip.file("xl/worksheets/sheet1.xml", `<sheet>${marker}</sheet>`);
      return zip.generateAsync({ type: "nodebuffer" });
    };
    const base = await workbook("original");
    const updated = await workbook("server edit");
    const filePath = path.join(root, "disposable.xlsm");
    const stateRoot = path.join(root, "journal");
    await writeFile(filePath, base);
    const state = {
      workbookId: randomUUID(),
      baseVersionId: randomUUID(),
      baseSha256: sha(base),
      lastSyncedSha256: sha(base),
    };
    const remote = { versionId: randomUUID(), sha256: sha(updated) };
    const endpoint = new URL("https://example.test/api/attendance/workbook-connector");
    globalThis.fetch = async (url, options) => {
      assert.equal(url.searchParams.get("versionId"), remote.versionId);
      assert.equal(options.headers.authorization, "Bearer secret");
      return new Response(updated);
    };
    const options = { endpoint, token: "secret", filePath, stateRoot, state, remote };
    assert.equal(await pullDesktopVersion({ ...options, isExcelRunning: async () => true }), null);
    assert.deepEqual(await readFile(filePath), base);
    const locker = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `$f=[IO.File]::Open('${filePath}', 'Open', 'Read', 'ReadWrite'); Write-Output READY; [Console]::ReadLine() | Out-Null; $f.Dispose()`,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    try {
      await new Promise((resolve, reject) => {
        locker.stdout.once("data", resolve);
        locker.once("error", reject);
        locker.once("exit", () => reject(new Error("Locker exited before acquiring the file.")));
      });
      await assert.rejects(
        pullDesktopVersion({ ...options, isExcelRunning: async () => false }),
        /Workbook is open or cannot be locked/,
      );
      assert.deepEqual(await readFile(filePath), base);
    } finally {
      locker.stdin.end("\n");
      await new Promise((resolve) => locker.once("exit", resolve));
    }
    const next = await pullDesktopVersion({ ...options, isExcelRunning: async () => false });
    assert.equal(next.baseVersionId, remote.versionId);
    assert.deepEqual(await readFile(filePath), updated);
    assert.deepEqual(
      await readFile(path.join(stateRoot, `${state.baseVersionId}.recovery.xlsm`)),
      base,
    );
    await writeFile(filePath, base);
    globalThis.fetch = async () => new Response(base);
    await assert.rejects(
      pullDesktopVersion({ ...options, isExcelRunning: async () => false }),
      /integrity/,
    );
    assert.deepEqual(await readFile(filePath), base);
    globalThis.fetch = async () => {
      await writeFile(filePath, await workbook("new local edit"));
      return new Response(updated);
    };
    await assert.rejects(
      pullDesktopVersion({ ...options, isExcelRunning: async () => false }),
      /changed during download/,
    );
    assert.equal((await readdir(root)).filter((name) => name.endsWith("incoming.xlsm")).length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  }
});
