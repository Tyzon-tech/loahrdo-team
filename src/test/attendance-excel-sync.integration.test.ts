// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import type { RowDataPacket } from "mysql2/promise";
import { describe, expect, it, vi } from "vitest";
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

const mockSession = {
  userId: "",
  email: "",
  role: "EMPLOYEE" as "EMPLOYEE" | "HRDO_ADMIN",
};

vi.mock("@/server/attendance-auth", () => ({
  requireAttendanceSession: vi.fn(async () => ({
    id: mockSession.userId,
    name: "Phase 7.4 User",
    email: mockSession.email,
    role: mockSession.role,
    isSuperAdmin: mockSession.role === "HRDO_ADMIN",
    mustChangePassword: false,
    needsProfileCompletion: false,
  })),
}));

type FixtureEmployee = {
  row: number;
  name: string;
  entries?: Record<string, string>; // isoDate -> code
  sectionLabel?: boolean;
};

async function buildGeneralizedXlsm(opts: {
  startMonth: number;
  startYear: number;
  selectedMonth: number;
  saturdayIsWorkday: boolean;
  employees: FixtureEmployee[];
}) {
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
  const row3: string[] = [`<c r="A3"><v>${opts.selectedMonth}</v></c>`];
  for (let offset = 0; offset < WORKBOOK_DAILY_COLUMNS; offset++) {
    const iso = workbookOffsetToDate(opts.startMonth, opts.startYear, offset);
    if (!iso) continue;
    const dow = new Date(`${iso}T00:00:00.000Z`).getUTCDay();
    const isWorkday = dow !== 0 && (opts.saturdayIsWorkday || dow !== 6);
    row3.push(`<c r="${columnLetters(offset + 2)}3"><v>${isWorkday ? 1 : 0}</v></c>`);
  }
  const empRows = opts.employees.map((emp) => {
    if (emp.sectionLabel) {
      return `<row r="${emp.row}"><c r="A${emp.row}" t="s"><v>${si(emp.name)}</v></c></row>`;
    }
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
      if (!mapped) throw new Error(`Date ${iso} out of fixture cycle.`);
      cells.push(`<c r="${mapped.column}${emp.row}" t="s"><v>${si(code)}</v></c>`);
      if (code === "S") sCount++;
      else if (code === "V") vCount++;
      else if (code === "E") eCount++;
      else if (code === "HV") hvCount++;
      else if (code === "HS") hsCount++;
      else if (code === "HE") heCount++;
    }
    const yearTotal = sCount + vCount + eCount + (hvCount + hsCount + heCount) / 2;
    const calc: Record<string, number> = {
      NJ: yearTotal,
      NK: yearTotal,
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
    for (const [col, val] of Object.entries(calc)) {
      cells.push(`<c r="${col}${emp.row}"><v>${val}</v></c>`);
    }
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

describe("Phase 7.4 generalized Excel-only synchronization (isolated)", () => {
  it.runIf(runIsolated)(
    "synchronizes both directions across BASIC_ED, COLLEGE, and NON_TEACHING with rollover, leap year, half-day, multi-day, and guard checks",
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

      const { all, run } = await import("@/server/db");
      const { syncVerifiedWorkbookRecords } =
        await import("@/server/attendance-workbook-record-sync");
      const { applyVerifiedExcelLeaveWriteBack, planVerifiedExcelLeaveWriteBack } =
        await import("@/server/attendance-excel-sync");
      const { getAttendanceAdmin, getMyAttendance } = await import("@/server/attendance");

      const workbooksRoot = path.join(root!, "workbooks");
      const hrUserId = randomUUID();
      const basicUserId = randomUUID();
      const cycle2026 = randomUUID();
      const cycle2027 = randomUUID();
      const createdDirs: string[] = [];
      const createdWorkbookIds: string[] = [];
      const createdProfileIds: string[] = [];
      const createdRequestIds: string[] = [];

      const registerVersion = async (
        cycleId: string,
        group: StaffGroup,
        bytes: Buffer,
        existingWorkbookId?: string,
        versionNumber = 1,
      ) => {
        const workbookId = existingWorkbookId ?? randomUUID();
        const versionId = randomUUID();
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const dir = path.join(workbooksRoot, "registered", cycleId, workbookId);
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, `${versionId}.xlsm`), bytes);
        if (!existingWorkbookId) {
          createdDirs.push(dir);
          createdWorkbookIds.push(workbookId);
          await run(
            "INSERT INTO attendance_workbook_registry (id,cycle_id,department_group,created_by) VALUES (?,?,?,?)",
            [workbookId, cycleId, group, hrUserId],
          );
        }
        await run(
          `INSERT INTO attendance_workbook_versions
           (id,workbook_id,version_number,original_filename,sha256,byte_size,created_by)
           VALUES (?,?,?,?,?,?,?)`,
          [
            versionId,
            workbookId,
            versionNumber,
            `${group}-v${versionNumber}.xlsm`,
            sha256,
            bytes.length,
            hrUserId,
          ],
        );
        return { workbookId, versionId, sha256 };
      };

      const insertProfile = async (
        group: StaffGroup,
        row: number,
        name: string,
        cycleStart: string,
        cycleEnd: string,
        claimedUserId: string | null,
      ) => {
        const id = randomUUID();
        createdProfileIds.push(id);
        await run(
          `INSERT INTO hr_sheet_profiles
           (id,department_group,sheet_row_number,full_name,normalized_full_name,name_key,
            claimed_by_user_id,is_active,cycle_start,cycle_end,remaining_el,remaining_sl,remaining_vl,remaining_bl,synced_at)
           VALUES (?,?,?,?,?,?,?,1,?,?,6,5,5,1,CURRENT_TIMESTAMP(3))`,
          [
            id,
            group,
            row,
            name,
            normalizeAttendanceName(name),
            sheetNameKey(name),
            claimedUserId,
            cycleStart,
            cycleEnd,
          ],
        );
        return id;
      };

      const insertApprovedLeave = async (
        profileId: string,
        userId: string,
        code: string,
        dates: string[],
      ) => {
        const id = randomUUID();
        createdRequestIds.push(id);
        await run(
          `INSERT INTO leave_requests
           (id,employee_id,profile_id,employee_name,department,code,reason,dates,employee_signature,
            recommender_id,recommender_name,president_required,note,status,credited,hr_id,sync_status)
           VALUES (?,?,?,?,?,?,?,?,'data:image/png;base64,test',?,'Phase74 Head',0,'','approved',1,?,'excel_pending')`,
          [
            id,
            userId,
            profileId,
            "Phase 7.4 Employee",
            "Isolated Acceptance",
            code,
            "Phase 7.4 isolated acceptance",
            JSON.stringify(dates),
            hrUserId,
            hrUserId,
          ],
        );
        return id;
      };

      try {
        await run(
          `INSERT INTO users (id,name,email,password_hash,role,department,is_super_admin,profile_complete)
           VALUES (?,'Phase74 HR',?,'test','requisitioner','HRDO',1,1),
                  (?,'P74, BASICED ONE',?,'test','requisitioner','Basic Ed',0,1)`,
          [
            hrUserId,
            `hr.${hrUserId}@lyceumalabang.edu.ph`,
            basicUserId,
            `emp.${basicUserId}@lyceumalabang.edu.ph`,
          ],
        );
        await run(
          `INSERT INTO attendance_workbook_cycles (id,cycle_type,cycle_label,starts_on,ends_on,created_by)
           VALUES (?,'ACADEMIC_CYCLE',?,'2026-06-01','2027-05-31',?),
                  (?,'ACADEMIC_CYCLE',?,'2027-06-01','2028-05-31',?)`,
          [
            cycle2026,
            `P74-2026-${cycle2026.slice(0, 6)}`,
            hrUserId,
            cycle2027,
            `P74-2027-${cycle2027.slice(0, 6)}`,
            hrUserId,
          ],
        );

        // Profiles across all 3 classifications on STAFF row 8 (BASIC_ED claimed, COLLEGE & NON_TEACHING accountless)
        const basicProfile = await insertProfile(
          "BASIC_ED",
          8,
          "P74, BASICED ONE",
          "2026-06-01",
          "2027-05-31",
          basicUserId,
        );
        const collegeProfile = await insertProfile(
          "COLLEGE",
          8,
          "P74, COLLEGE TWO",
          "2027-06-01",
          "2028-05-31",
          null,
        );
        const ntProfile = await insertProfile(
          "NON_TEACHING",
          8,
          "P74, NONTEACH THREE",
          "2026-06-01",
          "2027-05-31",
          null,
        );

        // 1) BASIC_ED: Manual Excel edit (academic rollover 2026-07-31 S + 2027-01-04 HV + RESIGNED section label) -> MySQL
        const basicEntries: Record<string, string> = { "2026-07-31": "S", "2027-01-04": "HV" };
        const basicV1 = await registerVersion(
          cycle2026,
          "BASIC_ED",
          await buildGeneralizedXlsm({
            startMonth: 6,
            startYear: 2026,
            selectedMonth: 8, // Jan 2027
            saturdayIsWorkday: false,
            employees: [
              { row: 8, name: "P74, BASICED ONE", entries: basicEntries },
              { row: 20, name: "RESIGNED", sectionLabel: true },
            ],
          }),
        );
        const basicManualSync = await syncVerifiedWorkbookRecords({
          root: workbooksRoot,
          workbookId: basicV1.workbookId,
          versionId: basicV1.versionId,
          operationId: randomUUID(),
          actorId: hrUserId,
          group: "BASIC_ED",
        });
        expect(basicManualSync.selectedMonthIso).toBe("2027-01");
        expect(basicManualSync.sectionLabels).toEqual([{ row: 20, label: "RESIGNED" }]);
        expect(basicManualSync.employeesSynced).toBe(1);

        // 2) BASIC_ED: Approved online multi-day V (2027-01-05, 2027-01-06) -> Excel v2 -> MySQL
        const basicLeaveId = await insertApprovedLeave(basicProfile, basicUserId, "V", [
          "2027-01-05",
          "2027-01-06",
        ]);
        const basicWriteBack = await applyVerifiedExcelLeaveWriteBack({
          requestId: basicLeaveId,
          root: workbooksRoot,
          actorId: hrUserId,
          workbookId: basicV1.workbookId,
          writeWorkbook: async (_base, plan) => {
            const next = { ...basicEntries };
            for (const edit of plan.edits) next[edit.date] = edit.code;
            return buildGeneralizedXlsm({
              startMonth: 6,
              startYear: 2026,
              selectedMonth: 8,
              saturdayIsWorkday: false,
              employees: [
                { row: 8, name: "P74, BASICED ONE", entries: next },
                { row: 20, name: "RESIGNED", sectionLabel: true },
              ],
            });
          },
        });
        expect(basicWriteBack.versionNumber).toBe(2);

        // 3) COLLEGE: Future leap-year cycle (2027-06-01..2028-05-31), approved leave on leap day 2028-02-29
        const collegeV1 = await registerVersion(
          cycle2027,
          "COLLEGE",
          await buildGeneralizedXlsm({
            startMonth: 6,
            startYear: 2027,
            selectedMonth: 9,
            saturdayIsWorkday: true,
            employees: [{ row: 8, name: "P74, COLLEGE TWO" }],
          }),
        );
        const collegeLeaveId = await insertApprovedLeave(collegeProfile, hrUserId, "S", [
          "2028-02-29",
        ]);
        const collegeWriteBack = await applyVerifiedExcelLeaveWriteBack({
          requestId: collegeLeaveId,
          root: workbooksRoot,
          actorId: hrUserId,
          workbookId: collegeV1.workbookId,
          writeWorkbook: async (_base, plan) => {
            const next: Record<string, string> = {};
            for (const edit of plan.edits) next[edit.date] = edit.code;
            return buildGeneralizedXlsm({
              startMonth: 6,
              startYear: 2027,
              selectedMonth: 9,
              saturdayIsWorkday: true,
              employees: [{ row: 8, name: "P74, COLLEGE TWO", entries: next }],
            });
          },
        });
        expect(collegeWriteBack.plan.edits[0]?.date).toBe("2028-02-29");

        // 4) NON_TEACHING: Half-day Emergency Leave (HE = 0.5) on Saturday workday 2026-08-01
        const ntV1 = await registerVersion(
          cycle2026,
          "NON_TEACHING",
          await buildGeneralizedXlsm({
            startMonth: 6,
            startYear: 2026,
            selectedMonth: 3,
            saturdayIsWorkday: true,
            employees: [{ row: 8, name: "P74, NONTEACH THREE" }],
          }),
        );
        const ntLeaveId = await insertApprovedLeave(ntProfile, hrUserId, "HE", ["2026-08-01"]);
        await applyVerifiedExcelLeaveWriteBack({
          requestId: ntLeaveId,
          root: workbooksRoot,
          actorId: hrUserId,
          workbookId: ntV1.workbookId,
          writeWorkbook: async (_base, plan) => {
            const next: Record<string, string> = {};
            for (const edit of plan.edits) next[edit.date] = edit.code;
            return buildGeneralizedXlsm({
              startMonth: 6,
              startYear: 2026,
              selectedMonth: 3,
              saturdayIsWorkday: true,
              employees: [{ row: 8, name: "P74, NONTEACH THREE", entries: next }],
            });
          },
        });

        // 5) Incorrect mapping rejection (wrong row in DB vs registered workbook)
        const badProfile = await insertProfile(
          "NON_TEACHING",
          15,
          "P74, WRONG ROW",
          "2026-06-01",
          "2027-05-31",
          null,
        );
        const badLeaveId = await insertApprovedLeave(badProfile, hrUserId, "V", ["2026-08-03"]);
        await expect(
          planVerifiedExcelLeaveWriteBack({
            requestId: badLeaveId,
            root: workbooksRoot,
            workbookId: ntV1.workbookId,
          }),
        ).rejects.toThrow(/STAFF row 15 has no employee/);

        // 6) Verify actual HR Dashboard and Employee Portal reads
        mockSession.userId = hrUserId;
        mockSession.email = `hr.${hrUserId}@lyceumalabang.edu.ph`;
        mockSession.role = "HRDO_ADMIN";
        const admin = await getAttendanceAdmin();
        const dashBasic = admin.employees.find((e) => e.id === basicProfile);
        expect(dashBasic?.departmentGroup).toBe("BASIC_ED");
        expect(dashBasic?.remainingSl).toBe(4);
        expect(dashBasic?.remainingVl).toBe(2.5);
        expect(dashBasic?.remainingBl).toBe(1); // preserved, never overwritten with 0
        expect(dashBasic?.incidents).toHaveLength(4);

        const dashCollege = admin.employees.find((e) => e.id === collegeProfile);
        expect(dashCollege?.departmentGroup).toBe("COLLEGE");
        expect(dashCollege?.remainingSl).toBe(4);
        expect(dashCollege?.incidents.map((i) => i.date)).toEqual(["2028-02-29"]);

        const dashNt = admin.employees.find((e) => e.id === ntProfile);
        expect(dashNt?.departmentGroup).toBe("NON_TEACHING");
        expect(dashNt?.remainingEl).toBe(5.5);

        mockSession.userId = basicUserId;
        mockSession.email = `emp.${basicUserId}@lyceumalabang.edu.ph`;
        mockSession.role = "EMPLOYEE";
        const portal = await getMyAttendance();
        expect(portal.profile?.departmentGroup).toBe("BASIC_ED");
        expect(portal.profile?.remainingVl).toBe(2.5);
        expect(portal.profile?.remainingSl).toBe(4);
        expect(portal.profile?.remainingBl).toBe(1);

        const [syncedCount] = await all<Array<RowDataPacket & { n: number }>>(
          "SELECT COUNT(*) AS n FROM leave_requests WHERE id IN (?) AND sync_status='excel_synced'",
          [[basicLeaveId, collegeLeaveId, ntLeaveId]],
        );
        expect(Number(syncedCount?.n)).toBe(3);
      } finally {
        if (createdRequestIds.length) {
          await run("DELETE FROM leave_requests WHERE id IN (?)", [createdRequestIds]);
        }
        await run("DELETE FROM attendance_workbook_sync_audit_events WHERE actor_id=?", [hrUserId]);
        if (createdProfileIds.length) {
          await run("DELETE FROM attendance_leave_incidents WHERE profile_id IN (?)", [
            createdProfileIds,
          ]);
          await run("DELETE FROM hr_sheet_profiles WHERE id IN (?)", [createdProfileIds]);
        }
        if (createdWorkbookIds.length) {
          await run("DELETE FROM attendance_workbook_versions WHERE workbook_id IN (?)", [
            createdWorkbookIds,
          ]);
          await run("DELETE FROM attendance_workbook_registry WHERE id IN (?)", [
            createdWorkbookIds,
          ]);
        }
        await run("DELETE FROM attendance_workbook_cycles WHERE id IN (?)", [
          [cycle2026, cycle2027],
        ]);
        await run(
          "DELETE FROM attendance_workday_calendars WHERE cycle_start IN ('2026-06-01','2027-06-01')",
        );
        await run("DELETE FROM users WHERE id IN (?)", [[hrUserId, basicUserId]]);
        for (const dir of createdDirs) await rm(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
