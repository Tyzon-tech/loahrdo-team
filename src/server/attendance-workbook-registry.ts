import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { AppError, isMissingTableError, parseInput } from "@/lib/errors";
import {
  inspectRegisteredWorkbook,
  workbookCycleSchema,
  workbookRegistrationSchema,
} from "@/lib/attendance-workbook-registry";
import {
  consumeWorkbookLaunchSchema,
  createWorkbookLaunchSchema,
  workbookLeaseActionSchema,
  workbookWorkstationNameSchema,
} from "@/lib/attendance-workbook-launch";
import { attendanceInstitutionalEmail } from "@/lib/attendance";
import { attendanceTrackerAllowed } from "@/lib/attendance-access";
import { requireAttendanceAdmin } from "./attendance";
import { requireAttendanceSession } from "./attendance-auth";
import { all, getPool, run, withTransaction } from "./db";
import { privateWorkbookRoot } from "../../scripts/attendance-workbooks.mjs";
import { recordWorkbookSyncAuditEvent } from "./attendance-workbook-sync-audit";
import { auditUploadedWorkbookRecords } from "./attendance-workbook-record-sync";
import { isExcelAuthoritative } from "./attendance-employee-mapping";
import {
  excelActorAllowed,
  excelActorColumns,
  type ExcelActorRow,
} from "./attendance-excel-access";

type CatalogRow = RowDataPacket & {
  cycle_id: string;
  cycle_type: "CALENDAR_YEAR" | "ACADEMIC_CYCLE";
  cycle_label: string;
  starts_on: string;
  ends_on: string;
  cycle_created_at: string;
  workbook_id: string | null;
  department_group: "BASIC_ED" | "COLLEGE" | "NON_TEACHING" | null;
  version_id: string | null;
  version_number: number | null;
  original_filename: string | null;
  sha256: string | null;
  byte_size: number | string | null;
  version_created_at: string | null;
  connector_last_seen_at: string | null;
  connector_created_at: string | null;
};

type ConnectorRow = RowDataPacket & {
  id: string;
  workbook_id: string;
  workstation_name: string | null;
  created_at: string;
  last_seen_at: string | null;
};

type LeaseRow = RowDataPacket & {
  id: string;
  workbook_id: string;
  connector_id: string;
  workstation_name: string;
  renewed_at: string;
  expires_at: string;
};

type RegistryWorkbook = {
  id: string;
  group: "BASIC_ED" | "COLLEGE" | "NON_TEACHING";
  connectorLastSeenAt: string | null;
  connectorCreatedAt: string | null;
  connectors: Array<{
    id: string;
    workstationName: string | null;
    createdAt: string;
    lastSeenAt: string | null;
  }>;
  lease: {
    id: string;
    connectorId: string;
    workstationName: string;
    expiresAt: string;
  } | null;
  versions: Array<{
    id: string;
    filename: string;
    sha256: string;
    bytes: number;
    createdAt: string;
  }>;
  syncLog: Array<{
    operationId: string;
    filename: string;
    createdAt: string;
    recordStatus: "PENDING_VALIDATION" | "APPLIED" | "FAILED";
    message: string | null;
  }>;
};

async function requireAttendanceTracker() {
  const actor = await requireAttendanceSession();
  if (
    !attendanceTrackerAllowed(actor) ||
    actor.mustChangePassword ||
    actor.needsProfileCompletion
  ) {
    throw new AppError("Only authorized HRDO personnel can access attendance trackers.");
  }
  return actor;
}

export async function listAttendanceTrackers() {
  await requireAttendanceTracker();
  const rows = await all<
    Array<
      RowDataPacket & {
        cycleId: string;
        cycleType: CatalogRow["cycle_type"];
        cycleLabel: string;
        workbookId: string;
        versionId: string;
        versionNumber: number;
        group: NonNullable<CatalogRow["department_group"]>;
        filename: string;
        currentUploadVerified: number;
        lastUploadAt: string | number | null;
        hasRecentContact: number;
        inUse: number;
      }
    >
  >(
    `SELECT c.id AS cycleId,c.cycle_type AS cycleType,c.cycle_label AS cycleLabel,
      r.id AS workbookId,v.id AS versionId,v.version_number AS versionNumber,
      r.department_group AS \`group\`,v.original_filename AS filename,
      (EXISTS (SELECT 1 FROM attendance_workbook_connector_operations o
         WHERE o.version_id=v.id)
       OR EXISTS (SELECT 1 FROM attendance_workbook_sync_audit_events a
         WHERE a.event_key=CONCAT('version:', v.id) AND a.event_type='APPLIED')) AS currentUploadVerified,
      COALESCE(
        (SELECT UNIX_TIMESTAMP(MAX(o.created_at)) FROM attendance_workbook_versions h
          JOIN attendance_workbook_connector_operations o ON o.version_id=h.id
          WHERE h.workbook_id=r.id),
        UNIX_TIMESTAMP(v.created_at)
      ) AS lastUploadAt,
      EXISTS (SELECT 1 FROM attendance_workbook_connectors k
        WHERE k.workbook_id=r.id AND k.revoked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM attendance_excel_sessions x WHERE x.connector_id=k.id)
        AND k.last_seen_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE)) AS hasRecentContact,
      EXISTS (SELECT 1 FROM attendance_workbook_leases l
        WHERE l.workbook_id=r.id AND l.released_at IS NULL
        AND l.expires_at > CURRENT_TIMESTAMP(3)) AS inUse
    FROM attendance_workbook_cycles c
    JOIN attendance_workbook_registry r ON r.cycle_id=c.id
    JOIN attendance_workbook_versions v ON v.id=(
      SELECT latest.id FROM attendance_workbook_versions latest
      WHERE latest.workbook_id=r.id ORDER BY latest.version_number DESC LIMIT 1
    )
    ORDER BY c.starts_on DESC,c.created_at DESC,c.id,r.department_group`,
  ).catch((error: unknown) => {
    if (!isMissingTableError(error)) throw error;
    console.error("[attendance-trackers] Workbook registry schema is incomplete.");
    throw new AppError(
      "Attendance tracker setup is incomplete. Contact an administrator to apply attendance migrations.",
    );
  });
  return rows.map((row) => ({
    cycleId: row.cycleId,
    cycleType: row.cycleType,
    cycleLabel: row.cycleLabel,
    workbookId: row.workbookId,
    latestVersionId: row.versionId,
    versionNumber: Number(row.versionNumber),
    group: row.group,
    filename: row.filename,
    currentUploadVerified: row.currentUploadVerified === 1,
    lastFileSyncAt:
      row.lastUploadAt === null ? null : new Date(Number(row.lastUploadAt) * 1000).toISOString(),
    editing: row.inUse
      ? ("in-use" as const)
      : row.hasRecentContact
        ? ("available" as const)
        : ("unavailable" as const),
  }));
}

/**
 * Removes an uploaded workbook file ONLY when its version ID is confirmed absent from
 * attendance_workbook_versions. Never deletes committed registered files or when DB check fails.
 */
