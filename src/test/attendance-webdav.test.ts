import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  all: vi.fn(),
  run: vi.fn(),
  withTransaction: vi.fn(),
  requireAttendanceSession: vi.fn(),
  readLatestRegisteredWorkbookFile: vi.fn(),
  saveUploadedWorkbookForActor: vi.fn(),
}));

vi.mock("@/server/db", () => ({
  all: mocks.all,
  run: mocks.run,
  withTransaction: mocks.withTransaction,
}));
vi.mock("@/server/attendance-auth", () => ({
  requireAttendanceSession: mocks.requireAttendanceSession,
}));
vi.mock("@/server/attendance-workbook-registry", () => ({
  readLatestRegisteredWorkbookFile: mocks.readLatestRegisteredWorkbookFile,
  saveUploadedWorkbookForActor: mocks.saveUploadedWorkbookForActor,
}));

import { AppError } from "@/lib/errors";
import {
  createAttendanceWebDavLaunch,
  handleAttendanceWebDavRequest,
} from "@/server/attendance-webdav";

const validToken = "A".repeat(43);
const workbookId = "11111111-1111-4111-8111-111111111111";
const latestFile = {
  workbookId,
  group: "NON_TEACHING" as const,
  versionId: "22222222-2222-4222-8222-222222222222",
  versionNumber: 5,
  filename: "NonTeaching2026.xlsm",
  bytes: Buffer.from("PK\x03\x04fake-xlsm"),
  sha256: "b".repeat(64),
  updatedAt: new Date("2026-12-05T00:00:00.000Z"),
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.withTransaction.mockImplementation(async (fn: (db: unknown) => Promise<unknown>) => fn({}));
  mocks.readLatestRegisteredWorkbookFile.mockResolvedValue(latestFile);
});

