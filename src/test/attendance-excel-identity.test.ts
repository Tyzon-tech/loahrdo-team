import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  attendanceExcelIdentityProof,
  deriveAttendanceExcelServerId,
} from "@/server/attendance-excel-identity";
import { verifyIdentity } from "../../scripts/attendance-excel-verify-identity.mjs";

describe("attendance Excel server identity", () => {
  const secret = "a".repeat(32);

  it("is stable for URL aliases but distinct for separate environment credentials or databases", () => {
    const identity = deriveAttendanceExcelServerId(secret, "loa_vrtt");

    expect(deriveAttendanceExcelServerId(secret, "loa_vrtt")).toBe(identity);
    expect(deriveAttendanceExcelServerId(secret, "loa_vrtt_test")).not.toBe(identity);
    expect(deriveAttendanceExcelServerId("b".repeat(32), "loa_vrtt")).not.toBe(identity);
    expect(identity).toMatch(/^[a-f0-9]{64}$/);
  });

  it("requires a strong server secret and a database name", () => {
    expect(() => deriveAttendanceExcelServerId("short", "loa_vrtt")).toThrow(
      "TICKET_VERIFICATION_SECRET must contain at least 32 bytes.",
    );
    expect(() => deriveAttendanceExcelServerId(secret, " ")).toThrow("DB_NAME must be configured.");
  });

  it("pins a stable, per-installation signing key and rejects challenge replay", async () => {
    vi.stubEnv("DB_NAME", "loa_identity_test");
    vi.stubEnv("TICKET_VERIFICATION_SECRET", secret);
    const root = await mkdtemp(path.join(os.tmpdir(), "loa-identity-"));
    const other = await mkdtemp(path.join(os.tmpdir(), "loa-other-identity-"));
    const nonce = randomBytes(32).toString("base64url");
    try {
      const proof = await attendanceExcelIdentityProof(nonce, root);
      expect(verifyIdentity(proof, nonce).publicKey).toBe(proof.publicKey);
      expect((await attendanceExcelIdentityProof(nonce, root)).publicKey).toBe(proof.publicKey);
      expect((await attendanceExcelIdentityProof(nonce, other)).publicKey).not.toBe(
        proof.publicKey,
      );
      expect(() => verifyIdentity(proof, randomBytes(32).toString("base64url"))).toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(other, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });
});
