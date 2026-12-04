import { createFileRoute } from "@tanstack/react-router";
import { ForgotPasswordForm } from "@/components/ForgotPasswordForm";
import { requestPasswordRecoveryFn, resetPasswordWithRecoveryCodeFn } from "@/server-functions";

export const Route = createFileRoute("/forgot-password")({
  component: () => (
    <ForgotPasswordForm
      loginPath="/login"
      intro="Enter the email address linked to your account and we'll send you a code to reset your password."
      emailPlaceholder="Email address"
      sentMessage="If an account exists for this email, a recovery code has been sent."
      requestCode={(email) => requestPasswordRecoveryFn({ data: { email } })}
      resetPassword={(data) => resetPasswordWithRecoveryCodeFn({ data })}
    />
  ),
});
