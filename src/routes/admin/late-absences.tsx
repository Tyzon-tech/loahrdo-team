import { useState } from "react";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, RefreshCw, Search } from "lucide-react";
import { AttendanceShell } from "@/components/attendance/AttendanceShell";
import { Section, EmptyState } from "@/components/app/PageHeader";
import { LoadingScreen } from "@/components/app/LoadingPanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { unwrap } from "@/lib/api";
import { attendanceAdminAllowed } from "@/lib/attendance-access";
import { ATTENDANCE_REFRESH_MS, DEPARTMENT_LABELS } from "@/lib/attendance";
import { STAFF_GROUPS, type StaffGroup } from "@/lib/late-absences";
import { listAttendanceAdminFn, approveAttendanceClaimFn } from "@/server-functions";
import { AttendanceWorkbookRegistry } from "@/components/attendance/AttendanceWorkbookRegistry";

const PAGE_SIZE = 15;
type AdminTab = "records" | "workbooks" | "claims" | "explanations" | "logs";

export const Route = createFileRoute("/admin/late-absences")({
  beforeLoad: ({ context }) => {
    if (!context.attendanceViewer)
      throw redirect({
        to: "/leaves/login",
        search: { redirect: "/admin/late-absences", error: undefined },
      });
    if (!attendanceAdminAllowed(context.attendanceViewer)) throw redirect({ to: "/leaves" });
    if (
      context.attendanceViewer.mustChangePassword ||
      context.attendanceViewer.needsProfileCompletion
    )
      throw redirect({ to: "/leaves/account" });
  },
  head: () => ({ meta: [{ title: "Attendance & Leave Administration | LOA HRDO Desk" }] }),
  component: AdminAttendancePage,
});

function AdminAttendancePage() {
  const { attendanceViewer } = Route.useRouteContext();
  if (!attendanceViewer) return null;
  return (
    <AttendanceShell user={attendanceViewer}>
      <AttendanceAdmin actorId={attendanceViewer.id} />
    </AttendanceShell>
  );
}

