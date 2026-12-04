import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { attendanceLeaveType } from "@/lib/late-absences";

const root = process.env["LOA_PHASE5_ACCEPTANCE_ROOT"];
const httpUrl = process.env["LOA_PHASE5_HTTP_URL"];
const phase5Session = vi.hoisted(() => ({
  userId: "",
  email: "",
  role: "EMPLOYEE",
  accountRole: "requisitioner",
}));

vi.stubGlobal("window", undefined);
afterAll(() => vi.unstubAllGlobals());

vi.mock("@/server/attendance-auth", () => ({
  requireAttendanceSession: async () => ({
    id: phase5Session.userId,
    name: "Phase Five Test Employee",
    email: phase5Session.email,
    department: "Phase Five Test",
    role: phase5Session.role,
    accountRole: phase5Session.accountRole,
    hrdoUserId: null,
    mustChangePassword: false,
    needsProfileCompletion: false,
    canChangePassword: true,
  }),
  attendanceViewer: async () => ({
    id: phase5Session.userId,
    name: "Phase Five Test Employee",
    email: phase5Session.email,
    department: "Phase Five Test",
    role: phase5Session.role,
    accountRole: phase5Session.accountRole,
    hrdoUserId: null,
    mustChangePassword: false,
    needsProfileCompletion: false,
    canChangePassword: true,
  }),
}));

it.skipIf(!root)(
  "audits an existing disposable XLSM version idempotently without operational writes",
  async () => {
    const state = JSON.parse(await readFile(path.join(root!, "isolated-db.json"), "utf8")) as {
      database: string;
      host: string;
      port: number;
      user: string;
      password: string;
    };
    if (
      !/^loa_attendance_test_[a-z0-9]+$/.test(state.database) ||
      !path.resolve(root!).toLowerCase().includes("attendance-desktop\\acceptance-")
    ) {
      throw new Error(
        "Record-sync write test requires the disposable attendance database and acceptance directory.",
      );
    }
    Object.assign(process.env, {
      DB_HOST: state.host,
      DB_PORT: String(state.port),
      DB_USER: state.user,
      DB_PASSWORD: state.password,
      DB_NAME: state.database,
    });
    const { all } = await import("@/server/db");
    const { auditUploadedWorkbookRecords } =
      await import("@/server/attendance-workbook-record-sync");
    const workbookId = "3fd4590d-18c3-42a4-b748-0f2779b2a63d";
    const versionId = "98d729de-b3a8-4d17-8170-07f48f1f1862";
    const operationId = "cff0e823-565f-4e17-8312-f9f11379cedf";
    const [row] = await all<
      Array<
        import("mysql2/promise").RowDataPacket & {
          created_by: string;
          cycle_id: string;
          operation_id: string;
        }
      >
    >(
      `SELECT v.created_by,r.cycle_id,o.operation_id FROM attendance_workbook_versions v
      JOIN attendance_workbook_registry r ON r.id=v.workbook_id
      JOIN attendance_workbook_connector_operations o ON o.version_id=v.id
      WHERE v.id=? AND v.workbook_id=? AND o.operation_id=?`,
      [versionId, workbookId, operationId],
    );
    if (!row) throw new Error("The disposable acceptance version is missing.");
    const [before] = await all<
      Array<
        import("mysql2/promise").RowDataPacket & {
          profiles: number;
          incidents: number;
          requests: number;
        }
      >
    >(`SELECT (SELECT COUNT(*) FROM hr_sheet_profiles) AS profiles,
    (SELECT COUNT(*) FROM attendance_leave_incidents) AS incidents,
    (SELECT COUNT(*) FROM leave_requests) AS requests`);
    const file = path.join(
      root!,
      "workbooks",
      "registered",
      row.cycle_id,
      workbookId,
      `${versionId}.xlsm`,
    );
    const input = {
      root: path.join(root!, "workbooks"),
      workbookId,
      versionId,
      operationId,
      actorId: row.created_by,
      group: "NON_TEACHING" as const,
      bytes: await readFile(file),
    };
    await auditUploadedWorkbookRecords(input);
    await auditUploadedWorkbookRecords(input);
    const events = await all<
      Array<
        import("mysql2/promise").RowDataPacket & {
          event_type: string;
          rows_seen: number;
          changes_detected: number;
          details: string;
        }
      >
    >(
      "SELECT event_type,rows_seen,changes_detected,details FROM attendance_workbook_sync_audit_events WHERE operation_id=? AND event_key=?",
      [operationId, `records:${versionId}`],
    );
    const [after] = await all<
      Array<
        import("mysql2/promise").RowDataPacket & {
          profiles: number;
          incidents: number;
          requests: number;
        }
      >
    >(`SELECT (SELECT COUNT(*) FROM hr_sheet_profiles) AS profiles,
    (SELECT COUNT(*) FROM attendance_leave_incidents) AS incidents,
    (SELECT COUNT(*) FROM leave_requests) AS requests`);
    expect(after).toEqual(before);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event_type: "BLOCKED", changes_detected: 0 });
    expect(events[0]!.rows_seen).toBeGreaterThan(250);
    const details =
      typeof events[0]!.details === "string" ? JSON.parse(events[0]!.details) : events[0]!.details;
    expect(details.blockers).toEqual(
      expect.arrayContaining([
        "HR_CALENDAR_VALIDATION_REQUIRED",
        "ATTENDANCE_SOURCE_ARBITRATION_REQUIRED",
        "WORKBOOK_EXTRACTION_REVIEW_REQUIRED",
      ]),
    );
    expect(details.issueCount).toBeGreaterThan(0);
  },
);

