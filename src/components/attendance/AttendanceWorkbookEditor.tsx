import { useCallback, useEffect, useRef, useState } from "react";
import { useBlocker } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { unwrap } from "@/lib/api";
import { DEPARTMENT_LABELS } from "@/lib/attendance";
import {
  isWorkbookCalendarConfigurationCell,
  monthNavigationTarget,
  persistableWorkbookChanges,
  selectedMonthColumns,
  spreadsheetCellReference,
  workbookRangeTouchesCalendarConfiguration,
} from "@/lib/attendance-workbook-editor";
import type { StaffGroup } from "@/lib/late-absences";
import { loadAttendanceWorkbookFn, saveAttendanceWorkbookFn } from "@/server-functions";
import { retryWorkbookSave } from "@/lib/attendance-workbook-save";

type SpreadModule = typeof import("@mescius/spread-sheets");
type SpreadWorkbook = InstanceType<SpreadModule["Spread"]["Sheets"]["Workbook"]>;
type CellValue = string | number | boolean | null;
type CellChange = {
  sheetName: string;
  reference: string;
  formula: string | null;
  value: CellValue;
};

const groups: StaffGroup[] = ["BASIC_ED", "COLLEGE", "NON_TEACHING"];
const fileType = "application/vnd.ms-excel.sheet.macroEnabled.12";
const developmentEditorEnabled =
  import.meta.env.DEV && import.meta.env["VITE_ATTENDANCE_XLSM_EDITOR"] === "true";

interface CellChangedInfo {
  sheet: {
    name(): string;
    getFormula(row: number, column: number): string | null;
    getValue(row: number, column: number): unknown;
    setFormula(row: number, column: number, formula: string | null): void;
    setValue(row: number, column: number, value: unknown): void;
  };
  row: number;
  col: number;
  propertyName: string;
  sheetName: string;
  oldValue: unknown;
}

interface EditStartingInfo {
  sheetName: string;
  row: number;
  col: number;
  cancel: boolean;
}

interface WorkbookRangeInfo {
  row: number;
  col: number;
  rowCount: number;
  colCount: number;
}

interface ClipboardPastingInfo {
  sheetName: string;
  cellRange: WorkbookRangeInfo;
  cancel: boolean;
}

interface DragFillInfo {
  sheetName: string;
  fillRange: WorkbookRangeInfo;
  cancel: boolean;
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : "The workbook request failed.";
}

function spreadValue(value: unknown): CellValue {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.getTime() / 86_400_000 + 25_569;
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new Error("This cell value cannot be saved without changing its Excel representation.");
}

