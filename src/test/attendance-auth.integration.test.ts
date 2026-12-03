import { randomBytes, randomUUID } from "node:crypto";
import type { RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getCookie, setCookie, deleteCookie, getRequestHeader } from "@tanstack/react-start/server";
import { all, getPool, run } from "@/server/db";
import {
  attendanceViewer,
  createAttendanceSession,
  ensureAttendanceGoogleAccount,
  attendanceLogin,
  attendanceLogout,
  completeAttendanceProfile,
  changeAttendancePassword,
  ATTENDANCE_SESSION_COOKIE,
} from "@/server/attendance-auth";
import { login, viewer, createSession, requireTransportViewer } from "@/server/auth";
import { permissionLogin, permissionViewer } from "@/server/permission/auth";
import { hrdoLogin, hrdoViewer, ensureHrdoGoogleAccount } from "@/server/hrdo/auth";
import { listRequests } from "@/server/requests";
import { listAdminReceipts } from "@/server/admin-receipts";
import { hashPassword } from "@/server/password";
import { attendanceExcelBrowser, attendanceExcelDevice } from "@/server/attendance-excel-devices";
import { attendanceExcelIdentityProof } from "@/server/attendance-excel-identity";
import { verifyLaunchTicket } from "../../scripts/attendance-excel-verify-identity.mjs";
import {
  attendanceDestination,
  attendanceTrackerAllowed,
  safeAttendanceTarget,
} from "@/lib/attendance-access";
import {
  getAttendanceWorkbookConnectorState,
  listAttendanceTrackers,
  listAttendanceWorkbookRegistry,
} from "@/server/attendance-workbook-registry";

vi.mock("@tanstack/react-start/server", () => ({
  getCookie: vi.fn(),
  setCookie: vi.fn(),
  deleteCookie: vi.fn(),
  getRequestHeader: vi.fn(),
  getRequestIP: vi.fn(),
}));
vi.mock("@/server/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/env")>();
  return {
    ...actual,
    serverEnv: (key: string) =>
      key === "DB_PASSWORD" ? (process.env["DB_PASSWORD"] ?? "") : actual.serverEnv(key),
  };
});
const safe =
  process.env["ATTENDANCE_TEST_DB_SAFE"] === "1" &&
  /^loa_attendance_test_[a-f0-9]{16}$/.test(process.env["DB_NAME"] ?? "");
const email = "scope.employee@lyceumalabang.edu.ph";
const password = "TestScopeOnly!2026";
let cookies: Record<string, string>;