export async function safeRemoveUnregisteredWorkbookFile(
  filePath: string,
  versionId: string | null,
  contextLabel = "attendance-workbook-registry",
) {
  if (!versionId) return false;
  try {
    const committed = await all<Array<RowDataPacket & { id: string }>>(
      "SELECT id FROM attendance_workbook_versions WHERE id=? LIMIT 1",
      [versionId],
    );
    if (committed.length > 0) return false;
    await rm(filePath, { force: true });
    return true;
  } catch (cleanupError) {
    console.error(
      `[${contextLabel}] Could not confirm version commit state; preserved the uploaded file for recovery.`,
      cleanupError,
    );
    return false;
  }
}

function versionPath(root: string, cycleId: string, workbookId: string, versionId: string) {
  for (const id of [cycleId, workbookId, versionId]) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError("Invalid registered workbook identity.");
  }
  return path.join(root, "registered", cycleId, workbookId, `${versionId}.xlsm`);
}

async function withCycleLock<T>(cycleType: string, label: string, operation: () => Promise<T>) {
  const pool = await getPool();
  const connection = await pool.getConnection();
  const lockHash = createHash("sha256").update(`${cycleType}\0${label}`).digest("hex").slice(0, 32);
  const lockName = `loa:att:cycle:${lockHash}`;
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
      throw new AppError("This workbook cycle is being registered by another HR session.");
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
    } catch (error) {
      connection.destroy();
      destroyed = true;
      if (!failed) {
        failed = true;
        failure = error;
      }
    }
  }
  if (!destroyed) connection.release();
  if (failed) throw failure;
  return result;
}

export async function listAttendanceWorkbookRegistry() {
  await requireAttendanceAdmin();
  const rows = await all<CatalogRow[]>(
    `SELECT c.id AS cycle_id,c.cycle_type,c.cycle_label,c.starts_on,c.ends_on,
      c.created_at AS cycle_created_at,r.id AS workbook_id,r.department_group,
       v.id AS version_id,v.version_number,v.original_filename,v.sha256,v.byte_size,v.created_at AS version_created_at,
       conn.last_seen_at AS connector_last_seen_at,conn.created_at AS connector_created_at
    FROM attendance_workbook_cycles c
    JOIN attendance_workbook_registry r ON r.cycle_id=c.id
    LEFT JOIN attendance_workbook_versions v ON v.workbook_id=r.id
    LEFT JOIN attendance_workbook_connectors conn ON conn.workbook_id=r.id AND conn.revoked_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM attendance_excel_sessions x WHERE x.connector_id=conn.id)
    ORDER BY c.starts_on DESC,c.created_at DESC,r.department_group,v.version_number DESC`,
  );
  const cycles = new Map<
    string,
    {
      id: string;
      cycleType: CatalogRow["cycle_type"];
      cycleLabel: string;
      startsOn: string;
      endsOn: string;
      workbooks: Map<string, RegistryWorkbook>;
    }
  >();
  for (const row of rows) {
    let cycle = cycles.get(row.cycle_id);
    if (!cycle) {
      cycle = {
        id: row.cycle_id,
        cycleType: row.cycle_type,
        cycleLabel: row.cycle_label,
        startsOn: row.starts_on,
        endsOn: row.ends_on,
        workbooks: new Map(),
      };
      cycles.set(row.cycle_id, cycle);
    }
    if (!row.workbook_id || !row.department_group) continue;
    let workbook = cycle.workbooks.get(row.workbook_id);
    if (!workbook) {
      workbook = {
        id: row.workbook_id,
        group: row.department_group,
        connectorLastSeenAt: row.connector_last_seen_at,
        connectorCreatedAt: row.connector_created_at,
        connectors: [],
        lease: null,
        versions: [],
        syncLog: [],
      };
      cycle.workbooks.set(row.workbook_id, workbook);
    }
    if (
      row.version_id &&
      row.version_number !== null &&
      row.original_filename &&
      row.sha256 &&
      row.byte_size !== null &&
      row.version_created_at &&
      !workbook.versions.some((version) => version.id === row.version_id)
    ) {
      workbook.versions.push({
        id: row.version_id,
        filename: row.original_filename,
        sha256: row.sha256,
        bytes: Number(row.byte_size),
        createdAt: row.version_created_at,
      });
    }
  }

  const workbookById = new Map<string, RegistryWorkbook>();
  for (const cycle of cycles.values()) {
    for (const workbook of cycle.workbooks.values()) workbookById.set(workbook.id, workbook);
  }
  const [connectors, leases, syncLog] = await Promise.all([
    all<ConnectorRow[]>(
      `SELECT id,workbook_id,workstation_name,created_at,last_seen_at
      FROM attendance_workbook_connectors
      WHERE revoked_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM attendance_excel_sessions x WHERE x.connector_id=attendance_workbook_connectors.id)
      ORDER BY created_at`,
    ),
    all<LeaseRow[]>(
      `SELECT id,workbook_id,connector_id,workstation_name,renewed_at,expires_at
      FROM attendance_workbook_leases
      WHERE released_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)
      ORDER BY expires_at DESC`,
    ),
    all<
      Array<
        RowDataPacket & {
          workbook_id: string;
          operation_id: string;
          filename: string;
          created_at: string;
          record_event_type: string | null;
          message: string | null;
        }
      >
    >(
      `SELECT workbook_id,operation_id,filename,created_at,record_event_type,message FROM (
         SELECT v.workbook_id,o.operation_id,v.original_filename AS filename,o.created_at,
           records.event_type AS record_event_type,
           COALESCE(records.message,a.message) AS message,
          ROW_NUMBER() OVER (PARTITION BY v.workbook_id ORDER BY o.created_at DESC,o.operation_id) AS log_order
        FROM attendance_workbook_connector_operations o
        JOIN attendance_workbook_versions v ON v.id=o.version_id
         LEFT JOIN attendance_workbook_sync_audit_events a
           ON a.operation_id=o.operation_id AND a.event_key=CONCAT('version:',v.id)
         LEFT JOIN attendance_workbook_sync_audit_events records
           ON records.operation_id=o.operation_id AND records.event_key=CONCAT('records:',v.id)
      ) uploads WHERE log_order<=20 ORDER BY created_at DESC,operation_id`,
    ),
  ]);
  for (const entry of syncLog) {
    workbookById.get(entry.workbook_id)?.syncLog.push({
      operationId: entry.operation_id,
      filename: entry.filename,
      createdAt: entry.created_at,
      recordStatus:
        entry.record_event_type === "APPLIED"
          ? "APPLIED"
          : entry.record_event_type === "FAILED" || entry.record_event_type === "CONFLICT"
            ? "FAILED"
            : "PENDING_VALIDATION",
      message: entry.message,
    });
  }
  for (const connector of connectors) {
    const workbook = workbookById.get(connector.workbook_id);
    if (!workbook) continue;
    workbook.connectors.push({
      id: connector.id,
      workstationName: connector.workstation_name,
      createdAt: connector.created_at,
      lastSeenAt: connector.last_seen_at,
    });
    const seen = connector.last_seen_at ? new Date(connector.last_seen_at).getTime() : 0;
    const currentSeen = workbook.connectorLastSeenAt
      ? new Date(workbook.connectorLastSeenAt).getTime()
      : 0;
    if (seen > currentSeen) workbook.connectorLastSeenAt = connector.last_seen_at;
    const created = new Date(connector.created_at).getTime();
    const currentCreated = workbook.connectorCreatedAt
      ? new Date(workbook.connectorCreatedAt).getTime()
      : Number.POSITIVE_INFINITY;
    if (created < currentCreated) workbook.connectorCreatedAt = connector.created_at;
  }
  for (const lease of leases) {
    const workbook = workbookById.get(lease.workbook_id);
    if (!workbook || workbook.lease) continue;
    workbook.lease = {
      id: lease.id,
      connectorId: lease.connector_id,
      workstationName: lease.workstation_name,
      expiresAt: lease.expires_at,
    };
  }
  return [...cycles.values()].map((cycle) => ({
    ...cycle,
    workbooks: [...cycle.workbooks.values()],
  }));
}

