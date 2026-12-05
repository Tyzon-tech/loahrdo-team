// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import type { RowDataPacket } from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { normalizeAttendanceName, sheetNameKey } from "@/lib/attendance";
import {
  WORKBOOK_DAILY_COLUMNS,
  columnLetters,
  workbookDateToColumn,
  workbookOffsetToDate,
} from "@/lib/attendance-workbook-calendar";

const root = process.env["LOA_PHASE6_ACCEPTANCE_ROOT"];
const runIsolated = Boolean(root && process.env["LOA_RUN_DEL_TEST"] === "1");

async function buildMultiEmployeeXlsm(
  employees: Array<{ row: number; name: string; entries: Record<string, string> }>,
) {
  const zip = new JSZip();
  zip.file("xl/vbaProject.bin", Buffer.from("synthetic-vba"));
  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="STAFF" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
  );
  const strings: string[] = [];
  const si = (text: string) => {
    const idx = strings.indexOf(text);
    if (idx >= 0) return idx;
    strings.push(text);
    return strings.length - 1;
  };
  const row3: string[] = [`<c r="A3"><v>7</v></c>`];
  for (let offset = 0; offset < WORKBOOK_DAILY_COLUMNS; offset++) {
    const iso = workbookOffsetToDate(6, 2026, offset);
    if (!iso) continue;
    row3.push(`<c r="${columnLetters(offset + 2)}3"><v>1</v></c>`);
  }
  const empRows = employees.map((emp) => {
    const cells: string[] = [`<c r="A${emp.row}" t="s"><v>${si(emp.name)}</v></c>`];
    let s = 0,
      v = 0,
      e = 0,
      hv = 0,
      hs = 0,
      he = 0;
    for (const [iso, code] of Object.entries(emp.entries)) {
      const mapped = workbookDateToColumn(6, 2026, iso)!;
      cells.push(`<c r="${mapped.column}${emp.row}" t="s"><v>${si(code)}</v></c>`);
      if (code === "S") s++;
      else if (code === "V") v++;
      else if (code === "E") e++;
      else if (code === "HV") hv++;
      else if (code === "HS") hs++;
      else if (code === "HE") he++;
    }
    const total = s + v + e + (hv + hs + he) / 2;
    const calc: Record<string, number> = {
      NJ: total,
      NK: total,
      NL: s,
      NM: v,
      NN: 0,
      NO: 0,
      NP: 0,
      NQ: e,
      NR: 0,
      NS: 0,
      NT: hv,
      NU: hs,
      NV: he,
      NW: Math.max(6 - (e + he / 2), 0),
      NX: Math.max(5 - (s + hs / 2), 0),
      NY: Math.max(5 - (v + hv / 2), 0),
    };
    for (const [col, val] of Object.entries(calc))
      cells.push(`<c r="${col}${emp.row}"><v>${val}</v></c>`);
    return `<row r="${emp.row}">${cells.join("")}</row>`;
  });
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>6</v></c></row><row r="2"><c r="A2"><v>2026</v></c></row><row r="3">${row3.join("")}</row>${empRows.join("")}</sheetData></worksheet>`,
  );
  zip.file(
    "xl/sharedStrings.xml",
    `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${strings.map((s) => `<si><t>${s}</t></si>`).join("")}</sst>`,
  );
  return Buffer.from(await zip.generateAsync({ type: "nodebuffer" }));
}

describe("Excel deletion & credit restoration with multi-employee shared dates (isolated)", () => {
  it.runIf(runIsolated)(
    "adds, removes, replaces, adjusts half-day, and replays idempotently without multi-employee date collision",
    async () => {
      const state = JSON.parse(
        (await readFile(path.join(root!, "isolated-db.json"), "utf8")).replace(/^\uFEFF/, ""),
      ) as { host: string; port: number; user: string; password: string; database: string };
      expect(state.database).toMatch(/^loa_attendance_test_[a-f0-9]{16}$/);
      expect(state.database).toBe(process.env["DB_NAME"]);
      process.env["DB_HOST"] = state.host;
      process.env["DB_PORT"] = String(state.port);
      process.env["DB_USER"] = state.user;
      process.env["DB_PASSWORD"] = state.password;
      process.env["DB_NAME"] = state.database;

      const { all, run } = await import("@/server/db");
      const { syncVerifiedWorkbookRecords } =
        await import("@/server/attendance-workbook-record-sync");

      const workbooksRoot = path.join(root!, "workbooks");
      const hrUserId = randomUUID();
      const cycleId = randomUUID();
      const workbookId = randomUUID();
      const p1 = randomUUID();
      const p2 = randomUUID();
      const dir = path.join(workbooksRoot, "registered", cycleId, workbookId);

      const register = async (
        versionNumber: number,
        e1: Record<string, string>,
        e2: Record<string, string>,
      ) => {
        const versionId = randomUUID();
        const bytes = await buildMultiEmployeeXlsm([
          { row: 8, name: "DELTEST, ONE", entries: e1 },
          { row: 9, name: "DELTEST, TWO", entries: e2 },
        ]);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, `${versionId}.xlsm`), bytes);
        await run(
          `INSERT INTO attendance_workbook_versions
           (id,workbook_id,version_number,original_filename,sha256,byte_size,created_by)
           VALUES (?,?,?,?,?,?,?)`,
          [
            versionId,
            workbookId,
            versionNumber,
            `del-v${versionNumber}.xlsm`,
            sha256,
            bytes.length,
            hrUserId,
          ],
        );
        return versionId;
      };

      const readProfile = async (id: string) => {
        const [p] = await all<
          Array<
            RowDataPacket & {
              leaves_this_year: number;
              remaining_el: number;
              remaining_sl: number;
              remaining_vl: number;
            }
          >
        >(
          "SELECT leaves_this_year,remaining_el,remaining_sl,remaining_vl FROM hr_sheet_profiles WHERE id=?",
          [id],
        );
        const inc = await all<Array<RowDataPacket & { incident_date: string; code: string }>>(
          "SELECT incident_date,code FROM attendance_leave_incidents WHERE profile_id=? AND is_active=1 ORDER BY incident_date",
          [id],
        );
        return {
          year: Number(p!.leaves_this_year),
          el: Number(p!.remaining_el),
          sl: Number(p!.remaining_sl),
          vl: Number(p!.remaining_vl),
          inc: inc.map((i) => `${String(i.incident_date).slice(0, 10)}:${i.code}`),
        };
      };

      try {
        await run(
          `INSERT INTO users (id,name,email,password_hash,role,department,is_super_admin,profile_complete)
           VALUES (?,'DelTest HR',?,'test','requisitioner','HRDO',1,1)`,
          [hrUserId, `delhr.${hrUserId}@lyceumalabang.edu.ph`],
        );
        await run(
          `INSERT INTO attendance_workbook_cycles (id,cycle_type,cycle_label,starts_on,ends_on,created_by)
           VALUES (?,'ACADEMIC_CYCLE',?,'2026-06-01','2027-05-31',?)`,
          [cycleId, `DEL-${cycleId.slice(0, 8)}`, hrUserId],
        );
        await run(
          "INSERT INTO attendance_workbook_registry (id,cycle_id,department_group,created_by) VALUES (?,?,'NON_TEACHING',?)",
          [workbookId, cycleId, hrUserId],
        );
        for (const [id, row, name] of [
          [p1, 8, "DELTEST, ONE"],
          [p2, 9, "DELTEST, TWO"],
        ] as const) {
          await run(
            `INSERT INTO hr_sheet_profiles
             (id,department_group,sheet_row_number,full_name,normalized_full_name,name_key,
              claimed_by_user_id,is_active,cycle_start,cycle_end,remaining_el,remaining_sl,remaining_vl,remaining_bl,synced_at)
             VALUES (?,'NON_TEACHING',?,?,?,?,NULL,1,'2026-06-01','2027-05-31',6,5,5,1,CURRENT_TIMESTAMP(3))`,
            [id, row, name, normalizeAttendanceName(name), sheetNameKey(name)],
          );
        }

        // v1: Both employees share 2026-12-01 (V for p1, S for p2) + p1 has 2026-12-02 V
        const v1 = await register(
          1,
          { "2026-12-01": "V", "2026-12-02": "V" },
          { "2026-12-01": "S" },
        );
        await syncVerifiedWorkbookRecords({
          root: workbooksRoot,
          workbookId,
          versionId: v1,
          operationId: randomUUID(),
          actorId: hrUserId,
          group: "NON_TEACHING",
        });
        expect(await readProfile(p1)).toEqual({
          year: 2,
          el: 6,
          sl: 5,
          vl: 3,
          inc: ["2026-12-01:V", "2026-12-02:V"],
        });

        // v2: Remove 2026-12-02 V from p1 -> VL restored 3 -> 4, incident deactivated!
        const v2 = await register(2, { "2026-12-01": "V" }, { "2026-12-01": "S" });
        await syncVerifiedWorkbookRecords({
          root: workbooksRoot,
          workbookId,
          versionId: v2,
          operationId: randomUUID(),
          actorId: hrUserId,
          group: "NON_TEACHING",
        });
        expect(await readProfile(p1)).toEqual({
          year: 1,
          el: 6,
          sl: 5,
          vl: 4,
          inc: ["2026-12-01:V"],
        });

        // v3: Replace V with S on 2026-12-01 -> VL restored 4 -> 5, SL deducted 5 -> 4
        const v3 = await register(3, { "2026-12-01": "S" }, { "2026-12-01": "S" });
        await syncVerifiedWorkbookRecords({
          root: workbooksRoot,
          workbookId,
          versionId: v3,
          operationId: randomUUID(),
          actorId: hrUserId,
          group: "NON_TEACHING",
        });
        expect(await readProfile(p1)).toEqual({
          year: 1,
          el: 6,
          sl: 4,
          vl: 5,
          inc: ["2026-12-01:S"],
        });

        // v4: Change full-day S to half-day HS -> SL restored 4 -> 4.5, year 0.5
        const v4 = await register(4, { "2026-12-01": "HS" }, { "2026-12-01": "S" });
        const op4 = randomUUID();
        await syncVerifiedWorkbookRecords({
          root: workbooksRoot,
          workbookId,
          versionId: v4,
          operationId: op4,
          actorId: hrUserId,
          group: "NON_TEACHING",
        });
        // Replay same operation -> idempotent
        await syncVerifiedWorkbookRecords({
          root: workbooksRoot,
          workbookId,
          versionId: v4,
          operationId: op4,
          actorId: hrUserId,
          group: "NON_TEACHING",
        });
        expect(await readProfile(p1)).toEqual({
          year: 0.5,
          el: 6,
          sl: 4.5,
          vl: 5,
          inc: ["2026-12-01:HS"],
        });
      } finally {
        await run("DELETE FROM attendance_workbook_sync_audit_events WHERE actor_id=?", [hrUserId]);
        await run("DELETE FROM attendance_leave_incidents WHERE profile_id IN (?)", [[p1, p2]]);
        await run("DELETE FROM hr_sheet_profiles WHERE id IN (?)", [[p1, p2]]);
        await run("DELETE FROM attendance_workbook_versions WHERE workbook_id=?", [workbookId]);
        await run("DELETE FROM attendance_workbook_registry WHERE id=?", [workbookId]);
        await run("DELETE FROM attendance_workbook_cycles WHERE id=?", [cycleId]);
        await run("DELETE FROM attendance_workday_calendars WHERE cycle_start='2026-06-01'");
        await run("DELETE FROM users WHERE id=?", [hrUserId]);
        await rm(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
