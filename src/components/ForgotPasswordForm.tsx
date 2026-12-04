import { Link } from "@tanstack/react-router";
import { useState, type FormEvent } from "react";
import { Lock, Mail, Send } from "lucide-react";
import InputOTPWithResendTimer from "@/components/shadcn-studio/input-otp/input-otp-04";
import { passwordIssues } from "@/lib/validation";
import type { ApiResult } from "@/lib/types";
import { AuthLayout, FakeCaptcha, Field, SubmitButton } from "@/components/AuthLayout";

interface ForgotPasswordFormProps {
  loginPath: "/login" | "/hrdo/login";
  backTo?: "/login" | "/hrdo/login";
  intro: string;
  emailPlaceholder: string;
  sentMessage: string;
  requestCode: (email: string) => Promise<ApiResult<{ sent: true }>>;
  resetPassword: (data: {
    email: string;
    code: string;
    newPassword: string;
  }) => Promise<ApiResult<{ reset: true }>>;
}

export function ForgotPasswordForm({
  loginPath,
  backTo,
  intro,
  emailPlaceholder,
  sentMessage,
  requestCode,
  resetPassword,
}: ForgotPasswordFormProps) {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [sent, setSent] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function onRequestCode(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await requestCode(email);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setSent(true);
      setMessage(sentMessage);
    } catch {
      setError("We couldn't send a recovery code. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function onReset(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const issues = passwordIssues(newPassword);
    if (issues.length) {
      setError(`Password must contain ${issues.join(", ")}.`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await resetPassword({ email, code, newPassword });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      window.location.assign(`${loginPath}?reset=success`);
    } catch {
      setError("We couldn't update your password. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthLayout title="Reset Password" back {...(backTo ? { backTo } : {})}>
      <p className="mb-4 text-sm text-muted-foreground">{intro}</p>
      {error && (
        <p role="alert" className="mb-3 text-sm text-destructive">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="mb-3 text-sm text-success">
          {message}
        </p>
      )}
      {!sent ? (
        <form onSubmit={onRequestCode}>
          <Field
            icon={Mail}
            type="email"
            name="recovery-email"
            required
            autoComplete="email"
            placeholder={emailPlaceholder}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
          <FakeCaptcha />
          <SubmitButton icon={Send} disabled={busy}>
            {busy ? "Sending..." : "Send Reset Link"}
          </SubmitButton>
        </form>
      ) : (
        <form onSubmit={onReset}>
          <p className="mb-3 text-sm text-muted-foreground">Recovery code sent to {email}.</p>
          <InputOTPWithResendTimer
            value={code}
            onChange={(value) => setCode(value.replace(/\D/g, "").slice(0, 6))}
            onResend={async () => {
              const result = await requestCode(email);
              if (!result.ok) setError(result.error);
            }}
            disabled={busy}
          />
          <Field
            icon={Lock}
            type="password"
            name="new-password"
            required
            autoComplete="new-password"
            placeholder="New password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
          />
          <SubmitButton icon={Lock} disabled={busy}>
            {busy ? "Updating..." : "Update Password"}
          </SubmitButton>
        </form>
      )}
      <p className="mt-3 text-sm text-muted-foreground">
        Remember your password?{" "}
        <Link to={loginPath} className="font-semibold text-primary hover:underline">
          Sign in.
        </Link>
      </p>
    </AuthLayout>
  );
}