export async function registerAttendanceWorkbook(input: unknown) {
  const actor = await requireAttendanceAdmin();
  const data = parseInput(workbookRegistrationSchema, input);
  const cycle = parseInput(workbookCycleSchema, {
    cycleType: data.cycleType,
    cycleLabel: data.cycleLabel,
    startsOn: data.startsOn,
    endsOn: data.endsOn,
  });
  let upload: Awaited<ReturnType<typeof inspectRegisteredWorkbook>>;
  try {
    upload = await inspectRegisteredWorkbook(data.filename, data.fileBase64);
  } catch (error) {
    throw new AppError(error instanceof Error ? error.message : "The XLSM file could not be read.");
  }

  return withCycleLock(cycle.cycleType, cycle.cycleLabel, async () => {
    const root = await privateWorkbookRoot();
    let createdFile: string | null = null;
    let createdVersionId: string | null = null;
    try {
      const result = await withTransaction(async (db) => {
        const cycleRows = await all<Array<RowDataPacket & { id: string }>>(
          `SELECT id FROM attendance_workbook_cycles
          WHERE cycle_type=? AND cycle_label=? FOR UPDATE`,
          [cycle.cycleType, cycle.cycleLabel],
          db,
        );
        let cycleId = cycleRows[0]?.id;
        if (cycleId) {
          const existing = await all<Array<RowDataPacket & { starts_on: string; ends_on: string }>>(
            "SELECT starts_on,ends_on FROM attendance_workbook_cycles WHERE id=?",
            [cycleId],
            db,
          );
          if (existing[0]?.starts_on !== cycle.startsOn || existing[0]?.ends_on !== cycle.endsOn) {
            throw new AppError("This cycle label is already registered with different dates.");
          }
        } else {
          cycleId = randomUUID();
          await run(
            `INSERT INTO attendance_workbook_cycles
            (id,cycle_type,cycle_label,starts_on,ends_on,created_by)
            VALUES (?,?,?,?,?,?)`,
            [
              cycleId,
              cycle.cycleType,
              cycle.cycleLabel,
              cycle.startsOn,
              cycle.endsOn,
              actor.userId,
            ],
            db,
          );
        }

        const workbookRows = await all<Array<RowDataPacket & { id: string }>>(
          "SELECT id FROM attendance_workbook_registry WHERE cycle_id=? AND department_group=? FOR UPDATE",
          [cycleId, data.group],
          db,
        );
        let workbookId = workbookRows[0]?.id;
        if (!workbookId) {
          workbookId = randomUUID();
          await run(
            "INSERT INTO attendance_workbook_registry (id,cycle_id,department_group,created_by) VALUES (?,?,?,?)",
            [workbookId, cycleId, data.group, actor.userId],
            db,
          );
        }

        const existingVersions = await all<
          Array<RowDataPacket & { id: string; original_filename: string }>
        >(
          "SELECT id,original_filename FROM attendance_workbook_versions WHERE workbook_id=? AND sha256=? FOR UPDATE",
          [workbookId, upload.fingerprint.sha256],
          db,
        );
        if (existingVersions[0]) {
          return {
            cycleId,
            workbookId,
            versionId: existingVersions[0].id,
            filename: existingVersions[0].original_filename,
            duplicate: true,
          };
        }

        const latestVersions = await all<
          Array<RowDataPacket & { id: string; version_number: number }>
        >(
          `SELECT id,version_number FROM attendance_workbook_versions
          WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1 FOR UPDATE`,
          [workbookId],
          db,
        );
        const latestVersionId = latestVersions[0]?.id;
        if (
          (latestVersionId && data.expectedVersionId !== latestVersionId) ||
          (!latestVersionId && data.expectedVersionId)
        ) {
          throw new AppError(
            "This workbook changed since the Desktop copy was opened. Reload the latest registered version before retrying.",
          );
        }

        const versionId = randomUUID();
        const versionNumber = (latestVersions[0]?.version_number ?? 0) + 1;
        const filePath = versionPath(root, cycleId, workbookId, versionId);
        await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
        await writeFile(filePath, upload.bytes, { flag: "wx", mode: 0o600 });
        createdFile = filePath;
        createdVersionId = versionId;
        await run(
          `INSERT INTO attendance_workbook_versions
          (id,workbook_id,version_number,original_filename,sha256,byte_size,created_by)
          VALUES (?,?,?,?,?,?,?)`,
          [
            versionId,
            workbookId,
            versionNumber,
            upload.filename,
            upload.fingerprint.sha256,
            upload.fingerprint.bytes,
            actor.userId,
          ],
          db,
        );
        return { cycleId, workbookId, versionId, filename: upload.filename, duplicate: false };
      });
      createdFile = null;
      return result;
    } catch (error) {
      if (createdFile) {
        await safeRemoveUnregisteredWorkbookFile(
          createdFile,
          createdVersionId,
          "attendance-workbook-registry",
        );
      }
      throw error;
    }
  });
}

export async function loadRegisteredAttendanceWorkbook(input: unknown) {
  await requireAttendanceAdmin();
  const { versionId } = parseInput(z.object({ versionId: z.string().uuid() }).strict(), input);
  const rows = await all<
    Array<
      RowDataPacket & {
        cycle_id: string;
        workbook_id: string;
        original_filename: string;
        sha256: string;
      }
    >
  >(
    `SELECT c.id AS cycle_id,r.id AS workbook_id,v.original_filename,v.sha256
    FROM attendance_workbook_versions v
    JOIN attendance_workbook_registry r ON r.id=v.workbook_id
    JOIN attendance_workbook_cycles c ON c.id=r.cycle_id
    WHERE v.id=? LIMIT 1`,
    [versionId],
  );
  const row = rows[0];
  if (!row) throw new AppError("The requested historical workbook version was not found.");
  const filename = versionPath(
    await privateWorkbookRoot(),
    row.cycle_id,
    row.workbook_id,
    versionId,
  );
  const bytes = await readFile(filename);
  if (createHash("sha256").update(bytes).digest("hex") !== row.sha256) {
    throw new AppError("The stored workbook version failed its integrity check.");
  }
  return { filename: row.original_filename, base64: bytes.toString("base64"), sha256: row.sha256 };
}

