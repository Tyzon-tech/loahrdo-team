param(
  [string]$Database = "loa_vrtt",
  [string]$DbHost = "127.0.0.1",
  [string]$DbUser = "root",
  [int]$RetentionDays = 14,
  [string]$BackupRoot = (Join-Path $env:LOCALAPPDATA "LOA\attendance-backups"),
  [string]$WorkbookDir = (Join-Path $env:LOCALAPPDATA "LOA\attendance-workbooks\registered")
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command mysqldump -ErrorAction SilentlyContinue)) {
  $laragonMysql = Get-ChildItem "C:\laragon\bin\mysql" -Directory -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending | Select-Object -First 1
  if ($laragonMysql) { $env:Path = (Join-Path $laragonMysql.FullName "bin") + ";" + $env:Path }
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$dest = Join-Path $BackupRoot "backup-$stamp"
New-Item -ItemType Directory -Path $dest -Force | Out-Null

$sqlFile = Join-Path $dest "$Database-$stamp.sql"
& mysqldump -h $DbHost -u $DbUser `
  --single-transaction --routines --triggers --hex-blob `
  --default-character-set=utf8mb4 `
  --result-file="$sqlFile" $Database
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $sqlFile)) {
  throw "mysqldump failed with exit code $LASTEXITCODE."
}
$tail = (Get-Content -LiteralPath $sqlFile -Tail 5) -join "`n"
if ($tail -notmatch "Dump completed") {
  throw "SQL dump did not complete cleanly."
}

$wbDest = Join-Path $dest "registered-backup"
if (Test-Path -LiteralPath $WorkbookDir) {
  Copy-Item -LiteralPath $WorkbookDir -Destination $wbDest -Recurse -Force
}

$manifest = Join-Path $dest "checksums.txt"
$files = @($sqlFile)
if (Test-Path -LiteralPath $wbDest) {
  $files += (Get-ChildItem -LiteralPath $wbDest -Recurse -Filter "*.xlsm").FullName
}
$files | ForEach-Object { Get-FileHash -Algorithm SHA256 -LiteralPath $_ } |
  Format-Table -AutoSize Hash, Path | Out-String -Width 4096 |
  Set-Content -LiteralPath $manifest -Encoding utf8

# Prune only automated backup-* folders older than RetentionDays.
$cutoff = (Get-Date).AddDays(-$RetentionDays)
Get-ChildItem -LiteralPath $BackupRoot -Directory -Filter "backup-*" -ErrorAction SilentlyContinue |
  Where-Object { $_.LastWriteTime -lt $cutoff } |
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

Write-Output "BACKUP_OK dir=$dest sqlBytes=$((Get-Item -LiteralPath $sqlFile).Length) files=$($files.Count)"
