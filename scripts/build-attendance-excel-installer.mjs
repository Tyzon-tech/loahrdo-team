import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const cscPath = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
const zipPath = path.join(root, "public", "downloads", "LOA-Excel-Connector.zip");
const sourcePath = path.join(root, "scripts", "installer", "LoaExcelConnectorSetup.cs");
const outputPath = path.join(root, "public", "downloads", "LOA-Excel-Connector-Setup.exe");
const checksumPath = `${outputPath}.sha256`;

async function signFile(filePath, signConfig) {
  const signArgs = ["sign", "/fd", "SHA256", "/tr", signConfig.timestampUrl, "/td", "SHA256"];
  if (signConfig.thumbprint) {
    signArgs.push("/sha1", signConfig.thumbprint);
  } else if (signConfig.pfx) {
    signArgs.push("/f", signConfig.pfx);
    if (signConfig.pfxPassword) {
      signArgs.push("/p", signConfig.pfxPassword);
    }
  }
  signArgs.push(filePath);
  await exec(signConfig.signTool, signArgs);
}

async function main() {
  if (process.platform !== "win32") {
    throw new Error("Building the Windows .exe installer requires Windows.");
  }
  await access(cscPath);

  const signThumbprint = process.env["LOA_SIGN_THUMBPRINT"]?.trim() || "";
  const signPfx = process.env["LOA_SIGN_PFX"]?.trim() || "";
  const signConfig =
    signThumbprint || signPfx
      ? {
          thumbprint: signThumbprint,
          pfx: signPfx,
          pfxPassword: process.env["LOA_SIGN_PFX_PASSWORD"] || "",
          signTool: process.env["LOA_SIGNTOOL_PATH"]?.trim() || "signtool.exe",
          timestampUrl:
            process.env["LOA_SIGN_TIMESTAMP_URL"]?.trim() || "http://timestamp.digicert.com",
        }
      : null;

  // Optional permanent institutional HTTPS origin; defaults to dynamic origin from signed browser tickets.
  const connectorOrigin = process.env["LOA_CONNECTOR_ORIGIN"]?.trim() || "";
  const packageArgs = [path.join(root, "scripts", "package-attendance-excel-connector.mjs")];
  if (connectorOrigin) {
    await rm(zipPath, { force: true });
    packageArgs.push(connectorOrigin, zipPath);
  }
  await exec(process.execPath, packageArgs);
  await mkdir(path.dirname(outputPath), { recursive: true });

  await exec(cscPath, [
    "/nologo",
    "/target:winexe",
    "/optimize+",
    `/out:${outputPath}`,
    `/resource:${zipPath},LOA-Excel-Connector.zip`,
    "/reference:System.dll",
    "/reference:System.Drawing.dll",
    "/reference:System.Windows.Forms.dll",
    "/reference:System.IO.Compression.dll",
    "/reference:System.IO.Compression.FileSystem.dll",
    sourcePath,
  ]);

  if (signConfig) {
    await signFile(outputPath, signConfig);
    console.log(`Signed installer: ${outputPath}`);
  }

  const exeBytes = await readFile(outputPath);
  const sha256 = createHash("sha256").update(exeBytes).digest("hex");
  await writeFile(checksumPath, `${sha256}  LOA-Excel-Connector-Setup.exe\n`, "utf8");

  console.log(`Built single-file installer: ${outputPath} (${exeBytes.length} bytes)`);
  console.log(`SHA-256: ${sha256}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