it.skipIf(!root)(
  "writes recalculated XLSM records transactionally and updates the existing dashboard and portal reads",
  async () => {
    const state = JSON.parse(await readFile(path.join(root!, "isolated-db.json"), "utf8")) as {
      database: string;
      host: string;
      port: number;
      user: string;
      password: string;
    };
    if (
      state.database !== "loa_attendance_test_ac0836fd7f4cd77d" ||
      path.basename(path.dirname(path.resolve(root!))) !== "attendance-desktop"
    ) {
      throw new Error("Phase 5 record writes require the exact isolated acceptance database.");
    }
    Object.assign(process.env, {
      LOA_PHASE5_ACCEPTANCE_ROOT: root,
      DB_HOST: state.host,
      DB_PORT: String(state.port),
      DB_USER: state.user,
      DB_PASSWORD: state.password,
      DB_NAME: state.database,
    });
    const { all, run } = await import("@/server/db");
    const { applyIsolatedAttendanceWorkbookFixture } =
      await import("@/server/attendance-workbook-record-sync");
    const userId = randomUUID();
    const profileId = randomUUID();
    const email = `phase5-${userId}@lyceumofalabang.edu.ph`;
    const actorId = userId;
    const fixtureDirectory = path.join(root!, "phase5-test", "fixtures");
    const versions = new Map<string, string>();
    for (const fixture of [
      "records-v1.xlsm",
      "records-v2.xlsm",
      "records-v3.xlsm",
      "records-invalid.xlsm",
    ]) {
      versions.set(
        fixture,
        createHash("sha256")
          .update(await readFile(path.join(fixtureDirectory, fixture)))
          .digest("hex"),
      );
    }
    const [existing] = await all<Array<import("mysql2/promise").RowDataPacket & { id: string }>>(
      "SELECT id FROM hr_sheet_profiles WHERE department_group='NON_TEACHING' AND sheet_row_number=8",
    );
    if (existing) throw new Error("STAFF row 8 is already occupied in the isolated database.");
    try {
      await run(
        `INSERT INTO users (id,name,email,password_hash,role,department)
         VALUES (?, 'Phase Five Test Employee', ?, 'test-only-no-login', 'requisitioner', 'Testing')`,
        [userId, email],
      );
      await run(
        `INSERT INTO hr_sheet_profiles
         (id,department_group,sheet_row_number,full_name,normalized_full_name,name_key,
          claimed_by_user_id,is_active,cycle_start,cycle_end,leaves_this_month,leaves_this_year,
          remaining_el,remaining_sl,remaining_vl,remaining_bl,remarks,synced_at)
         VALUES (?,'NON_TEACHING',8,'PHASE5TEST, EMPLOYEE','PHASE5TEST EMPLOYEE',
          'PHASE5TEST,EMPLOYEE',?,1,'2026-01-01','2026-12-31',0,0,5,5,5,1,NULL,CURRENT_TIMESTAMP(3))`,
        [profileId, userId],
      );
      phase5Session.userId = userId;
      phase5Session.email = email;
      phase5Session.role = "EMPLOYEE";
      phase5Session.accountRole = "requisitioner";

      expect(
        await applyIsolatedAttendanceWorkbookFixture({ fixture: "records-v1.xlsm", actorId }),
      ).toMatchObject({
        status: "APPLIED",
        duplicate: false,
      });
      expect(
        await applyIsolatedAttendanceWorkbookFixture({ fixture: "records-v1.xlsm", actorId }),
      ).toMatchObject({ status: "APPLIED", duplicate: true, changesApplied: 0 });

      await run("UPDATE hr_sheet_profiles SET remaining_sl=9 WHERE id=?", [profileId]);
      await expect(
        applyIsolatedAttendanceWorkbookFixture({ fixture: "records-v2.xlsm", actorId }),
      ).rejects.toThrow("Workbook balances changed since the validated baseline.");
      await run("UPDATE hr_sheet_profiles SET remaining_sl=4 WHERE id=?", [profileId]);

      process.env["LOA_PHASE5_TEST_FAIL_AFTER_MUTATIONS"] = "1";
      await expect(
        applyIsolatedAttendanceWorkbookFixture({ fixture: "records-v2.xlsm", actorId }),
      ).rejects.toThrow("Injected isolated acceptance transaction failure.");
      delete process.env["LOA_PHASE5_TEST_FAIL_AFTER_MUTATIONS"];
      const [rolledBack] = await all<
        Array<
          import("mysql2/promise").RowDataPacket & {
            leaves_this_year: string;
            incident_count: number;
          }
        >
      >(
        `SELECT p.leaves_this_year,
         (SELECT COUNT(*) FROM attendance_leave_incidents i
          WHERE i.profile_id=p.id AND i.is_active=1) AS incident_count
         FROM hr_sheet_profiles p WHERE p.id=?`,
        [profileId],
      );
      expect(Number(rolledBack!.leaves_this_year)).toBe(2);
      expect(rolledBack!.incident_count).toBe(2);

      expect(
        await applyIsolatedAttendanceWorkbookFixture({ fixture: "records-v2.xlsm", actorId }),
      ).toMatchObject({ status: "APPLIED", duplicate: false });
      expect(
        await applyIsolatedAttendanceWorkbookFixture({ fixture: "records-v2.xlsm", actorId }),
      ).toMatchObject({ status: "APPLIED", duplicate: true, changesApplied: 0 });
      expect(
        await applyIsolatedAttendanceWorkbookFixture({ fixture: "records-v3.xlsm", actorId }),
      ).toMatchObject({ status: "APPLIED", duplicate: false });
      const [profile] = await all<
        Array<
          import("mysql2/promise").RowDataPacket & {
            leaves_this_year: string;
            remaining_el: string;
            remaining_sl: string;
            remaining_vl: string;
            remaining_bl: string;
          }
        >
      >(
        `SELECT leaves_this_year,remaining_el,remaining_sl,remaining_vl,remaining_bl
         FROM hr_sheet_profiles WHERE id=?`,
        [profileId],
      );
      expect([
        Number(profile!.leaves_this_year),
        Number(profile!.remaining_el),
        Number(profile!.remaining_sl),
        Number(profile!.remaining_vl),
        Number(profile!.remaining_bl),
      ]).toEqual([2, 5, 5, 4, 1]);
      const incidents = await all<
        Array<
          import("mysql2/promise").RowDataPacket & {
            incident_date: string;
            code: string;
            revision: number;
            is_active: number;
          }
        >
      >(
        `SELECT incident_date,code,revision,is_active FROM attendance_leave_incidents
         WHERE profile_id=? ORDER BY incident_date`,
        [profileId],
      );
      expect(incidents).toHaveLength(3);
      expect(
        incidents.map((incident) => ({
          date: String(incident.incident_date).slice(0, 10),
          code: incident.code,
          revision: incident.revision,
          active: Boolean(incident.is_active),
        })),
      ).toEqual([
        { date: "2026-01-01", code: "E", revision: 2, active: true },
        { date: "2026-02-01", code: "S", revision: 2, active: false },
        { date: "2026-02-02", code: "V", revision: 1, active: true },
      ]);
      expect(
        await applyIsolatedAttendanceWorkbookFixture({
          fixture: "records-invalid.xlsm",
          actorId,
        }),
      ).toMatchObject({ status: "BLOCKED" });

      const { getMyAttendance, getAttendanceAdmin } = await import("@/server/attendance");
      const portal = await getMyAttendance();
      expect(portal.profile).toMatchObject({
        remainingEl: 5,
        remainingSl: 5,
        remainingVl: 4,
        remainingBl: 1,
        leavesThisYear: 2,
      });
      expect(portal.logs.map((log) => `${log.date}:${log.code}`)).toEqual([
        "2026-02-02:V",
        "2026-01-01:E",
      ]);
      phase5Session.role = "HRDO_ADMIN";
      const dashboard = await getAttendanceAdmin();
      const employee = dashboard.employees.find((record) => record.id === profileId);
      expect(employee).toMatchObject({
        leavesThisYear: 2,
        remainingEl: 5,
        remainingSl: 5,
        remainingVl: 4,
        remainingBl: 1,
        incidents: [
          { date: "2026-02-02", code: "V" },
          { date: "2026-01-01", code: "E" },
        ],
      });

      const auditEvents = await all<
        Array<import("mysql2/promise").RowDataPacket & { event_type: string }>
      >(
        "SELECT event_type FROM attendance_workbook_sync_audit_events WHERE source_version IN (?,?,?,?)",
        [...versions.values()],
      );
      expect(auditEvents.map((event) => event.event_type)).toEqual(
        expect.arrayContaining(["APPLIED", "CONFLICT", "FAILED", "BLOCKED"]),
      );
    } finally {
      delete process.env["LOA_PHASE5_TEST_FAIL_AFTER_MUTATIONS"];
      await run(
        `DELETE FROM attendance_incident_responses
         WHERE incident_id IN (SELECT id FROM attendance_leave_incidents WHERE profile_id=?)`,
        [profileId],
      );
      await run("DELETE FROM attendance_leave_incidents WHERE profile_id=?", [profileId]);
      await run("DELETE FROM attendance_workbook_sync_audit_events WHERE actor_id=?", [actorId]);
      await run("DELETE FROM hr_sheet_profiles WHERE id=?", [profileId]);
      await run("DELETE FROM users WHERE id=?", [userId]);
      phase5Session.userId = "";
      phase5Session.email = "";
    }
  },
  30_000,
);

