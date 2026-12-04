// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import type { RowDataPacket } from "mysql2/promise";
import { describe, expect, it, vi } from "vitest";
import { normalizeAttendanceName, sheetNameKey } from "@/lib/attendance";
import type { StaffGroup } from "@/lib/late-absences";

const root = process.env["LOA_PHASE6_ACCEPTANCE_ROOT"];
const runIsolated = Boolean(root && process.env["LOA_RUN_PHASE7_ISOLATED"] === "1");

const mockSession = {
  userId: "",
  email: "",
  role: "EMPLOYEE" as "EMPLOYEE" | "HR_ADMIN",
};

vi.mock("@/server/attendance-auth", () => ({
  requireAttendanceSession: vi.fn(async () => ({
    id: mockSession.userId,
    name: "Synthetic User",
    email: mockSession.email,
    role: mockSession.role === "HR_ADMIN" ? "HRDO_ADMIN" : "EMPLOYEE",
    isSuperAdmin: mockSession.role === "HR_ADMIN",
    isHrdo: mockSession.role === "HR_ADMIN",
    hrdoAdmin: mockSession.role === "HR_ADMIN",
    mustChangePassword: false,
    needsProfileCompletion: false,
  })),
}));

async function buildDisposableXlsm(employees: Array<{ row: number; name: string }>) {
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
  const col = (n: number) => {
    let s = "";
    for (let c = n; c > 0; c = Math.floor((c - 1) / 26))
      s = String.fromCharCode(65 + ((c - 1) % 26)) + s;
    return s;
  };
  const row3: string[] = [`<c r="A3"><v>1</v></c>`];
  for (let offset = 0; offset < 372; offset++) {
    const d = new Date(Date.UTC(2026, Math.floor(offset / 31), (offset % 31) + 1));
    if (d.getUTCMonth() === Math.floor(offset / 31))
      row3.push(`<c r="${col(offset + 2)}3"><v>1</v></c>`);
  }
  const calcCols = [
    "NJ",
    "NK",
    "NL",
    "NM",
    "NN",
    "NO",
    "NP",
    "NQ",
    "NR",
    "NS",
    "NT",
    "NU",
    "NV",
    "NW",
    "NX",
    "NY",
  ];
  const empRows = employees.map(({ row, name }) => {
    const cells = [
      `<c r="A${row}" t="s"><v>${si(name)}</v></c>`,
      ...calcCols.map((c) => `<c r="${c}${row}"><v>0</v></c>`),
    ];
    return `<row r="${row}">${cells.join("")}</row>`;
  });
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="2"><c r="A2"><v>2026</v></c></row><row r="3">${row3.join("")}</row>${empRows.join("")}</sheetData></worksheet>`,
  );
  zip.file(
    "xl/sharedStrings.xml",
    `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${strings.map((s) => `<si><t>${s}</t></si>`).join("")}</sst>`,
  );
  return Buffer.from(await zip.generateAsync({ type: "nodebuffer" }));
}

describe("Phase 7.2 verified employee mapping (isolated)", () => {
  it.runIf(runIsolated)(
    "handles classification correction, shared rows, new profiles, row moves, duplicates, stale versions, and dashboard/portal reads",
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
      const { applyHrEmployeeMappingAction, verifyWorkbookEmployeeMapping } =
        await import("@/server/attendance-employee-mapping");
      const { getAttendanceAdmin, getMyAttendance } = await import("@/server/attendance");

      const workbooksRoot = path.join(root!, "workbooks");
      const cycleId = randomUUID();
      const hrUserId = randomUUID();
      const empUserId = randomUUID();
      const createdDirs: string[] = [];
      const createdWorkbookIds: string[] = [];
      const createdProfileIds: string[] = [];

      const registerFixture = async (
        group: StaffGroup,
        employees: Array<{ row: number; name: string }>,
        existingWorkbookId?: string,
        versionNumber = 1,
      ) => {
        const workbookId = existingWorkbookId ?? randomUUID();
        const versionId = randomUUID();
        const bytes = await buildDisposableXlsm(employees);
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

      try {
        await run(
          `INSERT INTO users (id,name,email,password_hash,role,department,is_super_admin,profile_complete)
           VALUES (?,'Phase72 HR',?,'test','requisitioner','HRDO',1,1),
                  (?,'SYNTHETIC, BASICED A.',?,'test','requisitioner','Basic Ed',0,1)`,
          [
            hrUserId,
            `hr.${hrUserId}@lyceumalabang.edu.ph`,
            empUserId,
            `emp.${empUserId}@lyceumalabang.edu.ph`,
          ],
        );
        await run(
          `INSERT INTO attendance_workbook_cycles (id,cycle_type,cycle_label,starts_on,ends_on,created_by)
           VALUES (?,'CALENDAR_YEAR',?,'2026-01-01','2026-12-31',?)`,
          [cycleId, `P72-${cycleId.slice(0, 8)}`, hrUserId],
        );

        // Scenario 1: Basic Ed employee wrongly stored as NON_TEACHING row 8, with claimed user + historical incident + balance.
        const mislabeledProfileId = randomUUID();
        createdProfileIds.push(mislabeledProfileId);
        await run(
          `INSERT INTO hr_sheet_profiles
           (id,department_group,sheet_row_number,full_name,normalized_full_name,name_key,claimed_by_user_id,
            is_active,cycle_start,cycle_end,remaining_el,remaining_sl,remaining_vl,remaining_bl,synced_at)
           VALUES (?,'NON_TEACHING',8,'SYNTHETIC, BASICED A.',?,?,?,1,'2026-01-01','2026-12-31',5,5,4,1,CURRENT_TIMESTAMP(3))`,
          [
            mislabeledProfileId,
            normalizeAttendanceName("SYNTHETIC, BASICED A."),
            sheetNameKey("SYNTHETIC, BASICED A."),
            empUserId,
          ],
        );
        const incidentId = randomUUID();
        await run(
          `INSERT INTO attendance_leave_incidents
           (id,profile_id,incident_date,code,leave_type,credited_days,revision,is_active,synced_at)
           VALUES (?,?,'2026-01-15','V','Vacation Leave',1,1,1,CURRENT_TIMESTAMP(3))`,
          [incidentId, mislabeledProfileId],
        );

        const basicEd = await registerFixture("BASIC_ED", [
          { row: 8, name: "SYNTHETIC, BASICED A." },
          { row: 9, name: "SYNTHETIC, NEWBIE B." },
        ]);
        const college = await registerFixture("COLLEGE", [
          { row: 8, name: "SYNTHETIC, COLLEGE C." },
        ]);
        const nonTeaching = await registerFixture("NON_TEACHING", [
          { row: 8, name: "SYNTHETIC, NONTEACH D." },
          { row: 10, name: "SYNTHETIC, DUPLICATE E." },
          { row: 11, name: "SYNTHETIC, DUPLICATE E." },
        ]);

        // 1. Correct Basic Ed classification -> preserves claimed_by_user_id, incident, and balances.
        const corrected = await applyHrEmployeeMappingAction(
          {
            action: "CORRECT_CLASSIFICATION",
            workbookId: basicEd.workbookId,
            versionId: basicEd.versionId,
            group: "BASIC_ED",
            row: 8,
            expectedFullName: "SYNTHETIC, BASICED A.",
            profileId: mislabeledProfileId,
          },
          { actorId: hrUserId, root: workbooksRoot },
        );
        expect(corrected.group).toBe("BASIC_ED");

        // 2. Different employees on STAFF row 8 in COLLEGE and NON_TEACHING (without website accounts).
        const collegeCreated = await applyHrEmployeeMappingAction(
          {
            action: "CREATE_PROFILE",
            workbookId: college.workbookId,
            versionId: college.versionId,
            group: "COLLEGE",
            row: 8,
            expectedFullName: "SYNTHETIC, COLLEGE C.",
          },
          { actorId: hrUserId, root: workbooksRoot },
        );
        createdProfileIds.push(collegeCreated.profileId);

        const ntCreated = await applyHrEmployeeMappingAction(
          {
            action: "CREATE_PROFILE",
            workbookId: nonTeaching.workbookId,
            versionId: nonTeaching.versionId,
            group: "NON_TEACHING",
            row: 8,
            expectedFullName: "SYNTHETIC, NONTEACH D.",
          },
          { actorId: hrUserId, root: workbooksRoot },
        );
        createdProfileIds.push(ntCreated.profileId);

        // 3. Newly registered Basic Ed employee without website account.
        const newbie = await applyHrEmployeeMappingAction(
          {
            action: "CREATE_PROFILE",
            workbookId: basicEd.workbookId,
            versionId: basicEd.versionId,
            group: "BASIC_ED",
            row: 9,
            expectedFullName: "SYNTHETIC, NEWBIE B.",
          },
          { actorId: hrUserId, root: workbooksRoot },
        );
        createdProfileIds.push(newbie.profileId);

        // 5. Duplicate-name conflict is rejected.
        await expect(
          applyHrEmployeeMappingAction(
            {
              action: "CREATE_PROFILE",
              workbookId: nonTeaching.workbookId,
              versionId: nonTeaching.versionId,
              group: "NON_TEACHING",
              row: 10,
              expectedFullName: "SYNTHETIC, DUPLICATE E.",
            },
            { actorId: hrUserId, root: workbooksRoot },
          ),
        ).rejects.toThrow(/Duplicate normalized employee name/);

        // 4. Row move in a new workbook version + stale version rejection.
        const basicEdV2 = await registerFixture(
          "BASIC_ED",
          [
            { row: 8, name: "SYNTHETIC, BASICED A." },
            { row: 12, name: "SYNTHETIC, NEWBIE B." },
          ],
          basicEd.workbookId,
          2,
        );
        const staleCheck = await verifyWorkbookEmployeeMapping({
          workbookId: basicEd.workbookId,
          versionId: basicEd.versionId,
          group: "BASIC_ED",
          row: 9,
          profileId: newbie.profileId,
          root: workbooksRoot,
        });
        expect(staleCheck.ok).toBe(false);

        const moved = await applyHrEmployeeMappingAction(
          {
            action: "MOVE_ROW",
            workbookId: basicEd.workbookId,
            versionId: basicEdV2.versionId,
            group: "BASIC_ED",
            row: 12,
            expectedFullName: "SYNTHETIC, NEWBIE B.",
            profileId: newbie.profileId,
          },
          { actorId: hrUserId, root: workbooksRoot },
        );
        expect(moved.row).toBe(12);

        // Verify actual Attendance dashboard + Employee portal reflect corrected classification & preserved data.
        mockSession.userId = hrUserId;
        mockSession.email = `hr.${hrUserId}@lyceumalabang.edu.ph`;
        mockSession.role = "HR_ADMIN";
        const admin = await getAttendanceAdmin();
        const dashEmp = admin.employees.find((e) => e.id === mislabeledProfileId);
        expect(dashEmp?.departmentGroup).toBe("BASIC_ED");
        expect(dashEmp?.sheetRowNumber).toBe(8);
        expect(dashEmp?.remainingVl).toBe(4);
        expect(dashEmp?.incidents).toHaveLength(1);
        expect(admin.employees.find((e) => e.id === collegeCreated.profileId)?.sheetRowNumber).toBe(
          8,
        );
        expect(admin.employees.find((e) => e.id === ntCreated.profileId)?.sheetRowNumber).toBe(8);
        expect(admin.employees.find((e) => e.id === newbie.profileId)?.sheetRowNumber).toBe(12);

        mockSession.userId = empUserId;
        mockSession.email = `emp.${empUserId}@lyceumalabang.edu.ph`;
        mockSession.role = "EMPLOYEE";
        const portal = await getMyAttendance();
        expect(portal.profile?.departmentGroup).toBe("BASIC_ED");
        expect(portal.profile?.remainingVl).toBe(4);

        const [audits] = await all<Array<RowDataPacket & { n: number }>>(
          "SELECT COUNT(*) AS n FROM attendance_workbook_sync_audit_events WHERE actor_id=?",
          [hrUserId],
        );
        expect(Number(audits?.n)).toBe(5);

        // Server-side production hold rejects mapping writes when isolated root is absent.
        const savedRoot = process.env["LOA_PHASE6_ACCEPTANCE_ROOT"];
        delete process.env["LOA_PHASE6_ACCEPTANCE_ROOT"];
        try {
          await expect(
            applyHrEmployeeMappingAction(
              {
                action: "CONFIRM",
                workbookId: basicEd.workbookId,
                versionId: basicEdV2.versionId,
                group: "BASIC_ED",
                row: 8,
                expectedFullName: "SYNTHETIC, BASICED A.",
                profileId: mislabeledProfileId,
              },
              { actorId: hrUserId, root: workbooksRoot },
            ),
          ).rejects.toThrow(/HR_CALENDAR_VALIDATION_REQUIRED/);
        } finally {
          process.env["LOA_PHASE6_ACCEPTANCE_ROOT"] = savedRoot;
        }
      } finally {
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
        await run("DELETE FROM attendance_workbook_cycles WHERE id=?", [cycleId]);
        await run("DELETE FROM users WHERE id IN (?)", [[hrUserId, empUserId]]);
        for (const dir of createdDirs) await rm(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
