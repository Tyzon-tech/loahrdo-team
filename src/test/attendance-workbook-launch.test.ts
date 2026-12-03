import { describe, expect, it } from "vitest";
import {
  consumeWorkbookLaunchSchema,
  createWorkbookLaunchSchema,
  trustedWorkbookOrigin,
  workbookLeaseActionSchema,
  workbookOriginSchema,
  workbookWorkstationNameSchema,
} from "@/lib/attendance-workbook-launch";

describe("workbook launch authorization", () => {
  it("accepts HTTPS origins and loopback HTTP origins", () => {
    expect(trustedWorkbookOrigin("https://hr.example.edu.ph")).toBe(true);
    expect(trustedWorkbookOrigin("http://127.0.0.1:8081")).toBe(true);
    expect(trustedWorkbookOrigin("http://localhost:8080")).toBe(true);
    expect(trustedWorkbookOrigin("https://192.168.1.10:8443")).toBe(true);
    expect(trustedWorkbookOrigin("http://192.168.1.10:8081")).toBe(false);
    expect(trustedWorkbookOrigin("https://hr.example.edu.ph/path")).toBe(false);
    expect(trustedWorkbookOrigin("https://user:pass@hr.example.edu.ph")).toBe(false);
  });

  it("normalizes origins and rejects unsafe launch inputs", () => {
    expect(workbookOriginSchema.parse("https://hr.example.edu.ph/")).toBe(
      "https://hr.example.edu.ph",
    );
    expect(
      createWorkbookLaunchSchema.parse({
        workbookId: "123E4567-E89B-42D3-A456-426614174000",
        origin: "https://hr.example.edu.ph",
      }),
    ).toEqual({
      workbookId: "123e4567-e89b-42d3-a456-426614174000",
      origin: "https://hr.example.edu.ph",
    });
    expect(() =>
      createWorkbookLaunchSchema.parse({
        workbookId: "not-a-uuid",
        origin: "https://hr.example.edu.ph",
      }),
    ).toThrow();
    expect(() =>
      consumeWorkbookLaunchSchema.parse({
        token: "short",
        origin: "https://hr.example.edu.ph",
      }),
    ).toThrow();
  });

  it("limits workstation names to safe header characters", () => {
    expect(workbookWorkstationNameSchema.parse(" HR-PC-01 ")).toBe("HR-PC-01");
    expect(() => workbookWorkstationNameSchema.parse("HR\nPC")).toThrow();
    expect(() => workbookWorkstationNameSchema.parse("HR/PC")).toThrow();
  });

  it("accepts only acquire, renew, and release lease actions", () => {
    expect(workbookLeaseActionSchema.parse({ action: "acquire" })).toEqual({
      action: "acquire",
    });
    expect(
      workbookLeaseActionSchema.parse({
        action: "renew",
        leaseId: "123e4567-e89b-42d3-a456-426614174000",
      }),
    ).toMatchObject({ action: "renew" });
    expect(() => workbookLeaseActionSchema.parse({ action: "steal" })).toThrow();
  });
});
