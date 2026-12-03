import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("request email policy", () => {
  for (const file of [
    "src/server/requests.ts",
    "src/server/hrdo/coe.ts",
    "src/server/permission/index.ts",
    "src/server/late-absences.ts",
    "src/server/leaves.ts",
  ]) {
    it(`does not send workflow email from ${file}`, () => {
      const source = readFileSync(resolve(process.cwd(), file), "utf8");
      expect(source).not.toMatch(
        /\b(?:sendWorkflowEmails|sendTripTicketEmail|sendCoeStatusEmail|sendCoeReleaseEmail|sendPermissionSlipEmail|sendLeaveEmail|deliverLeaveEmails|queueEmail)\s*\(/,
      );
    });
  }

  for (const file of ["src/server/auth.ts", "src/server/hrdo/auth.ts"]) {
    it(`retains verification and recovery emails in ${file}`, () => {
      const source = readFileSync(resolve(process.cwd(), file), "utf8");
      expect(source).toContain("sendRegistrationOtpEmail(");
    });
  }
});