export async function readLatestRegisteredWorkbookFile(workbookId: string) {
  const rows = await all<
    Array<
      RowDataPacket & {
        cycle_id: string;
        workbook_id: string;
        department_group: "BASIC_ED" | "COLLEGE" | "NON_TEACHING";
        version_id: string;
        version_number: number;
        original_filename: string;
        sha256: string;
        created_at: string | Date;
      }
    >
  >(
    `SELECT c.id AS cycle_id,r.id AS workbook_id,r.department_group,v.id AS version_id,
      v.version_number,v.original_filename,v.sha256,v.created_at
    FROM attendance_workbook_versions v
    JOIN attendance_workbook_registry r ON r.id=v.workbook_id
    JOIN attendance_workbook_cycles c ON c.id=r.cycle_id
    WHERE r.id=?
    ORDER BY v.version_number DESC
    LIMIT 1`,
    [workbookId],
  );
  const row = rows[0];
  if (!row) throw new AppError("This attendance tracker has no uploaded workbook yet.");
  const filePath = versionPath(
    await privateWorkbookRoot(),
    row.cycle_id,
    row.workbook_id,
    row.version_id,
  );
  const bytes = await readFile(filePath);
  if (createHash("sha256").update(bytes).digest("hex") !== row.sha256) {
    throw new AppError("The stored workbook version failed its integrity check.");
  }
  return {
    workbookId: row.workbook_id,
    group: row.department_group,
    versionId: row.version_id,
    versionNumber: Number(row.version_number),
    filename: row.original_filename,
    bytes,
    sha256: row.sha256,
    updatedAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
  };
}

export async function downloadAttendanceTrackerWorkbook(input: unknown) {
  await requireAttendanceTracker();
  const { workbookId } = parseInput(z.object({ workbookId: z.string().uuid() }).strict(), input);
  const latest = await readLatestRegisteredWorkbookFile(workbookId);
  return {
    versionId: latest.versionId,
    versionNumber: latest.versionNumber,
    filename: latest.filename,
    base64: latest.bytes.toString("base64"),
    sha256: latest.sha256,
  };
}

const trackerUploadSchema = z
  .object({
    workbookId: z.string().uuid(),
    baseVersionId: z.string().uuid().optional(),
    filename: z.string().min(5).max(255),
    fileBase64: z.string().min(1).max(35_000_000),
  })
  .strict();

export async function saveUploadedWorkbookForActor(input: {
  actorId: string;
  workbookId: string;
  baseVersionId?: string | undefined;
  filename: string;
  fileBase64: string;
  source: "browser-upload" | "excel-webdav";
}) {
  let uploaded: Awaited<ReturnType<typeof inspectRegisteredWorkbook>>;
  try {
    uploaded = await inspectRegisteredWorkbook(input.filename, input.fileBase64);
  } catch (error) {
    throw new AppError(error instanceof Error ? error.message : "The XLSM file could not be read.");
  }

  const workbookRows = await all<
    Array<
      RowDataPacket & {
        cycle_id: string;
        cycle_type: "CALENDAR_YEAR" | "ACADEMIC_CYCLE";
        cycle_label: string;
        department_group: "BASIC_ED" | "COLLEGE" | "NON_TEACHING";
      }
    >
  >(
    `SELECT c.id AS cycle_id,c.cycle_type,c.cycle_label,r.department_group
    FROM attendance_workbook_registry r
    JOIN attendance_workbook_cycles c ON c.id=r.cycle_id
    WHERE r.id=? LIMIT 1`,
    [input.workbookId],
  );
  const workbook = workbookRows[0];
  if (!workbook) throw new AppError("The selected attendance tracker was not found.");

  const operationId = randomUUID();
  return withCycleLock(workbook.cycle_type, workbook.cycle_label, async () => {
    const root = await privateWorkbookRoot();
    let createdFile: string | null = null;
    let createdVersionId: string | null = null;
    try {
      const saved = await withTransaction(async (db) => {
        const latestRows = await all<
          Array<
            RowDataPacket & {
              id: string;
              sha256: string;
              version_number: number;
              original_filename: string;
            }
          >
        >(
          `SELECT id,sha256,version_number,original_filename
          FROM attendance_workbook_versions
          WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1 FOR UPDATE`,
          [input.workbookId],
          db,
        );
        const latest = latestRows[0];
        if (latest && uploaded.fingerprint.sha256 === latest.sha256) {
          return {
            versionId: latest.id,
            versionNumber: Number(latest.version_number),
            filename: latest.original_filename,
            sha256: latest.sha256,
            duplicate: true,
          };
        }
        if (latest && input.baseVersionId && latest.id !== input.baseVersionId) {
          throw new AppError(
            "A newer version of this workbook was uploaded while you were editing. Reopen the latest copy first, then apply your changes.",
          );
        }

        const versionId = randomUUID();
        const versionNumber = Number(latest?.version_number ?? 0) + 1;
        const filePath = versionPath(root, workbook.cycle_id, input.workbookId, versionId);
        await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
        await writeFile(filePath, uploaded.bytes, { flag: "wx", mode: 0o600 });
        createdFile = filePath;
        createdVersionId = versionId;
        await run(
          `INSERT INTO attendance_workbook_versions
          (id,workbook_id,version_number,original_filename,sha256,byte_size,created_by)
          VALUES (?,?,?,?,?,?,?)`,
          [
            versionId,
            input.workbookId,
            versionNumber,
            latest?.original_filename ?? uploaded.filename,
            uploaded.fingerprint.sha256,
            uploaded.fingerprint.bytes,
            input.actorId,
          ],
          db,
        );
        return {
          versionId,
          versionNumber,
          filename: latest?.original_filename ?? uploaded.filename,
          sha256: uploaded.fingerprint.sha256,
          duplicate: false,
        };
      });
      createdFile = null;
      if (saved.duplicate) return saved;

      const authoritative = isExcelAuthoritative();
      const payloadHash = createHash("sha256")
        .update(`${input.workbookId}\0${input.baseVersionId ?? ""}\0${saved.sha256}`)
        .digest("hex");
      await recordWorkbookSyncAuditEvent({
        operationId,
        eventKey: `version:${saved.versionId}`,
        group: workbook.department_group,
        actorId: input.actorId,
        sourceVersion: saved.sha256,
        payloadHash,
        eventType: authoritative ? "APPLIED" : "BLOCKED",
        rowsSeen: 0,
        changesDetected: 0,
        details: {
          workbookId: input.workbookId,
          versionId: saved.versionId,
          source: input.source,
          ...(authoritative ? {} : { blocker: "HR_CALENDAR_VALIDATION_REQUIRED" }),
        },
        message: authoritative
          ? `Workbook saved via ${input.source}; running automatic Excel record synchronization.`
          : `Workbook saved via ${input.source}; attendance and leave writes await HR calendar validation.`,
      });
      const recordSync = await auditUploadedWorkbookRecords({
        root,
        workbookId: input.workbookId,
        versionId: saved.versionId,
        operationId,
        actorId: input.actorId,
        group: workbook.department_group,
        bytes: uploaded.bytes,
      });
      return { ...saved, recordSync };
    } catch (error) {
      if (createdFile && createdVersionId) {
        await safeRemoveUnregisteredWorkbookFile(
          createdFile,
          createdVersionId,
          `attendance-workbook-${input.source}`,
        );
      }
      throw error;
    }
  });
}

