# Data Recovery Runbook

**System:** Lyceum of Alabang Integrated Portal (`loa_vrtt` + Registered Excel Workbooks)  
**Database Engine:** MariaDB `10.4.32-MariaDB` (Laragon local host `127.0.0.1:3306`)  
**Private Workbook Store:** `%LOCALAPPDATA%\LOA\attendance-workbooks\registered\` (or `ATTENDANCE_WORKBOOK_DIR` in `.env`)  
**Backup Root:** `%LOCALAPPDATA%\LOA\attendance-backups\`

> **CRITICAL RULES**
> 1. **Never redirect `mysqldump` with PowerShell `>`** — PowerShell 5.1 writes UTF-16LE and corrupts SQL/binary dumps. Always pass `--default-character-set=utf8mb4 --result-file=<path>`.
> 2. **Always back up BOTH `loa_vrtt` AND the registered `.xlsm` directory together** — DB `attendance_workbook_versions` references `.xlsm` files on disk by UUID + SHA-256.
> 3. **Never test a restore against live `loa_vrtt`** — always restore to a separate disposable database first (e.g., `loa_vrtt_restore_test`).

---

## 1. Pre-Flight Tool Paths (Windows / Laragon)

```powershell
$env:Path = "C:\laragon\bin\mysql\mysql-8.4.3-winx64\bin;C:\laragon\bin\nodejs\node-v22;" + $env:Path
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backupDir = Join-Path $env:LOCALAPPDATA "LOA\attendance-backups\backup-$stamp"
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
```

---

## 2. Backup Creation (Consistent Snapshot)

### 2.1 Logical Database Backup (Single InnoDB Snapshot)
```powershell
$sqlFile = Join-Path $backupDir "loa_vrtt-$stamp.sql"
mysqldump -h 127.0.0.1 -u root `
  --single-transaction --routines --triggers --hex-blob `
  --default-character-set=utf8mb4 `
  --result-file="$sqlFile" loa_vrtt
```

### 2.2 Registered Excel Workbooks Backup
```powershell
$wbSrc = Join-Path $env:LOCALAPPDATA "LOA\attendance-workbooks\registered"
$wbDst = Join-Path $backupDir "registered-backup"
Copy-Item -LiteralPath $wbSrc -Destination $wbDst -Recurse -Force
```

### 2.3 Generate Checksum Manifest
```powershell
Get-FileHash -Algorithm SHA256 -Path $sqlFile | Out-File (Join-Path $backupDir "checksums.txt") -Encoding utf8
Get-ChildItem -LiteralPath $wbDst -Recurse -Filter "*.xlsm" |
  Get-FileHash -Algorithm SHA256 |
  Out-File (Join-Path $backupDir "checksums.txt") -Append -Encoding utf8
```

---

## 3. Backup Verification (Before Relying on Any Backup)

1. **Check SQL dump encoding & completeness:**
   ```powershell
   (Get-Item $sqlFile).Length  # Expect > 20 MB for current loa_vrtt
   Get-Content $sqlFile -Tail 5 # Must end with "-- Dump completed on ..."
   ```
2. **Verify workbook count matches DB:**
   ```powershell
   $diskCount = (Get-ChildItem -LiteralPath $wbDst -Recurse -Filter "*.xlsm").Count
   mysql -h 127.0.0.1 -u root loa_vrtt -N -e "SELECT COUNT(*) FROM attendance_workbook_versions;"
   # $diskCount must be >= DB count
   ```
3. **Verify SHA-256 of latest registered workbooks against `attendance_workbook_versions.sha256`.**

Existing verified baseline backup on host:
- `C:\Users\User\AppData\Local\LOA\attendance-backups\phase9-prep-20261204\loa_vrtt-20261204.sql` (23,733,082 bytes, SHA-256 `830fc3d9780f46875b76e3ae50edfb02e4ee3258d2c1f921e83b846eeffc7496`)
- `C:\Users\User\AppData\Local\LOA\attendance-backups\phase9-prep-20261204\registered-backup\` (50 `.xlsm` files)

---

## 4. Non-Destructive Restore Verification (Staging / Disposable DB)

Always validate a backup in a disposable database before touching production:

```powershell
$testDb = "loa_vrtt_restore_test"
mysql -h 127.0.0.1 -u root -e "DROP DATABASE IF EXISTS $testDb; CREATE DATABASE $testDb CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
cmd /c "mysql -h 127.0.0.1 -u root --default-character-set=utf8mb4 $testDb < `"$sqlFile`""
```

