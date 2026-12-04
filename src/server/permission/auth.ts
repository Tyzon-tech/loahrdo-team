import { deleteCookie, getCookie, getRequestIP, setCookie } from "@tanstack/react-start/server";
import type { RowDataPacket } from "mysql2/promise";
import type { Role } from "@/lib/types";
import { assertAccountReady } from "@/lib/account-readiness";
import { revokeAccountSessions } from "../sessions";
import {
  permissionRoleFor,
  type PermissionRole,
  type PermissionViewer,
} from "@/lib/permission-access";
import { viewer } from "@/server/auth";
import { canAccessAdminPortal } from "@/lib/access";
import { assertOtherSystemUser } from "../account-scope";
import { changePasswordSchema, loginSchema, normaliseEmail, profileSchema } from "@/lib/validation";
import { AppError, parseInput } from "@/lib/errors";
import { all, run, withTransaction } from "../db";
import { DUMMY_HASH, hashPassword, verifyPassword } from "../password";
import {
  clearLinkedLock,
  findLinkedAccount,
  linkUserProfile,
  recordLinkedFailure,
} from "../identity";
import { checkIpRateLimit } from "../rate-limit";
import {
  LOCK_MINUTES,
  MAX_FAILED_ATTEMPTS,
  SESSION_HOURS,
  createPortalSession,
  lockError,
  logoutPortalSession,
  readSessionToken,
  sessionCookieOptions,
  sha256,
  touchPortalSession,
} from "../session-store";

const PERMISSION_SESSION_COOKIE = "loa_permission_session";

interface AccountRow extends RowDataPacket {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  role: Role;
  department: string;
  must_change_password?: number;
  is_super_admin?: number;
  is_permission_admin?: number;
  is_permission_signatory?: number;
  is_locked?: number;
  lock_minutes?: number | null;
}

async function isCentralAdmin(email: string): Promise<boolean> {
  const rows = await all<Array<RowDataPacket & { role: Role; is_super_admin: number }>>(
    "SELECT role, is_super_admin FROM users WHERE email = ? LIMIT 1",
    [normaliseEmail(email)],
  );
  return Boolean(rows[0] && canAccessAdminPortal(rows[0].role, Boolean(rows[0].is_super_admin)));
}

async function startSession(userId: string) {
  await assertOtherSystemUser(userId);
  const { token, maxAge } = await createPortalSession(
    "permission_sessions",
    PERMISSION_SESSION_COOKIE,
    userId,
  );
  setCookie(PERMISSION_SESSION_COOKIE, token, sessionCookieOptions(maxAge));
}

export async function permissionViewer(): Promise<PermissionViewer | null> {
  const mainViewer = await viewer();
  if (mainViewer && canAccessAdminPortal(mainViewer.role, mainViewer.isSuperAdmin)) return null;

  const token = readSessionToken(PERMISSION_SESSION_COOKIE);
  if (!token) return null;
  const hash = sha256(token);
  const rows = await all<AccountRow[]>(
    `SELECT u.id, u.name, u.email, u.role, u.department, u.must_change_password, u.is_super_admin,
            EXISTS (
              SELECT 1 FROM permission_slip_admins a WHERE a.user_id = u.id
            ) AS is_permission_admin,
            EXISTS (
              SELECT 1 FROM permission_slip_signatories p WHERE p.user_id = u.id
            ) AS is_permission_signatory
     FROM permission_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > NOW()
       AND NOT EXISTS (SELECT 1 FROM attendance_only_accounts a WHERE a.user_id = u.id)
     LIMIT 1`,
    [hash],
  );
  const row = rows[0];
  if (!row) {
    deleteCookie(PERMISSION_SESSION_COOKIE, { path: "/" });
    return null;
  }
  if (canAccessAdminPortal(row.role, Boolean(row.is_super_admin))) return null;

  await touchPortalSession("permission_sessions", PERMISSION_SESSION_COOKIE, token, hash);
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: permissionRoleFor({
      email: row.email,
      role: row.role,
      isPermissionSignatory: Boolean(row.is_permission_signatory),
    }),
    department: row.department,
    mustChangePassword: Boolean(row.must_change_password),
    isAdmin: Boolean(row.is_permission_admin),
    isSuperAdmin: Boolean(row.is_super_admin),
  };
}

async function requirePermissionSession(): Promise<PermissionViewer> {
  const current = await permissionViewer();
  if (!current) throw new AppError("Please sign in to continue.");
  return current;
}

export async function requirePermissionViewer(): Promise<PermissionViewer> {
  const current = await requirePermissionSession();
  assertAccountReady(current);
  return current;
}

