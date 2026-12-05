# System Architecture Audit

**Audit Date:** 2026-12-05  
**Mode:** Read-only inspection (no application code modified)  
**Target:** Lyceum of Alabang Integrated Institutional Web System (`C:\laragon\www\pixel-perfect-replica-main`)

---

## 1. Discovered Stack & Runtime Reality

| Layer | Actual Implementation | Observed Evidence |
|---|---|---|
| Language & Runtime | TypeScript `5.8.3`, Node.js `>=22.12.0` (`v22.22.0` local) | `package.json:6,86` |
| UI & Routing | React `19.2.0`, TanStack Router `1.170.41`, TanStack Start `1.168.60`, TanStack Query `5.101.1`, Tailwind CSS `4.2.1`, Radix UI / shadcn | `package.json:34-65` |
| Build & Server | Vite `8.3.5`, Nitro `3.0.260603-beta`, custom SSR/HTTP wrapper in `src/server.ts` | `package.json:84,88`, `vite.config.ts`, `src/server.ts` |
| Database Engine (Live) | **MariaDB `10.4.32-MariaDB`** (InnoDB, `innodb_buffer_pool_size=16 MiB`, `max_connections=151`, `sql_mode=NO_ZERO_IN_DATE,NO_ZERO_DATE,NO_ENGINE_SUBSTITUTION`) | Live query against `loa_vrtt` |
| Database Engine (CI) | **MySQL `8.0`** service container | `.github/workflows/check.yml:10` |
| SQL Access Layer | `mysql2/promise` `3.24.6` raw parameterized queries (`all`, `run`, `withTransaction`); no ORM | `src/server/db.ts` |
| Validation | Zod `4.6.7` (`parseInput` boundary wrapper) | `package.json:65`, `src/lib/errors.ts` |
| Auth & Isolation | 4 scoped cookie-based session systems (`sessions`, `hrdo_sessions`, `permission_sessions`, `attendance_sessions`) + Google OAuth 2.0 (`/api/auth/google*`) + Gmail OAuth 2.0 (`/api/gmail/*`) | `src/server/sessions.ts`, `src/server/hrdo/auth.ts`, `src/server/permission/`, `src/server/attendance-auth.ts` |
| Excel Integration | Authoritative Excel-only mode (`ATTENDANCE_EXCEL_AUTHORITATIVE=true`); private versioned `.xlsm` store + native WebDAV (`ms-excel:ofe\|u\|`) at `/api/attendance/webdav/*` + desktop connector scripts (`scripts/attendance-workbook-*`) + PowerShell COM leave write-back (`scripts/attendance-leave-cell-write.ps1`) | `src/server/attendance-webdav.ts`, `src/server/attendance-workbook-registry.ts`, `src/server/attendance-leave-writeback.ts` |
| PWA | Static icon-only service worker (`public/sw.js`) + `public/manifest.webmanifest`; explicitly avoids caching navigations or API responses | `public/sw.js:27-34` |
| Testing & CI | Vitest `4.1.10` (65 test files under `src/test/`) + Node test runner (5 `scripts/*.test.mjs`); ESLint `9.32.0`, Prettier `3.7.3`, GitHub Actions (`npm run check` + `npm run test:attendance-db`) | `package.json:15-25`, `.github/workflows/check.yml` |

---

## 2. Subsystems & Shared Database Footprint

All four institutional systems share a single MariaDB database (`loa_vrtt`, **60 tables**, **73 foreign keys**, ~**29 MB** total):

