#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprintWorkbook } from "./attendance-workbooks.mjs";

const retryDelaysMs = [1_000, 2_000, 4_000];
const pollIntervalMs = 2_000;
const requestTimeoutMs = 30_000;
const execFileAsync = promisify(execFile);

function argumentsFrom(argv) {
  const options = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || !value || options.has(key)) {
      throw new Error(
        "Usage: node scripts/attendance-workbook-desktop-sync.mjs --url <app-url> --file <local.xlsm>",
      );
    }
    options.set(key, value);
  }
  return options;
}

export function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function atomicJson(filename, value) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, filename);
  } finally {
    await rm(temporary, { force: true });
  }
}

function workstationHeader() {
  const device = process.env["ATTENDANCE_EXCEL_DEVICE_CREDENTIAL"];
  if (device) return { "x-loa-device": device };
  const name = process.env["ATTENDANCE_WORKSTATION_NAME"];
  if (!name) return {};
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,119}$/.test(name)) {
    throw new Error("ATTENDANCE_WORKSTATION_NAME contains unsupported characters.");
  }
  return { "x-loa-workstation": name };
}

export function workbookRequestHeaders(token) {
  return { authorization: `Bearer ${token}`, ...workstationHeader() };
}

export async function requestJson(url, token, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...workbookRequestHeaders(token),
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
    signal: AbortSignal.timeout(requestTimeoutMs),
    cache: "no-store",
    redirect: "error",
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(
      result?.error ?? `Connector endpoint returned HTTP ${response.status}.`,
    );
    error.status = response.status;
    throw error;
  }
  return result;
}

export async function sendWithBoundedRetries(operation) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (
        error.status === 401 ||
        error.status === 409 ||
        (error.status >= 400 && error.status < 500)
      ) {
        throw error;
      }
      if (attempt === retryDelaysMs.length) throw error;
      const delay = retryDelaysMs[attempt];
      console.warn(`Connector transport unavailable; retrying in ${delay / 1000}s.`);
      await sleep(delay);
    }
  }
}

export async function sendPendingWorkbook({ endpoint, token, pending, stateRoot, workbookId }) {
  const file = path.resolve(pending.filePath);
  if (
    path.dirname(file) !== path.resolve(stateRoot) ||
    path.basename(file) !== `${pending.operationId}.pending.xlsm`
  ) {
    throw Object.assign(
      new Error("The pending workbook journal contains an invalid recovery path."),
      { status: 422 },
    );
  }
  const bytes = await readFile(file);
  if (hash(bytes) !== pending.sha256) {
    throw Object.assign(
      new Error("Pending recovery file failed its integrity check; it was retained."),
      { status: 422 },
    );
  }
  const saved = await sendWithBoundedRetries(() =>
    requestJson(endpoint, token, {
      method: "POST",
      body: JSON.stringify({
        operationId: pending.operationId,
        baseVersionId: pending.baseVersionId,
        fileBase64: bytes.toString("base64"),
      }),
    }),
  );
  const state = {
    workbookId,
    baseVersionId: saved.versionId,
    baseSha256: saved.sha256,
    lastSyncedSha256: saved.sha256,
  };
  await atomicJson(path.join(stateRoot, "connector-state.json"), state);
  await rm(path.join(stateRoot, "pending-upload.json"), { force: true });
  await rm(file, { force: true });
  const recordStatus =
    saved.recordSync?.status === "APPLIED"
      ? "Records Applied"
      : saved.recordSync?.status === "FAILED"
        ? "Records Sync Failed"
        : "Records Pending Validation";
  const recordMessage =
    typeof saved.recordSync?.message === "string" ? ` ${saved.recordSync.message}` : "";
  console.log(`Workbook Synced: version ${saved.version}. ${recordStatus}.${recordMessage}`);
  return state;
}

export async function queuePendingWorkbook(stateRoot, state, bytes) {
  const operationId = randomUUID();
  const filePath = path.join(stateRoot, `${operationId}.pending.xlsm`);
  const pending = {
    operationId,
    baseVersionId: state.baseVersionId,
    sha256: hash(bytes),
    filePath,
  };
  await writeFile(filePath, bytes, { flag: "wx", mode: 0o600 });
  await atomicJson(path.join(stateRoot, "pending-upload.json"), pending);
  return pending;
}

export async function excelIsRunning() {
  const { stdout } = await execFileAsync("tasklist", ["/FI", "IMAGENAME eq EXCEL.EXE"]);
  return /\bEXCEL\.EXE\b/i.test(stdout);
}

