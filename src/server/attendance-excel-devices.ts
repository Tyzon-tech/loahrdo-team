import { createHash, randomBytes, randomUUID } from "node:crypto";
import { getCookie, getRequestHeader } from "@tanstack/react-start/server";
import type { RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { canAccessAdminPortal } from "@/lib/access";
import { attendanceTrackerAllowed } from "@/lib/attendance-access";
import {
  workbookLaunchTokenSchema as secret,
  workbookOriginSchema as origin,
  workbookWorkstationNameSchema as name,
} from "@/lib/attendance-workbook-launch";
import { AppError, parseInput } from "@/lib/errors";
import { requireAttendanceAdmin } from "./attendance";
import { ATTENDANCE_SESSION_COOKIE, requireAttendanceSession } from "./attendance-auth";
import { all, run, withTransaction } from "./db";
import {
  excelActorAllowed,
  excelActorColumns,
  type ExcelActorRow,
} from "./attendance-excel-access";
import {
  attendanceExcelIdentityProof,
  attendanceExcelServerId,
  signAttendanceExcelTicket,
} from "./attendance-excel-identity";

const CONNECTOR_VERSION = "2.1.2";
const uuid = z.string().uuid();
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const newSecret = () => randomBytes(32).toString("base64url");
const denied = () =>
  new AppError("This Excel Desktop connector is invalid, revoked, or no longer authorized.");

const browserRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("server-identity") }).strict(),
  z.object({ action: z.literal("pair"), origin }).strict(),
  z.object({ action: z.literal("pair-status"), id: uuid }).strict(),
  z.object({ action: z.literal("device-status"), id: uuid }).strict(),
  z.object({ action: z.literal("launch"), origin, deviceId: uuid, workbookId: uuid }).strict(),
]);

export async function attendanceExcelBrowser(input: unknown) {
  const actor = await requireAttendanceSession();
  const centralAdmin = canAccessAdminPortal(actor.accountRole, actor.role === "SUPER_ADMIN");
  const session =
    getCookie(ATTENDANCE_SESSION_COOKIE) ?? (centralAdmin ? getCookie("loa_session") : undefined);
  if (
    !session ||
    !attendanceTrackerAllowed(actor) ||
    actor.mustChangePassword ||
    actor.needsProfileCompletion
  ) {
    throw denied();
  }
  const data = parseInput(browserRequest, input);
  if ("origin" in data && getRequestHeader("origin") !== data.origin) throw denied();
  if (data.action === "server-identity") return { serverId: attendanceExcelServerId() };
  const sessionHash = hash(session);
  if (data.action === "pair-status") {
    const [ticket] = await all<Array<RowDataPacket & { device_id: string | null }>>(
      `SELECT device_id FROM attendance_excel_tickets
       WHERE id=? AND workbook_id IS NULL AND website_session_hash=? AND user_id=?
       AND expires_at>CURRENT_TIMESTAMP(3)`,
      [data.id, sessionHash, actor.id],
    );
    return { deviceId: ticket?.device_id ?? null };
  }
  if (data.action === "device-status") {
    const [device] = await all<Array<RowDataPacket & { recent: number }>>(
      `SELECT last_seen_at>=DATE_SUB(CURRENT_TIMESTAMP(3),INTERVAL 5 MINUTE) AS recent
       FROM attendance_excel_devices WHERE id=? AND revoked_at IS NULL AND expires_at>CURRENT_TIMESTAMP(3)`,
      [data.id],
    );
    return { deviceId: device ? data.id : null, online: Boolean(device?.recent) };
  }
  if (data.action === "launch") {
    const [available] = await all(
      `SELECT v.id FROM attendance_workbook_versions v
       JOIN attendance_excel_devices d ON d.id=? AND d.revoked_at IS NULL AND d.expires_at>CURRENT_TIMESTAMP(3)
       WHERE v.workbook_id=? LIMIT 1`,
      [data.deviceId, data.workbookId],
    );
    if (!available) throw denied();
  }
  const id = randomUUID();
  const token = newSecret();
  await run("DELETE FROM attendance_excel_tickets WHERE expires_at<CURRENT_TIMESTAMP(3)");
  await run(
    `INSERT INTO attendance_excel_tickets (id,token_hash,user_id,website_session_hash,origin,workbook_id,device_id,expires_at)
      VALUES (?,?,?,?,?,?,?,DATE_ADD(CURRENT_TIMESTAMP(3),INTERVAL 3 MINUTE))`,
    [
      id,
      hash(token),
      actor.id,
      sessionHash,
      data.origin,
      data.action === "launch" ? data.workbookId : null,
      data.action === "launch" ? data.deviceId : null,
    ],
  );
  const action = data.action === "pair" ? "pair" : "session";
  const signature = await signAttendanceExcelTicket(action, data.origin, token);
  return {
    id,
    serverId: attendanceExcelServerId(),
    uri: `loa-excel://${action}?ticket=${token}&origin=${encodeURIComponent(data.origin)}&proof=${signature}`,
  };
}

const deviceRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("server-identity"), nonce: secret.optional() }).strict(),
  z
    .object({
      action: z.literal("pair"),
      ticket: secret,
      origin,
      credential: secret.optional(),
      name: name.optional(),
    })
    .strict(),
  z.object({ action: z.literal("launch"), ticket: secret, origin }).strict(),
  z
    .object({
      action: z.literal("health"),
      connectorVersion: z.string().trim().min(1).max(32).optional(),
    })
    .strict(),
  z.object({ action: z.literal("revoke") }).strict(),
  z.object({ action: z.literal("renew"), credential: secret }).strict(),
]);

export async function attendanceExcelDevice(input: unknown, bearer: string | null) {
  const data = parseInput(deviceRequest, input);
  if (data.action === "server-identity")
    return data.nonce
      ? attendanceExcelIdentityProof(data.nonce)
      : { serverId: attendanceExcelServerId() };
  return withTransaction(async (db) => {
    const credentialHash = bearer ? hash(bearer) : null;
    const device = !bearer
      ? null
      : (
          await all<
            Array<
              RowDataPacket & {
                id: string;
                name: string;
                credential_hash: string;
                renewal_due: number;
              }
            >
          >(
            `SELECT d.id,d.name,d.credential_hash,
       (d.renewed_at<DATE_SUB(CURRENT_TIMESTAMP(3),INTERVAL 1 DAY)
       AND NOT EXISTS(SELECT 1 FROM attendance_excel_sessions x
         JOIN attendance_workbook_connectors c ON c.id=x.connector_id
         WHERE x.device_id=d.id AND x.expires_at>CURRENT_TIMESTAMP(3) AND c.revoked_at IS NULL)) AS renewal_due
       FROM attendance_excel_devices d
       WHERE revoked_at IS NULL AND expires_at>CURRENT_TIMESTAMP(3)
       AND (credential_hash=? OR (previous_hash=? AND credential_hash=?
         AND renewed_at>DATE_SUB(CURRENT_TIMESTAMP(3),INTERVAL 10 MINUTE)))
       FOR UPDATE`,
            [
              credentialHash,
              data.action === "renew" ? credentialHash : null,
              data.action === "renew" ? hash(data.credential) : null,
            ],
            db,
          )
        )[0];
    if ((data.action !== "pair" || bearer) && !device) throw denied();
    if (device)
      await run(
        "UPDATE attendance_excel_devices SET last_seen_at=CURRENT_TIMESTAMP(3) WHERE id=?",
        [device.id],
        db,
      );
    if (data.action === "revoke" && device) {
      await revokeDevice(device.id, db);
      return { id: device.id };
    }
    if (data.action === "health" && device)
      return {
        id: device.id,
        renewalDue: Boolean(device.renewal_due),
        latestConnectorVersion: CONNECTOR_VERSION,
      };
    if (data.action === "renew" && device) {
      const nextHash = hash(data.credential);
      if (device.credential_hash !== nextHash) {
        if (!device.renewal_due) throw denied();
        await run(
          `UPDATE attendance_excel_devices SET previous_hash=credential_hash,credential_hash=?,renewed_at=CURRENT_TIMESTAMP(3),
            expires_at=DATE_ADD(CURRENT_TIMESTAMP(3),INTERVAL 30 DAY) WHERE id=?`,
          [nextHash, device.id],
          db,
        );
      }
      return { id: device.id };
    }
    if (data.action !== "pair" && data.action !== "launch") throw denied();
    const [ticket] = await all<
      Array<
        RowDataPacket &
          ExcelActorRow & {
            id: string;
            user_id: string;
            website_session_hash: string;
            workbook_id: string | null;
            device_id: string | null;
          }
      >
    >(
      `SELECT t.id,t.user_id,t.website_session_hash,t.workbook_id,t.device_id,${excelActorColumns}
       FROM attendance_excel_tickets t JOIN users u ON u.id=t.user_id
       LEFT JOIN hrdo_users h ON h.email=u.email
       LEFT JOIN attendance_sessions s ON s.token_hash=t.website_session_hash AND s.user_id=t.user_id
       LEFT JOIN sessions ms ON ms.token_hash=t.website_session_hash AND ms.user_id=t.user_id
         AND (u.role='admin' OR u.is_super_admin=1)
       WHERE t.token_hash=? AND t.origin=? AND t.consumed_at IS NULL
         AND t.expires_at>CURRENT_TIMESTAMP(3)
         AND (s.expires_at>CURRENT_TIMESTAMP(3) OR ms.expires_at>CURRENT_TIMESTAMP(3)) FOR UPDATE`,
      [hash(data.ticket), data.origin],
      db,
    );
    if (!ticket || !excelActorAllowed(ticket)) throw denied();
    if (data.action === "pair") {
      if (ticket.workbook_id || ticket.device_id) throw denied();
      const id = device?.id ?? randomUUID();
      if (!device) {
        if (!data.name || !data.credential) throw denied();
        await run(
          `INSERT INTO attendance_excel_devices(id,name,credential_hash,expires_at,enrolled_by)
         VALUES (?,?,?,DATE_ADD(CURRENT_TIMESTAMP(3),INTERVAL 30 DAY),?)`,
          [id, data.name, hash(data.credential), ticket.user_id],
          db,
        );
      }
      await run(
        "UPDATE attendance_excel_tickets SET consumed_at=CURRENT_TIMESTAMP(3),device_id=? WHERE id=?",
        [id, ticket.id],
        db,
      );
      return { id };
    }
    if (!device || ticket.device_id !== device.id || !ticket.workbook_id) throw denied();
    const [version] = await all<
      Array<RowDataPacket & { id: string; original_filename: string; sha256: string }>
    >(
      `SELECT id,original_filename,sha256 FROM attendance_workbook_versions WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1`,
      [ticket.workbook_id],
      db,
    );
    if (!version) throw denied();
    const sessionToken = newSecret();
    const connectorId = randomUUID();
    await run(
      `INSERT INTO attendance_workbook_connectors (id,workbook_id,token_hash,created_by,workstation_name,last_seen_at)
       VALUES (?,?,?,?,?,CURRENT_TIMESTAMP(3))`,
      [connectorId, ticket.workbook_id, hash(newSecret()), ticket.user_id, device.name],
      db,
    );
    await run(
      `INSERT INTO attendance_excel_sessions(connector_id,token_hash,device_id,website_session_hash,expires_at,absolute_expiry)
       VALUES (?,?,?,?,DATE_ADD(CURRENT_TIMESTAMP(3),INTERVAL 5 MINUTE),DATE_ADD(CURRENT_TIMESTAMP(3),INTERVAL 8 HOUR))`,
      [connectorId, hash(sessionToken), device.id, ticket.website_session_hash],
      db,
    );
    await run(
      "UPDATE attendance_excel_tickets SET consumed_at=CURRENT_TIMESTAMP(3) WHERE id=?",
      [ticket.id],
      db,
    );
    return { sessionToken, actorId: ticket.user_id, workbookId: ticket.workbook_id };
  });
}

