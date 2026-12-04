// @vitest-environment node
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";
import { normalizeAttendanceName, sheetNameKey } from "@/lib/attendance";
import {
  WORKBOOK_DAILY_COLUMNS,
  columnLetters,
  manilaTodayIso,
  workbookDateToColumn,
  workbookOffsetToDate,
} from "@/lib/attendance-workbook-calendar";
import { workbookOriginSchema } from "@/lib/attendance-workbook-launch";
import type { StaffGroup } from "@/lib/late-absences";

const root = process.env["LOA_PHASE6_ACCEPTANCE_ROOT"];
const runIsolated = Boolean(root && process.env["LOA_RUN_PHASE8_ISOLATED"] === "1");

const mockSession = {
  userId: "",
  email: "",
  role: "HRDO_ADMIN" as "EMPLOYEE" | "HRDO_ADMIN",
};

vi.mock("@/server/attendance-auth", () => ({
  requireAttendanceSession: vi.fn(async () => ({
    id: mockSession.userId,
    name: "Phase 8 User",
    email: mockSession.email,
    role: mockSession.role,
    isSuperAdmin: mockSession.role === "HRDO_ADMIN",
    mustChangePassword: false,
    needsProfileCompletion: false,
  })),
}));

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

describe("Phase 8 final system & remote access acceptance (isolated)", () => {
  it("validates HTTPS remote origin and Asia/Manila institutional date consistency across timezones", () => {
    expect(workbookOriginSchema.parse("https://hr-isolated.example.edu.ph")).toBe(
      "https://hr-isolated.example.edu.ph",
    );
    // 2026-12-03T16:30:00Z is already 2026-12-04 00:30 in Asia/Manila (UTC+8)
    expect(manilaTodayIso(new Date("2026-12-03T16:30:00.000Z"))).toBe("2026-12-04");
    expect(manilaTodayIso(new Date("2026-12-03T15:59:59.000Z"))).toBe("2026-12-03");
  });

  it.runIf(runIsolated)(
    "proves multi-group classification accuracy, bidirectional sync, lease contention, and portal/dashboard reads across BASIC_ED, COLLEGE, and NON_TEACHING",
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

      const { run, withTransaction } = await import("@/server/db");
      const { applyHrEmployeeMappingAction } = await import("@/server/attendance-employee-mapping");
      const {
        downloadAttendanceWorkbookConnectorVersion,
        manageAttendanceWorkbookLease,
        syncAttendanceWorkbookConnector,
      } = await import("@/server/attendance-workbook-registry");
      const {
        routeIsolatedLeaveApproval,
        runIsolatedLeaveWriteBackSweep,
        setGeneralizedLeaveWriterForTest,
      } = await import("@/server/attendance-leave-writeback");
      const { getAttendanceAdmin, getMyAttendance } = await import("@/server/attendance");

      const workbooksRoot = path.join(root!, "workbooks");
      const hrUserId = randomUUID();
      const basicUserId = randomUUID();
      const cycle2026 = randomUUID();
      const cycle2027 = randomUUID();
      const createdDirs: string[] = [];
      const createdWorkbookIds: string[] = [];
      const createdConnectorIds: string[] = [];
      const createdProfileIds: string[] = [];
      const createdRequestIds: string[] = [];

      const registerBook = async (cycleId: string, group: StaffGroup, bytes: Buffer) => {
        const workbookId = randomUUID();
        const versionId = randomUUID();
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const dir = path.join(workbooksRoot, "registered", cycleId, workbookId);
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, `${versionId}.xlsm`), bytes);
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
          [versionId, workbookId, 1, `${group}-p8-v1.xlsm`, sha256, bytes.length, hrUserId],
        );
        return { workbookId, versionId, sha256 };
      };

      const issueConnector = async (workbookId: string, workstation: string) => {
        const id = randomUUID();
        const token = randomBytes(32).toString("base64url");
        createdConnectorIds.push(id);
        await run(
          `INSERT INTO attendance_workbook_connectors (id,workbook_id,token_hash,created_by,workstation_name)
           VALUES (?,?,?,?,?)`,
          [id, workbookId, createHash("sha256").update(token).digest("hex"), hrUserId, workstation],
        );
        return { id, token };
      };

      try {
        await run(
          `INSERT INTO users (id,name,email,password_hash,role,department,is_super_admin,profile_complete)
           VALUES (?,'Phase8 HR',?,'test','requisitioner','HRDO',1,1),
                  (?,'P8, BASICED CLAIMED',?,'test','requisitioner','Basic Ed',0,1)`,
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
            `P8-2026-${cycle2026.slice(0, 6)}`,
            hrUserId,
            cycle2027,
            `P8-2027-${cycle2027.slice(0, 6)}`,
            hrUserId,
          ],
        );

        // Seed legacy misclassified Basic Ed employee stored as NON_TEACHING row 8 (with account link)
        const mislabeledId = randomUUID();
        createdProfileIds.push(mislabeledId);
        await run(
          `INSERT INTO hr_sheet_profiles
           (id,department_group,sheet_row_number,full_name,normalized_full_name,name_key,
            claimed_by_user_id,is_active,cycle_start,cycle_end,remaining_el,remaining_sl,remaining_vl,remaining_bl,synced_at)
           VALUES (?,'NON_TEACHING',8,'P8, BASICED CLAIMED',?,?,?,1,'2026-06-01','2027-05-31',6,5,5,1,CURRENT_TIMESTAMP(3))`,
          [
            mislabeledId,
            normalizeAttendanceName("P8, BASICED CLAIMED"),
            sheetNameKey("P8, BASICED CLAIMED"),
            basicUserId,
          ],
        );

        // Register all 3 workbooks (2 employees each: accounted + accountless across all 3 classifications)
        const basicV1 = await registerBook(
          cycle2026,
          "BASIC_ED",
          await buildXlsm({
            startMonth: 6,
            startYear: 2026,
            saturdayIsWorkday: false,
            employees: [
              { row: 8, name: "P8, BASICED CLAIMED" },
              { row: 9, name: "P8, BASICED NOACCOUNT" },
            ],
          }),
        );
        const collegeV1 = await registerBook(
          cycle2027,
          "COLLEGE",
          await buildXlsm({
            startMonth: 6,
            startYear: 2027,
            saturdayIsWorkday: true,
            employees: [
              { row: 8, name: "P8, COLLEGE ONE" },
              { row: 9, name: "P8, COLLEGE TWO" },
            ],
          }),
        );
        const ntV1 = await registerBook(
          cycle2026,
          "NON_TEACHING",
          await buildXlsm({
            startMonth: 6,
            startYear: 2026,
            saturdayIsWorkday: true,
            employees: [
              { row: 8, name: "P8, NONTEACH ONE" },
              { row: 9, name: "P8, NONTEACH TWO" },
            ],
          }),
        );

        // 1. Correct misclassified Basic Ed profile + create all 5 remaining profiles across all 3 classifications
        await applyHrEmployeeMappingAction(
          {
            action: "CORRECT_CLASSIFICATION",
            workbookId: basicV1.workbookId,
            versionId: basicV1.versionId,
            group: "BASIC_ED",
            row: 8,
            expectedFullName: "P8, BASICED CLAIMED",
            profileId: mislabeledId,
          },
          { actorId: hrUserId, root: workbooksRoot },
        );
        for (const item of [
          { book: basicV1, group: "BASIC_ED" as const, row: 9, name: "P8, BASICED NOACCOUNT" },
          { book: collegeV1, group: "COLLEGE" as const, row: 8, name: "P8, COLLEGE ONE" },
          { book: collegeV1, group: "COLLEGE" as const, row: 9, name: "P8, COLLEGE TWO" },
          { book: ntV1, group: "NON_TEACHING" as const, row: 8, name: "P8, NONTEACH ONE" },
          { book: ntV1, group: "NON_TEACHING" as const, row: 9, name: "P8, NONTEACH TWO" },
        ]) {
          const created = await applyHrEmployeeMappingAction(
            {
              action: "CREATE_PROFILE",
              workbookId: item.book.workbookId,
              versionId: item.book.versionId,
              group: item.group,
              row: item.row,
              expectedFullName: item.name,
            },
            { actorId: hrUserId, root: workbooksRoot },
          );
          createdProfileIds.push(created.profileId);
        }

        // 2. Workflow 1: Excel Save -> Desktop Connector Upload -> Central Storage -> MySQL across ALL 3 groups
        const basicConnA = await issueConnector(basicV1.workbookId, "HR-PC-A");
        const basicConnB = await issueConnector(basicV1.workbookId, "HR-PC-B");
        const collegeConn = await issueConnector(collegeV1.workbookId, "HR-PC-A");
        const ntConn = await issueConnector(ntV1.workbookId, "HR-PC-A");

        // Verify two independent workstation connectors enforce editing lease contention
        const leaseA = await manageAttendanceWorkbookLease(basicConnA.token, {
          action: "acquire",
        });
        expect(leaseA.leaseId).toBeTruthy();
        expect(leaseA.released).toBe(false);
        await expect(
          manageAttendanceWorkbookLease(basicConnB.token, {
            action: "acquire",
          }),
        ).rejects.toThrow(/in use|being edited|another/i);
        await manageAttendanceWorkbookLease(basicConnA.token, {
          action: "release",
          leaseId: leaseA.leaseId!,
        });

        // Upload v2 for all 3 classifications via connector
        const basicV2Bytes = await buildXlsm({
          startMonth: 6,
          startYear: 2026,
          saturdayIsWorkday: false,
          employees: [
            { row: 8, name: "P8, BASICED CLAIMED", entries: { "2026-07-31": "S" } },
            { row: 9, name: "P8, BASICED NOACCOUNT", entries: { "2027-01-04": "HV" } },
          ],
        });
        const upBasic = await syncAttendanceWorkbookConnector(basicConnA.token, {
          operationId: randomUUID(),
          baseVersionId: basicV1.versionId,
          fileBase64: basicV2Bytes.toString("base64"),
        });
        expect(upBasic.recordSync.status).toBe("APPLIED");

        // Workstation B retrieves latest hash-verified v2
        const downloadedB = await downloadAttendanceWorkbookConnectorVersion(
          basicConnB.token,
          upBasic.versionId,
        );
        expect(createHash("sha256").update(downloadedB.bytes).digest("hex")).toBe(upBasic.sha256);

        const collegeV2Bytes = await buildXlsm({
          startMonth: 6,
          startYear: 2027,
          saturdayIsWorkday: true,
          employees: [
            { row: 8, name: "P8, COLLEGE ONE", entries: { "2028-02-29": "V" } },
            { row: 9, name: "P8, COLLEGE TWO" },
          ],
        });
        const upCollege = await syncAttendanceWorkbookConnector(collegeConn.token, {
          operationId: randomUUID(),
          baseVersionId: collegeV1.versionId,
          fileBase64: collegeV2Bytes.toString("base64"),
        });
        expect(upCollege.recordSync.status).toBe("APPLIED");

        const ntV2Bytes = await buildXlsm({
          startMonth: 6,
          startYear: 2026,
          saturdayIsWorkday: true,
          employees: [
            { row: 8, name: "P8, NONTEACH ONE", entries: { "2026-08-01": "HE" } },
            { row: 9, name: "P8, NONTEACH TWO" },
          ],
        });
        const upNt = await syncAttendanceWorkbookConnector(ntConn.token, {
          operationId: randomUUID(),
          baseVersionId: ntV1.versionId,
          fileBase64: ntV2Bytes.toString("base64"),
        });
        expect(upNt.recordSync.status).toBe("APPLIED");

        // 3. Workflow 2: Reverse — Approved Online Leave -> Excel -> MySQL -> Employee Portal
        setGeneralizedLeaveWriterForTest(async (_base, plan) => {
          const entries: Record<string, string> = { "2026-07-31": "S" };
          for (const edit of plan.edits) entries[edit.date] = edit.code;
          return buildXlsm({
            startMonth: 6,
            startYear: 2026,
            saturdayIsWorkday: false,
            employees: [
              { row: 8, name: "P8, BASICED CLAIMED", entries },
              { row: 9, name: "P8, BASICED NOACCOUNT", entries: { "2027-01-04": "HV" } },
            ],
          });
        });
        const leaveReqId = randomUUID();
        createdRequestIds.push(leaveReqId);
        await run(
          `INSERT INTO leave_requests
           (id,employee_id,profile_id,employee_name,department,code,reason,dates,employee_signature,
            recommender_id,recommender_name,president_required,note,status,credited,hr_id,sync_status)
           VALUES (?,?,?,?,?,?,?,?,'data:image/png;base64,test',?,'Head',0,'','approved',1,?,'excel_pending')`,
          [
            leaveReqId,
            basicUserId,
            mislabeledId,
            "P8, BASICED CLAIMED",
            "Basic Ed",
            "V",
            "Phase 8 acceptance",
            JSON.stringify(["2027-01-05", "2027-01-06"]),
            hrUserId,
            hrUserId,
          ],
        );
        expect(await withTransaction((db) => routeIsolatedLeaveApproval(leaveReqId, db))).toBe(
          true,
        );
        await runIsolatedLeaveWriteBackSweep();
        // Repeat sweep must not duplicate deductions or versions
        await runIsolatedLeaveWriteBackSweep();

        // 4. Verify Attendance & Leave Records Dashboard across ALL 3 classifications + Employee Portal
        mockSession.userId = hrUserId;
        mockSession.email = `hr.${hrUserId}@lyceumalabang.edu.ph`;
        mockSession.role = "HRDO_ADMIN";
        const admin = await getAttendanceAdmin();
        const byGroup = (g: StaffGroup) => admin.employees.filter((e) => e.departmentGroup === g);
        expect(byGroup("BASIC_ED")).toHaveLength(2);
        expect(byGroup("COLLEGE")).toHaveLength(2);
        expect(byGroup("NON_TEACHING")).toHaveLength(2);
        const claimed = admin.employees.find((e) => e.id === mislabeledId)!;
        expect(claimed.departmentGroup).toBe("BASIC_ED");
        expect(claimed.remainingSl).toBe(4);
        expect(claimed.remainingVl).toBe(3);
        expect(claimed.remainingBl).toBe(1);
        expect(claimed.incidents).toHaveLength(3);
        expect(byGroup("COLLEGE").find((e) => e.sheetRowNumber === 8)?.remainingVl).toBe(4);
        expect(byGroup("NON_TEACHING").find((e) => e.sheetRowNumber === 8)?.remainingEl).toBe(5.5);

        mockSession.userId = basicUserId;
        mockSession.email = `emp.${basicUserId}@lyceumalabang.edu.ph`;
        mockSession.role = "EMPLOYEE";
        const portal = await getMyAttendance();
        expect(portal.profile?.departmentGroup).toBe("BASIC_ED");
        expect(portal.profile?.remainingSl).toBe(4);
        expect(portal.profile?.remainingVl).toBe(3);
        expect(portal.profile?.remainingBl).toBe(1);
      } finally {
        setGeneralizedLeaveWriterForTest(null);
        delete process.env["LOA_EXCEL_GENERALIZED_ISOLATED"];
        if (createdRequestIds.length) {
          await run("DELETE FROM leave_requests WHERE id IN (?)", [createdRequestIds]);
        }
        await run("DELETE FROM attendance_workbook_sync_audit_events WHERE actor_id=?", [hrUserId]);
        if (createdConnectorIds.length) {
          await run(
            "DELETE FROM attendance_workbook_connector_operations WHERE connector_id IN (?)",
            [createdConnectorIds],
          );
          await run("DELETE FROM attendance_workbook_leases WHERE connector_id IN (?)", [
            createdConnectorIds,
          ]);
          await run("DELETE FROM attendance_workbook_connectors WHERE id IN (?)", [
            createdConnectorIds,
          ]);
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
        if (createdProfileIds.length) {
          await run("DELETE FROM attendance_leave_incidents WHERE profile_id IN (?)", [
            createdProfileIds,
          ]);
          await run("DELETE FROM hr_sheet_profiles WHERE id IN (?)", [createdProfileIds]);
        }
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
