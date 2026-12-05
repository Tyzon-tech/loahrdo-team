param(
  [switch]$Install,
  [switch]$InstallWorkstation,
  [switch]$Silent,
  [switch]$UninstallWorkstation,
  [switch]$WorkstationHealth,
  [switch]$RegisterProtocolForWorkstation,
  [switch]$UpdateUrl,
  [switch]$Uninstall,
  [string]$Url,
  [string]$File,
  [string]$WorkbookId,
  [string]$BaseVersion,
  [string]$BaseSha256,
  [string]$WorkstationName,
  [string]$Config,
  [string]$LaunchUri
)
$ErrorActionPreference = 'Stop'
$watcher = Join-Path $PSScriptRoot 'attendance-workbook-desktop-sync.mjs'
$launcher = Join-Path $PSScriptRoot 'attendance-workbook-desktop-launch.mjs'
$connectorVersionFile = Join-Path $PSScriptRoot 'connector-version.txt'
$connectorVersion = if (Test-Path -LiteralPath $connectorVersionFile -PathType Leaf) {
  (Get-Content -LiteralPath $connectorVersionFile -Raw).Trim()
} else { '2.1.0' }

function Unregister-LoaExcelTrustedLocation {
  $officeBase = 'HKCU:\Software\Microsoft\Office'
  if (-not (Test-Path -LiteralPath $officeBase)) { return }
  Get-ChildItem -LiteralPath $officeBase -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.PSChildName -match '^\d+\.\d+$') {
      $locKey = "$officeBase\$($_.PSChildName)\Excel\Security\Trusted Locations\LOAExcelConnector"
      if (Test-Path -LiteralPath $locKey) {
        Remove-Item -LiteralPath $locKey -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

function Install-LoaPortableNode {
  $runtimeDir = Join-Path $workstationRoot 'runtime'
  $nodeTarget = Join-Path $runtimeDir 'node.exe'
  if (Test-Path -LiteralPath $nodeTarget -PathType Leaf) {
    try {
      if ([version]((& $nodeTarget --version).TrimStart('v')) -ge [version]'22.12.0') {
        return $nodeTarget
      }
    } catch {}
  }
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $version = 'v22.14.0'
  $arch = if ([Environment]::Is64BitOperatingSystem) { 'win-x64' } else { 'win-x86' }
  $zipName = "node-$version-$arch.zip"
  $baseUrl = "https://nodejs.org/dist/$version"
  $tempZip = Join-Path $env:TEMP ("loa-node-$([guid]::NewGuid()).zip")
  try {
    Write-Host 'Downloading required runtime (one-time setup, please wait)...'
    $sums = (Invoke-WebRequest -Uri "$baseUrl/SHASUMS256.txt" -UseBasicParsing -TimeoutSec 30 -ErrorAction Stop).Content
    $expectedHash = $null
    foreach ($line in ($sums -split "`r?`n")) {
      if ($line -match "^([a-fA-F0-9]{64})\s+\*?$([regex]::Escape($zipName))$") {
        $expectedHash = $Matches[1].ToLowerInvariant()
        break
      }
    }
    if (-not $expectedHash) { throw 'Could not verify the official Node.js checksum.' }
    Invoke-WebRequest -Uri "$baseUrl/$zipName" -OutFile $tempZip -UseBasicParsing -TimeoutSec 180 -ErrorAction Stop
    $actualHash = (Get-FileHash -LiteralPath $tempZip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
      throw 'Downloaded runtime failed integrity verification.'
    }
    [IO.Directory]::CreateDirectory($runtimeDir) | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [System.IO.Compression.ZipFile]::OpenRead($tempZip)
    try {
      $entry = $archive.Entries | Where-Object { $_.FullName -ieq "node-$version-$arch/node.exe" } | Select-Object -First 1
      if (-not $entry) { throw 'Runtime binary was not found in the downloaded package.' }
      $tmpExe = "$nodeTarget.$([guid]::NewGuid()).tmp"
      try {
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $tmpExe, $true)
        if ([IO.File]::Exists($nodeTarget)) {
          [IO.File]::Replace($tmpExe, $nodeTarget, [NullString]::Value)
        } else {
          [IO.File]::Move($tmpExe, $nodeTarget)
        }
      } finally {
        if ([IO.File]::Exists($tmpExe)) { [IO.File]::Delete($tmpExe) }
      }
    } finally {
      $archive.Dispose()
    }
    return $nodeTarget
  } finally {
    if ([IO.File]::Exists($tempZip)) { [IO.File]::Delete($tempZip) }
  }
}

function Invoke-NodeCommand([string]$NodeExe, [string[]]$Arguments) {
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $raw = & $NodeExe @Arguments 2>&1
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevPref
  }
  return [pscustomobject]@{
    ExitCode = $code
    Output = ($raw | Out-String).Trim()
  }
}

function Find-LoaNodeExecutable([switch]$AllowAutoInstall) {
  $candidates = @(
    (Join-Path $workstationRoot 'runtime\node.exe')
  )
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { $candidates += $cmd.Source }
  $candidates += @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
  )
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
      try {
        $ver = Invoke-NodeCommand $candidate @('--version')
        if ($ver.ExitCode -eq 0 -and [version]($ver.Output.TrimStart('v')) -ge [version]'22.12.0') {
          return $candidate
        }
      } catch {}
    }
  }
  if ($AllowAutoInstall) {
    return Install-LoaPortableNode
  }
  throw 'Node.js 22.12 or later was not found on this workstation. Re-run Install LOA Excel Connector.'
}