Verify row counts and foreign key integrity on `$testDb`:
```powershell
mysql -h 127.0.0.1 -u root $testDb -e "
  SELECT 'users' AS tbl, COUNT(*) AS n FROM users
  UNION ALL SELECT 'requests', COUNT(*) FROM requests
  UNION ALL SELECT 'hrdo_coe_requests', COUNT(*) FROM hrdo_coe_requests
  UNION ALL SELECT 'permission_slips', COUNT(*) FROM permission_slips
  UNION ALL SELECT 'hr_sheet_profiles_active', COUNT(*) FROM hr_sheet_profiles WHERE is_active=1
  UNION ALL SELECT 'attendance_leave_incidents_active', COUNT(*) FROM attendance_leave_incidents WHERE is_active=1
  UNION ALL SELECT 'leave_requests', COUNT(*) FROM leave_requests
  UNION ALL SELECT 'attendance_workbook_versions', COUNT(*) FROM attendance_workbook_versions;
"
```

Clean up the disposable DB once validated:
```powershell
mysql -h 127.0.0.1 -u root -e "DROP DATABASE IF EXISTS $testDb;"
```

---

## 5. Production Restore Procedure (Emergency Only — Requires Explicit Approval)

1. **Stop the application server** on port `8080` so no writes occur mid-restore.
2. **Take a safety snapshot** of the current (damaged) `loa_vrtt` + `registered\` into `backup-pre-restore-$stamp` (never overwrite your only copy of current state).
3. **Restore DB cleanly:**
   ```powershell
   mysql -h 127.0.0.1 -u root -e "DROP DATABASE IF EXISTS loa_vrtt; CREATE DATABASE loa_vrtt CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
   cmd /c "mysql -h 127.0.0.1 -u root --default-character-set=utf8mb4 loa_vrtt < `"$sqlFile`""
   ```
4. **Restore registered `.xlsm` directory** (copy backup `registered-backup\*` into `%LOCALAPPDATA%\LOA\attendance-workbooks\registered\`, preserving newer files if doing partial DB-only recovery).
5. **Check migration compatibility:**
   - Ensure all 10 migrations under `scripts/migrations/` match the deployed codebase (`DB_MIGRATION_USER=root npm run db:migrate:attendance` if restoring an older dump onto newer code — note: the app's `loa_vrtt` MySQL user lacks `ALTER` privilege, so DDL must run as `root` or a migration user).
6. **Release any stale WebDAV/desktop workbook leases** from before the outage:
   ```sql
   UPDATE attendance_workbook_leases SET released_at = CURRENT_TIMESTAMP(3)
   WHERE released_at IS NULL AND expires_at < CURRENT_TIMESTAMP(3);
   ```
7. **Restart application** (`npx vite dev --host --port 8080` or production server) and run post-restore validation below.

---

## 6. Post-Restore Integrity & Application Validation

1. **Classification counts** (must match latest workbooks):
   ```sql
   SELECT department_group, COUNT(*) AS active_profiles
   FROM hr_sheet_profiles WHERE is_active=1
   GROUP BY department_group;
   ```
2. **Workbook file ↔ DB SHA-256 parity:** Verify every latest `attendance_workbook_versions` row exists on disk and matches its recorded `sha256`.
3. **No stuck leave write-back jobs:**
   ```sql
   SELECT id, status, credited, sync_status, sync_error
   FROM leave_requests
   WHERE status='approved' AND credited=1 AND sync_status <> 'excel_synced';
   ```
4. **Smoke-check all 4 systems over HTTP:**
   - `/` (Vehicle Reservation), `/coe` (HRDO COE), `/permission-slips` (Permission Slip), `/leaves/login` & `/admin/late-absences` (Late & Absences).
5. **Re-sync Excel SSOT if DB lagged behind latest `.xlsm`:** If the registered `.xlsm` files are newer than the restored SQL dump, trigger a workbook record sync from the latest registered version per group (`BASIC_ED`, `COLLEGE`, `NON_TEACHING`) — Excel remains the Single Source of Truth for attendance/leave credits.

---

## 7. Rollback Strategy

- **Application deploy rollback:** Revert to the previous git commit/build; never drop columns or tables in the same release that stops reading them (expand-and-contract migrations).
- **Bad Excel save rollback:** Every `.xlsm` save creates an immutable numbered row in `attendance_workbook_versions` (`registered/<cycle>/<workbook>/<versionId>.xlsm`). Download/register the previous clean `versionId` to roll back attendance records cleanly without touching Vehicle, COE, or Permission Slip data.
