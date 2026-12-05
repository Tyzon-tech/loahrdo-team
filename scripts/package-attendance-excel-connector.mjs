import { mkdir, readFile, writeFile } from "node:fs/promises";
import JSZip from "jszip";

const args = process.argv.slice(2);
const [rawOrigin, output] =
  args.length === 0
    ? [null, new URL("../public/downloads/LOA-Excel-Connector.zip", import.meta.url)]
    : args.length === 1
      ? [null, args[0]]
      : args;
if (!output || args.length > 2) {
  throw new Error(
    "Usage: node scripts/package-attendance-excel-connector.mjs [app-origin] <output.zip>",
  );
}
const url = rawOrigin ? new URL(rawOrigin) : null;
if (
  url &&
  ((url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash)
) {
  throw new Error("Use the institutional HTTPS origin. HTTP is available for loopback acceptance.");
}

const CONNECTOR_VERSION = (
  await readFile(new URL("connector-version.txt", import.meta.url), "utf8")
).trim();
const zip = new JSZip();
zip.file(
  "scripts/connector-version.txt",
  await readFile(new URL("connector-version.txt", import.meta.url)),
);
zip.file(
  "READ ME.txt",
  [
    `LOA Excel Connector v${CONNECTOR_VERSION} — Windows HR workstation setup`,
    "1. Extract this ZIP to a folder.",
    "2. Double-click Install LOA Excel Connector.cmd (or run with /silent for IT GPO/Intune deployment). Microsoft Excel Desktop is required.",
    "3. Return to the HTTPS Attendance Tracker website and click Authorize this workstation.",
    "4. Allow the browser to open LOA Excel Connector, then wait for Workstation authorized.",
    "Upgrading: re-run Install LOA Excel Connector.cmd; existing workstation authorization and pending workbook edits are preserved.",
    "Daily use: click Open in Microsoft Excel on the website and save normally in Excel.",
    "Keep the computer online until the website confirms the latest upload. Pending edits are retained if interrupted.",
    "The connector starts at Windows sign-in. No local database, Laragon, VS Code, or project source code is needed.",
    "A new website domain or browser may require authorization again; no reinstallation or token entry is needed.",
    "Windows or Office may request permission. IT should Authenticode-sign the .ps1 files with an institutional code-signing certificate if policy requires AllSigned.",
    "Do not disable Defender, SmartScreen, UAC, or Office protections. Employees viewing records or submitting leave do not need this connector.",
  ].join("\r\n"),
);
for (const file of [
  "attendance-workbook-desktop-startup.ps1",
  "attendance-workbook-desktop-launch.mjs",
  "attendance-workbook-desktop-sync.mjs",
  "attendance-excel-verify-identity.mjs",
  "attendance-workbook-locked-replace.ps1",
  "attendance-workbooks.mjs",
]) {
  zip.file(`scripts/${file}`, await readFile(new URL(file, import.meta.url)));
}
if (url) zip.file("scripts/connector-origin.txt", url.origin);
zip.file(
  "Install LOA Excel Connector.cmd",
  [
    "@echo off",
    "setlocal",
    "title LOA Excel Connector Setup",
    'if not exist "%~dp0scripts\\attendance-workbook-desktop-startup.ps1" (',
    "  echo.",
    "  echo Please extract LOA-Excel-Connector.zip first:",
    "  echo   1. Right-click LOA-Excel-Connector.zip and click Extract All.",
    "  echo   2. Open the extracted folder and double-click Install LOA Excel Connector.",
    "  echo.",
    '  if /I not "%~1"=="/silent" pause',
    "  exit /b 1",
    ")",
    'if /I "%~1"=="/silent" (',
    '  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\\attendance-workbook-desktop-startup.ps1" -InstallWorkstation -Silent',
    "  exit /b %ERRORLEVEL%",
    ")",
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\\attendance-workbook-desktop-startup.ps1" -InstallWorkstation',
    "pause",
  ].join("\r\n"),
);
zip.file(
  "Uninstall LOA Excel Connector.cmd",
  [
    "@echo off",
    "setlocal",
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%LOCALAPPDATA%\\LOA\\excel-connector\\app\\scripts\\attendance-workbook-desktop-startup.ps1" -UninstallWorkstation',
    'if /I not "%~1"=="/silent" pause',
  ].join("\r\n"),
);
const jszip = new URL("../node_modules/jszip/", import.meta.url);
zip.file("node_modules/jszip/package.json", JSON.stringify({ main: "dist/jszip.min.js" }));
zip.file(
  "node_modules/jszip/dist/jszip.min.js",
  await readFile(new URL("dist/jszip.min.js", jszip)),
);
zip.file("node_modules/jszip/LICENSE.markdown", await readFile(new URL("LICENSE.markdown", jszip)));
if (args.length === 0)
  await mkdir(new URL("../public/downloads/", import.meta.url), { recursive: true });
await writeFile(output, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }), {
  flag: args.length === 0 ? "w" : "wx",
});
