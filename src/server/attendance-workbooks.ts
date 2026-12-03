import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { AppError, parseInput } from "@/lib/errors";
import { isWorkbookCalendarConfigurationCell } from "@/lib/attendance-workbook-editor";
import { STAFF_GROUPS } from "@/lib/late-absences";
import {
  compareWorkbookParts,
  fingerprintWorkbook,
  privateWorkbookRoot,
  trackerFiles,
  verifyOriginals,
} from "../../scripts/attendance-workbooks.mjs";
import type { WorkbookFingerprint, WorkbookManifest } from "../../scripts/attendance-workbooks.mjs";
import { patchWorkbookCells } from "../../scripts/attendance-workbook-editor.mjs";
import { requireAttendanceAdmin } from "./attendance";
import { getPool } from "./db";
import { serverEnvOptional } from "./env";
import {
  commitWorkbookSave,
  findWorkbookSave,
  recoverWorkbookSave,
} from "./attendance-workbook-journal";

const groupSchema = z.enum(STAFF_GROUPS);
const scalar = z.union([z.string().max(32_767), z.number().finite(), z.boolean(), z.null()]);
const cellChangeSchema = z
  .object({
    sheetName: z.string().min(1).max(31),
    reference: z.string().regex(/^[A-Z]{1,3}[1-9]\d{0,6}$/),
    formula: z.string().max(8192).nullable().optional(),
    value: scalar,
  })
  .strict();
const saveSchema = z
  .object({
    group: groupSchema,
    operationId: z.string().uuid(),
    version: z.string().regex(/^[a-f0-9]{64}$/),
    changes: z.array(cellChangeSchema).min(1).max(500),
  })
  .strict();

type AttendanceGroup = (typeof STAFF_GROUPS)[number];

function assertEditorEnabled() {
  if (
    process.env["NODE_ENV"] !== "development" ||
    serverEnvOptional("ATTENDANCE_XLSM_EDITOR_ENABLED") !== "true"
  ) {
    throw new AppError(
      "The evaluation workbook editor is available only in explicitly enabled development mode.",
    );
  }
}



function assertSafePackage(
  original: WorkbookManifest["workbooks"][AttendanceGroup],
  current: WorkbookFingerprint,
) {
  const differences = compareWorkbookParts(original, current);
  if (differences.added.length || differences.removed.length) {
    throw new AppError(
      "Workbook package structure changed; restore the protected working copy before continuing.",
    );
  }
  const invalid = differences.changed.filter(
    (part) => !/^xl\/worksheets\/sheet\d+\.xml$/.test(part),
  );
  if (
    invalid.length ||
    current.parts["xl/vbaProject.bin"] !== original.parts["xl/vbaProject.bin"]
  ) {
    throw new AppError("A non-worksheet workbook feature changed; the edited copy is quarantined.");
  }
}

async function withWorkbookLock<T>(group: string, operation: () => Promise<T>): Promise<T> {
  const pool = await getPool();
  const connection = await pool.getConnection();
  const lockName = `loa:attendance:xlsm:${group}`;
  let acquired = false;
  let destroyed = false;
  let failed = false;
  let failure: unknown;
  let result!: T;
  try {
    const [rows] = await connection.query<Array<RowDataPacket & { acquired: number | null }>>(
      "SELECT GET_LOCK(?, 5) AS acquired",
      [lockName],
    );
    if (Number(rows[0]?.acquired) !== 1) {
      throw new AppError("This workbook is being saved by another HR session. Try again shortly.");
    }
    acquired = true;
    result = await operation();
  } catch (error) {
    failed = true;
    failure = error;
  }
  if (acquired) {
    try {
      await connection.query("SELECT RELEASE_LOCK(?)", [lockName]);
    } catch (releaseError) {
      connection.destroy();
      destroyed = true;
      if (!failed) {
        failed = true;
        failure = releaseError;
      }
    }
  }
  if (!destroyed) connection.release();
  if (failed) throw failure;
  return result;
}

async function liveWorkbookPath(group: AttendanceGroup) {
  const root = await privateWorkbookRoot();
  const manifest = await verifyOriginals(root);
  const filename = trackerFiles[group];
  const liveDirectory = path.join(root, "live");
  await mkdir(liveDirectory, { recursive: true, mode: 0o700 });
  const livePath = path.join(liveDirectory, filename);
  try {
    await copyFile(path.join(root, "working", filename), livePath, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const original = manifest.workbooks[group];
  await recoverWorkbookSave(livePath);
  const bytes = await readFile(livePath);
  assertSafePackage(original, await fingerprintWorkbook(bytes));
  return { livePath, original, bytes };
}

export async function loadAttendanceWorkbook(input: unknown) {
  assertEditorEnabled();
  await requireAttendanceAdmin();
  const group = parseInput(groupSchema, input);
  return withWorkbookLock(group, async () => {
    const workbook = await liveWorkbookPath(group);
    const current = await fingerprintWorkbook(workbook.bytes);
    return {
      group,
      filename: trackerFiles[group],
      version: current.sha256,
      base64: workbook.bytes.toString("base64"),
    };
  });
}



export async function saveAttendanceWorkbook(input: unknown) {
  assertEditorEnabled();
  const actor = await requireAttendanceAdmin();
  const data = parseInput(saveSchema, input);
  if (
    data.changes.some((change) =>
      isWorkbookCalendarConfigurationCell(change.sheetName, change.reference),
    )
  ) {
    throw new AppError("Calendar configuration is read-only pending HR date-cycle validation.");
  }
  const requestHash = createHash("sha256").update(JSON.stringify(data)).digest("hex");
  return withWorkbookLock(data.group, async () => {
    const workbook = await liveWorkbookPath(data.group);
    const previous = await findWorkbookSave(
      workbook.livePath,
      data.operationId,
      actor.userId,
      requestHash,
    );
    if (previous) return { version: previous.version, savedCells: previous.savedCells };
    const current = await fingerprintWorkbook(workbook.bytes);
    if (current.sha256 !== data.version) {
      throw new AppError(
        "This workbook changed in another session. Reload before saving more edits.",
      );
    }
    const bytes = await patchWorkbookCells(
      workbook.bytes,
      data.changes.map((change) => ({ ...change, formula: change.formula ?? null })),
    );
    const candidate = await fingerprintWorkbook(bytes);
    assertSafePackage(workbook.original, candidate);

    await commitWorkbookSave(workbook.livePath, bytes, {
      operationId: data.operationId,
      actorId: actor.userId,
      requestHash,
      baseVersion: data.version,
      version: candidate.sha256,
      savedCells: data.changes.length,
    });
    return { version: candidate.sha256, savedCells: data.changes.length };
  });
}