export function assertSafeDesktopPath(filePath, publicRoot, privateRoot) {
  const file = path.resolve(filePath).toLowerCase();
  const roots = [publicRoot, path.join(privateRoot, "masters"), path.join(privateRoot, "working")];
  if (
    roots.some((root) => {
      const relative = path.relative(root.toLowerCase(), file);
      return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
    })
  ) {
    throw new Error(
      "Use a private disposable Desktop copy, not a public or protected original workbook.",
    );
  }
}

export async function pullDesktopVersion({
  endpoint,
  token,
  filePath,
  stateRoot,
  state,
  remote,
  isExcelRunning = excelIsRunning,
}) {
  if (await isExcelRunning()) return null;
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
  if (fingerprint.sha256 !== remote.sha256)
    throw new Error("Downloaded workbook failed its integrity check.");
  const before = await readFile(filePath);
  if (hash(before) !== state.lastSyncedSha256) {
    throw new Error("Local workbook changed during download; remote version was not installed.");
  }
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  const recoveryPath = path.join(stateRoot, `${state.baseVersionId}.recovery.xlsm`);
  try {
    await writeFile(recoveryPath, before, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST" || hash(await readFile(recoveryPath)) !== hash(before)) throw error;
  }
  const temporary = path.join(path.dirname(filePath), `.${randomUUID()}.incoming.xlsm`);
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    if (await isExcelRunning()) {
      throw new Error("Excel opened or local workbook changed; remote version was not installed.");
    }
    await execFileAsync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "RemoteSigned",
      "-File",
      fileURLToPath(new URL("./attendance-workbook-locked-replace.ps1", import.meta.url)),
      "-Target",
      filePath,
      "-Incoming",
      temporary,
      "-Recovery",
      recoveryPath,
      "-ExpectedSha256",
      state.lastSyncedSha256,
      "-RemoteSha256",
      remote.sha256,
    ]);
  } finally {
    await rm(temporary, { force: true });
  }
  return {
    workbookId: state.workbookId,
    baseVersionId: remote.versionId,
    baseSha256: remote.sha256,
    lastSyncedSha256: remote.sha256,
  };
}