export async function permissionUpdateProfile(input: unknown): Promise<PermissionViewer> {
  const current = await requirePermissionSession();
  const data = parseInput(profileSchema, input);
  const token = getCookie(PERMISSION_SESSION_COOKIE);

  await withTransaction(async (conn) => {
    await run(
      "UPDATE users SET name = ?, department = ? WHERE id = ?",
      [data.name, data.department, current.id],
      conn,
    );
    await run(
      `UPDATE hrdo_users h
       JOIN users u ON u.email = h.email
       SET h.name = ?, h.department = ?
       WHERE u.id = ? AND h.role = 'employee'`,
      [data.name, data.department, current.id],
      conn,
    );
  });

  if (token) {
    const hash = sha256(token);
    await run(
      `UPDATE permission_sessions
       SET last_seen_at = NOW(),
           expires_at = DATE_ADD(NOW(), INTERVAL ? HOUR)
       WHERE token_hash = ?`,
      [SESSION_HOURS, hash],
    );
  }

  return { ...current, name: data.name, department: data.department };
}

export async function permissionChangePassword(input: unknown): Promise<{ ok: true }> {
  const current = await requirePermissionSession();
  const data = parseInput(changePasswordSchema, input);
  const rows = await all<Array<RowDataPacket & { password_hash: string; role: Role }>>(
    "SELECT password_hash, role FROM users WHERE id = ? LIMIT 1",
    [current.id],
  );
  const account = rows[0];
  if (!account || !(await verifyPassword(data.currentPassword, account.password_hash))) {
    throw new AppError("Your current password is incorrect.", {
      currentPassword: "Your current password is incorrect.",
    });
  }
  if (data.newPassword === data.currentPassword) {
    throw new AppError("Choose a password different from your current one.", {
      newPassword: "Choose a password different from your current one.",
    });
  }

  const passwordHash = await hashPassword(data.newPassword);
  const token = getCookie(PERMISSION_SESSION_COOKIE);
  await withTransaction(async (conn) => {
    await run(
      "UPDATE users SET password_hash = ?, must_change_password = 0, failed_attempts = 0, locked_until = NULL WHERE id = ?",
      [passwordHash, current.id],
      conn,
    );
    if (account.role === "requisitioner") {
      await run(
        "UPDATE hrdo_users SET password_hash = ?, must_change_password = 0, failed_attempts = 0, locked_until = NULL WHERE email = ? AND role = 'employee'",
        [passwordHash, current.email],
        conn,
      );
    }

    await revokeAccountSessions(current.email, conn, { table: "permission_sessions", token });
  });
  return { ok: true };
}

/**
 * Signs in with the same institutional account used by the other LOA systems.
 * The account keeps its own Permission Slip role: the designated HRDO director
 * approves, everybody else is an ordinary employee.
 */
export async function permissionLogin(input: unknown): Promise<{ role: PermissionRole }> {
  const data = parseInput(loginSchema, input);
  const email = normaliseEmail(data.email);
  if (await isCentralAdmin(email)) {
    throw new AppError("Admin accounts must sign in through the main header login.");
  }

  checkIpRateLimit(getRequestIP() ?? "unknown");

  const invalid = new AppError("Incorrect email or password.");
  const rows = await all<AccountRow[]>(
    `SELECT id, name, email, password_hash, role, department, must_change_password,
            EXISTS (
              SELECT 1 FROM permission_slip_signatories p WHERE p.user_id = users.id
            ) AS is_permission_signatory,
            (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked,
            TIMESTAMPDIFF(MINUTE, NOW(), locked_until) AS lock_minutes
     FROM users WHERE email = ? LIMIT 1`,
    [email],
  );
  const user = rows[0];

  if (user?.is_locked) throw lockError(user);

  if (user && (await verifyPassword(data.password, user.password_hash))) {
    await run("UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?", [user.id]);
    await startSession(user.id);
    return {
      role: permissionRoleFor({
        email: user.email,
        role: user.role,
        isPermissionSignatory: Boolean(user.is_permission_signatory),
      }),
    };
  }

  // Accounts that only exist in the COE store can still sign in here. They get
  // a plain employee profile, because Permission Slip powers are granted to the
  // designated director only.
  const linked = await findLinkedAccount(email);
  if (linked) {
    if (linked.is_locked) throw lockError(linked);
    if (await verifyPassword(data.password, linked.password_hash)) {
      const userId = await linkUserProfile(linked);
      await clearLinkedLock(linked);
      await startSession(userId);
      return { role: "employee" };
    }
    await recordLinkedFailure(linked);
  }

  if (user) {
    await run(
      `UPDATE users SET failed_attempts = failed_attempts + 1,
        locked_until = IF(failed_attempts + 1 >= ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), locked_until)
       WHERE id = ?`,
      [MAX_FAILED_ATTEMPTS, LOCK_MINUTES, user.id],
    );
  } else {
    await verifyPassword(data.password, DUMMY_HASH);
  }
  throw invalid;
}

export async function permissionLogout(): Promise<{ ok: true }> {
  await logoutPortalSession("permission_sessions", PERMISSION_SESSION_COOKIE);
  return { ok: true };
}