export async function attendanceExcelDeviceAdmin(input: unknown) {
  await requireAttendanceAdmin();
  const data = parseInput(z.object({ revoke: uuid.optional() }).strict(), input);
  if (data.revoke) {
    const id = data.revoke;
    await withTransaction((db) => revokeDevice(id, db));
  }
  const devices = await all<
    Array<RowDataPacket & { id: string; name: string; lastSeen: string; revokedAt: string | null }>
  >(
    "SELECT id,name,last_seen_at AS lastSeen,revoked_at AS revokedAt FROM attendance_excel_devices ORDER BY last_seen_at DESC",
  );
  return devices.map(({ id, name, lastSeen, revokedAt }) => ({ id, name, lastSeen, revokedAt }));
}

async function revokeDevice(id: string, db: import("mysql2/promise").PoolConnection) {
  await run(
    "UPDATE attendance_excel_devices SET revoked_at=COALESCE(revoked_at,CURRENT_TIMESTAMP(3)) WHERE id=?",
    [id],
    db,
  );
  await run(
    `UPDATE attendance_workbook_leases l JOIN attendance_excel_sessions s ON s.connector_id=l.connector_id
     SET l.released_at=CURRENT_TIMESTAMP(3) WHERE s.device_id=? AND l.released_at IS NULL`,
    [id],
    db,
  );
}
