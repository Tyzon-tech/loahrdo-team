# Engineering Improvement Plan (Ranked)

**Audit Date:** 2026-12-05  
**Principle:** Smallest correct change with measured impact. Zero speculative abstractions, zero new libraries, zero breaking changes across all 4 integrated systems (Vehicle Reservation, HRDO COE, Permission Slip, Late & Absences).

---

## Ranked Backlog

| Priority | Item | Category | Measured Impact | Risk | Effort | Target Files / Scope |
|---|---|---|---|---|---|---|
| **P0** | **1. Reduce 5-second polling & fix background director polling + set `QueryClient` defaults** | Frontend & DB Perf | **-65% to -80% idle DB queries** (stops 72 QPM/tab from `/admin/late-absences` and hidden-tab polling on `/director/late-absences`) | Very Low | S (30 min) | `src/lib/attendance.ts`, `src/routes/director/late-absences.tsx`, `src/router.tsx` |
| **P0** | **2. Protect WebDAV `PUT` against stale-lease overwrite (`412`/`423`) & revoke connector on `UNLOCK`** | Data Reliability | Prevents silent overwrite if a user's laptop sleeps >30m and another HR user saves a newer version; stops `attendance_workbook_connectors` row accumulation | Low | S (45 min) | `src/server/attendance-webdav.ts`, `src/test/attendance-webdav.test.ts` |
| **P0** | **3. Raise default `DB_CONNECTION_LIMIT` (`5` → `15`) & cache `DB_SLOW_QUERY_MS`** | DB Perf & Reliability | Eliminates pool starvation / queue errors under concurrent `Promise.all` admin loads + Excel sync transactions | Very Low | XS (15 min) | `src/server/db.ts` |
| **P1** | **4. Eliminate redundant 252× `UPDATE hr_sheet_profiles` & O(N×M) filtering in Excel sync** | DB Perf | Cuts single-cell Excel save from **~253 write round trips to ~2–3**; eliminates quadratic in-memory filter loop | Low | S (45 min) | `src/server/attendance-workbook-record-sync.ts` |
| **P1** | **5. Trim `getAttendanceAdmin()` payload & drop legacy `sheet_sources` query + add index `attendance_leave_incidents(profile_id, is_active, incident_date)`** | DB Perf | Eliminates `SELECT *` on 5,152-row `attendance_leave_incidents` + 404-row `hr_sheet_profiles`; accelerates employee dashboard, `loadProfileLeaveBalances`, and leave conflict checks | Low | M (1 hr) | `src/server/attendance.ts`, new idempotent migration in `scripts/migrations/` |
| **P1** | **6. Ops config: raise Laragon MariaDB `innodb_buffer_pool_size` (16M → 256M) & enable `STRICT_TRANS_TABLES`** | DB Perf & Reliability | Keeps entire ~29 MB DB resident in RAM; aligns MariaDB strictness with CI (`mysql:8.0`) | Low (requires MariaDB restart + approval) | XS (10 min) | Laragon `my.ini` (host config, explicit user approval required) |
| **P2** | **7. Add `schema_migrations` tracking to `scripts/migrate-attendance.mjs` & verify MariaDB 10.4 + MySQL 8.0 parity** | Data Reliability | Prevents re-running historical DDL on every deploy and makes partial migration failures immediately visible | Low | S (45 min) | `scripts/migrate-attendance.mjs` |
| **P2** | **8. Automated daily backup script (DB + `.xlsm` + SHA-256 + 14-day retention) & verified staging restore drill** | Recovery | Turns manual Phase 9 backups into repeatable 1-command verified backups matching `DATA_RECOVERY_RUNBOOK.md` | Very Low | S (45 min) | `scripts/backup-attendance-system.ps1` |
| **P3** | **9. Optional cleanup: drop 2 redundant indexes (`requests_status_idx`, `leave_sync`) & prune `analytics_pageviews` > 180 days** | DB Hygiene | Minor write-amplification reduction + bounded table growth | Low (DDL approval required) | XS (20 min) | Migration SQL + optional prune helper |

---

## Explicitly Deferred / Rejected (Anti-Overengineering)

- **No Redis / external cache:** Dataset is ~29 MB on local MariaDB. Raising `innodb_buffer_pool_size` + fixing 5s polling + `QueryClient` `staleTime` solves the real bottleneck with zero new infrastructure.
- **No ORM / repository layer rewrite:** Parameterized `mysql2/promise` queries in `src/server/*.ts` are already fast, explicit, and well-tested (65 test files).
- **No BLOB extraction migration right now:** Inline base64 attachments (`notification_attachments`, `request_signatures`, `permission_slips`) total ~21 MB. Avoiding `SELECT *` on list views keeps them out of hot queries without risky storage migration.
- **No dropping of legacy dormant tables (`sheet_sources`, `leave_balances`, etc.):** Keep untouched unless explicitly approved in a dedicated cleanup migration (zero runtime cost once unqueried).

---

## Recommended Incremental Execution Sequence

1. **Batch 1 (Zero DB schema change, highest immediate ROI):** Items **#1, #2, #3, #4**. Verify with `npm run lint`, targeted Vitest suites, `npm run typecheck`, and `npm run build`.
2. **Batch 2 (Query projection + targeted index):** Item **#5** (with migration tested on a disposable DB first, then applied with explicit approval).
3. **Batch 3 (Operational resilience):** Items **#6, #7, #8** (including one verified backup + disposable-DB restore test following `DATA_RECOVERY_RUNBOOK.md`).
