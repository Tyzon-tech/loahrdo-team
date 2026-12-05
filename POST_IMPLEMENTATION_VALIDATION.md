# Post-Implementation Engineering Validation

**Validation Date:** 2026-12-05  
**Scope:** Strictly read-only / disposable-DB validation of recently applied P0, P1, and P2 improvements.  
**Guardrail Verification:** Zero modifications made to production `loa_vrtt` data, database structures (no DDL), application code, or host configuration during this validation.

---

## Executive Summary

| # | Area | Verdict | Summary |
|---|---|---|---|
| 1 | Query Performance | **PASS** *(minor risks)* | Polling reduced 4× (`5s` → `20s`), background polling disabled, global `QueryClient` defaults active; 2 minor cache/polling edge notes |
| 2 | Database Connection Pool | **PASS** | Singleton pool (`15` conns / `60` queue), zero leaks across all 3 `getConnection()` sites, `Max_used_connections=8 / 151`, `Aborted_connects=0` |
| 3 | WebDAV Reliability | **PASS** *(re-validated after fix)* | Both defects resolved and verified on disposable MariaDB 10.4: concurrent `LOCK` returns `[200, 423, ...]` with 0 deadlocks & 1 active lease; non-ZIP / malformed ZIP / macro-stripped `PUT` returns `422` JSON preserving previous valid `.xlsm` |
| 4 | Excel Synchronization | **PASS** *(1 edge risk)* | No-op sync rewrote `0` rows; 1-cell edit rewrote only `[8]`; live SSOT parity **400/400** verified rows across all 3 trackers |
| 5 | Backup and Recovery | **PASS** | `75/75` SHA-256 verified, retention filter safe, disposable restore completed in **`2.04s`** with **100% row-count parity** across 8 core tables |
| 6 | Database Index Review | **PASS (Defer DDL)** | Live `EXPLAIN` shows `attendance_leave_incidents_date_uq` already serves all 4 hot queries (`2–92` rows); proposed composite index gives negligible gain today |
| 7 | Integration Testing | **FAIL** *(pre-existing suite issues)* | `typecheck` **PASS**, `build` **PASS** (`3.51s`), all 9 targeted P0/P1/P2 suites **PASS** (`26/26`); full repo `lint`, `format:check`, `npm test`, and `test:attendance-db` fail on pre-existing non-P0/P1/P2 issues |

---

## 1. Query Performance

- **Verdict:** **PASS** *(static + jsdom verified; live browser DevTools waterfall: **NOT VERIFIED**)*
- **Evidence:**
  - `src/lib/attendance.ts:5`: `ATTENDANCE_REFRESH_MS = 20_000` (down from `5_000` ms — 75% reduction in polling frequency).
  - `src/router.tsx:6-14`: global `QueryClient` configured with `staleTime: 10_000`, `refetchOnWindowFocus: false`, `retry: 1`.
  - Background polling check across all `refetchInterval` call sites:
    - `src/routes/leaves.index.tsx:39-40`: `refetchInterval: ATTENDANCE_REFRESH_MS`, `refetchIntervalInBackground: false`.
    - `src/routes/admin/late-absences.tsx:60-61`: `refetchInterval: ATTENDANCE_REFRESH_MS`, `refetchIntervalInBackground: false`.
    - `src/routes/director/late-absences.tsx:52-53`: `refetchInterval: ATTENDANCE_REFRESH_MS`, `refetchIntervalInBackground: false`.
    - `src/routes/leaves.requests.tsx:217,233`, `src/components/attendance/AttendanceTracker.tsx:28`, `src/components/attendance/AttendanceWorkbookRegistry.tsx:121,609`: rely on TanStack Query v5 default `refetchIntervalInBackground: false`.
  - Mutation invalidation audit: all mutations across COE (`["coe"]`), Vehicle Requests (`["requests"]`, `["request", id]`, `["dashboard-stats"]`, `["notifications"]`), Vehicles (`["vehicles"]`), Permission Slips (`["permission-slip-signatories"]`), Attendance Admin (`["attendance-admin"]`, `["my-attendance"]`), and Leaves (`["leave-applications"]`) trigger explicit `invalidateQueries`.
  - Deduplication: `AppShell.tsx:410` and `_authenticated/dashboard.tsx:344` share `queryKey: ["notifications"]`, deduplicated automatically by TanStack Query.
