// @vitest-environment node
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
import type { StaffGroup } from "@/lib/late-absences";

const root = process.env["LOA_PHASE6_ACCEPTANCE_ROOT"];
const runIsolated = Boolean(root && process.env["LOA_RUN_PHASE7_ISOLATED"] === "1");

async function buildXlsm(opts: {
  startMonth: number;
  startYear: number;
  saturdayIsWorkday: boolean;
  employees: Array<{ row: number; name: string; entries?: Record<string, string> }>;
}) {
  const zip = new JSZip();
  zip.file("xl/vbaProject.bin", Buffer.from("synthetic-vba"));
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/></Types>`,
  );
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
  const row3: string[] = [`<c r="A3"><v>1</v></c>`];
  for (let offset = 0; offset < WORKBOOK_DAILY_COLUMNS; offset++) {
    const iso = workbookOffsetToDate(opts.startMonth, opts.startYear, offset);
    if (!iso) continue;
    const dow = new Date(`${iso}T00:00:00.000Z`).getUTCDay();
    const isWorkday = dow !== 0 && (opts.saturdayIsWorkday || dow !== 6);
    row3.push(`<c r="${columnLetters(offset + 2)}3"><v>${isWorkday ? 1 : 0}</v></c>`);
  }
  const empRows = opts.employees.map((emp) => {
    const entries = emp.entries ?? {};
    const cells: string[] = [`<c r="A${emp.row}" t="s"><v>${si(emp.name)}</v></c>`];
    let sCount = 0,
      vCount = 0,
      eCount = 0,
      hvCount = 0,
      hsCount = 0,
      heCount = 0;
    for (const [iso, code] of Object.entries(entries)) {
      const mapped = workbookDateToColumn(opts.startMonth, opts.startYear, iso);
      if (!mapped) throw new Error(`Date ${iso} out of cycle`);
      cells.push(`<c r="${mapped.column}${emp.row}" t="s"><v>${si(code)}</v></c>`);
      if (code === "S") sCount++;
      else if (code === "V") vCount++;
      else if (code === "E") eCount++;
      else if (code === "HV") hvCount++;
      else if (code === "HS") hsCount++;
      else if (code === "HE") heCount++;
    }
    const total = sCount + vCount + eCount + (hvCount + hsCount + heCount) / 2;
    const calc: Record<string, number> = {
      NJ: total,
      NK: total,
      NL: sCount,
      NM: vCount,
      NN: 0,
      NO: 0,
      NP: 0,
      NQ: eCount,
      NR: 0,
      NS: 0,
      NT: hvCount,
      NU: hsCount,
      NV: heCount,
      NW: Math.max(6 - (eCount + heCount / 2), 0),
      NX: Math.max(5 - (sCount + hsCount / 2), 0),
      NY: Math.max(5 - (vCount + hvCount / 2), 0),
    };
    for (const [col, val] of Object.entries(calc))
      cells.push(`<c r="${col}${emp.row}"><v>${val}</v></c>`);
    return `<row r="${emp.row}">${cells.join("")}</row>`;
  });
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>${opts.startMonth}</v></c></row><row r="2"><c r="A2"><v>${opts.startYear}</v></c></row><row r="3">${row3.join("")}</row>${empRows.join("")}</sheetData></worksheet>`,
  );
  zip.file(
    "xl/sharedStrings.xml",
    `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${strings.map((s) => `<si><t>${s}</t></si>`).join("")}</sst>`,
  );
  return Buffer.from(await zip.generateAsync({ type: "nodebuffer" }));
}