async function main() {
  if (process.platform !== "win32") {
    throw new Error("The Excel Desktop watcher currently supports Windows workstations only.");
  }
  const options = argumentsFrom(process.argv.slice(2));
  const rawUrl = options.get("--url");
  const rawFile = options.get("--file");
  const token = process.env["ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN"];
  if (!rawUrl || !rawFile || !token) {
    throw new Error(
      "Provide --url, --file, and ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN in the current PowerShell session.",
    );
  }
  const appUrl = new URL(rawUrl);
  if (
    (appUrl.protocol !== "https:" &&
      !(appUrl.protocol === "http:" && ["localhost", "127.0.0.1"].includes(appUrl.hostname))) ||
    appUrl.username ||
    appUrl.password ||
    appUrl.search ||
    appUrl.hash
  ) {
    throw new Error("Use HTTPS for non-local workbook connector traffic.");
  }
  const filePath = path.resolve(rawFile);
  if (!/\.xlsm$/i.test(filePath)) throw new Error("The watched file must have an .xlsm extension.");
  assertSafeDesktopPath(
    await realpath(filePath),
    await realpath(fileURLToPath(new URL("../public", import.meta.url))),
    process.env["ATTENDANCE_WORKBOOK_DIR"] ||
      path.join(process.env["LOCALAPPDATA"] || os.homedir(), "LOA", "attendance-workbooks"),
  );
  const endpoint = new URL("/api/attendance/workbook-connector", appUrl);
  let current;
  for (;;) {
    try {
      current = await sendWithBoundedRetries(() => requestJson(endpoint, token));
      break;
    } catch (error) {
      if (error.status >= 400 && error.status < 500) throw error;
      console.warn(`Connector startup postponed while offline: ${error.message}`);
      await sleep(10_000);
    }
  }
  const stateRoot = process.env["ATTENDANCE_CONNECTOR_STATE_DIR"]
    ? path.resolve(process.env["ATTENDANCE_CONNECTOR_STATE_DIR"])
    : path.join(
        process.env["LOCALAPPDATA"] || os.homedir(),
        "LOA",
        "attendance-workbook-sync",
        current.workbookId,
      );
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  const statePath = path.join(stateRoot, "connector-state.json");
  const pendingPath = path.join(stateRoot, "pending-upload.json");
  let state;
  try {
    state = JSON.parse(await readFile(statePath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const baseVersionId = process.env["ATTENDANCE_WORKBOOK_CONNECTOR_BASE_VERSION"];
    const baseSha256 = process.env["ATTENDANCE_WORKBOOK_CONNECTOR_BASE_SHA256"];
    if (
      !/^[0-9a-f-]{36}$/i.test(baseVersionId ?? "") ||
      !/^[a-f0-9]{64}$/.test(baseSha256 ?? "") ||
      current.versionId !== baseVersionId ||
      current.sha256 !== baseSha256
    ) {
      throw new Error(
        "The workbook changed after connector enrollment. Re-enroll against the latest version before watching it.",
      );
    }
    if ((await fingerprintWorkbook(await readFile(filePath))).sha256 !== baseSha256) {
      throw new Error(
        "The selected Desktop copy does not match the enrolled workbook version. Keep it for recovery; start from the registered version instead.",
      );
    }
    state = {
      workbookId: current.workbookId,
      baseVersionId,
      baseSha256,
      lastSyncedSha256: baseSha256,
    };
    await atomicJson(statePath, state);
  }
  if (state.workbookId !== current.workbookId) {
    throw new Error("The local recovery journal belongs to a different registered workbook.");
  }

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.log(`Watching registered ${current.group} workbook at ${filePath}`);
  console.log("Synchronizing workbook edits to the attendance server.");

  while (!stopping) {
    try {
      let pending;
      try {
        pending = JSON.parse(await readFile(pendingPath, "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }

      if (pending) {
        try {
          state = await sendPendingWorkbook({
            endpoint,
            token,
            pending,
            stateRoot,
            workbookId: current.workbookId,
          });
          continue;
        } catch (error) {
          if (
            error.status === 409 ||
            error.status === 401 ||
            (error.status >= 400 && error.status < 500)
          ) {
            console.error(
              `${error.message} Pending local edits were retained at ${pending.filePath}.`,
            );
            process.exitCode = error.status === 409 ? 2 : 1;
            break;
          }
          console.warn(`Workbook remains safely queued offline: ${error.message}`);
          await sleep(10_000);
          continue;
        }
      }

      const remote = await sendWithBoundedRetries(() => requestJson(endpoint, token));
      const info = await stat(filePath);
      if (!info.isFile()) throw new Error("The watched workbook path is not a file.");
      const bytes = await readFile(filePath);
      const fingerprint = await fingerprintWorkbook(bytes);
      if (remote.versionId !== state.baseVersionId || remote.sha256 !== state.baseSha256) {
        if (fingerprint.sha256 === remote.sha256) {
          state = {
            workbookId: current.workbookId,
            baseVersionId: remote.versionId,
            baseSha256: remote.sha256,
            lastSyncedSha256: remote.sha256,
          };
          await atomicJson(statePath, state);
          continue;
        }
        if (fingerprint.sha256 === state.lastSyncedSha256) {
          const updated = await sendWithBoundedRetries(() =>
            pullDesktopVersion({ endpoint, token, filePath, stateRoot, state, remote }),
          );
          if (updated) {
            state = updated;
            await atomicJson(statePath, state);
            console.log(
              `Downloaded remote workbook version ${remote.versionId}; previous copy retained for recovery.`,
            );
          }
          await sleep(pollIntervalMs);
          continue;
        }
        console.error(
          "Remote workbook version changed outside this connector. Stop to prevent overwriting it; HR must resolve the conflict.",
        );
        process.exitCode = 2;
        break;
      }
      if (fingerprint.sha256 === state.lastSyncedSha256) {
        await sleep(pollIntervalMs);
        continue;
      }
      // Wait briefly to confirm Excel finished flushing rapid consecutive saves before queueing.
      await sleep(350);
      const settledInfo = await stat(filePath);
      if (settledInfo.size !== info.size || settledInfo.mtimeMs !== info.mtimeMs) {
        continue;
      }

      await queuePendingWorkbook(stateRoot, state, bytes);
    } catch (error) {
      if (error.status >= 400 && error.status < 500) {
        console.error(`Excel Desktop connector stopped: ${error.message}`);
        process.exitCode = 1;
        break;
      }
      console.warn(`Workbook check postponed: ${error.message}`);
    }
    await sleep(pollIntervalMs);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