- **Performance Measurements:**
  - `src/test/attendance-live.test.tsx`: passed with fake timers advancing `ATTENDANCE_REFRESH_MS + 1` (`20,001 ms`), confirming exactly 2 calls and automatic credit rerender.
  - Admin tab idle DB load reduced from 72 QPM/tab (6 queries × 12/min) to **18 QPM/tab** (6 queries × 3/min) while active, and **0 QPM** when hidden.
- **Remaining Risks:**
  1. `src/routes/leaves.requests.tsx:238` invalidates `["leave-applications"]` but not `["my-attendance"]`; returning to `/leaves` within 10s of HR approval can display cached credits for up to `10s` (`staleTime`) or `20s` (next poll).
  2. While a detail modal/panel is selected on `/leaves/requests`, both `["leave-applications"]` and `["leave-applications", "detail", selected]` poll every 15s concurrently.
  3. Live Chromium DevTools Network waterfall / `visibilitychange` pause was **NOT VERIFIED** in a headless browser.

---

## 2. Database Connection Pool

- **Verdict:** **PASS** *(pool load saturation test: **NOT VERIFIED**)*
- **Evidence:**
  - `src/server/db.ts:14-76`: process-wide singleton pool (`globalThis.__loaDbPoolPromise`), `connectionLimit: 15`, `maxIdle: 15`, `idleTimeout: 30_000`, `queueLimit: 60`, `waitForConnections: true`, cached `DB_SLOW_QUERY_MS` (`1000` ms).
  - Manual connection acquisition audit (`pool.getConnection()`):
    - `src/server/db.ts:117` (`withTransaction`): always calls `conn.release()` in `finally`.
    - `src/server/attendance-workbook-registry.ts:224` (`withCycleLock`): releases advisory lock and releases/destroys connection unconditionally.
    - `src/server/attendance-leave-writeback.ts:422`: releases lease, advisory locks, and connection in nested `finally` blocks.
- **Performance Measurements (Live MariaDB `10.4.32-MariaDB`):**
  - `Threads_connected`: `7` (5 idle `loa_vrtt` pool connections from running port `8080` dev server + 2 admin CLI sessions)
  - `Max_used_connections`: `8` (out of `max_connections = 151`, **5.3%** peak utilization)
  - `Aborted_connects`: `0`
  - `Connection_errors_max_connections`: `0`
  - `Slow_queries`: `0`
- **Remaining Risks:**
  - Running multiple Node processes (e.g., dev server + background CLI workers + production cluster) multiplies pool ceilings (`15 × processes`, still safe up to 8 processes under `max_connections=151`).
  - Under extreme bursts (`>75` simultaneous queries), `queueLimit=60` fails fast rather than hanging indefinitely — **NOT VERIFIED** via synthetic load benchmark.

---

## 3. WebDAV Reliability *(Updated Post-Fix: 2026-12-05)*

- **Verdict:** **PASS** *(all 10 regression scenarios verified on unit + real disposable MariaDB `10.4.32-MariaDB`; desktop Microsoft Excel over Cloudflare Tunnel: **NOT VERIFIED**)*
- **Fixes Applied (`src/server/attendance-webdav.ts`):**
  1. **Defect 1 (Concurrent `LOCK` Deadlock):** Added `acquireOrRenewWebDavLease()` which locks the existing parent primary-key row (`SELECT id FROM attendance_workbook_registry WHERE id=? FOR UPDATE`) before querying/inserting `attendance_workbook_leases`, eliminating the empty-gap InnoDB deadlock, plus a narrow bounded retry (`max 3 attempts`, fresh `withTransaction` per attempt) strictly for `ER_LOCK_DEADLOCK` (`errno 1213`).
  2. **Defect 2 (Corrupt `PUT` HTTP 500):** Caught `AppError` specifically around `saveUploadedWorkbookForActor(...)` at the WebDAV `PUT` boundary to return HTTP `422 Unprocessable Entity` with predictable `{ ok: false, error }` JSON while still rethrowing non-`AppError` system/IO errors.