export async function uploadAttendanceTrackerWorkbook(input: unknown) {
  const actor = await requireAttendanceTracker();
  const data = parseInput(trackerUploadSchema, input);
  return saveUploadedWorkbookForActor({
    actorId: actor.id,
    workbookId: data.workbookId,
    baseVersionId: data.baseVersionId,
    filename: data.filename,
    fileBase64: data.fileBase64,
    source: "browser-upload",
  });
}

const connectorTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const connectorOperationSchema = z
  .object({
    operationId: z.string().uuid(),
    baseVersionId: z.string().uuid(),
    fileBase64: z.string().min(1).max(35_000_000),
  })
  .strict();

export async function issueAttendanceWorkbookConnector(input: unknown) {
  const actor = await requireAttendanceAdmin();
  const { workbookId, workstationName } = parseInput(
    z
      .object({
        workbookId: z.string().uuid(),
        workstationName: workbookWorkstationNameSchema.optional(),
      })
      .strict(),
    input,
  );
  const workbooks = await all<
    Array<
      RowDataPacket & {
        cycle_id: string;
        cycle_type: "CALENDAR_YEAR" | "ACADEMIC_CYCLE";
        cycle_label: string;
        department_group: "BASIC_ED" | "COLLEGE" | "NON_TEACHING";
      }
    >
  >(
    `SELECT c.id AS cycle_id,c.cycle_type,c.cycle_label,r.department_group
    FROM attendance_workbook_registry r
    JOIN attendance_workbook_cycles c ON c.id=r.cycle_id
    WHERE r.id=? LIMIT 1`,
    [workbookId],
  );
  const workbook = workbooks[0];
  if (!workbook) throw new AppError("Registered workbook not found.");
  const latest = await all<
    Array<RowDataPacket & { id: string; sha256: string; original_filename: string }>
  >(
    "SELECT id,sha256,original_filename FROM attendance_workbook_versions WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1",
    [workbookId],
  );
  const latestVersion = latest[0];
  if (!latestVersion)
    throw new AppError("Register an original workbook before connecting Excel Desktop.");
  return withTransaction(async (db) => {
    await all<Array<RowDataPacket & { id: string }>>(
      "SELECT id FROM attendance_workbook_registry WHERE id=? FOR UPDATE",
      [workbookId],
      db,
    );
    if (workstationName) {
      const active = await all<
        Array<RowDataPacket & { id: string; workstation_name: string | null }>
      >(
        `SELECT id,workstation_name FROM attendance_workbook_connectors
        WHERE workbook_id=? AND revoked_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM attendance_excel_sessions x WHERE x.connector_id=attendance_workbook_connectors.id) FOR UPDATE`,
        [workbookId],
        db,
      );
      await run(
        `UPDATE attendance_workbook_connectors SET revoked_at=CURRENT_TIMESTAMP(3)
        WHERE workbook_id=? AND revoked_at IS NULL AND LOWER(workstation_name)=LOWER(?)
          AND NOT EXISTS (SELECT 1 FROM attendance_excel_sessions x WHERE x.connector_id=attendance_workbook_connectors.id)`,
        [workbookId, workstationName],
        db,
      );
      const otherWorkstations = active.filter(
        (connector) => connector.workstation_name?.toLowerCase() !== workstationName.toLowerCase(),
      );
      if (otherWorkstations.length >= 10) {
        throw new AppError(
          "This workbook already has the maximum number of enrolled workstations. Revoke an inactive workstation first.",
        );
      }
    } else {
      await run(
        `UPDATE attendance_workbook_connectors SET revoked_at=CURRENT_TIMESTAMP(3)
          WHERE workbook_id=? AND revoked_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM attendance_excel_sessions x WHERE x.connector_id=attendance_workbook_connectors.id)`,
        [workbookId],
        db,
      );
    }
    const connectorId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    await run(
      `INSERT INTO attendance_workbook_connectors (id,workbook_id,token_hash,created_by,workstation_name)
      VALUES (?,?,?,?,?)`,
      [
        connectorId,
        workbookId,
        createHash("sha256").update(token).digest("hex"),
        actor.userId,
        workstationName ?? null,
      ],
      db,
    );
    return {
      connectorId,
      token,
      workbookId,
      workstationName: workstationName ?? null,
      group: workbook.department_group,
      versionId: latestVersion.id,
      sha256: latestVersion.sha256,
      filename: latestVersion.original_filename,
    };
  });
}

function attendanceAdminRowAllowed(row: {
  email: string;
  account_role?: string;
  is_super_admin: number;
  profile_complete: number;
  must_change_password: number;
  hrdo_role: string | null;
  hrdo_external: number | null;
}) {
  const centralAdmin = row.is_super_admin === 1 || row.account_role === "admin";
  return (
    (centralAdmin || attendanceInstitutionalEmail(row.email)) &&
    (centralAdmin || (row.hrdo_role === "hrdo_admin" && !row.hrdo_external)) &&
    row.profile_complete === 1 &&
    row.must_change_password === 0
  );
}

