import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { AppError } from "@/lib/errors";

type SaveReceipt = {
  operationId: string;
  actorId: string;
  requestHash: string;
  baseVersion: string;
  version: string;
  savedCells: number;
};
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function readReceipt(filename: string): Promise<SaveReceipt | null> {
  try {
    return JSON.parse(await readFile(filename, "utf8")) as SaveReceipt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function replaceFile(filename: string, bytes: Buffer | string) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, filename);
  } finally {
    await rm(temporary, { force: true });
  }
}

function operationPath(livePath: string, operationId: string, extension: string) {
  if (!/^[a-f0-9-]{36}$/i.test(operationId))
    throw new AppError("Invalid workbook save identifier.");
  return path.join(`${livePath}.operations`, `${operationId}.${extension}`);
}

/** Call only while holding the workbook's existing MySQL advisory lock. */
export async function recoverWorkbookSave(livePath: string) {
  const pendingPath = `${livePath}.pending.json`;
  const receipt = await readReceipt(pendingPath);
  if (!receipt) return;
  const current = hash(await readFile(livePath));
  if (current !== receipt.version) {
    if (current !== receipt.baseVersion) {
      throw new AppError(
        "Workbook recovery found an external change. HR must resolve the conflict.",
      );
    }
    const candidate = await readFile(operationPath(livePath, receipt.operationId, "xlsm"));
    if (hash(candidate) !== receipt.version)
      throw new AppError("Workbook recovery integrity check failed.");
    await replaceFile(livePath, candidate);
  }
  await replaceFile(operationPath(livePath, receipt.operationId, "json"), JSON.stringify(receipt));
  await rm(pendingPath);
}

export async function findWorkbookSave(
  livePath: string,
  operationId: string,
  actorId: string,
  requestHash: string,
) {
  const receipt = await readReceipt(operationPath(livePath, operationId, "json"));
  if (receipt && (receipt.actorId !== actorId || receipt.requestHash !== requestHash)) {
    throw new AppError("Workbook save identifier was already used for a different request.");
  }
  return receipt;
}

export async function commitWorkbookSave(livePath: string, bytes: Buffer, receipt: SaveReceipt) {
  if (hash(bytes) !== receipt.version) throw new AppError("Workbook save integrity check failed.");
  if (hash(await readFile(livePath)) !== receipt.baseVersion) {
    throw new AppError("Workbook changed before commit. Pending edits have not been applied.");
  }
  await mkdir(`${livePath}.operations`, { recursive: true, mode: 0o700 });
  await replaceFile(operationPath(livePath, receipt.operationId, "xlsm"), bytes);
  // Persist recovery data before replacing the live file or acknowledging the edit.
  await replaceFile(`${livePath}.pending.json`, JSON.stringify(receipt));
  await recoverWorkbookSave(livePath);
}
