import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import type { RowDataPacket } from "mysql2/promise";
import { attendanceLeaveType } from "@/lib/late-absences";

const root = process.env["LOA_PHASE6_ACCEPTANCE_ROOT"];
const session = vi.hoisted(() => ({ current: "employee" }));
vi.stubGlobal("window", undefined);
vi.mock("@/server/attendance-auth", () => ({
  requireAttendanceSession: async () => ({
    id: actors[session.current as keyof typeof actors],
    name: session.current === "employee" ? "PHASE5TEST, EMPLOYEE" : session.current,
    email: `${session.current}@lyceumalabang.edu.ph`,
    department: "Synthetic Leave Test",
    role: session.current === "hr" ? "SUPER_ADMIN" : "EMPLOYEE",
    accountRole: session.current === "head" ? "department_head" : "requisitioner",
    hrdoUserId: null,
    mustChangePassword: false,
    needsProfileCompletion: false,
    canChangePassword: true,
  }),
}));
afterAll(() => vi.unstubAllGlobals());

const actors = { employee: randomUUID(), head: randomUUID(), hr: randomUUID() };
const signature = { image: `data:image/png;base64,${"a".repeat(60)}`, method: "drawn" };

it.skipIf(!root)(
  "final HR approval automatically writes an isolated native Excel leave cell, never a Sheets job",
  async () => {
    const state = JSON.parse(
      (await readFile(path.join(root!, "isolated-db.json"), "utf8")).replace(/^\uFEFF/, ""),
    );
    if (
      state.database !== "loa_attendance_test_ac0836fd7f4cd77d" ||
      !/[\\/]attendance-desktop[\\/]acceptance-[^\\/]+$/i.test(path.resolve(root!))
    ) {
      throw new Error("A matching isolated acceptance directory is required.");
    }
    Object.assign(process.env, {
      DB_HOST: state.host,
      DB_PORT: String(state.port),
      DB_NAME: state.database,
      DB_USER: state.user,
      DB_PASSWORD: state.password,
      LOA_PHASE6_ISOLATED_ACCEPTANCE: "true",
      ATTENDANCE_WORKBOOK_DIR: path.join(root!, "workbooks"),
      LOA_PHASE6_RETRY_BASE_MS: "50",
      LOA_PHASE6_RETRY_MAX_MS: "200",
      LOA_PHASE6_WORKER_INTERVAL_MS: "25",
    });
    const { all, run, getPool } = await import("@/server/db");
    const { createLeave, decideLeave, leaveTrackerJobs } = await import("@/server/leaves");
    const { getMyAttendance, getAttendanceAdmin } = await import("@/server/attendance");
    const { processIsolatedLeaveWriteBack, runIsolatedLeaveWriteBackSweep } =
      await import("@/server/attendance-leave-writeback");
    const {
      issueAttendanceWorkbookConnector,
      getAttendanceWorkbookConnectorState,
      downloadAttendanceWorkbookConnectorVersion,
    } = await import("@/server/attendance-workbook-registry");
    const { extractAttendanceWorkbook } = await import("@/server/attendance-workbook-extract");
    const cycleId = randomUUID(),
      workbookId = randomUUID(),
      versionId = randomUUID(),
      profileId = randomUUID();
    const successId = randomUUID(),
      secondId = randomUUID(),
      crossMonthId = randomUUID(),
      occupiedId = randomUUID();
    const connectorId = randomUUID(),
      leaseId = randomUUID();
    const source = path.join(root!, "phase5-test", "fixtures", "records-v1.xlsm");
    const bytes = await readFile(source);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const registered = path.join(
      root!,
      "workbooks",
      "registered",
      cycleId,
      workbookId,
      `${versionId}.xlsm`,
    );
    const jobs: string[] = [];
    try {
      for (const [kind, id] of Object.entries(actors)) {
        await run(
          `INSERT INTO users(id,name,email,password_hash,role,department,is_super_admin,profile_complete)
        VALUES(?,?,?,'test',?,?,?,1)`,
          [
            id,
            kind === "employee" ? "PHASE5TEST, EMPLOYEE" : kind,
            `${kind}.${id}@lyceumalabang.edu.ph`,
            kind === "head" ? "department_head" : "requisitioner",
            "Synthetic Leave Test",
            Number(kind === "hr"),
          ],
        );
      }
      const [notificationsBefore] = await all<Array<RowDataPacket & { count: number }>>(
        "SELECT COUNT(*) AS count FROM attendance_notifications WHERE user_id=?",
        [actors.employee],
      );
      await run(
        `INSERT INTO hr_sheet_profiles
      (id,department_group,sheet_row_number,full_name,normalized_full_name,name_key,claimed_by_user_id,
       cycle_start,cycle_end,leaves_this_month,leaves_this_year,remaining_el,remaining_sl,remaining_vl,remaining_bl,synced_at)
      VALUES(?,'NON_TEACHING',8,'PHASE5TEST, EMPLOYEE','PHASE5TEST EMPLOYEE','PHASE5TEST EMPLOYEE',?,
       '2026-01-01','2026-12-31',0,2,6,4,4,1,NOW())`,
        [profileId, actors.employee],
      );
      for (const incident of [
        { date: "2026-01-01", code: "V" },
        { date: "2026-02-01", code: "S" },
      ]) {
        await run(
          `INSERT INTO attendance_leave_incidents
           (id,profile_id,incident_date,code,leave_type,credited_days,synced_at)
           VALUES (?,?,?,?,?,1,CURRENT_TIMESTAMP(3))`,
          [
            randomUUID(),
            profileId,
            incident.date,
            incident.code,
            attendanceLeaveType(incident.code),
          ],
        );
      }
      await run(
        `INSERT INTO attendance_workday_calendars
      (department_group,cycle_start,cycle_end,working_dates,synced_at)
      VALUES ('NON_TEACHING','2026-01-01','2026-12-31',?,NOW())`,
        [
          JSON.stringify([
            "2026-01-01",
            "2026-02-02",
            "2026-02-03",
            "2026-02-05",
            "2026-02-06",
            "2026-02-09",
            "2026-02-10",
            "2026-02-28",
            "2026-03-01",
          ]),
        ],
      );
      await run(
        `INSERT INTO attendance_workbook_cycles
      (id,cycle_type,cycle_label,starts_on,ends_on,created_by)
      VALUES (?,'CALENDAR_YEAR','PHASE6_SYNTHETIC_2026','2026-01-01','2026-12-31',?)`,
        [cycleId, actors.hr],
      );
      await run(
        `INSERT INTO attendance_workbook_registry(id,cycle_id,department_group,created_by)
      VALUES (? ,?,'NON_TEACHING',?)`,
        [workbookId, cycleId, actors.hr],
      );
      await mkdir(path.dirname(registered), { recursive: true });
      await copyFile(source, registered);
      await run(
        `INSERT INTO attendance_workbook_versions
      (id,workbook_id,version_number,original_filename,sha256,byte_size,created_by)
      VALUES (?,?,1,'records-v1.xlsm',?,?,?)`,
        [versionId, workbookId, hash, bytes.length, actors.hr],
      );
      const submit = async (id: string, dates: string | string[], code: "E" | "S" | "V" = "V") => {
        session.current = "employee";
        await createLeave({
          id,
          code,
          reason: "Synthetic fixture",
          dates: Array.isArray(dates) ? dates : [dates],
          signature,
        });
        jobs.push(id);
        session.current = "head";
        await decideLeave({ id, decision: "approve", signature, note: "" });
        const [pending] = await all<Array<RowDataPacket & { status: string }>>(
          "SELECT status FROM leave_requests WHERE id=?",
          [id],
        );
        expect(pending?.status).toBe("pending_hr");
        session.current = "hr";
        await decideLeave({ id, decision: "approve", signature, note: "", credited: true });
      };
      const nonWorkingId = randomUUID();
      await expect(submit(nonWorkingId, "2026-02-04")).rejects.toThrow(
        "working days in the HR tracker",
      );
      const [nonWorking] = await all<Array<RowDataPacket & { count: number }>>(
        "SELECT COUNT(*) AS count FROM leave_requests WHERE id=?",
        [nonWorkingId],
      );
      expect(Number(nonWorking?.count)).toBe(0);
      process.env["LOA_PHASE5_TEST_FAIL_AFTER_MUTATIONS"] = "1";
      try {
        await submit(successId, "2026-02-02");
      } finally {
        delete process.env["LOA_PHASE5_TEST_FAIL_AFTER_MUTATIONS"];
      }
      const [failedRegistration] = await all<
        Array<RowDataPacket & { sync_status: string; sync_error: string | null }>
      >("SELECT sync_status,sync_error FROM leave_requests WHERE id=?", [successId]);
      expect(failedRegistration?.sync_status).toBe("excel_error");
      expect(failedRegistration?.sync_error).toContain("transaction rolled back");
      const [afterFailure] = await all<
        Array<
          RowDataPacket & {
            leaves_this_month: number | string;
            leaves_this_year: number | string;
            remaining_vl: number | string;
          }
        >
      >(
        "SELECT leaves_this_month,leaves_this_year,remaining_vl FROM hr_sheet_profiles WHERE id=?",
        [profileId],
      );
      expect({
        leavesThisMonth: Number(afterFailure?.leaves_this_month),
        leavesThisYear: Number(afterFailure?.leaves_this_year),
        remainingVl: Number(afterFailure?.remaining_vl),
      }).toEqual({ leavesThisMonth: 0, leavesThisYear: 2, remainingVl: 4 });
      const [failedIncidents] = await all<Array<RowDataPacket & { count: number }>>(
        "SELECT COUNT(*) AS count FROM attendance_leave_incidents WHERE profile_id=? AND is_active=1",
        [profileId],
      );
      expect(Number(failedIncidents?.count)).toBe(2);
      const [failedAudit] = await all<Array<RowDataPacket & { event_type: string }>>(
        `SELECT event_type FROM attendance_workbook_sync_audit_events
         WHERE event_key=? AND event_type='FAILED' ORDER BY created_at DESC LIMIT 1`,
        [`records:${successId}`],
      );
      expect(failedAudit?.event_type).toBe("FAILED");
      const [registeredVersion] = await all<
        Array<RowDataPacket & { sha256: string; version_number: number }>
      >("SELECT sha256,version_number FROM attendance_workbook_versions WHERE id=?", [successId]);
      expect(registeredVersion?.version_number).toBe(2);
      await expect(
        submit(randomUUID(), ["2026-02-05", "2026-02-06", "2026-02-09", "2026-02-10"]),
      ).rejects.toThrow("only 3.0 remain in that tracker balance");

      await new Promise((resolve) => setTimeout(resolve, 100));
      await runIsolatedLeaveWriteBackSweep();
      const [firstVersion] = await all<
        Array<RowDataPacket & { id: string; sha256: string; version_number: number }>
      >("SELECT id,sha256,version_number FROM attendance_workbook_versions WHERE id=?", [
        successId,
      ]);
      expect(firstVersion?.version_number).toBe(2);
      expect(firstVersion?.sha256).toBe(registeredVersion?.sha256);
      const [versionCount] = await all<Array<RowDataPacket & { count: number }>>(
        "SELECT COUNT(*) AS count FROM attendance_workbook_versions WHERE workbook_id=?",
        [workbookId],
      );
      expect(Number(versionCount?.count)).toBe(2);
      expect((await processIsolatedLeaveWriteBack(successId)).status).toBe("DUPLICATE");
      const [duplicateVersionCount] = await all<Array<RowDataPacket & { count: number }>>(
        "SELECT COUNT(*) AS count FROM attendance_workbook_versions WHERE workbook_id=?",
        [workbookId],
      );
      expect(Number(duplicateVersionCount?.count)).toBe(2);
      const lockConnection = await (await getPool()).getConnection();
      try {
        await lockConnection.query("SELECT GET_LOCK(?,0)", [`loa:phase6:${successId}`]);
        expect((await processIsolatedLeaveWriteBack(successId)).status).toBe("BUSY");
      } finally {
        await lockConnection.query("SELECT RELEASE_LOCK(?)", [`loa:phase6:${successId}`]);
        lockConnection.release();
      }
      const [firstSynced] = await all<
        Array<RowDataPacket & { sync_status: string; sync_error: string | null }>
      >("SELECT sync_status,sync_error FROM leave_requests WHERE id=?", [successId]);
      expect(firstSynced).toMatchObject({ sync_status: "excel_synced", sync_error: null });
      const retryLimitId = randomUUID();
      jobs.push(retryLimitId);
      await run(
        `INSERT INTO leave_requests
         (id,employee_id,profile_id,employee_name,department,code,reason,dates,employee_signature,
          recommender_id,recommender_name,president_required,hr_id,hr_name,status,note,credited,
          sync_status,sync_error,sync_attempts,sync_next_attempt_at)
         VALUES (?,?,?,'PHASE5TEST, EMPLOYEE','Synthetic Leave Test','V','Retry limit probe',?,'x',
          ?,'head',0,?,'hr','approved','',1,'excel_error',NULL,12,DATE_SUB(CURRENT_TIMESTAMP(3),INTERVAL 1 SECOND))`,
        [
          retryLimitId,
          actors.employee,
          profileId,
          JSON.stringify(["2026-02-03"]),
          actors.head,
          actors.hr,
        ],
      );
      await runIsolatedLeaveWriteBackSweep();
      const [retryLimit] = await all<
        Array<RowDataPacket & { sync_status: string; sync_error: string }>
      >("SELECT sync_status,sync_error FROM leave_requests WHERE id=?", [retryLimitId]);
      expect(retryLimit?.sync_status).toBe("excel_conflict");
      expect(retryLimit?.sync_error).toContain("retry limit");
      const result = JSON.parse(
        (await readFile(path.join(root!, "phase6-test", `${successId}.xlsm.json`), "utf8")).replace(
          /^\uFEFF/,
          "",
        ),
      );
      expect(result).toMatchObject({
        requestId: successId,
        sourceSha256: hash,
        sha256: firstVersion?.sha256,
        cell: "AH8",
        code: "V",
        excelVersion: "16.0",
        calculationState: 0,
        balances: { NJ: 0, NK: 3, NW: 6, NX: 4, NY: 3 },
      });
      expect(result.formulaResults).toMatchObject({ NJ8: 0, NK8: 3, NW8: 6, NX8: 4, NY8: 3 });
      expect(Object.keys(result.formulaResults)).toHaveLength(16);
      expect(result.formulasSha256Before).toBe(result.formulasSha256After);
      expect(result.formulaSha256).toBe(result.formulasSha256After);
      const [firstBalances] = await all<
        Array<
          RowDataPacket & {
            leaves_this_month: number | string;
            leaves_this_year: number | string;
            remaining_el: number | string;
            remaining_sl: number | string;
            remaining_vl: number | string;
            remaining_bl: number | string;
          }
        >
      >(
        `SELECT leaves_this_month,leaves_this_year,remaining_el,remaining_sl,remaining_vl,remaining_bl
         FROM hr_sheet_profiles WHERE id=?`,
        [profileId],
      );
      expect({
        leavesThisMonth: Number(firstBalances?.leaves_this_month),
        leavesThisYear: Number(firstBalances?.leaves_this_year),
        remainingEl: Number(firstBalances?.remaining_el),
        remainingSl: Number(firstBalances?.remaining_sl),
        remainingVl: Number(firstBalances?.remaining_vl),
        remainingBl: Number(firstBalances?.remaining_bl),
      }).toEqual({
        leavesThisMonth: 0,
        leavesThisYear: 3,
        remainingEl: 6,
        remainingSl: 4,
        remainingVl: 3,
        remainingBl: 1,
      });
      const firstIncidents = (
        await all<Array<RowDataPacket & { date: string; code: string }>>(
          `SELECT DATE_FORMAT(incident_date,'%Y-%m-%d') AS date,code
           FROM attendance_leave_incidents WHERE profile_id=? AND is_active=1
           ORDER BY incident_date`,
          [profileId],
        )
      ).map((incident) => ({ date: incident.date, code: incident.code }));
      expect(firstIncidents).toEqual([
        { date: "2026-01-01", code: "V" },
        { date: "2026-02-01", code: "S" },
        { date: "2026-02-02", code: "V" },
      ]);
      session.current = "employee";
      const firstPortal = await getMyAttendance();
      expect(firstPortal.profile).toMatchObject({
        fullName: "PHASE5TEST, EMPLOYEE",
        leavesThisYear: 3,
        remainingVl: 3,
      });
      expect(firstPortal.logs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ date: "2026-02-02", code: "V", days: 1 }),
        ]),
      );
      session.current = "hr";
      const firstDashboard = await getAttendanceAdmin();
      const firstDashboardEmployee = firstDashboard.employees.find(
        (employeeRow) => employeeRow.id === profileId,
      );
      expect(firstDashboardEmployee).toMatchObject({ leavesThisYear: 3, remainingVl: 3 });
      expect(firstDashboardEmployee?.incidents).toEqual(
        expect.arrayContaining([expect.objectContaining({ date: "2026-02-02", code: "V" })]),
      );

      await run("UPDATE leave_requests SET sync_status='excel_error' WHERE id=?", [successId]);
      const recovered = await processIsolatedLeaveWriteBack(successId);
      expect(recovered).toMatchObject({ status: "DUPLICATE", recordSync: { status: "SYNCED" } });
      const [recoveredRow] = await all<Array<RowDataPacket & { sync_status: string }>>(
        "SELECT sync_status FROM leave_requests WHERE id=?",
        [successId],
      );
      expect(recoveredRow?.sync_status).toBe("excel_synced");

      await submit(secondId, "2026-02-03");
      const [secondVersion] = await all<
        Array<RowDataPacket & { version_number: number; sha256: string }>
      >("SELECT version_number,sha256 FROM attendance_workbook_versions WHERE id=?", [secondId]);
      expect(secondVersion?.version_number).toBe(3);
      const secondReceipt = JSON.parse(
        (await readFile(path.join(root!, "phase6-test", `${secondId}.xlsm.json`), "utf8")).replace(
          /^\uFEFF/,
          "",
        ),
      );
      expect(secondReceipt).toMatchObject({
        sourceSha256: result.sha256,
        sha256: secondVersion?.sha256,
        cell: "AI8",
        excelVersion: "16.0",
        calculationState: 0,
        balances: { NK: 4, NY: 2 },
      });
      expect(secondReceipt.formulaResults).toMatchObject({ NK8: 4, NW8: 6, NX8: 4, NY8: 2 });
      const [secondSynced] = await all<
        Array<RowDataPacket & { sync_status: string; sync_error: string | null }>
      >("SELECT sync_status,sync_error FROM leave_requests WHERE id=?", [secondId]);
      expect(secondSynced).toMatchObject({ sync_status: "excel_synced", sync_error: null });
      const [secondBalances] = await all<
        Array<
          RowDataPacket & {
            leaves_this_month: number | string;
            leaves_this_year: number | string;
            remaining_el: number | string;
            remaining_sl: number | string;
            remaining_vl: number | string;
            remaining_bl: number | string;
          }
        >
      >(
        `SELECT leaves_this_month,leaves_this_year,remaining_el,remaining_sl,remaining_vl,remaining_bl
         FROM hr_sheet_profiles WHERE id=?`,
        [profileId],
      );
      expect({
        leavesThisMonth: Number(secondBalances?.leaves_this_month),
        leavesThisYear: Number(secondBalances?.leaves_this_year),
        remainingEl: Number(secondBalances?.remaining_el),
        remainingSl: Number(secondBalances?.remaining_sl),
        remainingVl: Number(secondBalances?.remaining_vl),
        remainingBl: Number(secondBalances?.remaining_bl),
      }).toEqual({
        leavesThisMonth: 0,
        leavesThisYear: 4,
        remainingEl: 6,
        remainingSl: 4,
        remainingVl: 2,
        remainingBl: 1,
      });
      const secondIncidents = (
        await all<Array<RowDataPacket & { date: string; code: string }>>(
          `SELECT DATE_FORMAT(incident_date,'%Y-%m-%d') AS date,code
           FROM attendance_leave_incidents WHERE profile_id=? AND is_active=1
           ORDER BY incident_date`,
          [profileId],
        )
      ).map((incident) => ({ date: incident.date, code: incident.code }));
      expect(secondIncidents).toHaveLength(4);
      expect(secondIncidents).toEqual(
        expect.arrayContaining([
          { date: "2026-02-02", code: "V" },
          { date: "2026-02-03", code: "V" },
        ]),
      );
      session.current = "employee";
      const secondPortal = await getMyAttendance();
      expect(secondPortal.profile).toMatchObject({ leavesThisYear: 4, remainingVl: 2 });
      expect(secondPortal.logs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ date: "2026-02-02", code: "V" }),
          expect.objectContaining({ date: "2026-02-03", code: "V" }),
        ]),
      );
      session.current = "hr";
      const secondDashboard = await getAttendanceAdmin();
      const secondDashboardEmployee = secondDashboard.employees.find(
        (employeeRow) => employeeRow.id === profileId,
      );
      expect(secondDashboardEmployee).toMatchObject({ leavesThisYear: 4, remainingVl: 2 });
      expect(secondDashboardEmployee?.incidents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ date: "2026-02-02", code: "V" }),
          expect.objectContaining({ date: "2026-02-03", code: "V" }),
        ]),
      );
      const [notificationsAfter] = await all<Array<RowDataPacket & { count: number }>>(
        "SELECT COUNT(*) AS count FROM attendance_notifications WHERE user_id=?",
        [actors.employee],
      );
      expect(Number(notificationsAfter?.count)).toBe(Number(notificationsBefore?.count));
      expect((await processIsolatedLeaveWriteBack(successId)).status).toBe("DUPLICATE");
      expect((await processIsolatedLeaveWriteBack(secondId)).status).toBe("DUPLICATE");
      const [afterReplay] = await all<Array<RowDataPacket & { remaining_vl: number | string }>>(
        "SELECT remaining_vl FROM hr_sheet_profiles WHERE id=?",
        [profileId],
      );
      expect(Number(afterReplay?.remaining_vl)).toBe(2);
      session.current = "hr";
      const reader = await issueAttendanceWorkbookConnector({
        workbookId,
        workstationName: "Acceptance reader",
      });
      const connectorState = await getAttendanceWorkbookConnectorState(reader.token);
      expect(connectorState.versionId).toBe(secondId);
      const downloaded = await downloadAttendanceWorkbookConnectorVersion(
        reader.token,
        connectorState.versionId,
      );
      expect(createHash("sha256").update(downloaded.bytes).digest("hex")).toBe(
        secondVersion?.sha256,
      );
      const original = await downloadAttendanceWorkbookConnectorVersion(reader.token, versionId);
      const first = await downloadAttendanceWorkbookConnectorVersion(reader.token, successId);
      expect(createHash("sha256").update(original.bytes).digest("hex")).toBe(hash);
      expect(createHash("sha256").update(first.bytes).digest("hex")).toBe(result.sha256);
      const macroSources = (file: string) =>
        JSON.parse(
          execFileSync(
            path.resolve(".venv/Scripts/python.exe"),
            [
              "-c",
              "import json,sys; from oletools.olevba import VBA_Parser; p=VBA_Parser(sys.argv[1]); print(json.dumps(sorted((name,code) for _,_,name,code in p.extract_macros()))); p.close()",
              file,
            ],
            { encoding: "utf8", timeout: 30_000 },
          ).trim(),
        );
      expect(macroSources(path.join(path.dirname(registered), `${secondId}.xlsm`))).toEqual(
        macroSources(source),
      );
      const extracted = await extractAttendanceWorkbook(downloaded.bytes, {
        group: "NON_TEACHING",
        version: downloaded.sha256,
        capturedAt: new Date().toISOString(),
      });
      expect(extracted.snapshot.employees[0]?.incidents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ date: "2026-02-02", code: "V" }),
          expect.objectContaining({ date: "2026-02-03", code: "V" }),
        ]),
      );
      expect((await processIsolatedLeaveWriteBack(secondId)).status).toBe("DUPLICATE");

      await submit(crossMonthId, ["2026-02-28", "2026-03-01"]);
      const [crossMonthVersion] = await all<
        Array<RowDataPacket & { version_number: number; sha256: string }>
      >("SELECT version_number,sha256 FROM attendance_workbook_versions WHERE id=?", [
        crossMonthId,
      ]);
      expect(crossMonthVersion?.version_number).toBe(4);
      const crossMonthReceipt = JSON.parse(
        (
          await readFile(path.join(root!, "phase6-test", `${crossMonthId}.xlsm.json`), "utf8")
        ).replace(/^\uFEFF/, ""),
      );
      expect(crossMonthReceipt).toMatchObject({
        sourceSha256: secondVersion?.sha256,
        sha256: crossMonthVersion?.sha256,
        dates: ["2026-02-28", "2026-03-01"],
        cells: ["BH8", "BL8"],
        formulaResults: { NK8: 6, NW8: 6, NX8: 4, NY8: 0 },
        balances: { NK: 6, NY: 0 },
      });
      const [crossMonthSynced] = await all<
        Array<RowDataPacket & { sync_status: string; sync_error: string | null }>
      >("SELECT sync_status,sync_error FROM leave_requests WHERE id=?", [crossMonthId]);
      expect(crossMonthSynced).toMatchObject({ sync_status: "excel_synced", sync_error: null });
      const [crossMonthBalances] = await all<
        Array<RowDataPacket & { leaves_this_year: number; remaining_vl: number }>
      >("SELECT leaves_this_year,remaining_vl FROM hr_sheet_profiles WHERE id=?", [profileId]);
      expect({
        leavesThisYear: Number(crossMonthBalances?.leaves_this_year),
        remainingVl: Number(crossMonthBalances?.remaining_vl),
      }).toEqual({ leavesThisYear: 6, remainingVl: 0 });
      session.current = "employee";
      expect((await getMyAttendance()).logs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ date: "2026-02-28", code: "V" }),
          expect.objectContaining({ date: "2026-03-01", code: "V" }),
        ]),
      );

      const secret =
        process.env["HRDO_SHEETS_WEBHOOK_SECRET"] ?? "synthetic-sheets-secret-1234567890";
      process.env["HRDO_SHEETS_WEBHOOK_SECRET"] = secret;
      const response = await leaveTrackerJobs(
        new Request("http://isolated/api/webhooks/leave-tracker", {
          headers: { "x-hrdo-webhook-secret": secret },
        }),
      );
      const jobsResponse = await response.json();
      expect(jobsResponse.jobs.some((job: { id: string }) => job.id === successId)).toBe(false);
      expect(jobsResponse.jobs.some((job: { id: string }) => job.id === secondId)).toBe(false);
      const ack = await leaveTrackerJobs(
        new Request("http://isolated/api/webhooks/leave-tracker", {
          method: "POST",
          headers: { "x-hrdo-webhook-secret": secret },
          body: JSON.stringify({ id: successId, utilized: { sl: 0, vl: 0 } }),
        }),
      );
      expect(ack.status).toBe(400);
      // Phase 6.3 occupied-cell regression: the workbook keeps B8 while the DB date is free.
      await run(
        "UPDATE attendance_leave_incidents SET is_active=0 WHERE profile_id=? AND incident_date='2026-01-01'",
        [profileId],
      );
      await run(
        `INSERT INTO attendance_workbook_connectors
        (id,workbook_id,token_hash,created_by,workstation_name) VALUES (?,?,?,?,?)`,
        [
          connectorId,
          workbookId,
          createHash("sha256").update(connectorId).digest("hex"),
          actors.hr,
          "Synthetic HR",
        ],
      );
      await run(
        `INSERT INTO attendance_workbook_leases
        (id,workbook_id,connector_id,user_id,workstation_name,expires_at)
        VALUES (?,?,?,?,?,DATE_ADD(CURRENT_TIMESTAMP(3),INTERVAL 5 MINUTE))`,
        [leaseId, workbookId, connectorId, actors.hr, "Synthetic HR"],
      );
      await submit(occupiedId, "2026-01-01", "E");
      const [failed] = await all<
        Array<RowDataPacket & { sync_status: string; sync_error: string }>
      >("SELECT sync_status,sync_error FROM leave_requests WHERE id=?", [occupiedId]);
      expect(failed?.sync_status).toBe("excel_error");
      expect(failed?.sync_error).toContain("being edited");
      await run(
        "UPDATE attendance_workbook_leases SET released_at=CURRENT_TIMESTAMP(3) WHERE id=?",
        [leaseId],
      );
      expect((await processIsolatedLeaveWriteBack(occupiedId)).status).toBe("FAILED");
      const [occupied] = await all<
        Array<RowDataPacket & { sync_status: string; sync_error: string }>
      >("SELECT sync_status,sync_error FROM leave_requests WHERE id=?", [occupiedId]);
      expect(occupied?.sync_status).toBe("excel_conflict");
      expect(occupied?.sync_error).toContain("Occupied STAFF!B8");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await runIsolatedLeaveWriteBackSweep();
      const [stillConflict] = await all<Array<RowDataPacket & { sync_status: string }>>(
        "SELECT sync_status FROM leave_requests WHERE id=?",
        [occupiedId],
      );
      expect(stillConflict?.sync_status).toBe("excel_conflict");
      const [latest] = await all<Array<RowDataPacket & { id: string }>>(
        "SELECT id FROM attendance_workbook_versions WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1",
        [workbookId],
      );
      expect(latest?.id).toBe(crossMonthId);
    } finally {
      await run("DELETE FROM attendance_workbook_leases WHERE workbook_id=?", [workbookId]);
      await run("DELETE FROM attendance_workbook_connectors WHERE workbook_id=?", [workbookId]);
      for (const id of jobs) {
        await run("DELETE FROM leave_request_days WHERE request_id=?", [id]);
        await run("DELETE FROM leave_requests WHERE id=?", [id]);
      }
      await run("DELETE FROM attendance_workbook_sync_audit_events WHERE actor_id IN (?)", [
        Object.values(actors),
      ]);
      await run(
        "DELETE FROM attendance_incident_responses WHERE incident_id IN (SELECT id FROM attendance_leave_incidents WHERE profile_id=?)",
        [profileId],
      );
      await run("DELETE FROM attendance_leave_incidents WHERE profile_id=?", [profileId]);
      await run("DELETE FROM attendance_workbook_versions WHERE workbook_id=?", [workbookId]);
      await run("DELETE FROM attendance_workbook_registry WHERE id=?", [workbookId]);
      await run("DELETE FROM attendance_workbook_cycles WHERE id=?", [cycleId]);
      await run("DELETE FROM attendance_workday_calendars WHERE department_group='NON_TEACHING'");
      await run("DELETE FROM hr_sheet_profiles WHERE id=?", [profileId]);
      await run("DELETE FROM users WHERE id IN (?)", [Object.values(actors)]);
      await rm(path.dirname(registered), { recursive: true, force: true });
    }
  },
  240_000,
);
