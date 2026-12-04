import { describe, expect, it } from "vitest";
import { ingestSheetsSnapshot } from "@/server/attendance";
import { leaveTrackerJobs } from "@/server/leaves";

describe("Phase 9 server-side source arbitration guard", () => {
  it("blocks legacy Google Sheets ingestion and leave-tracker webhook when ATTENDANCE_EXCEL_AUTHORITATIVE=true", async () => {
    const prev = process.env["ATTENDANCE_EXCEL_AUTHORITATIVE"];
    process.env["ATTENDANCE_EXCEL_AUTHORITATIVE"] = "true";
    try {
      await expect(ingestSheetsSnapshot({})).rejects.toThrow(
        /Excel workbooks are the authoritative source/i,
      );
      const res = await leaveTrackerJobs(
        new Request("http://127.0.0.1/api/webhooks/leave-tracker"),
      );
      expect(res.status).toBe(410);
    } finally {
      if (prev === undefined) delete process.env["ATTENDANCE_EXCEL_AUTHORITATIVE"];
      else process.env["ATTENDANCE_EXCEL_AUTHORITATIVE"] = prev;
    }
  });
});
