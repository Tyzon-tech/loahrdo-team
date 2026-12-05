import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { prepareWorkbookSyncPlan } from "@/lib/attendance-workbook-sync";
import { extractAttendanceWorkbook } from "@/server/attendance-workbook-extract";

const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

async function workbook(
  options: {
    code?: string;
    impossibleCode?: string;
    missingBalance?: boolean;
    usedBl?: number;
  } = {},
) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", "<Types/>");
  zip.file("xl/vbaProject.bin", Buffer.from([9, 8, 7]));
  zip.file(
    "xl/workbook.xml",
    `<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="STAFF" r:id="s1"/></sheets></workbook>`,
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="s1" Target="worksheets/sheet1.xml"/></Relationships>',
  );
  zip.file("xl/sharedStrings.xml", `<sst xmlns="${ns}"><si><r><t>DOE, JANE</t></r></si></sst>`);
  const flags = Array.from({ length: 372 }, (_, i) => {
    let n = i + 2;
    let col = "";
    while (n) {
      const digit = (n - 1) % 26;
      col = String.fromCharCode(65 + digit) + col;
      n = Math.floor((n - 1) / 26);
    }
    return `<c r="${col}3" t="b"><f>WORKDAY()</f><v>1</v></c>`;
  }).join("");
  const breakup = [
    "NJ",
    "NK",
    "NL",
    "NM",
    "NN",
    "NO",
    "NP",
    "NQ",
    "NR",
    "NS",
    "NT",
    "NU",
    "NV",
    "NW",
    "NX",
    "NY",
  ]
    .filter((col) => !(options.missingBalance && col === "NX"))
    .map(
      (col) =>
        `<c r="${col}8"><f>SAVED_EXCEL_FORMULA()</f><v>${col === "NW" ? "4.5" : col === "NP" ? String(options.usedBl ?? 0) : "2"}</v></c>`,
    )
    .join("");
  zip.file(
    "xl/worksheets/sheet1.xml",
    `<worksheet xmlns="${ns}"><sheetData>
    <row r="1"><c r="A1"><v>6</v></c></row><row r="2"><c r="A2"><v>2026</v></c></row>
    <row r="3"><c r="A3"><v>4</v></c>${flags}</row>
    <row r="8"><c r="A8" t="s"><v>0</v></c>${options.code ? `<c r="B8" t="inlineStr"><is><t>${options.code}</t></is></c>` : ""}${options.impossibleCode ? `<c r="AF8" t="inlineStr"><is><t>${options.impossibleCode}</t></is></c>` : ""}${breakup}</row>
  </sheetData></worksheet>`,
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

function input(bytes: Buffer) {
  return {
    group: "NON_TEACHING" as const,
    version: createHash("sha256").update(bytes).digest("hex"),
    capturedAt: "2026-12-03T00:00:00.000Z",
  };
}

describe("Excel record extraction from immutable XLSM bytes", () => {
  it("reads original calculated totals and detects additions, corrections, and removals without computing balances", async () => {
    const [emptyBytes, addedBytes, correctedBytes] = await Promise.all([
      workbook(),
      workbook({ code: "S" }),
      workbook({ code: "HV" }),
    ]);
    const [empty, added, corrected] = await Promise.all([
      extractAttendanceWorkbook(emptyBytes, input(emptyBytes)),
      extractAttendanceWorkbook(addedBytes, input(addedBytes)),
      extractAttendanceWorkbook(correctedBytes, input(correctedBytes)),
    ]);
    expect(added.issues).toEqual([]);
    expect(added.snapshot.employees[0]).toMatchObject({
      sheetRowNumber: 8,
      balances: { leavesThisYear: 2, remainingEl: 4.5, remainingBl: 1 },
      incidents: [{ date: "2026-06-01", code: "S", creditedDays: 1 }],
    });
    const usedBlBytes = await workbook({ code: "B", usedBl: 1 });
    const usedBlExtracted = await extractAttendanceWorkbook(usedBlBytes, input(usedBlBytes));
    expect(usedBlExtracted.snapshot.employees[0]?.balances.remainingBl).toBe(0);
    const plan = prepareWorkbookSyncPlan({
      operationId: randomUUID(),
      actorId: null,
      expectedTargetVersion: empty.snapshot.version,
      currentTargetVersion: empty.snapshot.version,
      baseline: empty.snapshot,
      current: empty.snapshot,
      incoming: added.snapshot,
      profiles: [
        {
          group: "NON_TEACHING",
          profileId: randomUUID(),
          sheetRowNumber: 8,
          normalizedFullName: "DOE, JANE",
        },
      ],
    });
    expect(plan.status).toBe("BLOCKED");
    expect(plan.blockers).toEqual(
      expect.arrayContaining([
        "HR_CALENDAR_VALIDATION_REQUIRED",
        "ATTENDANCE_SOURCE_ARBITRATION_REQUIRED",
      ]),
    );
    expect(plan.changes.map((change) => change.key)).toContain("incident:8:2026-06-01:code");
    const correction = prepareWorkbookSyncPlan({
      operationId: randomUUID(),
      actorId: null,
      expectedTargetVersion: added.snapshot.version,
      currentTargetVersion: added.snapshot.version,
      baseline: added.snapshot,
      current: added.snapshot,
      incoming: corrected.snapshot,
      profiles: [
        {
          group: "NON_TEACHING",
          profileId: randomUUID(),
          sheetRowNumber: 8,
          normalizedFullName: "DOE, JANE",
        },
      ],
    });
    expect(correction.changes.find((change) => change.key.endsWith(":code"))?.after).toBe("HV");
    const removal = prepareWorkbookSyncPlan({
      operationId: randomUUID(),
      actorId: null,
      expectedTargetVersion: corrected.snapshot.version,
      currentTargetVersion: corrected.snapshot.version,
      baseline: corrected.snapshot,
      current: corrected.snapshot,
      incoming: empty.snapshot,
      profiles: [
        {
          group: "NON_TEACHING",
          profileId: randomUUID(),
          sheetRowNumber: 8,
          normalizedFullName: "DOE, JANE",
        },
      ],
    });
    expect(removal.changes.find((change) => change.key.endsWith(":code"))?.after).toBeUndefined();
  });

  it("blocks invalid dates, unsupported codes, missing Excel result caches, and mismatched bytes", async () => {
    const bytes = await workbook({ code: "UNKNOWN", impossibleCode: "E", missingBalance: true });
    const result = await extractAttendanceWorkbook(bytes, input(bytes));
    expect(result.rowsSeen).toBe(1);
    expect(result.snapshot.employees).toHaveLength(0);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ cell: "B8", reason: "Attendance or leave code is unsupported." }),
        expect.objectContaining({
          cell: "AF8",
          reason: "Code appears in a nonexistent calendar day.",
        }),
        expect.objectContaining({
          cell: "NX8",
          reason: "Calculated leave result is missing or invalid.",
        }),
      ]),
    );
    await expect(
      extractAttendanceWorkbook(bytes, { ...input(bytes), version: "a".repeat(64) }),
    ).rejects.toThrow("registered version");
  });
});

