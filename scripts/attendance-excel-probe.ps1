param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('BASIC_ED', 'COLLEGE', 'NON_TEACHING')]
    [string]$Group
)

$ErrorActionPreference = 'Stop'
$privateRoot = if ($env:ATTENDANCE_WORKBOOK_DIR) { $env:ATTENDANCE_WORKBOOK_DIR } else { Join-Path $env:LOCALAPPDATA 'LOA/attendance-workbooks' }
$privateRoot = (Resolve-Path -LiteralPath $privateRoot).Path
$manifest = Get-Content -LiteralPath (Join-Path $privateRoot 'originals.json') -Raw | ConvertFrom-Json
$book = $manifest.workbooks.$Group
if (!$book -or [IO.Path]::GetFileName($book.filename) -ne $book.filename) { throw 'Invalid workbook manifest' }
$source = Join-Path $privateRoot ('masters/' + $book.filename)
if ((Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant() -ne $book.sha256) { throw 'Master hash mismatch' }
$probeDirectory = Join-Path $privateRoot ('probes/' + [Guid]::NewGuid().ToString())
$null = New-Item -ItemType Directory -Path $probeDirectory
$destination = Join-Path $probeDirectory $book.filename
$excel = $null
$workbooks = $null
$workbook = $null
try {
    # Own a separate Excel instance; never attach to or close the user's session.
    $excel = New-Object -ComObject Excel.Application
    $excel.Visible = $false
    $excel.DisplayAlerts = $false
    $excel.EnableEvents = $false
    $excel.AskToUpdateLinks = $false
    $excel.AutomationSecurity = 3 # Force-disable VBA before opening the file.
    $workbooks = $excel.Workbooks
    $workbook = $workbooks.Open($source, 0, $true)
    $summary = [ordered]@{ group = $Group; excelVersion = $excel.Version; hasVba = $workbook.HasVBProject; sheets = @(); output = $destination }
    for ($index = 1; $index -le $workbook.Worksheets.Count; $index++) {
        $sheet = $workbook.Worksheets.Item($index)
        try {
            $summary.sheets += [ordered]@{ name = $sheet.Name; visibility = $sheet.Visible; shapes = $sheet.Shapes.Count }
        } finally { $null = [Runtime.InteropServices.Marshal]::FinalReleaseComObject($sheet) }
    }
    # SaveCopyAs exercises Excel's native writer without saving the read-only master.
    $workbook.SaveCopyAs($destination)
    $summary | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $probeDirectory 'probe.json') -Encoding UTF8
    Write-Output ($summary | ConvertTo-Json -Depth 5 -Compress)
} finally {
    if ($workbook) { $workbook.Close($false); $null = [Runtime.InteropServices.Marshal]::FinalReleaseComObject($workbook) }
    if ($workbooks) { $null = [Runtime.InteropServices.Marshal]::FinalReleaseComObject($workbooks) }
    if ($excel) { $excel.Quit(); $null = [Runtime.InteropServices.Marshal]::FinalReleaseComObject($excel) }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
}
if ((Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant() -ne $book.sha256) { throw 'Master changed during probe' }
