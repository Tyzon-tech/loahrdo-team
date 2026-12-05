import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import JSZip from "jszip";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));

test("standalone installer needs no origin, source tree, database, or Office trust changes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "loa-package-test-"));
  try {
    const target = path.join(dir, "connector.zip");
    await exec(process.execPath, [
      path.join(root, "scripts/package-attendance-excel-connector.mjs"),
      target,
    ]);
    const zip = await JSZip.loadAsync(await readFile(target));
    assert.equal(zip.file("scripts/connector-origin.txt"), null);
    for (const entry of Object.values(zip.files).filter((entry) => !entry.dir)) {
      assert.match(
        entry.name,
        /^(scripts\/(attendance-[\w-]+\.(mjs|ps1)|connector-version\.txt$)|node_modules\/jszip\/|READ ME\.txt$|(?:Install|Uninstall) LOA Excel Connector\.cmd$)/,
      );
      if (entry.name.startsWith("scripts/")) {
        assert.deepEqual(
          await entry.async("nodebuffer"),
          await readFile(path.join(root, entry.name)),
        );
      }
    }
    const startup = await zip
      .file("scripts/attendance-workbook-desktop-startup.ps1")
      .async("string");
    assert.match(startup, /New-ScheduledTaskTrigger -AtLogOn -User/);
    assert.match(startup, /Assert-ConnectorTicket/);
    assert.match(startup, /Write-Host 'Downloading required runtime/);
    assert.doesNotMatch(
      startup,
      /function Register-LoaExcelTrustedLocation|\sRegister-LoaExcelTrustedLocation\s/,
    );
    assert.doesNotMatch(
      startup,
      /New-ItemProperty[^\n]*(?:VBAWarnings|AllowSubfolders|DisableHyperlinkWarning)/,
    );
    assert.doesNotMatch(startup, /laragon/i);
    await assert.rejects(
      exec(process.execPath, [
        path.join(root, "scripts/package-attendance-excel-connector.mjs"),
        "http://remote.example",
        path.join(dir, "bad.zip"),
      ]),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  "first-time runtime installation returns only its executable path",
  { skip: process.platform !== "win32" },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "loa-runtime-test-"));
    try {
      const ps = `
      $ErrorActionPreference = 'Stop'
      $workstationRoot = $env:LOA_TEST_ROOT
      $tokens = $null; $errors = $null
      $ast = [Management.Automation.Language.Parser]::ParseFile($env:LOA_TEST_SCRIPT, [ref]$tokens, [ref]$errors)
      if ($errors.Count) { throw 'PowerShell parse failed' }
      $function = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Install-LoaPortableNode' }, $true)
      Invoke-Expression $function.Extent.Text
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $archivePath = Join-Path $workstationRoot 'mock.zip'
      $archive = [IO.Compression.ZipFile]::Open($archivePath, 'Create')
      $arch = if ([Environment]::Is64BitOperatingSystem) { 'win-x64' } else { 'win-x86' }
      $entry = $archive.CreateEntry("node-v22.14.0-$arch/node.exe")
      $writer = [IO.StreamWriter]::new($entry.Open()); $writer.Write('test-runtime'); $writer.Dispose(); $archive.Dispose()
      function Invoke-WebRequest {
        param($Uri, $OutFile, [switch]$UseBasicParsing, $TimeoutSec, $ErrorAction)
        if ($OutFile) { Copy-Item -LiteralPath $archivePath -Destination $OutFile }
        else { @{Content = ((Get-FileHash $archivePath -Algorithm SHA256).Hash + "  node-v22.14.0-$arch.zip") } }
      }
      $result = @(Install-LoaPortableNode)
      if ($result.Count -ne 1 -or $result[0] -ne (Join-Path $workstationRoot 'runtime\\node.exe')) { throw 'Runtime path contaminated with status output' }
      if ((Get-Content -LiteralPath $result[0] -Raw) -ne 'test-runtime') { throw 'Runtime extraction failed' }
    `;
      await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
        env: {
          ...process.env,
          LOA_TEST_ROOT: dir,
          LOA_TEST_SCRIPT: path.join(root, "scripts/attendance-workbook-desktop-startup.ps1"),
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
