# LOA Excel Connector — Production Hardening & Acceptance Report

Date: 2026-12-05  
Connector Version: `2.1.0` (`public/downloads/LOA-Excel-Connector-Setup.exe` + embedded `public/downloads/LOA-Excel-Connector.zip`)  
Central Database: `loa_vrtt` (MariaDB) — Native `loa-excel://` Desktop Connector (no WebDAV, no Google Sheets)

---

## 1. Root Causes Fixed

1. **Multi-workbook launch failure when another Excel workbook is open**
   - **Cause:** `ensureLocalWorkbook` (`scripts/attendance-workbook-desktop-launch.mjs`) and `scripts/attendance-workbook-locked-replace.ps1` blocked on global `EXCEL.EXE` presence instead of checking only the target workbook file; opening a second tracker named `Tracker.xlsm` also collided in a single Excel instance.
   - **Fix:** Scoped open-file checks to `workbookIsOpen(filePath)` + target-file Excel automation check + Win32 `CreateFile(..., share=0)` exclusive lock; launch separate Excel instance (`/x`) when another `Tracker.xlsm` from a different folder is already open.
2. **Recurring `RemoteException` popups & `scheduled-health` failures every 60s**
   - **Cause:** PowerShell 5.1 under `$ErrorActionPreference = 'Stop'` converted Node `stderr` (`2>&1`) into `RemoteException`, hiding real messages and aborting the `$WorkstationHealth` loop on the first unreachable/obsolete origin (logging `origin: ""`).
   - **Fix:** Added `Invoke-NodeCommand` helper (`$ErrorActionPreference = 'Continue'` inside `try/finally`), isolated per-context `try/catch` in `$WorkstationHealth` (one obsolete origin never blocks valid origins; `401` marks `authExpired` instead of flooding logs every minute), added sanitized `detail` redacting tokens/tickets, and auto-rotated `connector.log` at `2 MB`.
3. **Developer machine dependency removed**
   - **Cause:** `Find-LoaNodeExecutable` referenced hardcoded `C:\laragon\bin\nodejs`.
   - **Fix:** Removed Laragon path; resolves `$LOCALAPPDATA\LOA\excel-connector\runtime\node.exe` → `PATH` → standard Windows `Program Files`/`LOCALAPPDATA` Node.js → SHA-256 verified official Node.js portable download (`v22.14.0`). Added `Resolve-ConnectorNode` to self-heal stale `workstation.json` `node` paths.
4. **Safe in-place upgrades without losing credentials or pending edits**
   - **Cause:** Re-running setup did not stop the active scheduled task before replacing scripts, leaving old code running until reboot, and did not track connector versions.
   - **Fix:** Added `scripts/connector-version.txt` (`2.1.0`), stopped `$workstationTask` cleanly before updating `$installRoot\scripts\*`, preserved `workstation.json` credentials/servers and all local workbooks/pending edits, added `Unblock-File` strictly on installed scripts, restarted the task immediately, and added `/silent` / `-Silent` flags for IT GPO/Intune/SCCM deployment.
5. **Rapid consecutive saves & save-and-close race protection**
   - **Fix:** `keeperMain` drains any `pending-upload.json` (up to `90s`) before releasing the lease and terminating the watcher; `attendance-workbook-desktop-sync.mjs` runs a `350ms` size/mtime stability check before queueing rapid consecutive `Ctrl+S` saves.
6. **Server health compatibility & version tracking**
   - **Fix:** `src/server/attendance-excel-devices.ts` accepts optional `connectorVersion` on `health` (backwards-compatible with older workstations) and returns `latestConnectorVersion: "2.1.0"`. `scripts/attendance-workbook-desktop-startup.ps1` records `updateAvailable` in `workstation.json` when a newer server version is published.