async function authenticatedConnector(
  tokenInput: unknown,
  workstationNameInput?: unknown,
  deviceToken?: string,
  db?: PoolConnection,
) {
  const token = parseInput(connectorTokenSchema, tokenInput);
  const workstationName =
    workstationNameInput === undefined
      ? null
      : parseInput(workbookWorkstationNameSchema, workstationNameInput);
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const rows = await all<
    Array<
      RowDataPacket &
        ExcelActorRow & {
          connector_id: string;
          workbook_id: string;
          cycle_id: string;
          cycle_type: "CALENDAR_YEAR" | "ACADEMIC_CYCLE";
          cycle_label: string;
          department_group: "BASIC_ED" | "COLLEGE" | "NON_TEACHING";
          workstation_name: string | null;
          actor_id: string;
          device_id: string | null;
        }
    >
  >(
    `SELECT c.id AS connector_id,r.id AS workbook_id,cy.id AS cycle_id,cy.cycle_type,cy.cycle_label,
      r.department_group,c.workstation_name,c.created_by AS actor_id,x.device_id,${excelActorColumns}
    FROM attendance_workbook_connectors c
    JOIN attendance_workbook_registry r ON r.id=c.workbook_id
    JOIN attendance_workbook_cycles cy ON cy.id=r.cycle_id
    JOIN users u ON u.id=c.created_by
    LEFT JOIN hrdo_users h ON h.email=u.email
    LEFT JOIN attendance_excel_sessions x ON x.connector_id=c.id
    LEFT JOIN attendance_excel_devices d ON d.id=x.device_id
    LEFT JOIN attendance_sessions s ON s.token_hash=x.website_session_hash AND s.user_id=c.created_by
    LEFT JOIN sessions ms ON ms.token_hash=x.website_session_hash AND ms.user_id=c.created_by
      AND (u.role='admin' OR u.is_super_admin=1)
    WHERE c.revoked_at IS NULL AND (
      (c.token_hash=? AND x.connector_id IS NULL AND ? IS NULL)
      OR (x.token_hash=? AND d.credential_hash=? AND d.revoked_at IS NULL
        AND x.expires_at>CURRENT_TIMESTAMP(3) AND x.absolute_expiry>CURRENT_TIMESTAMP(3)
        AND d.expires_at>CURRENT_TIMESTAMP(3)
        AND (s.expires_at>CURRENT_TIMESTAMP(3) OR ms.expires_at>CURRENT_TIMESTAMP(3)))
    ) LIMIT 1 ${db ? "FOR UPDATE" : ""}`,
    [
      tokenHash,
      deviceToken ?? null,
      tokenHash,
      deviceToken ? createHash("sha256").update(deviceToken).digest("hex") : null,
    ],
    db,
  );
  const row = rows[0];
  if (!row || !(row.device_id ? excelActorAllowed(row) : attendanceAdminRowAllowed(row))) {
    throw new AppError(
      "This Excel Desktop connector is invalid, revoked, or no longer authorized.",
    );
  }
  const verifiedName = row.device_id
    ? row.workstation_name
    : (workstationName ?? row.workstation_name);
  await run(
    `UPDATE attendance_workbook_connectors
    SET last_seen_at=CURRENT_TIMESTAMP(3),workstation_name=COALESCE(?,workstation_name)
    WHERE id=?`,
    [verifiedName, row.connector_id],
    db,
  );
  return { ...row, workstation_name: verifiedName };
}

export async function getAttendanceWorkbookConnectorState(
  token: unknown,
  workstationName?: unknown,
  deviceToken?: string,
) {
  const connector = await authenticatedConnector(token, workstationName, deviceToken);
  const versions = await all<
    Array<RowDataPacket & { id: string; sha256: string; original_filename: string }>
  >(
    "SELECT id,sha256,original_filename FROM attendance_workbook_versions WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1",
    [connector.workbook_id],
  );
  const latest = versions[0];
  if (!latest) throw new AppError("The registered workbook has no stored version.");
  return {
    workbookId: connector.workbook_id,
    group: connector.department_group,
    cycleId: connector.cycle_id,
    workstationName: connector.workstation_name,
    versionId: latest.id,
    sha256: latest.sha256,
    filename: latest.original_filename,
  };
}

export async function downloadAttendanceWorkbookConnectorVersion(
  token: unknown,
  versionId: unknown,
  deviceToken?: string,
) {
  const connector = await authenticatedConnector(token, undefined, deviceToken);
  const id = parseInput(z.string().uuid(), versionId);
  const versions = await all<Array<RowDataPacket & { sha256: string; original_filename: string }>>(
    "SELECT sha256,original_filename FROM attendance_workbook_versions WHERE id=? AND workbook_id=? LIMIT 1",
    [id, connector.workbook_id],
  );
  const version = versions[0];
  if (!version) throw new AppError("Registered workbook version not found for this connector.");
  const bytes = await readFile(
    versionPath(await privateWorkbookRoot(), connector.cycle_id, connector.workbook_id, id),
  );
  if (createHash("sha256").update(bytes).digest("hex") !== version.sha256) {
    throw new AppError("The stored workbook version failed its integrity check.");
  }
  return { versionId: id, sha256: version.sha256, filename: version.original_filename, bytes };
}

