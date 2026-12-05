# Data Reliability Audit

**Audit Date:** 2026-12-05  
**Scope:** Transactions, concurrency, idempotency, schema integrity, WebDAV/Excel sync, leave workflow, and CI parity.

---

## 1. Strengths Already Verified in Codebase

- **Strong Relational Integrity:** `loa_vrtt` enforces **73 foreign key constraints** across 46 tables plus composite unique keys on critical invariants (`attendance_leave_incidents(profile_id, incident_date)`, `hr_sheet_profiles(department_group, sheet_row_number)`, `attendance_workbook_versions(workbook_id, version_number)`, `attendance_workbook_versions(workbook_id, sha256)`, `attendance_workbook_sync_audit_events(operation_id, event_key)`).
- **Transactional Leave & Sync Boundaries:**
  - `createLeave` (`src/server/leaves.ts:274`) locks `hr_sheet_profiles ... FOR UPDATE`, checks date conflicts against `leave_request_days` and active `attendance_leave_incidents`, validates available credits, and inserts `leave_requests` + `leave_request_days` atomically.
  - `applyWorkbookRecordSync` (`src/server/attendance-workbook-record-sync.ts:609`) acquires `FOR UPDATE` row locks in deterministic order, enforces optimistic concurrency (`assertExpectedCurrent`), supports full-snapshot reconciliation (additions, modifications, deletions), and preserves acknowledged explanations in `attendance_incident_responses`.
  - `attendance-workbook-registry.ts` uses MySQL advisory cycle locks (`GET_LOCK`) and SHA-256 content verification before writing/reading immutable `.xlsm` versions.
- **Authoritative Excel Guard:** Legacy Google Sheets webhooks are blocked server-side when `ATTENDANCE_EXCEL_AUTHORITATIVE=true`, preventing split-brain overwrites.

---

## 2. Reliability Risks & Defects Identified

### Risk REL-1 (High): MariaDB 10.4 Lacks `STRICT_TRANS_TABLES` in Live `sql_mode`
- **Observed:** `@@sql_mode = NO_ZERO_IN_DATE,NO_ZERO_DATE,NO_ENGINE_SUBSTITUTION`.
- **Failure Mode:** MariaDB silently truncates overlong `VARCHAR` values or coerces invalid numeric/date casts to `0` / `'0000-00-00'` instead of failing the transaction, whereas CI (`mysql:8.0`) enforces `STRICT_TRANS_TABLES` by default.
- **Mitigation:** Enable `STRICT_TRANS_TABLES` in Laragon `my.ini` (and/or test against MariaDB 10.4 in CI) so invalid writes fail loudly inside transactions rather than persisting silently corrupted values.

### Risk REL-2 (High): WebDAV `PUT` Without `baseVersionId` Allows Blind Overwrite If Lease Expires Mid-Edit
- **Location:** `src/server/attendance-webdav.ts:285-315`.
- **Scenario:** User A opens a workbook via `ms-excel:ofe|u|` (acquiring a 30-minute lease). If User A's laptop sleeps >30 minutes, the lease expires; User B opens and saves v29; User A wakes up and hits `Ctrl+S` → `PUT` passes no `baseVersionId` to `saveUploadedWorkbookForActor`, and since User B already released their lease (`UNLOCK`), `otherLease` is empty and User A's `PUT` overwrites User B's v29 with v30!
- **Fix (Small & Surgical):** Check the `If` / `If-Match` header or verify that the WebDAV session's `connector_id` STILL holds an active (or most recently acquired) lease — or track `base_version_id` per WebDAV session and return `412 Precondition Failed` / `423 Locked` if `latest.version_number` advanced by another actor since this session opened!