- **Evidence (Unit + Disposable MariaDB 10.4 Integration Suites):**
  - `src/test/attendance-webdav.test.ts` (**4/4 PASS**, `51 ms`): verifies `OPTIONS`/`PROPFIND`/`GET`/`LOCK`/`PUT`/`412`/`UNLOCK`, parent-row locking, bounded `ER_LOCK_DEADLOCK` retry without retrying non-deadlock DB errors, and `422` JSON vs rethrown non-`AppError`.
  - `src/test/attendance-webdav.integration.test.ts` on real disposable MariaDB (`loa_webdav_test_<hex>`, **2/2 PASS**, `287 ms`):
    - **PASS — 4 simultaneous `LOCK` requests on unleased workbook:** `[200, 423, 423, 423]`, `0` deadlocks, exactly `1` active lease row.
    - **PASS — Repeated concurrent `LOCK` wave:** `[200, 423, 423, 423]`, owner preserved (`200`), still `1` active lease row.
    - **PASS — Invalid non-ZIP `PUT`:** `422` JSON `{ ok: false, error }`.
    - **PASS — Malformed/truncated ZIP `PUT`:** `422` JSON.
    - **PASS — Macro-stripped ZIP `PUT` (missing `xl/vbaProject.bin`):** `422` JSON.
    - **PASS — Failed `PUT` preservation:** `attendance_workbook_versions` unchanged (`1` version, original SHA-256 intact).
    - **PASS — Valid macro-enabled XLSM `PUT`:** `204 No Content`, updated `ETag`, `GET` returns updated `.xlsm` with `xl/vbaProject.bin` intact.
    - **PASS — `LOCK` renewal, `UNLOCK`, and next-client `LOCK`:** `200`, `204`, `200`.
  - Re-run of `validate-webdav-and-sync.mjs` harness on disposable `loa_vrtt_val_test`:
    - `concurrentLockStatuses`: **`[200, 423]`** (was `[200, 500 ER_LOCK_DEADLOCK]`).
    - `corruptPutStatus`: **`422`**, `corruptPutError: null`, `versionsAfterCorruptPut: 3` (was uncaught `AppError` → HTML `500`).
    - `concurrentPutLoserStatus: 423`, `concurrentPutWinnerStatus: 204`, `leaseExtended: true`, `winnerRevokedOnUnlock: true`, `staleSessionPutStatus: 412`, `newerVersionPreserved: true`.
- **Remaining Risks:**
  - Live desktop Microsoft Excel `Ctrl+S` round-trip over `trycloudflare.com` was **NOT VERIFIED** in this automated pass.
  - Because `attendance_workbook_leases` has no partial unique index on `(workbook_id)` for active rows (MariaDB 10.4 does not support filtered unique indexes), exclusivity relies on all lease writers locking `attendance_workbook_registry WHERE id=? FOR UPDATE` first (no schema change made per rules).

---

## 4. Excel Synchronization

- **Verdict:** **PASS** *(with 1 edge-case risk identified)*
- **Evidence (Disposable DB `loa_vrtt_val_test` + Read-Only Live `loa_vrtt` SSOT Audit):**
  - **PASS — No-op `UPDATE` detection & idempotency:** Re-running `syncVerifiedWorkbookRecords` on an identical 3-row snapshot (`ALFA`, `BRAVO`, `CHARLIE`) with a new `operationId` rewrote **`0` `hr_sheet_profiles` rows** (`synced_at` timestamps unchanged across all 3 rows).
  - **PASS — Selective row updates:** Modifying 1 cell on row 8 (`ALFA` `V`, `remaining_vl: 5 → 4`) rewrote **only row `[8]`**; unchanged rows `9` and `10` were NOT updated.
  - **PASS — Half-day, numeric, null, and BL values:** Row 9 `HS` stored `sl: 4.5`; row 10 `B` (`NP=1`) stored `bl: 0`; row 8 unused BL (`NP=0`) stored `bl: 1`. Unit test `attendance-workbook-extract.test.ts` verified `NP=0 → 1` and `NP=1 → 0`.
  - **PASS — Live SSOT Parity (`loa_vrtt` vs latest registered `.xlsm` on disk):**
    | Group | Latest Version | SHA-256 Match | Extract Time | Verified Rows Matched | Intentionally Held / Skipped |
    |---|---:|---|---:|---:|---|
    | `BASIC_ED` | v33 | `true` | `254 ms` | **103 / 103** | 0 mismatches (2 known workbook formula/date issues) |
    | `COLLEGE` | v9 | `true` | `227 ms` | **45 / 45** | 0 mismatches, 0 issues |
    | `NON_TEACHING` | v30 | `true` | `301 ms` | **252 / 252** | 4 known HR-blocked rows (`32, 88, 114, 148`) |
- **Remaining Risks:**
  - If `syncVerifiedWorkbookRecords` ever receives a workbook with `0` matched verified profiles (`matchedProfiles.length === 0`), `applyWorkbookSyncPlan` executes `SELECT * FROM hr_sheet_profiles WHERE id IN () FOR UPDATE` (`ER_PARSE_ERROR`).

