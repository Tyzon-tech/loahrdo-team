import { z } from "zod";
import { createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { deleteCookie, getCookie, getRequestIP, setCookie } from "@tanstack/react-start/server";
import type { RowDataPacket } from "mysql2/promise";
import type { Role, Viewer } from "@/lib/types";
import { canAccessAdminPortal } from "@/lib/access";
import { assertOtherSystemUser } from "./account-scope";
import { joinFullName } from "@/lib/name";
import { hasUserSetPassword, requiresProfileCompletion } from "@/lib/google-signin";
import {
  changePasswordSchema,
  institutionalEmailAllowed,
  loginSchema,
  namePartsSchema,
  normaliseEmail,
  passwordIssues,
  profileSchema,
  registrationOtpSchema,
  passwordRecoveryRequestSchema,
  passwordRecoverySchema,
  registerSchema,
} from "@/lib/validation";
import { serverEnv, serverEnvOptional } from "./env";
import { all, run, withTransaction } from "./db";
import { AppError, isDuplicateKey, parseInput } from "@/lib/errors";
import { DUMMY_HASH, hashPassword, verifyPassword } from "./password";
import { assertAccountReady } from "@/lib/account-readiness";
import { consumeRecoveryCode } from "./password-recovery";
import { revokeAccountSessions, type RetainedSession } from "./sessions";
import { sendRegistrationOtpEmail } from "./gmail";
import {
  clearLinkedLock,
  findLinkedAccount,
  linkUserProfile,
  recordLinkedFailure,
} from "./identity";
import { checkIpRateLimit } from "./rate-limit";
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
} from "./session-store";

export const SESSION_COOKIE_NAME = "loa_session";

const REGISTRATION_OTP_MINUTES = 10;
const REGISTRATION_OTP_RESEND_SECONDS = 60;
const REGISTRATION_OTP_MAX_ATTEMPTS = 5;
const PASSWORD_RECOVERY_MINUTES = 10;

interface UserRow extends RowDataPacket {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  role: Role;
  department: string;
  must_change_password: number;
  profile_complete: number;
  is_super_admin: number;
  is_locked?: number;
  lock_minutes?: number | null;
}

function mapViewer(row: UserRow): Viewer {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role === "department_head" ? "requisitioner" : row.role,
    department: row.department,
    mustChangePassword: Boolean(row.must_change_password),
    needsProfileCompletion: requiresProfileCompletion(row.profile_complete),
    isSuperAdmin: Boolean(row.is_super_admin),
  };
}

async function verifyLoginPassword(
  password: string,
  storedHash: string,
  mustChangePassword: number,
) {
  if (!hasUserSetPassword(storedHash, DUMMY_HASH)) return false;
  if (await verifyPassword(password, storedHash)) return true;
  if (!mustChangePassword || !/\s/.test(password)) return false;
  return verifyPassword(password.replace(/\s+/g, ""), storedHash);
}

export async function createSession(userId: string): Promise<{ token: string; maxAge: number }> {
  await assertOtherSystemUser(userId);
  return createPortalSession("sessions", SESSION_COOKIE_NAME, userId);
}

async function startSession(userId: string) {
  const { token, maxAge } = await createSession(userId);
  setCookie(SESSION_COOKIE_NAME, token, sessionCookieOptions(maxAge));
}

export interface GoogleSignInAccount {
  id: string;
  role: Role;
  isSuperAdmin: boolean;
  mustChangePassword: boolean;
  needsProfileCompletion: boolean;
}

export async function googleSignInAccount(email: string): Promise<GoogleSignInAccount | null> {
  const rows = await all<UserRow[]>(
    "SELECT id, role, must_change_password, profile_complete, is_super_admin FROM users WHERE email = ? LIMIT 1",
    [normaliseEmail(email)],
  );
  const row = rows[0];
  return row
    ? {
        id: row.id,
        role: row.role,
        isSuperAdmin: Boolean(row.is_super_admin),
        mustChangePassword: Boolean(row.must_change_password),
        needsProfileCompletion: requiresProfileCompletion(row.profile_complete),
      }
    : null;
}