function Resolve-ConnectorNode($Settings) {
  if ($Settings -and $Settings.node -and (Test-Path -LiteralPath $Settings.node -PathType Leaf)) {
    return [string]$Settings.node
  }
  $resolved = Find-LoaNodeExecutable
  if ($Settings) {
    if ($Settings.PSObject.Properties['node']) { $Settings.node = $resolved }
    else { $Settings | Add-Member -NotePropertyName node -NotePropertyValue $resolved }
  }
  return $resolved
}

function Register-LoaExcelProtocol {
  $protocol = 'HKCU:\Software\Classes\loa-excel'
  New-Item -Path $protocol -Force | Out-Null
  Set-Item -Path $protocol -Value 'URL:LOA Excel Workbook'
  New-ItemProperty -Path $protocol -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null
  New-Item -Path "$protocol\DefaultIcon" -Force | Out-Null
  Set-Item -Path "$protocol\DefaultIcon" -Value "$env:SystemRoot\System32\shell32.dll,70"
  New-Item -Path "$protocol\shell\open\command" -Force | Out-Null
  $command = '"{0}" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "{1}" -LaunchUri "%1"' -f (Get-Command powershell.exe).Source, $PSCommandPath
  Set-Item -Path "$protocol\shell\open\command" -Value $command
}

function Show-LauncherError([string]$Message) {
  if ($env:LOA_EXCEL_CONNECTOR_TEST_MODE -eq '1') {
    Write-Output $Message
    return
  }
  try {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show($Message, 'LOA Excel Launcher', 'OK', 'Error') | Out-Null
  } catch {
    Write-Error $Message
  }
}

$workstationRoot = Join-Path $env:LOCALAPPDATA 'LOA\excel-connector'
$workstationConfig = Join-Path $workstationRoot 'workstation.json'
$workstationTask = 'LOA Excel Desktop Connector ' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value

function Get-ConnectorOrigin([string]$Value) {
  $uri = $null
  if (-not [Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri)) {
    throw 'The connector origin is invalid.'
  }
  if (-not $uri.IsAbsoluteUri -or
      ($uri.Scheme -ne 'https' -and -not ($uri.Scheme -eq 'http' -and $uri.Host -in @('localhost','127.0.0.1'))) -or
      $uri.AbsolutePath -ne '/' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) {
    throw 'Use HTTPS for non-local workbook connector traffic.'
  }
  return $uri.GetLeftPart([UriPartial]::Authority)
}

function Get-ConnectorIdentity([string]$Origin, [string]$NodeExe = $null) {
  $node = if ($NodeExe -and (Test-Path -LiteralPath $NodeExe -PathType Leaf)) {
    $NodeExe
  } elseif (Test-Path -LiteralPath $workstationConfig) {
    $cfg = Get-Content -LiteralPath $workstationConfig -Raw | ConvertFrom-Json
    Resolve-ConnectorNode $cfg
  } else { Find-LoaNodeExecutable }
  $verifier = Join-Path $PSScriptRoot 'attendance-excel-verify-identity.mjs'
  $res = Invoke-NodeCommand $node @($verifier, $Origin)
  if ($res.ExitCode -ne 0) {
    $detail = if ($res.Output) { $res.Output } else { 'The website did not prove its Excel connector identity.' }
    throw $detail
  }
  $identity = $res.Output | ConvertFrom-Json
  if ($identity.serverId -notmatch '^[a-f0-9]{64}$' -or -not $identity.publicKey) {
    throw 'The website returned an invalid Excel connector identity.'
  }
  return $identity
}

function Assert-ConnectorTicket([string]$Action, [string]$Origin, [string]$Ticket, [string]$Signature, [string]$PublicKey, [string]$Node) {
  $env:LOA_EXCEL_ACTION = $Action
  $env:LOA_EXCEL_ORIGIN = $Origin
  $env:LOA_EXCEL_TICKET = $Ticket
  $env:LOA_EXCEL_SIGNATURE = $Signature
  $env:LOA_EXCEL_PINNED_KEY = $PublicKey
  try {
    $res = Invoke-NodeCommand $Node @((Join-Path $PSScriptRoot 'attendance-excel-verify-identity.mjs'), '--ticket-proof')
    if ($res.ExitCode -ne 0 -or $res.Output -ne 'verified') {
      throw 'The website launch ticket is not signed by the authorized application.'
    }
  } finally {
    Remove-Item Env:LOA_EXCEL_ACTION,Env:LOA_EXCEL_ORIGIN,Env:LOA_EXCEL_TICKET,Env:LOA_EXCEL_SIGNATURE,Env:LOA_EXCEL_PINNED_KEY -ErrorAction SilentlyContinue
  }
}

