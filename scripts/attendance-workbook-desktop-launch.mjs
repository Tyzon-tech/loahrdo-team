#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprintWorkbook } from "./attendance-workbooks.mjs";
import {
  assertSafeDesktopPath,
  atomicJson,
  excelIsRunning,
  hash,
  pullDesktopVersion,
  queuePendingWorkbook,
  requestJson,
  sendPendingWorkbook,
  workbookRequestHeaders,
  sendWithBoundedRetries,
} from "./attendance-workbook-desktop-sync.mjs";

const execFileAsync = promisify(execFile);
const requestTimeoutMs = 30_000;
const leaseRenewIntervalMs = 60_000;

function argumentsFrom(argv) {
  const options = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key?.startsWith("--")) throw new Error("Invalid launcher arguments.");
    if (key === "--lease-keeper") {
      options.set(key, true);
      continue;
    }
    const value = argv[index + 1];
    if (!value || options.has(key)) throw new Error("Invalid launcher arguments.");
    options.set(key, value);
    index += 1;
  }
  return options;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function trustedAppUrl(rawUrl) {
  const url = new URL(rawUrl);
  if (
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("Use HTTPS for non-local workbook connector traffic.");
  }
  return url;
}

async function readJson(filename) {
  try {
    return JSON.parse(await readFile(filename, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function migrateLegacyUserCache({
  legacyCache,
  userCache,
  destinationFile,
  endpoint,
  legacyOrigin,
  remote,
  serverId,
}) {
  if (
    !legacyCache ||
    !legacyOrigin ||
    (await exists(path.join(userCache, "connector-state.json")))
  ) {
    return;
  }
  const legacyStatePath = path.join(legacyCache, "connector-state.json");
  const legacyFile = path.join(legacyCache, `LOA Tracker ${remote.workbookId.slice(0, 8)}.xlsm`);
  if (await exists(path.join(legacyCache, "pending-upload.json"))) {
    throw new Error(
      "A legacy environment has pending edits. They were preserved; resolve them before switching server contexts.",
    );
  }
  const state = await readJson(legacyStatePath);
  if (!state || !(await exists(legacyFile))) return;
  const legacyAppUrl = trustedAppUrl(legacyOrigin);
  const identityUrl = new URL("/api/attendance/excel-device", legacyAppUrl);
  const identityRequest = (url) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "server-identity" }),
      signal: AbortSignal.timeout(requestTimeoutMs),
      cache: "no-store",
      redirect: "error",
    });
  const [legacyResponse, currentResponse] = await Promise.all([
    identityRequest(identityUrl),
    identityRequest(new URL("/api/attendance/excel-device", endpoint)),
  ]);
  if (!legacyResponse.ok || !currentResponse.ok) {
    throw new Error("The legacy server identity could not be verified.");
  }
  const [legacyIdentity, currentIdentity] = await Promise.all([
    legacyResponse.json(),
    currentResponse.json(),
  ]);
  if (legacyIdentity.serverId !== serverId || currentIdentity.serverId !== serverId) {
    throw new Error("The legacy workbook cache belongs to a different server environment.");
  }
  const bytes = await readFile(legacyFile);
  if (
    state.workbookId !== remote.workbookId ||
    (hash(bytes) !== state.lastSyncedSha256 && hash(bytes) !== remote.sha256)
  ) {
    throw new Error(
      "The legacy workbook has unsynchronized edits. It was preserved; resolve it before switching server contexts.",
    );
  }
  await mkdir(userCache, { recursive: true, mode: 0o700 });
  if (await exists(destinationFile)) {
    throw new Error("The server-specific workbook cache already contains an unverified file.");
  }
  await copyFile(legacyFile, destinationFile, constants.COPYFILE_EXCL);
  if (hash(await readFile(destinationFile)) !== hash(bytes)) {
    await rm(destinationFile, { force: true });
    throw new Error("The legacy workbook cache copy failed its integrity check.");
  }
  await atomicJson(path.join(userCache, "connector-state.json"), state);
}

