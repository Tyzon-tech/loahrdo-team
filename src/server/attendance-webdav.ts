import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { RowDataPacket } from "mysql2/promise";
import { attendanceTrackerAllowed } from "@/lib/attendance-access";
import { createWorkbookLaunchSchema } from "@/lib/attendance-workbook-launch";
import { AppError, parseInput } from "@/lib/errors";
import { requireAttendanceSession } from "./attendance-auth";
import { all, run, withTransaction } from "./db";
import {
  readLatestRegisteredWorkbookFile,
  saveUploadedWorkbookForActor,
} from "./attendance-workbook-registry";

const XLSM_MIME = "application/vnd.ms-excel.sheet.macroEnabled.12";
const WEBDAV_PREFIX = "/api/attendance/webdav/";
const WEBDAV_METHODS = "OPTIONS, GET, HEAD, PUT, PROPFIND, LOCK, UNLOCK";
const WEBDAV_LEASE_SECONDS = 1800; // 30 minutes, auto-renewed by Excel LOCK
const WEBDAV_SESSION_HOURS = 12;
const MAX_PUT_BYTES = 25 * 1024 * 1024;
const LOCK_DEADLOCK_MAX_ATTEMPTS = 3;

function isDeadlockError(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; errno?: unknown };
  return err.code === "ER_LOCK_DEADLOCK" || err.errno === 1213;
}

async function acquireOrRenewWebDavLease(session: WebDavSession): Promise<string | null> {
  for (let attempt = 1; attempt <= LOCK_DEADLOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await withTransaction(async (db) => {
        // Serialize concurrent LOCKs per workbook via the existing parent primary-key row
        // before querying attendance_workbook_leases so InnoDB cannot gap-lock deadlock on empty ranges.
        const [parent] = await all<Array<RowDataPacket & { id: string }>>(
          "SELECT id FROM attendance_workbook_registry WHERE id=? FOR UPDATE",
          [session.workbook_id],
          db,
        );
        if (!parent) return null;

        const [existing] = await all<Array<RowDataPacket & { id: string; connector_id: string }>>(
          `SELECT id, connector_id FROM attendance_workbook_leases
           WHERE workbook_id=? AND released_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)
           LIMIT 1 FOR UPDATE`,
          [session.workbook_id],
          db,
        );
        if (existing && existing.connector_id !== session.connector_id) {
          return null;
        }
        if (existing) {
          await run(
            `UPDATE attendance_workbook_leases
             SET renewed_at=CURRENT_TIMESTAMP(3),
                 expires_at=DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL ? SECOND)
             WHERE id=?`,
            [WEBDAV_LEASE_SECONDS, existing.id],
            db,
          );
          return existing.id;
        }
        const leaseId = randomUUID();
        await run(
          `INSERT INTO attendance_workbook_leases
            (id,workbook_id,connector_id,user_id,workstation_name,expires_at)
           VALUES (?,?,?,?,?,DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL ? SECOND))`,
          [
            leaseId,
            session.workbook_id,
            session.connector_id,
            session.user_id,
            session.workstation_name,
            WEBDAV_LEASE_SECONDS,
          ],
          db,
        );
        return leaseId;
      });
    } catch (error) {
      if (!isDeadlockError(error) || attempt === LOCK_DEADLOCK_MAX_ATTEMPTS) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 25));
    }
  }
  return null;
}

const GROUP_FILE_NAME: Record<"BASIC_ED" | "COLLEGE" | "NON_TEACHING", string> = {
  BASIC_ED: "BasicEducation.xlsm",
  COLLEGE: "College.xlsm",
  NON_TEACHING: "NonTeaching.xlsm",
};