1. **Vehicle Reservation & Trip Ticket (`/`):** `users`, `sessions`, `vehicles`, `requests`, `request_destinations`, `request_history`, `request_signatures`, `request_returns`, `dispatch_records`, `notifications`, `notification_attachments`, `analytics_pageviews`, `main_signatory_assignments`, `signatory_assistants`, `request_sequences`.
2. **HRDO Certificate of Employment (`/coe`, `/hrdo/*`):** `hrdo_users`, `hrdo_sessions`, `hrdo_coe_requests`, `hrdo_coe_documents`, `hrdo_coe_history`, `hrdo_registration_otps`.
3. **Permission Slip (`/permission-slips/*`):** `permission_slips`, `permission_history`, `permission_sessions`, `permission_slip_admins`, `permission_slip_signatories`.
4. **Late & Absences + Leave Applications (`/leaves/*`, `/admin/late-absences`, `/director/late-absences`):** `attendance_sessions`, `attendance_only_accounts`, `attendance_processors`, `hr_sheet_profiles`, `attendance_leave_incidents`, `attendance_incident_responses`, `attendance_profile_claims`, `attendance_notifications`, `attendance_workday_calendars`, `leave_requests`, `leave_request_days`, `leave_reporting_lines`, `attendance_workbook_cycles`, `attendance_workbook_registry`, `attendance_workbook_versions`, `attendance_workbook_connectors`, `attendance_workbook_connector_operations`, `attendance_workbook_leases`, `attendance_workbook_launch_tokens`, `attendance_workbook_sync_audit_events`, `attendance_excel_devices`, `attendance_excel_tickets`, `attendance_excel_sessions`.

**Legacy / Dormant Tables Still Present (0 active rows or deprecated):** `sheet_sources`, `sync_audit_logs`, `leave_balances`, `employee_sheet_mappings`, `attendance_logs`, `leave_discrepancy_flags`, `leave_email_outbox`, `attendance_sync_logs`.

---

## 3. End-to-End Data Flow Map

```text
Browser (React 19 + TanStack Query 5)
  └─ TanStack Router (beforeLoad session guard; no data loaders used on most routes)
       └─ TanStack Start Server Function (POST /_serverFn/* via src/server-functions.ts)
            OR Custom API Route (src/routes/api.*.ts)
            OR Raw Server Entry Intercept (src/server.ts -> /api/attendance/webdav/*)
                 └─ Server Module (src/server/*.ts: auth check + Zod parseInput + business logic)
                      └─ mysql2 Pool (src/server/db.ts: all / run / withTransaction)
                           └─ MariaDB 10.4.32 (loa_vrtt)
                      └─ JSON / Binary Response (+ security headers in src/server.ts)
  └─ React Query Cache -> UI Render (polling via refetchInterval on attendance/leave views)
```

---

## 4. Key Architectural Findings

1. **Engine Drift Between CI and Production (High Risk):** CI validates against `mysql:8.0` (`.github/workflows/check.yml:10`), while production runs `10.4.32-MariaDB` without `STRICT_TRANS_TABLES`. Schema/DDL behavior, implicit truncation, and query planner differences can pass CI and behave differently in production.
2. **Aggressive Unthrottled Polling Against a Tiny Pool (High Impact):** `ATTENDANCE_REFRESH_MS` is `5_000` ms (`src/lib/attendance.ts:5`). `/admin/late-absences`, `/director/late-absences` (even with `refetchIntervalInBackground: true`!), and `/leaves` poll every 5 seconds while `src/server/db.ts:52` defaults to `DB_CONNECTION_LIMIT=5` (`queueLimit=20`).
3. **Unconfigured Global `QueryClient` Defaults (Medium Impact):** `src/router.tsx:6` instantiates `new QueryClient()` with `staleTime: 0` and `refetchOnWindowFocus: true`, causing redundant refetches across routes that omit per-query `staleTime` (e.g., `/leaves/requests`, `/admin/late-absences`, `/leaves`, `/notifications`).
4. **Clean Server-Side Boundaries & PWA Hygiene (Strength):** All DB access is strictly server-side (`src/server/db.ts:38`), inputs pass Zod validation, `src/server.ts` applies consistent `no-store, private` + CSP/frame headers on private paths, and `public/sw.js` safely caches only static icon assets.
5. **Binary Blobs Stored Inline in Transactional Tables (Medium Risk as Volume Grows):** `notification_attachments` (11.02 MB for 34 rows), `request_signatures` (4.55 MB), `permission_slips` (3.58 MB), and `leave_requests` (1.09 MB for 1 row) store base64 data URIs inside InnoDB rows. Queries using `SELECT *` on these tables drag megabytes of binary data across InnoDB buffer pool (which is only **16 MiB**) and Node memory.
