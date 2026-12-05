param(
  [Parameter(Mandatory=$true)][string]$Target,
  [Parameter(Mandatory=$true)][string]$Incoming,
  [Parameter(Mandatory=$true)][string]$Recovery,
  [Parameter(Mandatory=$true)][string]$ExpectedSha256,
  [Parameter(Mandatory=$true)][string]$RemoteSha256
)
$ErrorActionPreference = 'Stop'
if ($ExpectedSha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Invalid expected workbook hash.' }
if ($RemoteSha256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Invalid remote workbook hash.' }
if ([IntPtr]::Size -ne 8) { throw 'Exclusive replacement requires 64-bit Windows PowerShell.' }
if (([IO.Path]::GetFullPath($Incoming)) -eq ([IO.Path]::GetFullPath($Target))) { throw 'Incoming and target must differ.' }
if ([IO.Path]::GetPathRoot($Incoming) -ne [IO.Path]::GetPathRoot($Target)) { throw 'Incoming workbook must be on the target volume.' }
if ((Get-FileHash -LiteralPath $Recovery -Algorithm SHA256).Hash -ne $ExpectedSha256) { throw 'Recovery copy does not match the original.' }
$fullTarget = [IO.Path]::GetFullPath($Target)
try {
  $excelApp = [Runtime.InteropServices.Marshal]::GetActiveObject('Excel.Application')
  foreach ($openBook in $excelApp.Workbooks) {
    if ([IO.Path]::GetFullPath($openBook.FullName) -ieq $fullTarget) {
      throw 'Workbook is open or cannot be locked: close this workbook in Excel before updating.'
    }
  }
} catch [System.Runtime.InteropServices.COMException] {
  # No active Excel automation instance; Win32 exclusive lock below still guards the file.
}

Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class AttendanceWorkbookLock {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass, IntPtr info, uint size);
  public static void MoveWhileExclusive(string source, string target, string expected) {
    using (var handle = CreateFile(source, 0x80010000, 0, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
      if (handle.IsInvalid) throw new IOException("Workbook is open or cannot be locked: " + Marshal.GetLastWin32Error());
      using (var stream = new FileStream(handle, FileAccess.Read)) {
        using (var sha = System.Security.Cryptography.SHA256.Create()) {
          var actual = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
          if (!actual.Equals(expected, StringComparison.OrdinalIgnoreCase)) throw new IOException("Workbook changed before exclusive lock.");
        }
        // FILE_RENAME_INFO: BOOL ReplaceIfExists; HANDLE RootDirectory; DWORD FileNameLength; WCHAR FileName[].
        var name = System.Text.Encoding.Unicode.GetBytes(target);
        var info = Marshal.AllocHGlobal(24 + name.Length);
        try {
          for (int i = 0; i < 24 + name.Length; i++) Marshal.WriteByte(info, i, 0);
          Marshal.WriteInt32(info, 16, name.Length);
          Marshal.Copy(name, 0, IntPtr.Add(info, 20), name.Length);
          if (!SetFileInformationByHandle(handle, 3, info, (uint)(24 + name.Length)))
            throw new IOException("Exclusive workbook rename failed: " + Marshal.GetLastWin32Error());
        } finally { Marshal.FreeHGlobal(info); }
      }
    }
  }
}
'@
$backup = Join-Path (Split-Path -Parent $Target) ('.' + [guid]::NewGuid().ToString() + '.recovery.xlsm')
[AttendanceWorkbookLock]::MoveWhileExclusive($Target, $backup, $ExpectedSha256)
for ($attempt = 0; $attempt -lt 20 -and -not (Test-Path -LiteralPath $backup); $attempt++) { Start-Sleep -Milliseconds 50 }
if (-not (Test-Path -LiteralPath $backup -PathType Leaf) -or (Test-Path -LiteralPath $Target)) { throw "Exclusive rename did not park the original at $backup; update deferred." }
try {
  # No overwrite: if Excel or another process created a new target, retain both files for review.
  [IO.File]::Move($Incoming, $Target)
} catch {
  if (-not (Test-Path -LiteralPath $Target)) {
    try { [IO.File]::Move($backup, $Target) } catch { Write-Error "Original remains at $backup; restore it manually. $_" }
  }
  throw
}
if ((Get-FileHash -LiteralPath $Target -Algorithm SHA256).Hash -ne $RemoteSha256) { throw "Installed workbook changed; original remains at $backup." }
Remove-Item -LiteralPath $backup -Force