7. **Single-file Windows installer, fresh-laptop `RemoteSigned` execution & seamless WFH bootstrap**
   - **Fix:** Added `scripts/installer/LoaExcelConnectorSetup.cs` + `scripts/build-attendance-excel-installer.mjs` to produce `public/downloads/LOA-Excel-Connector-Setup.exe` (`90,624 bytes`) + `public/downloads/LOA-Excel-Connector-Setup.exe.sha256`. Uses per-user `%LOCALAPPDATA%` + `HKCU` (no admin rights), Excel Desktop detection (registry + Office16 fallback), Add/Remove Programs uninstall registration, `/silent` + `/uninstall` CLI, optional `LOA_CONNECTOR_ORIGIN` baking (zero-config dynamic HTTPS origin by default), and optional `LOA_SIGN_THUMBPRINT` / `LOA_SIGN_PFX` Authenticode signing.
   - **Fresh Windows 10/11 `Restricted` ExecutionPolicy Fix:** Replaced `-ExecutionPolicy Bypass` in `LoaExcelConnectorSetup.cs` and added `-ExecutionPolicy RemoteSigned` to the `loa-excel://` protocol handler, Windows logon scheduled tasks, and `attendance-workbook-locked-replace.ps1` invocation. Local installer-extracted scripts now run on fresh Windows 10/11 laptops (default `Restricted` policy) without using `Bypass`, while enterprise `MachinePolicy`/`UserPolicy` (`AllSigned` GPOs) remain strictly enforced.
   - **Auto-resume UI:** Updated `src/components/attendance/AttendanceTracker.tsx` so clicking **Open in Microsoft Excel** on an unconfigured PC opens a guided setup modal with the single-file installer, performs signed `loa-excel://pair` authorization, and automatically resumes launching the clicked workbook once authorized.

---

## 2. Actual Verified Test Results (This Workstation)

| Acceptance Check | Status | Evidence |
|---|---|---|
| Standalone ZIP packaging (no origin, no source tree, no Laragon, no Office trust tampering) | **PASS** | `node --test scripts/package-attendance-excel-connector.test.mjs` (`2/2`), `connector-version.txt = 2.1.0` |
| Desktop launch, lock-replace, expired-session preservation, multi-workbook pull while `EXCEL.EXE` running | **PASS** | `node --test scripts/attendance-workbook-desktop-launch.test.mjs scripts/attendance-workbook-desktop-sync.test.mjs` (`6/6` passed while `EXCEL.EXE` PID `27460` active) |
| Single-file `.exe` installer build, checksum & stripped-`PATH` silent upgrade | **PASS** | `public/downloads/LOA-Excel-Connector-Setup.exe` (`90,624 bytes`, SHA-256 `24e3d106...`, `HTTP 200` on `/downloads/LOA-Excel-Connector-Setup.exe` & `.sha256`); `/silent` upgrade from `%TEMP%` with Node/Laragon removed from `PATH` exited `0`, registered `HKCU` `loa-excel://` + `Uninstall\LOAExcelConnector` + scheduled task with `-ExecutionPolicy RemoteSigned`, `workstation.json` preserved, `0` new `connector.log` errors |
| Live portable Node.js `v22.14.0` download + official `SHASUMS256.txt` verification | **PASS** | Isolated temp `Install-LoaPortableNode` downloaded `node-v22.14.0-win-x64.zip` from `nodejs.org`, verified SHA-256, extracted `runtime\node.exe`, returned `VER=v22.14.0` |
| Permanent institutional HTTPS domain zero-config & optional baked-origin build | **PASS** | Origin-agnostic signed `loa-excel://pair` routing verified (`attendance-workbook-desktop-startup.test.mjs` PASS); optional `LOA_CONNECTOR_ORIGIN` baked `https://portal.lyceumalabang.edu.ph` into `scripts/connector-origin.txt` cleanly |
| Seamless first-time click → setup modal → auto-resume UI & revoked-workstation fallback | **PASS** | `npx vitest run src/test/attendance-workbook-registry-ui.test.tsx` (`9/9` passed); `node --test` connector suite (`9/9` passed) |
| Live background `scheduled-health` ping to central DB | **PASS** | `attendance_excel_devices.last_seen_at` updated live (`2026-12-05 13:46:19.509`), `0` new `connector.log` errors |
| Dual loopback (`http://localhost:8080`) + public HTTPS (`trycloudflare.com`) identity proof | **PASS** | Installed connector verified identical `serverId` (`1b9ff99a601d...`) and `publicKey` across both origins |
| Native Microsoft Excel add (`V`), rapid consecutive save (`V → S`), delete & full leave credit restoration across all 3 workbooks (`BASIC_ED` v41, `COLLEGE` v13, `NON_TEACHING` v36) | **PASS** | Excel recalculated `VL 5→4`, `SL 5→4 / VL 4→5`, `restored SL=5 / VL=5 / BL=1`; `extractAttendanceWorkbook()` extracted exact codes/balances with `xl/vbaProject.bin` intact across all 9 saved files |
| Live end-user Excel edits synced to central DB | **PASS** | `BASIC_ED` reached `v41`, `NON_TEACHING` `v36`, `COLLEGE` `v13` |
| Microsoft Defender compatibility & targeted installer scan (no security disabled) | **PASS** | `Get-MpComputerStatus`: `RealTimeProtectionEnabled=True`, `AntivirusEnabled=True`; `MpCmdRun.exe -Scan -ScanType 3 -File LOA-Excel-Connector-Setup.exe` exited `0` (`found no threats`) |
| Authenticode signing readiness | **READY (NotSigned on dev PC)** | `Get-AuthenticodeSignature` = `NotSigned` (`signtool.exe` and institutional cert not present on dev PC); `build-attendance-excel-installer.mjs` wired for `LOA_SIGN_THUMBPRINT` / `LOA_SIGN_PFX` |
| TypeScript & ESLint gates | **PASS** | `npm run typecheck` (`0` errors), `eslint --max-warnings 0` (`0` errors) |

