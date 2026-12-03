# Excel Desktop acceptance gate (supervised; file-version and launch API checks executed)

Use only disposable XLSM copies and an isolated `loa_attendance_test_*` MySQL database for acceptance tests. The former `public/DOCUMENTS EXCEL TEMPLATE/` files are now privately archived. Do not edit `masters/`, `working/` or relocation backups. Record before/after SHA-256 and OOXML part checks, including `xl/vbaProject.bin`; preserve protected originals. Keep Google Sheets active. Do not enable XLSM-to-MySQL attendance or approved-leave write-back until HR signs off on the actual date-to-cell mapping.

## Phase 2 workstation authorization

Build the connector package for the exact isolated origin. The generated archive contains the scripts, a packaged XLSM dependency, and double-click install and uninstall commands. Node.js 22.12 or later and Microsoft Excel Desktop must already be installed. IT distributes the archive through the institutional software channel. Authenticode-sign the PowerShell script when policy requires it, using an approved code-signing certificate trusted on the target workstation. The build emits an unsigned archive and the installer honors the existing execution policy.

```powershell
node scripts/package-attendance-excel-connector.mjs http://127.0.0.1:8081 "$env:TEMP\LOA Excel Connector.zip"
```

1. Start the isolated app on `127.0.0.1:8081` and use disposable credentials and private storage. Keep port 8080, production credentials, and protected originals out of the test.
2. Extract the archive and double-click **Install LOA Excel Connector**. Sign in to Attendance Tracker and select **Authorize this workstation**. Accept the Windows protocol prompt. Verify one active row in restricted **Workbook settings** and one logon task named **LOA Excel Desktop Connector** followed by the Windows profile SID. Check %LOCALAPPDATA% under `LOA\excel-connector` for one workstation configuration. Confirm it contains a DPAPI-protected credential without exporting it.
3. Open Basic Education, College, and Non-Teaching Staff. Import a new calendar year and open it from the same workstation. Each file should open in native Excel from its managed cache. Switch HR website accounts in the same Windows profile and verify both users can launch and each user sees their own cached edits. Repeat with another authorized workstation to verify lease contention.
4. Save harmless changes to disposable files. Verify immutable uploaded versions, user attribution, lease renewal and release, and matching SHA-256 after a download. Test the network offline and after session expiry. Reopen as the same HR user to resume the pending upload. Verify that divergent changes stop automatic synchronization and retain the pending copy. Check formulas, VBA package parts, controls, and visual layout in Excel before and after.
5. Sign out of Windows and sign in again. Confirm the single task restores health checks without opening a workbook. Verify credential renewal and Windows startup status without printing credentials. Revoke the isolated device as an admin and verify invalidation of its workbook sessions and release of leases. Double-click **Uninstall LOA Excel Connector** and confirm startup and authorization are removed while recovery copies and current legacy configurations survive.

The package uses Windows CurrentUser DPAPI, an HKCU protocol registration, and a task for the current Windows profile. Different HR website accounts can share that authorization. Separate Windows login profiles require their own installation and authorization. A machine-wide broker for separate Windows profiles is outside this implementation.

Apply `20261204-attendance-excel-devices.sql` before deploying the Phase 2 app. Roll back app code and the workstation package independently if necessary. Keep the additive tables, protected files, and legacy tasks and credentials. Legacy application code cannot authenticate a Phase 2 workbook-session token.

## Legacy website launch and editing lease

The remaining sections describe the existing per-workbook path during migration. Phase 2 keeps legacy connectors, their local configurations, and the existing admin issuance endpoint. The regular website settings no longer display or copy legacy secrets. For supervised legacy provisioning, IT must provide the secret through its approved delivery process. Revoke or remove legacy enrollment only after isolated Windows acceptance.

The registry dashboard now shows **Open in Microsoft Excel** when the workbook has a stored version, an active workstation connector, and a connector seen within five minutes. It also shows **In Use**, **Setup Required**, **Connector Offline**, and the active editing lease. The browser creates a five-minute, single-use `loa-excel://open?token=...&workbook=...` authorization bound to the signed-in user, the exact registered HTTPS/loopback origin, and the workbook. The local handler must present a valid active connector token for that workbook, so only an enrolled workstation can consume it. The local handler rejects invalid, expired, replayed, wrong-origin, wrong-workbook, and revoked-workstation requests.

The one-time installer now registers the `loa-excel` protocol under `HKCU\Software\Classes`, stores the DPAPI-encrypted token in `%LOCALAPPDATA%\LOA\attendance-workbook-sync\<workbookId>\startup.json`, starts the per-workbook logon task, and records a workstation name. The launcher consumes the authorization, verifies the local file, pulls a newer server version when safe, acquires a five-minute editing lease, opens Excel, and starts a detached lease keeper that renews while Excel is open and releases after it closes. A second workstation receives **In Use**/HTTP 409 until the lease expires or is released. The handler runs under the signed-in user's PowerShell execution policy; do not weaken that policy to make it run.

