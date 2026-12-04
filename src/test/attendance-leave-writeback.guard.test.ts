import { afterEach, expect, it, vi } from "vitest";
import {
  ensureIsolatedLeaveWriteBackWorker,
  routeIsolatedLeaveApproval,
  runIsolatedLeaveWriteBackSweep,
  stopIsolatedLeaveWriteBackWorker,
} from "@/server/attendance-leave-writeback";
import type { Db } from "@/server/db";

afterEach(() => {
  stopIsolatedLeaveWriteBackWorker();
  vi.unstubAllEnvs();
});

it("stays inert when the isolated acceptance environment is absent", async () => {
  vi.stubEnv("LOA_PHASE6_ACCEPTANCE_ROOT", "");
  vi.stubEnv("LOA_PHASE6_ISOLATED_ACCEPTANCE", "");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("DB_NAME", "production_loa");

  ensureIsolatedLeaveWriteBackWorker();
  await expect(runIsolatedLeaveWriteBackSweep()).resolves.toBeUndefined();
  // A production approval must not touch the recovery-only columns or workbook tables.
  await expect(
    routeIsolatedLeaveApproval("00000000-0000-0000-0000-000000000000", {} as Db),
  ).resolves.toBe(false);
});
