import { useEffect, useState } from "react";
import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageHeader, Section, Field } from "@/components/app/PageHeader";
import {
  PhoneDirectorySettings,
  SignatoryAccountsSettings,
  SignatoryAssignmentSettings,
} from "@/components/app/SignatorySettings";
import { HrdoProcessorSettings } from "@/components/app/HrdoProcessorSettings";
import { PermissionSignatorySettings } from "@/components/app/PermissionSignatorySettings";
import { RegisteredAccountsSettings } from "@/components/app/RegisteredAccountsSettings";
import { SystemAccessSettings } from "@/components/app/SystemAccessSettings";
import { ButtonLoading } from "@/components/app/LoadingPanel";
import { ROLE_TITLES } from "@/lib/workflow";
import { updateProfileFn } from "@/server-functions";
import { joinFullName, splitFullName } from "@/lib/name";
import { SITE } from "@/lib/site";

const PROFILE_TABS = [
  "accounts",
  "vehicle-trip-ticket",
  "coe",
  "permission-slip",
  "system-access",
] as const;

type ProfileTab = (typeof PROFILE_TABS)[number];

export const Route = createFileRoute("/_authenticated/profile")({
  validateSearch: (search: Record<string, unknown>) => {
    const rawTab = search["tab"];
    const tab =
      typeof rawTab === "string" && (PROFILE_TABS as readonly string[]).includes(rawTab)
        ? (rawTab as ProfileTab)
        : undefined;
    return {
      portal: search["portal"] === "permission" ? ("permission" as const) : undefined,
      ...(tab ? { tab } : {}),
    };
  },
  head: () => ({
    meta: [
      { title: `Profile | ${SITE.name}` },
      { name: "description", content: "Your account details and settings." },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: Profile,
});

function Profile() {
  const search = Route.useSearch();
  const { viewer } = Route.useRouteContext();
  const router = useRouter();
  const [form, setForm] = useState(() => {
    const split = splitFullName(viewer?.name ?? "");
    return {
      prefix: split.prefix,
      firstName: split.firstName,
      middleName: split.middleName,
      lastName: split.lastName,
      department: viewer?.department ?? "",
    };
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!viewer) return;
    const split = splitFullName(viewer.name);
    setForm({
      prefix: split.prefix,
      firstName: split.firstName,
      middleName: split.middleName,
      lastName: split.lastName,
      department: viewer.department,
    });
  }, [viewer]);

  if (!viewer) return null;
  const canManageSystemAdmin = viewer.role === "admin" || viewer.isSuperAdmin;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !viewer) return;
    setBusy(true);
    setErrors({});

    const fullName = joinFullName({
      firstName: form.firstName,
      middleName: form.middleName,
      lastName: form.lastName,
    });
    const storedName = viewer.isSuperAdmin && form.prefix ? `${form.prefix} ${fullName}` : fullName;

    const result = await updateProfileFn({
      data: {
        name: storedName,
        department: form.department,
      },
    });
    setBusy(false);
    if (!result.ok) {
      setErrors(result.fieldErrors ?? {});
      toast.error(result.error);
      return;
    }
    toast.success("Profile saved. New requests will use this name.");
    await router.invalidate();
  }

  const accountContent = (
    <div className="grid gap-4 lg:grid-cols-[1fr_20rem]">
      <Section title="Account">
        <form className="grid gap-4 sm:grid-cols-2" onSubmit={save} noValidate>
          {viewer.isSuperAdmin && (
            <div className="sm:col-span-2">
              <Label htmlFor="profile-prefix">Name prefix</Label>
              <select
                id="profile-prefix"
                className="mt-1 h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                value={form.prefix}
                onChange={(event) => setForm({ ...form, prefix: event.target.value })}
                aria-label="Name prefix"
              >
                <option value="">No prefix</option>
                <option value="Mr.">Mr.</option>
                <option value="Ms.">Ms.</option>
                <option value="Mrs.">Mrs.</option>
                <option value="Mx.">Mx.</option>
                <option value="Dr.">Dr.</option>
                <option value="Atty.">Atty.</option>
              </select>
              <p className="mt-1 text-xs text-muted-foreground">
                Used on official records and signatures.
              </p>
            </div>
          )}
          <div>
            <Label htmlFor="profile-first-name">First name</Label>
            <Input
              id="profile-first-name"
              className="mt-1"
              maxLength={60}
              value={form.firstName}
              onChange={(event) => setForm({ ...form, firstName: event.target.value })}
              aria-invalid={Boolean(errors["name"])}
            />
            {errors["name"] && <p className="mt-1 text-sm text-destructive">{errors["name"]}</p>}
          </div>
          <div>
            <Label htmlFor="profile-middle-name">Middle name</Label>
            <Input
              id="profile-middle-name"
              className="mt-1"
              maxLength={60}
              value={form.middleName}
              onChange={(event) => setForm({ ...form, middleName: event.target.value })}
            />
          </div>
          <div>
            <Label htmlFor="profile-last-name">Last name</Label>
            <Input
              id="profile-last-name"
              className="mt-1"
              maxLength={60}
              value={form.lastName}
              onChange={(event) => setForm({ ...form, lastName: event.target.value })}
              aria-invalid={Boolean(errors["name"])}
            />
            {errors["name"] && <p className="mt-1 text-sm text-destructive">{errors["name"]}</p>}
          </div>
          <dl>
            <Field label="Role">{ROLE_TITLES[viewer.role]}</Field>
          </dl>
          <div className="sm:col-span-2">
            <Label htmlFor="profile-department">Department / Office</Label>
            <Input
              id="profile-department"
              className="mt-1"
              maxLength={190}
              value={form.department}
              onChange={(event) => setForm({ ...form, department: event.target.value })}
              aria-invalid={Boolean(errors["department"])}
            />
            {errors["department"] && (
              <p className="mt-1 text-sm text-destructive">{errors["department"]}</p>
            )}
          </div>
          <div className="sm:col-span-2">
            <Label htmlFor="profile-email">Email</Label>
            <Input
              id="profile-email"
              type="email"
              className="mt-1"
              value={viewer.email}
              readOnly
              aria-describedby="profile-email-help"
            />
          </div>
          <div className="sm:col-span-2">
            <Button type="submit" disabled={busy}>
              {busy ? <ButtonLoading label="Saving" /> : "Save profile"}
            </Button>
          </div>
        </form>
      </Section>
      <aside className="panel h-fit p-4 text-sm">
        <p className="font-medium">Password</p>
        <p className="mt-1 text-muted-foreground">
          Change your password regularly, especially if your account was issued an initial one.
        </p>
        <Button asChild variant="outline" className="mt-3">
          <Link to="/change-password">Change password</Link>
        </Button>
      </aside>
    </div>
  );

  const activeSection: "account" | ProfileTab =
    canManageSystemAdmin && search.tab
      ? search.tab === "system-access" && !viewer.isSuperAdmin
        ? "account"
        : search.tab
      : "account";

  const headers: Record<"account" | ProfileTab, { title: string; description: string }> = {
    account: {
      title: "My Profile",
      description: "Your institutional account details and password.",
    },
    accounts: {
      title: "Registered Accounts",
      description:
        "Browse employees by Non-Teaching, Basic Education, or College. Click any account to view details, unlock, or reset password.",
    },
    "vehicle-trip-ticket": {
      title: "Transportation Settings",
      description:
        "Manage Vehicle Trip Ticket signatory accounts, approval assignments, and contact numbers.",
    },
    coe: {
      title: "COE Processors",
      description:
        "Add COE processors, manage HRDO administrator access, and reset processor passwords.",
    },
    "permission-slip": {
      title: "Permission Slip Approvers",
      description:
        "Manage Permission Slip approvers. Every active signatory may approve or reject; the first decision takes effect.",
    },
    "system-access": {
      title: "System Access",
      description:
        "Assign Super Admin access or grant read-only access to the Permission Slip queue.",
    },
  };

  const header = headers[activeSection];

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4">
      <PageHeader title={header.title} description={header.description} />

      {activeSection === "account" && accountContent}

      {activeSection === "accounts" && (
        <RegisteredAccountsSettings
          currentUserId={viewer.id}
          isSuperAdmin={Boolean(viewer.isSuperAdmin)}
        />
      )}

      {activeSection === "vehicle-trip-ticket" && (
        <div className="space-y-4">
          <SignatoryAccountsSettings />
          <SignatoryAssignmentSettings />
          <PhoneDirectorySettings />
        </div>
      )}

      {activeSection === "coe" && <HrdoProcessorSettings canCreateAdmin canResetPasswords />}

      {activeSection === "permission-slip" && <PermissionSignatorySettings />}

      {activeSection === "system-access" && viewer.isSuperAdmin && (
        <SystemAccessSettings currentUserId={viewer.id} />
      )}
    </div>
  );
}
