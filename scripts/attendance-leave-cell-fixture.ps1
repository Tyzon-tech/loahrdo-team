param(
    [Parameter(Mandatory = $true)][string]$AcceptanceRoot,
    [Parameter(Mandatory = $true)][string]$RequestId,
    [Parameter(Mandatory = $true)][string]$Employee,
    [string]$LeaveDate,
    [string]$LeaveDates,
    [Parameter(Mandatory = $true)][string]$Code,
    [Parameter(Mandatory = $true)][string]$ExpectedSourceSha256,
    [string]$SourceWorkbook
)

$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($AcceptanceRoot)
if ($root.ToLowerInvariant() -notmatch '[\\/]attendance-desktop[\\/]acceptance-[^\\/]+$') { throw 'Only an isolated acceptance directory is allowed.' }
$state = Get-Content -LiteralPath (Join-Path $root 'isolated-db.json') -Raw | ConvertFrom-Json
if ($state.database -ne 'loa_attendance_test_ac0836fd7f4cd77d') { throw 'The isolated acceptance database identity does not match.' }
if ($RequestId -notmatch '^[a-f0-9-]{36}$' -or $ExpectedSourceSha256 -notmatch '^[a-f0-9]{64}$') { throw 'Invalid fixture identity or source fingerprint.' }
if ($Employee -cne 'PHASE5TEST, EMPLOYEE' -or $Code -cnotin @('E', 'S', 'V')) { throw 'Unvalidated synthetic employee or leave code.' }
if ($LeaveDate -and $LeaveDates) { throw 'Provide one date argument form only.' }
$dateList = if ($LeaveDates) {
    @($LeaveDates -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
} elseif ($LeaveDate) {
    @($LeaveDate)
} else {
    throw 'At least one leave date is required.'
}
$dateList = @($dateList)
if ($dateList.Count -lt 1 -or $dateList.Count -gt 31 -or @($dateList | Sort-Object -Unique).Count -ne $dateList.Count) {
    throw 'Leave dates must be unique and bounded.'
}

# shortcut: only the signed-off Phase 5 synthetic row/date map; add further dates only with an explicit fixture proof.
$cells = @{
    '2026-01-01' = 'B8'
    '2026-01-31' = 'AF8'
    '2026-02-01' = 'AG8'
    '2026-02-02' = 'AH8'
    '2026-02-03' = 'AI8'
    '2026-02-28' = 'BH8'
    '2026-03-01' = 'BL8'
}
$addresses = @()
foreach ($leaveDate in $dateList) {
    if (!$cells.ContainsKey($leaveDate)) { throw 'Leave date is not in the explicit synthetic mapping.' }
    $addresses += $cells[$leaveDate]
}
$address = $addresses[0]
$fixture = Join-Path $root 'phase5-test/fixtures/records-v1.xlsm'
$source = $fixture
if ($SourceWorkbook) {
    $source = [IO.Path]::GetFullPath($SourceWorkbook)
    $registeredRoot = [IO.Path]::GetFullPath((Join-Path $root 'workbooks/registered')) + [IO.Path]::DirectorySeparatorChar
    if (!$source.StartsWith($registeredRoot, [StringComparison]::OrdinalIgnoreCase) -or $source -notmatch '[\\/][a-f0-9-]{36}[\\/][a-f0-9-]{36}[\\/][a-f0-9-]{36}\.xlsm$') {
        throw 'Source must be an isolated registered workbook version.'
    }
}
$sourceHash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant()
if ($sourceHash -ne $ExpectedSourceSha256.ToLowerInvariant()) { throw 'Disposable fixture has changed.' }
$proof = Get-Content -LiteralPath ($fixture + '.proof.json') -Raw | ConvertFrom-Json
$fixtureHash = (Get-FileHash -LiteralPath $fixture -Algorithm SHA256).Hash.ToLowerInvariant()
if ($proof.sha256 -ne $fixtureHash -or $proof.formulasSha256Before -ne $proof.formulasSha256After -or !$proof.syntheticDateCells) {
    throw 'Synthetic calendar or native Excel fixture proof is missing.'
}
foreach ($leaveDate in $dateList) {
    if ($proof.syntheticDateCells.$leaveDate -ne $cells[$leaveDate]) { throw 'Synthetic date mapping is not validated by the fixture proof.' }
}

$output = Join-Path $root 'phase6-test'
$destination = Join-Path $output ($RequestId + '.xlsm')
$receiptPath = $destination + '.json'
$null = New-Item -ItemType Directory -Path $output -Force
if (Test-Path -LiteralPath $destination) {
    if (!(Test-Path -LiteralPath $receiptPath)) { throw 'Unverified prior attempt retained for recovery; refusing to overwrite.' }
    $receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
    $receiptDates = if ($receipt.dates) { @($receipt.dates) } else { @($receipt.date) }
    $receiptCells = if ($receipt.cells) { @($receipt.cells) } else { @($receipt.cell) }
    if ($receipt.requestId -ne $RequestId -or $receipt.employee -cne $Employee -or $receipt.code -cne $Code -or $receipt.sourceSha256 -ne $sourceHash -or
        @(Compare-Object $receiptDates $dateList).Count -ne 0 -or @(Compare-Object $receiptCells $addresses).Count -ne 0 -or
        $receipt.sha256 -ne (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash.ToLowerInvariant()) {
        throw 'Conflicting or modified prior application; refusing to overwrite.'
    }
    [pscustomobject]@{ status = 'DUPLICATE'; cell = $address; cells = $addresses; dates = $dateList; sha256 = $receipt.sha256; balances = $receipt.balances } | ConvertTo-Json -Compress
    exit 0
}

function Get-FormulaHash($book) {
    $formulas = [Collections.Generic.List[string]]::new()
    foreach ($sheet in $book.Worksheets) {
        $used = $sheet.UsedRange
        $matrix = $used.Formula
        if ($matrix -is [Array]) {
            for ($r = $matrix.GetLowerBound(0); $r -le $matrix.GetUpperBound(0); $r++) {
                for ($c = $matrix.GetLowerBound(1); $c -le $matrix.GetUpperBound(1); $c++) {
                    $formula = $matrix[$r, $c]
                    if ($formula -is [string] -and $formula.StartsWith('=')) {
                        $formulas.Add("$($sheet.Name):$($used.Row + $r - $matrix.GetLowerBound(0)):$($used.Column + $c - $matrix.GetLowerBound(1)):$formula")
                    }
                }
            }
        } elseif ($matrix -is [string] -and $matrix.StartsWith('=')) {
            $formulas.Add("$($sheet.Name):$($used.Row):$($used.Column):$matrix")
        }
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes(($formulas -join "`n"))))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

$excel = $null
$book = $null
try {
    $excel = New-Object -ComObject Excel.Application
    $excel.Visible = $false
    $excel.DisplayAlerts = $false
    $excel.EnableEvents = $false
    $excel.AskToUpdateLinks = $false
    $excel.AutomationSecurity = 3
    $book = $excel.Workbooks.Open($source, 0, $true, 5, '', '', $true, 1, '', $false, $false, 0, $false, $true, 0)
    $staff = $book.Worksheets.Item('STAFF')
    if ($staff.Range('A8').Value2 -cne $Employee) { throw 'Synthetic employee identity does not match STAFF row 8.' }
    $beforeStyle = @{}
    foreach ($target in $addresses) {
        if ($staff.Range($target).HasFormula -or ![string]::IsNullOrWhiteSpace([string]$staff.Range($target).Value2)) {
            throw "Occupied STAFF!$target conflicts with this leave request."
        }
        $beforeStyle[$target] = @($staff.Range($target).NumberFormat, $staff.Range($target).Style.Name, $staff.Range($target).Interior.Color, $staff.Range($target).Font.Color) -join '|'
    }
    $beforeFormula = Get-FormulaHash $book
    if ($beforeFormula -ne $proof.formulasSha256After) { throw 'Registered workbook formulas differ from the native Excel fixture proof.' }
    $beforeRules = $staff.Range('B8:NI8').FormatConditions.Count
    $book.Close($false)
    $book = $null

    [IO.File]::Copy($source, $destination, $false)
    if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash.ToLowerInvariant() -ne $sourceHash) {
        throw 'Disposable copy does not match the validated source; retained for investigation.'
    }
    $book = $excel.Workbooks.Open($destination, 0, $false, 5, '', '', $true, 1, '', $false, $false, 0, $false, $true, 0)
    $staff = $book.Worksheets.Item('STAFF')
    if ($book.ReadOnly -or $staff.Range('A8').Value2 -cne $Employee) { throw 'Disposable workbook changed or is locked.' }
    foreach ($target in $addresses) {
        if ($staff.Range($target).HasFormula -or ![string]::IsNullOrWhiteSpace([string]$staff.Range($target).Value2)) {
            throw 'Disposable workbook changed or is locked.'
        }
        $staff.Range($target).Value2 = $Code
    }
    $excel.CalculateFullRebuild()
    $deadline = [DateTime]::UtcNow.AddMinutes(2)
    while ($excel.CalculationState -ne 0 -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
    if ($excel.CalculationState -ne 0) { throw 'Excel calculation did not complete.' }
    if ((Get-FormulaHash $book) -ne $beforeFormula) { throw 'Formula text or addresses changed.' }
    $book.Save()
    if (!$book.Saved) { throw 'Excel did not save the recalculated workbook.' }
    $book.Close($false)
    $book = $null

    $book = $excel.Workbooks.Open($destination, 0, $true, 5, '', '', $true, 1, '', $false, $false, 0, $false, $true, 0)
    $staff = $book.Worksheets.Item('STAFF')
    foreach ($target in $addresses) {
        $afterStyle = @($staff.Range($target).NumberFormat, $staff.Range($target).Style.Name, $staff.Range($target).Interior.Color, $staff.Range($target).Font.Color) -join '|'
        if ($staff.Range($target).Value2 -cne $Code -or $afterStyle -ne $beforeStyle[$target]) {
            throw 'Reopened workbook failed value or style verification.'
        }
    }
    $afterFormula = Get-FormulaHash $book
    if ($afterFormula -ne $beforeFormula -or $staff.Range('B8:NI8').FormatConditions.Count -ne $beforeRules -or
        $book.HasVBProject -ne $true) { throw 'Reopened workbook failed formula, conditional-format or VBA-project verification.' }
    $balances = [ordered]@{}
    $formulaResults = [ordered]@{}
    foreach ($col in @('NJ', 'NK', 'NL', 'NM', 'NN', 'NO', 'NP', 'NQ', 'NR', 'NS', 'NT', 'NU', 'NV', 'NW', 'NX', 'NY')) {
        $cell = $staff.Range("$col`8")
        if (!$cell.HasFormula -or $null -eq $cell.Value2 -or $cell.Value2 -isnot [ValueType]) { throw "Excel calculation missing at $col`8." }
        $formulaResults["$col`8"] = [double]$cell.Value2
        if (@('NJ', 'NK', 'NW', 'NX', 'NY') -contains $col) { $balances[$col] = [double]$cell.Value2 }
    }
    $book.Close($false)
    $book = $null
    $sha256 = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash.ToLowerInvariant()
    $receipt = [ordered]@{ requestId = $RequestId; employee = $Employee; date = $dateList[0]; dates = $dateList; code = $Code; sourceSha256 = $sourceHash; sha256 = $sha256; cell = $address; cells = $addresses; balances = $balances;
        formulaSha256 = $afterFormula; formulasSha256Before = $beforeFormula; formulasSha256After = $afterFormula;
        excelVersion = [string]$excel.Version; calculationState = 0; formulaResults = $formulaResults }
    $receipt | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $receiptPath -Encoding UTF8
    [pscustomobject]@{ status = 'APPLIED'; cell = $address; cells = $addresses; dates = $dateList; sha256 = $sha256; balances = $balances } | ConvertTo-Json -Compress
} finally {
    if ($book) { try { $book.Close($false) } catch { Write-Warning 'Could not close disposable workbook.' } }
    if ($excel) { $excel.Quit() }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
    # Preserve incomplete copies without receipts for inspection; retries refuse to overwrite them.
}