If the local file is missing, the launcher downloads the latest registered version after verifying its SHA-256. If the local file has unsynchronized changes, a pending upload exists, or the local and server versions diverged, the launcher refuses to overwrite it and leaves the recovery files intact. Re-enrolling an existing workstation requires `-Uninstall -WorkbookId <id>` first; recovery files are preserved. Revoking a workstation in the dashboard immediately rejects its connector and releases its active lease.

## Workstation commands (PowerShell; run under the authorized HR Windows account)

Run these from the project root on the workstation with Node.js, installed project dependencies, licensed Excel Desktop, and access to the private source copy. Replace `BASIC_ED` and the filename for College or Non-Teaching. **This copy is for acceptance, not a production registry cutover.** Other workstations require a secure authorized transfer of the private source copy; never transfer from the web root.

```powershell
$Repo = 'C:\laragon\www\pixel-perfect-replica-main'
Set-Location $Repo
$ApiUrl = (Read-Host 'Current Cloudflare Tunnel HTTPS origin, e.g. https://your-tunnel.trycloudflare.com').TrimEnd('/')
$Source = Join-Path $env:LOCALAPPDATA 'LOA\attendance-workbooks\operational\2026 BASIC EDUCATION STAFF LEAVE TRACKER (1).xlsm'
$Directory = Join-Path $env:LOCALAPPDATA 'LOA\attendance-desktop\BASIC_ED\2026'
New-Item -ItemType Directory -Path $Directory -Force | Out-Null
$Book = Join-Path $Directory (Split-Path -Leaf $Source)
if (Test-Path -LiteralPath $Book) { throw 'Existing Desktop copy: verify it; never overwrite it.' }
Copy-Item -LiteralPath $Source -Destination $Book -ErrorAction Stop
if ((Get-FileHash -LiteralPath $Source -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $Book -Algorithm SHA256).Hash) { throw 'Copy integrity failure.' }
Start-Process "$ApiUrl/admin/late-absences"
```

Sign in to **Late and Absences** as HRDO admin or Super Admin. In Workbook Management choose calendar year **2026** and Basic Education, then upload `$Book` as the original version. Use an existing disposable legacy configuration or obtain credentials through IT for this legacy-only test. The version and hash identify the exact file being tested. Enter secrets through a secure prompt:

```powershell
$WorkbookId = Read-Host 'workbookId from the HR registry'
$WorkstationName = Read-Host 'workstation name entered in the HR registry'
$env:ATTENDANCE_WORKBOOK_CONNECTOR_BASE_VERSION = Read-Host 'versionId from the HR registry'
$env:ATTENDANCE_WORKBOOK_CONNECTOR_BASE_SHA256 = Read-Host 'sha256 from the HR registry'
$secret = Read-Host 'one-time connector token' -AsSecureString
$env:ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN = [pscredential]::new('connector', $secret).GetNetworkCredential().Password
if ((Get-FileHash -LiteralPath $Book -Algorithm SHA256).Hash -ne $env:ATTENDANCE_WORKBOOK_CONNECTOR_BASE_SHA256) { throw 'Registered version differs from the Desktop copy. Stop and resolve.' }
$Endpoint = "$ApiUrl/api/attendance/workbook-connector"
Invoke-RestMethod -Uri $Endpoint -Headers @{ Authorization = "Bearer $env:ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN" } | Select-Object workbookId,group,versionId,sha256
try { Invoke-WebRequest -Uri $Endpoint -UseBasicParsing -ErrorAction Stop | Out-Null; throw 'Unauthenticated access was not rejected.' } catch [System.Net.WebException] { if ([int]$_.Exception.Response.StatusCode -ne 401) { throw } }
# Manual foreground mode (stop with Ctrl+C before installing the logon task):
node scripts/attendance-workbook-desktop-sync.mjs --url $ApiUrl --file $Book
```

Install/start the logon task **after stopping the manual watcher**. The token is DPAPI-encrypted for this Windows user in `%LOCALAPPDATA%\LOA\attendance-workbook-sync\<workbookId>\startup.json`; never copy the encrypted config to another user. Use only one active connector instance per watched file.

```powershell
powershell -NoProfile -File scripts/attendance-workbook-desktop-startup.ps1 -Install -Url $ApiUrl -File $Book -WorkbookId $WorkbookId -BaseVersion $env:ATTENDANCE_WORKBOOK_CONNECTOR_BASE_VERSION -BaseSha256 $env:ATTENDANCE_WORKBOOK_CONNECTOR_BASE_SHA256 -WorkstationName $WorkstationName
$TaskName = "LOA Attendance Workbook $WorkbookId"
$StateDir = Join-Path $env:LOCALAPPDATA "LOA\attendance-workbook-sync\$WorkbookId"
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName,State
Get-ScheduledTaskInfo -TaskName $TaskName | Select-Object LastRunTime,LastTaskResult
Get-Content -LiteralPath (Join-Path $StateDir 'connector.log') -Tail 30
Get-Content -LiteralPath (Join-Path $StateDir 'connector-state.json') | ConvertFrom-Json | Select-Object baseVersionId,baseSha256,lastSyncedSha256
Invoke-RestMethod -Uri $Endpoint -Headers @{ Authorization = "Bearer $env:ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN" } | Select-Object versionId,sha256
```