it.skipIf(!root || !httpUrl)(
  "automatically processes records after a native-Excel fixture is uploaded through the isolated connector HTTP route",
  async () => {
    const state = JSON.parse(await readFile(path.join(root!, "isolated-db.json"), "utf8")) as {
      database: string;
      host: string;
      port: number;
      user: string;
      password: string;
    };
    if (state.database !== "loa_attendance_test_ac0836fd7f4cd77d") {
      throw new Error("Connector HTTP acceptance requires the exact isolated database.");
    }
    Object.assign(process.env, {
      LOA_PHASE5_ACCEPTANCE_ROOT: root,
      DB_HOST: state.host,
      DB_PORT: String(state.port),
      DB_USER: state.user,
      DB_PASSWORD: state.password,
      DB_NAME: state.database,
      ATTENDANCE_WORKBOOK_DIR: path.join(root!, "workbooks"),
    });
    const { all, run } = await import("@/server/db");
    const userId = randomUUID();
    const profileId = randomUUID();
    const cycleId = randomUUID();
    const workbookId = randomUUID();
    const baseVersionId = randomUUID();
    const connectorId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const email = `phase5-connector-${userId}@lyceumofalabang.edu.ph`;
    const fixtureDirectory = path.join(root!, "phase5-test", "fixtures");
    const readFixture = (name: string) => readFile(path.join(fixtureDirectory, name));
    const baseBytes = await readFixture("records-v1.xlsm");
    const baseSha256 = createHash("sha256").update(baseBytes).digest("hex");
    const hashes = new Map<string, string>();
    for (const name of ["records-v2.xlsm", "records-v3.xlsm", "records-invalid.xlsm"]) {
      hashes.set(
        name,
        createHash("sha256")
          .update(await readFixture(name))
          .digest("hex"),
      );
    }
    const workbookDirectory = path.join(root!, "workbooks", "registered", cycleId, workbookId);
    const basePath = path.join(workbookDirectory, `${baseVersionId}.xlsm`);
    const endpoint = new URL("/api/attendance/workbook-connector", httpUrl);
    const sendFixture = async (name: string, operationId: string, versionId: string) => {
      const bytes = await readFixture(name);
      return fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          operationId,
          baseVersionId: versionId,
          fileBase64: bytes.toString("base64"),
        }),
      });
    };

    try {
      const [existing] = await all<Array<import("mysql2/promise").RowDataPacket & { id: string }>>(
        "SELECT id FROM hr_sheet_profiles WHERE department_group='NON_TEACHING' AND sheet_row_number=8",
      );
      if (existing) throw new Error("STAFF row 8 is already occupied in the isolated database.");
      await mkdir(workbookDirectory, { recursive: true });
      await writeFile(basePath, baseBytes, { flag: "wx", mode: 0o600 });
      await run(
        `INSERT INTO users (id,name,email,password_hash,role,department,is_super_admin)
         VALUES (?,'Phase Five Connector Test',?,'test-only-no-login','admin','Testing',1)`,
        [userId, email],
      );
      await run(
        `INSERT INTO attendance_workbook_cycles
         (id,cycle_type,cycle_label,starts_on,ends_on,created_by)
         VALUES (?,'CALENDAR_YEAR',?,'2026-01-01','2026-12-31',?)`,
        [cycleId, `PHASE5-${cycleId}`, userId],
      );
      await run(
        `INSERT INTO attendance_workbook_registry (id,cycle_id,department_group,created_by)
         VALUES (?,?,'NON_TEACHING',?)`,
        [workbookId, cycleId, userId],
      );
      await run(
        `INSERT INTO attendance_workbook_versions
         (id,workbook_id,version_number,original_filename,sha256,byte_size,created_by)
         VALUES (?, ?, 1, 'records-v1.xlsm', ?, ?, ?)`,
        [baseVersionId, workbookId, baseSha256, baseBytes.length, userId],
      );
      await run(
        `INSERT INTO attendance_workbook_connectors (id,workbook_id,token_hash,created_by)
         VALUES (?,?,?,?)`,
        [connectorId, workbookId, createHash("sha256").update(token).digest("hex"), userId],
      );
      await run(
        `INSERT INTO hr_sheet_profiles
         (id,department_group,sheet_row_number,full_name,normalized_full_name,name_key,
          claimed_by_user_id,is_active,cycle_start,cycle_end,leaves_this_month,leaves_this_year,
          remaining_el,remaining_sl,remaining_vl,remaining_bl,remarks,synced_at)
         VALUES (?,'NON_TEACHING',8,'PHASE5TEST, EMPLOYEE','PHASE5TEST EMPLOYEE',
          'PHASE5TEST,EMPLOYEE',?,1,'2026-01-01','2026-12-31',0,2,6,4,4,1,NULL,CURRENT_TIMESTAMP(3))`,
        [profileId, userId],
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

      const v2OperationId = randomUUID();
      const v2Response = await sendFixture("records-v2.xlsm", v2OperationId, baseVersionId);
      expect(v2Response.status).toBe(200);
      const v2 = await v2Response.json();
      expect(v2).toMatchObject({
        status: "WORKBOOK_SYNCED",
        recordSync: { status: "APPLIED" },
      });
      expect(v2.sha256).toBe(hashes.get("records-v2.xlsm"));
      const [v2Row] = await all<
        Array<import("mysql2/promise").RowDataPacket & { id: string; version_number: number }>
      >(
        "SELECT id,version_number FROM attendance_workbook_versions WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1",
        [workbookId],
      );
      expect(v2Row?.version_number).toBe(2);
      const [profile] = await all<
        Array<
          import("mysql2/promise").RowDataPacket & {
            leaves_this_year: string;
            remaining_el: string;
            remaining_sl: string;
            remaining_vl: string;
            remaining_bl: string;
          }
        >
      >(
        `SELECT leaves_this_year,remaining_el,remaining_sl,remaining_vl,remaining_bl
         FROM hr_sheet_profiles WHERE id=?`,
        [profileId],
      );
      expect([
        Number(profile!.leaves_this_year),
        Number(profile!.remaining_el),
        Number(profile!.remaining_sl),
        Number(profile!.remaining_vl),
        Number(profile!.remaining_bl),
      ]).toEqual([3, 5, 4, 4, 1]);

      const duplicateResponse = await sendFixture("records-v2.xlsm", randomUUID(), v2.versionId);
      expect(duplicateResponse.status).toBe(200);
      expect(await duplicateResponse.json()).toMatchObject({
        status: "WORKBOOK_SYNCED",
        recordSync: { status: "APPLIED" },
        duplicate: true,
      });
      const [afterDuplicate] = await all<
        Array<
          import("mysql2/promise").RowDataPacket & {
            leaves_this_year: string;
            remaining_el: string;
            remaining_sl: string;
            remaining_vl: string;
            remaining_bl: string;
          }
        >
      >(
        `SELECT leaves_this_year,remaining_el,remaining_sl,remaining_vl,remaining_bl
         FROM hr_sheet_profiles WHERE id=?`,
        [profileId],
      );
      expect([
        Number(afterDuplicate!.leaves_this_year),
        Number(afterDuplicate!.remaining_el),
        Number(afterDuplicate!.remaining_sl),
        Number(afterDuplicate!.remaining_vl),
        Number(afterDuplicate!.remaining_bl),
      ]).toEqual([3, 5, 4, 4, 1]);

      const v3Response = await sendFixture("records-v3.xlsm", randomUUID(), v2.versionId);
      expect(v3Response.status).toBe(200);
      const v3 = await v3Response.json();
      expect(v3).toMatchObject({
        status: "WORKBOOK_SYNCED",
        recordSync: { status: "APPLIED" },
      });
      expect(v3.sha256).toBe(hashes.get("records-v3.xlsm"));
      const [active] = await all<Array<import("mysql2/promise").RowDataPacket & { count: number }>>(
        "SELECT COUNT(*) AS count FROM attendance_leave_incidents WHERE profile_id=? AND is_active=1",
        [profileId],
      );
      expect(active?.count).toBe(2);
      phase5Session.userId = userId;
      phase5Session.email = email;
      const { getMyAttendance, getAttendanceAdmin } = await import("@/server/attendance");
      const portal = await getMyAttendance();
      expect(portal.profile).toMatchObject({
        leavesThisYear: 2,
        remainingEl: 5,
        remainingSl: 5,
        remainingVl: 4,
        remainingBl: 1,
      });
      phase5Session.role = "HRDO_ADMIN";
      const dashboard = await getAttendanceAdmin();
      expect(dashboard.employees.find((employee) => employee.id === profileId)).toMatchObject({
        leavesThisYear: 2,
        remainingEl: 5,
        remainingSl: 5,
        remainingVl: 4,
        remainingBl: 1,
        incidents: [
          { date: "2026-02-02", code: "V" },
          { date: "2026-01-01", code: "E" },
        ],
      });
      phase5Session.role = "EMPLOYEE";

      const invalidResponse = await sendFixture("records-invalid.xlsm", randomUUID(), v3.versionId);
      expect(invalidResponse.status).toBe(200);
      const invalid = await invalidResponse.json();
      expect(invalid).toMatchObject({
        status: "WORKBOOK_SYNCED",
        recordSync: { status: "PENDING_VALIDATION" },
      });
      const [invalidVersion] = await all<
        Array<import("mysql2/promise").RowDataPacket & { id: string }>
      >(
        "SELECT id FROM attendance_workbook_versions WHERE workbook_id=? ORDER BY version_number DESC LIMIT 1",
        [workbookId],
      );
      const [invalidAudit] = await all<
        Array<import("mysql2/promise").RowDataPacket & { event_type: string }>
      >("SELECT event_type FROM attendance_workbook_sync_audit_events WHERE event_key=?", [
        `records:${invalidVersion!.id}`,
      ]);
      expect(invalidAudit?.event_type).toBe("BLOCKED");
    } finally {
      await run(
        `DELETE FROM attendance_incident_responses
         WHERE incident_id IN (SELECT id FROM attendance_leave_incidents WHERE profile_id=?)`,
        [profileId],
      );
      await run("DELETE FROM attendance_leave_incidents WHERE profile_id=?", [profileId]);
      await run("DELETE FROM attendance_workbook_sync_audit_events WHERE actor_id=?", [userId]);
      await run("DELETE FROM hr_sheet_profiles WHERE id=?", [profileId]);
      await run("DELETE FROM attendance_workbook_connector_operations WHERE connector_id=?", [
        connectorId,
      ]);
      await run("DELETE FROM attendance_workbook_connectors WHERE id=?", [connectorId]);
      await run("DELETE FROM attendance_workbook_versions WHERE workbook_id=?", [workbookId]);
      await run("DELETE FROM attendance_workbook_registry WHERE id=?", [workbookId]);
      await run("DELETE FROM attendance_workbook_cycles WHERE id=?", [cycleId]);
      await run("DELETE FROM users WHERE id=?", [userId]);
      await rm(workbookDirectory, { recursive: true, force: true });
      phase5Session.userId = "";
      phase5Session.email = "";
      phase5Session.role = "EMPLOYEE";
    }
  },
  60_000,
);
