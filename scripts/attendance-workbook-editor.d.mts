export interface WorkbookCellChange {
  sheetName: string;
  reference: string;
  formula?: string | null;
  value: string | number | boolean | null;
}

export function patchWorkbookCells(
  sourceBytes: Buffer | Uint8Array,
  changes: WorkbookCellChange[],
): Promise<Buffer>;