export async function ensureGoogleRequisitionerAccount(
  email: string,
): Promise<GoogleSignInAccount> {
  const normalised = normaliseEmail(email);
  const existing = await googleSignInAccount(normalised);
  if (existing) return existing;

  if (!institutionalEmailAllowed(normalised)) {
    throw new AppError("Use your official Lyceum of Alabang email address.");
  }

  const localName = normalised
    .split("@")[0]
    ?.replace(/[._-]+/g, " ")
    .trim();
  const name = localName || "Institutional User";
  const id = randomUUID();
  await run(
    `INSERT INTO users
      (id, name, email, password_hash, role, department, must_change_password, profile_complete)
     VALUES (?, ?, ?, ?, 'requisitioner', 'General', 0, 0)`,
    [id, name, normalised, DUMMY_HASH],
  );

  return {
    id,
    role: "requisitioner",
    isSuperAdmin: false,
    mustChangePassword: false,
    needsProfileCompletion: true,
  };
}

export async function viewer(): Promise<Viewer | null> {
  const token = readSessionToken(SESSION_COOKIE_NAME);
  if (!token) return null;
  const hash = sha256(token);
  const rows = await all<UserRow[]>(
    `SELECT u.id, u.name, u.email, u.password_hash, u.role, u.department,
           u.is_super_admin,
           u.must_change_password, u.profile_complete
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > NOW()
       AND NOT EXISTS (SELECT 1 FROM attendance_only_accounts a WHERE a.user_id = u.id)
     LIMIT 1`,
    [hash],
  );
  const row = rows[0];
  if (!row) {
    deleteCookie(SESSION_COOKIE_NAME, { path: "/" });
    return null;
  }

  await touchPortalSession("sessions", SESSION_COOKIE_NAME, token, hash);
  return mapViewer(row);
}

async function requireSession(): Promise<Viewer> {
  const current = await viewer();
  if (!current) throw new AppError("Please sign in to continue.");
  return current;
}

export async function requireViewer(): Promise<Viewer> {
  const current = await requireSession();
  assertAccountReady(current);
  return current;
}

export async function requireTransportViewer(): Promise<Viewer> {
  const current = await requireViewer();
  if (canAccessAdminPortal(current.role, current.isSuperAdmin)) {
    throw new AppError("Admin accounts cannot access the Vehicle Trip Ticket system.");
  }
  return current;
}

const mainLoginSchema = loginSchema.extend({
  portal: z.enum(["header", "vhtt"]).optional(),
});

export async function login(
  input: unknown,
  issueSession: (userId: string) => Promise<void> = startSession,
): Promise<{ mustChangePassword: boolean; isAdminPortal: boolean }> {
  const data = parseInput(mainLoginSchema, input);
  const email = normaliseEmail(data.email);

  checkIpRateLimit(getRequestIP() ?? "unknown");

  const rows = await all<UserRow[]>(
    `SELECT id, name, email, password_hash, role, department, must_change_password,
            is_super_admin,
            (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked,
            TIMESTAMPDIFF(MINUTE, NOW(), locked_until) AS lock_minutes
     FROM users WHERE email = ? LIMIT 1`,
    [email],
  );
  const invalid = new AppError("Incorrect email or password.");

  const user = rows[0];
  if (
    data.portal === "vhtt" &&
    user &&
    canAccessAdminPortal(user.role, Boolean(user.is_super_admin))
  ) {
    throw new AppError("Admin accounts must sign in through the main header login.");
  }

  if (!user) {
    const linked = await findLinkedAccount(email);
    if (!linked) {
      await verifyPassword(data.password, DUMMY_HASH);
      throw invalid;
    }

    if (linked.is_locked) throw lockError(linked);

    if (
      !(await verifyLoginPassword(data.password, linked.password_hash, linked.must_change_password))
    ) {
      await recordLinkedFailure(linked);
      throw invalid;
    }

    const userId = await linkUserProfile(linked);
    await clearLinkedLock(linked);
    await issueSession(userId);
    return { mustChangePassword: Boolean(linked.must_change_password), isAdminPortal: false };
  }

  if (user.is_locked) throw lockError(user);

  const valid = await verifyLoginPassword(
    data.password,
    user.password_hash,
    user.must_change_password,
  );
  if (!valid) {
    const linked = await findLinkedAccount(email);
    if (
      linked &&
      !linked.is_locked &&
      (await verifyLoginPassword(data.password, linked.password_hash, linked.must_change_password))
    ) {
      const userId = await linkUserProfile(linked);
      await clearLinkedLock(linked);
      await issueSession(userId);
      return { mustChangePassword: Boolean(linked.must_change_password), isAdminPortal: false };
    }

    await run(
      `UPDATE users SET failed_attempts = failed_attempts + 1,
        locked_until = IF(failed_attempts + 1 >= ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), locked_until)
       WHERE id = ?`,
      [MAX_FAILED_ATTEMPTS, LOCK_MINUTES, user.id],
    );
    throw invalid;
  }

  await run("UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?", [user.id]);
  await issueSession(user.id);
  return {
    mustChangePassword: Boolean(user.must_change_password),
    isAdminPortal: canAccessAdminPortal(user.role, Boolean(user.is_super_admin)),
  };
}

