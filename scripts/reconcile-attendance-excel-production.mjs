import { createHash, randomUUID } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import mysql from "mysql2/promise";
import { createServer } from "vite";

const args = new Set(process.argv.slice(2));
const apply = args.has("--apply");
const confirmed = args.has("--confirm-production");
const backupFlagIndex = process.argv.indexOf("--backup-verified");
const backupPath = backupFlagIndex >= 0 ? process.argv[backupFlagIndex + 1] : null;

if (apply && (!confirmed || !backupPath)) {
  console.error(
    "Refusing to write to production. Pass --apply --confirm-production --backup-verified <backup.sql> after explicit HR approval.",
  );
  process.exit(2);
}

const env = Object.fromEntries(
  (await readFile(".env", "utf8"))
    .split(/\r?\n/)
    .filter((line) => /^\w+=/.test(line))
    .map((line) => {
      const idx = line.indexOf("=");
      return [line.slice(0, idx), line.slice(idx + 1).replace(/^"|"$/g, "")];
    }),
);

if (apply && backupPath) {
  await access(backupPath);
}

const targetDb = process.env.DB_NAME || env.DB_NAME || "loa_vrtt";
const db = await mysql.createConnection({
  host: process.env.DB_HOST || env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT || env.DB_PORT || 3306),
  user: process.env.DB_USER || env.DB_USER,
  password: process.env.DB_PASSWORD ?? env.DB_PASSWORD,
  database: targetDb,
  dateStrings: true,
});

const root = path.resolve(
  env.ATTENDANCE_WORKBOOK_DIR ||
    path.join(process.env.LOCALAPPDATA || "", "LOA", "attendance-workbooks"),
);

const vite = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

