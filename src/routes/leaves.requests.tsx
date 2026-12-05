import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Printer, ArrowLeft, Check, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { SignaturePad, type SignatureValue } from "@/components/app/SignaturePad";
import { ButtonLoading, LoadingScreen } from "@/components/app/LoadingPanel";
import {
  LeaveBand,
  LeaveFormFooter,
  LeaveFormHeader,
  LeaveFormReceipt,
  LeaveNotes,
  PaperCheck,
} from "@/components/attendance/LeaveFormReceipt";
import { LEAVE_TYPES, leaveRequestBounds, leaveStatusLabel, type LeaveRequest } from "@/lib/leaves";
import { attendanceAdminAllowed } from "@/lib/attendance-access";
import { fmtDate } from "@/lib/format";
import { unwrap } from "@/lib/api";
import {
  listLeavesFn,
  getLeaveFn,
  createLeaveFn,
  decideLeaveFn,
  leaveReportingLinesFn,
  saveLeaveReportingLineFn,
} from "@/server-functions";

export const Route = createFileRoute("/leaves/requests")({ component: LeaveApplications });
function ReportingLines({ busy, save }: { busy: boolean; save: (data: unknown) => Promise<void> }) {
  const result = useQuery({
    queryKey: ["leave-applications", "reporting-lines"],
    queryFn: () => unwrap(leaveReportingLinesFn()),
  });
  const [employeeId, setEmployee] = useState(""),
    [supervisorId, setSupervisor] = useState(""),
    [isHead, setHead] = useState(false),
    [missingOnly, setMissingOnly] = useState(false);
  const users = result.data?.users ?? [];
  const assigned = new Map((result.data?.lines ?? []).map((line) => [line.employeeId, line]));
  const userById = new Map(users.map((user) => [user.id, user]));
  const required = users.filter((user) => !user.routesToPresident);
  const coveredCount = required.filter((user) => assigned.has(user.id)).length;
  const missingCount = required.length - coveredCount;
  const visibleUsers = missingOnly ? required.filter((user) => !assigned.has(user.id)) : users;
  function edit(employee: (typeof users)[number]) {
    const line = assigned.get(employee.id);
    setEmployee(employee.id);
    setSupervisor(line?.supervisorId ?? "");
    setHead(line?.isHead ?? false);
  }
  return (
    <details className="rounded-lg border bg-card p-4">
      <summary className="cursor-pointer font-semibold">
        HR settings: employee reporting lines
      </summary>
      <p className="my-3 text-sm text-muted-foreground">
        Assign each employee’s actual immediate supervisor. Department heads always go to the
        President / CEO. Changes apply to new applications; submitted applications retain their
        assigned reviewer.
      </p>
      {result.isPending ? (
        <p>Loading accounts…</p>
      ) : result.isError ? (
        <p role="alert">
          Unable to load reporting lines.{" "}
          <Button variant="link" onClick={() => void result.refetch()}>
            Try again
          </Button>
        </p>
      ) : (
        <div className="space-y-5">
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              void save({ employeeId, supervisorId, isHead });
            }}
          >
            <fieldset disabled={busy} className="grid gap-4 sm:grid-cols-2">
              <legend className="sr-only">Reporting line assignment</legend>
              <div className="space-y-2">
                <Label htmlFor="leave-employee">Employee</Label>
                <select
                  id="leave-employee"
                  required
                  className="h-11 w-full rounded-md border bg-background px-3 text-sm"
                  value={employeeId}
                  onChange={(e) => {
                    const employee = userById.get(e.target.value);
                    if (employee) edit(employee);
                    else {
                      setEmployee("");
                      setSupervisor("");
                      setHead(false);
                    }
                  }}
                >
                  <option value="">Select an employee</option>
                  {users.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name} · {u.department}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="leave-supervisor">Immediate supervisor</Label>
                <select
                  id="leave-supervisor"
                  required
                  className="h-11 w-full rounded-md border bg-background px-3 text-sm"
                  value={supervisorId}
                  onChange={(e) => setSupervisor(e.target.value)}
                >
                  <option value="">Select their supervisor</option>
                  {users
                    .filter((u) => u.id !== employeeId)
                    .map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name} · {u.department}
                      </option>
                    ))}
                </select>
              </div>
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={isHead}
                  onChange={(e) => setHead(e.target.checked)}
                />
                This employee is a department head
              </label>
              <Button type="submit" disabled={busy || !employeeId || !supervisorId}>
                {busy ? <ButtonLoading label="Saving" /> : "Save reporting line"}
              </Button>
            </fieldset>
          </form>
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground">
                {coveredCount} of {required.length} employees who need a supervisor are assigned.
                {missingCount ? ` ${missingCount} still need one.` : " All are covered."}
              </p>
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={missingOnly}
                  onChange={(e) => setMissingOnly(e.target.checked)}
                />
                Show only employees without a supervisor
              </label>
            </div>
            <div className="max-h-96 overflow-auto rounded-md border">
              <table className="w-full text-left text-sm">
                <thead className="sticky top-0 bg-muted/80">
                  <tr>
                    <th className="px-3 py-2 font-medium">Employee</th>
                    <th className="px-3 py-2 font-medium">Department</th>
                    <th className="px-3 py-2 font-medium">Immediate supervisor</th>
                    <th className="px-3 py-2 font-medium">Head</th>
                    <th className="px-3 py-2">
                      <span className="sr-only">Action</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {visibleUsers.map((u) => {
                    const line = assigned.get(u.id);
                    const supervisor = line ? userById.get(line.supervisorId) : undefined;
                    return (
                      <tr key={u.id}>
                        <td className="px-3 py-2">{u.name}</td>
                        <td className="px-3 py-2">{u.department || "—"}</td>
                        <td className="px-3 py-2">
                          {line ? (
                            (supervisor?.name ?? "Missing account")
                          ) : u.routesToPresident ? (
                            "President / CEO (by role)"
                          ) : (
                            <span className="text-destructive">Not assigned</span>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          {line?.isHead || u.routesToPresident ? "Yes" : "No"}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <Button type="button" variant="link" size="sm" onClick={() => edit(u)}>
                            {line ? "Edit" : "Assign"}
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {visibleUsers.length === 0 && (
              <p className="text-sm text-muted-foreground">
                Every employee who needs a supervisor is assigned.
              </p>
            )}
          </div>
        </div>
      )}
    </details>
  );
}
function LeaveApplications() {
  const cache = useQueryClient();
  const result = useQuery({
    queryKey: ["leave-applications"],
    queryFn: () => unwrap(listLeavesFn()),
    refetchInterval: 15000,
  });
  const [creating, setCreating] = useState(false),
    [selected, setSelected] = useState<string | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [success, setSuccess] = useState<{
      title: string;
      lead: string;
      message: string;
      reference: string;
    } | null>(null);
  const detail = useQuery({
    queryKey: ["leave-applications", "detail", selected],
    queryFn: () => unwrap(getLeaveFn({ data: selected })),
    enabled: Boolean(selected),
    refetchInterval: 15000,
  });
  async function refresh() {
    await cache.invalidateQueries({ queryKey: ["leave-applications"] });
  }
  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await work();
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to save. Try again.");
    } finally {
      setBusy(false);
    }
  }
  if (result.isPending) return <p role="status">Loading leave applications…</p>;
  if (result.isError)
    return (
      <div role="alert">
        <p>Unable to load leave applications.</p>
        <Button onClick={() => void result.refetch()}>Try again</Button>
      </div>
    );
  const { user, requests, profile, requiresPresident, reviewerName, workdayCalendarAvailable } =
    result.data;
  const admin = attendanceAdminAllowed(user);
  const request = selected ? detail.data : undefined;
  const requestBounds = profile ? leaveRequestBounds(profile.cycleStart, profile.cycleEnd) : null;

  if (success) {
    return (
      <main className="coe-success-wrap">
        <section
          className="panel coe-success-card"
          role="status"
          aria-live="polite"
          aria-labelledby="leave-success-title"
        >
          <div className="coe-success-logos" aria-label="Lyceum of Alabang and HRDO">
            <img src="/loa-logo.png" alt="Lyceum of Alabang seal" width={72} height={72} />
            <img
              src="/HRDO%20LOGO.png"
              alt="Human Resources Development Office logo"
              width={72}
              height={72}
            />
          </div>
          <div className="coe-success-icon" aria-hidden="true">
            <Check />
          </div>
          <h1 id="leave-success-title">{success.title}</h1>
          <p className="coe-success-lead">{success.lead}</p>
          <p className="coe-success-message">{success.message}</p>
          <p className="coe-success-reference">
            Leave reference: <strong>{success.reference}</strong>
          </p>
          <div className="coe-success-actions">
            <Button
              onClick={() => {
                setSuccess(null);
                setSelected(success.reference);
              }}
            >
              View leave application
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                setSuccess(null);
                setSelected(null);
                setCreating(false);
              }}
            >
              View all applications
            </Button>
          </div>
        </section>
      </main>
    );
  }

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      {busy && <LoadingScreen label="Processing leave action" mode="overlay" immediate />}
      <header className="flex flex-wrap items-center justify-between gap-4 border-b pb-4">
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            Lyceum of Alabang · HRDO
          </p>
          <h1 className="mt-0.5 text-2xl font-semibold tracking-tight text-foreground">
            Leave Applications
          </h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Official HRDO Leave Form (LOA-HRDO-LF-034, Rev. 01).
          </p>
        </div>
        {!creating && (
          <Button
            className="min-h-10 px-4"
            disabled={
              !profile ||
              !reviewerName ||
              !profile.workingDates?.length ||
              !requestBounds ||
              requestBounds.start > requestBounds.end
            }
            onClick={() => {
              setCreating(true);
              setSelected(null);
            }}
          >
            <Plus className="mr-1.5 size-4" />
            New Leave Form
          </Button>
        )}
      </header>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {profile && !reviewerName && (
        <p role="alert" className="rounded-lg border p-4 text-sm">
          HR must assign your immediate supervisor or configure the President / CEO account before
          you can request leave.
        </p>
      )}
      {profile && !profile.workingDates && (
        <p role="alert" className="rounded-lg border p-4 text-sm">
          {workdayCalendarAvailable
            ? "HR must sync the tracker’s working-day settings before leave dates can be selected."
            : "Leave applications are viewable, but the workday calendar is not installed. HR must apply the leave calendar migration and sync tracker settings before leave can be requested or approved."}
        </p>
      )}
      {profile && profile.workingDates?.length === 0 && (
        <p role="alert" className="rounded-lg border p-4 text-sm">
          The synced tracker contains no working dates. HRDO must verify its working-day settings
          before leave can be requested.
        </p>
      )}
      {requestBounds && requestBounds.start > requestBounds.end && (
        <p role="alert" className="rounded-lg border p-4 text-sm">
          The tracker cycle dates are invalid. HRDO must correct and sync the tracker before new
          leave requests can be submitted.
        </p>
      )}
      {selected && detail.isPending && <p role="status">Loading signed application…</p>}
      {selected && detail.isError && (
        <p role="alert">
          Unable to load this application.{" "}
          <Button variant="link" onClick={() => void detail.refetch()}>
            Try again
          </Button>
        </p>
      )}
      {admin && !selected && !creating && (
        <ReportingLines
          busy={busy}
          save={(data) => act(() => unwrap(saveLeaveReportingLineFn({ data })))}
        />
      )}
      {creating ? (
        <NewLeave
          name={profile!.name}
          cycleStart={profile!.cycleStart}
          cycleEnd={profile!.cycleEnd}
          workingDates={profile!.workingDates}
          balances={profile!.balances}
          president={requiresPresident}
          reviewer={reviewerName}
          busy={busy}
          cancel={() => setCreating(false)}
          submit={(data) =>
            act(async () => {
              const result = await unwrap(createLeaveFn({ data }));
              setCreating(false);
              setSuccess({
                title: "Leave Application Submitted",
                lead: "Your leave application has been sent for review.",
                message: `${reviewerName} and HRDO can review the application in the portal. Check here for the decision.`,
                reference: result.id,
              });
            })
          }
        />
      ) : request ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Button variant="outline" className="min-h-10" onClick={() => setSelected(null)}>
              <ArrowLeft className="mr-1.5 size-4" />
              Back to list
            </Button>
            <div className="flex flex-wrap items-center gap-2">
              {request.medical_certificate && (
                <a
                  className="inline-flex min-h-10 items-center rounded-md border px-3 text-sm font-medium hover:bg-muted/40"
                  download={`medical-certificate-${request.id}.${request.medical_certificate.startsWith("data:application/pdf") ? "pdf" : request.medical_certificate.startsWith("data:image/png") ? "png" : "jpg"}`}
                  href={request.medical_certificate}
                >
                  Medical certificate
                </a>
              )}
              <Button variant="outline" className="min-h-10" onClick={() => window.print()}>
                <Printer className="mr-1.5 size-4" />
                Print / PDF
              </Button>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-4 py-3 text-sm">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span>
                <span className="text-muted-foreground">Status:</span>{" "}
                <strong className="text-foreground">
                  {leaveStatusLabel(request.status, request.president_required)}
                </strong>
              </span>
              <span>
                <span className="text-muted-foreground">
                  {request.president_required ? "President / CEO:" : "Supervisor:"}
                </span>{" "}
                {request.recommender_name}
              </span>
              {request.status === "approved" && (
                <span>
                  <span className="text-muted-foreground">Excel:</span>{" "}
                  {request.credited === 0 ? "Not required" : trackerStatus(request.sync_status)}
                </span>
              )}
            </div>
            {request.status === "approved" && request.credited !== 0 && request.sync_error && (
              <p role="alert" className="w-full text-xs text-destructive">
                Sync note: {request.sync_error}
              </p>
            )}
          </div>
          {request.employee_id !== user.id &&
            ((request.status === "pending_recommendation" && request.recommender_id === user.id) ||
              (request.status === "pending_hr" && admin)) && (
              <Decision
                key={request.id}
                request={request}
                busy={busy}
                submit={(data) =>
                  act(async () => {
                    await unwrap(decideLeaveFn({ data }));
                    const decision = (data as { decision: "approve" | "reject" }).decision;
                    const hrDecision = request.status === "pending_hr";
                    setSuccess({
                      title:
                        decision === "approve"
                          ? hrDecision
                            ? "Leave Approved Successfully"
                            : "Leave Signed Successfully"
                          : "Leave Application Rejected",
                      lead:
                        decision === "approve"
                          ? "Your leave decision has been recorded."
                          : "The leave application has been rejected.",
                      message:
                        decision === "approve"
                          ? hrDecision
                            ? "HRDO approval and credit classification have been saved. The employee will be notified."
                            : "The application has been forwarded to HRDO for final review."
                          : "The employee has been notified of the rejection.",
                      reference: request.id,
                    });
                  })
                }
              />
            )}
          <div className="overflow-hidden rounded-lg border bg-white shadow-xs">
            <LeaveFormReceipt request={request} />
          </div>
        </>
      ) : (
        <>
          {!profile && (
            <p className="rounded-lg border p-4 text-sm text-muted-foreground">
              Your active tracker record must be linked by HR before you can submit your own leave.
              Assigned approval requests are shown below.
            </p>
          )}
          <section
            className="overflow-hidden rounded-lg border bg-card"
            aria-label="Leave applications"
          >
            <div className="flex items-center justify-between border-b px-4 py-3">
              <h2 className="text-sm font-semibold text-foreground">
                {admin ? "Applications for HRDO Review" : "Applications & Assigned Approvals"}
              </h2>
              <span className="text-xs text-muted-foreground">{requests.length} total</span>
            </div>
            {requests.length === 0 ? (
              <p className="p-8 text-center text-sm text-muted-foreground">
                No leave applications yet. Click &ldquo;New Leave Form&rdquo; to file one.
              </p>
            ) : (
              <ul className="divide-y">
                {requests.map((r) => {
                  const needsAction =
                    r.employee_id !== user.id &&
                    ((r.status === "pending_recommendation" && r.recommender_id === user.id) ||
                      (r.status === "pending_hr" && admin));
                  return (
                    <li key={r.id}>
                      <button
                        type="button"
                        className="flex w-full flex-col gap-1.5 px-4 py-3 text-left transition-colors hover:bg-muted/30 sm:flex-row sm:items-center"
                        onClick={() => setSelected(r.id)}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-medium text-foreground">
                              {r.employee_name}
                            </span>
                            {needsAction && (
                              <span className="rounded border border-primary/40 bg-primary/5 px-1.5 py-0.5 text-[11px] font-medium text-primary">
                                For your action
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-muted-foreground">
                            {LEAVE_TYPES[r.code]} · {fmtDate(r.dates[0]!)} –{" "}
                            {fmtDate(r.dates.at(-1)!)} ({r.dates.length}{" "}
                            {r.dates.length === 1 ? "day" : "days"})
                          </p>
                        </div>
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                          <span className={statusTextClass(r.status)}>
                            {leaveStatusLabel(r.status, r.president_required)}
                            {r.credited === 0
                              ? " · Not credited"
                              : r.status === "approved"
                                ? ` · ${trackerStatus(r.sync_status)}`
                                : ""}
                          </span>
                          <ChevronRight className="size-4 shrink-0" aria-hidden />
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}
function statusTextClass(status: LeaveRequest["status"]) {
  if (status === "approved") return "font-medium text-emerald-700";
  if (status === "rejected") return "font-medium text-destructive";
  return "font-medium text-foreground";
}

const OTHER_LEAVE_CODES = ["M", "P", "SP", "SIL"] as const;

function NewLeave({
  name,
  cycleStart,
  cycleEnd,
  workingDates,
  balances,
  president,
  reviewer,
  busy,
  cancel,
  submit,
}: {
  name: string;
  cycleStart: string;
  cycleEnd: string;
  workingDates: string[] | null;
  balances?: {
    leavesThisMonth: number;
    leavesThisYear: number;
    usedSl: number;
    usedVl: number;
    remainingEl: number;
    remainingSl: number;
    remainingVl: number;
    remainingBl: number;
  };
  president: boolean;
  reviewer: string | null;
  busy: boolean;
  cancel: () => void;
  submit: (data: unknown) => Promise<void>;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [departmentInput, setDepartmentInput] = useState(""),
    [code, setCode] = useState<keyof typeof LEAVE_TYPES>("V"),
    [reason, setReason] = useState(""),
    [start, setStart] = useState(""),
    [end, setEnd] = useState(""),
    [selectedDates, setSelectedDates] = useState<string[]>([]),
    [signature, setSignature] = useState<SignatureValue | null>(null),
    [medical, setMedical] = useState<string | undefined>(),
    [fileError, setFileError] = useState("");
  const bounds = leaveRequestBounds(cycleStart, cycleEnd);
  const workingDateSet = new Set(workingDates ?? []);
  const dates: string[] = [];
  if (
    start &&
    end &&
    start <= end &&
    start >= bounds.start &&
    end <= bounds.end &&
    bounds.start <= bounds.end
  ) {
    const date = new Date(`${start}T00:00:00Z`);
    while (date.toISOString().slice(0, 10) <= end && dates.length < 366) {
      dates.push(date.toISOString().slice(0, 10));
      date.setUTCDate(date.getUTCDate() + 1);
    }
  }
  const selected = dates.filter((date) => selectedDates.includes(date));
  const isOther = !["V", "S", "B", "E"].includes(code);
  const todayLabel = fmtDate(new Date().toISOString().slice(0, 10));

  return (
    <form
      className="mx-auto max-w-[820px] space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit({
          id,
          department: departmentInput.trim(),
          code,
          reason,
          dates: selected,
          signature,
          ...(medical ? { medicalCertificate: medical } : {}),
        });
      }}
    >
      <div className="space-y-3.5 rounded-lg border border-neutral-300 bg-white p-5 font-sans text-black shadow-xs sm:p-8">
        <LeaveFormHeader />
        <LeaveNotes />

        <fieldset
          disabled={busy || !workingDates?.length || bounds.start > bounds.end}
          className="space-y-3.5"
        >
          <legend className="sr-only">Leave application details</legend>

          {/* Employee Info */}
          <div className="space-y-2 pt-1 text-sm">
            <div className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
              <div className="flex min-w-[260px] flex-1 items-baseline gap-2">
                <span className="shrink-0">Employee Name:</span>
                <span className="flex-1 border-b border-black px-1.5 font-medium">{name}</span>
              </div>
              <div className="flex w-full items-baseline gap-2 sm:w-56">
                <span className="shrink-0">Date of filing:</span>
                <span className="flex-1 border-b border-black px-1.5 font-medium">
                  {todayLabel}
                </span>
              </div>
            </div>
            <div className="flex items-baseline gap-2 sm:max-w-[66%]">
              <label htmlFor="leave-department" className="shrink-0">
                Department:
              </label>
              <input
                id="leave-department"
                type="text"
                required
                minLength={2}
                maxLength={190}
                value={departmentInput}
                onChange={(event) => setDepartmentInput(event.target.value)}
                placeholder="Enter current department / office"
                className="flex-1 border-b border-black bg-transparent px-1.5 font-medium outline-none placeholder:font-normal placeholder:text-neutral-400 focus:border-b-2"
              />
            </div>
          </div>

          {/* Reason for Leave */}
          <LeaveBand>REASON FOR LEAVE</LeaveBand>
          <div className="space-y-3 px-1 text-sm">
            <div
              role="radiogroup"
              aria-label="Reason for leave"
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2"
            >
              {(["V", "S", "B", "E"] as const).map((value) => (
                <label key={value} className="inline-flex cursor-pointer items-center gap-2">
                  <input
                    type="radio"
                    name="leave-code"
                    className="sr-only"
                    checked={code === value}
                    onChange={() => setCode(value)}
                  />
                  <PaperCheck checked={code === value} />
                  <span>{LEAVE_TYPES[value]}</span>
                </label>
              ))}
              <div className="inline-flex items-center gap-2">
                <label className="inline-flex cursor-pointer items-center gap-2">
                  <input
                    type="radio"
                    name="leave-code"
                    className="sr-only"
                    checked={isOther}
                    onChange={() => setCode("M")}
                  />
                  <PaperCheck checked={isOther} />
                  <span>Others:</span>
                </label>
                <select
                  aria-label="Other leave type"
                  className="h-7 border-b border-black bg-transparent px-1 text-xs font-medium focus:outline-none"
                  value={isOther ? code : ""}
                  onChange={(e) => {
                    if (e.target.value) setCode(e.target.value as keyof typeof LEAVE_TYPES);
                  }}
                >
                  <option value="">Select…</option>
                  {OTHER_LEAVE_CODES.map((otherCode) => (
                    <option key={otherCode} value={otherCode}>
                      {LEAVE_TYPES[otherCode]}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="leave-reason" className="text-xs font-bold uppercase text-black">
                REASON:
              </Label>
              <Textarea
                id="leave-reason"
                className="min-h-16 rounded-none border-0 border-b border-black bg-transparent px-1 py-1 text-sm text-black shadow-none focus-visible:ring-0"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                required
                minLength={3}
                maxLength={2000}
                placeholder="State reason for leave"
              />
            </div>
          </div>

          {/* Leave Requested */}
          <LeaveBand>LEAVE REQUESTED</LeaveBand>
          <div className="space-y-3 px-1 text-sm">
            <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
              <label htmlFor="leave-from" className="inline-flex items-center gap-1.5">
                <span>From</span>
                <Input
                  id="leave-from"
                  type="date"
                  className="h-8 w-40 rounded-none border-0 border-b border-black bg-transparent px-1 text-sm text-black shadow-none focus-visible:ring-0"
                  required
                  min={bounds.start}
                  max={bounds.end}
                  value={start}
                  onChange={(e) => {
                    setStart(e.target.value);
                    setSelectedDates([]);
                  }}
                />
              </label>
              <label htmlFor="leave-to" className="inline-flex items-center gap-1.5">
                <span>to:</span>
                <Input
                  id="leave-to"
                  type="date"
                  className="h-8 w-40 rounded-none border-0 border-b border-black bg-transparent px-1 text-sm text-black shadow-none focus-visible:ring-0"
                  required
                  min={start || bounds.start}
                  max={bounds.end}
                  value={end}
                  onChange={(e) => {
                    setEnd(e.target.value);
                    setSelectedDates([]);
                  }}
                />
              </label>
              <span className="inline-flex items-baseline gap-1.5">
                <span>Total Number of Days Requested:</span>
                <span className="inline-block min-w-12 border-b border-black px-2 text-center font-semibold tabular-nums">
                  {selected.length || ""}
                </span>
              </span>
            </div>

            {dates.length > 0 && (
              <fieldset className="border border-neutral-300 bg-neutral-50/70 p-3">
                <legend className="px-1 text-xs font-semibold text-neutral-800">
                  Check working dates ({selected.length} selected)
                </legend>
                <div className="grid max-h-44 gap-1.5 overflow-y-auto sm:grid-cols-3">
                  {dates.map((date) => {
                    const isWork = workingDateSet.has(date);
                    const checked = selectedDates.includes(date);
                    return (
                      <label
                        key={date}
                        className={`flex min-h-8 items-center gap-2 px-2 text-xs ${
                          !isWork
                            ? "cursor-not-allowed text-neutral-400"
                            : "cursor-pointer text-black hover:bg-neutral-100"
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="h-3.5 w-3.5"
                          checked={checked}
                          disabled={!isWork}
                          onChange={(e) =>
                            setSelectedDates((current) =>
                              e.target.checked
                                ? [...current, date]
                                : current.filter((selectedDate) => selectedDate !== date),
                            )
                          }
                        />
                        <span>{fmtDate(date)}</span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            )}

            <div className="space-y-1 text-xs">
              <Label htmlFor="leave-medical" className="text-xs font-medium text-neutral-800">
                Medical Certificate{" "}
                {code === "S" && selected.length >= 2
                  ? "(required for 2+ sick leave days)"
                  : "(optional)"}
              </Label>
              <Input
                id="leave-medical"
                type="file"
                className="h-9 border-neutral-300 bg-white text-xs text-black"
                accept="application/pdf,image/png,image/jpeg"
                onChange={(e) => {
                  setMedical(undefined);
                  setFileError("");
                  const file = e.target.files?.[0];
                  if (!file) return;
                  if (
                    file.size > 2_900_000 ||
                    !["application/pdf", "image/png", "image/jpeg"].includes(file.type)
                  ) {
                    setFileError("Choose a PDF, PNG or JPEG below 2.9 MB.");
                    return;
                  }
                  const reader = new FileReader();
                  reader.onload = () => setMedical(String(reader.result));
                  reader.onerror = () => setFileError("Unable to read this file. Try again.");
                  reader.readAsDataURL(file);
                }}
              />
              {fileError && (
                <p role="alert" className="text-xs text-destructive">
                  {fileError}
                </p>
              )}
            </div>

            <div className="pt-1">
              <p className="mb-1.5 text-xs font-medium text-black">Employee&apos;s Signature:</p>
              <SignaturePad onChange={setSignature} />
            </div>
          </div>

          {/* Recommending Approval */}
          <LeaveBand>RECOMMENDING APPROVAL</LeaveBand>
          <div className="grid gap-8 px-4 pt-3 text-center text-xs sm:grid-cols-2">
            <div>
              <p className="min-h-5 text-neutral-500">
                {!president ? (reviewer ?? "Assigned automatically") : ""}
              </p>
              <p className="border-t border-black pt-1">Department Head/ Immediate Supervisor</p>
            </div>
            <div>
              <p className="min-h-5 text-neutral-500">
                {president ? (reviewer ?? "Assigned automatically") : ""}
              </p>
              <p className="border-t border-black pt-1">President / CEO</p>
            </div>
          </div>

          {/* For HR USE ONLY + Live Remaining Leave Balances */}
          <LeaveBand centered>For HR USE ONLY</LeaveBand>
          <div className="mx-auto max-w-md pt-2 text-center text-xs">
            <div className="flex items-end gap-2">
              <span className="shrink-0">Received by:</span>
              <span className="flex-1 border-b border-black" />
            </div>
            <p className="mt-1">Human Resources Development Office</p>
          </div>

          <div className="grid border border-black text-xs sm:grid-cols-2">
            <div className="space-y-1.5 border-b border-black px-3 py-2.5 sm:border-b-0 sm:border-r">
              <p className="flex flex-wrap items-baseline gap-x-1.5">
                <span>Utilized Leave/s:</span>
                <span className="inline-block min-w-8 border-b border-black px-1 text-center font-semibold tabular-nums">
                  {balances?.usedSl ?? ""}
                </span>
                <span>Sick leave</span>
                <span className="inline-block min-w-8 border-b border-black px-1 text-center font-semibold tabular-nums">
                  {balances?.usedVl ?? ""}
                </span>
                <span>Vacation Leave</span>
              </p>
              <p className="flex flex-wrap items-baseline gap-x-1.5">
                <span>Remaining Leave/s:</span>
                <span className="inline-block min-w-8 border-b border-black px-1 text-center font-semibold tabular-nums">
                  {balances?.remainingSl ?? ""}
                </span>
                <span>Sick leave</span>
                <span className="inline-block min-w-8 border-b border-black px-1 text-center font-semibold tabular-nums">
                  {balances?.remainingVl ?? ""}
                </span>
                <span>Vacation Leave</span>
              </p>
              {balances && (
                <p className="pt-0.5 text-[11px] text-neutral-600">
                  Other balances: EL {balances.remainingEl} · BL {balances.remainingBl} · Total used
                  this cycle: {balances.leavesThisYear}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-1.5 px-3 py-2.5 text-neutral-600">
              <span>_____ Credited</span>
              <span>_____ not credited</span>
            </div>
          </div>

          <LeaveFormFooter />
        </fieldset>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="outline" className="min-h-10" onClick={cancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          className="min-h-10 px-6"
          disabled={
            busy ||
            departmentInput.trim().length < 2 ||
            !signature ||
            !selected.length ||
            Boolean(fileError) ||
            (code === "S" && selected.length >= 2 && !medical)
          }
        >
          {busy ? <ButtonLoading label="Submitting" /> : "Submit Leave Form"}
        </Button>
      </div>
    </form>
  );
}
function trackerStatus(status: LeaveRequest["sync_status"]) {
  return {
    pending: "Pending tracker update",
    excel_pending: "Pending tracker update",
    excel_processing: "Processing",
    excel_written: "Processing",
    excel_registered: "Processing",
    synced: "Synchronized",
    excel_synced: "Synchronized",
    error: "Failed — retrying",
    excel_error: "Failed — retrying",
    excel_conflict: "Conflict — HR review required",
    not_required: "Not required",
  }[status];
}
function Decision({
  request,
  busy,
  submit,
}: {
  request: LeaveRequest;
  busy: boolean;
  submit: (data: unknown) => Promise<void>;
}) {
  const [signature, setSignature] = useState<SignatureValue | null>(null),
    [note, setNote] = useState(""),
    [credited, setCredited] = useState<boolean | null>(null);
  const hr = request.status === "pending_hr";
  return (
    <section className="rounded-lg border bg-card p-5">
      <h2 className="text-base font-semibold text-foreground">
        {hr ? "HRDO Final Review" : "Recommending Approval"}
      </h2>
      <p className="mt-0.5 text-sm text-muted-foreground">
        {hr
          ? "Classify as Credited or Not Credited and sign to approve."
          : "Review the leave form below, then sign to forward to HRDO."}
      </p>
      <fieldset disabled={busy} className="mt-4 space-y-4">
        <legend className="sr-only">Review decision</legend>
        {hr && (
          <div
            role="radiogroup"
            aria-label="Credit classification"
            className="flex flex-wrap gap-4"
          >
            {[
              { value: true, label: "Credited (deducts paid leave in Excel)" },
              { value: false, label: "Not credited (no SL/VL deduction)" },
            ].map((opt) => (
              <label
                key={String(opt.value)}
                className={`flex min-h-10 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm ${
                  credited === opt.value
                    ? "border-primary bg-primary/5 font-medium"
                    : "border-border"
                }`}
              >
                <input
                  name="credited"
                  type="radio"
                  checked={credited === opt.value}
                  onChange={() => setCredited(opt.value)}
                />
                <span>{opt.label}</span>
              </label>
            ))}
          </div>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="leave-review-note">Remarks / reason for rejection</Label>
          <Textarea
            id="leave-review-note"
            className="min-h-16"
            maxLength={2000}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <p className="text-sm font-medium">Signature</p>
          <SignaturePad onChange={setSignature} />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            className="min-h-10"
            disabled={busy || !signature || (hr && credited === null)}
            onClick={() =>
              void submit({
                id: request.id,
                decision: "approve",
                signature,
                note,
                ...(hr && credited !== null ? { credited } : {}),
              })
            }
          >
            {busy ? (
              <ButtonLoading label="Saving" />
            ) : hr ? (
              "Receive & approve"
            ) : (
              "Sign & forward to HRDO"
            )}
          </Button>
          <Button
            variant="destructive"
            className="min-h-10"
            disabled={busy || !signature || note.trim().length < 3}
            onClick={() => void submit({ id: request.id, decision: "reject", signature, note })}
          >
            {busy ? <ButtonLoading label="Processing" /> : "Reject"}
          </Button>
        </div>
      </fieldset>
    </section>
  );
}
