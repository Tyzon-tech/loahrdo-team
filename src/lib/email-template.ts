export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export interface RegistrationOtpEmailInput {
  recipientName: string;
  code: string;
  expiresInMinutes: number;
}

export interface TemporaryPasswordEmailInput {
  recipientName: string;
  email: string;
  temporaryPassword: string;
  signatoryTitle: string;
  loginUrl: string;
  systemName?: string;
  accountAction?: "created" | "password-reset";
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return character;
    }
  });
}

export const HRDO_EMAIL_CONFIDENTIALITY_HTML =
  "This message contains privileged and confidential information and is intended only for the individual named. If you received this communication by error, please contact the sender immediately and delete the material from any computer. The above terms reflect a potential business arrangement, and are provided solely as a basis for further discussion, and are not intended to be and do not constitute a legally binding obligation.";

export const HRDO_EMAIL_CONFIDENTIALITY_TEXT = HRDO_EMAIL_CONFIDENTIALITY_HTML;

export function splitReturnedReason(body: string) {
  const match = /Reason:\s*([\s\S]*)$/i.exec(body);
  if (!match) return { body, reason: undefined };
  return {
    body: body.slice(0, match.index).trim(),
    reason: match[1]?.trim() || undefined,
  };
}

export function renderRegistrationOtpEmail(
  input: RegistrationOtpEmailInput,
  logoUrl: string,
): RenderedEmail {
  if (!/^\d{6}$/.test(input.code)) {
    throw new Error("The registration verification code must contain six digits.");
  }
  if (!Number.isInteger(input.expiresInMinutes) || input.expiresInMinutes < 1) {
    throw new Error("The registration code expiry must be a positive number of minutes.");
  }

  const name = escapeHtml(input.recipientName);
  const code = escapeHtml(input.code);
  const logo = escapeHtml(logoUrl.replace(/\/loa-loading\.png$/, "/hrdo-email-banner.jpg"));
  const ignoredNotice = "If you did not request this code, you can safely ignore this email.";
  const subject = "[LOA Vehicle Request] Verify your email address";
  const text = [
    `Dear ${input.recipientName},`,
    "",
    "Use this verification code to continue creating your LOA Vehicle Reservation & Trip Ticket account:",
    input.code,
    "",
    `This code expires in ${input.expiresInMinutes} minutes.`,
    ignoredNotice,
    "",
    "Lyceum of Alabang",
    "Vehicle Reservation & Trip Ticket",
    "This is an automated message. Please do not reply.",
    "",
    "--",
    HRDO_EMAIL_CONFIDENTIALITY_TEXT,
  ].join("\n");
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light">
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin:0;padding:0;background-color:#f3f5f8;font-family:Arial,Helvetica,sans-serif;color:#172033;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f3f5f8;">
      <tr><td align="center" style="padding:32px 12px;">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px;background-color:#ffffff;border:1px solid #e2e7ef;border-radius:8px;overflow:hidden;">
          <tr><td style="padding:30px 32px 8px;">
            <img src="${logo}" width="600" alt="Lyceum of Alabang Human Resource Development Office" style="display:block;width:100%;max-width:600px;height:auto;border:0;">
          </td></tr>
          <tr><td style="padding:24px 32px 32px;">
            <p style="margin:0 0 18px;color:#353b45;font-size:14px;line-height:1.6;">Dear ${name},</p>
            <h1 style="margin:0 0 14px;color:#202833;font-size:20px;line-height:1.4;font-weight:700;">Verify your institutional email</h1>
            <p style="margin:0 0 22px;color:#353b45;font-size:14px;line-height:1.65;">Use this one-time verification code to continue creating your LOA Vehicle Reservation &amp; Trip Ticket account.</p>
            <div style="margin:0 0 20px;padding:22px 16px;background-color:#f2f5fa;border:1px solid #dfe6f0;border-radius:6px;text-align:center;">
              <p style="margin:0 0 8px;color:#687386;font-size:11px;line-height:1.4;letter-spacing:.08em;">YOUR VERIFICATION CODE</p>
              <p style="margin:0;color:#172b4d;font-size:32px;line-height:1.3;font-weight:700;letter-spacing:.22em;">${code}</p>
            </div>
            <p style="margin:0 0 20px;color:#353b45;font-size:13px;line-height:1.6;">This code expires in <strong>${input.expiresInMinutes} minutes</strong>. For your security, do not share it with anyone.</p>
            <p style="margin:0;padding:12px 14px;background-color:#f7f8fa;border-left:3px solid #1f3b68;color:#454f5e;font-size:12px;line-height:1.6;">${escapeHtml(ignoredNotice)}</p>
          </td></tr>
          <tr><td style="padding:0 32px 26px;">
            <p style="margin:0;color:#353b45;font-size:14px;line-height:1.6;">Kind regards,<br><strong>Lyceum of Alabang<br>LOA HRDO DESK TEAM</strong></p>
            <p style="margin:18px 0 0;color:#687386;font-size:11px;line-height:1.6;">This is an automated message. Please do not reply to this email.</p>
            <p style="margin:14px 0 0;color:#687386;font-size:11px;font-style:italic;line-height:1.55;">${HRDO_EMAIL_CONFIDENTIALITY_HTML}</p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;

  return { subject, html, text };
}