---

## 5. Backup and Recovery

- **Verdict:** **PASS**
- **Evidence (Backup `backup-20261205-090841` & Disposable DB `loa_vrtt_val_restore`):**
  - **PASS — SQL integrity:** `loa_vrtt-20261205-090841.sql` is `34,894,160` bytes UTF-8 (`--result-file`) and ends with `-- Dump completed`.
  - **PASS — SHA-256 verification:** **`75 / 75`** files in `checksums.txt` (1 SQL dump + 74 `.xlsm` files) matched exact recomputed SHA-256 (`BAD = 0`).
  - **PASS — Retention pruning safety:** Tested pruning predicate (`Get-ChildItem -Directory -Filter "backup-*" | Where-Object LastWriteTime -lt (Get-Date).AddDays(-14)`) against a temp directory containing aged `backup-20200101-000000`, aged manual `phase9-prep-20261204`, and fresh `backup-20261205-000000`; matched **only** `backup-20200101-000000`.
  - **PASS — Timed disposable restore & row-count comparison:**
    - Restore command exit code: **`0`**
    - Restore duration: **`2,038 ms` (2.04 seconds)** for `34.89 MB` SQL dump into fresh `loa_vrtt_val_restore` (dropped immediately after verification).
    - Exact row-count parity (Live `loa_vrtt` vs Restored `loa_vrtt_val_restore`):

    | Table | Live `loa_vrtt` | Restored `loa_vrtt_val_restore` | Match |
    |---|---:|---:|---|
    | `users` | 12 | 12 | Exact |
    | `requests` | 66 | 66 | Exact |
    | `hrdo_coe_requests` | 38 | 38 | Exact |
    | `permission_slips` | 79 | 79 | Exact |
    | `hr_sheet_profiles` | 404 | 404 | Exact |
    | `attendance_leave_incidents` | 5,688 | 5,688 | Exact |
    | `leave_requests` | 1 | 1 | Exact |
    | `attendance_workbook_versions` | 72 | 72 | Exact |

- **Remaining Risks:**
  - Disk `registered/` has `74` `.xlsm` files vs `72` DB `attendance_workbook_versions` rows (`+2` unreferenced historical files; harmless, wastes ~0.6 MB).
  - `backup-attendance-system.ps1` is not yet scheduled as a Windows Task Scheduler job (currently manual CLI execution).

---

## 6. Database Index Review (No DDL Executed)

- **Verdict:** **PASS — Defer Proposed Composite Index**
- **Live Data Distribution (`attendance_leave_incidents`):** `5,688` total rows (`3,075` active, `2,613` inactive).
- **Live `EXPLAIN` Evidence (Read-Only on `loa_vrtt`):**
  1. `getAttendanceAdmin` join (`i JOIN p ... ORDER BY i.incident_date DESC`):
     - `p`: `ALL` (404 rows, `Using temporary; Using filesort`)
     - `i`: `ref` on **`attendance_leave_incidents_date_uq (profile_id, incident_date)`**, `rows: 6`, `Using index condition; Using where`.
     - *Impact of proposed `(profile_id, is_active, incident_date)`:* Does **NOT** remove cross-profile `Using temporary; Using filesort`.
  2. `getMyAttendance` (`WHERE profile_id=? AND is_active=1 ORDER BY incident_date DESC`):
     - `ref` on **`attendance_leave_incidents_date_uq`**, `rows: 92`, `Using where`.
     - *Impact of proposed index:* Would narrow ~92 → ~50 rows per employee (<0.2 ms gain at current size).
  3. `loadProfileLeaveBalances` (`LEFT JOIN ... AND incident_date BETWEEN cycle_start AND cycle_end`):
     - `range` on **`attendance_leave_incidents_date_uq`**, `rows: 54`, `Using where`.
  4. `createLeave` conflict check (`WHERE profile_id=? AND is_active=1 AND incident_date IN (...)`):
     - `range` on **`attendance_leave_incidents_date_uq`**, `rows: 2`, `Using index condition; Using where`.
- **Conclusion:** Existing unique key `attendance_leave_incidents_date_uq (profile_id, incident_date)` already gives `ref`/`range` access on all 4 hot queries. Adding `(profile_id, is_active, incident_date)` yields negligible measurable benefit today while increasing write cost. **Do not apply DDL** until `attendance_leave_incidents` exceeds ~50,000 rows or inactive ratio exceeds >80%.

