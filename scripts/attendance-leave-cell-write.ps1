param(
  [Parameter(Mandatory = $true)][string]$SourceWorkbook,
  [Parameter(Mandatory = $true)][string]$OutputWorkbook,
  [Parameter(Mandatory = $true)][string]$ExpectedSourceSha256,
  [Parameter(Mandatory = $true)][int]$Row,
  [Parameter(Mandatory = $true)][string]$Cells,
  [Parameter(Mandatory = $true)][string]$Code,
  [Parameter(Mandatory = $true)][string]$ExpectedEmployee
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $SourceWorkbook)) { throw "Source workbook not found." }
if (Test-Path -LiteralPath $OutputWorkbook) { throw "Output workbook already exists; refusing to overwrite." }
$sourceHash = (Get-FileHash -LiteralPath $SourceWorkbook -Algorithm SHA256).Hash.ToLowerInvariant()
if ($sourceHash -ne $ExpectedSourceSha256.ToLowerInvariant()) {
  throw "Source workbook SHA-256 mismatch."
}

$cellList = @($Cells.Split(',') | ForEach-Object { $_.Trim().ToUpperInvariant() } | Where-Object { $_ -ne '' })
if ($cellList.Count -lt 1) { throw "At least one target cell is required." }
if ($Code -notmatch '^(E|S|V|HE|HS|HV)$') { throw "Unsupported leave write-back code: $Code" }

$outDir = Split-Path -Parent $OutputWorkbook
if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
}
Copy-Item -LiteralPath $SourceWorkbook -Destination $OutputWorkbook -Force

$excel = $null
$wb = $null
try {
  $excel = New-Object -ComObject Excel.Application
  $excel.Visible = $false
  $excel.DisplayAlerts = $false
  $excel.EnableEvents = $false
  $excel.AutomationSecurity = 3
  $excel.AskToUpdateLinks = $false

  $wb = $excel.Workbooks.Open($OutputWorkbook, 0, $false)
  $ws = $wb.Worksheets.Item('STAFF')

  $actualEmp = [string]$ws.Range("A$Row").Text
  if ($actualEmp.Trim().ToUpperInvariant() -ne $ExpectedEmployee.Trim().ToUpperInvariant()) {
    throw "Employee identity mismatch at STAFF!A$Row."
  }

  foreach ($addr in $cellList) {
    $rng = $ws.Range($addr)
    if ($rng.HasFormula) { throw "Refusing to overwrite formula cell STAFF!$addr." }
    $existing = [string]$rng.Value2
    if (-not [string]::IsNullOrWhiteSpace($existing)) {
      throw "Occupied STAFF!$addr."
    }
  }

  foreach ($addr in $cellList) {
    $ws.Range($addr).Value2 = $Code
  }

  $excel.CalculateFullRebuild()
  $wb.Save()
  $wb.Close($false)
  $wb = $null
} catch {
  if ($wb) { try { $wb.Close($false) } catch {} }
  throw
} finally {
  if ($excel) {
    try { $excel.Quit() } catch {}
    [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($excel)
  }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}

$outHash = (Get-FileHash -LiteralPath $OutputWorkbook -Algorithm SHA256).Hash.ToLowerInvariant()
[pscustomobject]@{
  status = 'APPLIED'
  sourceSha256 = $sourceHash
  sha256 = $outHash
  cells = $cellList
} | ConvertTo-Json -Compress