export async function requestPasswordRecovery(input: unknown): Promise<{ sent: true }> {
  const { email } = parseInput(passwordRecoveryRequestSchema, input);
  checkIpRateLimit(getRequestIP() ?? "unknown");
  const rows = await all<UserRow[]>(
    "SELECT id, name, email, password_hash, role, department, must_change_password FROM users WHERE email = ? LIMIT 1",
    [normaliseEmail(email)],
  );
  const user = rows[0];
  if (!user) return { sent: true };

  const code = String(randomInt(100000, 1000000));
  const codeHash = sha256(code);
  const sendNonce = randomUUID();
  await withTransaction(async (conn) => {
    await run(
      `INSERT INTO registration_otps
        (email, name, department, password_hash, code_hash, send_nonce, attempts, last_sent_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, NOW(), DATE_ADD(NOW(), INTERVAL ? MINUTE))
       ON DUPLICATE KEY UPDATE
         name = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), VALUES(name), name),
         department = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), VALUES(department), department),
         password_hash = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), VALUES(password_hash), password_hash),
         code_hash = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), VALUES(code_hash), code_hash),
         send_nonce = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), VALUES(send_nonce), send_nonce),
         attempts = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), 0, attempts),
         expires_at = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), VALUES(expires_at), expires_at),
         last_sent_at = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), NOW(), last_sent_at)`,
      [
        user.email,
        user.name,
        user.department,
        user.password_hash,
        codeHash,
        sendNonce,
        PASSWORD_RECOVERY_MINUTES,
      ],
      conn,
    );
    const pending = await all<RegistrationOtpRow[]>(
      `SELECT send_nonce, TIMESTAMPDIFF(SECOND, last_sent_at, NOW()) AS seconds_since_sent
         FROM registration_otps WHERE email = ?`,
      [user.email],
      conn,
    );
    if (pending[0]?.send_nonce !== sendNonce) {
      const seconds = Number(pending[0]?.seconds_since_sent ?? 0);
      throw new AppError(
        `Please wait ${Math.max(1, REGISTRATION_OTP_RESEND_SECONDS - seconds)} seconds before requesting another code.`,
      );
    }
  });
  await sendRegistrationOtpEmail(user.email, user.name, code, PASSWORD_RECOVERY_MINUTES);
  return { sent: true };
}

