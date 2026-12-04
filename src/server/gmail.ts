import { randomBytes } from "node:crypto";
import { renderRegistrationOtpEmail, renderTemporaryPasswordEmail } from "@/lib/email-template";
import { AppError } from "@/lib/errors";
import { publicSiteUrl, serverEnvOptional } from "./env";

interface GoogleTokenResponse {
  access_token?: string;
}

export type EmailDeliveryResult =
  | {
      sent: true;
      delivered: number;
      failed: 0;
    }
  | {
      sent: false;
      delivered: number;
      failed: number;
      message: string;
    };

function base64(value: string | Buffer): string {
  return Buffer.from(value)
    .toString("base64")
    .replace(/.{1,76}/g, "$&\r\n")
    .trimEnd();
}

function base64Url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function encodedHeader(value: string): string {
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function validEmail(value: string): boolean {
  return /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(value) && !/[\r\n]/.test(value);
}

function siteUrlForEmail(): URL {
  let url: URL;
  try {
    url = new URL(publicSiteUrl());
  } catch {
    throw new AppError(
      "Email links are not configured correctly. Contact the system administrator.",
    );
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new AppError(
      "Email links are not configured correctly. Contact the system administrator.",
    );
  }
  if (
    process.env["NODE_ENV"] === "production" &&
    (url.protocol !== "https:" || ["localhost", "127.0.0.1"].includes(url.hostname))
  ) {
    throw new AppError("Production email requires a public HTTPS SITE_URL.");
  }
  return url;
}

async function accessToken(): Promise<string> {
  const clientId = serverEnvOptional("GOOGLE_CLIENT_ID");
  const clientSecret = serverEnvOptional("GOOGLE_CLIENT_SECRET");
  const refreshToken = serverEnvOptional("GOOGLE_REFRESH_TOKEN");
  const senderEmail = serverEnvOptional("GOOGLE_SENDER_EMAIL")?.toLowerCase();
  if (!clientId || !clientSecret || !refreshToken || !senderEmail) {
    const missingSettings = [
      !clientId ? "GOOGLE_CLIENT_ID" : undefined,
      !clientSecret ? "GOOGLE_CLIENT_SECRET" : undefined,
      !refreshToken ? "GOOGLE_REFRESH_TOKEN" : undefined,
      !senderEmail ? "GOOGLE_SENDER_EMAIL" : undefined,
    ].filter((setting): setting is string => Boolean(setting));
    throw new AppError(`Missing Gmail sender configuration: ${missingSettings.join(", ")}.`);
  }
  if (!validEmail(senderEmail)) {
    throw new AppError("GOOGLE_SENDER_EMAIL must be a valid email address.");
  }

  let response: Response;
  try {
    response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    console.error(
      `[gmail] OAuth refresh request failed: ${error instanceof Error ? error.name : "unknown"}`,
    );
    throw new AppError("Gmail could not be reached. Please try again later.");
  }

  if (!response.ok) {
    console.error(`[gmail] OAuth refresh failed (${response.status}).`);
    throw new AppError("The Gmail sender authorization is invalid or expired. Reconnect Gmail.");
  }
  const token = (await response.json()) as GoogleTokenResponse;
  if (!token.access_token) {
    console.error("[gmail] OAuth refresh response did not include an access token.");
    throw new AppError("Gmail did not authorize the sender. Reconnect Gmail.");
  }

  return token.access_token;
}

function createMimeMessage(recipient: string, subject: string, text: string, html: string): string {
  const boundary = `loa_alt_${randomBytes(18).toString("hex")}`;
  return [
    `To: ${recipient}`,
    `Subject: ${encodedHeader(subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64(text),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64(html),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

async function sendMimeMessage(token: string, mime: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ raw: base64Url(mime) }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    console.error(
      `[gmail] Send request failed: ${error instanceof Error ? error.name : "unknown"}`,
    );
    throw new AppError("Gmail could not be reached. Please try again later.");
  }
  if (!response.ok) {
    console.error(`[gmail] Message send failed (${response.status}).`);
    if (response.status === 401 || response.status === 403) {
      throw new AppError(
        "Gmail authorization cannot send messages. Reconnect the approved account at /api/gmail/connect and grant Gmail send permission.",
      );
    }
    throw new AppError("Gmail rejected the message. Check the sender authorization and recipient.");
  }
}

export async function sendTemporaryPasswordEmail(input: {
  recipientName: string;
  recipientEmail: string;
  temporaryPassword: string;
  signatoryTitle: string;
  accountAction?: "created" | "password-reset";
  loginPath?: "/login" | "/hrdo/login" | "/permission-slips/login";
  systemName?: string;
}): Promise<EmailDeliveryResult> {
  try {
    if (!validEmail(input.recipientEmail)) {
      throw new AppError("The signatory email address is invalid.");
    }
    const siteUrl = siteUrlForEmail();
    const rendered = renderTemporaryPasswordEmail(
      {
        recipientName: input.recipientName,
        email: input.recipientEmail,
        temporaryPassword: input.temporaryPassword,
        signatoryTitle: input.signatoryTitle,
        loginUrl: new URL(input.loginPath ?? "/login", siteUrl.origin).toString(),
        ...(input.systemName ? { systemName: input.systemName } : {}),
        ...(input.accountAction ? { accountAction: input.accountAction } : {}),
      },
      new URL("/hrdo-email-banner.jpg", siteUrl.origin).toString(),
    );
    const token = await accessToken();
    const mime = createMimeMessage(
      input.recipientEmail,
      rendered.subject,
      rendered.text,
      rendered.html,
    );
    await sendMimeMessage(token, mime);
    return { sent: true, delivered: 1, failed: 0 };
  } catch (error) {
    console.error(
      `[email] Temporary account email failed: ${
        error instanceof AppError ? error.message : error instanceof Error ? error.name : "unknown"
      }`,
    );
    return {
      sent: false,
      delivered: 0,
      failed: 1,
      message:
        error instanceof AppError
          ? error.message
          : "The signatory account was created, but its email could not be prepared.",
    };
  }
}

export async function sendRegistrationOtpEmail(
  recipient: string,
  recipientName: string,
  code: string,
  expiresInMinutes: number,
): Promise<void> {
  if (!validEmail(recipient)) {
    throw new AppError("The verification email recipient is invalid.");
  }
  const siteUrl = siteUrlForEmail();
  const token = await accessToken();
  const email = renderRegistrationOtpEmail(
    { recipientName, code, expiresInMinutes },
    new URL("/hrdo-email-banner.jpg", siteUrl.origin).toString(),
  );
  const mime = createMimeMessage(recipient, email.subject, email.text, email.html);
  await sendMimeMessage(token, mime);
}