function Sanitize-DiagnosticMessage([string]$Message) {
  if (-not $Message) { return '' }
  $clean = ($Message -replace '\r?\n', ' ').Trim()
  $clean = $clean -replace 'Bearer\s+[A-Za-z0-9._~+/-]+=*', 'Bearer [redacted]'
  $clean = $clean -replace '(ticket|proof|token|credential)=[^&\s]+', '$1=[redacted]'
  if ($clean.Length -gt 240) { return $clean.Substring(0, 240) }
  return $clean
}

function Write-ConnectorLog([string]$Operation, [string]$Origin, [System.Management.Automation.ErrorRecord]$Failure) {
  $status = $null
  $networkStatus = $null
  try { $status = [int]$Failure.Exception.Response.StatusCode } catch { }
  if ($Failure.Exception -is [System.Net.WebException]) {
    $networkStatus = $Failure.Exception.Status.ToString()
  }
  $logPath = Join-Path $workstationRoot 'connector.log'
  if (Test-Path -LiteralPath $logPath -PathType Leaf) {
    try {
      if ((Get-Item -LiteralPath $logPath).Length -gt 2MB) {
        $prevLog = Join-Path $workstationRoot 'connector.prev.log'
        Move-Item -LiteralPath $logPath -Destination $prevLog -Force
      }
    } catch {}
  }
  $entry = @{
    timestamp = [DateTime]::UtcNow.ToString('o')
    version = $connectorVersion
    operation = $Operation
    origin = $Origin
    errorType = $Failure.Exception.GetType().Name
    httpStatus = $status
    networkStatus = $networkStatus
    detail = Sanitize-DiagnosticMessage $Failure.Exception.Message
  } | ConvertTo-Json -Compress
  Add-Content -LiteralPath $logPath -Value $entry -Encoding UTF8
}

function Set-WorkstationConfig($Settings) {
  $temporary = "$workstationConfig.$([guid]::NewGuid()).tmp"
  try {
    $Settings | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $temporary -Encoding UTF8 -NoNewline
    if ([IO.File]::Exists($workstationConfig)) {
      [IO.File]::Replace($temporary, $workstationConfig, [NullString]::Value)
    } else {
      [IO.File]::Move($temporary, $workstationConfig)
    }
  } finally {
    if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
  }
}

function New-DeviceCredential {
  $bytes = New-Object byte[] 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
}

function Protect-DeviceCredential([string]$Value) {
  return (ConvertTo-SecureString $Value -AsPlainText -Force | ConvertFrom-SecureString)
}

function Read-DeviceCredential([string]$Value) {
  if (-not $Value) { return $null }
  return ([pscredential]::new('workstation', (ConvertTo-SecureString $Value))).GetNetworkCredential().Password
}

function Invoke-DeviceAction([string]$Origin, $Body, [string]$Credential) {
  $headers = @{}
  if ($Credential) { $headers.Authorization = "Bearer $Credential" }
  return Invoke-RestMethod -Uri "$Origin/api/attendance/excel-device" -Method Post -Headers $headers -ContentType 'application/json' -Body ($Body | ConvertTo-Json -Compress) -TimeoutSec 12 -MaximumRedirection 0 -UseBasicParsing -ErrorAction Stop
}

function Get-ConnectorServerContext($Settings, $Identity, [string]$Origin) {
  $ServerId = $Identity.serverId
  $contexts = @($Settings.servers | Where-Object { $null -ne $_ -and $_.serverId -eq $ServerId -and $_.publicKey -eq $Identity.publicKey })
  if ($contexts.Count -eq 0) {
    $unverified = @($Settings.servers | Where-Object { $null -ne $_ -and $_.serverId -eq $ServerId -and -not $_.publicKey })
    if ($unverified.Count -gt 1) { throw 'Duplicate unverified connector contexts exist for this attendance server.' }
    if ($unverified.Count -eq 1) {
      $prior = Get-ConnectorIdentity (Get-ConnectorOrigin $unverified[0].origin)
      if ($prior.serverId -eq $ServerId -and $prior.publicKey -eq $Identity.publicKey) { $contexts = $unverified }
    }
  }
  if ($contexts.Count -gt 1) { throw 'Duplicate connector contexts exist for this attendance server.' }
  $legacyOrigin = $null
  $legacyMatches = $false
  if ($Settings.url -and ($Settings.credential -or $Settings.pending)) {
    try {
      $legacyOrigin = Get-ConnectorOrigin $Settings.url
       $legacyIdentity = Get-ConnectorIdentity $legacyOrigin
       $legacyMatches = $legacyIdentity.serverId -eq $ServerId -and $legacyIdentity.publicKey -eq $Identity.publicKey
      if (-not $legacyMatches) { $legacyOrigin = $null }
    } catch {
      try { Write-ConnectorLog 'legacy-identity-check' $legacyOrigin $_ }
      catch { Write-Warning 'The legacy connector identity check could not be written to its local diagnostic log.' }
      $legacyOrigin = $null
    }
  }
  if ($contexts.Count -eq 1) {
    $context = $contexts[0]
    if ($context.publicKey -and $context.publicKey -ne $Identity.publicKey) {
      throw 'The website identity does not match the authorized workstation.'
    }
    if (-not $context.publicKey) {
      $trustedOrigin = Get-ConnectorOrigin $context.origin
      $trustedIdentity = Get-ConnectorIdentity $trustedOrigin
      if ($trustedIdentity.serverId -ne $ServerId -or $trustedIdentity.publicKey -ne $Identity.publicKey) {
        throw 'The previously authorized website identity could not be verified. Authorize this server separately.'
      }
      $context | Add-Member -NotePropertyName publicKey -NotePropertyValue $Identity.publicKey
    }
    if ($legacyOrigin -and $legacyOrigin -ne $Origin) {
      if ($context.PSObject.Properties['legacyOrigin']) {
        $context.legacyOrigin = $legacyOrigin
      } else {
        $context | Add-Member -NotePropertyName legacyOrigin -NotePropertyValue $legacyOrigin
      }
    }
  } else {
    $credential = $null
    $pending = $null
    if ($legacyMatches -and ($Settings.credential -or $Settings.pending)) {
      $credential = $Settings.credential
      $pending = $Settings.pending
      $Settings.credential = $null
      $Settings.pending = $null
    }
    $verifiedLegacyOrigin = $null
    if ($legacyOrigin -and $legacyOrigin -ne $Origin) { $verifiedLegacyOrigin = $legacyOrigin }
    $context = [pscustomobject]@{
      serverId = $ServerId
      publicKey = $Identity.publicKey
      origin = $Origin
      credential = $credential
      pending = $pending
      legacyOrigin = $verifiedLegacyOrigin
    }
    if ($Settings.PSObject.Properties['servers']) {
      $Settings.servers = @($Settings.servers | Where-Object { $null -ne $_ }) + @($context)
    } else {
      $Settings | Add-Member -NotePropertyName servers -NotePropertyValue @($context)
    }
  }
  $context.origin = $Origin
  return $context
}

