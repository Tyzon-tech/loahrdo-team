# Database Performance Audit

**Audit Date:** 2026-12-05  
**Live Database Inspected:** `loa_vrtt` on `10.4.32-MariaDB` (read-only queries & `EXPLAIN` plans)

---

## 1. Engine & Connection Pool Measurements

| Metric / Config | Observed Value | Source | Assessment |
|---|---|---|---|
| Engine | `10.4.32-MariaDB` | `SELECT VERSION()` | Healthy, but differs from CI (`mysql:8.0`) |
| `innodb_buffer_pool_size` | `16,777,216` (**16 MiB**) | `@@innodb_buffer_pool_size` | **Undersized** — total DB is already ~29 MiB; active working set + BLOB rows evict hot index pages |
| `max_connections` | `151` | `@@max_connections` | Plenty of server headroom |
| App pool `DB_CONNECTION_LIMIT` | Default `5` (env-configurable `1..100`) | `src/server/db.ts:52` | **Too low** under concurrent 5-second polling + multi-query `Promise.all` endpoints (`getAttendanceAdmin` alone fires 6 parallel queries!) |
| App pool `DB_QUEUE_LIMIT` | Default `20` | `src/server/db.ts:60` | Small burst queue; bursts of >25 concurrent queries reject immediately |
| Slow query logging | `DB_SLOW_QUERY_MS` default `1000ms`; reparsed from env on every query | `src/server/db.ts:18-35` | Good baseline instrumentation; threshold can be cached once at startup |

---

## 2. Largest Tables & Storage Profile (`loa_vrtt`)

| Table | Rows | Size (MB) | Primary Driver |
|---|---:|---:|---|
| `notification_attachments` | 34 | 11.02 | Inline base64 ticket images |
| `request_signatures` | 130 | 4.55 | Inline base64 signature PNGs |
| `attendance_leave_incidents` | 5,152 | 3.70 | Historical + active daily attendance records |
| `permission_slips` | 76 | 3.58 | Inline base64 signatures/documents |
| `hrdo_coe_documents` | 4 | 1.52 | Inline base64 COE PDFs |
| `leave_requests` | 1 | 1.09 | Inline base64 signatures + medical certificates |
| `analytics_pageviews` | 4,489 | 0.56 | Unbounded append-only pageview log |
| `attendance_workbook_sync_audit_events` | 107 | 0.44 | JSON audit payloads |
| `hr_sheet_profiles` | 404 | 0.25 | Active + 1 inactive employee row |

---

## 3. Slow Query & Execution Plan Findings (`EXPLAIN` Evidence)

### Finding DB-1 (High): Full Table Scan + Filesort on `attendance_leave_incidents` (5,152 rows) Every 5 Seconds
- **Location:** `src/server/attendance.ts:387-393` (`getAttendanceAdmin()`), polled every `5_000` ms by `src/routes/admin/late-absences.tsx:60`.
- **Query:**
  ```sql
  SELECT i.* FROM attendance_leave_incidents i
  JOIN hr_sheet_profiles p ON p.id=i.profile_id
  WHERE p.is_active=1 AND i.is_active=1
    AND i.incident_date BETWEEN p.cycle_start AND p.cycle_end
  ORDER BY i.incident_date DESC
  ```
- **`EXPLAIN` on `attendance_leave_incidents WHERE is_active=1 ORDER BY incident_date DESC`:**
  - `type: ALL`, `key: NULL`, `rows: 5152`, `Extra: Using where; Using filesort`.
- **Why:** Existing indexes are `(profile_id, incident_date)` and `(incident_date, code)`. Neither leads with `is_active`, and `getAttendanceAdmin()` loads **all 404 profiles + all active incidents** in one unpaginated payload every 5 seconds while the UI only shows 15 rows per page!
- **Impact:** High CPU + InnoDB churn (`SELECT i.*` also reads `explanation` TEXT column unnecessarily for the employee records table).
- **Recommended Fix:**
  1. Replace `SELECT i.*` with explicit columns (`id, profile_id, incident_date, code, credited_days`) and `SELECT *` on `hr_sheet_profiles` with needed columns.
  2. Drop the legacy `SELECT * FROM sheet_sources` query in `getAttendanceAdmin()` (`src/server/attendance.ts:373`) since Google Sheets is retired.
  3. Add composite index `attendance_leave_incidents(is_active, incident_date)` **only if** `getAttendanceAdmin` stays unpaginated; better yet, add composite index `attendance_leave_incidents(profile_id, is_active, incident_date)` which serves BOTH `listMyAttendance`, `loadProfileLeaveBalances`, `createLeave` conflict checks, and paginated admin reads (low write overhead: 1 narrow index on an append-light table).

