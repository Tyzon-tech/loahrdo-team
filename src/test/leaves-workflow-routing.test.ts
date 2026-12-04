import { describe, expect, it } from "vitest";
import { leaveRequiresPresident, leaveStatusLabel } from "@/lib/leaves";

describe("LOA-HRDO-LF-034 leave approval routing", () => {
  it("routes only department heads / directors to President/CEO, never regular employees", () => {
    expect(leaveRequiresPresident("requisitioner")).toBe(false);
    expect(leaveRequiresPresident("department_head")).toBe(true);
    expect(leaveRequiresPresident("transport_head")).toBe(true);
    expect(leaveRequiresPresident("director")).toBe(true);
  });

  it("displays accurate next-signatory status labels for regular employees and department heads", () => {
    expect(leaveStatusLabel("pending_recommendation", 0)).toBe(
      "Awaiting Department Head / Supervisor approval",
    );
    expect(leaveStatusLabel("pending_recommendation", 1)).toBe("Awaiting President/CEO approval");
    expect(leaveStatusLabel("pending_hr", 0)).toBe("Awaiting HRDO final processing");
    expect(leaveStatusLabel("approved", 0)).toBe("Approved");
    expect(leaveStatusLabel("rejected", 1)).toBe("Rejected");
  });
});