---

## 3. Not Yet Executed (Requires Additional Physical Hardware / IT Environment)

The following mandatory real-world checks **cannot** be honestly executed from this single developer PC and **must** be signed off on actual HR workstations before institutional rollout:

1. **Completely clean Windows laptop without repo/dev tools:** Download and run `LOA-Excel-Connector-Setup.exe` on a clean Windows 10/11 personal or office laptop with Microsoft Excel Desktop only (no Node.js, no Laragon, no VS Code, no prior LOA connector) to verify end-to-end GUI install, automatic SHA-256 portable Node.js download (`v22.14.0`), browser `loa-excel://pair` consent prompt, and automatic workbook resume.
2. **Second physical PC & concurrent multi-workstation lease conflict:** Open the same workbook on PC A and PC B simultaneously; verify PC B sees `In use` and cannot overwrite PC A's active lease, then closes cleanly on PC A and opens on PC B with latest version.
3. **Different Windows user accounts on the same PC:** Confirm per-user `HKCU` protocol handler, per-user scheduled task (`SID`-scoped), and per-user DPAPI credentials stay isolated.
4. **Different external network + temporary internet outage:** Disconnect Wi-Fi/Ethernet while saving in Excel, verify `pending-upload.json` retains edits, reconnect, and verify automatic upload & dashboard refresh.
5. **Full Windows PC reboot & server restart:** Reboot HR PC and verify scheduled task starts automatically at sign-in; restart application server and verify connector recovers automatically without re-authorization.
6. **Live approved leave write-back end-to-end:** Approve a real leave request while HR has the tracker open/closed and verify queued write-back applies cleanly and refreshes employee & HR dashboards.

---

## 4. Production Deployment Prerequisites & Limitations

- **Fixed Institutional HTTPS Domain Required:** Replace temporary `*.trycloudflare.com` quick tunnels with a permanent institutional HTTPS domain (e.g., `https://portal.lyceumofalabang.edu.ph`). Quick tunnel URLs rotate on restart and force re-authorization.
- **IT Code Signing (Recommended for SmartScreen & `AllSigned` Workstations):** Build with `LOA_SIGN_THUMBPRINT` or `LOA_SIGN_PFX` (+ `LOA_SIGN_PASSWORD`) to Authenticode-sign `LOA-Excel-Connector-Setup.exe` and embedded scripts with an institutional code-signing certificate, and deploy the public certificate to `Trusted Publishers` via GPO/Intune. Once signed, IT can deploy silently via `LOA-Excel-Connector-Setup.exe /silent`.
- **Existing HR PCs Upgrade:** Any PC that previously installed an older connector can run `LOA-Excel-Connector-Setup.exe` once (or `LOA-Excel-Connector-Setup.exe /silent`) to upgrade in place while preserving authorization and pending edits.
- **Dashboard Refresh Interval:** HR and employee dashboards refresh automatically on the configured `20s` foreground polling interval (`ATTENDANCE_REFRESH_MS`), pausing when tabs are hidden.
