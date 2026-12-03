import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";

export const trackerFiles = {
  BASIC_ED: "2026 BASIC EDUCATION STAFF LEAVE TRACKER (1).xlsm",
  COLLEGE: "2026 COLLEGE LEAVE TRACKER (1).xlsm",
  NON_TEACHING: "2026 NON-TEACHING STAFF LEAVE TRACKER.xlsm",
};

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Inspect the package without opening Excel, executing VBA or reserializing XML.
export async function fingerprintWorkbook(bytes) {
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  for (const required of ["[Content_Types].xml", "xl/workbook.xml", "xl/vbaProject.bin"]) {
    if (!zip.file(required)) throw new Error(`Required XLSM part missing: ${required}`);
  }
  const parts = {};
  for (const name of Object.keys(zip.files).sort()) {
    const entry = zip.files[name];
    if (!entry.dir) parts[name] = digest(await entry.async("nodebuffer"));
  }
  return { sha256: digest(bytes), bytes: bytes.length, parts };
}

export function compareWorkbookParts(original, candidate) {
  return {
    removed: Object.keys(original.parts).filter((name) => !(name in candidate.parts)),
    added: Object.keys(candidate.parts).filter((name) => !(name in original.parts)),
    changed: Object.keys(original.parts).filter(
      (name) => name in candidate.parts && original.parts[name] !== candidate.parts[name],
    ),
  };
}