function Sync-WorkstationHealth($Settings, $Context, [string]$Origin, [bool]$AllowRenewal) {
  $current = Read-DeviceCredential $Context.credential
  $pending = Read-DeviceCredential $Context.pending
  if ($pending) {
    try {
      $result = Invoke-DeviceAction $Origin @{ action = 'health' } $pending
    } catch {
      $status = $null
      try { $status = [int]$_.Exception.Response.StatusCode } catch { }
      if ($status -ne 401) { throw }
      if ($current) {
        $result = Invoke-DeviceAction $Origin @{ action = 'renew'; credential = $pending } $current
      } else {
        $Context.pending = $null
        $pending = $null
        Set-WorkstationConfig $Settings
      }
    }
    if ($pending) {
      $Context.credential = $Context.pending
      $Context.pending = $null
      Set-WorkstationConfig $Settings
      return $result
    }
  }
  if (-not $current) { return $null }
  $result = Invoke-DeviceAction $Origin @{ action = 'health'; connectorVersion = $connectorVersion } $current
  if ($result -and $result.PSObject.Properties['latestConnectorVersion'] -and $result.latestConnectorVersion) {
    try {
      $needsUpdate = [version]$result.latestConnectorVersion -gt [version]$connectorVersion
      $val = if ($needsUpdate) { [string]$result.latestConnectorVersion } else { $null }
      if ($Settings.PSObject.Properties['updateAvailable']) { $Settings.updateAvailable = $val }
      else { $Settings | Add-Member -NotePropertyName updateAvailable -NotePropertyValue $val }
    } catch {}
  }
  if ($AllowRenewal -and $result.renewalDue) {
    $next = New-DeviceCredential
    $Context.pending = Protect-DeviceCredential $next
    Set-WorkstationConfig $Settings
    $result = Invoke-DeviceAction $Origin @{ action = 'renew'; credential = $next } $current
    $Context.credential = $Context.pending
    $Context.pending = $null
    Set-WorkstationConfig $Settings
  }
  return $result
}

function Invoke-WithWorkstationConfig([scriptblock]$Action) {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $mutex = [Threading.Mutex]::new($false, "Local\LOA-Excel-$identity")
  try {
    try { $entered = $mutex.WaitOne(30000) } catch [Threading.AbandonedMutexException] { $entered = $true }
    if (-not $entered) { throw 'The Excel connector is busy. Try again.' }
    try {
      $settings = Get-Content -LiteralPath $workstationConfig -Raw | ConvertFrom-Json
      & $Action $settings
    } finally {
      $mutex.ReleaseMutex()
    }
  } finally {
    $mutex.Dispose()
  }
}

