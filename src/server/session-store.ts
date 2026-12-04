import { createHash, randomBytes, randomUUID } from "node:crypto";
import { deleteCookie, getCookie, getRequestHeader, setCookie } from "@tanstack/react-start/server";
import { AppError } from "@/lib/errors";
import { encryptedCookieRequired } from "./env";
import { run } from "./db";

export const SESSION_HOURS = 8;
export const SESSION_SECONDS = SESSION_HOURS * 3600;
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MINUTES = 15;

export type SessionTable =
  "sessions" | "hrdo_sessions" | "permission_sessions" | "attendance_sessions";

export function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function lockError(row: { lock_minutes?: number | null }) {
  const minutes = Math.max(1, Number(row.lock_minutes ?? LOCK_MINUTES));
  return new AppError(
    `Too many failed sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
  );
}

export function sessionCookieOptions(maxAge = SESSION_SECONDS, checkForwardedProto = false) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure:
      encryptedCookieRequired() ||
      (checkForwardedProto && getRequestHeader("x-forwarded-proto") === "https"),
    path: "/",
    maxAge,
  };
}

export function readSessionToken(cookieName: string): string | null {
  const token = getCookie(cookieName);
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    if (token) deleteCookie(cookieName, { path: "/" });
    return null;
  }
  return token;
}

export async function createPortalSession(
  table: SessionTable,
  cookieName: string,
  userId: string,
  pruneExpired = true,
): Promise<{ token: string; maxAge: number }> {
  const previous = getCookie(cookieName);
  if (previous) {
    await run(`DELETE FROM ${table} WHERE token_hash = ?`, [sha256(previous)]);
  }
  const token = randomBytes(32).toString("base64url");
  const userAgent = (getRequestHeader("user-agent") ?? "").slice(0, 255);
  await run(
    `INSERT INTO ${table} (id, user_id, token_hash, user_agent, expires_at)
     VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? HOUR))`,
    [randomUUID(), userId, sha256(token), userAgent, SESSION_HOURS],
  );
  if (pruneExpired) {
    await run(`DELETE FROM ${table} WHERE expires_at < DATE_SUB(NOW(), INTERVAL 7 DAY)`);
  }
  return { token, maxAge: SESSION_SECONDS };
}

export async function touchPortalSession(
  table: SessionTable,
  cookieName: string,
  token: string,
  tokenHash: string,
  checkForwardedProto = false,
) {
  await run(
    `UPDATE ${table}
     SET last_seen_at = NOW(),
         expires_at = IF(expires_at < DATE_ADD(NOW(), INTERVAL 2 HOUR), DATE_ADD(NOW(), INTERVAL ? HOUR), expires_at)
     WHERE token_hash = ?
       AND last_seen_at < DATE_SUB(NOW(), INTERVAL 1 MINUTE)`,
    [SESSION_HOURS, tokenHash],
  );
  setCookie(cookieName, token, sessionCookieOptions(SESSION_SECONDS, checkForwardedProto));
}

export async function logoutPortalSession(table: SessionTable, cookieName: string) {
  const token = getCookie(cookieName);
  if (token) await run(`DELETE FROM ${table} WHERE token_hash = ?`, [sha256(token)]);
  deleteCookie(cookieName, { path: "/" });
}