export function assertExactWorkbook(original, candidate) {
  if (original.sha256 !== candidate.sha256 || original.bytes !== candidate.bytes) {
    throw new Error("Workbook bytes differ from the preserved original.");
  }
  const differences = compareWorkbookParts(original, candidate);
  if (Object.values(differences).some((items) => items.length)) {
    throw new Error("Workbook package differs from its integrity manifest.");
  }
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

export async function privateWorkbookRoot() {
  const configured = process.env.ATTENDANCE_WORKBOOK_DIR;
  const local = process.env.LOCALAPPDATA;
  if (!configured && !local)
    throw new Error("Set ATTENDANCE_WORKBOOK_DIR to private storage outside the web root.");
  const requested = path.resolve(configured || path.join(local, "LOA", "attendance-workbooks"));
  const repository = await realpath(path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  // The repository is beneath Laragon's www; exclude that entire document root too.
  const forbidden = [repository, path.resolve("C:/laragon/www")];
  if (forbidden.some((root) => isWithin(root, requested)))
    throw new Error("Workbook storage must be outside the web root.");
  await mkdir(requested, { recursive: true, mode: 0o700 });
  const resolved = await realpath(requested);
  if (forbidden.some((root) => isWithin(root, resolved)))
    throw new Error("Workbook storage resolves inside the web root.");
  return resolved;
}

export async function importOriginals(sourceDirectory, destination) {
  // Exclusive creation prevents overwriting a previous master or working copy.
  for (const directory of ["masters", "working"]) {
    await mkdir(path.join(destination, directory), { recursive: true, mode: 0o700 });
  }
  const manifests = {};
  for (const [group, filename] of Object.entries(trackerFiles)) {
    const source = path.join(sourceDirectory, filename);
    const original = await fingerprintWorkbook(await readFile(source));
    for (const directory of ["masters", "working"]) {
      const target = path.join(destination, directory, filename);
      try {
        await copyFile(source, target, constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      assertExactWorkbook(original, await fingerprintWorkbook(await readFile(target)));
    }
    manifests[group] = { filename, ...original };
  }
  const manifestPath = path.join(destination, "originals.json");
  const manifest = { version: 1, workbooks: manifests };
  try {
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const existing = JSON.parse(await readFile(manifestPath, "utf8"));
    for (const group of Object.keys(trackerFiles))
      assertExactWorkbook(existing.workbooks[group], manifests[group]);
  }
  return manifest;
}

export async function verifyOriginals(destination) {
  const manifest = JSON.parse(await readFile(path.join(destination, "originals.json"), "utf8"));
  for (const [group, filename] of Object.entries(trackerFiles)) {
    const original = manifest.workbooks[group];
    if (original.filename !== filename)
      throw new Error(`Unexpected manifest filename for ${group}.`);
    for (const directory of ["masters", "working"]) {
      assertExactWorkbook(
        original,
        await fingerprintWorkbook(await readFile(path.join(destination, directory, filename))),
      );
    }
  }
  return manifest;
}

export async function relocatePublicWorkbooks(
  publicDirectory = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "public",
    "DOCUMENTS EXCEL TEMPLATE",
  ),
  destination,
) {
  const root = destination ?? (await privateWorkbookRoot());
  const manifest = await verifyOriginals(root);
  const entries = await readdir(publicDirectory);
  if (entries.some((name) => /^~\$.*\.xlsm$/i.test(name))) {
    throw new Error("Excel has an open public workbook; save and close it before relocation.");
  }
  if (
    process.platform === "win32" &&
    /\bEXCEL\.EXE\b/i.test(
      execFileSync("tasklist", ["/FI", "IMAGENAME eq EXCEL.EXE"], { encoding: "utf8" }),
    )
  ) {
    throw new Error("Excel is running; save and close it before relocation.");
  }
  const filenames = entries.filter((name) => /\.xlsm$/i.test(name));
  if (filenames.length !== 3)
    throw new Error("Expected exactly three public XLSM originals; no files were removed.");
  const books = [];
  for (const filename of filenames) {
    const publicPath = path.join(publicDirectory, filename);
    const fingerprint = await fingerprintWorkbook(await readFile(publicPath));
    const group = Object.entries(trackerFiles).find(
      ([, expected]) =>
        filename === expected ||
        (expected.includes(" (1).xlsm") && filename === expected.replace(" (1).xlsm", ".xlsm")),
    )?.[0];
    if (!group) throw new Error(`Unrecognized public workbook filename: ${filename}`);
    if (books.some((book) => book.group === group))
      throw new Error("Two public files match one classification.");
    books.push({
      group,
      filename,
      publicPath,
      fingerprint,
      protectedSha256: manifest.workbooks[group].sha256,
    });
  }
  const backupDirectory = path.join(root, `public-relocation-${randomUUID()}`);
  const operationalDirectory = path.join(root, "operational");
  await mkdir(backupDirectory, { mode: 0o700 });
  await mkdir(operationalDirectory, { recursive: true, mode: 0o700 });
  for (const book of books) {
    const backup = path.join(backupDirectory, book.filename);
    const operational = path.join(operationalDirectory, book.filename);
    await copyFile(book.publicPath, backup, constants.COPYFILE_EXCL);
    try {
      await copyFile(book.publicPath, operational, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    for (const file of [backup, operational]) {
      assertExactWorkbook(book.fingerprint, await fingerprintWorkbook(await readFile(file)));
    }
  }
  await verifyOriginals(root);
  for (const book of books) {
    assertExactWorkbook(
      book.fingerprint,
      await fingerprintWorkbook(await readFile(book.publicPath)),
    );
  }
  // All three originals, private backups, protected masters/working files and operational copies agree.
  for (const book of books) await unlink(book.publicPath);
  return {
    root,
    backupDirectory,
    operationalDirectory,
    files: books.map(({ group, filename, fingerprint, protectedSha256 }) => ({
      group,
      filename,
      sha256: fingerprint.sha256,
      protectedSha256,
    })),
  };
}

async function main() {
  const [action, source] = process.argv.slice(2);
  if (
    !["import", "verify", "relocate-public"].includes(action) ||
    (action === "import" && !source)
  ) {
    throw new Error(
      "Usage: node scripts/attendance-workbooks.mjs import <source-directory> | verify | relocate-public",
    );
  }
  if (action === "relocate-public") {
    console.log(JSON.stringify(await relocatePublicWorkbooks(), null, 2));
    return;
  }
  const root = await privateWorkbookRoot();
  const manifest =
    action === "import"
      ? await importOriginals(path.resolve(source), root)
      : await verifyOriginals(root);
  console.log(`Verified untouched master and working copies in ${root}`);
  for (const [group, book] of Object.entries(manifest.workbooks)) {
    console.log(`${group}: ${book.sha256} (${Object.keys(book.parts).length} package parts)`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