if ($InstallWorkstation) {
  if (-not $Silent) { Write-Output "Setting up LOA Excel Connector v$connectorVersion..." }
  $packageOrigin = $null
  $originFile = Join-Path $PSScriptRoot 'connector-origin.txt'
  if (Test-Path -LiteralPath $originFile) {
    $packageOrigin = Get-ConnectorOrigin ((Get-Content -LiteralPath $originFile -Raw).Trim())
  }
  $node = Find-LoaNodeExecutable -AllowAutoInstall
  $nodeVer = Invoke-NodeCommand $node @('--version')
  if ($nodeVer.ExitCode -ne 0 -or [version]($nodeVer.Output.TrimStart('v')) -lt [version]'22.12.0') {
    throw 'Could not prepare a compatible runtime.'
  }
  # Stop any running background health task before replacing installed script files so upgrades take effect immediately.
  Stop-ScheduledTask -TaskName $workstationTask -ErrorAction SilentlyContinue
  $installRoot = Join-Path $workstationRoot 'app'
  [IO.Directory]::CreateDirectory((Join-Path $installRoot 'scripts')) | Out-Null
  [IO.Directory]::CreateDirectory((Join-Path $installRoot 'public')) | Out-Null
  foreach ($asset in @('attendance-workbook-desktop-startup.ps1','attendance-workbook-desktop-launch.mjs','attendance-workbook-desktop-sync.mjs','attendance-workbook-locked-replace.ps1','attendance-workbooks.mjs','attendance-excel-verify-identity.mjs','connector-version.txt','connector-origin.txt')) {
    $srcAsset = Join-Path $PSScriptRoot $asset
    if (-not (Test-Path -LiteralPath $srcAsset -PathType Leaf)) {
      if ($asset -in @('connector-origin.txt','connector-version.txt')) { continue }
    }
    $dstAsset = Join-Path $installRoot "scripts\$asset"
    Copy-Item -LiteralPath $srcAsset -Destination $dstAsset -Force
    Unblock-File -LiteralPath $dstAsset -ErrorAction SilentlyContinue
  }
  Copy-Item -LiteralPath (Join-Path (Split-Path $PSScriptRoot -Parent) 'node_modules') -Destination $installRoot -Recurse -Force
  $installed = Join-Path $installRoot 'scripts\attendance-workbook-desktop-startup.ps1'
  if (-not (Test-Path -LiteralPath $workstationConfig)) {
    Set-WorkstationConfig @{ url = $packageOrigin; node = $node; connectorVersion = $connectorVersion; credential = $null; pending = $null; servers = @() }
  } else {
    Invoke-WithWorkstationConfig {
      param($existingSettings)
      if ($existingSettings.PSObject.Properties['node']) { $existingSettings.node = $node }
      else { $existingSettings | Add-Member -NotePropertyName node -NotePropertyValue $node }
      if ($existingSettings.PSObject.Properties['connectorVersion']) { $existingSettings.connectorVersion = $connectorVersion }
      else { $existingSettings | Add-Member -NotePropertyName connectorVersion -NotePropertyValue $connectorVersion }
      if ($packageOrigin -and -not $existingSettings.url) { $existingSettings.url = $packageOrigin }
      Set-WorkstationConfig $existingSettings
    } | Out-Null
  }
  $action = New-ScheduledTaskAction -Execute (Get-Command powershell.exe).Source -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File `"$installed`" -WorkstationHealth"
  $windowsUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $windowsUser
  $principal = New-ScheduledTaskPrincipal -UserId $windowsUser -LogonType Interactive -RunLevel Limited
  $taskSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $workstationTask -Action $action -Trigger $trigger -Principal $principal -Settings $taskSettings -Description 'Check LOA Excel workstation authorization' -Force | Out-Null
  & $installed -RegisterProtocolForWorkstation
  Start-ScheduledTask -TaskName $workstationTask
  if (-not $Silent) {
    Write-Output ''
    Write-Output "Ready (v$connectorVersion)! Close this window, return to Attendance Tracker in your browser, and click `"Authorize this workstation`" if not yet authorized."
  }
  return
}

if ($RegisterProtocolForWorkstation) {
  Register-LoaExcelProtocol
  return
}

if ($WorkstationHealth) {
  while (Test-Path -LiteralPath $workstationConfig) {
    try {
      Invoke-WithWorkstationConfig {
        param($settings)
        $resolvedNode = Resolve-ConnectorNode $settings
        $contexts = @($settings.servers | Where-Object { $null -ne $_ })
        if ($contexts.Count -eq 0 -and $settings.url) {
          try {
            $origin = Get-ConnectorOrigin $settings.url
            $identity = Get-ConnectorIdentity $origin $resolvedNode
            $contexts = @(Get-ConnectorServerContext $settings $identity $origin)
          } catch {
            try { Write-ConnectorLog 'scheduled-health' ([string]$settings.url) $_ } catch {}
          }
        }
        foreach ($context in $contexts) {
          $ctxOrigin = if ($context.origin) { [string]$context.origin } else { '' }
          if (-not $ctxOrigin) { continue }
          if ($context.PSObject.Properties['authExpired'] -and $context.authExpired -eq $true) { continue }
          try {
            $origin = Get-ConnectorOrigin $ctxOrigin
            $identity = Get-ConnectorIdentity $origin $resolvedNode
            if ($identity.serverId -ne $context.serverId -or ($context.publicKey -and $identity.publicKey -ne $context.publicKey)) {
              throw 'The saved server origin no longer matches its verified identity.'
            }
            $context = Get-ConnectorServerContext $settings $identity $origin
            $context.origin = $origin
            Sync-WorkstationHealth $settings $context $origin $true | Out-Null
          } catch {
            $status = $null
            try { $status = [int]$_.Exception.Response.StatusCode } catch {}
            if ($status -eq 401) {
              if ($context.PSObject.Properties['authExpired']) { $context.authExpired = $true }
              else { $context | Add-Member -NotePropertyName authExpired -NotePropertyValue $true }
            }
            try { Write-ConnectorLog 'scheduled-health' $ctxOrigin $_ } catch {}
          }
        }
        Set-WorkstationConfig $settings
      } | Out-Null
    } catch {
      try { Write-ConnectorLog 'scheduled-health' '' $_ }
      catch { Write-Warning 'The connector health failure could not be written to its local diagnostic log.' }
    }
    Start-Sleep -Seconds 60
  }
  return
}

if ($UninstallWorkstation) {
  Stop-ScheduledTask -TaskName $workstationTask -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $workstationConfig) {
    Invoke-WithWorkstationConfig {
      param($settings)
      $contexts = @($settings.servers)
      if ($contexts.Count -eq 0 -and $settings.url) {
        $origin = Get-ConnectorOrigin $settings.url
        $identity = Get-ConnectorIdentity $origin
        $contexts = @(Get-ConnectorServerContext $settings $identity $origin)
      }
      foreach ($context in $contexts) {
        $origin = Get-ConnectorOrigin $context.origin
        $identity = Get-ConnectorIdentity $origin
        if ($identity.serverId -ne $context.serverId -or ($context.publicKey -and $identity.publicKey -ne $context.publicKey)) {
          Write-Warning 'A saved connector origin no longer matches its server identity; revoke it from Workbook settings.'
          continue
        }
        $context = Get-ConnectorServerContext $settings $identity $origin
        try { Sync-WorkstationHealth $settings $context $origin $false | Out-Null }
        catch {
          try { Write-ConnectorLog 'uninstall-health' $origin $_ }
          catch { Write-Warning 'The connector health failure could not be written to its local diagnostic log.' }
        }
        $credential = Read-DeviceCredential $context.credential
        if ($credential) {
          try { Invoke-DeviceAction $origin @{ action = 'revoke' } $credential | Out-Null }
          catch {
            try { Write-ConnectorLog 'uninstall-revoke' $origin $_ }
            catch { Write-Warning 'The connector revocation failure could not be written to its local diagnostic log.' }
            Write-Warning 'Ask HR administration to confirm revocation from Workbook settings.'
          }
        }
      }
      [IO.File]::Delete($workstationConfig)
    }
  }
  Unregister-ScheduledTask -TaskName $workstationTask -Confirm:$false -ErrorAction SilentlyContinue
  $legacy = @(Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA 'LOA\attendance-workbook-sync') -Filter startup.json -Recurse -ErrorAction SilentlyContinue)
  if ($legacy.Count -eq 0) {
    Remove-Item -LiteralPath 'HKCU:\Software\Classes\loa-excel' -Recurse -Force -ErrorAction SilentlyContinue
    Unregister-LoaExcelTrustedLocation
    $app = Join-Path $workstationRoot 'app'
    if (Test-Path -LiteralPath $app -PathType Container) {
      $installed = Get-Item -LiteralPath $app
      $root = Get-Item -LiteralPath $workstationRoot
      $loa = Get-Item -LiteralPath (Split-Path -Parent $workstationRoot)
      $links = @($installed, $root, $loa | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint })
      if ($installed.FullName -eq [IO.Path]::GetFullPath($app) -and
          $links.Count -eq 0) {
        Remove-Item -LiteralPath $installed.FullName -Recurse -Force
      }
    }
  }
  Write-Output 'Removed workstation authorization and startup. Saved workbooks and recovery files were preserved.'
  return
}

if ($LaunchUri -match '^loa-excel://(pair|session)/?\?ticket=([A-Za-z0-9_-]{43})&origin=([^&]+)&proof=([A-Za-z0-9_-]{86})$') {
  $operation = $Matches[1]
  $ticket = $Matches[2]
  $encodedOrigin = $Matches[3]
  $ticketProof = $Matches[4]
  $requestOrigin = if ($encodedOrigin) { [Uri]::UnescapeDataString($encodedOrigin) } else { '' }
  try {
    $launch = Invoke-WithWorkstationConfig {
      param($settings)
      $resolvedNode = Resolve-ConnectorNode $settings
      $origin = if ($encodedOrigin) {
        Get-ConnectorOrigin ([Uri]::UnescapeDataString($encodedOrigin))
      } else {
        Get-ConnectorOrigin $settings.url
      }
      $identity = Get-ConnectorIdentity $origin $resolvedNode
      $serverId = $identity.serverId
      $context = Get-ConnectorServerContext $settings $identity $origin
      if ($context.PSObject.Properties['authExpired']) { $context.authExpired = $false }
      Assert-ConnectorTicket $operation $origin $ticket $ticketProof $context.publicKey $resolvedNode
      Set-WorkstationConfig $settings
      if ($operation -eq 'pair') {
        try { Sync-WorkstationHealth $settings $context $origin $false | Out-Null } catch {
          $status = $null
          try { $status = [int]$_.Exception.Response.StatusCode } catch { }
          if ($status -ne 401) { throw }
          $context.credential = $null
          $context.pending = $null
        }
        $credential = Read-DeviceCredential $context.credential
        $body = @{ action = 'pair'; ticket = $ticket; origin = $origin }
        if (-not $credential) {
          $body.credential = New-DeviceCredential
          $body.name = $env:COMPUTERNAME
          $context.pending = Protect-DeviceCredential $body.credential
          Set-WorkstationConfig $settings
        }
        Invoke-DeviceAction $origin $body $credential | Out-Null
        if ($context.pending) {
          $context.credential = $context.pending
          $context.pending = $null
          Set-WorkstationConfig $settings
        }
        $context.origin = $origin
        Set-WorkstationConfig $settings
        return
      }
      Sync-WorkstationHealth $settings $context $origin $false | Out-Null
      $credential = Read-DeviceCredential $context.credential
      if (-not $credential) { throw 'Authorize this workstation in Attendance Tracker first.' }
      $response = Invoke-DeviceAction $origin @{ action = 'launch'; ticket = $ticket; origin = $origin } $credential
        return @{
          response = $response
          credential = $credential
          node = $settings.node
          origin = $origin
          serverId = $serverId
          publicKey = $context.publicKey
          legacyOrigin = $context.legacyOrigin
        }
    }
    if ($operation -eq 'session') {
      try {
        $env:ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN = $launch.response.sessionToken
        $env:ATTENDANCE_EXCEL_DEVICE_CREDENTIAL = $launch.credential
        $arguments = @('--url', $launch.origin, '--server-id', $launch.serverId, '--public-key', $launch.publicKey, '--workbook-id', $launch.response.workbookId, '--actor-id', $launch.response.actorId)
        if ($launch.legacyOrigin) { $arguments += @('--legacy-cache-origin', $launch.legacyOrigin) }
        $launchResult = Invoke-NodeCommand $launch.node (@($launcher) + $arguments)
        if ($launchResult.ExitCode -ne 0) {
          $firstLine = ($launchResult.Output -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1)
          $detail = Sanitize-DiagnosticMessage $firstLine
          if (-not $detail -or $detail -match 'Command failed:') {
            $detail = "Could not open this workbook in Microsoft Excel. Please try again or check $workstationRoot\connector.log."
          }
          Show-LauncherError $detail
          exit 1
        }
      } finally {
        Remove-Item Env:ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN,Env:ATTENDANCE_EXCEL_DEVICE_CREDENTIAL -ErrorAction SilentlyContinue
      }
    }
  } catch {
    try { Write-ConnectorLog $operation $requestOrigin $_ }
    catch { Write-Warning 'The connector failure could not be written to its local diagnostic log.' }
    Show-LauncherError "The workbook connector could not complete this request. Check $workstationRoot\connector.log for a sanitized diagnostic, open Attendance Tracker and try again, or contact IT."
    exit 1
  }
  return
}

if ($Install) {
  if (-not $env:ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN -or
      $WorkbookId -notmatch '^[0-9a-f-]{36}$' -or
      $BaseVersion -notmatch '^[0-9a-f-]{36}$' -or
      $BaseSha256 -notmatch '^[a-f0-9]{64}$' -or
      -not (Test-Path -LiteralPath $File -PathType Leaf) -or
      [IO.Path]::GetExtension($File) -ine '.xlsm') {
    throw 'Provide a valid token, registered workbook ID, base version/hash and existing XLSM file.'
  }
  if (-not $WorkstationName) { $WorkstationName = $env:COMPUTERNAME }
  if ($WorkstationName -notmatch '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,119}$') {
    throw 'Use a workstation name with letters, numbers, spaces, dots, underscores, or hyphens.'
  }
  $uri = [Uri]$Url
  if (($uri.Scheme -ne 'https' -and -not ($uri.Scheme -eq 'http' -and $uri.Host -in @('localhost','127.0.0.1'))) -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) {
    throw 'Use an HTTPS app origin (localhost is allowed for development).'
  }
  $directory = Join-Path $env:LOCALAPPDATA "LOA\attendance-workbook-sync\$WorkbookId"
  [IO.Directory]::CreateDirectory($directory) | Out-Null
  $Config = Join-Path $directory 'startup.json'
  if (Test-Path -LiteralPath $Config) { throw 'Startup configuration already exists. Remove the old scheduled task and configuration after backing up recovery files before re-enrolling.' }
  $node = (Get-Command node -ErrorAction Stop).Source
  $settings = @{
    url = $uri.GetLeftPart([UriPartial]::Authority)
    file = (Resolve-Path -LiteralPath $File).Path
    workbookId = $WorkbookId
    workstationName = $WorkstationName
    token = (ConvertTo-SecureString $env:ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN -AsPlainText -Force | ConvertFrom-SecureString)
    baseVersion = $BaseVersion
    baseSha256 = $BaseSha256
    node = $node
  }
  $settings | ConvertTo-Json | Set-Content -LiteralPath $Config -Encoding UTF8 -NoNewline
  $taskName = "LOA Attendance Workbook $WorkbookId"
  $action = New-ScheduledTaskAction -Execute (Get-Command powershell.exe).Source -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File `"$PSCommandPath`" -Config `"$Config`""
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
  try {
    Register-LoaExcelProtocol
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Description 'Sync a registered attendance XLSM after logon' -ErrorAction Stop | Out-Null
  } catch {
    Remove-Item -LiteralPath $Config -Force
    throw
  }
  Start-ScheduledTask -TaskName $taskName
  Write-Output "Installed and started $taskName for $WorkstationName. Keep the original workbook closed during remote updates."
  return
}

if ($Uninstall) {
  if ($WorkbookId -notmatch '^[0-9a-f-]{36}$') {
    throw 'Provide the registered -WorkbookId to uninstall.'
  }
  $taskName = "LOA Attendance Workbook $WorkbookId"
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  $configPath = Join-Path $env:LOCALAPPDATA "LOA\attendance-workbook-sync\$WorkbookId\startup.json"
  if (Test-Path -LiteralPath $configPath) { Remove-Item -LiteralPath $configPath -Force }
  $remaining = @(Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA 'LOA\attendance-workbook-sync') -Filter startup.json -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.FullName -ne $configPath })
  if ($remaining.Count -eq 0 -and -not (Test-Path -LiteralPath $workstationConfig)) {
    Remove-Item -LiteralPath 'HKCU:\Software\Classes\loa-excel' -Recurse -Force -ErrorAction SilentlyContinue
  }
  Write-Output "Removed the startup task and configuration. Revoke the workstation token on the website. Recovery files were preserved."
  return
}