function AttendanceAdmin({ actorId }: { actorId: string }) {
  const cache = useQueryClient();
  const [tab, setTab] = useState<AdminTab>("records");
  const [selection, setSelection] = useState<Record<string, string>>({});
  const [groupFilter, setGroupFilter] = useState<"ALL" | StaffGroup>("ALL");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const result = useQuery({
    queryKey: ["attendance-admin", actorId],
    queryFn: () => unwrap(listAttendanceAdminFn({ data: {} })),
    refetchInterval: ATTENDANCE_REFRESH_MS,
    refetchIntervalInBackground: false,
  });

  if (result.isPending) return <LoadingScreen label="Loading attendance administration" />;
  if (result.isError)
    return (
      <Section title="Attendance & Leave Administration">
        <p role="alert">We couldn&apos;t load the administration panel.</p>
        <Button variant="outline" className="mt-3 min-h-11" onClick={() => void result.refetch()}>
          Try again
        </Button>
      </Section>
    );

  const data = result.data;
  const query = search.trim().toLowerCase();
  const filteredEmployees = data.employees.filter((emp) => {
    if (groupFilter !== "ALL" && emp.departmentGroup !== groupFilter) return false;
    if (query && !emp.fullName.toLowerCase().includes(query)) return false;
    return true;
  });
  const totalPages = Math.max(1, Math.ceil(filteredEmployees.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const visibleEmployees = filteredEmployees.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );

  const countFor = (group: StaffGroup) =>
    data.employees.filter((emp) => emp.departmentGroup === group).length;

  async function approve(claimId: string, profileId: string) {
    if (busy || !profileId) return;
    setBusy(true);
    setError("");
    try {
      await unwrap(approveAttendanceClaimFn({ data: { claimId, profileId } }));
      await cache.invalidateQueries({ queryKey: ["attendance-admin"] });
      await cache.invalidateQueries({ queryKey: ["my-attendance"] });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Unable to approve the claim.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b pb-4">
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            Lyceum of Alabang · HRDO
          </p>
          <h1 className="mt-0.5 text-2xl font-semibold tracking-tight text-foreground">
            Attendance &amp; Leave Records
          </h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Live employee records synchronized from registered Microsoft Excel trackers.
          </p>
        </div>
        <Button variant="outline" className="min-h-10" onClick={() => void result.refetch()}>
          <RefreshCw className="mr-1.5 h-4 w-4" aria-hidden />
          Refresh
        </Button>
      </header>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          { key: "ALL" as const, label: "All Employees", count: data.employees.length },
          ...STAFF_GROUPS.map((g) => ({
            key: g,
            label: DEPARTMENT_LABELS[g],
            count: countFor(g),
          })),
        ].map((card) => {
          const active = tab === "records" && groupFilter === card.key;
          return (
            <button
              key={card.key}
              type="button"
              onClick={() => {
                setTab("records");
                setGroupFilter(card.key);
                setPage(1);
              }}
              className={`flex flex-col items-start rounded-lg border px-4 py-3 text-left transition-colors ${
                active
                  ? "border-primary bg-primary/[0.04]"
                  : "border-border bg-card hover:bg-muted/30"
              }`}
            >
              <span className="text-xs font-medium text-muted-foreground">{card.label}</span>
              <span className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
                {card.count}
              </span>
            </button>
          );
        })}
      </div>

      <nav aria-label="HR Administration sections" className="flex flex-wrap gap-1 border-b">
        {[
          { id: "records" as const, label: "Employees", count: data.employees.length },
          { id: "workbooks" as const, label: "Excel Workbooks", count: null },
          { id: "claims" as const, label: "Account Linking", count: data.claims.length },
          { id: "explanations" as const, label: "Explanations", count: data.explanations.length },
          { id: "logs" as const, label: "Sync Logs", count: data.logs.length },
        ].map((item) => {
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`-mb-px inline-flex min-h-10 items-center gap-1.5 border-b-2 px-3.5 py-2 text-sm font-medium transition-colors ${
                active
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              <span>{item.label}</span>
              {item.count !== null && (
                <span className="text-xs tabular-nums text-muted-foreground">({item.count})</span>
              )}
            </button>
          );
        })}
      </nav>

      {error && (
        <p
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive"
        >
          {error}
        </p>
      )}

      {tab === "records" && (
        <section className="overflow-hidden rounded-lg border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
            <div>
              <h2 className="text-sm font-semibold text-foreground">
                Employees ({filteredEmployees.length})
              </h2>
              <p className="text-xs text-muted-foreground">
                EL, SL, and VL credits come from Excel formulas; Birthday Leave is tracked per
                profile.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
                <Input
                  type="search"
                  aria-label="Search employee by name"
                  placeholder="Search name…"
                  className="h-9 w-56 pl-8 text-sm"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPage(1);
                  }}
                />
              </div>
              <select
                aria-label="Filter employees by classification"
                className="h-9 rounded-md border bg-background px-2.5 text-sm"
                value={groupFilter}
                onChange={(event) => {
                  setGroupFilter(event.target.value as "ALL" | StaffGroup);
                  setPage(1);
                }}
              >
                <option value="ALL">All classifications ({data.employees.length})</option>
                {STAFF_GROUPS.map((group) => (
                  <option key={group} value={group}>
                    {DEPARTMENT_LABELS[group]} ({countFor(group)})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {visibleEmployees.length === 0 ? (
            <div className="p-8">
              <EmptyState title="No employee records match your search." />
            </div>
          ) : (
            <>
              <div
                className="overflow-x-auto"
                tabIndex={0}
                aria-label="Attendance and leave records; scroll horizontally to view all columns"
              >
                <table className="data-table w-full min-w-[780px] text-left text-sm">
                  <caption className="sr-only">
                    Employee attendance records and remaining leave credits
                  </caption>
                  <thead className="border-b bg-muted/30 text-xs font-medium text-muted-foreground">
                    <tr>
                      <th scope="col" className="px-4 py-2.5">
                        Employee
                      </th>
                      <th scope="col" className="px-4 py-2.5">
                        Used (Mo / Yr)
                      </th>
                      <th scope="col" className="px-4 py-2.5">
                        Remaining (EL · SL · VL · BL)
                      </th>
                      <th scope="col" className="px-4 py-2.5">
                        Active Records
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {visibleEmployees.map((employee) => (
                      <tr key={employee.id} className="hover:bg-muted/20">
                        <th scope="row" className="px-4 py-3 font-medium text-foreground">
                          <span className="block">{employee.fullName}</span>
                          <span className="text-xs font-normal text-muted-foreground">
                            {DEPARTMENT_LABELS[employee.departmentGroup]} · Row{" "}
                            {employee.sheetRowNumber}
                          </span>
                        </th>
                        <td className="whitespace-nowrap px-4 py-3 tabular-nums">
                          {employee.leavesThisMonth} / {employee.leavesThisYear}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 tabular-nums">
                          <span className="text-muted-foreground">EL</span> {employee.remainingEl} ·{" "}
                          <span className="text-muted-foreground">SL</span> {employee.remainingSl} ·{" "}
                          <span className="text-muted-foreground">VL</span> {employee.remainingVl} ·{" "}
                          <span className="text-muted-foreground">BL</span> {employee.remainingBl}
                        </td>
                        <td className="px-4 py-3 text-xs text-muted-foreground">
                          {employee.incidents.length === 0 ? (
                            "—"
                          ) : (
                            <span>
                              {employee.incidents
                                .slice(0, 5)
                                .map((inc) => `${inc.date} ${inc.code} (${inc.creditedDays}d)`)
                                .join(", ")}
                              {employee.incidents.length > 5
                                ? ` +${employee.incidents.length - 5} more`
                                : ""}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3 text-sm">
                <p className="text-xs text-muted-foreground">
                  Showing {(currentPage - 1) * PAGE_SIZE + 1}–
                  {Math.min(currentPage * PAGE_SIZE, filteredEmployees.length)} of{" "}
                  {filteredEmployees.length}
                </p>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={currentPage <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    <ChevronLeft className="mr-1 h-4 w-4" aria-hidden />
                    Previous
                  </Button>
                  <span className="px-1 text-xs tabular-nums text-muted-foreground">
                    Page {currentPage} of {totalPages}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={currentPage >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  >
                    Next
                    <ChevronRight className="ml-1 h-4 w-4" aria-hidden />
                  </Button>
                </div>
              </div>
            </>
          )}
        </section>
      )}

      {tab === "workbooks" && <AttendanceWorkbookRegistry />}

      {tab === "claims" && (
        <Section title="Account Linking Queue">
          {data.claims.length === 0 ? (
            <EmptyState title="No pending account linking requests." />
          ) : (
            <div className="space-y-3">
              {data.claims.map((claim) => {
                const available = claim.candidates.filter((p) => !p.claimed);
                const chosen =
                  selection[claim.id] ??
                  (claim.status !== "DUPLICATE_REVIEW_REQUIRED" &&
                  claim.candidates.length === 1 &&
                  available.length === 1
                    ? available[0]!.id
                    : "");
                return (
                  <div key={claim.id} className="rounded-lg border bg-card p-4 text-sm">
                    <div className="flex flex-wrap justify-between gap-2">
                      <div>
                        <p className="font-medium text-foreground">
                          {claim.accountName} · {claim.email}
                        </p>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          Submitted: {claim.submittedName} · {DEPARTMENT_LABELS[claim.group]}
                        </p>
                      </div>
                      <span className="text-xs font-medium text-muted-foreground">
                        {claim.status.replaceAll("_", " ")}
                      </span>
                    </div>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <select
                        aria-label={`Exact STAFF row for ${claim.email}`}
                        className="h-10 min-w-0 max-w-full flex-1 rounded-md border bg-background px-3 text-sm"
                        disabled={busy}
                        value={chosen}
                        onChange={(event) =>
                          setSelection((current) => ({
                            ...current,
                            [claim.id]: event.target.value,
                          }))
                        }
                      >
                        <option value="">Select the verified STAFF row</option>
                        {claim.candidates.map((profile) => (
                          <option key={profile.id} value={profile.id} disabled={profile.claimed}>
                            Row {profile.row}: {profile.name}
                            {profile.claimed ? " (already linked)" : ""}
                          </option>
                        ))}
                      </select>
                      <Button
                        className="min-h-10"
                        disabled={busy || !chosen}
                        onClick={() => void approve(claim.id, chosen)}
                      >
                        Approve link
                      </Button>
                    </div>
                    {available.length === 0 && (
                      <p className="mt-2 text-xs text-muted-foreground">
                        No available matching row. Confirm the employee&apos;s name and
                        classification in Excel first.
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Section>
      )}

      {tab === "explanations" && (
        <Section title="Employee Explanations">
          {data.explanations.length === 0 ? (
            <EmptyState title="No incident explanations yet." />
          ) : (
            <ul className="divide-y">
              {data.explanations.map((item) => (
                <li key={item.id} className="py-3 text-sm">
                  <p className="font-medium text-foreground">
                    {item.name}{" "}
                    <span className="font-normal text-muted-foreground">· {item.email}</span>
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {item.date} · {item.code} · Acknowledged {item.acknowledgedAt}
                    {!item.current && " · Previous revision"}
                  </p>
                  <p className="mt-1.5 whitespace-pre-wrap text-foreground">{item.explanation}</p>
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}

      {tab === "logs" && (
        <Section title="Sync Audit Logs">
          {data.logs.length === 0 ? (
            <EmptyState title="No sync runs yet." />
          ) : (
            <div className="overflow-x-auto">
              <table className="data-table w-full min-w-[720px] text-left text-sm">
                <caption className="sr-only">Latest 50 attendance sync attempts</caption>
                <thead className="border-b bg-muted/30 text-xs font-medium text-muted-foreground">
                  <tr>
                    {["Started", "Tracker", "Status", "Rows", "Changes", "Message"].map(
                      (heading) => (
                        <th key={heading} scope="col" className="px-3 py-2">
                          {heading}
                        </th>
                      ),
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {data.logs.map((log) => (
                    <tr key={log.id}>
                      <td className="whitespace-nowrap px-3 py-2.5">{log.startedAt}</td>
                      <td className="px-3 py-2.5">{DEPARTMENT_LABELS[log.group]}</td>
                      <td className="px-3 py-2.5 font-medium">{log.status}</td>
                      <td className="px-3 py-2.5 tabular-nums">{log.rows}</td>
                      <td className="px-3 py-2.5 tabular-nums">{log.changes}</td>
                      <td className="px-3 py-2.5 text-muted-foreground">{log.message ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>
      )}
    </div>
  );
}