### Risk REL-3 (High): `DB_CONNECTION_LIMIT=5` Can Starve Multi-Step Transactions & Deadlock Under Advisory Locks
- **Location:** `src/server/db.ts:52` (`connectionLimit: 5`, `queueLimit: 20`).
- **Scenario:** `withCycleLock` (`GET_LOCK`) holds 1 connection, nested `withTransaction` acquires a 2nd connection, and `getAttendanceAdmin()` bursts 6 parallel queries via `Promise.all`. With just 2 concurrent admin tabs + 1 Excel save, the 5-connection pool saturates and queues/fails with `Queue limit reached` or deadlocks if nested `getConnection()` calls wait on each other!
- **Fix:** Raise default `DB_CONNECTION_LIMIT` to `15` (still well below MariaDB `max_connections=151`) and ensure nested transactional helpers always pass the existing `db` connection rather than acquiring a second pool connection.

### Risk REL-4 (Medium): Unpruned `attendance_workbook_connectors` & Expired Sessions Accumulate Indefinitely
- **Locations:**
  - `src/server/attendance-webdav.ts:72` inserts a new row into `attendance_workbook_connectors` on every `Open in Microsoft Excel` click; expired (>12h) rows are never deleted or marked revoked.
  - `attendance_sessions` (27 rows), `sessions` (8 rows), `attendance_workbook_leases` (91 rows) retain expired historical rows unless touched by login/cleanup paths.
- **Fix:** Mark WebDAV connector `revoked_at=CURRENT_TIMESTAMP(3)` on `UNLOCK` (or opportunistically prune expired `WebDAV:%` rows older than 7 days when minting a new session).

### Risk REL-5 (Medium): `scripts/migrate-attendance.mjs` Re-Executes Raw SQL Files Without a Migration History Table
- **Location:** `scripts/migrate-attendance.mjs:21-35`.
- **Behavior:** Runs all 10 `.sql` files in sequence on every invocation, relying on every statement being manually idempotent (`IF NOT EXISTS`). Earlier we saw `loa_vrtt` app user lacks `ALTER` privilege (DDL requires `DB_MIGRATION_USER=root`), and any non-idempotent `ALTER TABLE` fails mid-script without recording which migrations already succeeded.
- **Fix:** Add a tiny `schema_migrations(filename PRIMARY KEY, applied_at)` check in `migrate-attendance.mjs` (or verify every migration file is strictly idempotent on both MariaDB 10.4 and MySQL 8.0).

### Risk REL-6 (Medium): Multi-File Partial Failure Window Between Disk Write and DB Commit on Workbook Upload
- **Location:** `src/server/attendance-workbook-registry.ts:734-762,799-807`.
- **Current Protection:** Good — uses `flag: "wx"` + `safeRemoveUnregisteredWorkbookFile` in `catch`.
- **Residual Gap:** If Node crashes (`SIGKILL`/power loss) between `writeFile` and `COMMIT`, an orphan `.xlsm` file remains in `registered/<cycle>/<workbook>/`. Harmless to DB consistency (unreferenced by `attendance_workbook_versions`), only wastes ~300 KB disk space; document in recovery runbook.

### Risk REL-7 (Low): `getLeave()` Runs a Second Query Unconditionally Instead of One Join
- **Location:** `src/server/leaves.ts:311-334`.
- **Behavior:** Executes `SELECT * FROM leave_requests` then `loadProfileLeaveBalances(rows[0].profile_id)`. Functionally safe and consistent; minimal latency (<2 ms), low priority.

### Risk REL-8 (Low): `attendance_leave_writeback` Background Poller Only Runs in Isolated Test Mode
- **Location:** `src/server.ts:13`, `src/server/attendance-leave-writeback.ts`.
- **Behavior:** In production (`ATTENDANCE_EXCEL_AUTHORITATIVE=true`), HR approval triggers immediate synchronous write-back (`routeIsolatedLeaveApproval`). If a transient failure puts a request into `excel_error` with `sync_next_attempt_at`, there is no background retry sweep running in production unless manually retried or triggered.
- **Mitigation:** Document manual retry check in runbook; optionally enable a low-frequency (60s) retry check in production only for rows with `sync_status='excel_error' AND sync_permanent=0 AND sync_next_attempt_at <= NOW()`.