describe("Phase 7.5 entry-point integration, cleanup guard & interruption recovery (isolated)", () => {
  it.runIf(runIsolated)(
    "connects desktop connector upload, HR approval routing, recovery sweep, cleanup guard, and mid-write orphan recovery",
    async () => {
      const state = JSON.parse(
        (await readFile(path.join(root!, "isolated-db.json"), "utf8")).replace(/^\uFEFF/, ""),
      ) as { host: string; port: number; user: string; password: string; database: string };
      expect(state.database).toBe("loa_attendance_test_ac0836fd7f4cd77d");
      process.env["DB_HOST"] = state.host;
      process.env["DB_PORT"] = String(state.port);
      process.env["DB_USER"] = state.user;
      process.env["DB_PASSWORD"] = state.password;
      process.env["DB_NAME"] = state.database;
      process.env["ATTENDANCE_WORKBOOK_DIR"] = path.join(root!, "workbooks");
      process.env["LOA_EXCEL_GENERALIZED_ISOLATED"] = "1";

      const { all, run, withTransaction } = await import("@/server/db");
      const { safeRemoveUnregisteredWorkbookFile, syncAttendanceWorkbookConnector } =
        await import("@/server/attendance-workbook-registry");
      const {
        processIsolatedLeaveWriteBack,
        routeIsolatedLeaveApproval,
        runIsolatedLeaveWriteBackSweep,
        setGeneralizedLeaveWriterForTest,
      } = await import("@/server/attendance-leave-writeback");

      const workbooksRoot = path.join(root!, "workbooks");
      const hrUserId = randomUUID();
      const cycle2026 = randomUUID();
      const cycle2027 = randomUUID();
      const createdCycleIds: string[] = [cycle2026, cycle2027];
      const createdDirs: string[] = [];
      const createdWorkbookIds: string[] = [];
      const createdConnectorIds: string[] = [];
      const createdProfileIds: string[] = [];
      const createdRequestIds: string[] = [];
      const createdOrphanFiles: string[] = [];

      const registerFixture = async (cycleId: string, group: StaffGroup, bytes: Buffer) => {
        const workbookId = randomUUID();
        const versionId = randomUUID();
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const dir = path.join(workbooksRoot, "registered", cycleId, workbookId);
        await mkdir(dir, { recursive: true });
        const filePath = path.join(dir, `${versionId}.xlsm`);
        await writeFile(filePath, bytes);
        createdDirs.push(dir);
        createdWorkbookIds.push(workbookId);
        await run(
          "INSERT INTO attendance_workbook_registry (id,cycle_id,department_group,created_by) VALUES (?,?,?,?)",
          [workbookId, cycleId, group, hrUserId],
        );
        await run(
          `INSERT INTO attendance_workbook_versions
           (id,workbook_id,version_number,original_filename,sha256,byte_size,created_by)
           VALUES (?,?,?,?,?,?,?)`,
          [versionId, workbookId, 1, `${group}-v1.xlsm`, sha256, bytes.length, hrUserId],
        );
        return { workbookId, versionId, sha256, filePath };
      };

      const insertProfile = async (
        group: StaffGroup,
        row: number,
        name: string,
        cycleStart: string,
        cycleEnd: string,
      ) => {
        const id = randomUUID();
        createdProfileIds.push(id);
        await run(
          `INSERT INTO hr_sheet_profiles
           (id,department_group,sheet_row_number,full_name,normalized_full_name,name_key,
            claimed_by_user_id,is_active,cycle_start,cycle_end,remaining_el,remaining_sl,remaining_vl,remaining_bl,synced_at)
           VALUES (?,?,?,?,?,?,NULL,1,?,?,6,5,5,1,CURRENT_TIMESTAMP(3))`,
          [
            id,
            group,
            row,
            name,
            normalizeAttendanceName(name),
            sheetNameKey(name),
            cycleStart,
            cycleEnd,
          ],
        );
        return id;
      };

      try {
        await run(
          `INSERT INTO users (id,name,email,password_hash,role,department,is_super_admin,profile_complete)
           VALUES (?,'Phase75 HR',?,'test','requisitioner','HRDO',1,1)`,
          [hrUserId, `hr.${hrUserId}@lyceumalabang.edu.ph`],
        );
        await run(
          `INSERT INTO attendance_workbook_cycles (id,cycle_type,cycle_label,starts_on,ends_on,created_by)
           VALUES (?,'ACADEMIC_CYCLE',?,'2026-06-01','2027-05-31',?),
                  (?,'ACADEMIC_CYCLE',?,'2027-06-01','2028-05-31',?)`,
          [
            cycle2026,
            `P75-2026-${cycle2026.slice(0, 6)}`,
            hrUserId,
            cycle2027,
            `P75-2027-${cycle2027.slice(0, 6)}`,
            hrUserId,
          ],
        );

        const basicProfile = await insertProfile(
          "BASIC_ED",
          8,
          "P75, BASICED CONN",
          "2026-06-01",
          "2027-05-31",
        );
        const collegeProfile = await insertProfile(
          "COLLEGE",
          8,
          "P75, COLLEGE LEAP",
          "2027-06-01",
          "2028-05-31",
        );
        const ntProfile = await insertProfile(
          "NON_TEACHING",
          9,
          "P75, NONTEACH HALF",
          "2026-06-01",
          "2027-05-31",
        );

        // 1. Desktop connector upload entry point (syncAttendanceWorkbookConnector) -> auto MySQL sync
        const basicV1Bytes = await buildXlsm({
          startMonth: 6,
          startYear: 2026,
          saturdayIsWorkday: false,
          employees: [{ row: 8, name: "P75, BASICED CONN" }],
        });
        const basicV1 = await registerFixture(cycle2026, "BASIC_ED", basicV1Bytes);
        const connectorId = randomUUID();
        const rawToken = randomBytes(32).toString("base64url");
        createdConnectorIds.push(connectorId);
        await run(
          `INSERT INTO attendance_workbook_connectors (id,workbook_id,token_hash,created_by,workstation_name)
           VALUES (?,?,?,?,?)`,
          [
            connectorId,
            basicV1.workbookId,
            createHash("sha256").update(rawToken).digest("hex"),
            hrUserId,
            "Phase75 Desktop",
          ],
        );
        const basicV2Bytes = await buildXlsm({
          startMonth: 6,
          startYear: 2026,
          saturdayIsWorkday: false,
          employees: [{ row: 8, name: "P75, BASICED CONN", entries: { "2026-07-31": "S" } }],
        });
        const uploaded = await syncAttendanceWorkbookConnector(rawToken, {
          operationId: randomUUID(),
          baseVersionId: basicV1.versionId,
          fileBase64: basicV2Bytes.toString("base64"),
        });
        expect(uploaded.status).toBe("WORKBOOK_SYNCED");
        expect(uploaded.recordSync.status).toBe("APPLIED");
        const [basicAfter] = await all<Array<RowDataPacket & { remaining_sl: number }>>(
          "SELECT remaining_sl FROM hr_sheet_profiles WHERE id=?",
          [basicProfile],
        );
        expect(Number(basicAfter?.remaining_sl)).toBe(4);

        // 2. Registered-file cleanup guard never deletes committed version file, but cleans uncommitted temp file
        const deletedCommitted = await safeRemoveUnregisteredWorkbookFile(
          basicV1.filePath,
          basicV1.versionId,
        );
        expect(deletedCommitted).toBe(false);
        await expect(access(basicV1.filePath)).resolves.toBeUndefined();
        const uncommittedFile = path.join(path.dirname(basicV1.filePath), `${randomUUID()}.xlsm`);
        await writeFile(uncommittedFile, Buffer.from("uncommitted"));
        const deletedUncommitted = await safeRemoveUnregisteredWorkbookFile(
          uncommittedFile,
          randomUUID(),
        );
        expect(deletedUncommitted).toBe(true);
        await expect(access(uncommittedFile)).rejects.toThrow();

        // 3. Actual HR approval routing (routeIsolatedLeaveApproval) + recovery sweep across COLLEGE & NON_TEACHING
        await registerFixture(
          cycle2027,
          "COLLEGE",
          await buildXlsm({
            startMonth: 6,
            startYear: 2027,
            saturdayIsWorkday: true,
            employees: [{ row: 8, name: "P75, COLLEGE LEAP" }],
          }),
        );
        await registerFixture(
          cycle2026,
          "NON_TEACHING",
          await buildXlsm({
            startMonth: 6,
            startYear: 2026,
            saturdayIsWorkday: true,
            employees: [{ row: 9, name: "P75, NONTEACH HALF" }],
          }),
        );

        setGeneralizedLeaveWriterForTest(async (_base, plan) => {
          const entries: Record<string, string> = {};
          for (const edit of plan.edits) entries[edit.date] = edit.code;
          return buildXlsm({
            startMonth: 6,
            startYear: Number(plan.cycleStart.slice(0, 4)),
            saturdayIsWorkday: plan.group !== "BASIC_ED",
            employees: [{ row: plan.row, name: plan.fullName, entries }],
          });
        });

        const collegeReqId = randomUUID();
        const ntReqId = randomUUID();
        createdRequestIds.push(collegeReqId, ntReqId);
        for (const req of [
          { id: collegeReqId, profileId: collegeProfile, code: "S", dates: ["2028-02-29"] },
          { id: ntReqId, profileId: ntProfile, code: "HE", dates: ["2026-08-01"] },
        ]) {
          await run(
            `INSERT INTO leave_requests
             (id,employee_id,profile_id,employee_name,department,code,reason,dates,employee_signature,
              recommender_id,recommender_name,president_required,note,status,credited,hr_id,sync_status)
             VALUES (?,?,?,?,?,?,?,?,'data:image/png;base64,test',?,'Head',0,'','approved',1,?,'excel_pending')`,
            [
              req.id,
              hrUserId,
              req.profileId,
              "Phase75 Emp",
              "Isolated",
              req.code,
              "Phase75 test",
              JSON.stringify(req.dates),
              hrUserId,
              hrUserId,
            ],
          );
          const routed = await withTransaction((db) => routeIsolatedLeaveApproval(req.id, db));
          expect(routed).toBe(true);
        }

        await runIsolatedLeaveWriteBackSweep();
        const syncedRows = await all<Array<RowDataPacket & { id: string; sync_status: string }>>(
          "SELECT id,sync_status FROM leave_requests WHERE id IN (?)",
          [[collegeReqId, ntReqId]],
        );
        expect(syncedRows.every((r) => r.sync_status === "excel_synced")).toBe(true);
        const [ntAfter] = await all<Array<RowDataPacket & { remaining_el: number }>>(
          "SELECT remaining_el FROM hr_sheet_profiles WHERE id=?",
          [ntProfile],
        );
        expect(Number(ntAfter?.remaining_el)).toBe(5.5);

        // 4. Mid-native-write interruption recovery (orphan output without receipt -> preserved + excel_conflict)
        delete process.env["LOA_EXCEL_GENERALIZED_ISOLATED"];
        const synthCycleId = randomUUID();
        createdCycleIds.push(synthCycleId);
        const synthWbId = randomUUID();
        const synthVerId = randomUUID();
        const synthProfileId = randomUUID();
        const orphanReqId = randomUUID();
        createdProfileIds.push(synthProfileId);
        createdWorkbookIds.push(synthWbId);
        createdRequestIds.push(orphanReqId);
        const fixtureBytes = await readFile(
          path.join(root!, "phase5-test", "fixtures", "records-v1.xlsm"),
        );
        const fixtureSha = createHash("sha256").update(fixtureBytes).digest("hex");
        const synthDir = path.join(workbooksRoot, "registered", synthCycleId, synthWbId);
        await mkdir(synthDir, { recursive: true });
        createdDirs.push(synthDir);
        await writeFile(path.join(synthDir, `${synthVerId}.xlsm`), fixtureBytes);
        await run(
          `INSERT INTO attendance_workbook_cycles (id,cycle_type,cycle_label,starts_on,ends_on,created_by)
           VALUES (?,'CALENDAR_YEAR','PHASE6_SYNTHETIC_2026','2026-01-01','2026-12-31',?)`,
          [synthCycleId, hrUserId],
        );
        await run(
          "INSERT INTO attendance_workbook_registry (id,cycle_id,department_group,created_by) VALUES (?,?,'NON_TEACHING',?)",
          [synthWbId, synthCycleId, hrUserId],
        );
        await run(
          `INSERT INTO attendance_workbook_versions (id,workbook_id,version_number,original_filename,sha256,byte_size,created_by)
           VALUES (?,?,1,'records-v1.xlsm',?,?,?)`,
          [synthVerId, synthWbId, fixtureSha, fixtureBytes.length, hrUserId],
        );
        await run(
          `INSERT INTO hr_sheet_profiles
           (id,department_group,sheet_row_number,full_name,normalized_full_name,name_key,
            claimed_by_user_id,is_active,cycle_start,cycle_end,remaining_el,remaining_sl,remaining_vl,remaining_bl,synced_at)
           VALUES (?,'NON_TEACHING',8,'PHASE5TEST, EMPLOYEE','PHASE5TEST EMPLOYEE','phase5test employee',NULL,1,'2026-01-01','2026-12-31',6,4,4,1,CURRENT_TIMESTAMP(3))`,
          [synthProfileId],
        );
        await run(
          `INSERT INTO leave_requests
           (id,employee_id,profile_id,employee_name,department,code,reason,dates,employee_signature,
            recommender_id,recommender_name,president_required,note,status,credited,hr_id,sync_status)
           VALUES (?,?,?,'PHASE5TEST, EMPLOYEE','Test','V','Orphan test','["2026-02-02"]','data:image/png;base64,test',?,'Head',0,'','approved',1,?,'excel_pending')`,
          [orphanReqId, hrUserId, synthProfileId, hrUserId, hrUserId],
        );
        const orphanPath = path.join(root!, "phase6-test", `${orphanReqId}.xlsm`);
        await mkdir(path.dirname(orphanPath), { recursive: true });
        await writeFile(orphanPath, Buffer.from("partial-interrupted-native-write"));
        createdOrphanFiles.push(orphanPath);

        const orphanResult = await processIsolatedLeaveWriteBack(orphanReqId);
        expect(orphanResult).toMatchObject({ status: "FAILED" });
        // Orphan file preserved untouched and request permanently marked excel_conflict
        expect(await readFile(orphanPath, "utf8")).toBe("partial-interrupted-native-write");
        const [orphanStatus] = await all<
          Array<
            RowDataPacket & {
              sync_status: string;
              sync_permanent: number;
              sync_error: string | null;
            }
          >
        >("SELECT sync_status,sync_permanent,sync_error FROM leave_requests WHERE id=?", [
          orphanReqId,
        ]);
        expect(orphanStatus?.sync_status).toBe("excel_conflict");
        expect(Number(orphanStatus?.sync_permanent)).toBe(1);
        expect(orphanStatus?.sync_error).toContain("manual recovery is required");
      } finally {
        setGeneralizedLeaveWriterForTest(null);
        delete process.env["LOA_EXCEL_GENERALIZED_ISOLATED"];
        for (const f of createdOrphanFiles) await rm(f, { force: true });
        if (createdRequestIds.length) {
          await run("DELETE FROM leave_requests WHERE id IN (?)", [createdRequestIds]);
        }
        await run("DELETE FROM attendance_workbook_sync_audit_events WHERE actor_id=?", [hrUserId]);
        if (createdConnectorIds.length) {
          await run(
            "DELETE FROM attendance_workbook_connector_operations WHERE connector_id IN (?)",
            [createdConnectorIds],
          );
          await run("DELETE FROM attendance_workbook_connectors WHERE id IN (?)", [
            createdConnectorIds,
          ]);
        }
        if (createdWorkbookIds.length) {
          await run("DELETE FROM attendance_workbook_leases WHERE workbook_id IN (?)", [
            createdWorkbookIds,
          ]);
          await run("DELETE FROM attendance_workbook_versions WHERE workbook_id IN (?)", [
            createdWorkbookIds,
          ]);
          await run("DELETE FROM attendance_workbook_registry WHERE id IN (?)", [
            createdWorkbookIds,
          ]);
        }
        await run("DELETE FROM attendance_workbook_cycles WHERE id IN (?)", [createdCycleIds]);
        if (createdProfileIds.length) {
          await run("DELETE FROM attendance_leave_incidents WHERE profile_id IN (?)", [
            createdProfileIds,
          ]);
          await run("DELETE FROM hr_sheet_profiles WHERE id IN (?)", [createdProfileIds]);
        }
        await run(
          "DELETE FROM attendance_workday_calendars WHERE cycle_start IN ('2026-06-01','2027-06-01')",
        );
        await run("DELETE FROM users WHERE id=?", [hrUserId]);
        for (const dir of createdDirs) await rm(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
