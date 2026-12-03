import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, parseInput } from "@/lib/errors";
import { STAFF_GROUPS } from "@/lib/late-absences";
import { all, run, type Db } from "./db";
import type { RowDataPacket } from "mysql2/promise";

const auditEventSchema = z
  .object({
    operationId: z.string().uuid(),
    eventKey: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9._:-]+$/),
    group: z.enum(STAFF_GROUPS),
    actorId: z.string().uuid().nullable(),
    sourceVersion: z.string().regex(/^[a-f0-9]{64}$/),
    payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
    eventType: z.enum(["PREPARED", "BLOCKED", "CONFLICT", "FAILED", "APPLIED"]),
    rowsSeen: z.number().int().min(0).max(5000),
    changesDetected: z.number().int().min(0).max(100_000),
    details: z.record(z.string(), z.unknown()),
    message: z.string().max(500).nullable(),
  })
  .strict();

type AuditEvent = z.infer<typeof auditEventSchema>;
interface StoredAuditEvent extends RowDataPacket {
  event_hash: string;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  }
  return value;
}

function eventHash(event: AuditEvent) {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(event)))
    .digest("hex");
}

export async function recordWorkbookSyncAuditEvent(input: unknown, db?: Db) {
  const event = parseInput(auditEventSchema, input);
  const hash = eventHash(event);
  const inserted = await run(
    `INSERT IGNORE INTO attendance_workbook_sync_audit_events
     (id, operation_id, event_key, department_group, actor_id, source_version, payload_hash,
      event_hash, event_type, rows_seen, changes_detected, details, message)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomUUID(),
      event.operationId,
      event.eventKey,
      event.group,
      event.actorId,
      event.sourceVersion,
      event.payloadHash,
      hash,
      event.eventType,
      event.rowsSeen,
      event.changesDetected,
      JSON.stringify(canonicalize(event.details)),
      event.message,
    ],
    db,
  );
  const stored = await all<StoredAuditEvent[]>(
    `SELECT event_hash FROM attendance_workbook_sync_audit_events
     WHERE operation_id = ? AND event_key = ?`,
    [event.operationId, event.eventKey],
    db,
  );
  if (!stored[0]) throw new AppError("Workbook sync audit entry could not be verified.");
  if (stored[0].event_hash !== hash) {
    throw new AppError("Workbook sync audit key was already used for different event contents.");
  }
  return { duplicate: inserted.affectedRows === 0 };
}