export async function syncAttendanceWorkbookConnector(
  token: unknown,
  input: unknown,
  deviceToken?: string,
) {
  const connector = await authenticatedConnector(token, undefined, deviceToken);
  const data = parseInput(connectorOperationSchema, input);
  const versions = await all<
    Array<RowDataPacket & { id: string; sha256: string; original_filename: string }>
  >(
    "SELECT id,sha256,original_filename FROM attendance_workbook_versions WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1",
    [connector.workbook_id],
  );
  const latestAtRead = versions[0];
  if (!latestAtRead) throw new AppError("The registered workbook has no stored version.");
  let uploaded: Awaited<ReturnType<typeof inspectRegisteredWorkbook>>;
  try {
    uploaded = await inspectRegisteredWorkbook(latestAtRead.original_filename, data.fileBase64);
  } catch (error) {
    throw new AppError(error instanceof Error ? error.message : "The workbook upload is invalid.");
  }
  const requestHash = createHash("sha256")
    .update(`${connector.workbook_id}\0${data.baseVersionId}\0${uploaded.fingerprint.sha256}`)
    .digest("hex");

  return withCycleLock(connector.cycle_type, connector.cycle_label, async () => {
    const root = await privateWorkbookRoot();
    let createdFile: string | null = null;
    let createdVersionId: string | null = null;
    try {
      const saved = await withTransaction(async (db) => {
        if (connector.device_id) {
          await authenticatedConnector(token, undefined, deviceToken, db);
          const [lease] = await all(
            `SELECT id FROM attendance_workbook_leases WHERE connector_id=? AND released_at IS NULL
              AND expires_at>CURRENT_TIMESTAMP(3) FOR UPDATE`,
            [connector.connector_id],
            db,
          );
          if (!lease)
            throw new AppError(
              "This editing lease has expired. Reopen the workbook from the website.",
            );
        }
        const replay = await all<
          Array<
            RowDataPacket & {
              connector_id: string;
              request_hash: string;
              version_id: string;
              device_id: string | null;
              actor_id: string;
            }
          >
        >(
          `SELECT o.connector_id,o.request_hash,o.version_id,x.device_id,c.created_by AS actor_id
           FROM attendance_workbook_connector_operations o JOIN attendance_workbook_connectors c ON c.id=o.connector_id
           LEFT JOIN attendance_excel_sessions x ON x.connector_id=c.id WHERE o.operation_id=?`,
          [data.operationId],
          db,
        );
        if (replay[0]) {
          if (
            (replay[0].connector_id !== connector.connector_id &&
              (!connector.device_id ||
                replay[0].device_id !== connector.device_id ||
                replay[0].actor_id !== connector.actor_id)) ||
            replay[0].request_hash !== requestHash
          ) {
            throw new AppError(
              "Connector operation ID was reused for different workbook contents.",
            );
          }
          const current = await all<Array<RowDataPacket & { version_number: number }>>(
            "SELECT version_number FROM attendance_workbook_versions WHERE id=?",
            [replay[0].version_id],
            db,
          );
          return {
            versionId: replay[0].version_id,
            version: current[0]?.version_number ?? 0,
            sha256: uploaded.fingerprint.sha256,
            duplicate: true,
          };
        }

        const currentVersions = await all<
          Array<RowDataPacket & { id: string; sha256: string; version_number: number }>
        >(
          `SELECT id,sha256,version_number FROM attendance_workbook_versions
          WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1 FOR UPDATE`,
          [connector.workbook_id],
          db,
        );
        const current = currentVersions[0];
        if (!current) throw new AppError("The registered workbook has no stored version.");

        if (uploaded.fingerprint.sha256 === current.sha256) {
          if (data.baseVersionId !== current.id) {
            throw new AppError(
              "Connector conflict: the current workbook version changed. Pending local edits were retained.",
            );
          }
          await run(
            `INSERT INTO attendance_workbook_connector_operations
            (operation_id,connector_id,request_hash,version_id) VALUES (?,?,?,?)`,
            [data.operationId, connector.connector_id, requestHash, current.id],
            db,
          );
          return {
            versionId: current.id,
            version: current.version_number,
            sha256: current.sha256,
            duplicate: true,
          };
        }
        if (current.id !== data.baseVersionId) {
          throw new AppError(
            "Connector conflict: the current workbook version changed. Pending local edits were retained.",
          );
        }

        const versionId = randomUUID();
        const versionNumber = current.version_number + 1;
        const filePath = versionPath(root, connector.cycle_id, connector.workbook_id, versionId);
        await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
        await writeFile(filePath, uploaded.bytes, { flag: "wx", mode: 0o600 });
        createdFile = filePath;
        createdVersionId = versionId;
        await run(
          `INSERT INTO attendance_workbook_versions
          (id,workbook_id,version_number,original_filename,sha256,byte_size,created_by)
          VALUES (?,?,?,?,?,?,?)`,
          [
            versionId,
            connector.workbook_id,
            versionNumber,
            uploaded.filename,
            uploaded.fingerprint.sha256,
            uploaded.fingerprint.bytes,
            connector.actor_id,
          ],
          db,
        );
        await run(
          `INSERT INTO attendance_workbook_connector_operations
          (operation_id,connector_id,request_hash,version_id) VALUES (?,?,?,?)`,
          [data.operationId, connector.connector_id, requestHash, versionId],
          db,
        );
        return {
          versionId,
          version: versionNumber,
          sha256: uploaded.fingerprint.sha256,
          duplicate: false,
        };
      });
      createdFile = null;
      const authoritative = isExcelAuthoritative();
      await recordWorkbookSyncAuditEvent({
        operationId: data.operationId,
        eventKey: `version:${saved.versionId}`,
        group: connector.department_group,
        actorId: connector.actor_id,
        sourceVersion: saved.sha256,
        payloadHash: requestHash,
        eventType: authoritative ? "APPLIED" : "BLOCKED",
        rowsSeen: 0,
        changesDetected: 0,
        details: {
          workbookId: connector.workbook_id,
          versionId: saved.versionId,
          ...(authoritative ? {} : { blocker: "HR_CALENDAR_VALIDATION_REQUIRED" }),
        },
        message: authoritative
          ? "Workbook file version saved; running automatic Excel record synchronization."
          : "Workbook file version saved; attendance and leave writes await HR calendar validation.",
      });
      const recordSync = await auditUploadedWorkbookRecords({
        root,
        workbookId: connector.workbook_id,
        versionId: saved.versionId,
        operationId: data.operationId,
        actorId: connector.actor_id,
        group: connector.department_group,
        bytes: uploaded.bytes,
      });
      return { ...saved, status: "WORKBOOK_SYNCED" as const, recordSync };
    } catch (error) {
      if (createdFile && createdVersionId) {
        await safeRemoveUnregisteredWorkbookFile(
          createdFile,
          createdVersionId,
          "attendance-workbook-connector",
        );
      }
      throw error;
    }
  });
}

const workbookLeaseTtlSeconds = 300;

export async function createAttendanceWorkbookLaunch(input: unknown) {
  const actor = await requireAttendanceTracker();
  const data = parseInput(createWorkbookLaunchSchema, input);
  const workbooks = await all<
    Array<RowDataPacket & { workbook_id: string; latest_version_id: string | null }>
  >(
    `SELECT r.id AS workbook_id,v.id AS latest_version_id
    FROM attendance_workbook_registry r
    LEFT JOIN attendance_workbook_versions v ON v.workbook_id=r.id
    WHERE r.id=?
    ORDER BY v.version_number DESC LIMIT 1`,
    [data.workbookId],
  );
  const workbook = workbooks[0];
  if (!workbook) throw new AppError("Registered workbook not found.");
  if (!workbook.latest_version_id) {
    throw new AppError("Register an original workbook before opening it in Microsoft Excel.");
  }
  const connectors = await all<Array<RowDataPacket & { id: string }>>(
    `SELECT id FROM attendance_workbook_connectors
    WHERE workbook_id=? AND revoked_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM attendance_excel_sessions x WHERE x.connector_id=attendance_workbook_connectors.id)
    LIMIT 1`,
    [data.workbookId],
  );
  if (!connectors.length) {
    throw new AppError(
      "Setup Required: enroll this workstation before opening the workbook in Microsoft Excel.",
    );
  }
  const token = randomBytes(32).toString("base64url");
  await run(
    `INSERT INTO attendance_workbook_launch_tokens
    (id,token_hash,workbook_id,user_id,origin,expires_at)
    VALUES (?,?,?,?,?,DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE))`,
    [
      randomUUID(),
      createHash("sha256").update(token).digest("hex"),
      data.workbookId,
      actor.id,
      data.origin,
    ],
  );
  await run(
    "DELETE FROM attendance_workbook_launch_tokens WHERE expires_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 1 DAY)",
  );
  return {
    token,
    uri: `loa-excel://open?token=${token}&workbook=${data.workbookId}`,
    expiresInSeconds: 300,
  };
}