const isolated = process.env["LOA_PHASE5_ISOLATED_XLSM"];
it.skipIf(!isolated)(
  "inspects a disposable Excel-saved workbook without writing to it",
  async () => {
    const bytes = await readFile(isolated!);
    const result = await extractAttendanceWorkbook(bytes, input(bytes));
    expect(result.rowsSeen).toBeGreaterThan(0);
    expect(result.issues.length).toBeGreaterThan(0); // Historical impossible dates/cache gaps must remain review blockers.
  },
);

const acceptanceRoot = process.env["LOA_PHASE5_ACCEPTANCE_ROOT"];
it.skipIf(!acceptanceRoot)(
  "checks all three isolated classification copies without changing their bytes",
  async () => {
    const cycle = "d2a134fe-d596-4964-afba-00ec330653c4";
    const versions = [
      ["BASIC_ED", "9a629b13-4016-4926-87a0-cc26c46ccdf8", "1e035b14-d375-4c35-be38-8eeccafd553c"],
      ["COLLEGE", "d7e8f742-4405-42ea-ad3f-878fa39737ff", "48c4b28a-67c0-459e-bc6f-d43dbc41e4b6"],
      [
        "NON_TEACHING",
        "3fd4590d-18c3-42a4-b748-0f2779b2a63d",
        "98d729de-b3a8-4d17-8170-07f48f1f1862",
      ],
    ] as const;
    for (const [group, workbookId, versionId] of versions) {
      const filename = `${acceptanceRoot}\\workbooks\\registered\\${cycle}\\${workbookId}\\${versionId}.xlsm`;
      const bytes = await readFile(filename);
      const result = await extractAttendanceWorkbook(bytes, { ...input(bytes), group });
      expect(result.rowsSeen).toBeGreaterThan(0);
      expect(result.snapshot.employees.length).toBeGreaterThan(0);
      expect(result.issues.length).toBeGreaterThan(0);
      expect(await readFile(filename)).toEqual(bytes);
    }
  },
);
