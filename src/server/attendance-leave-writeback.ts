import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { RowDataPacket } from "mysql2/promise";
import { all, getPool, run, withTransaction, type Db } from "./db";
import { inspectRegisteredWorkbook } from "@/lib/attendance-workbook-registry";
import {
  auditUploadedWorkbookRecords,
  isolatedLeaveCellByDate,
  verifyWorkbookEmployeeMapping,
} from "./attendance-workbook-record-sync";
import {
  applyVerifiedExcelLeaveWriteBack,
  planVerifiedExcelLeaveWriteBack,
  type VerifiedExcelLeavePlan,
} from "./attendance-excel-sync";
import { isExcelAuthoritative, isIsolatedMappingEnvironment } from "./attendance-employee-mapping";
import { privateWorkbookRoot } from "../../scripts/attendance-workbooks.mjs";

const exec = promisify(execFile);
const testDatabase = "loa_attendance_test_ac0836fd7f4cd77d";
const cycleLabel = "PHASE6_SYNTHETIC_2026";
const employee = "PHASE5TEST, EMPLOYEE";
const activeSyncStatuses = [
  "excel_pending",
  "excel_error",
  "excel_written",
  "excel_processing",
  "excel_registered",
] as const;
const maxSyncAttempts = 12;

type Leave = RowDataPacket & {
  id: string;
  hr_id: string | null;
  profile_id: string;
  status: string;
  credited: number;
  sync_status: string;
  sync_error: string | null;
  sync_attempts: number;
  sync_permanent: number;
  code: string;
  dates: string | string[];
  full_name: string;
  department_group: string;
  sheet_row_number: number;
  cycle_start: string;
  cycle_end: string;
};

const activeSyncStatusSql =
  "('excel_pending','excel_error','excel_written','excel_processing','excel_registered')";