if ($LaunchUri) {
  try {
    if ($LaunchUri -notmatch '^loa-excel://open/?\?token=([A-Za-z0-9_-]{43})&workbook=([0-9a-fA-F-]{36})$') {
      throw 'This Excel launch link is invalid.'
    }
    $workbookId = $Matches[2].ToLowerInvariant()
    $configPath = Join-Path $env:LOCALAPPDATA "LOA\attendance-workbook-sync\$workbookId\startup.json"
    if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
      throw 'Setup Required: this computer is not enrolled for the selected workbook. Run the one-time installer first.'
    }
    $settings = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    if ($settings.workbookId -and $settings.workbookId -ne $workbookId) {
      throw 'The local connector configuration does not match this workbook.'
    }
    $secure = ConvertTo-SecureString $settings.token
    $credential = [pscredential]::new('connector', $secure)
    $env:ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN = $credential.GetNetworkCredential().Password
    $env:ATTENDANCE_WORKSTATION_NAME = if ($settings.workstationName) { $settings.workstationName } else { $env:COMPUTERNAME }
    $launchArguments = @(
      $launcher,
      '--url', $settings.url,
      '--file', $settings.file,
      '--uri', $LaunchUri,
      '--workbook-id', $workbookId,
      '--state-dir', (Split-Path -Parent $configPath)
    )
    if ($settings.baseVersion) { $launchArguments += @('--base-version', $settings.baseVersion) }
    if ($settings.baseSha256) { $launchArguments += @('--base-sha256', $settings.baseSha256) }
    try {
      $launcherOutput = & $settings.node @launchArguments 2>&1
      $launcherExit = $LASTEXITCODE
      if ($launcherExit -ne 0) {
        $message = ($launcherOutput | Out-String).Trim()
        if (-not $message) { $message = "Excel launcher stopped with exit code $launcherExit." }
        throw $message
      }
    } finally {
      Remove-Item Env:ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN -ErrorAction SilentlyContinue
      Remove-Item Env:ATTENDANCE_WORKSTATION_NAME -ErrorAction SilentlyContinue
    }
  } catch {
    Show-LauncherError $_.Exception.Message
    exit 1
  }
  return
}