export async function consumeAttendanceWorkbookLaunch(tokenInput: unknown, input: unknown) {
  const connector = await authenticatedConnector(tokenInput);
  const data = parseInput(consumeWorkbookLaunchSchema, input);
  const tokenHash = createHash("sha256").update(data.token).digest("hex");
  return withTransaction(async (db) => {
    const launches = await all<
      Array<
        RowDataPacket & {
          id: string;
          workbook_id: string;
          origin: string;
          consumed_at: string | null;
          active: number;
          email: string;
          is_super_admin: number;
          profile_complete: number;
          must_change_password: number;
          hrdo_role: string | null;
          hrdo_external: number | null;
          hrdo_must_change_password: number | null;
          account_role: string;
        }
      >
    >(
      `SELECT lt.id,lt.workbook_id,lt.origin,lt.consumed_at,
        (lt.expires_at > CURRENT_TIMESTAMP(3)) AS active,
        u.email,u.is_super_admin,u.profile_complete,u.must_change_password,
        h.role AS hrdo_role,h.is_external AS hrdo_external,
        h.must_change_password AS hrdo_must_change_password,u.role AS account_role
      FROM attendance_workbook_launch_tokens lt
      JOIN users u ON u.id=lt.user_id
      LEFT JOIN hrdo_users h ON h.email=u.email
      WHERE lt.token_hash=? FOR UPDATE`,
      [tokenHash],
      db,
    );
    const launch = launches[0];
    if (
      !launch ||
      launch.workbook_id !== connector.workbook_id ||
      launch.origin !== data.origin ||
      launch.consumed_at ||
      Number(launch.active) !== 1 ||
      !(
        attendanceAdminRowAllowed(launch) ||
        (attendanceInstitutionalEmail(launch.email) &&
          launch.account_role !== "admin" &&
          launch.hrdo_role === "hrdo_staff" &&
          launch.hrdo_external === 0 &&
          launch.hrdo_must_change_password === 0 &&
          launch.profile_complete === 1 &&
          launch.must_change_password === 0)
      )
    ) {
      throw new AppError(
        "This Excel launch link is invalid, expired, or already used. Return to the website and try again.",
      );
    }
    await run(
      "UPDATE attendance_workbook_launch_tokens SET consumed_at=CURRENT_TIMESTAMP(3) WHERE id=? AND consumed_at IS NULL",
      [launch.id],
      db,
    );
    const versions = await all<
      Array<RowDataPacket & { id: string; sha256: string; original_filename: string }>
    >(
      `SELECT id,sha256,original_filename FROM attendance_workbook_versions
      WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1`,
      [connector.workbook_id],
      db,
    );
    const latest = versions[0];
    if (!latest) throw new AppError("The registered workbook has no stored version.");
    return {
      workbookId: connector.workbook_id,
      group: connector.department_group,
      cycleId: connector.cycle_id,
      versionId: latest.id,
      sha256: latest.sha256,
      filename: latest.original_filename,
    };
  });
}

export async function manageAttendanceWorkbookLease(
  tokenInput: unknown,
  input: unknown,
  deviceToken?: string,
) {
  const data = parseInput(workbookLeaseActionSchema, input);
  return withTransaction(async (db) => {
    const connector = await authenticatedConnector(
      tokenInput,
      undefined,
      deviceToken,
      deviceToken ? db : undefined,
    );
    const workstationName = connector.workstation_name ?? "Unnamed workstation";
    await all<Array<RowDataPacket & { id: string }>>(
      "SELECT id FROM attendance_workbook_registry WHERE id=? FOR UPDATE",
      [connector.workbook_id],
      db,
    );
    const leases = await all<
      Array<
        RowDataPacket & {
          id: string;
          connector_id: string;
          workstation_name: string;
          expires_at: string;
          active: number;
        }
      >
    >(
      `SELECT id,connector_id,workstation_name,expires_at,
        (expires_at > CURRENT_TIMESTAMP(3)) AS active
      FROM attendance_workbook_leases
      WHERE workbook_id=? AND released_at IS NULL
      ORDER BY expires_at DESC LIMIT 1 FOR UPDATE`,
      [connector.workbook_id],
      db,
    );
    const active = leases[0];
    if (data.action === "release") {
      if (active?.id === data.leaseId && active.connector_id === connector.connector_id) {
        await run(
          "UPDATE attendance_workbook_leases SET released_at=CURRENT_TIMESTAMP(3) WHERE id=?",
          [active.id],
          db,
        );
        if (connector.device_id) {
          await run(
            "UPDATE attendance_excel_sessions SET expires_at=CURRENT_TIMESTAMP(3) WHERE connector_id=?",
            [connector.connector_id],
            db,
          );
        }
        return { leaseId: active.id, released: true, expiresAt: active.expires_at };
      }
      return { leaseId: data.leaseId, released: false, expiresAt: null };
    }
    if (active && Number(active.active) === 1) {
      if (active.connector_id !== connector.connector_id) {
        throw new AppError(
          `Workbook is in use by ${active.workstation_name || "another workstation"} until ${new Date(active.expires_at).toISOString()}.`,
        );
      }
      if (data.action === "renew" && active.id !== data.leaseId) {
        throw new AppError("This editing lease is no longer active.");
      }
      await run(
        `UPDATE attendance_workbook_leases
        SET renewed_at=CURRENT_TIMESTAMP(3),
          expires_at=DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL ? SECOND),
          workstation_name=?
        WHERE id=?`,
        [workbookLeaseTtlSeconds, workstationName, active.id],
        db,
      );
      if (connector.device_id) {
        await run(
          `UPDATE attendance_excel_sessions SET expires_at=LEAST(absolute_expiry,DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE))
            WHERE connector_id=?`,
          [connector.connector_id],
          db,
        );
      }
      const renewed = await all<Array<RowDataPacket & { expires_at: string }>>(
        "SELECT expires_at FROM attendance_workbook_leases WHERE id=?",
        [active.id],
        db,
      );
      return {
        leaseId: active.id,
        released: false,
        expiresAt: renewed[0]?.expires_at ?? null,
      };
    }
    if (data.action === "renew") {
      throw new AppError("This editing lease has expired. Reopen the workbook from the website.");
    }
    const leaseId = randomUUID();
    await run(
      `INSERT INTO attendance_workbook_leases
      (id,workbook_id,connector_id,user_id,workstation_name,expires_at)
      VALUES (?,?,?,?,?,DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL ? SECOND))`,
      [
        leaseId,
        connector.workbook_id,
        connector.connector_id,
        connector.actor_id,
        workstationName,
        workbookLeaseTtlSeconds,
      ],
      db,
    );
    const created = await all<Array<RowDataPacket & { expires_at: string }>>(
      "SELECT expires_at FROM attendance_workbook_leases WHERE id=?",
      [leaseId],
      db,
    );
    return { leaseId, released: false, expiresAt: created[0]?.expires_at ?? null };
  });
}

export async function revokeAttendanceWorkbookConnector(input: unknown) {
  await requireAttendanceAdmin();
  const { connectorId } = parseInput(z.object({ connectorId: z.string().uuid() }).strict(), input);
  const revoked = await run(
    `UPDATE attendance_workbook_connectors SET revoked_at=CURRENT_TIMESTAMP(3)
    WHERE id=? AND revoked_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM attendance_excel_sessions x WHERE x.connector_id=attendance_workbook_connectors.id)`,
    [connectorId],
  );
  if (!revoked.affectedRows) throw new AppError("Active workstation connector not found.");
  await run(
    `UPDATE attendance_workbook_leases SET released_at=CURRENT_TIMESTAMP(3)
    WHERE connector_id=? AND released_at IS NULL`,
    [connectorId],
  );
  return { revoked: true };
}
