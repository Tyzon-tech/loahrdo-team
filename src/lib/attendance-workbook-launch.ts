import { z } from "zod";

export function trustedWorkbookOrigin(value: string) {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      return false;
    }
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  } catch {
    return false;
  }
}

export const workbookOriginSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    trustedWorkbookOrigin,
    "Use the registered HTTPS app origin (localhost is allowed for development).",
  )
  .transform((value) => new URL(value).origin);

export const workbookLaunchTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const workbookWorkstationNameSchema = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,119}$/,
    "Use a workstation name with letters, numbers, spaces, dots, underscores, or hyphens.",
  );

export const createWorkbookLaunchSchema = z
  .object({
    workbookId: z
      .string()
      .uuid()
      .transform((value) => value.toLowerCase()),
    origin: workbookOriginSchema,
  })
  .strict();

export const consumeWorkbookLaunchSchema = z
  .object({
    token: workbookLaunchTokenSchema,
    origin: workbookOriginSchema,
  })
  .strict();

export const workbookLeaseActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("acquire") }).strict(),
  z.object({ action: z.literal("renew"), leaseId: z.string().uuid() }).strict(),
  z.object({ action: z.literal("release"), leaseId: z.string().uuid() }).strict(),
]);

export type WorkbookLeaseAction = z.infer<typeof workbookLeaseActionSchema>;