try {
  const { extractAttendanceWorkbook } = await vite.ssrLoadModule(
    "/src/server/attendance-workbook-extract.ts",
  );
  const { reconcileEmployees } = await vite.ssrLoadModule(
    "/src/lib/attendance-employee-reconciliation.ts",
  );
  const { normalizeAttendanceName, sheetNameKey } = await vite.ssrLoadModule(
    "/src/lib/attendance.ts",
  );

  const [versions] = await db.query(
    `SELECT v.id,v.workbook_id,v.version_number,v.sha256,v.created_at,
            r.cycle_id,r.department_group AS g,c.cycle_type,c.starts_on,c.ends_on
     FROM attendance_workbook_versions v
     JOIN attendance_workbook_registry r ON r.id=v.workbook_id
     JOIN attendance_workbook_cycles c ON c.id=r.cycle_id
     ORDER BY c.starts_on DESC,v.version_number DESC`,
  );
  const [profiles] = await db.query(
    `SELECT id,department_group AS \`group\`,sheet_row_number AS \`row\`,
            full_name AS fullName,claimed_by_user_id AS claimedBy
     FROM hr_sheet_profiles WHERE is_active=1 ORDER BY department_group,sheet_row_number`,
  );

  const latest = new Map();
  for (const v of versions) {
    const file = path.join(root, "registered", v.cycle_id, v.workbook_id, `${v.id}.xlsm`);
    if (latest.has(v.g)) continue;
    try {
      await access(file);
      latest.set(v.g, { ...v, file });
    } catch {
      // skip missing file
    }
  }

  const excelRows = [];
  const validatedByKey = new Map();
  const extractedByGroup = new Map();
  for (const [group, v] of latest) {
    const bytes = await readFile(v.file);
    if (createHash("sha256").update(bytes).digest("hex") !== v.sha256) {
      throw new Error(`SHA-256 mismatch for registered ${group} v${v.version_number}`);
    }
    const extracted = await extractAttendanceWorkbook(bytes, {
      group,
      version: v.sha256,
      capturedAt: new Date(String(v.created_at).replace(" ", "T")).toISOString(),
    });
    extractedByGroup.set(group, { version: v, extracted });
    const badRows = new Set(extracted.issues.map((i) => i.row));
    for (const r of extracted.namedRows) {
      excelRows.push({
        group,
        workbookId: v.workbook_id,
        cycleId: v.cycle_id,
        versionId: v.id,
        row: r.row,
        fullName: r.fullName,
        validated: !badRows.has(r.row),
      });
    }
    for (const emp of extracted.snapshot.employees) {
      validatedByKey.set(`${group}:${emp.sheetRowNumber}`, emp);
    }
  }

  const items = reconcileEmployees(excelRows, profiles);
  const relabelToBasicEd = items.filter(
    (i) => i.status === "LEGACY_CLASSIFICATION" && i.excel && i.mysql,
  );
  const rowMoves = items.filter((i) => i.status === "ROW_CHANGED" && i.excel && i.mysql);
  const relabelIds = new Set(relabelToBasicEd.map((i) => i.mysql.id));
  const rowMoveIds = new Set(rowMoves.map((i) => i.mysql.id));
  const freedSlots = new Set([
    ...relabelToBasicEd.map((i) => `${i.mysql.group}:${i.mysql.row}`),
    ...rowMoves.map((i) => `${i.mysql.group}:${i.mysql.row}`),
  ]);
  const [inactiveProfiles] = await db.query(
    `SELECT id,department_group AS \`group\`,sheet_row_number AS \`row\`,full_name AS fullName
     FROM hr_sheet_profiles WHERE is_active=0`,
  );
  const occupiedUnmovedSlots = new Set([
    ...profiles
      .filter((p) => !relabelIds.has(p.id) && !rowMoveIds.has(p.id))
      .map((p) => `${p.group}:${p.row}`),
    ...inactiveProfiles.map((p) => `${p.group}:${p.row}`),
  ]);
  const createTargets = items.filter(
    (i) =>
      (i.status === "NEW_IN_EXCEL" ||
        (i.status === "ROW_CONFLICT" && freedSlots.has(`${i.excel.group}:${i.excel.row}`))) &&
      i.excel &&
      !occupiedUnmovedSlots.has(`${i.excel.group}:${i.excel.row}`) &&
      validatedByKey.has(`${i.excel.group}:${i.excel.row}`),
  );
  const createSlotSet = new Set(createTargets.map((c) => `${c.excel.group}:${c.excel.row}`));
  const heldForHr = items.filter(
    (i) =>
      i.status === "DUPLICATE_IDENTITY" ||
      i.status === "NEEDS_ROW_VALIDATION" ||
      i.status === "MISSING_FROM_EXCEL" ||
      ((i.status === "NEW_IN_EXCEL" || i.status === "ROW_CONFLICT") &&
        i.excel &&
        !createSlotSet.has(`${i.excel.group}:${i.excel.row}`)),
  );

  const summary = {
    mode: apply ? "APPLY" : "DRY_RUN",
    database: targetDb,
    relabelCount: relabelToBasicEd.length,
    rowMoveCount: rowMoves.length,
    rowMoves: rowMoves.map((m) => ({
      profileId: m.mysql.id,
      fullName: m.mysql.fullName,
      from: `${m.mysql.group}:${m.mysql.row}`,
      to: `${m.excel.group}:${m.excel.row}`,
    })),
    createValidatedCount: createTargets.length,
    createByGroup: {
      BASIC_ED: createTargets.filter((c) => c.excel.group === "BASIC_ED").length,
      COLLEGE: createTargets.filter((c) => c.excel.group === "COLLEGE").length,
      NON_TEACHING: createTargets.filter((c) => c.excel.group === "NON_TEACHING").length,
    },
    heldForHrCount: heldForHr.length,
    heldForHr: heldForHr.map((h) => ({
      status: h.status,
      excel: h.excel ? `${h.excel.group}:${h.excel.row} ${h.excel.fullName}` : null,
      mysql: h.mysql ? `${h.mysql.group}:${h.mysql.row} ${h.mysql.fullName}` : null,
    })),
  };

  if (!apply) {
    console.log(JSON.stringify(summary, null, 2));
    process.exit(0);
  }

  // Execute in one atomic transaction ONLY when --apply --confirm-production --backup-verified <path> is passed.
  await db.beginTransaction();
  try {
    // 1. Move legacy misclassified BASIC_ED rows off NON_TEACHING first so NON_TEACHING row slots free up cleanly.
    for (const item of relabelToBasicEd) {
      const emp = validatedByKey.get(`${item.excel.group}:${item.excel.row}`);
      await db.query(
        `UPDATE hr_sheet_profiles
         SET department_group=?,sheet_row_number=?,full_name=?,normalized_full_name=?,name_key=?,
             cycle_start=COALESCE(?,cycle_start),cycle_end=COALESCE(?,cycle_end),
             leaves_this_month=COALESCE(?,leaves_this_month),leaves_this_year=COALESCE(?,leaves_this_year),
             remaining_el=COALESCE(?,remaining_el),remaining_sl=COALESCE(?,remaining_sl),
             remaining_vl=COALESCE(?,remaining_vl),synced_at=CURRENT_TIMESTAMP(3)
         WHERE id=?`,
        [
          item.excel.group,
          item.excel.row,
          item.excel.fullName,
          normalizeAttendanceName(item.excel.fullName),
          sheetNameKey(item.excel.fullName),
          emp?.cycleStart ?? null,
          emp?.cycleEnd ?? null,
          emp?.balances.leavesThisMonth ?? null,
          emp?.balances.leavesThisYear ?? null,
          emp?.balances.remainingEl ?? null,
          emp?.balances.remainingSl ?? null,
          emp?.balances.remainingVl ?? null,
          item.mysql.id,
        ],
      );
    }

    // 2. Apply verified same-group row moves (e.g. claimed account moving to its actual Excel row).
    for (const item of rowMoves) {
      const emp = validatedByKey.get(`${item.excel.group}:${item.excel.row}`);
      await db.query(
        `UPDATE hr_sheet_profiles
         SET sheet_row_number=?,full_name=?,normalized_full_name=?,name_key=?,
             cycle_start=COALESCE(?,cycle_start),cycle_end=COALESCE(?,cycle_end),
             leaves_this_month=COALESCE(?,leaves_this_month),leaves_this_year=COALESCE(?,leaves_this_year),
             remaining_el=COALESCE(?,remaining_el),remaining_sl=COALESCE(?,remaining_sl),
             remaining_vl=COALESCE(?,remaining_vl),synced_at=CURRENT_TIMESTAMP(3)
         WHERE id=?`,
        [
          item.excel.row,
          item.excel.fullName,
          normalizeAttendanceName(item.excel.fullName),
          sheetNameKey(item.excel.fullName),
          emp?.cycleStart ?? null,
          emp?.cycleEnd ?? null,
          emp?.balances.leavesThisMonth ?? null,
          emp?.balances.leavesThisYear ?? null,
          emp?.balances.remainingEl ?? null,
          emp?.balances.remainingSl ?? null,
          emp?.balances.remainingVl ?? null,
          item.mysql.id,
        ],
      );
    }

    // 3. Insert newly validated profiles across BASIC_ED, COLLEGE, and NON_TEACHING (accountless by default).
    for (const item of createTargets) {
      const emp = validatedByKey.get(`${item.excel.group}:${item.excel.row}`);
      await db.query(
        `INSERT INTO hr_sheet_profiles
         (id,department_group,sheet_row_number,full_name,normalized_full_name,name_key,
          claimed_by_user_id,is_active,cycle_start,cycle_end,
          leaves_this_month,leaves_this_year,remaining_el,remaining_sl,remaining_vl,synced_at)
         VALUES (?,?,?,?,?,?,NULL,1,?,?,?,?,?,?,?,CURRENT_TIMESTAMP(3))`,
        [
          randomUUID(),
          item.excel.group,
          item.excel.row,
          item.excel.fullName,
          normalizeAttendanceName(item.excel.fullName),
          sheetNameKey(item.excel.fullName),
          emp.cycleStart,
          emp.cycleEnd,
          emp.balances.leavesThisMonth,
          emp.balances.leavesThisYear,
          emp.balances.remainingEl,
          emp.balances.remainingSl,
          emp.balances.remainingVl,
        ],
      );
    }

    // 4. Sync workday calendars for all 3 classifications from the validated Excel workbooks.
    for (const [group, { extracted }] of extractedByGroup) {
      const workingDates = Object.entries(extracted.workdays)
        .filter(([, ok]) => ok)
        .map(([d]) => d)
        .sort();
      await db.query(
        `INSERT INTO attendance_workday_calendars
         (department_group,cycle_start,cycle_end,working_dates,synced_at)
         VALUES (?,?,?,?,CURRENT_TIMESTAMP(3))
         ON DUPLICATE KEY UPDATE cycle_start=VALUES(cycle_start),cycle_end=VALUES(cycle_end),
           working_dates=VALUES(working_dates),synced_at=CURRENT_TIMESTAMP(3)`,
        [group, extracted.cycleStart, extracted.cycleEnd, JSON.stringify(workingDates)],
      );
    }

    await db.commit();
    console.log(JSON.stringify({ ...summary, committed: true }, null, 2));
  } catch (error) {
    await db.rollback();
    throw error;
  }
} finally {
  await vite.close();
  await db.end();
}