async function exists(filename) {
  try {
    await stat(filename);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export function managedWorkbookPath({ localAppData, serverId, publicKey, actorId, workbookId }) {
  const directory = hash(Buffer.from(`${serverId}\n${publicKey}\n${actorId}\n${workbookId}`));
  const filePath = path.join(
    localAppData,
    "LOA",
    "excel-connector",
    "workbooks",
    directory,
    "Tracker.xlsm",
  );
  if (filePath.length > 218) {
    throw new Error("The managed workbook path exceeds Microsoft Excel's 218-character limit.");
  }
  return filePath;
}

async function downloadWorkbook({ endpoint, token, remote, filePath }) {
  const url = new URL(endpoint);
  url.searchParams.set("versionId", remote.versionId);
  const response = await fetch(url, {
    headers: workbookRequestHeaders(token),
    signal: AbortSignal.timeout(requestTimeoutMs),
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) {
    const error = new Error(`Workbook download returned HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const fingerprint = await fingerprintWorkbook(bytes);
  if (fingerprint.sha256 !== remote.sha256) {
    throw new Error("Downloaded workbook failed its integrity check.");
  }
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(filePath), `.${randomUUID()}.incoming.xlsm`);
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    // A hard link installs the verified file atomically without replacing a copy created meanwhile.
    await link(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function ensureLocalWorkbook({
  endpoint,
  token,
  filePath,
  statePath,
  stateRoot,
  remote,
  baseVersion,
  baseSha256,
}) {
  let localBytes = null;
  try {
    localBytes = await readFile(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const localHash = localBytes ? hash(localBytes) : null;
  let state = await readJson(statePath);
  if (state && state.workbookId !== remote.workbookId) {
    throw new Error("The local recovery journal belongs to a different registered workbook.");
  }
  if (await exists(path.join(path.dirname(statePath), "pending-upload.json"))) {
    throw new Error(
      "Pending local edits are queued for synchronization. Keep Excel closed until the connector uploads them.",
    );
  }
  if (localHash === remote.sha256) {
    const nextState = {
      ...(state ?? {}),
      workbookId: remote.workbookId,
      baseVersionId: remote.versionId,
      baseSha256: remote.sha256,
      lastSyncedSha256: remote.sha256,
    };
    await atomicJson(statePath, nextState);
    return nextState;
  }
  if (!state) {
    if (localHash && localHash !== baseSha256) {
      throw new Error(
        "The local workbook has changes that are not synchronized. Resolve them before opening it from the website.",
      );
    }
    state = {
      workbookId: remote.workbookId,
      baseVersionId: baseVersion,
      baseSha256,
      lastSyncedSha256: baseSha256,
    };
  }
  if (localHash) {
    if (localHash !== state.lastSyncedSha256) {
      throw new Error(
        "The local workbook differs from the last synchronized version. Keep it for recovery and resolve the conflict before opening it from the website.",
      );
    }
    if (await excelIsRunning()) {
      throw new Error(
        "Excel is open. Close it before the latest registered workbook is installed.",
      );
    }
    const updated = await pullDesktopVersion({
      endpoint,
      token,
      filePath,
      stateRoot,
      state,
      remote,
    });
    if (!updated) throw new Error("Excel opened during the update. Close it and try again.");
    await atomicJson(statePath, updated);
    return updated;
  }
  await downloadWorkbook({ endpoint, token, remote, filePath });
  const nextState = {
    workbookId: remote.workbookId,
    baseVersionId: remote.versionId,
    baseSha256: remote.sha256,
    lastSyncedSha256: remote.sha256,
  };
  await atomicJson(statePath, nextState);
  return nextState;
}

async function resumeLocalEdits({ endpoint, token, filePath, statePath, stateRoot, remote }) {
  let pending = await readJson(path.join(stateRoot, "pending-upload.json"));
  if (!pending) {
    const state = await readJson(statePath);
    if (
      !state ||
      state.workbookId !== remote.workbookId ||
      state.baseVersionId !== remote.versionId ||
      state.baseSha256 !== remote.sha256 ||
      !(await exists(filePath))
    )
      return remote;
    const bytes = await readFile(filePath);
    if (hash(bytes) === state.lastSyncedSha256) return remote;
    if (await excelIsRunning())
      throw new Error("Close Excel before recovering saved local changes.");
    await fingerprintWorkbook(bytes);
    pending = await queuePendingWorkbook(stateRoot, state, bytes);
  }
  await sendPendingWorkbook({ endpoint, token, pending, stateRoot, workbookId: remote.workbookId });
  return requestJson(endpoint, token);
}

async function openWorkbook(filePath) {
  const script = `
$path = [IO.Path]::GetFullPath($env:LOA_LAUNCH_FILE)
Unblock-File -LiteralPath $path -ErrorAction SilentlyContinue
try {
  $excel = [Runtime.InteropServices.Marshal]::GetActiveObject('Excel.Application')
  foreach ($book in $excel.Workbooks) {
    if ([IO.Path]::GetFullPath($book.FullName) -ieq $path) {
      $book.Activate()
      $excel.Visible = $true
      exit 0
    }
  }
} catch {}
$excelExe = $null
foreach ($regPath in @(
  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\excel.exe',
  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\excel.exe',
  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\excel.exe'
)) {
  try {
    $val = (Get-ItemProperty -LiteralPath $regPath -ErrorAction Stop).'(default)'
    if ($val -and (Test-Path -LiteralPath $val -PathType Leaf)) { $excelExe = $val; break }
  } catch {}
}
if ($excelExe) {
  Start-Process -FilePath $excelExe -ArgumentList ('"{0}"' -f $path) -ErrorAction Stop
  exit 0
}
try {
  Start-Process -FilePath 'excel.exe' -ArgumentList ('"{0}"' -f $path) -ErrorAction Stop
  exit 0
} catch {}
Start-Process -FilePath $path -ErrorAction Stop
`;
  const env = workbookEnvironment(filePath);
  await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env,
    windowsHide: true,
    timeout: 15_000,
  });
}

function workbookEnvironment(filePath) {
  const env = { ...process.env, LOA_LAUNCH_FILE: filePath };
  delete env.ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN;
  delete env.ATTENDANCE_EXCEL_DEVICE_CREDENTIAL;
  return env;
}

async function workbookIsOpen(filePath) {
  const script = `
$path = $env:LOA_LAUNCH_FILE
try {
  $excel = [Runtime.InteropServices.Marshal]::GetActiveObject('Excel.Application')
  foreach ($book in $excel.Workbooks) {
    if ($book.FullName -ieq $path) { Write-Output 'open'; exit 0 }
  }
} catch {}
try {
  $stream = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
  $stream.Dispose()
  Write-Output 'closed'
} catch { Write-Output 'open' }
`;
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        env: workbookEnvironment(filePath),
        windowsHide: true,
        timeout: 8_000,
      },
    );
    return stdout.trim() !== "closed";
  } catch {
    return true;
  }
}

function startLeaseKeeper({ appUrl, leaseId, filePath }) {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(import.meta.url),
      "--lease-keeper",
      "--url",
      appUrl.origin,
      "--lease",
      leaseId,
      "--file",
      filePath,
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: process.env,
    },
  );
  child.unref();
}

async function keeperMain(options) {
  const rawUrl = options.get("--url");
  const leaseId = options.get("--lease");
  const rawFile = options.get("--file");
  const token = process.env["ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN"];
  if (!rawUrl || !leaseId || !rawFile || !token || !/^[0-9a-f-]{36}$/i.test(leaseId)) {
    throw new Error("Invalid editing lease keeper arguments.");
  }
  const appUrl = trustedAppUrl(rawUrl);
  const endpoint = new URL("/api/attendance/workbook-lease", appUrl);
  const filePath = path.resolve(rawFile);
  const watcher = process.env.ATTENDANCE_EXCEL_DEVICE_CREDENTIAL
    ? spawn(
        process.execPath,
        [
          fileURLToPath(new URL("./attendance-workbook-desktop-sync.mjs", import.meta.url)),
          "--url",
          appUrl.origin,
          "--file",
          filePath,
        ],
        { windowsHide: true, stdio: "ignore", env: process.env },
      )
    : null;
  watcher?.on("error", () => {});
  watcher?.unref();
  process.on("exit", () => watcher?.kill());
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    try {
      await requestJson(endpoint, token, {
        method: "POST",
        body: JSON.stringify({ action: "release", leaseId }),
      });
    } catch {
      /* The lease expires on the server if release cannot be delivered. */
    }
  };
  process.once("SIGINT", () => void release().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void release().finally(() => process.exit(0)));
  await sleep(30_000);
  let closedChecks = 0;
  for (;;) {
    // shortcut: the lease follows the workbook lock or any Excel process, not a specific workbook handle; it may outlive the workbook until Excel closes.
    const workbookOpen = watcher
      ? await workbookIsOpen(filePath)
      : (await exists(path.join(path.dirname(filePath), `~$${path.basename(filePath)}`))) ||
        (await excelIsRunning());
    if (workbookOpen) {
      closedChecks = 0;
    } else {
      closedChecks += 1;
      if (closedChecks >= 3) {
        await release();
        return;
      }
    }
    try {
      await sendWithBoundedRetries(() =>
        requestJson(endpoint, token, {
          method: "POST",
          body: JSON.stringify({ action: "renew", leaseId }),
        }),
      );
    } catch (error) {
      if (error.status === 400 || error.status === 401 || error.status === 409) return;
      console.warn(`Editing lease renewal postponed: ${error.message}`);
    }
    await sleep(watcher ? 15_000 : leaseRenewIntervalMs);
  }
}

async function main() {
  if (process.platform !== "win32") {
    throw new Error("The Excel Desktop launcher currently supports Windows workstations only.");
  }
  const options = argumentsFrom(process.argv.slice(2));
  if (options.has("--lease-keeper")) {
    await keeperMain(options);
    return;
  }
  const rawUrl = options.get("--url");
  const actorId = options.get("--actor-id");
  if (
    actorId &&
    (!process.env.ATTENDANCE_EXCEL_DEVICE_CREDENTIAL || !/^[0-9a-f-]{36}$/i.test(actorId))
  ) {
    throw new Error("The Excel launch is missing its authorized Windows session.");
  }
  const rawUri = options.get("--uri");
  const workbookId = options.get("--workbook-id");
  const serverId = options.get("--server-id");
  const publicKey = options.get("--public-key");
  const token = process.env["ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN"];
  if (
    !rawUrl ||
    !token ||
    !/^[0-9a-f-]{36}$/i.test(workbookId ?? "") ||
    (actorId &&
      (!/^[a-f0-9]{64}$/.test(serverId ?? "") || !/^[A-Za-z0-9_-]{59}$/.test(publicKey ?? "")))
  ) {
    throw new Error("The Excel launcher is missing its connector configuration.");
  }
  const match = /^loa-excel:\/\/open\/?\?token=([A-Za-z0-9_-]{43})&workbook=([0-9a-f-]{36})$/i.exec(
    rawUri ?? "",
  );
  if (!actorId && (!match || match[2].toLowerCase() !== workbookId.toLowerCase())) {
    throw new Error("This Excel launch link is invalid or belongs to another workbook.");
  }
  const appUrl = trustedAppUrl(rawUrl);
  const cacheRoot = path.join(
    process.env.LOCALAPPDATA || os.homedir(),
    "LOA",
    "excel-connector",
    "workbooks",
  );
  const managedFile =
    actorId &&
    managedWorkbookPath({
      localAppData: process.env.LOCALAPPDATA || os.homedir(),
      serverId,
      publicKey,
      actorId,
      workbookId,
    });
  const userCache = managedFile && path.dirname(managedFile);
  const rawFile = managedFile || options.get("--file");
  if (!rawFile) throw new Error("The Excel launcher is missing its workbook path.");
  const filePath = path.resolve(rawFile);
  let resolvedFile = filePath;
  try {
    resolvedFile = await realpath(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  assertSafeDesktopPath(
    resolvedFile,
    await realpath(fileURLToPath(new URL("../public", import.meta.url))),
    process.env["ATTENDANCE_WORKBOOK_DIR"] ||
      path.join(process.env["LOCALAPPDATA"] || os.homedir(), "LOA", "attendance-workbooks"),
  );
  const stateRoot =
    userCache ||
    (process.env["ATTENDANCE_CONNECTOR_STATE_DIR"]
      ? path.resolve(process.env["ATTENDANCE_CONNECTOR_STATE_DIR"])
      : path.join(
          process.env["LOCALAPPDATA"] || os.homedir(),
          "LOA",
          "attendance-workbook-sync",
          workbookId,
        ));
  if (userCache) process.env.ATTENDANCE_CONNECTOR_STATE_DIR = stateRoot;
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  const statePath = path.join(stateRoot, "connector-state.json");
  const endpoint = new URL("/api/attendance/workbook-connector", appUrl);
  const remote = await sendWithBoundedRetries(() =>
    actorId
      ? requestJson(endpoint, token)
      : requestJson(new URL("/api/attendance/workbook-launch", appUrl), token, {
          method: "POST",
          body: JSON.stringify({ token: match[1], origin: appUrl.origin }),
        }),
  );
  if (actorId && userCache) {
    await migrateLegacyUserCache({
      legacyCache: path.join(cacheRoot, serverId, actorId, workbookId),
      userCache,
      destinationFile: filePath,
      endpoint,
      legacyOrigin: appUrl.origin,
      remote,
      serverId,
    });
    await migrateLegacyUserCache({
      legacyCache: path.join(
        process.env.LOCALAPPDATA || os.homedir(),
        "LOA",
        "excel-connector",
        "workbooks",
        actorId,
        workbookId,
      ),
      userCache,
      destinationFile: filePath,
      endpoint,
      legacyOrigin: options.get("--legacy-cache-origin"),
      remote,
      serverId,
    });
  }
  if (remote.workbookId !== workbookId) {
    throw new Error("The launch authorization does not match the configured workbook.");
  }
  const prepare = (version = remote) =>
    ensureLocalWorkbook({
      endpoint,
      token,
      filePath: resolvedFile,
      statePath,
      stateRoot,
      remote: version,
      baseVersion: options.get("--base-version"),
      baseSha256: options.get("--base-sha256"),
    });
  if (!actorId) await prepare();
  const leaseEndpoint = new URL("/api/attendance/workbook-lease", appUrl);
  const lease = await sendWithBoundedRetries(() =>
    requestJson(leaseEndpoint, token, {
      method: "POST",
      body: JSON.stringify({ action: "acquire" }),
    }),
  );
  try {
    if (actorId) {
      const afterAcquire = await requestJson(endpoint, token);
      const latest = await resumeLocalEdits({
        endpoint,
        token,
        filePath: resolvedFile,
        statePath,
        stateRoot,
        remote: afterAcquire,
      });
      await prepare(latest);
    }
    await openWorkbook(resolvedFile);
  } catch (error) {
    await requestJson(leaseEndpoint, token, {
      method: "POST",
      body: JSON.stringify({ action: "release", leaseId: lease.leaseId }),
    }).catch(() => {});
    throw error;
  }
  startLeaseKeeper({ appUrl, leaseId: lease.leaseId, filePath: resolvedFile });
  console.log(`Opened registered workbook ${workbookId} in Microsoft Excel.`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
