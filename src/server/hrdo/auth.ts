import { randomInt, randomUUID } from "node:crypto";
import { deleteCookie, getCookie, getRequestIP, setCookie } from "@tanstack/react-start/server";
import type { RowDataPacket } from "mysql2/promise";
import { assertAccountReady } from "@/lib/account-readiness";
import { consumeRecoveryCode } from "../password-recovery";
import { revokeAccountSessions } from "../sessions";
import type { HrdoRole, HrdoViewer } from "@/lib/hrdo";
import { viewer } from "@/server/auth";
import { canAccessAdminPortal } from "@/lib/access";
import { assertOtherSystemEmail } from "../account-scope";
import { joinFullName } from "@/lib/name";
import {
  changePasswordSchema,
  institutionalEmailAllowed,
  loginSchema,
  namePartsSchema,
  normaliseEmail,
  profileSchema,
  passwordRecoveryRequestSchema,
  passwordRecoverySchema,
} from "@/lib/validation";
import { all, run, withTransaction } from "../db";
import { AppError, parseInput } from "@/lib/errors";
import { DUMMY_HASH, hashPassword, verifyPassword } from "../password";
import { sendRegistrationOtpEmail } from "../gmail";
import { checkIpRateLimit } from "../rate-limit";
import {
  LOCK_MINUTES,
  MAX_FAILED_ATTEMPTS,
  createPortalSession,
  lockError,
  logoutPortalSession,
  readSessionToken,
  sessionCookieOptions,
  sha256,
  touchPortalSession,
} from "../session-store";

const HRDO_SESSION_COOKIE = "loa_hrdo_session";
const REGISTRATION_OTP_RESEND_SECONDS = 60;
const PASSWORD_RECOVERY_MINUTES = 10;

interface HrdoUserRow extends RowDataPacket {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  role: HrdoRole;
  is_external?: number;
  department: string;
  must_change_password: number;
  is_super_admin?: number;
  is_locked?: number;
  lock_minutes?: number | null;
}

async function isCentralAdmin(email: string): Promise<boolean> {
  const rows = await all<Array<RowDataPacket & { role: string; is_super_admin: number }>>(
    "SELECT role, is_super_admin FROM users WHERE email = ? LIMIT 1",
    [normaliseEmail(email)],
  );
  return Boolean(rows[0] && (rows[0].role === "admin" || rows[0].is_super_admin));
}

async function rejectCentralAdmin(email: string) {
  await assertOtherSystemEmail(email);
  if (await isCentralAdmin(email)) {
    throw new AppError("Admin accounts must sign in through the main header login.");
  }
}

function mapViewer(row: HrdoUserRow): HrdoViewer {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.is_super_admin && !row.is_external ? "hrdo_admin" : row.role,
    department: row.department,
    mustChangePassword: Boolean(row.must_change_password),
    isExternal: Boolean(row.is_external),
    isSuperAdmin: Boolean(row.is_super_admin),
  };
}

export async function hrdoCreateSession(userId: string) {
  const account = await all<Array<RowDataPacket & { email: string }>>(
    "SELECT email FROM hrdo_users WHERE id = ? LIMIT 1",
    [userId],
  );
  if (!account[0]) throw new AppError("Account was not found.");
  await assertOtherSystemEmail(account[0].email);
  return createPortalSession("hrdo_sessions", HRDO_SESSION_COOKIE, userId);
}

export interface HrdoGoogleSignInAccount {
  id: string;
  role: HrdoRole;
  mustChangePassword: boolean;
}

export interface HrdoGoogleSignInResult extends HrdoGoogleSignInAccount {
  /** True when this sign-in created the account, so the name must be completed. */
  isNew: boolean;
}

