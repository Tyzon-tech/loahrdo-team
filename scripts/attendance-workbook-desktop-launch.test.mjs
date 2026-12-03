import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import JSZip from "jszip";
import {
  ensureLocalWorkbook,
  managedWorkbookPath,
  migrateLegacyUserCache,
} from "./attendance-workbook-desktop-launch.mjs";

test("managed cache stays within Excel's path limit and isolates user, workbook and application key", () => {
  const options = {
    localAppData: process.env.LOCALAPPDATA || "C:\\Users\\User\\AppData\\Local",
    serverId: "a".repeat(64),
    publicKey: "b".repeat(59),
    actorId: randomUUID(),
    workbookId: randomUUID(),
  };
  const filePath = managedWorkbookPath(options);
  assert.ok(filePath.length <= 218, `Workbook path is ${filePath.length} characters.`);
  assert.equal(path.basename(filePath), "Tracker.xlsm");
  for (const changed of [
    { serverId: "c".repeat(64) },
    { publicKey: "d".repeat(59) },
    { actorId: randomUUID() },
    { workbookId: randomUUID() },
  ]) {
    assert.notEqual(managedWorkbookPath({ ...options, ...changed }), filePath);
  }
  assert.throws(
    () => managedWorkbookPath({ ...options, localAppData: "C:\\" + "x".repeat(250) }),
    /218-character limit/,
  );
});

test("migrating a previous managed path preserves its workbook and rejects pending or modified copies", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "loa-old-cache-"));
  const workbookId = randomUUID();
  const serverId = "a".repeat(64);
  const legacyCache = path.join(root, "old", workbookId);
  const userCache = path.join(root, "new");
  const oldFile = path.join(legacyCache, `LOA Tracker ${workbookId.slice(0, 8)}.xlsm`);
  const destinationFile = path.join(userCache, "Tracker.xlsm");
  const bytes = Buffer.from("unchanged registered workbook");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const state = {
    workbookId,
    baseVersionId: randomUUID(),
    baseSha256: sha256,
    lastSyncedSha256: sha256,
  };
  const options = {
    legacyCache,
    userCache,
    destinationFile,
    endpoint: new URL("http://127.0.0.1:8081/api/attendance/workbook-connector"),
    legacyOrigin: "http://127.0.0.1:8081",
    remote: { workbookId, sha256 },
    serverId,
  };
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ serverId }));
  try {
    await mkdir(legacyCache, { recursive: true });
    await writeFile(oldFile, bytes);
    await writeFile(path.join(legacyCache, "connector-state.json"), JSON.stringify(state));
    await migrateLegacyUserCache(options);
    assert.deepEqual(await readFile(destinationFile), bytes);
    assert.deepEqual(await readFile(oldFile), bytes);
    assert.equal(fetchMock.mock.callCount(), 2);

    await rm(destinationFile);
    await rm(path.join(userCache, "connector-state.json"));
    await writeFile(path.join(legacyCache, "pending-upload.json"), "queued edits");
    await assert.rejects(migrateLegacyUserCache(options), /pending edits/);
    await rm(path.join(legacyCache, "pending-upload.json"));
    await writeFile(oldFile, "unsynchronized edits");
    await assert.rejects(migrateLegacyUserCache(options), /unsynchronized edits/);
    assert.equal(await readFile(oldFile, "utf8"), "unsynchronized edits");
    await assert.rejects(readFile(destinationFile), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("missing managed copy downloads the exact registered version, even when Excel is running", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "loa-missing-workbook-"));
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  zip.file("xl/workbook.xml", "<workbook/>");
  zip.file("xl/vbaProject.bin", Buffer.from("original VBA"));
  const original = await zip.generateAsync({ type: "nodebuffer" });
  const sha256 = createHash("sha256").update(original).digest("hex");
  const remote = { workbookId: randomUUID(), versionId: randomUUID(), sha256 };
  const filePath = path.join(root, "LOA Tracker test.xlsm");
  const statePath = path.join(root, "connector-state.json");
  const endpoint = new URL("https://example.test/api/attendance/workbook-connector");
  const options = { endpoint, token: "test", remote, filePath, statePath, stateRoot: root };
  const fetchMock = t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url.searchParams.get("versionId"), remote.versionId);
    return new Response(original);
  });
  try {
    const state = await ensureLocalWorkbook(options);
    assert.equal(state.baseVersionId, remote.versionId);
    assert.equal(state.lastSyncedSha256, sha256);
    assert.deepEqual(await readFile(filePath), original);
    assert.equal(JSON.parse(await readFile(statePath, "utf8")).baseVersionId, remote.versionId);

    const different = Buffer.from("unsynchronized local edit");
    await writeFile(filePath, different);
    await assert.rejects(
      ensureLocalWorkbook(options),
      /differs from the last synchronized version/,
    );
    assert.deepEqual(await readFile(filePath), different);

    await rm(filePath);
    fetchMock.mock.mockImplementation(async () => new Response(Buffer.from("wrong version")));
    await assert.rejects(ensureLocalWorkbook(options), /integrity|zip|corrupt/i);
    await assert.rejects(readFile(filePath), { code: "ENOENT" });

    fetchMock.mock.mockImplementation(async () => {
      await writeFile(filePath, different, { flag: "wx" });
      return new Response(original);
    });
    await assert.rejects(ensureLocalWorkbook(options), { code: "EEXIST" });
    assert.deepEqual(await readFile(filePath), different);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
