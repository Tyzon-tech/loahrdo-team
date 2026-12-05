import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import type { RowDataPacket } from "mysql2/promise";
import { beforeAll, describe, expect, it } from "vitest";
import { normalizeAttendanceName, sheetNameKey } from "@/lib/attendance";
import { all, run } from "@/server/db";
import { handleAttendanceWebDavRequest } from "@/server/attendance-webdav";

const enabled = process.env["ATTENDANCE_TEST_DB_SAFE"] === "1";

async function makeXlsm(
  rows: Array<{ row: number; name: string; code?: string; vl?: number; sl?: number }>,
  options: { includeVba?: boolean } = {},
) {
  const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  if (options.includeVba !== false) {
    zip.file("xl/vbaProject.bin", Buffer.from([1, 2, 3, 4, 5]));
  }
  zip.file(
    "xl/workbook.xml",
    `<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="STAFF" r:id="s1"/></sheets></workbook>`,
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="s1" Target="worksheets/sheet1.xml"/></Relationships>',
  );
  zip.file(
    "xl/sharedStrings.xml",
    `<sst xmlns="${ns}">${rows.map((r) => `<si><t>${r.name}</t></si>`).join("")}</sst>`,
  );
  const flags = Array.from({ length: 372 }, (_, i) => {
    let n = i + 2;
    let col = "";
    while (n) {
      col = String.fromCharCode(65 + ((n - 1) % 26)) + col;
      n = Math.floor((n - 1) / 26);
    }
    return `<c r="${col}3" t="b"><f>W()</f><v>1</v></c>`;
  }).join("");
  const rowXml = rows
    .map((r, idx) => {
      const codeCell = r.code ? `<c r="B${r.row}" t="inlineStr"><is><t>${r.code}</t></is></c>` : "";
      const vals = {
        NJ: r.code ? 1 : 0,
        NK: r.code ? 1 : 0,
        NL: r.code === "S" ? 1 : 0,
        NM: r.code === "V" ? 1 : 0,
        NN: 0,
        NO: 0,
        NP: 0,
        NQ: 0,
        NR: 0,
        NS: 0,
        NT: 0,
        NU: 0,
        NV: 0,
        NW: 6,
        NX: r.sl ?? 5,
        NY: r.vl ?? 5,
      };
      const cols = Object.entries(vals)
        .map(([c, v]) => `<c r="${c}${r.row}"><f>F()</f><v>${v}</v></c>`)
        .join("");
      return `<row r="${r.row}"><c r="A${r.row}" t="s"><v>${idx}</v></c>${codeCell}${cols}</row>`;
    })
    .join("");
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<worksheet xmlns="${ns}"><sheetData>
      <row r="1"><c r="A1"><v>6</v></c></row>
      <row r="2"><c r="A2"><v>2026</v></c></row>
      <row r="3"><c r="A3"><v>1</v></c>${flags}</row>
      ${rowXml}
    </sheetData></worksheet>`,
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

describe.skipIf(!enabled)("WebDAV concurrency and validation on disposable DB", () => {
  const userId = randomUUID();
  const cycleId = randomUUID();
  const workbookId = randomUUID();
  const initialVersionId = randomUUID();
  const profileId = randomUUID();
  let initialSha = "";

  async function mintSession(label: string) {
    const token = Buffer.from(randomUUID().replaceAll("-", ""))
      .toString("base64url")
      .padEnd(43, "W")
      .slice(0, 43);
    const connectorId = randomUUID();
    await run(
      `INSERT INTO attendance_workbook_connectors
        (id,workbook_id,token_hash,created_by,workstation_name,last_seen_at)
       VALUES (?,?,?,?,?,CURRENT_TIMESTAMP(3))`,
      [
        connectorId,
        workbookId,
        createHash("sha256").update(token).digest("hex"),
        userId,
        `WebDAV:${label}`,
      ],
    );
    return {
      connectorId,
      url: `https://test.local/api/attendance/webdav/${token}/NonTeaching.xlsm`,
    };
  }

  beforeAll(async () => {
    const root = process.env["ATTENDANCE_WORKBOOK_DIR"];
    if (!root) throw new Error("ATTENDANCE_WORKBOOK_DIR is required for integration test.");
    await run(
      `INSERT INTO users (id,name,email,password_hash,role,department,is_super_admin,profile_complete)
       VALUES (?,'WebDAV HR','webdav.hr@lyceumofalabang.edu.ph','x','admin','HRDO',1,1)`,
      [userId],
    );
    await run(
      `INSERT INTO attendance_workbook_cycles (id,cycle_type,cycle_label,starts_on,ends_on,created_by)
       VALUES (?,'ACADEMIC_CYCLE','2026-WEBDAV','2026-06-01','2027-05-31',?)`,
      [cycleId, userId],
    );
    await run(
      `INSERT INTO attendance_workbook_registry (id,cycle_id,department_group,created_by)
       VALUES (?,?,'NON_TEACHING',?)`,
      [workbookId, cycleId, userId],
    );
    const bytes = await makeXlsm([{ row: 8, name: "WEBDAV, ALICE" }]);
    initialSha = createHash("sha256").update(bytes).digest("hex");
    const target = path.join(root, "registered", cycleId, workbookId, `${initialVersionId}.xlsm`);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
    await run(
      `INSERT INTO attendance_workbook_versions
        (id,workbook_id,version_number,original_filename,sha256,byte_size,created_by)
       VALUES (?,?,1,'NonTeaching.xlsm',?,?,?)`,
      [initialVersionId, workbookId, initialSha, bytes.length, userId],
    );
    await run(
      `INSERT INTO hr_sheet_profiles
        (id,department_group,sheet_row_number,full_name,normalized_full_name,name_key,cycle_start,cycle_end,
         leaves_this_month,leaves_this_year,remaining_el,remaining_sl,remaining_vl,remaining_bl,is_active)
       VALUES (?,'NON_TEACHING',8,'WEBDAV, ALICE',?,?,'2026-06-01','2027-05-31',0,0,6,5,5,1,1)`,
      [profileId, normalizeAttendanceName("WEBDAV, ALICE"), sheetNameKey("WEBDAV, ALICE")],
    );
  });

  it("serializes simultaneous and repeated concurrent LOCK requests with zero deadlocks or duplicate active leases", async () => {
    const clients = await Promise.all([
      mintSession("Concurrent-1"),
      mintSession("Concurrent-2"),
      mintSession("Concurrent-3"),
      mintSession("Concurrent-4"),
    ]);

    const firstWave = await Promise.all(
      clients.map((c) => handleAttendanceWebDavRequest(new Request(c.url, { method: "LOCK" }))),
    );
    const firstStatuses = firstWave.map((r) => r.status).sort();
    expect(firstStatuses).toEqual([200, 423, 423, 423]);

    const activeLeases = await all<Array<RowDataPacket & { id: string; connector_id: string }>>(
      `SELECT id, connector_id FROM attendance_workbook_leases
       WHERE workbook_id=? AND released_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)`,
      [workbookId],
    );
    expect(activeLeases).toHaveLength(1);
    const owner = clients[firstWave.findIndex((r) => r.status === 200)]!;
    expect(activeLeases[0]!.connector_id).toBe(owner.connectorId);

    // Repeated concurrent LOCK attempts preserve existing owner and still create zero duplicates
    const secondWave = await Promise.all(
      clients.map((c) => handleAttendanceWebDavRequest(new Request(c.url, { method: "LOCK" }))),
    );
    expect(secondWave.map((r) => r.status).sort()).toEqual([200, 423, 423, 423]);
    expect(secondWave[clients.indexOf(owner)]!.status).toBe(200);

    const leasesAfterSecondWave = await all<Array<RowDataPacket & { id: string }>>(
      `SELECT id FROM attendance_workbook_leases
       WHERE workbook_id=? AND released_at IS NULL AND expires_at > CURRENT_TIMESTAMP(3)`,
      [workbookId],
    );
    expect(leasesAfterSecondWave).toHaveLength(1);
    expect(leasesAfterSecondWave[0]!.id).toBe(activeLeases[0]!.id);

    // Release owner lease cleanly
    const unlock = await handleAttendanceWebDavRequest(
      new Request(owner.url, { method: "UNLOCK" }),
    );
    expect(unlock.status).toBe(204);
  });

  it("rejects non-ZIP and malformed ZIP PUT with HTTP 422 while preserving previous valid XLSM, and accepts valid macro-enabled XLSM PUT", async () => {
    const owner = await mintSession("PutOwner");
    const nextClient = await mintSession("NextClient");

    expect(
      (await handleAttendanceWebDavRequest(new Request(owner.url, { method: "LOCK" }))).status,
    ).toBe(200);

    // 1. Invalid non-ZIP PUT -> 422
    const nonZipRes = await handleAttendanceWebDavRequest(
      new Request(owner.url, { method: "PUT", body: Buffer.from("NOT_A_ZIP_AT_ALL") }),
    );
    expect(nonZipRes.status).toBe(422);
    expect((await nonZipRes.json()) as { ok: boolean }).toMatchObject({ ok: false });

    // 2. Malformed/truncated ZIP PUT -> 422
    const malformedZipRes = await handleAttendanceWebDavRequest(
      new Request(owner.url, { method: "PUT", body: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff]) }),
    );
    expect(malformedZipRes.status).toBe(422);

    // 3. Valid ZIP missing VBA macro binary (xl/vbaProject.bin) -> 422
    const noVbaBytes = await makeXlsm([{ row: 8, name: "WEBDAV, ALICE" }], { includeVba: false });
    const noVbaRes = await handleAttendanceWebDavRequest(
      new Request(owner.url, { method: "PUT", body: noVbaBytes }),
    );
    expect(noVbaRes.status).toBe(422);

    // Previous valid version must be completely untouched after all 3 failed PUTs
    const versionsBeforeValid = await all<
      Array<RowDataPacket & { version_number: number; sha256: string }>
    >(
      `SELECT version_number, sha256 FROM attendance_workbook_versions
       WHERE workbook_id=? ORDER BY version_number DESC`,
      [workbookId],
    );
    expect(versionsBeforeValid).toHaveLength(1);
    expect(versionsBeforeValid[0]!.sha256).toBe(initialSha);

    // 4. Valid macro-enabled XLSM PUT succeeds and preserves VBA macro binary
    const validUpdated = await makeXlsm([{ row: 8, name: "WEBDAV, ALICE", code: "V", vl: 4 }]);
    const validSha = createHash("sha256").update(validUpdated).digest("hex");
    const validPutRes = await handleAttendanceWebDavRequest(
      new Request(owner.url, { method: "PUT", body: validUpdated }),
    );
    expect(validPutRes.status).toBe(204);
    expect(validPutRes.headers.get("ETag")).toBe(`"${validSha}"`);

    // Verify GET returns the new XLSM with xl/vbaProject.bin intact
    const getRes = await handleAttendanceWebDavRequest(new Request(owner.url, { method: "GET" }));
    expect(getRes.status).toBe(200);
    const downloadedZip = await JSZip.loadAsync(Buffer.from(await getRes.arrayBuffer()));
    expect(downloadedZip.file("xl/vbaProject.bin")).not.toBeNull();

    // 5. Lease renewal + UNLOCK keeps session readable/re-lockable for Excel Protected View -> Enable Editing,
    //    while immediately allowing another client to acquire the lock once released.
    const renewRes = await handleAttendanceWebDavRequest(
      new Request(owner.url, { method: "LOCK" }),
    );
    expect(renewRes.status).toBe(200);
    const unlockRes = await handleAttendanceWebDavRequest(
      new Request(owner.url, { method: "UNLOCK" }),
    );
    expect(unlockRes.status).toBe(204);
    const postUnlockGetRes = await handleAttendanceWebDavRequest(
      new Request(owner.url, { method: "GET" }),
    );
    expect(postUnlockGetRes.status).toBe(200);
    expect(postUnlockGetRes.headers.get("Cache-Control")).not.toContain("no-store");
    const handoffLockRes = await handleAttendanceWebDavRequest(
      new Request(nextClient.url, { method: "LOCK" }),
    );
    expect(handoffLockRes.status).toBe(200);
    await handleAttendanceWebDavRequest(new Request(nextClient.url, { method: "UNLOCK" }));
    const ownerRelockRes = await handleAttendanceWebDavRequest(
      new Request(owner.url, { method: "LOCK" }),
    );
    expect(ownerRelockRes.status).toBe(200);
    await handleAttendanceWebDavRequest(new Request(owner.url, { method: "UNLOCK" }));
  });
});