export async function hrdoGoogleSignInAccount(
  email: string,
): Promise<HrdoGoogleSignInAccount | null> {
  await rejectCentralAdmin(email);
  const rows = await all<HrdoUserRow[]>(
    `SELECT h.id, h.name, h.email, h.password_hash,
            CASE WHEN h.is_external = 0 AND COALESCE(m.is_super_admin, 0) = 1
                 THEN 'hrdo_admin' ELSE h.role END AS role,
            h.is_external, h.department, h.must_change_password,
            COALESCE(m.is_super_admin, 0) AS is_super_admin
     FROM hrdo_users h
     LEFT JOIN users m ON m.email = h.email
     WHERE h.email = ? LIMIT 1`,
    [normaliseEmail(email)],
  );
  const row = rows[0];
  return row
    ? { id: row.id, role: row.role, mustChangePassword: Boolean(row.must_change_password) }
    : null;
}

export async function ensureHrdoGoogleAccount(
  email: string,
  allowExternal = false,
): Promise<HrdoGoogleSignInResult> {
  const normalised = normaliseEmail(email);
  await rejectCentralAdmin(normalised);
  if (allowExternal && institutionalEmailAllowed(normalised)) {
    throw new AppError(
      "Use a personal Google account. Institutional accounts are for current employees.",
    );
  }
  const existing = await hrdoGoogleSignInAccount(normalised);
  if (existing) {
    const linkedUsers = await all<
      Array<RowDataPacket & { name: string; department: string; is_super_admin: number }>
    >("SELECT name, department, is_super_admin FROM users WHERE email = ? LIMIT 1", [normalised]);
    const linkedUser = linkedUsers[0];
    if (linkedUser?.name?.trim()) {
      await run("UPDATE hrdo_users SET name = ?, department = ? WHERE id = ?", [
        linkedUser.name.trim(),
        linkedUser.department?.trim() || "General",
        existing.id,
      ]);
    }
    return { ...existing, isNew: false };
  }

  if (!allowExternal && !institutionalEmailAllowed(normalised)) {
    throw new AppError("Use your official Lyceum of Alabang email address.");
  }

  const linkedUsers = await all<
    Array<RowDataPacket & { name: string; department: string; is_super_admin: number }>
  >("SELECT name, department, is_super_admin FROM users WHERE email = ? LIMIT 1", [normalised]);
  const linkedUser = linkedUsers[0];
  const localName = (normalised.split("@")[0] ?? "").replace(/[._-]+/g, " ").trim();
  const name = linkedUser?.name?.trim() || localName || "Institutional User";
  const department = linkedUser?.department?.trim() || "General";
  const role: HrdoRole = "employee";
  const id = randomUUID();
  await run(
    `INSERT INTO hrdo_users
       (id, name, email, password_hash, role, is_external, department, must_change_password)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
    [id, name, normalised, DUMMY_HASH, role, allowExternal ? 1 : 0, department],
  );

  return { id, role, mustChangePassword: false, isNew: true };
}

async function startSession(userId: string) {
  const { token, maxAge } = await createPortalSession("hrdo_sessions", HRDO_SESSION_COOKIE, userId);
  setCookie(HRDO_SESSION_COOKIE, token, sessionCookieOptions(maxAge));
}

export async function hrdoViewer(): Promise<HrdoViewer | null> {
  const mainViewer = await viewer();
  if (mainViewer && canAccessAdminPortal(mainViewer.role, mainViewer.isSuperAdmin)) return null;

  const token = readSessionToken(HRDO_SESSION_COOKIE);
  if (!token) return null;
  const hash = sha256(token);
  const rows = await all<HrdoUserRow[]>(
    `SELECT u.id, u.name, u.email, u.role, u.is_external, u.department, u.must_change_password,
            COALESCE(m.is_super_admin, 0) AS is_super_admin
     FROM hrdo_sessions s
     JOIN hrdo_users u ON u.id = s.user_id
     LEFT JOIN users m ON m.email = u.email
     WHERE s.token_hash = ? AND s.expires_at > NOW()
       AND NOT EXISTS (SELECT 1 FROM attendance_only_accounts a JOIN users x ON x.id = a.user_id WHERE x.email = u.email)
     LIMIT 1`,
    [hash],
  );
  const row = rows[0];
  if (!row) {
    deleteCookie(HRDO_SESSION_COOKIE, { path: "/" });
    return null;
  }
  if (await isCentralAdmin(row.email)) return null;

  await touchPortalSession("hrdo_sessions", HRDO_SESSION_COOKIE, token, hash);
  return mapViewer(row);
}

async function requireHrdoSession(): Promise<HrdoViewer> {
  const current = await hrdoViewer();
  if (!current) throw new AppError("Please sign in to continue.");
  return current;
}

export async function requireHrdoViewer(): Promise<HrdoViewer> {
  const current = await requireHrdoSession();
  assertAccountReady(current);
  return current;
}

export async function hrdoLogin(input: unknown): Promise<{ mustChangePassword: boolean }> {
  const data = parseInput(loginSchema, input);
  const email = normaliseEmail(data.email);
  await rejectCentralAdmin(email);

  checkIpRateLimit(getRequestIP() ?? "unknown");

  const rows = await all<HrdoUserRow[]>(
    `SELECT id, name, email, password_hash, role, is_external, department, must_change_password,
            (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked,
            TIMESTAMPDIFF(MINUTE, NOW(), locked_until) AS lock_minutes
     FROM hrdo_users WHERE email = ? LIMIT 1`,
    [email],
  );
  const invalid = new AppError("Incorrect email or password.");

  let user = rows[0];
  if (!user) {
    const requisitionerRows = await all<
      Array<
        RowDataPacket & {
          id: string;
          name: string;
          email: string;
          password_hash: string;
          department: string;
          must_change_password: number;
          is_locked: number;
          lock_minutes: number | null;
        }
      >
    >(
      `SELECT id, name, email, password_hash, department, must_change_password,
              (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked,
              TIMESTAMPDIFF(MINUTE, NOW(), locked_until) AS lock_minutes
       FROM users WHERE email = ? LIMIT 1`,
      [email],
    );
    const requisitioner = requisitionerRows[0];
    if (!requisitioner) {
      await verifyPassword(data.password, DUMMY_HASH);
      throw invalid;
    }

    if (requisitioner.is_locked) throw lockError(requisitioner);

    if (!(await verifyPassword(data.password, requisitioner.password_hash))) {
      await run(
        `UPDATE users SET failed_attempts = failed_attempts + 1,
          locked_until = IF(failed_attempts + 1 >= ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), locked_until)
         WHERE id = ?`,
        [MAX_FAILED_ATTEMPTS, LOCK_MINUTES, requisitioner.id],
      );
      throw invalid;
    }

    await run(
      `INSERT INTO hrdo_users (id, name, email, password_hash, role, department, must_change_password)
       VALUES (?, ?, ?, ?, 'employee', ?, ?)`,
      [
        requisitioner.id,
        requisitioner.name,
        requisitioner.email,
        requisitioner.password_hash,
        requisitioner.department,
        requisitioner.must_change_password,
      ],
    );
    const linkedRows = await all<HrdoUserRow[]>(
      `SELECT id, name, email, password_hash, role, is_external, department, must_change_password,
              0 AS is_locked, NULL AS lock_minutes
       FROM hrdo_users WHERE id = ? LIMIT 1`,
      [requisitioner.id],
    );
    user = linkedRows[0];
  }

  if (!user) throw new AppError("We couldn't sign you in. Please try again.");
  if (user.is_locked) throw lockError(user);

  const valid = await verifyPassword(data.password, user.password_hash);
  if (!valid) {
    if (user.role === "employee") {
      const requisitionerRows = await all<Array<RowDataPacket & { password_hash: string }>>(
        "SELECT password_hash FROM users WHERE email = ? LIMIT 1",
        [email],
      );
      const requisitioner = requisitionerRows[0];
      if (requisitioner && (await verifyPassword(data.password, requisitioner.password_hash))) {
        await withTransaction(async (conn) => {
          await run(
            "UPDATE hrdo_users SET password_hash = ?, failed_attempts = 0, locked_until = NULL WHERE id = ?",
            [requisitioner.password_hash, user.id],
            conn,
          );
          await run(
            "UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE email = ? AND role = 'requisitioner'",
            [email],
            conn,
          );
        });
        await startSession(user.id);
        return { mustChangePassword: Boolean(user.must_change_password) };
      }
    }

    await run(
      `UPDATE hrdo_users SET failed_attempts = failed_attempts + 1,
        locked_until = IF(failed_attempts + 1 >= ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), locked_until)
       WHERE id = ?`,
      [MAX_FAILED_ATTEMPTS, LOCK_MINUTES, user.id],
    );
    throw invalid;
  }

  await run("UPDATE hrdo_users SET failed_attempts = 0, locked_until = NULL WHERE id = ?", [
    user.id,
  ]);
  await startSession(user.id);
  return { mustChangePassword: Boolean(user.must_change_password) };
}

export async function requestHrdoPasswordRecovery(input: unknown): Promise<{ sent: true }> {
  const { email } = parseInput(passwordRecoveryRequestSchema, input);
  const rows = await all<HrdoUserRow[]>(
    "SELECT id, name, email, password_hash, role, department, must_change_password FROM hrdo_users WHERE email = ? LIMIT 1",
    [normaliseEmail(email)],
  );
  const user = rows[0];
  if (!user) return { sent: true };
  const pending = await all<Array<RowDataPacket & { seconds_since_sent: number }>>(
    `SELECT TIMESTAMPDIFF(SECOND, last_sent_at, NOW()) AS seconds_since_sent
       FROM hrdo_registration_otps WHERE email = ? LIMIT 1`,
    [user.email],
  );
  const secondsSinceSent = Number(pending[0]?.seconds_since_sent ?? 60);
  if (secondsSinceSent < REGISTRATION_OTP_RESEND_SECONDS) {
    throw new AppError(
      `Please wait ${Math.max(1, REGISTRATION_OTP_RESEND_SECONDS - secondsSinceSent)} seconds before requesting another code.`,
    );
  }
  const code = String(randomInt(100000, 1000000));
  await run(
    `INSERT INTO hrdo_registration_otps
      (email, name, department, password_hash, code_hash, send_nonce, attempts, last_sent_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, NOW(), DATE_ADD(NOW(), INTERVAL ? MINUTE))
     ON DUPLICATE KEY UPDATE name = VALUES(name), department = VALUES(department),
       password_hash = VALUES(password_hash), code_hash = VALUES(code_hash),
       send_nonce = VALUES(send_nonce), attempts = 0, last_sent_at = NOW(),
       expires_at = DATE_ADD(NOW(), INTERVAL ? MINUTE)`,
    [
      user.email,
      user.name,
      user.department,
      user.password_hash,
      sha256(code),
      randomUUID(),
      PASSWORD_RECOVERY_MINUTES,
      PASSWORD_RECOVERY_MINUTES,
    ],
  );
  await sendRegistrationOtpEmail(user.email, user.name, code, PASSWORD_RECOVERY_MINUTES);
  return { sent: true };
}

export async function resetHrdoPasswordWithRecoveryCode(input: unknown): Promise<{ reset: true }> {
  const data = parseInput(passwordRecoverySchema, input);
  const email = normaliseEmail(data.email);
  const users = await all<HrdoUserRow[]>(
    "SELECT id, role FROM hrdo_users WHERE email = ? LIMIT 1",
    [email],
  );
  const user = users[0];
  if (!user) throw new AppError("The recovery code is invalid or expired.");
  const passwordHash = await hashPassword(data.newPassword);
  const error = await withTransaction(async (conn) => {
    const invalid = await consumeRecoveryCode("hrdo_registration_otps", email, data.code, conn);
    if (invalid) return invalid;
    await run(
      "UPDATE hrdo_users SET password_hash = ?, failed_attempts = 0, locked_until = NULL, must_change_password = 0 WHERE id = ?",
      [passwordHash, user.id],
      conn,
    );
    if (user.role === "employee") {
      await run(
        "UPDATE users SET password_hash = ?, failed_attempts = 0, locked_until = NULL, must_change_password = 0 WHERE email = ? AND role = 'requisitioner'",
        [passwordHash, email],
        conn,
      );
    }
    await revokeAccountSessions(email, conn);
    return null;
  });
  if (error) throw error;
  return { reset: true };
}

export async function hrdoLogout(): Promise<{ ok: true }> {
  await logoutPortalSession("hrdo_sessions", HRDO_SESSION_COOKIE);
  return { ok: true };
}

export async function hrdoChangePassword(input: unknown): Promise<{ ok: true }> {
  const current = await requireHrdoSession();
  const data = parseInput(changePasswordSchema, input);

  const rows = await all<HrdoUserRow[]>(
    "SELECT password_hash FROM hrdo_users WHERE id = ? LIMIT 1",
    [current.id],
  );
  const stored = rows[0]?.password_hash;
  if (!stored || !(await verifyPassword(data.currentPassword, stored))) {
    throw new AppError("Your current password is incorrect.", {
      currentPassword: "Your current password is incorrect.",
    });
  }
  if (data.newPassword === data.currentPassword) {
    throw new AppError("Choose a password you have not used here before.", {
      newPassword: "Choose a password different from your current one.",
    });
  }

  const token = getCookie(HRDO_SESSION_COOKIE);
  const passwordHash = await hashPassword(data.newPassword);
  await withTransaction(async (conn) => {
    await run(
      "UPDATE hrdo_users SET password_hash = ?, must_change_password = 0, failed_attempts = 0, locked_until = NULL WHERE id = ?",
      [passwordHash, current.id],
      conn,
    );
    if (current.role === "employee") {
      await run(
        "UPDATE users SET password_hash = ?, must_change_password = 0, failed_attempts = 0, locked_until = NULL WHERE email = ? AND role = 'requisitioner'",
        [passwordHash, current.email],
        conn,
      );
    }
    await revokeAccountSessions(current.email, conn, { table: "hrdo_sessions", token });
  });
  return { ok: true };
}

export async function hrdoUpdateProfile(input: unknown): Promise<HrdoViewer> {
  const current = await requireHrdoSession();
  const data = parseInput(profileSchema, input);
  await withTransaction(async (conn) => {
    await run(
      "UPDATE hrdo_users SET name = ?, department = ? WHERE id = ?",
      [data.name, data.department, current.id],
      conn,
    );
    if (current.role === "employee") {
      await run(
        "UPDATE users SET name = ?, department = ? WHERE email = ? AND role = 'requisitioner'",
        [data.name, data.department, current.email],
        conn,
      );
    }
  });
  return { ...current, name: data.name, department: data.department };
}

/** Saves the split name collected from first-time HRDO Google sign-ins. */
export async function hrdoCompleteProfileName(input: unknown): Promise<HrdoViewer> {
  const current = await requireHrdoSession();
  const data = parseInput(namePartsSchema, input);
  const name = joinFullName(data);
  if (name.length < 2) throw new AppError("Enter your full name.");
  if (name.length > 120) throw new AppError("Names must be 120 characters or fewer.");

  await withTransaction(async (conn) => {
    await run("UPDATE hrdo_users SET name = ? WHERE id = ?", [name, current.id], conn);
    if (current.role === "employee") {
      await run(
        "UPDATE users SET name = ? WHERE email = ? AND role = 'requisitioner'",
        [name, current.email],
        conn,
      );
    }
  });
  return { ...current, name };
}