if (-not $Config -or -not (Test-Path -LiteralPath $Config -PathType Leaf)) { throw 'Specify -Install, -LaunchUri, -Uninstall, or an existing -Config.' }
if ($UpdateUrl) {
  $uri = [Uri]$Url
  if ($uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) { throw 'Use an HTTPS custom-domain origin.' }
  $settings = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
  $settings.url = $uri.GetLeftPart([UriPartial]::Authority)
  $temporary = "$Config.$([guid]::NewGuid()).tmp"
  try {
    $settings | ConvertTo-Json | Set-Content -LiteralPath $temporary -Encoding UTF8 -NoNewline
    [IO.File]::Replace([IO.Path]::GetFullPath($temporary), [IO.Path]::GetFullPath($Config), "$Config.$([guid]::NewGuid()).previous-url")
  } finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item $temporary -Force }
  }
  Write-Output "Connector API origin updated to $($settings.url). Start the stopped task to reconnect."
  return
}
$log = Join-Path (Split-Path -Parent $Config) 'connector.log'
Start-Transcript -Path $log -Append | Out-Null
$settings = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
$secure = ConvertTo-SecureString $settings.token
$credential = [pscredential]::new('connector', $secure)
$env:ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN = $credential.GetNetworkCredential().Password
$env:ATTENDANCE_WORKBOOK_CONNECTOR_BASE_VERSION = $settings.baseVersion
$env:ATTENDANCE_WORKBOOK_CONNECTOR_BASE_SHA256 = $settings.baseSha256
$env:ATTENDANCE_WORKSTATION_NAME = if ($settings.workstationName) { $settings.workstationName } else { $env:COMPUTERNAME }
try {
  & $settings.node $watcher --url $settings.url --file $settings.file
  if ($LASTEXITCODE -ne 0) { throw "Workbook connector stopped with exit code $LASTEXITCODE. Check its recovery directory before restarting." }
} finally {
  Remove-Item Env:ATTENDANCE_WORKBOOK_CONNECTOR_TOKEN -ErrorAction SilentlyContinue
  Remove-Item Env:ATTENDANCE_WORKSTATION_NAME -ErrorAction SilentlyContinue
  Stop-Transcript | Out-Null
}