function importXlsm(spread: SpreadWorkbook, file: File) {
  const GC = (window as Window & { GC?: SpreadModule }).GC;
  if (!GC) throw new Error("The SpreadJS evaluation modules did not initialize.");
  return new Promise<void>((resolve, reject) => {
    spread.import(
      file,
      () => resolve(),
      (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
      { fileType: GC.Spread.Sheets.FileType.excel },
    );
  });
}

export function AttendanceWorkbookEditor() {
  const hostRef = useRef<HTMLDivElement>(null);
  const spreadRef = useRef<SpreadWorkbook | null>(null);
  const versionRef = useRef("");
  const changesRef = useRef(new Map<string, CellChange>());
  const saveTimerRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  const pausedRef = useRef(false);
  const internalNavigationRef = useRef(false);
  const restoringConfigRef = useRef(false);
  const abortRef = useRef(new AbortController());
  const batchRef = useRef<{
    operationId: string;
    version: string;
    entries: [string, CellChange][];
  } | null>(null);
  const [group, setGroup] = useState<StaffGroup>("BASIC_ED");
  const [status, setStatus] = useState("Choose a tracker to load the protected original.");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useBlocker({
    shouldBlockFn: () => {
      if (!changesRef.current.size && !batchRef.current) return false;
      setError("Save pending workbook edits before leaving this page.");
      return true;
    },
    enableBeforeUnload: () => changesRef.current.size > 0 || batchRef.current !== null,
  });

  const flushChanges = useCallback(async () => {
    if (
      savingRef.current ||
      pausedRef.current ||
      !versionRef.current ||
      changesRef.current.size === 0
    )
      return;
    savingRef.current = true;
    setBusy(true);
    setError("");
    setStatus("Saving changes to the private development copy…");
    try {
      while (changesRef.current.size) {
        const batch = batchRef.current ?? {
          operationId: crypto.randomUUID(),
          version: versionRef.current,
          entries: [...changesRef.current.entries()].slice(0, 500),
        };
        batchRef.current = batch;
        const result = await retryWorkbookSave(
          () =>
            unwrap(
              saveAttendanceWorkbookFn({
                data: {
                  group,
                  operationId: batch.operationId,
                  version: batch.version,
                  changes: batch.entries.map(([, change]) => change),
                },
              }),
            ),
          abortRef.current.signal,
          (attempt) =>
            setStatus(
              `Connection failed or save timed out; retry ${attempt} of 3. Edits remain pending.`,
            ),
        );
        versionRef.current = result.version;
        batchRef.current = null;
        for (const [key, change] of batch.entries) {
          if (changesRef.current.get(key) === change) changesRef.current.delete(key);
        }
      }
      setStatus(
        "Saved to the separate, private development copy. Protected originals are unchanged.",
      );
    } catch (failure) {
      pausedRef.current = true;
      setError(messageOf(failure));
      setStatus(
        "Save paused. Pending edits remain in this browser session; resolve the error or retry when ready.",
      );
    } finally {
      savingRef.current = false;
      setBusy(false);
    }
  }, [group]);

  const queueChange = useCallback(
    (sheetName: string, row: number, column: number, formula: string | null) => {
      try {
        const sheet = spreadRef.current?.getSheetFromName(sheetName);
        if (!sheet) return;
        const change: CellChange = {
          sheetName,
          reference: spreadsheetCellReference(row, column),
          formula,
          value: spreadValue(sheet.getValue(row, column)),
        };
        if (!persistableWorkbookChanges([change]).length) return;
        changesRef.current.set(`${sheetName}!${change.reference}`, change);
        setStatus("Unsaved edit detected; saving automatically…");
        if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = window.setTimeout(() => void flushChanges(), 800);
      } catch (failure) {
        setError(messageOf(failure));
      }
    },
    [flushChanges],
  );

  useEffect(() => {
    if (!developmentEditorEnabled || !hostRef.current) return;
    let disposed = false;
    let spread: SpreadWorkbook | null = null;
    let GC: SpreadModule | null = null;
    const host = hostRef.current;
    abortRef.current = new AbortController();

    async function initialize() {
      try {
        const [spreadModule] = await Promise.all([
          import("@mescius/spread-sheets"),
          import("@mescius/spread-sheets-io"),
          import("@mescius/spread-sheets-shapes"),
          import("@mescius/spread-sheets-charts"),
          import("@mescius/spread-sheets/styles/gc.spread.sheets.excel2013white.css"),
        ]);
        if (disposed || !host) return;
        GC = spreadModule;
        (window as Window & { GC?: SpreadModule }).GC = GC;
        spread = new GC.Spread.Sheets.Workbook(host, { sheetCount: 1 });
        spreadRef.current = spread;
        setStatus("Spreadsheet engine ready. Loading the selected workbook…");
        await loadGroup(group, spread);
      } catch (failure) {
        setError(messageOf(failure));
        setStatus("The development-only spreadsheet engine failed to initialize.");
      }
    }

    function onPointerDown(event: PointerEvent) {
      if (!spread || !host) return;
      const bounds = host.getBoundingClientRect();
      const activeSheet = spread.getSheetFromName("STAFF");
      if (!activeSheet) return;
      const shape = activeSheet.hitTest(event.clientX - bounds.left, event.clientY - bounds.top)
        .shapeHitInfo?.shape;
      const name = shape?.name();
      if (name !== "Graphic 8" && name !== "Graphic 6") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const current = Number(activeSheet.getValue(2, 0));
      const next = monthNavigationTarget(current, name === "Graphic 8" ? "previous" : "next");
      if (next === current) return;
      internalNavigationRef.current = true;
      try {
        activeSheet.setValue(2, 0, next);
      } finally {
        internalNavigationRef.current = false;
      }
      const columns = selectedMonthColumns(next);
      for (let column = 1; column <= 372; column += 1) {
        activeSheet.setColumnVisible(column, column >= columns.first && column <= columns.last);
      }
      activeSheet.showCell(
        2,
        columns.first,
        GC!.Spread.Sheets.VerticalPosition.center,
        GC!.Spread.Sheets.HorizontalPosition.center,
      );
      activeSheet.clearSelection();
    }

    async function loadGroup(currentGroup: StaffGroup, instance: SpreadWorkbook) {
      setBusy(true);
      setError("");
      setStatus(`Loading ${DEPARTMENT_LABELS[currentGroup]}…`);
      try {
        const source = await unwrap(loadAttendanceWorkbookFn({ data: currentGroup }));
        const bytes = Uint8Array.from(atob(source.base64), (character) => character.charCodeAt(0));
        const file = new File([bytes], source.filename, { type: fileType });
        await importXlsm(instance, file);
        if (disposed) return;
        if (!instance.getSheetFromName("Evaluation Version")) {
          throw new Error(
            "The visible SpreadJS evaluation marker is missing; editing is disabled.",
          );
        }
        const staff = instance.getSheetFromName("STAFF");
        if (!staff)
          throw new Error("The imported workbook does not contain its original STAFF worksheet.");
        versionRef.current = source.version;
        changesRef.current.clear();
        for (let index = 0; index < instance.getSheetCount(); index += 1) {
          const sheet = instance.getSheet(index);
          sheet.bind(
            GC!.Spread.Sheets.Events.EditStarting,
            (_sender: unknown, args: EditStartingInfo) => {
              const reference = spreadsheetCellReference(args.row, args.col);
              if (isWorkbookCalendarConfigurationCell(args.sheetName, reference)) {
                args.cancel = true;
              }
            },
          );
          sheet.bind(
            GC!.Spread.Sheets.Events.ClipboardPasting,
            (_sender: unknown, args: ClipboardPastingInfo) => {
              if (
                workbookRangeTouchesCalendarConfiguration(
                  args.sheetName,
                  args.cellRange.row,
                  args.cellRange.col,
                  args.cellRange.rowCount,
                  args.cellRange.colCount,
                )
              ) {
                args.cancel = true;
              }
            },
          );
          sheet.bind(
            GC!.Spread.Sheets.Events.DragFillBlock,
            (_sender: unknown, args: DragFillInfo) => {
              if (
                workbookRangeTouchesCalendarConfiguration(
                  args.sheetName,
                  args.fillRange.row,
                  args.fillRange.col,
                  args.fillRange.rowCount,
                  args.fillRange.colCount,
                )
              ) {
                args.cancel = true;
              }
            },
          );
          sheet.bind(
            GC!.Spread.Sheets.Events.CellChanged,
            (_sender: unknown, args: CellChangedInfo) => {
              // Trial-owned sheets remain visible and never enter the original XLSM save path.
              if (args.sheetName === "Evaluation Version") return;
              const reference = spreadsheetCellReference(args.row, args.col);
              if (isWorkbookCalendarConfigurationCell(args.sheetName, reference)) {
                if (
                  args.sheetName === "STAFF" &&
                  reference === "A3" &&
                  internalNavigationRef.current
                ) {
                  return;
                }
                if (restoringConfigRef.current) return;
                restoringConfigRef.current = true;
                try {
                  if (args.propertyName === "formula") {
                    args.sheet.setFormula(
                      args.row,
                      args.col,
                      typeof args.oldValue === "string" ? args.oldValue : null,
                    );
                  } else if (args.propertyName === "value") {
                    args.sheet.setValue(args.row, args.col, args.oldValue ?? null);
                  }
                } finally {
                  restoringConfigRef.current = false;
                }
                return;
              }
              const formula = args.sheet.getFormula(args.row, args.col);
              if (args.propertyName !== "formula" && formula) return;
              if (args.propertyName !== "formula" && args.propertyName !== "value") return;
              queueChange(args.sheetName, args.row, args.col, formula || null);
            },
          );
        }
        for (let column = 1; column <= 372; column += 1) {
          staff.setColumnVisible(column, false);
        }
        const month = Number(staff.getValue(2, 0));
        if (!Number.isInteger(month) || month < 1 || month > 12) {
          throw new Error("STAFF!A3 must contain a month control from 1 through 12.");
        }
        const columns = selectedMonthColumns(month);
        for (let column = columns.first; column <= columns.last; column += 1) {
          staff.setColumnVisible(column, true);
        }
        host.addEventListener("pointerdown", onPointerDown, true);
        setStatus(
          `${DEPARTMENT_LABELS[currentGroup]} loaded. The evaluation marker remains visible; edits save to a private development copy only.`,
        );
      } catch (failure) {
        setError(messageOf(failure));
        setStatus("The workbook could not be loaded.");
      } finally {
        if (!disposed) setBusy(false);
      }
    }

    void initialize();
    return () => {
      disposed = true;
      abortRef.current.abort();
      host.removeEventListener("pointerdown", onPointerDown, true);
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      spread?.destroy();
      spreadRef.current = null;
    };
  }, [group, queueChange]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <label className="min-w-52 flex-1 text-sm font-medium">
          Original tracker
          <select
            aria-label="Original tracker"
            className="mt-1 h-11 w-full rounded-md border bg-background px-3"
            value={group}
            disabled={busy || changesRef.current.size > 0}
            onChange={(event) => {
              changesRef.current.clear();
              versionRef.current = "";
              setGroup(event.target.value as StaffGroup);
            }}
          >
            {groups.map((item) => (
              <option key={item} value={item}>
                {DEPARTMENT_LABELS[item]}
              </option>
            ))}
          </select>
        </label>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={busy || changesRef.current.size === 0}
          onClick={() => {
            pausedRef.current = false;
            void flushChanges();
          }}
        >
          Save pending edits
        </Button>
      </div>
      <p className="text-sm text-muted-foreground" aria-live="polite">
        {status}
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        Evaluation-only. The vendor exporter is disabled; saves patch the isolated workbook copy. No
        MySQL or Google Sheets records are changed by this editor.
      </p>
      <div className="h-[58vh] min-h-[420px] overflow-hidden rounded-md border sm:h-[66vh] sm:min-h-[520px]">
        <div ref={hostRef} className="h-full min-h-0 w-full" />
      </div>
    </div>
  );
}