function positiveInteger(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function retrySettings() {
  const baseMs = positiveInteger(process.env["LOA_PHASE6_RETRY_BASE_MS"], 5_000);
  const maxMs = Math.max(baseMs, positiveInteger(process.env["LOA_PHASE6_RETRY_MAX_MS"], 300_000));
  const maxAttempts = positiveInteger(process.env["LOA_PHASE6_MAX_ATTEMPTS"], maxSyncAttempts);
  return { baseMs, maxMs, maxAttempts };
}

function retryDelayMs(attempts: number) {
  const { baseMs, maxMs } = retrySettings();
  return Math.min(maxMs, baseMs * 2 ** Math.min(Math.max(attempts, 1) - 1, 20));
}

const permanentSyncFailurePatterns = [
  /Occupied STAFF![A-Z]+\d+/i,
  /no validated synthetic workbook mapping/i,
  /Only fully approved credited leave/i,
  /Application is not queued for isolated Excel/i,
  /final HR approver is missing/i,
  /Synthetic registered workbook is missing/i,
  /Registered request version is missing/i,
  /Request identity belongs to another workbook/i,
  /Registered synthetic workbook bytes failed verification/i,
  /Latest synthetic workbook has no validated leave-write lineage/i,
  /Workbook advanced after this request was calculated/i,
  /requires manual review/i,
  /manual recovery is required/i,
  /Completed synthetic workbook failed recovery verification/i,
  /Excel output\/receipt\/base version verification failed/i,
  /Excel writer returned invalid proof/i,
  /The recalculated XLSM package failed validation/i,
  /The retained version file differs/i,
  /A newer registered workbook version exists/i,
  /Registered workbook bytes failed version integrity verification/i,
  /Excel record extraction failed/i,
  /No records were applied/i,
  /Records Pending Validation/i,
  /database baseline or workbook version changed/i,
  /concurrent workbook or employee data changes require review/i,
  /The approved leave request is not awaiting record synchronization/i,
  /already has active attendance incidents/i,
  /Workbook (?:profile|balances|profile set|records).* changed/i,
  /The registered workbook version is missing/i,
  /Native Excel .* (?:differs|incomplete|inconsistent|not bound|missing or malformed)/i,
  /Extracted .* differ/i,
] as const;

function permanentSyncFailure(message: string) {
  return permanentSyncFailurePatterns.some((pattern) => pattern.test(message));
}

async function setSyncConflict(id: string, message: string, db?: Db) {
  await run(
    `UPDATE leave_requests SET sync_status='excel_conflict',sync_error=?,sync_permanent=1,
       sync_next_attempt_at=NULL
     WHERE id=? AND status='approved' AND credited=1 AND sync_status IN ${activeSyncStatusSql}`,
    [message.slice(0, 500), id],
    db,
  );
}

async function setSyncRetry(id: string, message: string, attempts: number, db?: Db) {
  await run(
    `UPDATE leave_requests SET sync_status='excel_error',sync_error=?,sync_permanent=0,
       sync_next_attempt_at=DATE_ADD(CURRENT_TIMESTAMP(3),INTERVAL ? MICROSECOND)
     WHERE id=? AND status='approved' AND credited=1 AND sync_status IN ${activeSyncStatusSql}`,
    [message.slice(0, 500), retryDelayMs(attempts) * 1000, id],
    db,
  );
}

async function setSyncSuccess(id: string, db?: Db) {
  const rows = await all<
    Array<
      RowDataPacket & {
        remaining_sl: number | string;
        remaining_vl: number | string;
        used_sl: number | string;
        used_vl: number | string;
      }
    >
  >(
    `SELECT p.remaining_sl, p.remaining_vl,
            COALESCE(SUM(CASE WHEN i.code IN ('S','HS') THEN i.credited_days ELSE 0 END), 0) AS used_sl,
            COALESCE(SUM(CASE WHEN i.code IN ('V','HV') THEN i.credited_days ELSE 0 END), 0) AS used_vl
       FROM leave_requests lr
       JOIN hr_sheet_profiles p ON p.id = lr.profile_id
       LEFT JOIN attendance_leave_incidents i
         ON i.profile_id = p.id
        AND i.is_active = 1
        AND i.incident_date BETWEEN p.cycle_start AND p.cycle_end
      WHERE lr.id = ?
      GROUP BY p.id`,
    [id],
    db,
  );
  const snapshot = rows[0]
    ? JSON.stringify({
        usedSl: Number(rows[0].used_sl ?? 0),
        usedVl: Number(rows[0].used_vl ?? 0),
        remainingSl: Number(rows[0].remaining_sl ?? 0),
        remainingVl: Number(rows[0].remaining_vl ?? 0),
      })
    : null;
  await run(
    `UPDATE leave_requests SET sync_status='excel_synced',sync_error=NULL,sync_permanent=0,
       sync_attempts=0,sync_next_attempt_at=NULL,balances=COALESCE(?,balances)
     WHERE id=? AND status='approved' AND credited=1
       AND sync_status IN ('excel_registered','excel_processing','excel_error','excel_synced')`,
    [snapshot, id],
    db,
  );
}

async function isolatedRoot(db?: Db) {
  const configured = process.env["LOA_PHASE6_ACCEPTANCE_ROOT"];
  if (!configured) return null;
  if (
    (process.env["NODE_ENV"] !== "test" &&
      process.env["LOA_PHASE6_ISOLATED_ACCEPTANCE"] !== "true") ||
    process.env["DB_NAME"] !== testDatabase
  )
    throw new Error("Isolated leave writer cannot run against this environment.");
  const root = path.resolve(configured);
  if (!/[\\/]attendance-desktop[\\/]acceptance-[^\\/]+$/i.test(root)) {
    throw new Error("Isolated leave writer requires the private acceptance root.");
  }
  if (path.resolve(process.env["ATTENDANCE_WORKBOOK_DIR"] ?? "") !== path.join(root, "workbooks"))
    throw new Error("The isolated workbook registry storage does not match the acceptance root.");
  const state = JSON.parse(
    (await readFile(path.join(root, "isolated-db.json"), "utf8")).replace(/^\uFEFF/, ""),
  ) as {
    database: string;
    host: string;
    port: number;
    user: string;
  };
  if (
    state.database !== testDatabase ||
    state.database !== process.env["DB_NAME"] ||
    state.host !== process.env["DB_HOST"] ||
    String(state.port) !== process.env["DB_PORT"] ||
    state.user !== process.env["DB_USER"]
  )
    throw new Error("Isolated database credentials do not match the acceptance root.");
  const [identity] = await all<Array<RowDataPacket & { database_name: string }>>(
    "SELECT DATABASE() AS database_name",
    [],
    db,
  );
  if (identity?.database_name !== testDatabase)
    throw new Error("Isolated database identity changed.");
  return root;
}

async function leave(id: string, db?: Db) {
  const [row] = await all<Leave[]>(
    `SELECT r.id,r.hr_id,r.profile_id,r.status,r.credited,r.sync_status,r.sync_error,
      r.sync_attempts,r.sync_permanent,r.code,r.dates,
      p.full_name,p.department_group,p.sheet_row_number,p.cycle_start,p.cycle_end
     FROM leave_requests r JOIN hr_sheet_profiles p ON p.id=r.profile_id WHERE r.id=?`,
    [id],
    db,
  );
  return row;
}

function assertFixture(row: Leave) {
  const dates = typeof row.dates === "string" ? JSON.parse(row.dates) : row.dates;
  if (
    row.full_name !== employee ||
    row.department_group !== "NON_TEACHING" ||
    row.sheet_row_number !== 8 ||
    row.cycle_start !== "2026-01-01" ||
    row.cycle_end !== "2026-12-31" ||
    !Array.isArray(dates) ||
    dates.length < 1 ||
    dates.length > 31 ||
    new Set(dates).size !== dates.length ||
    dates.some(
      (date) => typeof date !== "string" || !Object.hasOwn(isolatedLeaveCellByDate, date),
    ) ||
    !["E", "S", "V"].includes(row.code)
  )
    throw new Error("This application has no validated synthetic workbook mapping.");
  return dates as string[];
}

type Receipt = {
  requestId: string;
  employee: string;
  date: string;
  code: string;
  cell: string;
  dates?: string[];
  cells?: string[];
  sourceSha256: string;
  sha256: string;
};

function assertReceipt(receipt: Receipt, id: string, code: string, dates: string[]) {
  const receiptDates = receipt.dates ?? [receipt.date];
  const receiptCells = receipt.cells ?? [receipt.cell];
  if (
    !Array.isArray(receiptDates) ||
    !Array.isArray(receiptCells) ||
    receipt.requestId !== id ||
    receipt.employee !== employee ||
    receipt.code !== code ||
    receipt.date !== receiptDates[0] ||
    receipt.cell !== receiptCells[0] ||
    receiptDates.length !== dates.length ||
    receiptCells.length !== dates.length ||
    new Set(receiptDates).size !== receiptDates.length ||
    dates.some((date) => !receiptDates.includes(date)) ||
    receiptDates.some((date, index) => receiptCells[index] !== isolatedLeaveCellByDate[date])
  ) {
    throw new Error("Completed synthetic workbook failed recovery verification.");
  }
}

async function synchronizeRegisteredLeave(input: {
  root: string;
  workbookId: string;
  versionId: string;
  actorId: string;
  proof: unknown;
  bytes: Buffer;
  attempts: number;
}) {
  const requestId = input.versionId;
  try {
    const result = await auditUploadedWorkbookRecords({
      root: path.join(input.root, "workbooks"),
      workbookId: input.workbookId,
      versionId: input.versionId,
      operationId: randomUUID(),
      actorId: input.actorId,
      group: "NON_TEACHING",
      bytes: input.bytes,
      nativeProof: input.proof,
      releaseLeaveRequestId: requestId,
    });
    if (result.status === "APPLIED") {
      await setSyncSuccess(requestId);
      return { status: "SYNCED" as const, message: result.message };
    }
    if (permanentSyncFailure(result.message)) {
      await setSyncConflict(requestId, result.message);
    } else {
      await setSyncRetry(requestId, result.message, input.attempts);
    }
    return { status: "SYNC_FAILED" as const, message: result.message };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Record synchronization failed.";
    if (permanentSyncFailure(message)) {
      await setSyncConflict(requestId, message);
    } else {
      await setSyncRetry(requestId, message, input.attempts);
    }
    return { status: "SYNC_FAILED" as const, message };
  }
}

let generalizedWriterOverride:
  ((baseBytes: Buffer, plan: VerifiedExcelLeavePlan) => Promise<Buffer>) | null = null;

/** Test-only hook for isolated generalized leave acceptance; inert outside NODE_ENV=test. */
export function setGeneralizedLeaveWriterForTest(
  writer: ((baseBytes: Buffer, plan: VerifiedExcelLeavePlan) => Promise<Buffer>) | null,
) {
  generalizedWriterOverride = process.env["NODE_ENV"] === "test" ? writer : null;
}

async function runProductionNativeExcelWrite(
  root: string,
  plan: VerifiedExcelLeavePlan,
): Promise<Buffer> {
  const sourcePath = path.join(
    root,
    "registered",
    plan.cycleId,
    plan.workbookId,
    `${plan.baseVersionId}.xlsm`,
  );
  const stagingDir = path.join(root, "leave-writeback-staging");
  const outputPath = path.join(stagingDir, `${plan.requestId}-${randomUUID().slice(0, 8)}.xlsm`);
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  const { stdout } = await exec(
    "powershell.exe",
    [
      "-NoProfile",
      "-File",
      path.resolve("scripts/attendance-leave-cell-write.ps1"),
      "-SourceWorkbook",
      sourcePath,
      "-OutputWorkbook",
      outputPath,
      "-ExpectedSourceSha256",
      plan.baseSha256,
      "-Row",
      String(plan.row),
      "-Cells",
      plan.edits.map((e) => e.cell).join(","),
      "-Code",
      plan.code,
      "-ExpectedEmployee",
      plan.fullName,
    ],
    { timeout: 180_000, maxBuffer: 1024 * 1024, windowsHide: true },
  );
  const parsed = JSON.parse(stdout.trim()) as { status: string; sha256: string };
  if (parsed.status !== "APPLIED" || !/^[a-f0-9]{64}$/.test(parsed.sha256)) {
    throw new Error("Native Excel leave writer returned invalid proof.");
  }
  const bytes = await readFile(outputPath);
  if (createHash("sha256").update(bytes).digest("hex") !== parsed.sha256) {
    throw new Error("Native Excel leave output failed SHA-256 verification.");
  }
  return bytes;
}

/** Returns false only when the production Google outbox must remain unchanged. */
export async function routeIsolatedLeaveApproval(id: string, db: Db) {
  if (isExcelAuthoritative()) {
    const workbooksRoot = await privateWorkbookRoot();
    await planVerifiedExcelLeaveWriteBack({
      requestId: id,
      root: workbooksRoot,
      allowPendingHr: true,
      db,
    });
    return true;
  }
  const root = await isolatedRoot(db);
  if (!root) return false;
  const row = await leave(id, db);
  if (!row) throw new Error("Isolated leave request is missing.");
  if (
    process.env["LOA_EXCEL_GENERALIZED_ISOLATED"] === "1" &&
    row.full_name !== employee &&
    (await isIsolatedMappingEnvironment())
  ) {
    await planVerifiedExcelLeaveWriteBack({
      requestId: id,
      root: path.join(root, "workbooks"),
      allowPendingHr: true,
      db,
    });
    return true;
  }
  assertFixture(row);
  return true;
}

/** Safe to retry after a crash or failed Excel invocation; incomplete copies remain for manual recovery. */
export async function processIsolatedLeaveWriteBack(id: string) {
  const authoritative = isExcelAuthoritative();
  const root = authoritative ? await privateWorkbookRoot() : await isolatedRoot();
  if (!root) throw new Error("Isolated leave write-back is disabled.");
  const pool = await getPool();
  const connection = await pool.getConnection();
  let locked = false;
  let workbookLocked = false;
  let leaseId: string | null = null;
  let workbookId: string | null = null;
  let attempts = 1;
  try {
    const [lock] = await connection.query<Array<RowDataPacket & { acquired: number }>>(
      "SELECT GET_LOCK(?,0) AS acquired",
      [`loa:phase6:${id}`],
    );
    if (Number(lock[0]?.acquired) !== 1) return { status: "BUSY" as const };
    locked = true;
    const row = await leave(id, connection);
    if (!row || row.status !== "approved" || row.credited !== 1) {
      throw new Error("Only fully approved credited leave can be written to Excel.");
    }
    if (
      authoritative ||
      (process.env["LOA_EXCEL_GENERALIZED_ISOLATED"] === "1" &&
        row.full_name !== employee &&
        generalizedWriterOverride &&
        (await isIsolatedMappingEnvironment()))
    ) {
      if (row.sync_status === "excel_synced") return { status: "DUPLICATE" as const };
      if (row.sync_permanent === 1 || row.sync_status === "excel_conflict")
        return { status: "BLOCKED" as const };
      if (!row.hr_id) throw new Error("The final HR approver is missing.");
      const workbooksRoot = authoritative ? root : path.join(root, "workbooks");
      const result = await applyVerifiedExcelLeaveWriteBack({
        requestId: id,
        root: workbooksRoot,
        actorId: row.hr_id,
        writeWorkbook:
          generalizedWriterOverride ??
          ((_base, plan) => runProductionNativeExcelWrite(workbooksRoot, plan)),
      });
      return {
        status: "SYNCED" as const,
        sha256: result.sha256,
        versionId: result.versionId,
        recordSync: { status: "SYNCED" as const, message: "Generalized Excel leave synchronized." },
      };
    }
    const dates = assertFixture(row);
    if (row.sync_status === "excel_synced") return { status: "DUPLICATE" as const };
    if (row.sync_permanent === 1 || row.sync_status === "excel_conflict")
      return { status: "BLOCKED" as const };
    if (!activeSyncStatuses.includes(row.sync_status as (typeof activeSyncStatuses)[number])) {
      throw new Error("Application is not queued for isolated Excel.");
    }
    const { maxAttempts } = retrySettings();
    if (Number(row.sync_attempts) >= maxAttempts) {
      await setSyncConflict(
        id,
        "Automatic retry limit reached; HR review is required before another attempt.",
        connection,
      );
      return { status: "BLOCKED" as const };
    }
    attempts = Number(row.sync_attempts) + 1;
    const claim = await run(
      `UPDATE leave_requests SET sync_status='excel_processing',sync_error=NULL,
         sync_attempts=?,sync_permanent=0,
         sync_next_attempt_at=DATE_ADD(CURRENT_TIMESTAMP(3),INTERVAL ? MICROSECOND)
       WHERE id=? AND status='approved' AND credited=1 AND sync_status=?`,
      [attempts, retryDelayMs(attempts) * 1000, id, row.sync_status],
      connection,
    );
    if (claim.affectedRows !== 1) return { status: "BUSY" as const };
    if (!row.hr_id) throw new Error("The final HR approver is missing.");
    const [registry] = await all<
      Array<
        RowDataPacket & {
          cycle_id: string;
          workbook_id: string;
          version_id: string;
          version_number: number;
          original_filename: string;
          sha256: string;
        }
      >
    >(
      `SELECT c.id AS cycle_id,r.id AS workbook_id,v.id AS version_id,
         v.version_number,v.original_filename,v.sha256
       FROM attendance_workbook_registry r
       JOIN attendance_workbook_cycles c ON c.id=r.cycle_id
       JOIN attendance_workbook_versions v ON v.workbook_id=r.id
       WHERE c.cycle_type IN ('ACADEMIC_CYCLE','CALENDAR_YEAR') AND c.cycle_label=?
         AND c.starts_on='2026-01-01' AND c.ends_on='2026-12-31'
         AND r.department_group='NON_TEACHING'
       ORDER BY v.version_number DESC LIMIT 1`,
      [cycleLabel],
      connection,
    );
    if (!registry) throw new Error("Synthetic registered workbook is missing.");
    workbookId = registry.workbook_id;
    const fixture = await readFile(path.join(root, "phase5-test", "fixtures", "records-v1.xlsm"));
    const fixtureHash = createHash("sha256").update(fixture).digest("hex");
    const versionFile = (version: string) =>
      path.join(
        root,
        "workbooks",
        "registered",
        registry.cycle_id,
        registry.workbook_id,
        `${version}.xlsm`,
      );
    const outputFile = path.join(root, "phase6-test", `${id}.xlsm`);
    const receiptFile = `${outputFile}.json`;
    const [priorRegistration] = await all<
      Array<RowDataPacket & { workbook_id: string; sha256: string; version_number: number }>
    >(
      "SELECT workbook_id,sha256,version_number FROM attendance_workbook_versions WHERE id=?",
      [id],
      connection,
    );
    if (priorRegistration && priorRegistration.workbook_id !== registry.workbook_id)
      throw new Error("Request identity belongs to another workbook.");
    if (!priorRegistration) {
      const [pendingPrevious] = await all<Array<RowDataPacket & { id: string }>>(
        `SELECT r.id FROM attendance_workbook_versions v
         JOIN leave_requests r ON r.id=v.id
         WHERE v.id=? AND v.workbook_id=? AND r.sync_status='excel_registered' LIMIT 1`,
        [registry.version_id, registry.workbook_id],
        connection,
      );
      if (pendingPrevious)
        throw new Error(
          "The preceding registered workbook version is awaiting record synchronization.",
        );
    }
    if (registry.sha256 !== fixtureHash && registry.version_id !== id && !priorRegistration) {
      const [parent] = await all<Array<RowDataPacket & { id: string; sync_status: string }>>(
        `SELECT r.id,r.sync_status FROM attendance_workbook_versions v
         JOIN leave_requests r ON r.id=v.id WHERE v.id=? AND v.workbook_id=?`,
        [registry.version_id, registry.workbook_id],
        connection,
      );
      if (
        !parent ||
        !["excel_registered", "excel_written", "excel_error", "excel_synced"].includes(
          parent.sync_status,
        )
      )
        throw new Error("Latest synthetic workbook has no validated leave-write lineage.");
    }
    const registeredBytes = await readFile(versionFile(registry.version_id));
    if (createHash("sha256").update(registeredBytes).digest("hex") !== registry.sha256)
      throw new Error("Registered synthetic workbook bytes failed verification.");
    const [workbookLock] = await connection.query<Array<RowDataPacket & { acquired: number }>>(
      "SELECT GET_LOCK(?,0) AS acquired",
      [`loa:phase6:book:${registry.workbook_id}`],
    );
    if (Number(workbookLock[0]?.acquired) !== 1)
      throw new Error("The synthetic workbook is being edited; retry later.");
    workbookLocked = true;

    let receipt: Receipt | null = null;
    try {
      receipt = JSON.parse((await readFile(receiptFile, "utf8")).replace(/^\uFEFF/, ""));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let output: Buffer | null = null;
    if (receipt) {
      output = await readFile(outputFile);
      assertReceipt(receipt, id, row.code, dates);
      if (createHash("sha256").update(output).digest("hex") !== receipt.sha256)
        throw new Error("Completed synthetic workbook failed recovery verification.");
    } else {
      const orphanExists = await access(outputFile).then(
        () => true,
        () => false,
      );
      if (orphanExists) {
        throw new Error(
          "Incomplete Excel output exists without a verified receipt; manual recovery is required.",
        );
      }
    }
    if (priorRegistration) {
      const [base] = receipt
        ? await all<Array<RowDataPacket & { id: string }>>(
            `SELECT id FROM attendance_workbook_versions WHERE workbook_id=? AND sha256=?
         AND version_number=? LIMIT 1`,
            [registry.workbook_id, receipt.sourceSha256, priorRegistration.version_number - 1],
            connection,
          )
        : [];
      if (
        !receipt ||
        !output ||
        priorRegistration.sha256 !== receipt.sha256 ||
        !base ||
        createHash("sha256")
          .update(await readFile(versionFile(id)))
          .digest("hex") !== receipt.sha256
      )
        throw new Error("Registered request/version recovery requires manual review.");
      await run(
        `UPDATE leave_requests SET sync_status='excel_registered',sync_error=NULL
         WHERE id=? AND status='approved' AND credited=1 AND sync_status='excel_processing'`,
        [id],
        connection,
      );
      const sync = await synchronizeRegisteredLeave({
        root,
        workbookId: registry.workbook_id,
        versionId: id,
        actorId: row.hr_id,
        proof: receipt,
        bytes: output,
        attempts,
      });
      return {
        status: sync.status === "SYNCED" ? ("DUPLICATE" as const) : ("SYNC_FAILED" as const),
        sha256: receipt.sha256,
        versionId: id,
        recordSync: sync,
      };
    }
    if (row.sync_status === "excel_registered")
      throw new Error("Registered request version is missing.");
    if (receipt && receipt.sourceSha256 !== registry.sha256)
      throw new Error("Workbook advanced after this request was calculated; do not overwrite it.");

    await withTransaction(async (db) => {
      await all<Array<RowDataPacket & { id: string }>>(
        "SELECT id FROM attendance_workbook_registry WHERE id=? FOR UPDATE",
        [registry.workbook_id],
        db,
      );
      const [latest] = await all<Array<RowDataPacket & { id: string; sha256: string }>>(
        "SELECT id,sha256 FROM attendance_workbook_versions WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1 FOR UPDATE",
        [registry.workbook_id],
        db,
      );
      const [active] = await all<Array<RowDataPacket & { id: string }>>(
        `SELECT id FROM attendance_workbook_leases WHERE workbook_id=? AND released_at IS NULL
         AND expires_at>CURRENT_TIMESTAMP(3) LIMIT 1 FOR UPDATE`,
        [registry.workbook_id],
        db,
      );
      if (latest?.id !== registry.version_id || latest.sha256 !== registry.sha256 || active)
        throw new Error("Workbook version changed or is being edited.");
      const verified = await verifyWorkbookEmployeeMapping({
        workbookId: registry.workbook_id,
        versionId: registry.version_id,
        group: row.department_group as "NON_TEACHING" | "COLLEGE" | "BASIC_ED",
        row: row.sheet_row_number,
        profileId: row.profile_id,
        root: path.join(root, "workbooks"),
      });
      if (!verified.ok) throw new Error(verified.reason);
      const [writer] = await all<Array<RowDataPacket & { id: string }>>(
        "SELECT id FROM attendance_workbook_connectors WHERE workbook_id=? AND workstation_name='Phase6 synthetic writer' AND revoked_at IS NULL LIMIT 1 FOR UPDATE",
        [registry.workbook_id],
        db,
      );
      let connectorId = writer?.id;
      if (!connectorId) {
        connectorId = randomUUID();
        await run(
          `INSERT INTO attendance_workbook_connectors
          (id,workbook_id,token_hash,created_by,workstation_name) VALUES (?,?,?,?,?)`,
          [
            connectorId,
            registry.workbook_id,
            createHash("sha256").update(randomBytes(32)).digest("hex"),
            row.hr_id,
            "Phase6 synthetic writer",
          ],
          db,
        );
      }
      leaseId = randomUUID();
      await run(
        `INSERT INTO attendance_workbook_leases
        (id,workbook_id,connector_id,user_id,workstation_name,expires_at)
        VALUES (?,?,?,?,?,DATE_ADD(CURRENT_TIMESTAMP(3),INTERVAL 5 MINUTE))`,
        [leaseId, registry.workbook_id, connectorId, row.hr_id, "Phase6 synthetic writer"],
        db,
      );
    });
    if (!receipt) {
      const { stdout } = await exec(
        "powershell.exe",
        [
          "-NoProfile",
          "-File",
          path.resolve("scripts/attendance-leave-cell-fixture.ps1"),
          "-AcceptanceRoot",
          root,
          "-RequestId",
          id,
          "-Employee",
          employee,
          "-LeaveDates",
          dates.join(","),
          "-Code",
          row.code,
          "-ExpectedSourceSha256",
          registry.sha256,
          "-SourceWorkbook",
          versionFile(registry.version_id),
        ],
        { timeout: 180_000, maxBuffer: 1024 * 1024, windowsHide: true },
      );
      const result = JSON.parse(stdout.trim()) as {
        status: string;
        cell: string;
        cells?: string[];
        sha256: string;
      };
      if (
        !["APPLIED", "DUPLICATE"].includes(result.status) ||
        result.cell !== isolatedLeaveCellByDate[dates[0]!] ||
        (result.cells &&
          (result.cells.length !== dates.length ||
            dates.some(
              (date, index) => result.cells?.[index] !== isolatedLeaveCellByDate[date],
            ))) ||
        !/^[a-f0-9]{64}$/.test(result.sha256)
      )
        throw new Error("Excel writer returned invalid proof.");
      receipt = JSON.parse((await readFile(receiptFile, "utf8")).replace(/^\uFEFF/, ""));
      output = await readFile(outputFile);
    }
    if (!receipt || !output)
      throw new Error("Excel output/receipt/base version verification failed.");
    assertReceipt(receipt, id, row.code, dates);
    if (
      receipt.sourceSha256 !== registry.sha256 ||
      createHash("sha256").update(output).digest("hex") !== receipt.sha256
    )
      throw new Error("Excel output/receipt/base version verification failed.");
    const inspected = await inspectRegisteredWorkbook(
      registry.original_filename,
      output.toString("base64"),
    );
    if (inspected.fingerprint.sha256 !== receipt.sha256)
      throw new Error("The recalculated XLSM package failed validation.");
    const target = versionFile(id);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      await writeFile(target, output, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (
      createHash("sha256")
        .update(await readFile(target))
        .digest("hex") !== receipt.sha256
    )
      throw new Error("The retained version file differs from this request's Excel output.");
    await withTransaction(async (db) => {
      await all<Array<RowDataPacket & { id: string }>>(
        "SELECT id FROM attendance_workbook_registry WHERE id=? FOR UPDATE",
        [registry.workbook_id],
        db,
      );
      const [latest] = await all<Array<RowDataPacket & { id: string; sha256: string }>>(
        `SELECT id,sha256 FROM attendance_workbook_versions WHERE workbook_id=?
          ORDER BY version_number DESC LIMIT 1 FOR UPDATE`,
        [registry.workbook_id],
        db,
      );
      const [activeLease] = await all<Array<RowDataPacket & { id: string }>>(
        `SELECT id FROM attendance_workbook_leases WHERE workbook_id=? AND released_at IS NULL
          AND expires_at > CURRENT_TIMESTAMP(3) LIMIT 1 FOR UPDATE`,
        [registry.workbook_id],
        db,
      );
      if (
        latest?.id !== registry.version_id ||
        latest.sha256 !== registry.sha256 ||
        activeLease?.id !== leaseId
      ) {
        throw new Error("Workbook version or editing lease changed during Excel write.");
      }
      await run(
        `INSERT INTO attendance_workbook_versions
        (id,workbook_id,version_number,original_filename,sha256,byte_size,created_by)
        VALUES (?,?,?,?,?,?,?)`,
        [
          id,
          registry.workbook_id,
          registry.version_number + 1,
          registry.original_filename,
          receipt.sha256,
          output.length,
          row.hr_id,
        ],
        db,
      );
      const outbox = await run(
        `UPDATE leave_requests SET sync_status='excel_registered',sync_error=NULL
          WHERE id=? AND status='approved' AND credited=1 AND sync_status='excel_processing'`,
        [id],
        db,
      );
      if (outbox.affectedRows !== 1)
        throw new Error("The approval outbox changed before version registration.");
    });
    const sync = await synchronizeRegisteredLeave({
      root,
      workbookId: registry.workbook_id,
      versionId: id,
      actorId: row.hr_id,
      proof: receipt,
      bytes: output,
      attempts,
    });
    return {
      status: "APPLIED" as const,
      sha256: receipt.sha256,
      versionId: id,
      recordSync: sync,
    };
  } catch (error) {
    const message =
      (error as Error & { stderr?: string }).stderr ||
      (error instanceof Error ? error.message : "Excel write failed.");
    if (permanentSyncFailure(message)) {
      await setSyncConflict(id, message, connection);
    } else {
      await setSyncRetry(id, message, attempts, connection);
    }
    return { status: "FAILED" as const };
  } finally {
    try {
      if (leaseId)
        await run(
          "UPDATE attendance_workbook_leases SET released_at=CURRENT_TIMESTAMP(3) WHERE id=? AND released_at IS NULL",
          [leaseId],
          connection,
        );
    } finally {
      try {
        if (workbookLocked)
          await connection.query("SELECT RELEASE_LOCK(?)", [`loa:phase6:book:${workbookId}`]);
      } finally {
        try {
          if (locked) await connection.query("SELECT RELEASE_LOCK(?)", [`loa:phase6:${id}`]);
        } finally {
          connection.release();
        }
      }
    }
  }
}

let workerTimer: ReturnType<typeof setInterval> | undefined;
let sweepRunning = false;

function workerEnvironmentReady() {
  if (isExcelAuthoritative()) return true;
  return Boolean(
    process.env["LOA_PHASE6_ACCEPTANCE_ROOT"] &&
    (process.env["NODE_ENV"] === "test" ||
      process.env["LOA_PHASE6_ISOLATED_ACCEPTANCE"] === "true") &&
    process.env["DB_NAME"] === testDatabase,
  );
}

/** Finds due pending, failed, interrupted, and registered jobs; per-request MySQL locks dedupe workers. */
export async function runIsolatedLeaveWriteBackSweep() {
  if (!workerEnvironmentReady() || sweepRunning) return;
  sweepRunning = true;
  try {
    const root = isExcelAuthoritative() ? await privateWorkbookRoot() : await isolatedRoot();
    if (!root) return;
    const due = await all<Array<RowDataPacket & { id: string }>>(
      `SELECT id FROM leave_requests
       WHERE status='approved' AND credited=1 AND sync_permanent=0
         AND sync_status IN ${activeSyncStatusSql}
         AND (sync_next_attempt_at IS NULL OR sync_next_attempt_at<=CURRENT_TIMESTAMP(3))
       ORDER BY COALESCE(sync_next_attempt_at,created_at),created_at
       LIMIT 20`,
    );
    for (const job of due) {
      await processIsolatedLeaveWriteBack(job.id);
    }
  } catch (error) {
    console.error("[attendance-leave-writeback] recovery sweep failed", error);
  } finally {
    sweepRunning = false;
  }
}

/** Starts one process-local poller; a restarted server resumes from persisted job state. */
export function ensureIsolatedLeaveWriteBackWorker() {
  if (workerTimer || !workerEnvironmentReady()) return;
  const interval = positiveInteger(process.env["LOA_PHASE6_WORKER_INTERVAL_MS"], 10_000);
  workerTimer = setInterval(() => void runIsolatedLeaveWriteBackSweep(), interval);
  (workerTimer as { unref?: () => void }).unref?.();
  void runIsolatedLeaveWriteBackSweep();
}

export function stopIsolatedLeaveWriteBackWorker() {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = undefined;
}