---

## 7. Integration Testing

| Check | Command | Verdict | Exact Output / Measurements |
|---|---|---|---|
| TypeScript Check | `npm run typecheck` | **PASS** | `tsc --noEmit` exited `0` |
| Production Build | `npm run build` | **PASS** | `tsc --noEmit && vite build` exited `0`, built in **`3.51s`** |
| P0/P1/P2 Targeted Vitest Suites | `npx vitest run` (9 suites) | **PASS** | **9/9 files passed**, **26 passed**, 2 env-gated skipped (`3.89s`) |
| Full Repo ESLint | `npm run lint` | **FAIL** *(pre-existing)* | `exit 1`: 11 Prettier errors across 7 pre-existing untouched files (`scripts/reconcile-attendance-excel-production.mjs`, `src/lib/permission-schema.ts`, `src/routes/_authenticated/requests.new.tsx`, `src/server/sessions.ts`, `src/test/attendance-workbook-registry.test.ts`, `src/test/leaves.test.ts`, `src/test/permission-flow.test.ts`). **0 errors in P0/P1/P2 files.** |
| Full Repo Prettier | `npm run format:check` | **FAIL** *(pre-existing)* | `exit 1`: 8 pre-existing formatting warnings (same 7 files + `.mcp.json`). **0 warnings in P0/P1/P2 files.** |
| Full Vitest Suite | `npm test` | **FAIL** *(pre-existing)* | `exit 1`: `7 failed \| 52 passed \| 5 skipped (64 files)`, `2 failed \| 307 passed \| 76 skipped (385 tests)` (`30.67s`). Causes: (a) 5 `*.integration.test.ts` files set `@vitest-environment node` and hit `window is not defined` in `src/test/setup.ts:3` when run under default `vitest.config.ts`; (b) `src/test/attendance-oauth.test.ts` missing `isAttendanceCentralAdmin` mock export; (c) `src/test/leave-tracker-script.test.ts` (`STAFF!A2` year check). |
| Attendance DB Integration (default host `.env`) | `npm run test:attendance-db` | **FAIL** *(env + 2 test drifts)* | `exit 1`: `2 failed \| 3 passed \| 6 skipped` files (`26 failed \| 46 passed \| 9 skipped`). 24 failures are legacy Google Sheets tests blocked by host `.env` `ATTENDANCE_EXCEL_AUTHORITATIVE=true`; 2 are `listAttendanceTrackers` shape drift (`lastFileSyncAt` non-null + `latestVersionId`/`versionNumber`). |
| Attendance DB Integration (`ATTENDANCE_EXCEL_AUTHORITATIVE=false`) | `$env:ATTENDANCE_EXCEL_AUTHORITATIVE="false"; npm run test:attendance-db` | **FAIL** *(2 test drifts)* | `exit 1`: `1 failed \| 4 passed \| 6 skipped` files (**`70 passed`**, **`2 failed`**, `9 skipped` in `9.99s`). Only the 2 pre-existing `attendance.integration.test.ts:297,547` assertions expecting `lastFileSyncAt: null` failed. |
| Critical App Routes Smoke Check (`localhost:8080`) | `Invoke-WebRequest` | **PASS** | `/` (`200`), `/coe` (`200`), `/permission-slips` (`200`), `/leaves` (`307`), `/admin/late-absences` (`307`) |

---

## Consolidated Remaining Risks & Follow-Up Candidates (Not Applied Yet)

1. **Medium (CI Greenness):** Fix the 7 pre-existing Prettier errors, 2 `listAttendanceTrackers` assertions in `attendance.integration.test.ts`, `attendance-oauth.test.ts` mock export, `leave-tracker-script.test.ts`, and guard `window` in `src/test/setup.ts` for node-environment integration tests so GitHub Actions (`npm run check` + `npm run test:attendance-db`) passes 100%.
2. **Low (Sync Edge Case):** Guard `matchedProfiles.length === 0` in `syncVerifiedWorkbookRecords` before `id IN () FOR UPDATE`.
3. **Low (UX Freshness):** Invalidate `["my-attendance"]` alongside `["leave-applications"]` in `src/routes/leaves.requests.tsx:238`.
4. **Low (Ops):** Schedule `scripts/backup-attendance-system.ps1` daily via Windows Task Scheduler and consider raising Laragon `innodb_buffer_pool_size` (`16M` → `256M`) + `STRICT_TRANS_TABLES` during a maintenance window.
