import { createFileRoute } from "@tanstack/react-router";
import { ForgotPasswordForm } from "@/components/ForgotPasswordForm";
import {
  requestHrdoPasswordRecoveryFn,
  resetHrdoPasswordWithRecoveryCodeFn,
} from "@/server-functions";

export const Route = createFileRoute("/hrdo/forgot-password")({
  component: () => (
    <ForgotPasswordForm
      loginPath="/hrdo/login"
      backTo="/hrdo/login"
      intro="Enter the email address linked to your HRDO account and we'll send you a code to reset your password."
      emailPlaceholder="HRDO account email"
      sentMessage="If an HRDO account exists for this email, a recovery code has been sent."
      requestCode={(email) => requestHrdoPasswordRecoveryFn({ data: { email } })}
      resetPassword={(data) => resetHrdoPasswordWithRecoveryCodeFn({ data })}
    />
  ),
});
