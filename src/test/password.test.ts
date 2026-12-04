import { describe, expect, it } from "vitest";
import { DUMMY_HASH, hashPassword, verifyPassword } from "@/server/password";
import { isLocalEnvironmentIp } from "@/server/rate-limit";
describe("password hashing", () => {
  it("stores a salted scrypt hash instead of the password", async () => {
    const hash = await hashPassword("PFMO-trip-2026!");
    expect(hash).toMatch(/^scrypt\$/);
    expect(hash).not.toContain("PFMO-trip-2026!");
    expect(await hashPassword("PFMO-trip-2026!")).not.toBe(hash);
  });

  it("verifies the correct password and rejects a wrong one", async () => {
    const hash = await hashPassword("PFMO-trip-2026!");
    expect(await verifyPassword("PFMO-trip-2026!", hash)).toBe(true);
    expect(await verifyPassword("Wrong-password-2026!", hash)).toBe(false);
  });

  it("rejects malformed stored hashes and the Google placeholder hash", async () => {
    expect(await verifyPassword("anything", "plain-text")).toBe(false);
    expect(await verifyPassword("anything", "scrypt$1$1$1$abc$def")).toBe(false);
    expect(await verifyPassword("not-a-real-password", DUMMY_HASH)).toBe(false);
  });

  it("treats only RFC1918 172.16.0.0/12 addresses as local", () => {
    expect(isLocalEnvironmentIp("172.16.0.1")).toBe(true);
    expect(isLocalEnvironmentIp("172.31.255.1")).toBe(true);
    expect(isLocalEnvironmentIp("172.15.0.1")).toBe(false);
    expect(isLocalEnvironmentIp("172.64.10.5")).toBe(false);
    expect(isLocalEnvironmentIp("172.217.20.14")).toBe(false);
  });
});
