import { z } from "zod";
import { fingerprintWorkbook } from "../../scripts/attendance-workbooks.mjs";

const dateSchema = z.string().regex(/^[1-9]\d{3}-\d{2}-\d{2}$/);

const workbookCycleShape = {
  cycleType: z.enum(["CALENDAR_YEAR", "ACADEMIC_CYCLE"]),
  cycleLabel: z.string().trim().min(1).max(120),
  startsOn: dateSchema,
  endsOn: dateSchema,
};

const cycleRangeSchema = z
  .object(workbookCycleShape)
  .strict()
  .superRefine((cycle, context) => {
    const start = validDate(cycle.startsOn);
    const end = validDate(cycle.endsOn);
    if (!start) {
      context.addIssue({ code: "custom", path: ["startsOn"], message: "Invalid start date." });
    }
    if (!end) {
      context.addIssue({ code: "custom", path: ["endsOn"], message: "Invalid end date." });
    }
    if (start && end && start > end) {
      context.addIssue({
        code: "custom",
        path: ["endsOn"],
        message: "Cycle end date must be on or after its start date.",
      });
    }
    if (cycle.cycleType === "CALENDAR_YEAR") {
      const year = cycle.cycleLabel;
      if (
        !/^\d{4}$/.test(year) ||
        cycle.startsOn !== `${year}-01-01` ||
        cycle.endsOn !== `${year}-12-31`
      ) {
        context.addIssue({
          code: "custom",
          path: ["cycleLabel"],
          message:
            "A calendar-year cycle must use its year and its full January-to-December range.",
        });
      }
    }
  });

export const workbookCycleSchema = cycleRangeSchema;

export const workbookRegistrationSchema = z
  .object({
    ...workbookCycleShape,
    group: z.enum(["BASIC_ED", "COLLEGE", "NON_TEACHING"]),
    expectedVersionId: z.string().uuid().optional(),
    filename: z.string().min(1).max(255),
    fileBase64: z.string().min(1).max(35_000_000),
  })
  .strict();

export type WorkbookCycleInput = z.infer<typeof workbookCycleSchema>;

const maxWorkbookBytes = 25 * 1024 * 1024;

function validDate(value: string) {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
    ? value
    : null;
}

export function sanitizeWorkbookFilename(input: string) {
  const filename = input.replace(/\\/g, "/").split("/").pop()?.trim() ?? "";
  const hasControlCharacters = [...filename].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
  if (
    filename.length < 5 ||
    filename.length > 255 ||
    !/\.xlsm$/i.test(filename) ||
    hasControlCharacters
  ) {
    throw new Error("Choose an XLSM workbook with a valid filename.");
  }
  return filename;
}

export async function inspectRegisteredWorkbook(filename: string, encoded: string) {
  const safeFilename = sanitizeWorkbookFilename(filename);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error("The uploaded workbook data is invalid.");
  }
  const bytes = Buffer.from(encoded, "base64");
  if (
    bytes.length === 0 ||
    bytes.length > maxWorkbookBytes ||
    bytes.toString("base64") !== encoded
  ) {
    throw new Error("XLSM workbooks must be between 1 byte and 25 MiB.");
  }
  const fingerprint = await fingerprintWorkbook(bytes);
  if (!fingerprint.parts["xl/_rels/workbook.xml.rels"]) {
    throw new Error("This XLSM workbook is missing its worksheet relationship data.");
  }
  return { filename: safeFilename, bytes, fingerprint };
}