describe.skipIf(!safe)("Attendance portal authentication and scope", () => {
  beforeAll(async () => {
    const rows = await all("SELECT DATABASE() AS name");
    if (
      rows[0]?.["name"] !== process.env["DB_NAME"] ||
      !/^loa_attendance_test_/.test(String(rows[0]?.["name"]))
    )
      throw new Error("Refusing to run outside the disposable test database.");
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    cookies = {};
    vi.mocked(getCookie).mockImplementation((name) => cookies[name]);
    vi.mocked(setCookie).mockImplementation((name, value) => {
      cookies[name] = value;
    });
    vi.mocked(deleteCookie).mockImplementation((name) => {
      delete cookies[name];
    });
    await run("DELETE FROM attendance_sessions");
    await run("DELETE FROM attendance_only_accounts");
    // Remove only this suite's deliberately created identity, never other fixtures.
    await run(
      "DELETE FROM permission_sessions WHERE user_id IN (SELECT id FROM users WHERE email = ?)",
      [email],
    );
    await run("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE email = ?)", [
      email,
    ]);
    await run(
      "DELETE FROM hrdo_sessions WHERE user_id IN (SELECT id FROM hrdo_users WHERE email = ?)",
      [email],
    );
    await run("DELETE FROM users WHERE email = ?", [email]);
    await run("DELETE FROM hrdo_users WHERE email = ?", [email]);
  });
  afterAll(async () => {
    await (await getPool()).end();
    delete (globalThis as { __loaDbPoolPromise?: unknown }).__loaDbPoolPromise;
  });

  async function newAttendanceAccount() {
    const id = await ensureAttendanceGoogleAccount(email, "Attendance Only Employee");
    await run("UPDATE users SET password_hash = ? WHERE id = ?", [
      await hashPassword(password),
      id,
    ]);
    return id;
  }

  it("provisions only an attendance identity, with no COE account or other session", async () => {
    const id = await newAttendanceAccount();
    expect(
      await all("SELECT user_id FROM attendance_only_accounts WHERE user_id = ?", [id]),
    ).toHaveLength(1);
    expect(await all("SELECT id FROM hrdo_users WHERE email = ?", [email])).toHaveLength(0);
    expect(await all("SELECT id FROM sessions WHERE user_id = ?", [id])).toHaveLength(0);
    expect(await all("SELECT id FROM permission_sessions WHERE user_id = ?", [id])).toHaveLength(0);
  });

  it("issues only loa_attendance_session when using an existing password", async () => {
    const id = await newAttendanceAccount();
    expect(await attendanceLogin({ email, password, redirect: "/requests" })).toEqual({
      destination: "/leaves",
    });
    expect(Object.keys(cookies)).toEqual([ATTENDANCE_SESSION_COOKIE]);
    expect((await attendanceViewer())?.id).toBe(id);
    const rows = await all("SELECT token_hash FROM attendance_sessions WHERE user_id = ?", [id]);
    expect(String(rows[0]?.["token_hash"])).toHaveLength(64);
    expect(rows[0]?.["token_hash"]).not.toBe(cookies[ATTENDANCE_SESSION_COOKIE]);
  });

  it("returns the destination before the new session cookie is readable from the request", async () => {
    await newAttendanceAccount();
    // In the real server, setCookie writes the response while getCookie still reads
    // the incoming request, so the freshly issued session is not visible yet.
    vi.mocked(setCookie).mockImplementation(() => {});
    await expect(attendanceLogin({ email, password })).resolves.toEqual({
      destination: "/leaves",
    });
  });

  it("rejects attendance-only credentials at VHTT, Permission Slip and COE login", async () => {
    const id = await newAttendanceAccount();
    await expect(login({ email, password })).rejects.toThrow("limited to Leave & Attendance");
    await expect(createSession(id)).rejects.toThrow("limited to Leave & Attendance");
    await expect(permissionLogin({ email, password })).rejects.toThrow(
      "limited to Leave & Attendance",
    );
    await expect(hrdoLogin({ email, password })).rejects.toThrow("limited to Leave & Attendance");
    await expect(ensureHrdoGoogleAccount(email)).rejects.toThrow("limited to Leave & Attendance");
    expect(await all("SELECT id FROM sessions WHERE user_id = ?", [id])).toHaveLength(0);
  });

  it("an attendance cookie grants no transport, COE or Permission Slip API access", async () => {
    const id = await newAttendanceAccount();
    const session = await createAttendanceSession(id);
    cookies[ATTENDANCE_SESSION_COOKIE] = session.token;
    expect((await attendanceViewer())?.role).toBe("EMPLOYEE");
    expect(await viewer()).toBeNull();
    expect(await permissionViewer()).toBeNull();
    expect(await hrdoViewer()).toBeNull();
    await expect(requireTransportViewer()).rejects.toThrow("sign in");
    await expect(listRequests({})).rejects.toThrow("sign in");
    await expect(listAdminReceipts({})).rejects.toThrow("sign in");
  });

  it("main/COE/Permission Slip cookies cannot authenticate attendance", async () => {
    const id = await newAttendanceAccount();
    const session = await createAttendanceSession(id);
    cookies = {
      loa_session: session.token,
      loa_hrdo_session: session.token,
      loa_permission_session: session.token,
    };
    expect(await attendanceViewer()).toBeNull();
    expect(await all("SELECT id FROM attendance_sessions WHERE user_id = ?", [id])).toHaveLength(1);
  });

  it("grants tracker access to ready internal HRDO staff while reserving settings for admins", async () => {
    const id = await newAttendanceAccount();
    await run("UPDATE users SET profile_complete=1, must_change_password=0 WHERE id=?", [id]);
    const session = await createAttendanceSession(id);
    cookies[ATTENDANCE_SESSION_COOKIE] = session.token;
    await expect(listAttendanceTrackers()).rejects.toThrow("Only authorized HRDO personnel");
    await run(
      "INSERT INTO hrdo_users (id,name,email,password_hash,role,is_external,must_change_password) VALUES (?, 'Internal HR', ?, 'test', 'hrdo_staff', 0, 0)",
      [randomUUID(), email],
    );
    const current = (await attendanceViewer())!;
    expect(attendanceDestination(current, "/leaves/attendance-tracker")).toBe(
      "/leaves/attendance-tracker",
    );
    expect(attendanceDestination(current, "/leaves/workbook-settings")).toBe("/leaves");
    await expect(listAttendanceTrackers()).resolves.toEqual(expect.any(Array));
    await expect(listAttendanceWorkbookRegistry()).rejects.toThrow("Only HRDO administrators");
    await run("UPDATE hrdo_users SET is_external=1 WHERE email=?", [email]);
    expect(attendanceTrackerAllowed(await attendanceViewer())).toBe(false);
    await expect(listAttendanceTrackers()).rejects.toThrow("Only authorized HRDO personnel");
  });

  it("pairs a device once, restricts the pairing receipt to its login, and rotates device credentials", async () => {
    const id = await newAttendanceAccount();
    await run("UPDATE users SET profile_complete=1,must_change_password=0 WHERE id=?", [id]);
    await run(
      "INSERT INTO hrdo_users (id,name,email,password_hash,role,is_external,must_change_password) VALUES (?, 'Internal HR', ?, 'test', 'hrdo_staff', 0, 0)",
      [randomUUID(), email],
    );
    const origin = "http://127.0.0.1:8081";
    vi.mocked(getRequestHeader).mockImplementation((name) =>
      name === "origin" ? origin : undefined,
    );
    const current = await createAttendanceSession(id);
    cookies[ATTENDANCE_SESSION_COOKIE] = current.token;
    const credential = randomBytes(32).toString("base64url");
    try {
      const pair = await attendanceExcelBrowser({ action: "pair", origin });
      expect(pair.serverId).toMatch(/^[a-f0-9]{64}$/);
      expect(new URL(pair.uri!).searchParams.get("origin")).toBe(origin);
      const ticket = new URL(pair.uri!).searchParams.get("ticket");
      const key = (await attendanceExcelIdentityProof(randomBytes(32).toString("base64url")))
        .publicKey;
      expect(() =>
        verifyLaunchTicket({
          action: "pair",
          origin,
          ticket: ticket!,
          signature: new URL(pair.uri!).searchParams.get("proof")!,
          publicKey: key,
        }),
      ).not.toThrow();
      const redeem = { action: "pair", origin, ticket, credential, name: "HR Test PC" };
      const device = await attendanceExcelDevice(redeem, null);
      if (!("id" in device)) throw new Error("Pairing did not return a device ID.");
      await expect(attendanceExcelDevice(redeem, null)).rejects.toThrow("no longer authorized");
      await expect(attendanceExcelBrowser({ action: "pair-status", id: pair.id })).resolves.toEqual(
        { deviceId: device.id },
      );
      const reconnect = await attendanceExcelBrowser({ action: "pair", origin });
      const reconnectTicket = new URL(reconnect.uri!).searchParams.get("ticket");
      await expect(
        attendanceExcelDevice(
          { action: "pair", origin, ticket: reconnectTicket, name: "HR Test PC" },
          credential,
        ),
      ).resolves.toEqual({ id: device.id });
      const [deviceCount] = await all<Array<RowDataPacket & { count: number }>>(
        "SELECT COUNT(*) AS count FROM attendance_excel_devices WHERE enrolled_by=?",
        [id],
      );
      expect(deviceCount?.count).toBe(1);
      const nextLogin = await createAttendanceSession(id);
      cookies[ATTENDANCE_SESSION_COOKIE] = nextLogin.token;
      await expect(attendanceExcelBrowser({ action: "pair-status", id: pair.id })).resolves.toEqual(
        { deviceId: null },
      );
      await expect(getAttendanceWorkbookConnectorState(credential)).rejects.toThrow(
        "no longer authorized",
      );
      await run(
        "UPDATE attendance_excel_devices SET renewed_at=DATE_SUB(NOW(),INTERVAL 2 DAY) WHERE id=?",
        [device.id],
      );
      const nextCredential = randomBytes(32).toString("base64url");
      const renew = { action: "renew", credential: nextCredential };
      await expect(attendanceExcelDevice(renew, credential)).resolves.toMatchObject({
        id: device.id,
      });
      await expect(attendanceExcelDevice(renew, credential)).resolves.toMatchObject({
        id: device.id,
      });
      await expect(attendanceExcelDevice({ action: "health" }, credential)).rejects.toThrow(
        "no longer authorized",
      );
      await expect(
        attendanceExcelDevice({ action: "health" }, nextCredential),
      ).resolves.toMatchObject({ id: device.id });
    } finally {
      vi.mocked(getRequestHeader).mockReset();
      await run("DELETE FROM attendance_excel_tickets WHERE user_id=?", [id]);
      await run("DELETE FROM attendance_excel_devices WHERE enrolled_by=?", [id]);
    }
  });

  it("blocks forged main sessions even when an attendance token is reused as loa_session", async () => {
    const id = await newAttendanceAccount();
    const session = await createAttendanceSession(id);
    await run(
      `INSERT INTO sessions (id,user_id,token_hash,expires_at)
      SELECT ?,user_id,token_hash,expires_at FROM attendance_sessions WHERE user_id = ?`,
      [randomUUID(), id],
    );
    cookies["loa_session"] = session.token;
    expect(await viewer()).toBeNull();
    expect(cookies["loa_session"]).toBeUndefined();
  });

  it("signs out only from attendance and preserves unrelated cookies", async () => {
    const id = await newAttendanceAccount();
    const session = await createAttendanceSession(id);
    cookies = {
      [ATTENDANCE_SESSION_COOKIE]: session.token,
      loa_session: "existing-main-cookie",
      loa_hrdo_session: "existing-coe-cookie",
    };
    await attendanceLogout();
    expect(cookies).toEqual({
      loa_session: "existing-main-cookie",
      loa_hrdo_session: "existing-coe-cookie",
    });
    expect(await all("SELECT id FROM attendance_sessions WHERE user_id = ?", [id])).toHaveLength(0);
  });

  it("rejects expired attendance sessions", async () => {
    const id = await newAttendanceAccount();
    const session = await createAttendanceSession(id);
    cookies[ATTENDANCE_SESSION_COOKIE] = session.token;
    await run(
      "UPDATE attendance_sessions SET expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE user_id = ?",
      [id],
    );
    expect(await attendanceViewer()).toBeNull();
    expect(cookies[ATTENDANCE_SESSION_COOKIE]).toBeUndefined();
  });

  it("completes an attendance profile without creating a main session", async () => {
    const id = await newAttendanceAccount();
    await run("UPDATE users SET profile_complete = 0 WHERE id = ?", [id]);
    const session = await createAttendanceSession(id);
    cookies[ATTENDANCE_SESSION_COOKIE] = session.token;
    await completeAttendanceProfile({ firstName: "New", middleName: "", lastName: "Employee" });
    expect(await attendanceViewer()).toMatchObject({
      name: "New Employee",
      needsProfileCompletion: false,
    });
    expect(cookies["loa_session"]).toBeUndefined();
  });

  it("updates a linked HRDO admin's password atomically inside attendance", async () => {
    const hrdoId = randomUUID();
    await run(
      "INSERT INTO hrdo_users (id,name,email,password_hash,role,must_change_password) VALUES (?, 'HR Admin', ?, ?, 'hrdo_admin', 1)",
      [hrdoId, email, await hashPassword(password)],
    );
    const id = await ensureAttendanceGoogleAccount(email);
    const session = await createAttendanceSession(id);
    cookies[ATTENDANCE_SESSION_COOKIE] = session.token;
    expect((await attendanceViewer())?.role).toBe("HRDO_ADMIN");
    const newPassword = "NewScopedPassword!2026";
    await expect(
      changeAttendancePassword({
        currentPassword: password,
        newPassword,
        confirmPassword: "mismatch",
      }),
    ).rejects.toThrow("must match");
    await changeAttendancePassword({
      currentPassword: password,
      newPassword,
      confirmPassword: newPassword,
    });
    expect((await attendanceViewer())?.mustChangePassword).toBe(false);
    const rows = await all(
      "SELECT (u.password_hash = h.password_hash) AS hashes_match FROM users u JOIN hrdo_users h ON h.email = u.email WHERE u.id = ?",
      [id],
    );
    expect(Number(rows[0]?.["hashes_match"])).toBe(1);
    expect(cookies["loa_session"]).toBeUndefined();
  });

  it("preserves previously established access for existing LOA accounts", async () => {
    const id = randomUUID();
    await run(
      "INSERT INTO users (id,name,email,password_hash,role,profile_complete) VALUES (?, 'Existing Employee', ?, ?, 'requisitioner', 1)",
      [id, email, await hashPassword(password)],
    );
    expect(await ensureAttendanceGoogleAccount(email)).toBe(id);
    expect(
      await all("SELECT user_id FROM attendance_only_accounts WHERE user_id = ?", [id]),
    ).toHaveLength(0);
    await login({ email, password });
    expect((await viewer())?.id).toBe(id);
    expect(cookies[ATTENDANCE_SESSION_COOKIE]).toBeUndefined();
  });

  it.each([
    "/dashboard",
    "/requests",
    "/permission-slips",
    "/hrdo/coe",
    "/receipts",
    "//evil.test",
    "https://evil.test",
    "/leaves/login",
    "/leaves-elsewhere",
    "%2F%2Fevil.test",
  ])("contains redirect %s inside attendance", (value) => {
    expect(safeAttendanceTarget(value)).toBe("/leaves");
  });
});