describe("attendance WebDAV direct Excel launch", () => {
  it("mints an ms-excel URI directly without requiring workstation pairing", async () => {
    mocks.requireAttendanceSession.mockResolvedValue({
      id: "user-1",
      name: "HR Staff",
      role: "HRDO_ADMIN",
      accountRole: "admin",
      mustChangePassword: false,
      needsProfileCompletion: false,
    });
    mocks.all.mockResolvedValueOnce([]);
    mocks.run.mockResolvedValueOnce({ affectedRows: 1 });

    const launched = await createAttendanceWebDavLaunch({
      workbookId,
      origin: "https://example.trycloudflare.com",
    });

    expect(launched.uri).toMatch(
      /^ms-excel:ofe\|u\|https:\/\/example\.trycloudflare\.com\/api\/attendance\/webdav\/[A-Za-z0-9_-]{43}\/NonTeaching\.xlsm$/,
    );
  });

  it("handles OPTIONS, PROPFIND, GET, LOCK, PUT, and UNLOCK for Excel direct editing", async () => {
    const sessionRow = {
      connector_id: "conn-1",
      workbook_id: workbookId,
      user_id: "user-1",
      workstation_name: "WebDAV:HR Staff",
      created_at: new Date("2026-12-05T01:00:00.000Z"),
    };

    const optRes = await handleAttendanceWebDavRequest(
      new Request(`https://example.test/api/attendance/webdav/${validToken}/NonTeaching.xlsm`, {
        method: "OPTIONS",
      }),
    );
    expect(optRes.status).toBe(200);
    expect(optRes.headers.get("DAV")).toBe("1, 2");
    expect(optRes.headers.get("MS-Author-Via")).toBe("DAV");

    // PROPFIND
    mocks.all.mockResolvedValueOnce([sessionRow]);
    const propRes = await handleAttendanceWebDavRequest(
      new Request(`https://example.test/api/attendance/webdav/${validToken}/NonTeaching.xlsm`, {
        method: "PROPFIND",
        headers: { Depth: "0" },
      }),
    );
    expect(propRes.status).toBe(207);
    expect(await propRes.text()).toContain("NonTeaching.xlsm");

    // GET
    mocks.all.mockResolvedValueOnce([sessionRow]);
    const getRes = await handleAttendanceWebDavRequest(
      new Request(`https://example.test/api/attendance/webdav/${validToken}/NonTeaching.xlsm`, {
        method: "GET",
      }),
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Cache-Control")).not.toContain("no-store");
    expect(Buffer.from(await getRes.arrayBuffer())).toEqual(latestFile.bytes);

    // LOCK blocked when another session owns the lease
    mocks.all
      .mockResolvedValueOnce([sessionRow])
      .mockResolvedValueOnce([{ id: workbookId }])
      .mockResolvedValueOnce([{ id: "other-lease", connector_id: "conn-other" }]);
    const blockedRes = await handleAttendanceWebDavRequest(
      new Request(`https://example.test/api/attendance/webdav/${validToken}/NonTeaching.xlsm`, {
        method: "LOCK",
      }),
    );
    expect(blockedRes.status).toBe(423);

    // LOCK acquired when free (locks parent registry row first)
    mocks.all
      .mockResolvedValueOnce([sessionRow])
      .mockResolvedValueOnce([{ id: workbookId }])
      .mockResolvedValueOnce([]);
    const lockRes = await handleAttendanceWebDavRequest(
      new Request(`https://example.test/api/attendance/webdav/${validToken}/NonTeaching.xlsm`, {
        method: "LOCK",
      }),
    );
    expect(lockRes.status).toBe(200);
    expect(lockRes.headers.get("Lock-Token")).toMatch(/^<opaquelocktoken:/);

    // PUT saves and syncs workbook when own lease is active
    mocks.all
      .mockResolvedValueOnce([sessionRow])
      .mockResolvedValueOnce([{ id: "own-lease", connector_id: "conn-1" }]);
    mocks.saveUploadedWorkbookForActor.mockResolvedValueOnce({
      versionId: "33333333-3333-4333-8333-333333333333",
      versionNumber: 6,
      filename: "NonTeaching2026.xlsm",
      sha256: "c".repeat(64),
      duplicate: false,
    });
    const putRes = await handleAttendanceWebDavRequest(
      new Request(`https://example.test/api/attendance/webdav/${validToken}/NonTeaching.xlsm`, {
        method: "PUT",
        body: Buffer.from("PK\x03\x04updated-xlsm"),
      }),
    );
    expect(putRes.status).toBe(204);
    expect(putRes.headers.get("ETag")).toBe(`"${"c".repeat(64)}"`);
    expect(mocks.saveUploadedWorkbookForActor).toHaveBeenCalledWith(
      expect.objectContaining({
        workbookId,
        actorId: "user-1",
        source: "excel-webdav",
      }),
    );

    // Stale-session PUT rejected with 412 when lease expired and a newer version exists
    const staleSession = {
      ...sessionRow,
      created_at: new Date("2026-12-04T23:00:00.000Z"),
    };
    mocks.all.mockResolvedValueOnce([staleSession]).mockResolvedValueOnce([]);
    const staleRes = await handleAttendanceWebDavRequest(
      new Request(`https://example.test/api/attendance/webdav/${validToken}/NonTeaching.xlsm`, {
        method: "PUT",
        body: Buffer.from("PK\x03\x04stale-xlsm"),
      }),
    );
    expect(staleRes.status).toBe(412);

    // UNLOCK releases lease while keeping session token valid for Excel Enable Editing / re-lock
    mocks.run.mockClear();
    mocks.all.mockResolvedValueOnce([sessionRow]);
    const unlockRes = await handleAttendanceWebDavRequest(
      new Request(`https://example.test/api/attendance/webdav/${validToken}/NonTeaching.xlsm`, {
        method: "UNLOCK",
      }),
    );
    expect(unlockRes.status).toBe(204);
    expect(
      mocks.run.mock.calls.some(
        ([sql]) =>
          typeof sql === "string" &&
          sql.includes("UPDATE attendance_workbook_leases") &&
          sql.includes("released_at"),
      ),
    ).toBe(true);
    expect(
      mocks.run.mock.calls.some(
        ([sql]) =>
          typeof sql === "string" &&
          sql.includes("UPDATE attendance_workbook_connectors") &&
          sql.includes("revoked_at"),
      ),
    ).toBe(false);
  });

  it("retries bounded ER_LOCK_DEADLOCK on LOCK in a fresh transaction and does not retry non-deadlock DB errors", async () => {
    const sessionRow = {
      connector_id: "conn-1",
      workbook_id: workbookId,
      user_id: "user-1",
      workstation_name: "WebDAV:HR Staff",
      created_at: new Date("2026-12-05T01:00:00.000Z"),
    };
    const deadlock = Object.assign(new Error("Deadlock found"), {
      code: "ER_LOCK_DEADLOCK",
      errno: 1213,
    });
    mocks.all.mockResolvedValueOnce([sessionRow]);
    mocks.withTransaction
      .mockRejectedValueOnce(deadlock)
      .mockImplementationOnce(async (fn: (db: unknown) => Promise<unknown>) => fn({}));
    mocks.all.mockResolvedValueOnce([{ id: workbookId }]).mockResolvedValueOnce([]);

    const res = await handleAttendanceWebDavRequest(
      new Request(`https://example.test/api/attendance/webdav/${validToken}/NonTeaching.xlsm`, {
        method: "LOCK",
      }),
    );
    expect(res.status).toBe(200);
    expect(mocks.withTransaction).toHaveBeenCalledTimes(2);

    // Non-deadlock DB error must NOT be retried
    mocks.withTransaction.mockReset();
    mocks.all.mockResolvedValueOnce([sessionRow]);
    mocks.withTransaction.mockRejectedValueOnce(
      Object.assign(new Error("Connection lost"), { code: "PROTOCOL_CONNECTION_LOST" }),
    );
    await expect(
      handleAttendanceWebDavRequest(
        new Request(`https://example.test/api/attendance/webdav/${validToken}/NonTeaching.xlsm`, {
          method: "LOCK",
        }),
      ),
    ).rejects.toThrow("Connection lost");
    expect(mocks.withTransaction).toHaveBeenCalledTimes(1);
  });

  it("returns HTTP 422 JSON for invalid workbook AppError on PUT and rethrows unexpected errors", async () => {
    const sessionRow = {
      connector_id: "conn-1",
      workbook_id: workbookId,
      user_id: "user-1",
      workstation_name: "WebDAV:HR Staff",
      created_at: new Date("2026-12-05T01:00:00.000Z"),
    };

    mocks.all
      .mockResolvedValueOnce([sessionRow])
      .mockResolvedValueOnce([{ id: "own-lease", connector_id: "conn-1" }]);
    mocks.saveUploadedWorkbookForActor.mockRejectedValueOnce(
      new AppError("Can't find end of central directory : is this a zip file ?"),
    );

    const invalidRes = await handleAttendanceWebDavRequest(
      new Request(`https://example.test/api/attendance/webdav/${validToken}/NonTeaching.xlsm`, {
        method: "PUT",
        body: Buffer.from("NOT_A_ZIP_FILE"),
      }),
    );
    expect(invalidRes.status).toBe(422);
    expect(invalidRes.headers.get("Content-Type")).toContain("application/json");
    expect(await invalidRes.json()).toEqual({
      ok: false,
      error: "Can't find end of central directory : is this a zip file ?",
    });

    // Unexpected non-AppError must propagate rather than being swallowed as 422
    mocks.all
      .mockResolvedValueOnce([sessionRow])
      .mockResolvedValueOnce([{ id: "own-lease", connector_id: "conn-1" }]);
    mocks.saveUploadedWorkbookForActor.mockRejectedValueOnce(new Error("Disk I/O failure"));
    await expect(
      handleAttendanceWebDavRequest(
        new Request(`https://example.test/api/attendance/webdav/${validToken}/NonTeaching.xlsm`, {
          method: "PUT",
          body: Buffer.from("PK\x03\x04valid"),
        }),
      ),
    ).rejects.toThrow("Disk I/O failure");
  });
});
