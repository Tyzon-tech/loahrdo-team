import { readFile, writeFile } from "node:fs/promises";
import JSZip from "jszip";

const [rawOrigin, output] = process.argv.slice(2);
if (!rawOrigin || !output) {
  throw new Error(
    "Usage: node scripts/package-attendance-excel-connector.mjs <app-origin> <output.zip>",
  );
}
const url = new URL(rawOrigin);
if (
  (url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) ||
  url.username ||
  url.password ||
  url.pathname !== "/" ||
  url.search ||
  url.hash
) {
  throw new Error("Use the institutional HTTPS origin. HTTP is available for loopback acceptance.");
}

const zip = new JSZip();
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
zip.file("scripts/connector-origin.txt", url.origin);
zip.file(
  "Install LOA Excel Connector.cmd",
  [
    "@echo off",
    'powershell.exe -NoProfile -File "%~dp0scripts\\attendance-workbook-desktop-startup.ps1" -InstallWorkstation',
    "pause",
  ].join("\r\n"),
);
zip.file(
  "Uninstall LOA Excel Connector.cmd",
  [
    "@echo off",
    'powershell.exe -NoProfile -File "%LOCALAPPDATA%\\LOA\\excel-connector\\app\\scripts\\attendance-workbook-desktop-startup.ps1" -UninstallWorkstation',
    "pause",
  ].join("\r\n"),
);
const jszip = new URL("../node_modules/jszip/", import.meta.url);
zip.file("node_modules/jszip/package.json", JSON.stringify({ main: "dist/jszip.min.js" }));
zip.file(
  "node_modules/jszip/dist/jszip.min.js",
  await readFile(new URL("dist/jszip.min.js", jszip)),
);
zip.file("node_modules/jszip/LICENSE.markdown", await readFile(new URL("LICENSE.markdown", jszip)));
await writeFile(output, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }), {
  flag: "wx",
});