export function renderTemporaryPasswordEmail(
  input: TemporaryPasswordEmailInput,
  logoUrl: string,
): RenderedEmail {
  if (!input.temporaryPassword || input.temporaryPassword.length > 200) {
    throw new Error("The temporary password is invalid.");
  }
  let loginUrl: URL;
  try {
    loginUrl = new URL(input.loginUrl);
  } catch {
    throw new Error("The temporary-password email requires a valid login URL.");
  }
  if (!["http:", "https:"].includes(loginUrl.protocol) || loginUrl.username || loginUrl.password) {
    throw new Error("The temporary-password email login URL must use HTTP or HTTPS.");
  }

  const name = escapeHtml(input.recipientName);
  const email = escapeHtml(input.email);
  const password = escapeHtml(input.temporaryPassword);
  const logo = escapeHtml(logoUrl.replace(/\/loa-loading\.png$/, "/hrdo-email-banner.jpg"));
  const actionUrl = escapeHtml(loginUrl.toString());
  const systemName = input.systemName ?? "LOA Vehicle Reservation & Trip Ticket";
  const hrdoSystem = input.systemName === "LOA HRDO Certificate of Employment";
  const subjectPrefix = hrdoSystem ? "[LOA HRDO COE]" : "[LOA Vehicle Request]";
  const isPasswordReset = input.accountAction === "password-reset";
  const subject = isPasswordReset
    ? `${subjectPrefix} Temporary password reset`
    : `${subjectPrefix} Your account is ready`;
  const heading = isPasswordReset
    ? `Your ${input.signatoryTitle} account password was reset`
    : `Your ${input.signatoryTitle} account is ready`;
  const intro = isPasswordReset
    ? `An administrator reset the password for your ${input.signatoryTitle} account in the ${systemName} system.`
    : `An administrator created your ${input.signatoryTitle} account for the ${systemName} system.`;
  const text = [
    `Dear ${input.recipientName},`,
    "",
    intro,
    `Sign-in email: ${input.email}`,
    `Temporary password: ${input.temporaryPassword}`,
    "",
    "Sign in using the link below and change this temporary password immediately. This password is for your account only; do not share or forward this email.",
    loginUrl.toString(),
    "",
    "If you were not expecting this account, contact the system administrator.",
    "",
    "Lyceum of Alabang",
    systemName,
    "This is an automated message. Please do not reply.",
    "",
    "--",
    HRDO_EMAIL_CONFIDENTIALITY_TEXT,
  ].join("\n");
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light">
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin:0;padding:0;background-color:#f3f5f8;font-family:Arial,Helvetica,sans-serif;color:#172033;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f3f5f8;">
      <tr><td align="center" style="padding:32px 12px;">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px;background-color:#ffffff;border:1px solid #e2e7ef;border-radius:8px;overflow:hidden;">
          <tr><td style="padding:30px 32px 8px;">
            <img src="${logo}" width="600" alt="Lyceum of Alabang Human Resource Development Office" style="display:block;width:100%;max-width:600px;height:auto;border:0;">
          </td></tr>
          <tr><td style="padding:24px 32px 32px;">
            <p style="margin:0 0 18px;color:#353b45;font-size:14px;line-height:1.6;">Dear ${name},</p>
            <h1 style="margin:0 0 14px;color:#202833;font-size:20px;line-height:1.4;font-weight:700;">${escapeHtml(heading)}</h1>
            <p style="margin:0 0 20px;color:#353b45;font-size:14px;line-height:1.65;">${escapeHtml(intro)}</p>
            <p style="margin:0 0 8px;color:#353b45;font-size:14px;line-height:1.6;"><strong>Sign-in email:</strong> ${email}</p>
            <div style="margin:0 0 20px;padding:18px 16px;background-color:#f2f5fa;border:1px solid #dfe6f0;border-radius:6px;">
              <p style="margin:0 0 8px;color:#687386;font-size:11px;line-height:1.4;letter-spacing:.08em;">TEMPORARY PASSWORD</p>
              <p style="margin:0;color:#172b4d;font-family:monospace;font-size:16px;line-height:1.5;overflow-wrap:anywhere;">${password}</p>
            </div>
            <p style="margin:0 0 22px;color:#353b45;font-size:13px;line-height:1.6;"><strong>Change this password immediately after signing in.</strong> Do not share or forward this email.</p>
            <p style="margin:0 0 20px;"><a href="${actionUrl}" style="display:inline-block;padding:12px 18px;background-color:#1f3b68;border-radius:5px;color:#ffffff;font-size:14px;font-weight:700;text-decoration:none;">Sign in to the system</a></p>
            <p style="margin:0;padding:12px 14px;background-color:#f7f8fa;border-left:3px solid #1f3b68;color:#454f5e;font-size:12px;line-height:1.6;">If you were not expecting this account, contact the system administrator.</p>
          </td></tr>
          <tr><td style="padding:0 32px 26px;">
            <p style="margin:0;color:#353b45;font-size:14px;line-height:1.6;">Kind regards,<br><strong>Lyceum of Alabang<br>${hrdoSystem ? "LOA HRDO DESK TEAM" : "LOA PHYSICAL FACILITIES TEAM"}</strong></p>
            <p style="margin:18px 0 0;color:#687386;font-size:11px;line-height:1.6;">This is an automated message. Please do not reply to this email.</p>
            <p style="margin:14px 0 0;color:#687386;font-size:11px;font-style:italic;line-height:1.55;">${HRDO_EMAIL_CONFIDENTIALITY_HTML}</p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
  return { subject, html, text };
}