### Finding DB-2 (High): N×Row Unconditional `UPDATE hr_sheet_profiles` + O(N×M) Filtering Inside Excel Sync Transaction
- **Location:** `src/server/attendance-workbook-record-sync.ts:666-765` (`applyWorkbookRecordSync`).
- **Behavior:** On every Excel save of `NON_TEACHING` (252 rows), the transaction executes **252 individual `UPDATE hr_sheet_profiles`** statements even when only 1 employee's cell changed, and calls `storedIncidents.filter(i => i.profile_id === profile.id)` twice inside the employee loop (`O(employees × incidents)`).
- **Recommended Fix:**
  1. Pre-group `storedIncidents` into a `Map<string, StoredIncidentRow[]>` once before the loop.
  2. Compare incoming balances/cycle dates against the locked `profile` row; skip `UPDATE hr_sheet_profiles` when all values are unchanged (keeps `synced_at` update or batch-updates `synced_at` in one `UPDATE ... WHERE id IN (?)`). Cuts a 1-cell save from ~253 write round trips to **2–3**.

### Finding DB-3 (High): `SELECT *` Pulling Large Base64 Blobs on Hot Tables
- **Locations:**
  - `src/server/leaves.ts:314` (`getLeave` — acceptable on single-record detail view, good that `listLeaves` line 192 already projects narrow columns).
  - `src/server/attendance.ts:137,290,322,359,373,374,378,388` (`SELECT *` on profiles, claims, incidents, audit logs).
  - `src/server/admin-receipts.ts:160` (`SELECT * FROM (... UNION ALL ...) AS receipts`).
  - `src/server/attendance-workbook-record-sync.ts:620,1481,1521` (`SELECT *` on profiles & incidents).
- **Recommended Fix:** Project explicit columns on list/sync queries so future TEXT/BLOB columns never silently bloat payloads or evict InnoDB buffer pages.

### Finding DB-4 (Medium): `OR` Predicate Forces Full Scan + Filesort on `leave_requests`
- **Location:** `src/server/leaves.ts:192` (`listLeaves()`), polled every `15_000` ms.
- **Query:** `WHERE employee_id=? OR recommender_id=? ORDER BY created_at DESC LIMIT 200`
- **`EXPLAIN`:** `type: ALL`, `key: NULL`, `Extra: Using where; Using filesort`.
- **Why:** `OR` across two different columns prevents single-index range scan without `UNION`, and `leave_queue` is `(recommender_id, status)` without `created_at`.
- **Assessment (Ponytail):** Currently 1 row in `leave_requests`; at <5,000 rows, MariaDB `index_merge` or a `UNION ALL` rewrite is trivial. Wait until row count grows or rewrite to `UNION` only when refactoring `listLeaves`, no speculative index needed today.

### Finding DB-5 (Medium): Full Scan + Filesort on `hr_sheet_profiles` Active Listing
- **Location:** `src/server/attendance.ts:378` (`WHERE is_active = 1 ORDER BY department_group, sheet_row_number`).
- **`EXPLAIN`:** `type: ALL`, `rows: 404`, `Extra: Using where; Using filesort`.
- **Why:** Unique index is `(department_group, sheet_row_number)` without `is_active`; MariaDB chooses full scan over 404 rows (~250 KB). Cheap right now (<1 ms), becomes useful to index `(is_active, department_group, sheet_row_number)` only if historical inactive profiles grow into the thousands.

### Finding DB-6 (Medium): Frontend Polling Multiplies DB Load Across All Tabs
- `ATTENDANCE_REFRESH_MS = 5_000` (`src/lib/attendance.ts:5`) drives:
  - `/admin/late-absences` (6 queries / 5s = 72 QPM per tab)
  - `/director/late-absences` (`refetchIntervalInBackground: true`! Polls even when minimized/hidden!)
  - `/leaves` (2–3 queries / 5s per employee tab)
- Raising default polling interval to `15_000–30_000` ms, disabling `refetchIntervalInBackground` on `/director/late-absences`, and setting a sensible `staleTime` (e.g., `10_000` ms) in `src/router.tsx` cuts baseline DB load by **65–80%** with zero UX loss (mutations already invalidate queries immediately).

### Finding DB-7 (Low): Redundant Single-Column Indexes
- `requests`: has both `requests_status_idx (status)` and `requests_status_date_idx (status, date_start, submitted_at)` — the leading column of the composite index already covers `status` lookups.
- `leave_requests`: has both `leave_sync (sync_status)` and `leave_sync_recovery (sync_status, sync_permanent, sync_next_attempt_at)` — redundant leading index.
- `hrdo_coe_requests`: has `hrdo_coe_status_idx (status)` alongside `hrdo_coe_requested_idx (requested_at, status)` (kept useful for status-only filters).
- **Write-impact check:** Dropping the 2 redundant indexes (`requests_status_idx`, `leave_sync`) reduces write amplification slightly at zero read cost, though volume is currently low.

### Finding DB-8 (Low / Ops): Unbounded `analytics_pageviews` Growth (4,489 rows) & 16 MiB InnoDB Buffer Pool
- `analytics_pageviews` grows indefinitely with no retention pruning job, and MariaDB's `innodb_buffer_pool_size` is still at the Laragon default of **16 MiB**.
- Raising `innodb_buffer_pool_size` in Laragon `my.ini` to `256M`–`512M` keeps the entire `loa_vrtt` dataset resident in RAM with zero application code changes.
