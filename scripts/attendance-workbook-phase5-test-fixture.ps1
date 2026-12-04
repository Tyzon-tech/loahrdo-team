param(
    [Parameter(Mandatory = $true)]
    [string]$AcceptanceRoot,
    [Parameter(Mandatory = $true)]
    [string]$SourceWorkbook,
    [Parameter(Mandatory = $true)]
    [string]$ExpectedSourceSha256
)

$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($AcceptanceRoot)
$workbooks = [IO.Path]::GetFullPath((Join-Path $root 'workbooks'))
$registered = [IO.Path]::GetFullPath((Join-Path $workbooks 'registered'))
$source = [IO.Path]::GetFullPath($SourceWorkbook)
$output = [IO.Path]::GetFullPath((Join-Path $root 'phase5-test/fixtures'))
$statePath = Join-Path $root 'isolated-db.json'

if (!(Test-Path -LiteralPath $statePath)) { throw 'Isolated database identity file is required.' }
$state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
if ($state.database -ne 'loa_attendance_test_ac0836fd7f4cd77d') {
    throw 'Refusing to prepare test data outside the approved isolated database.'
}
if ($source -notlike ($registered + '\*') -or $source -notmatch '\.xlsm$') {
    throw 'Source workbook must be an isolated registered XLSM copy.'
}
if ((Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant() -ne $ExpectedSourceSha256.ToLowerInvariant()) {
    throw 'Isolated source workbook hash does not match the registered version.'
}

$null = New-Item -ItemType Directory -Path $output -Force
$names = @('records-v1.xlsm', 'records-v2.xlsm', 'records-v3.xlsm', 'records-invalid.xlsm')
foreach ($name in $names) {
    if (Test-Path -LiteralPath (Join-Path $output $name)) {
        throw "Refusing to overwrite an existing test fixture: $name"
    }
}

function Get-WorkbookFormulaHash($Workbook) {
    $formulas = [Collections.Generic.List[string]]::new()
    for ($sheetIndex = 1; $sheetIndex -le $Workbook.Worksheets.Count; $sheetIndex++) {
        $sheet = $Workbook.Worksheets.Item($sheetIndex)
        $used = $sheet.UsedRange
        $matrix = $used.Formula
        $startRow = [int]$used.Row
        $startColumn = [int]$used.Column
        if ($matrix -is [Array]) {
            $lowerRow = $matrix.GetLowerBound(0)
            $upperRow = $matrix.GetUpperBound(0)
            $lowerColumn = $matrix.GetLowerBound(1)
            $upperColumn = $matrix.GetUpperBound(1)
            for ($rowIndex = $lowerRow; $rowIndex -le $upperRow; $rowIndex++) {
                for ($columnIndex = $lowerColumn; $columnIndex -le $upperColumn; $columnIndex++) {
                    $formula = $matrix[$rowIndex, $columnIndex]
                    if ($formula -is [string] -and $formula.StartsWith('=')) {
                        $formulas.Add("$($sheet.Name):$($startRow + $rowIndex - $lowerRow):$($startColumn + $columnIndex - $lowerColumn):$formula")
                    }
                }
            }
        } elseif ($matrix -is [string] -and $matrix.StartsWith('=')) {
            $formulas.Add("$($sheet.Name):$startRow`:$startColumn`:$matrix")
        }
    }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($formulas -join "`n"))
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Clear-Constants($Range) {
    $constants = $null
    try {
        $constants = $Range.SpecialCells(2)
        $constants.ClearContents()
    } catch {
        if ($_.Exception.Message -notmatch 'No cells were found') { throw }
    }
}

$excel = $null
$workbook = $null
$staff = $null
$proofs = [Collections.Generic.List[object]]::new()
try {
    $excel = New-Object -ComObject Excel.Application
    $excel.Visible = $false
    $excel.DisplayAlerts = $false
    $excel.EnableEvents = $false
    $excel.AskToUpdateLinks = $false
    $excel.AutomationSecurity = 3
    $previous = $source
    foreach ($fixture in @(
        @{ Name = 'records-v1.xlsm'; Initialize = $true; Change = $false; Remove = $false; Invalid = $false },
        @{ Name = 'records-v2.xlsm'; Initialize = $false; Change = $true; Remove = $false; Invalid = $false },
        @{ Name = 'records-v3.xlsm'; Initialize = $false; Change = $false; Remove = $true; Invalid = $false },
        @{ Name = 'records-invalid.xlsm'; Initialize = $false; Change = $false; Remove = $false; Invalid = $true }
    )) {
        $destination = Join-Path $output $fixture.Name
        Copy-Item -LiteralPath $previous -Destination $destination
        $workbook = $excel.Workbooks.Open($destination, 0, $false, 5, '', '', $true, 1, '', $false, $false, 0, $false, $true, 0)
        $staff = $workbook.Worksheets.Item('STAFF')
        $formulaHashBefore = Get-WorkbookFormulaHash $workbook
        if ($fixture.Initialize) {
            $used = $staff.UsedRange
            $lastRow = [int]$used.Row + [int]$used.Rows.Count - 1
            if ($lastRow -gt 8) { Clear-Constants $staff.Range("A9:NI$lastRow") }
            Clear-Constants $staff.Range('A8:NI8')
            $staff.Range('A8').Value2 = 'PHASE5TEST, EMPLOYEE'
            $staff.Range('B8').Value2 = 'V'
            $staff.Range('AG8').Value2 = 'S'
        }
        if ($fixture.Change) {
            $staff.Range('B8').Value2 = 'E'
            $staff.Range('AH8').Value2 = 'V'
        }
        if ($fixture.Remove) { $staff.Range('AG8').ClearContents() }
        if ($fixture.Invalid) { $staff.Range('AH8').Value2 = 'INVALID' }

        $excel.CalculateFullRebuild()
        $deadline = [DateTime]::UtcNow.AddMinutes(2)
        while ($excel.CalculationState -ne 0 -and [DateTime]::UtcNow -lt $deadline) {
            Start-Sleep -Milliseconds 100
        }
        if ($excel.CalculationState -ne 0) { throw 'Excel did not finish recalculating the isolated fixture.' }
        $workbook.Save()
        if (!$workbook.Saved) { throw 'Excel did not save the recalculated isolated fixture.' }

        $calculationState = [int]$excel.CalculationState
        $formulaHashAfter = Get-WorkbookFormulaHash $workbook
        if ($formulaHashBefore -ne $formulaHashAfter) {
            throw 'Excel formula text or addresses changed while preparing the disposable fixture.'
        }
        $calculated = [ordered]@{}
        foreach ($column in @('NJ','NK','NL','NM','NN','NO','NP','NQ','NR','NS','NT','NU','NV','NW','NX','NY')) {
            $cell = $staff.Range("$column`8")
            if (!$cell.HasFormula) { throw "Required saved calculation formula is missing at $column`8." }
            $number = 0.0
            if (![double]::TryParse([string]$cell.Value2, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$number)) {
                throw "Excel did not save a numeric calculated result at $column`8."
            }
            $calculated["$column`8"] = $number
        }
        $workbook.Close($false)
        $staff = $null
        $workbook = $null
        $hash = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash.ToLowerInvariant()
        $proof = [ordered]@{
            workbook = $fixture.Name
            sha256 = $hash
            excelVersion = [string]$excel.Version
            calculationState = $calculationState
            formulasSha256Before = $formulaHashBefore
            formulasSha256After = $formulaHashAfter
            formulaResults = $calculated
            dateMappingFixture = [ordered]@{ B8 = '2026-01-01'; AG8 = '2026-02-01'; AH8 = '2026-02-02'; BI8 = 'invalid day slot: 2026-02-29' }
            syntheticDateCells = [ordered]@{
                '2026-01-01' = 'B8'
                '2026-01-31' = 'AF8'
                '2026-02-01' = 'AG8'
                '2026-02-02' = 'AH8'
                '2026-02-03' = 'AI8'
                '2026-02-28' = 'BH8'
                '2026-03-01' = 'BL8'
            }
        }
        $proofPath = Join-Path $output ($fixture.Name + '.proof.json')
        $proof | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $proofPath -Encoding UTF8
        $proofs.Add($proof)

        $previous = $destination
    }
} finally {
    if ($workbook) {
        try { $workbook.Close($false) }
        catch { Write-Warning "Could not close the disposable workbook cleanly: $($_.Exception.Message)" }
    }
    if ($excel) {
        try { $excel.Quit() }
        catch { Write-Warning "Could not quit the disposable Excel instance cleanly: $($_.Exception.Message)" }
    }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
}

$proofs | ConvertTo-Json -Depth 6 -Compress