export async function resetPasswordWithRecoveryCode(input: unknown): Promise<{ reset: true }> {
  const data = parseInput(passwordRecoverySchema, input);
  const email = normaliseEmail(data.email);
  const userRows = await all<UserRow[]>("SELECT id, role FROM users WHERE email = ? LIMIT 1", [
    email,
  ]);
  const user = userRows[0];
  if (!user) throw new AppError("The recovery code is invalid or expired.");
  const passwordHash = await hashPassword(data.newPassword);
  const error = await withTransaction(async (conn) => {
    const invalid = await consumeRecoveryCode("registration_otps", email, data.code, conn);
    if (invalid) return invalid;
    await run(
      "UPDATE users SET password_hash = ?, failed_attempts = 0, locked_until = NULL, must_change_password = 0 WHERE id = ?",
      [passwordHash, user.id],
      conn,
    );
    if (user.role === "requisitioner") {
      await run(
        "UPDATE hrdo_users SET password_hash = ?, failed_attempts = 0, locked_until = NULL, must_change_password = 0 WHERE email = ? AND role = 'employee'",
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

interface RegistrationOtpRow extends RowDataPacket {
  name: string;
  department: string;
  password_hash: string;
  code_hash: string;
  send_nonce: string;
  attempts: number;
  seconds_since_sent: number;
  expired: number;
}

function registrationOtpHash(email: string, code: string): string {
  return createHmac("sha256", serverEnv("GOOGLE_CLIENT_SECRET"))
    .update(`${email}:${code}`)
    .digest("hex");
}

export async function requestRegistrationOtp(input: unknown): Promise<{ sent: true }> {
  const data = parseInput(registerSchema, input);
  const email = normaliseEmail(data.email);

  if (
    !serverEnvOptional("GOOGLE_CLIENT_ID") ||
    !serverEnvOptional("GOOGLE_CLIENT_SECRET") ||
    !serverEnvOptional("GOOGLE_REFRESH_TOKEN") ||
    !serverEnvOptional("GOOGLE_SENDER_EMAIL")
  ) {
    throw new AppError(
      "Email verification is not connected yet. Please contact the system administrator.",
    );
  }

  if (!institutionalEmailAllowed(email)) {
    throw new AppError("Use your official Lyceum of Alabang email address.", {
      email: "Use your official @lyceumalabang.edu.ph email address.",
    });
  }

  const passwordProblem = passwordIssues(data.password)[0];
  if (passwordProblem) throw new AppError(`Password needs ${passwordProblem}.`);

  const existing = await all<RowDataPacket[]>("SELECT id FROM users WHERE email = ? LIMIT 1", [
    email,
  ]);
  if (existing.length) {
    throw new AppError("An account with this email already exists. Sign in instead.", {
      email: "An account with this email already exists.",
    });
  }

  const passwordHash = await hashPassword(data.password);
  const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
  const codeHash = registrationOtpHash(email, code);
  const sendNonce = randomUUID();

  await withTransaction(async (conn) => {
    await run(
      `INSERT INTO registration_otps
       (email, name, department, password_hash, code_hash, send_nonce, attempts, last_sent_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, NOW(), DATE_ADD(NOW(), INTERVAL ? MINUTE))
       ON DUPLICATE KEY UPDATE
         name = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), VALUES(name), name),
         department = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), VALUES(department), department),
         password_hash = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), VALUES(password_hash), password_hash),
         code_hash = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), VALUES(code_hash), code_hash),
         send_nonce = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), VALUES(send_nonce), send_nonce),
         attempts = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), 0, attempts),
         expires_at = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), VALUES(expires_at), expires_at),
         last_sent_at = IF(last_sent_at <= DATE_SUB(NOW(), INTERVAL 60 SECOND), NOW(), last_sent_at)`,
      [email, data.name, "General", passwordHash, codeHash, sendNonce, REGISTRATION_OTP_MINUTES],
      conn,
    );
    const pending = await all<RegistrationOtpRow[]>(
      `SELECT send_nonce, TIMESTAMPDIFF(SECOND, last_sent_at, NOW()) AS seconds_since_sent
         FROM registration_otps WHERE email = ?`,
      [email],
      conn,
    );
    if (pending[0]?.send_nonce !== sendNonce) {
      const seconds = Number(pending[0]?.seconds_since_sent ?? 0);
      throw new AppError(
        `Please wait ${Math.max(1, REGISTRATION_OTP_RESEND_SECONDS - seconds)} seconds before requesting another code.`,
        { email: "A verification code was just sent to this address." },
      );
    }
  });

  try {
    await sendRegistrationOtpEmail(email, data.name, code, REGISTRATION_OTP_MINUTES);
  } catch (error) {
    await run("DELETE FROM registration_otps WHERE email = ? AND code_hash = ?", [email, codeHash]);
    throw error;
  }
  return { sent: true };
}

export async function verifyRegistrationOtp(
  input: unknown,
): Promise<{ mustChangePassword: boolean }> {
  const data = parseInput(registrationOtpSchema, input);
  const email = normaliseEmail(data.email);
  const candidateHash = registrationOtpHash(email, data.code);

  let registrationError: AppError | undefined;
  let userId: string | undefined;
  try {
    const outcome = await withTransaction(async (conn) => {
      const rows = await all<RegistrationOtpRow[]>(
        `SELECT name, department, password_hash, code_hash, attempts,
                TIMESTAMPDIFF(SECOND, last_sent_at, NOW()) AS seconds_since_sent,
                (expires_at <= NOW()) AS expired
         FROM registration_otps WHERE email = ? FOR UPDATE`,
        [email],
        conn,
      );
      const pending = rows[0];
      if (!pending) {
        return new AppError("That verification code is no longer valid. Request a new code.");
      }
      if (pending.expired) {
        await run("DELETE FROM registration_otps WHERE email = ?", [email], conn);
        return new AppError("That verification code has expired. Request a new code.");
      }

      const expectedHash = Buffer.from(pending.code_hash, "hex");
      const suppliedHash = Buffer.from(candidateHash, "hex");
      if (
        expectedHash.length !== suppliedHash.length ||
        !timingSafeEqual(expectedHash, suppliedHash)
      ) {
        const attempts = Number(pending.attempts) + 1;
        if (attempts >= REGISTRATION_OTP_MAX_ATTEMPTS) {
          await run("DELETE FROM registration_otps WHERE email = ?", [email], conn);
          return new AppError("Too many incorrect codes. Request a new verification code.");
        }
        await run(
          "UPDATE registration_otps SET attempts = ? WHERE email = ?",
          [attempts, email],
          conn,
        );
        return new AppError(
          `That code is incorrect. ${REGISTRATION_OTP_MAX_ATTEMPTS - attempts} attempts remaining.`,
          { code: "Check the code and try again." },
        );
      }

      const existing = await all<RowDataPacket[]>(
        "SELECT id FROM users WHERE email = ? LIMIT 1",
        [email],
        conn,
      );
      if (existing.length) {
        await run("DELETE FROM registration_otps WHERE email = ?", [email], conn);
        return new AppError("An account with this email already exists. Sign in instead.", {
          email: "An account with this email already exists.",
        });
      }

      const hrdoAccounts = await all<
        Array<RowDataPacket & { id: string; role: "employee" | "hrdo_staff" | "hrdo_admin" }>
      >("SELECT id, role FROM hrdo_users WHERE email = ? LIMIT 1 FOR UPDATE", [email], conn);
      const hrdoAccount = hrdoAccounts[0];
      if (hrdoAccount?.role === "hrdo_staff" || hrdoAccount?.role === "hrdo_admin") {
        await run("DELETE FROM registration_otps WHERE email = ?", [email], conn);
        return new AppError(
          "This email already has an HRDO staff account. Contact an administrator to link modules.",
          { email: "This email is already assigned to an HRDO staff account." },
        );
      }

      userId = randomUUID();
      await run(
        `INSERT INTO users (id, name, email, password_hash, role, department, must_change_password)
         VALUES (?, ?, ?, ?, 'requisitioner', ?, 0)`,
        [userId, pending.name, email, pending.password_hash, pending.department || "General"],
        conn,
      );
      if (hrdoAccount) {
        await run(
          `UPDATE hrdo_users
           SET name = ?, department = ?, password_hash = ?, must_change_password = 0,
               failed_attempts = 0, locked_until = NULL
           WHERE id = ?`,
          [pending.name, pending.department, pending.password_hash, hrdoAccount.id],
          conn,
        );
      } else {
        await run(
          `INSERT INTO hrdo_users
            (id, name, email, password_hash, role, department, must_change_password)
           VALUES (?, ?, ?, ?, 'employee', ?, 0)`,
          [userId, pending.name, email, pending.password_hash, pending.department],
          conn,
        );
      }
      await run("DELETE FROM registration_otps WHERE email = ?", [email], conn);
      return null;
    });
    registrationError = outcome ?? undefined;
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw new AppError("An account with this email already exists. Sign in instead.", {
        email: "An account with this email already exists.",
      });
    }
    throw error;
  }

  if (registrationError) throw registrationError;
  if (!userId) throw new AppError("We couldn't finish creating your account. Please try again.");
  await startSession(userId);
  return { mustChangePassword: false };
}

export async function logout(): Promise<{ ok: true }> {
  await logoutPortalSession("sessions", SESSION_COOKIE_NAME);
  return { ok: true };
}

export async function changePassword(
  input: unknown,
  currentViewer = requireSession,
  linkedHrdoAccountId: string | null = null,
  keep: RetainedSession = { table: "sessions", token: getCookie(SESSION_COOKIE_NAME) },
): Promise<{ ok: true }> {
  const current = await currentViewer();
  if (current.needsProfileCompletion) {
    throw new AppError("Complete your name before setting a password.");
  }
  const data = parseInput(changePasswordSchema, input);

  const rows = await all<UserRow[]>("SELECT password_hash FROM users WHERE id = ? LIMIT 1", [
    current.id,
  ]);
  const stored = rows[0]?.password_hash;
  if (
    !stored ||
    !hasUserSetPassword(stored, DUMMY_HASH) ||
    !(await verifyPassword(data.currentPassword, stored))
  ) {
    throw new AppError("Your current password is incorrect.", {
      currentPassword: "Your current password is incorrect.",
    });
  }
  if (data.newPassword === data.currentPassword) {
    throw new AppError("Choose a password you have not used here before.", {
      newPassword: "Choose a password different from your current one.",
    });
  }

  const passwordHash = await hashPassword(data.newPassword);
  await withTransaction(async (conn) => {
    await run(
      "UPDATE users SET password_hash = ?, must_change_password = 0, failed_attempts = 0, locked_until = NULL WHERE id = ?",
      [passwordHash, current.id],
      conn,
    );
    if (current.role === "requisitioner") {
      await run(
        "UPDATE hrdo_users SET password_hash = ?, must_change_password = 0, failed_attempts = 0, locked_until = NULL WHERE email = ? AND role = 'employee'",
        [passwordHash, current.email],
        conn,
      );
    }
    if (linkedHrdoAccountId) {
      await run(
        `UPDATE hrdo_users SET password_hash = ?, must_change_password = 0,
        failed_attempts = 0, locked_until = NULL WHERE id = ? AND email = ?`,
        [passwordHash, linkedHrdoAccountId, current.email],
        conn,
      );
    }
    await revokeAccountSessions(current.email, conn, keep);
  });
  return { ok: true };
}

export async function updateProfile(input: unknown): Promise<Viewer> {
  const current = await requireSession();
  const data = parseInput(profileSchema, input);
  await withTransaction(async (conn) => {
    await run(
      "UPDATE users SET name = ?, department = ? WHERE id = ?",
      [data.name, data.department, current.id],
      conn,
    );
    if (current.role === "requisitioner") {
      await run(
        "UPDATE hrdo_users SET name = ?, department = ? WHERE email = ? AND role = 'employee'",
        [data.name, data.department, current.email],
        conn,
      );
    }
  });
  return { ...current, name: data.name, department: data.department };
}

export async function completeProfileName(
  input: unknown,
  currentViewer = requireSession,
): Promise<Viewer> {
  const current = await currentViewer();
  if (!current.needsProfileCompletion) {
    throw new AppError("Your profile does not need completion. Continue to your account.");
  }
  const data = parseInput(namePartsSchema, input);
  const name = joinFullName(data);
  if (name.length < 2) throw new AppError("Enter your full name.");
  if (name.length > 120) throw new AppError("Names must be 120 characters or fewer.");

  await withTransaction(async (conn) => {
    const updated = await run(
      `UPDATE users
       SET name = ?, profile_complete = 1
       WHERE id = ? AND profile_complete = 0`,
      [name, current.id],
      conn,
    );
    if (!updated.affectedRows) {
      throw new AppError("Your profile completion session expired. Sign in again to continue.");
    }
    if (current.role === "requisitioner") {
      await run(
        "UPDATE hrdo_users SET name = ? WHERE email = ? AND role = 'employee'",
        [name, current.email],
        conn,
      );
    }
  });

  return {
    ...current,
    name,
    needsProfileCompletion: false,
  };
}
