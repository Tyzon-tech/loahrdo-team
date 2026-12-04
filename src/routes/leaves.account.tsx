import { useState, type FormEvent } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { unwrap } from "@/lib/api";
import { completeAttendanceProfileFn, changeAttendancePasswordFn } from "@/server-functions";

export const Route = createFileRoute("/leaves/account")({
  head: () => ({ meta: [{ title: "My Account | LOA Leave & Attendance" }] }),
  component: AttendanceAccountPage,
});

function AttendanceAccountPage() {
  const { attendanceViewer: user } = Route.useRouteContext();
  const [firstName, setFirst] = useState("");
  const [lastName, setLast] = useState("");
  const [currentPassword, setCurrent] = useState("");
  const [newPassword, setNew] = useState("");
  const [confirmPassword, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!user) return null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !user) return;
    setBusy(true);
    setError("");
    try {
      if (user.needsProfileCompletion)
        await unwrap(
          completeAttendanceProfileFn({ data: { firstName, middleName: "", lastName } }),
        );
      else
        await unwrap(
          changeAttendancePasswordFn({ data: { currentPassword, newPassword, confirmPassword } }),
        );
      window.location.assign("/leaves");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Unable to update your account.");
      setBusy(false);
    }
  }

  const roleLabel =
    user.role === "SUPER_ADMIN"
      ? "System Administrator"
      : user.role === "HRDO_ADMIN"
        ? "HRDO Administrator"
        : "Employee";

  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <header className="border-b pb-4">
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Lyceum of Alabang · HRDO Portal
        </p>
        <h1 className="mt-0.5 text-2xl font-semibold tracking-tight text-foreground">Account</h1>
      </header>

      <section className="rounded-lg border bg-card p-5">
        <h2 className="text-sm font-semibold text-foreground">Profile</h2>
        <dl className="mt-3 divide-y text-sm">
          <div className="flex flex-wrap justify-between gap-2 py-2.5">
            <dt className="text-muted-foreground">Name</dt>
            <dd className="font-medium text-foreground">{user.name}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2 py-2.5">
            <dt className="text-muted-foreground">Email</dt>
            <dd className="break-all font-medium text-foreground">{user.email}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-2 py-2.5">
            <dt className="text-muted-foreground">Role</dt>
            <dd className="font-medium text-foreground">{roleLabel}</dd>
          </div>
          {user.department && (
            <div className="flex flex-wrap justify-between gap-2 py-2.5">
              <dt className="text-muted-foreground">Department</dt>
              <dd className="font-medium text-foreground">{user.department}</dd>
            </div>
          )}
        </dl>
      </section>

      {(user.needsProfileCompletion || user.canChangePassword) && (
        <section className="rounded-lg border bg-card p-5">
          <h2 className="text-sm font-semibold text-foreground">
            {user.needsProfileCompletion ? "Complete your name" : "Change password"}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {user.needsProfileCompletion
              ? "Enter your official name as recorded by HRDO."
              : "Enter your current password and choose a new password."}
          </p>
          <form className="mt-4 space-y-4" onSubmit={(e) => void submit(e)}>
            {user.mustChangePassword && (
              <p
                role="status"
                className="rounded-md border bg-muted/40 p-3 text-sm text-foreground"
              >
                Please update your temporary password before continuing.
              </p>
            )}
            {user.needsProfileCompletion ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="attendance-first-name">First name</Label>
                  <Input
                    id="attendance-first-name"
                    className="h-10"
                    required
                    value={firstName}
                    onChange={(e) => setFirst(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="attendance-last-name">Last name</Label>
                  <Input
                    id="attendance-last-name"
                    className="h-10"
                    required
                    value={lastName}
                    onChange={(e) => setLast(e.target.value)}
                  />
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="attendance-current-password">Current password</Label>
                  <Input
                    id="attendance-current-password"
                    className="h-10"
                    type="password"
                    autoComplete="current-password"
                    required
                    value={currentPassword}
                    onChange={(e) => setCurrent(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="attendance-new-password">New password</Label>
                  <Input
                    id="attendance-new-password"
                    className="h-10"
                    type="password"
                    autoComplete="new-password"
                    required
                    value={newPassword}
                    onChange={(e) => setNew(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="attendance-confirm-password">Confirm new password</Label>
                  <Input
                    id="attendance-confirm-password"
                    className="h-10"
                    type="password"
                    autoComplete="new-password"
                    required
                    value={confirmPassword}
                    onChange={(e) => setConfirm(e.target.value)}
                  />
                </div>
              </div>
            )}
            {error && (
              <p
                role="alert"
                className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive"
              >
                {error}
              </p>
            )}
            <Button type="submit" className="min-h-10" disabled={busy}>
              {busy ? "Saving…" : "Save changes"}
            </Button>
          </form>
        </section>
      )}
    </div>
  );
}