const tokenRegex = /^[A-Za-z0-9_-]{43}$/;

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function xmlEscape(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function davHeaders(extra?: Record<string, string>) {
  return {
    DAV: "1, 2",
    "MS-Author-Via": "DAV",
    Allow: WEBDAV_METHODS,
    Public: WEBDAV_METHODS,
    // Windows WinInet/Excel rejects HTTPS WebDAV files served with Cache-Control: no-store.
    "Cache-Control": "private, max-age=0, must-revalidate",
    ...extra,
  };
}

export async function createAttendanceWebDavLaunch(input: unknown) {
  const actor = await requireAttendanceSession();
  if (
    !attendanceTrackerAllowed(actor) ||
    actor.mustChangePassword ||
    actor.needsProfileCompletion
  ) {
    throw new AppError("Only authorized HRDO personnel can access attendance trackers.");
  }
  const data = parseInput(createWorkbookLaunchSchema, input);
  const latest = await readLatestRegisteredWorkbookFile(data.workbookId);
  const [activeLease] = await all<Array<RowDataPacket & { workstation_name: string }>>(
    `SELECT workstation_name FROM attendance_workbook_leases
     WHERE workbook_id=? AND released_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)
     LIMIT 1`,
    [data.workbookId],
  );
  if (activeLease) {
    throw new AppError("This workbook is currently open on another workstation.");
  }

  const token = randomBytes(32).toString("base64url");
  const connectorId = randomUUID();
  const label = `WebDAV:${actor.name}`.slice(0, 120);
  await run(
    `UPDATE attendance_workbook_connectors
     SET revoked_at=CURRENT_TIMESTAMP(3)
     WHERE workstation_name LIKE 'WebDAV:%'
       AND revoked_at IS NULL
       AND created_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? HOUR)`,
    [WEBDAV_SESSION_HOURS],
  );
  await run(
    `INSERT INTO attendance_workbook_connectors
      (id,workbook_id,token_hash,created_by,workstation_name,last_seen_at)
     VALUES (?,?,?,?,?,CURRENT_TIMESTAMP(3))`,
    [connectorId, data.workbookId, hashToken(token), actor.id, label],
  );

  const fileName = GROUP_FILE_NAME[latest.group];
  const webdavUrl = `${data.origin}${WEBDAV_PREFIX}${token}/${fileName}`;
  return {
    uri: `ms-excel:ofe|u|${webdavUrl}`,
    webdavUrl,
    fileName,
  };
}

type WebDavSession = RowDataPacket & {
  connector_id: string;
  workbook_id: string;
  user_id: string;
  workstation_name: string;
  created_at: string | Date;
};

async function authenticateWebDavToken(token: string): Promise<WebDavSession | null> {
  if (!tokenRegex.test(token)) return null;
  const [row] = await all<WebDavSession[]>(
    `SELECT id AS connector_id, workbook_id, created_by AS user_id, workstation_name, created_at
     FROM attendance_workbook_connectors
     WHERE token_hash=?
       AND revoked_at IS NULL
       AND workstation_name LIKE 'WebDAV:%'
       AND created_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? HOUR)
     LIMIT 1`,
    [hashToken(token), WEBDAV_SESSION_HOURS],
  );
  if (!row) return null;
  await run(
    "UPDATE attendance_workbook_connectors SET last_seen_at=CURRENT_TIMESTAMP(3) WHERE id=?",
    [row.connector_id],
  );
  return row;
}

function filePropResponse(
  href: string,
  latest: Awaited<ReturnType<typeof readLatestRegisteredWorkbookFile>>,
) {
  return `<D:response>
  <D:href>${xmlEscape(href)}</D:href>
  <D:propstat>
    <D:prop>
      <D:resourcetype/>
      <D:displayname>${xmlEscape(GROUP_FILE_NAME[latest.group])}</D:displayname>
      <D:getcontentlength>${latest.bytes.length}</D:getcontentlength>
      <D:getcontenttype>${XLSM_MIME}</D:getcontenttype>
      <D:getetag>"${latest.sha256}"</D:getetag>
      <D:creationdate>${latest.updatedAt.toISOString()}</D:creationdate>
      <D:getlastmodified>${latest.updatedAt.toUTCString()}</D:getlastmodified>
      <D:lockdiscovery/>
      <D:supportedlock>
        <D:lockentry>
          <D:lockscope><D:exclusive/></D:lockscope>
          <D:locktype><D:write/></D:locktype>
        </D:lockentry>
      </D:supportedlock>
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`;
}

function collectionPropResponse(href: string, modified: Date) {
  return `<D:response>
  <D:href>${xmlEscape(href)}</D:href>
  <D:propstat>
    <D:prop>
      <D:resourcetype><D:collection/></D:resourcetype>
      <D:getlastmodified>${modified.toUTCString()}</D:getlastmodified>
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`;
}

export async function handleAttendanceWebDavRequest(request: Request): Promise<Response> {
  const method = request.method.toUpperCase();
  const url = new URL(request.url);
  const rest = url.pathname.slice(WEBDAV_PREFIX.length).replace(/^\/+|\/+$/g, "");
  const segments = rest ? rest.split("/") : [];

  // Office probes OPTIONS on root or folder before/during WebDAV open.
  if (method === "OPTIONS") {
    return new Response(null, { status: 200, headers: davHeaders() });
  }

  const token = segments[0] ?? "";
  const session = await authenticateWebDavToken(token);
  if (!session) {
    return new Response("Not Found", { status: 404, headers: davHeaders() });
  }

  const latest = await readLatestRegisteredWorkbookFile(session.workbook_id);
  const expectedFile = GROUP_FILE_NAME[latest.group];
  const requestedFile = segments[1] ? decodeURIComponent(segments[1]) : null;
  const folderHref = `${WEBDAV_PREFIX}${token}/`;
  const fileHref = `${folderHref}${expectedFile}`;

  if (requestedFile && requestedFile.toLowerCase() !== expectedFile.toLowerCase()) {
    return new Response("Not Found", { status: 404, headers: davHeaders() });
  }

  if (method === "PROPFIND") {
    const depth = (request.headers.get("depth") ?? "0").trim();
    const responses = requestedFile
      ? [filePropResponse(fileHref, latest)]
      : depth === "0"
        ? [collectionPropResponse(folderHref, latest.updatedAt)]
        : [
            collectionPropResponse(folderHref, latest.updatedAt),
            filePropResponse(fileHref, latest),
          ];
    const xml = `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">\n${responses.join("\n")}\n</D:multistatus>`;
    return new Response(xml, {
      status: 207,
      headers: davHeaders({ "Content-Type": "application/xml; charset=utf-8" }),
    });
  }

  if (!requestedFile) {
    return new Response("Method Not Allowed", { status: 405, headers: davHeaders() });
  }

  if (method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: davHeaders({
        "Content-Type": XLSM_MIME,
        "Content-Length": String(latest.bytes.length),
        ETag: `"${latest.sha256}"`,
        "Last-Modified": latest.updatedAt.toUTCString(),
        "Accept-Ranges": "none",
      }),
    });
  }

  if (method === "GET") {
    return new Response(new Uint8Array(latest.bytes), {
      status: 200,
      headers: davHeaders({
        "Content-Type": XLSM_MIME,
        "Content-Length": String(latest.bytes.length),
        ETag: `"${latest.sha256}"`,
        "Last-Modified": latest.updatedAt.toUTCString(),
        "Accept-Ranges": "none",
      }),
    });
  }

  if (method === "LOCK") {
    const lease = await acquireOrRenewWebDavLease(session);
    if (!lease) {
      return new Response("Locked", { status: 423, headers: davHeaders() });
    }
    const lockToken = `opaquelocktoken:${lease}`;
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:prop xmlns:D="DAV:">
  <D:lockdiscovery>
    <D:activelock>
      <D:locktype><D:write/></D:locktype>
      <D:lockscope><D:exclusive/></D:lockscope>
      <D:depth>0</D:depth>
      <D:owner><D:href>${xmlEscape(session.workstation_name)}</D:href></D:owner>
      <D:timeout>Second-${WEBDAV_LEASE_SECONDS}</D:timeout>
      <D:locktoken><D:href>${lockToken}</D:href></D:locktoken>
      <D:lockroot><D:href>${xmlEscape(fileHref)}</D:href></D:lockroot>
    </D:activelock>
  </D:lockdiscovery>
</D:prop>`;
    return new Response(xml, {
      status: 200,
      headers: davHeaders({
        "Content-Type": "application/xml; charset=utf-8",
        "Lock-Token": `<${lockToken}>`,
      }),
    });
  }

  if (method === "UNLOCK") {
    // Release only the write lease. Do not revoke the session token here because Excel
    // unlocks during Protected View / protocol handoffs and then re-reads or re-locks the same URL.
    await run(
      `UPDATE attendance_workbook_leases
       SET released_at=CURRENT_TIMESTAMP(3)
       WHERE workbook_id=? AND connector_id=? AND released_at IS NULL`,
      [session.workbook_id, session.connector_id],
    );
    return new Response(null, { status: 204, headers: davHeaders() });
  }

  if (method === "PUT") {
    const activeLeases = await all<Array<RowDataPacket & { id: string; connector_id: string }>>(
      `SELECT id, connector_id FROM attendance_workbook_leases
       WHERE workbook_id=? AND released_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)`,
      [session.workbook_id],
    );
    const otherLease = activeLeases.find((l) => l.connector_id !== session.connector_id);
    if (otherLease) {
      return new Response("Locked", { status: 423, headers: davHeaders() });
    }
    const ownLease = activeLeases.find((l) => l.connector_id === session.connector_id);
    // Reject stale-session PUT if this lease expired and a newer workbook version was saved meanwhile.
    const sessionCreatedAt =
      session.created_at instanceof Date ? session.created_at : new Date(session.created_at);
    if (
      !ownLease &&
      Number.isFinite(sessionCreatedAt.getTime()) &&
      latest.updatedAt.getTime() > sessionCreatedAt.getTime()
    ) {
      return new Response("Precondition Failed", { status: 412, headers: davHeaders() });
    }
    const body = Buffer.from(await request.arrayBuffer());
    if (body.length === 0) {
      return new Response(null, { status: 204, headers: davHeaders() });
    }
    if (body.length > MAX_PUT_BYTES) {
      return new Response("Payload Too Large", { status: 413, headers: davHeaders() });
    }
    let saved: Awaited<ReturnType<typeof saveUploadedWorkbookForActor>>;
    try {
      saved = await saveUploadedWorkbookForActor({
        actorId: session.user_id,
        workbookId: session.workbook_id,
        filename: latest.filename,
        fileBase64: body.toString("base64"),
        source: "excel-webdav",
      });
    } catch (error) {
      if (error instanceof AppError) {
        return new Response(JSON.stringify({ ok: false, error: error.message }), {
          status: 422,
          headers: davHeaders({ "Content-Type": "application/json; charset=utf-8" }),
        });
      }
      throw error;
    }
    if (ownLease) {
      await run(
        `UPDATE attendance_workbook_leases
         SET renewed_at=CURRENT_TIMESTAMP(3),
             expires_at=DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL ? SECOND)
         WHERE id=?`,
        [WEBDAV_LEASE_SECONDS, ownLease.id],
      );
    }
    return new Response(null, {
      status: 204,
      headers: davHeaders({ ETag: `"${saved.sha256}"` }),
    });
  }

  return new Response("Method Not Allowed", { status: 405, headers: davHeaders() });
}
