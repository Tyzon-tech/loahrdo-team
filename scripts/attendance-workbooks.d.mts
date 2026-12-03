export interface WorkbookFingerprint {
  sha256: string;
  bytes: number;
  parts: Record<string, string>;
}

export interface WorkbookManifest {
  version: number;
  workbooks: Record<
    "BASIC_ED" | "COLLEGE" | "NON_TEACHING",
    WorkbookFingerprint & { filename: string }
  >;
}

export const trackerFiles: {
  BASIC_ED: string;
  COLLEGE: string;
  NON_TEACHING: string;
};

export function privateWorkbookRoot(): Promise<string>;
export function fingerprintWorkbook(bytes: Buffer | Uint8Array): Promise<WorkbookFingerprint>;
export function compareWorkbookParts(
  original: WorkbookFingerprint,
  candidate: WorkbookFingerprint,
): { removed: string[]; added: string[]; changed: string[] };
export function verifyOriginals(destination: string): Promise<WorkbookManifest>;
export function assertExactWorkbook(
  original: WorkbookFingerprint,
  candidate: WorkbookFingerprint,
): void;
export function importOriginals(
  sourceDirectory: string,
  destination: string,
): Promise<WorkbookManifest>;
export function relocatePublicWorkbooks(
  publicDirectory?: string,
  root?: string,
): Promise<{
  root: string;
  backupDirectory: string;
  operationalDirectory: string;
  files: Array<{ group: string; filename: string; sha256: string; protectedSha256: string }>;
}>;
