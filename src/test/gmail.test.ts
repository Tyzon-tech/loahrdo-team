import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendRegistrationOtpEmail, sendTemporaryPasswordEmail } from "@/server/gmail";

describe("Gmail account-access delivery", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("SITE_URL", "https://vrtt.example.edu");
    vi.stubEnv("GOOGLE_CLIENT_ID", "test-client");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-secret");
    vi.stubEnv("GOOGLE_REFRESH_TOKEN", "test-refresh-token");
    vi.stubEnv("GOOGLE_SENDER_EMAIL", "sender@example.com");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("emails a generated temporary password to the account address", async () => {
    let sentMime = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://oauth2.googleapis.com/token") {
          return Response.json({ access_token: "mock-access-token" });
        }
        if (url === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send") {
          const body = JSON.parse(String(init?.body)) as { raw: string };
          sentMime = Buffer.from(body.raw, "base64url").toString("utf8");
          return Response.json({});
        }
        throw new Error(`Unexpected email request: ${url}`);
      }),
    );

    const result = await sendTemporaryPasswordEmail({
      recipientName: "Alex Signatory",
      recipientEmail: "new.signatory@example.edu",
      temporaryPassword: "one-time-secret",
      signatoryTitle: "Head of Transport Services",
    });

    expect(result).toEqual({ sent: true, delivered: 1, failed: 0 });
    expect(sentMime).toContain("To: new.signatory@example.edu");
    const htmlPart = sentMime.match(
      /Content-Type: text\/html; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)\r\n--loa_alt_[^\r\n]+/,
    )?.[1];
    expect(htmlPart).toBeDefined();
    expect(Buffer.from(htmlPart?.replace(/\s/g, "") ?? "", "base64").toString("utf8")).toContain(
      "one-time-secret",
    );
    expect(sentMime).not.toContain("To: sender@example.com");
  });

  it("sends a registration/recovery OTP email without requiring userinfo", async () => {
    let sentMime = "";
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "mock-access-token" });
      }
      if (url === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send") {
        const body = JSON.parse(String(init?.body)) as { raw: string };
        sentMime = Buffer.from(body.raw, "base64url").toString("utf8");
        return Response.json({});
      }
      throw new Error(`Unexpected email request: ${url}`);
    });
    vi.stubGlobal("fetch", fetch);

    await sendRegistrationOtpEmail("employee@lyceumalabang.edu.ph", "Alex User", "482913", 10);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sentMime).toContain("To: employee@lyceumalabang.edu.ph");
  });

  it("reports missing approved sender configuration before attempting delivery", async () => {
    vi.stubEnv("GOOGLE_SENDER_EMAIL", "");
    const fetch = vi.fn();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", fetch);

    const result = await sendTemporaryPasswordEmail({
      recipientName: "Alex Signatory",
      recipientEmail: "new.signatory@example.edu",
      temporaryPassword: "one-time-secret",
      signatoryTitle: "Head of Transport Services",
    });

    expect(result).toMatchObject({
      sent: false,
      delivered: 0,
      failed: 1,
      message: expect.stringContaining("GOOGLE_SENDER_EMAIL"),
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("Missing Gmail sender configuration: GOOGLE_SENDER_EMAIL"),
    );
  });

  it("explains how to restore Gmail send permission after a Gmail API authorization failure", async () => {
    const fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "mock-access-token" });
      }
      if (String(input) === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send") {
        return new Response(null, { status: 403 });
      }
      throw new Error(`Unexpected email request: ${String(input)}`);
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", fetch);

    const result = await sendTemporaryPasswordEmail({
      recipientName: "Alex Signatory",
      recipientEmail: "new.signatory@example.edu",
      temporaryPassword: "one-time-secret",
      signatoryTitle: "Head of Transport Services",
    });

    expect(result).toMatchObject({
      sent: false,
      delivered: 0,
      failed: 1,
      message: expect.stringContaining("grant Gmail send permission"),
    });
    expect(log).toHaveBeenCalledWith("[gmail] Message send failed (403).");
  });
});
