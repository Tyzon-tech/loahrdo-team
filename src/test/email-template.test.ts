import { describe, expect, it } from "vitest";
import {
  renderRegistrationOtpEmail,
  renderTemporaryPasswordEmail,
  splitReturnedReason,
} from "@/lib/email-template";

describe("account email templates", () => {
  it("separates return reasons from the notification body", () => {
    expect(
      splitReturnedReason(
        "Returned by the assigned alternate for the Director. Reason: cancelled due to bad weather",
      ),
    ).toEqual({
      body: "Returned by the assigned alternate for the Director.",
      reason: "cancelled due to bad weather",
    });
    expect(splitReturnedReason("A request is waiting for your review.")).toEqual({
      body: "A request is waiting for your review.",
      reason: undefined,
    });
  });

  describe("registration verification email template", () => {
    it("renders a branded OTP email in HTML and plain text", () => {
      const rendered = renderRegistrationOtpEmail(
        {
          recipientName: "Mark Joseph Turingan",
          code: "482913",
          expiresInMinutes: 10,
        },
        "https://vrtt.example.edu/loa-loading.png",
      );

      expect(rendered.subject).toContain("Verify your email address");
      expect(rendered.html).toContain('src="https://vrtt.example.edu/hrdo-email-banner.jpg"');
      expect(rendered.html).toContain("482913");
      expect(rendered.html).toContain("expires in <strong>10 minutes</strong>");
      expect(rendered.text).toContain("482913");
      expect(rendered.text).toContain("This code expires in 10 minutes.");
    });

    it("uses standard verification copy and escapes user-controlled content", () => {
      const rendered = renderRegistrationOtpEmail(
        {
          recipientName: "<script>Test</script>",
          code: "482913",
          expiresInMinutes: 10,
        },
        "https://vrtt.example.edu/loa-loading.png",
      );

      expect(rendered.subject).toBe("[LOA Vehicle Request] Verify your email address");
      expect(rendered.html).toContain("&lt;script&gt;Test&lt;/script&gt;");
      expect(rendered.html).not.toMatch(/sample|preview|demo/i);
      expect(rendered.text).not.toMatch(/sample|preview|demo/i);
      expect(rendered.html).not.toContain("<script>Test</script>");
    });

    it("rejects malformed codes and invalid expiry values", () => {
      expect(() =>
        renderRegistrationOtpEmail(
          {
            recipientName: "Alex User",
            code: "12345",
            expiresInMinutes: 10,
          },
          "https://vrtt.example.edu/loa-loading.png",
        ),
      ).toThrow("six digits");
      expect(() =>
        renderRegistrationOtpEmail(
          {
            recipientName: "Alex User",
            code: "123456",
            expiresInMinutes: 0,
          },
          "https://vrtt.example.edu/loa-loading.png",
        ),
      ).toThrow("positive number");
    });
  });

  it("renders a branded signatory welcome email with a forced password-change notice", () => {
    const rendered = renderTemporaryPasswordEmail(
      {
        recipientName: "<script>Test</script>",
        email: "signatory@example.edu",
        temporaryPassword: "temporary<&>password",
        signatoryTitle: "Head of Transport Services",
        loginUrl: "https://vrtt.example.edu/login",
      },
      "https://vrtt.example.edu/loa-loading.png",
    );

    expect(rendered.subject).toBe("[LOA Vehicle Request] Your account is ready");
    expect(rendered.html).toContain('src="https://vrtt.example.edu/hrdo-email-banner.jpg"');
    expect(rendered.html).toContain("&lt;script&gt;Test&lt;/script&gt;");
    expect(rendered.html).toContain("temporary&lt;&amp;&gt;password");
    expect(rendered.html).toContain("Change this password immediately");
    expect(rendered.html).toContain('href="https://vrtt.example.edu/login"');
    expect(rendered.text).toContain("temporary<&>password");
    expect(rendered.text).toContain("change this temporary password immediately");
  });

  it("uses password-reset copy for account recovery emails", () => {
    const rendered = renderTemporaryPasswordEmail(
      {
        recipientName: "Alex User",
        email: "alex@example.edu",
        temporaryPassword: "temporary-password",
        signatoryTitle: "Requisitioner",
        loginUrl: "https://vrtt.example.edu/login",
        accountAction: "password-reset",
      },
      "https://vrtt.example.edu/loa-loading.png",
    );

    expect(rendered.subject).toBe("[LOA Vehicle Request] Temporary password reset");
    expect(rendered.html).toContain("Your Requisitioner account password was reset");
    expect(rendered.html).not.toContain("An administrator created your");
  });
});