`lastSyncedSha256` and the server `sha256` must agree after a completed transfer; check `pending-upload.json` and recovery copies before retrying a conflict. The registry dashboard shows the last connector contact and immutable versions. To move from the Tunnel to a **working** HTTPS custom domain without revoking the token or discarding the journal:

```powershell
$CustomUrl = (Read-Host 'Future HTTPS custom-domain origin').TrimEnd('/')
Stop-ScheduledTask -TaskName $TaskName
powershell -NoProfile -File scripts/attendance-workbook-desktop-startup.ps1 -UpdateUrl -Config (Join-Path $StateDir 'startup.json') -Url $CustomUrl
Start-ScheduledTask -TaskName $TaskName
$Endpoint = "$CustomUrl/api/attendance/workbook-connector"
Invoke-RestMethod -Uri $Endpoint -Headers @{ Authorization = "Bearer $env:ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN" } | Select-Object workbookId,versionId,sha256
```

If a legacy token is revoked, obtain an approved replacement from IT and preserve the journal before replacing startup credentials. Never paste credentials into a repository file or public issue.

1. Copy each classification's original XLSM into a private workstation folder. Register each copy in a disposable annual/academic cycle. Confirm three classifications and a second cycle/year remain independent. Issue workbook-scoped tokens. Run the connector from a separate Windows user session with licensed Excel Desktop installed.
2. Save a harmless cell edit in actual Microsoft Excel, close Excel, and confirm automatic upload, new private version, audit event, and preserved workbook objects. Reopen in Excel and verify values, formulas, formatting, controls, month navigation and VBA behavior without executing untrusted macros.
3. Install the scheduled task with `attendance-workbook-desktop-startup.ps1`; log off/on. Check Task Scheduler history, connector log, token scope, startup without a shell, and private recovery journal. Confirm changing the task's token revokes the old token.
4. Point `-Url` at the authenticated HTTPS Cloudflare Tunnel. Disconnect the network after a saved edit; confirm queued copy/hash and same operation ID survive restart. Reconnect and confirm one version/audit event. Repeat through a stable custom-domain HTTPS URL in a **separate** acceptance run; do not change production credentials or DNS merely for this test.
5. Register a new disposable server version while Excel has the workbook open with unsaved changes. Confirm no local replacement; close without saving and confirm automatic pull. Keep Excel open while simulating a save and verify the exclusive-lock rejection also preserves the local file. After a pull verify registered hash, private recovery copy, and Excel readability.
6. Edit both server and Desktop copies against the same base. Confirm a conflict, no automatic merge or overwrite, and recovery of both versions. Simulate an interrupted pull/restart; verify neither local edits nor the prior version are lost. Repeat a pulled update for a distinct year/group without cross-contamination.
7. Compare all protected original master/working SHA-256 and part fingerprints. Confirm dashboard connector contact/versions. **Operational dashboard attendance updates, manual HR record ingestion, and finalized leave write-back cannot pass this gate while `HR_CALENDAR_VALIDATION_REQUIRED` remains.** After written HR approval, add separately verified mapping/source-arbitration and leave-cell semantics, then test record-level idempotency, review, notifications and approved-leave round trips before disabling Google.

## Website launcher and lease checks

Run these only after the connector is enrolled and the dashboard shows **Ready to Open**:

1. Click **Open in Microsoft Excel**. Windows may ask whether to allow the `loa-excel` link; allow it. Excel must open the registered local file, not a download. The dashboard must change to **In Use** with the workstation name and lease expiry.
2. From a second enrolled workstation, click **Open in Microsoft Excel** for the same workbook. The request must be rejected with HTTP 409 / **In Use**; the first workbook must remain open.
3. Close Excel on the first workstation. The lease keeper releases the lease after Excel closes; within the lease window the second workstation can acquire it. Confirm the first dashboard returns to **Ready to Open** after release/expiry.
4. Stop the connector task or disconnect the network, then click **Open**. The dashboard must show **Connector Offline** or the launcher must fail safely; it must not open an unverified local copy or overwrite pending edits.
5. Delete or rename the enrolled local file, then click **Open**. The launcher must retrieve the latest registered version, verify its SHA-256, and open it. Restore the file only from the private recovery copy if the test requires it.
6. Create a local unsynchronized edit or leave a `pending-upload.json`; click **Open**. The launcher must refuse and preserve the local file. Resolve through the normal watcher/recovery flow before retrying.
7. Click **Revoke** for the workstation in the dashboard. The connector state endpoint must return 401, the active lease must be released, and **Open** must return to **Setup Required**. Re-enroll with a new workstation name/token if needed.

To remove only this workbook's logon task and startup configuration, then re-enroll:

```powershell
powershell -NoProfile -File scripts/attendance-workbook-desktop-startup.ps1 -Uninstall -WorkbookId $WorkbookId
```

The uninstall removes the `loa-excel` protocol registration only when no other workbook startup configuration remains. It preserves recovery files. Revoke the old token in the dashboard before re-enrolling. Do not install the Windows logon task without explicit approval.

