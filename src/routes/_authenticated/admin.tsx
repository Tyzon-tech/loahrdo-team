import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowUpRight,
  BarChart3,
  ClipboardCheck,
  Images,
  KeyRound,
  PhoneCall,
  RefreshCw,
  Users,
} from "lucide-react";
import { PageHeader, Section } from "@/components/app/PageHeader";
import { canAccessAdminPortal } from "@/lib/access";
import { ROLE_TITLES } from "@/lib/workflow";
import { SITE } from "@/lib/site";
import { unwrap } from "@/lib/api";
import { cn } from "@/lib/utils";
import { listAdminOperationsOverviewFn, listSuperAdminOverviewFn } from "@/server-functions";
import { Button } from "@/components/ui/button";

export const Route = createFileRoute("/_authenticated/admin")({
  beforeLoad: ({ context }) => {
    if (
      !context.viewer ||
      !canAccessAdminPortal(context.viewer.role, context.viewer.isSuperAdmin)
    ) {
      throw redirect({ to: "/dashboard" });
    }
  },
  head: () => ({
    meta: [
      { title: `Admin Dashboard | ${SITE.name}` },
      { name: "description", content: "Manage Lyceum of Alabang systems from one dashboard." },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: AdminDashboard,
});

type Counts = { pending: number; completed: number; rejected: number };
type ModuleRow = { label: string; counts: Counts; note?: string };
type Stat = { label: string; value: number; hint: string; tone?: "attention" };

function sumCounts(rows: Counts[]): Counts {
  return rows.reduce(
    (acc, row) => ({
      pending: acc.pending + row.pending,
      completed: acc.completed + row.completed,
      rejected: acc.rejected + row.rejected,
    }),
    { pending: 0, completed: 0, rejected: 0 },
  );
}

function AdminDashboard() {
  const { viewer } = Route.useRouteContext();
  const isSuperAdmin = Boolean(viewer?.isSuperAdmin);
  const overview = useQuery({
    queryKey: ["super-admin-overview"],
    queryFn: () => unwrap(listSuperAdminOverviewFn()),
    enabled: isSuperAdmin,
    staleTime: 30_000,
  });
  const operations = useQuery({
    queryKey: ["admin-operations-overview"],
    queryFn: () => unwrap(listAdminOperationsOverviewFn()),
    enabled: Boolean(viewer?.role === "admin" && !isSuperAdmin),
    staleTime: 30_000,
  });
  if (!viewer) return null;

  const active = isSuperAdmin ? overview : operations;
  const lateNote = "Open discrepancy flags";

  let stats: Stat[] = [];
  let modules: ModuleRow[] = [];
  if (isSuperAdmin && overview.data) {
    const { totals, modules: m } = overview.data;
    modules = [
      { label: "Vehicle Trip Ticket", counts: m.transportation },
      { label: "Certificate of Employment", counts: m.coe },
      { label: "Permission Slip", counts: m.permissionSlip },
      { label: "Late & Absences", counts: m.lateAbsences, note: lateNote },
    ];
    const locked = Math.max(totals.users - totals.activeUsers, 0);
    stats = [
      {
        label: "Pending",
        value: totals.pending,
        hint: "Requests still in approval",
        tone: "attention",
      },
      { label: "Completed", value: totals.completed, hint: "Approved or released" },
      { label: "Returned / Rejected", value: totals.rejected, hint: "Sent back or declined" },
      {
        label: "User accounts",
        value: totals.users,
        hint: `${totals.activeUsers} active · ${locked} locked`,
      },
      { label: "Employees", value: totals.employees, hint: "Registered in HRDO" },
    ];
  } else if (!isSuperAdmin && operations.data) {
    const { totals: t, employees } = operations.data;
    const requestModules = [t.transportation, t.coe, t.permissionSlip];
    const sum = sumCounts(requestModules);
    modules = [
      { label: "Vehicle Trip Ticket", counts: t.transportation },
      { label: "Certificate of Employment", counts: t.coe },
      { label: "Permission Slip", counts: t.permissionSlip },
      { label: "Late & Absences", counts: t.lateAbsences, note: lateNote },
    ];
    stats = [
      {
        label: "Pending",
        value: sum.pending,
        hint: "Requests still in approval",
        tone: "attention",
      },
      { label: "Completed", value: sum.completed, hint: "Approved or released" },
      { label: "Returned / Rejected", value: sum.rejected, hint: "Sent back or declined" },
      {
        label: "All requests",
        value: requestModules.reduce((total, row) => total + row.total, 0),
        hint: "Vehicle, COE, and Permission Slip",
      },
      { label: "Employees", value: employees, hint: "Registered in HRDO" },
    ];
  }

  return (
    <div className="mx-auto w-full max-w-7xl space-y-5">
      <PageHeader
        title={isSuperAdmin ? "Super Admin Dashboard" : "Admin Dashboard"}
        description={
          isSuperAdmin
            ? "Request status across all modules, user accounts, and system access changes."
            : "Request status across all modules and quick access to records."
        }
        actions={
          <div className="flex w-full items-center justify-between gap-3 sm:w-auto">
            {active.dataUpdatedAt > 0 && (
              <span className="text-xs text-muted-foreground" aria-live="polite">
                Updated {formatTime(active.dataUpdatedAt)}
              </span>
            )}
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => void active.refetch()}
              disabled={active.isFetching}
            >
              <RefreshCw
                className={cn("mr-2 h-4 w-4", active.isFetching && "animate-spin")}
                aria-hidden
              />
              Refresh
            </Button>
          </div>
        }
      />

      {active.isPending ? (
        <div className="h-28 animate-pulse rounded-xl border bg-muted/40" aria-hidden />
      ) : active.isError || !active.data ? (
        <div role="alert" className="rounded-xl border border-destructive/30 bg-danger-soft p-5">
          <p className="font-semibold">The dashboard summary could not be loaded.</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Check your connection, then try again.
          </p>
          <Button
            type="button"
            variant="outline"
            className="mt-3 min-h-11"
            onClick={() => void active.refetch()}
          >
            Try again
          </Button>
        </div>
      ) : (
        <>
          <StatStrip stats={stats} />

          <div className="grid gap-5 lg:grid-cols-[minmax(0,1.6fr)_minmax(260px,.7fr)]">
            <Section title="Requests by module">
              <ModuleTable rows={modules} />
            </Section>

            <div className="space-y-5">
              <Section title="Shortcuts">
                <ul className="-my-1 divide-y">
                  <Shortcut
                    to="/trip-archive"
                    icon={<BarChart3 />}
                    label="Trip archive & analytics"
                  />
                  <Shortcut to="/receipts" icon={<Images />} label="Receipts archive" />
                  <Shortcut
                    to="/admin/late-absences"
                    icon={<ClipboardCheck />}
                    label="Late & absences"
                  />
                  <Shortcut
                    to="/phone-directory"
                    icon={<PhoneCall />}
                    label="LOA phone directory"
                  />
                  <Shortcut
                    to="/profile"
                    search={{ portal: undefined, tab: "accounts" }}
                    icon={<Users />}
                    label="Registered accounts"
                  />
                  {isSuperAdmin && (
                    <Shortcut
                      to="/profile"
                      search={{ portal: undefined, tab: "system-access" }}
                      icon={<KeyRound />}
                      label="Manage system access"
                    />
                  )}
                </ul>
              </Section>

              {isSuperAdmin && overview.data && (
                <Section title="Recent registrations">
                  {overview.data.recentUsers.length ? (
                    <ul className="-my-2 divide-y">
                      {overview.data.recentUsers.map((user) => (
                        <li key={user.id} className="flex min-w-0 items-center gap-3 py-2.5">
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-bold text-primary">
                            {initials(user.name)}
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium">{user.name}</p>
                            <p className="truncate text-xs text-muted-foreground">
                              {user.isSuperAdmin
                                ? "Super Admin"
                                : (ROLE_TITLES[user.role] ?? user.role)}
                              {user.isPermissionSlipAdmin && " · Permission Slip Admin"}
                            </p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-sm text-muted-foreground">No registered users yet.</p>
                  )}
                </Section>
              )}
            </div>
          </div>

          {isSuperAdmin && overview.data && (
            <Section
              title="System access changes"
              actions={
                <Link
                  to="/profile"
                  search={{ portal: undefined, tab: "system-access" }}
                  className="inline-flex min-h-9 items-center text-sm font-medium text-primary hover:underline"
                >
                  Manage access
                </Link>
              }
            >
              {overview.data.recentAccess.length ? (
                <ul className="-my-2 divide-y">
                  {overview.data.recentAccess.slice(0, 6).map((activity, index) => {
                    const granted = activity.action === "granted";
                    return (
                      <li
                        key={`${activity.happenedAt}-${index}`}
                        className="flex min-w-0 flex-col gap-1 py-2.5 sm:flex-row sm:items-center sm:gap-3"
                      >
                        <span
                          className={cn(
                            "inline-flex w-fit shrink-0 rounded-sm px-1.5 py-0.5 text-xs font-medium",
                            granted
                              ? "bg-success-soft text-success"
                              : "bg-danger-soft text-destructive",
                          )}
                        >
                          {granted ? "Granted" : "Revoked"}
                        </span>
                        <p className="min-w-0 flex-1 text-sm">
                          <span className="font-medium">
                            {accessLabel(activity.roleKey, activity.moduleKey)}
                          </span>{" "}
                          <span className="text-muted-foreground">
                            {granted ? "to" : "from"} {activity.targetEmail}
                          </span>
                        </p>
                        <p className="shrink-0 text-xs text-muted-foreground">
                          by {activity.actorName} · {formatActivityDate(activity.happenedAt)}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No access changes have been recorded.
                </p>
              )}
            </Section>
          )}
        </>
      )}
    </div>
  );
}

function StatStrip({ stats }: { stats: Stat[] }) {
  return (
    <section aria-label="Summary" className="overflow-hidden rounded-xl border bg-border">
      <dl className="grid grid-cols-2 gap-px sm:grid-cols-5">
        {stats.map((stat) => (
          <div
            key={stat.label}
            className="min-w-0 bg-card p-4 first:col-span-2 sm:first:col-span-1"
          >
            <dt className="text-xs font-medium text-muted-foreground">{stat.label}</dt>
            <dd
              className={cn(
                "mt-1 text-2xl font-semibold tabular-nums",
                stat.tone === "attention" && stat.value > 0 && "text-primary",
              )}
            >
              {stat.value.toLocaleString("en-PH")}
            </dd>
            <dd className="mt-0.5 truncate text-xs text-muted-foreground">{stat.hint}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function ModuleTable({ rows }: { rows: ModuleRow[] }) {
  return (
    <div className="-mx-4 -my-4 overflow-x-auto">
      <table className="w-full min-w-[480px] text-sm">
        <thead>
          <tr className="border-b text-left text-xs text-muted-foreground">
            <th scope="col" className="px-4 py-2.5 font-medium">
              Module
            </th>
            <th scope="col" className="px-4 py-2.5 text-right font-medium">
              Pending
            </th>
            <th scope="col" className="px-4 py-2.5 text-right font-medium">
              Completed
            </th>
            <th scope="col" className="px-4 py-2.5 text-right font-medium">
              Returned / Rejected
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map((row) => (
            <tr key={row.label}>
              <th scope="row" className="px-4 py-3 text-left font-medium">
                {row.label}
                {row.note && (
                  <span className="block text-xs font-normal text-muted-foreground">
                    {row.note}
                  </span>
                )}
              </th>
              <td className="px-4 py-3 text-right font-semibold tabular-nums">
                {row.counts.pending}
              </td>
              <td className="px-4 py-3 text-right tabular-nums">
                {row.note ? <Dash /> : row.counts.completed}
              </td>
              <td className="px-4 py-3 text-right tabular-nums">
                {row.note ? <Dash /> : row.counts.rejected}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="border-t px-4 py-2.5 text-xs text-muted-foreground">
        Pending means the request is still moving through approval. Vehicle requests that were sent
        back to the requestor count as Returned.
      </p>
    </div>
  );
}

function Dash() {
  return (
    <span className="text-muted-foreground" aria-label="Not applicable">
      —
    </span>
  );
}

function Shortcut({
  to,
  search,
  icon,
  label,
}: {
  to: "/trip-archive" | "/receipts" | "/admin/late-absences" | "/phone-directory" | "/profile";
  search?: { portal: undefined; tab: "system-access" | "accounts" };
  icon: ReactNode;
  label: string;
}) {
  return (
    <li>
      <Link
        to={to}
        {...(search ? { search } : {})}
        className="-mx-2 flex min-h-11 items-center gap-2.5 rounded-md px-2 text-sm font-medium hover:bg-muted/50 focus-visible:bg-muted/50"
      >
        <span className="text-muted-foreground [&>svg]:h-4 [&>svg]:w-4" aria-hidden>
          {icon}
        </span>
        <span className="flex-1">{label}</span>
        <ArrowUpRight className="h-4 w-4 text-primary" aria-hidden />
      </Link>
    </li>
  );
}

function accessLabel(roleKey: string, moduleKey: string) {
  if (roleKey === "super_admin") return "Super Admin";
  if (moduleKey === "permission_slips") return "Permission Slip Admin";
  return roleKey.replaceAll("_", " ");
}

function initials(name: string) {
  return name
    .replace(/^(Mr\.|Ms\.|Mrs\.|Mx\.|Dr\.|Atty\.)\s+/i, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
}

function formatTime(timestamp: number) {
  return new Intl.DateTimeFormat("en-PH", { timeStyle: "short" }).format(timestamp);
}

function formatActivityDate(value: string) {
  const date = new Date(String(value).replace(" ", "T"));
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("en-PH", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}
