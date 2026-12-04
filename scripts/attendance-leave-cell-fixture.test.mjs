import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import JSZip from "jszip";

const root = process.env.LOA_PHASE6_ACCEPTANCE_ROOT;
const script = fileURLToPath(new URL("./attendance-leave-cell-fixture.ps1", import.meta.url));
const python = fileURLToPath(new URL("../.venv/Scripts/python.exe", import.meta.url));

test(
  "native Excel writes only the approved synthetic leave cell and reopens with verified credits",
  { skip: !root, timeout: 240_000 },
  async () => {
    const state = JSON.parse(await readFile(path.join(root, "isolated-db.json"), "utf8"));
    assert.equal(state.database, "loa_attendance_test_ac0836fd7f4cd77d");
    await access(python);
    const source = path.join(root, "phase5-test", "fixtures", "records-v1.xlsm");
    const sourceBytes = await readFile(source);
    const sourceHash = createHash("sha256").update(sourceBytes).digest("hex");
    const requestId = randomUUID();
    const args = [
      "-NoProfile",
      "-File",
      script,
      "-AcceptanceRoot",
      root,
      "-RequestId",
      requestId,
      "-Employee",
      "PHASE5TEST, EMPLOYEE",
      "-LeaveDate",
      "2026-02-02",
      "-Code",
      "V",
      "-ExpectedSourceSha256",
      sourceHash,
    ];
    const run = (parameters) =>
      execFileSync("powershell.exe", parameters, { encoding: "utf8", timeout: 210_000 }).trim();
    const result = JSON.parse(run(args));
    assert.equal(result.status, "APPLIED");
    assert.equal(result.cell, "AH8");
    assert.deepEqual(result.balances, { NJ: 0, NK: 3, NW: 6, NX: 4, NY: 3 });
    const destination = path.join(root, "phase6-test", `${requestId}.xlsm`);
    const saved = await readFile(destination);
    assert.equal(createHash("sha256").update(saved).digest("hex"), result.sha256);
    const receipt = JSON.parse(
      (await readFile(`${destination}.json`, "utf8")).replace(/^\uFEFF/, ""),
    );
    assert.equal(receipt.excelVersion, "16.0");
    assert.equal(receipt.calculationState, 0);
    assert.equal(receipt.formulasSha256Before, receipt.formulasSha256After);
    assert.equal(receipt.formulaSha256, receipt.formulasSha256After);
    assert.deepEqual(receipt.balances, result.balances);
    assert.equal(Object.keys(receipt.formulaResults).length, 16);
    assert.equal(receipt.formulaResults.NW8, 6);
    assert.equal(receipt.formulaResults.NY8, 3);
    assert.equal(JSON.parse(run(args)).status, "DUPLICATE");
    assert.equal(
      createHash("sha256")
        .update(await readFile(destination))
        .digest("hex"),
      result.sha256,
    );

    const occupiedId = randomUUID();
    assert.throws(
      () =>
        run(
          args.map((arg, index) =>
            arg === requestId
              ? occupiedId
              : index === args.indexOf("2026-02-02")
                ? "2026-01-01"
                : arg,
          ),
        ),
      /Occupied STAFF!B8/,
    );
    await assert.rejects(access(path.join(root, "phase6-test", `${occupiedId}.xlsm`)));
    assert.equal(
      createHash("sha256")
        .update(await readFile(source))
        .digest("hex"),
      sourceHash,
    );

    const multiId = randomUUID();
    const multiArgs = [
      "-NoProfile",
      "-File",
      script,
      "-AcceptanceRoot",
      root,
      "-RequestId",
      multiId,
      "-Employee",
      "PHASE5TEST, EMPLOYEE",
      "-LeaveDates",
      "2026-02-28,2026-03-01",
      "-Code",
      "V",
      "-ExpectedSourceSha256",
      sourceHash,
    ];
    const multi = JSON.parse(run(multiArgs));
    assert.equal(multi.status, "APPLIED");
    assert.deepEqual(multi.dates, ["2026-02-28", "2026-03-01"]);
    assert.deepEqual(multi.cells, ["BH8", "BL8"]);
    assert.deepEqual(multi.balances, { NJ: 0, NK: 4, NW: 6, NX: 4, NY: 2 });
    const multiReceipt = JSON.parse(
      (await readFile(path.join(root, "phase6-test", `${multiId}.xlsm.json`), "utf8")).replace(
        /^\uFEFF/,
        "",
      ),
    );
    assert.deepEqual(multiReceipt.dates, multi.dates);
    assert.deepEqual(multiReceipt.cells, multi.cells);
    assert.equal(multiReceipt.formulaResults.NK8, 4);
    assert.equal(multiReceipt.formulaResults.NY8, 2);

    const [before, after] = await Promise.all([
      JSZip.loadAsync(sourceBytes),
      JSZip.loadAsync(saved),
    ]);
    assert.deepEqual(Object.keys(after.files).sort(), Object.keys(before.files).sort());
    assert.ok(after.file("xl/vbaProject.bin"));
    const macros = (file) =>
      JSON.parse(
        execFileSync(
          python,
          [
            "-c",
            "import json,sys; from oletools.olevba import VBA_Parser; p=VBA_Parser(sys.argv[1]); print(json.dumps(sorted((name,code) for _,_,name,code in p.extract_macros()))); p.close()",
            file,
          ],
          { encoding: "utf8", timeout: 30_000 },
        ).trim(),
      );
    assert.deepEqual(macros(destination), macros(source));
  },
);
