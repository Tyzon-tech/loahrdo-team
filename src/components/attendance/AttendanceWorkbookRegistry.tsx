import { Link } from "@tanstack/react-router";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { EmptyState, Section } from "@/components/app/PageHeader";
import { DEPARTMENT_LABELS } from "@/lib/attendance";
import { unwrap } from "@/lib/api";
import {
  listAttendanceWorkbookRegistryFn,
  loadRegisteredAttendanceWorkbookFn,
  attendanceExcelDeviceAdminFn,
  registerAttendanceWorkbookFn,
  revokeAttendanceWorkbookConnectorFn,
} from "@/server-functions";

type CycleType = "CALENDAR_YEAR" | "ACADEMIC_CYCLE";
type StaffGroup = "BASIC_ED" | "COLLEGE" | "NON_TEACHING";

const groups: StaffGroup[] = ["BASIC_ED", "COLLEGE", "NON_TEACHING"];
const registryQueryKey = ["attendance-workbook-registry"];
const xlsmMimeType = "application/vnd.ms-excel.sheet.macroEnabled.12";

type RegistryWorkbook = {
  id: string;
  group: StaffGroup;
  connectorLastSeenAt: string | null;
  connectorCreatedAt: string | null;
  connectors: Array<{
    id: string;
    workstationName: string | null;
    createdAt: string;
    lastSeenAt: string | null;
  }>;
  lease: {
    id: string;
    connectorId: string;
    workstationName: string;
    expiresAt: string;
  } | null;
  versions: Array<{
    id: string;
    filename: string;
    sha256: string;
    bytes: number;
    createdAt: string;
  }>;
};

function connectorOnline(lastSeen: string | null) {
  return Boolean(lastSeen && Date.now() - new Date(lastSeen).getTime() < 5 * 60_000);
}

function workbookStatus(workbook: RegistryWorkbook) {
  if (workbook.versions.length === 0 || workbook.connectors.length === 0) return "Setup Required";
  if (workbook.lease) return "In Use";
  if (!workbook.connectorLastSeenAt) return "Setup Required";
  return connectorOnline(workbook.connectorLastSeenAt) ? "Ready to Open" : "Connector Offline";
}

function readFileAsBase64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("The selected workbook could not be read."));
        return;
      }
      const separator = reader.result.indexOf(",");
      if (separator < 0) {
        reject(new Error("The selected workbook data is invalid."));
        return;
      }
      resolve(reader.result.slice(separator + 1));
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error("The selected workbook could not be read."));
    reader.readAsDataURL(file);
  });
}

function downloadBase64(filename: string, base64: string) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  const objectUrl = URL.createObjectURL(new Blob([bytes], { type: xlsmMimeType }));
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
}

export function AttendanceWorkbookRegistry({ settings = false }: { settings?: boolean }) {
  const cache = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [cycleType, setCycleType] = useState<CycleType>("CALENDAR_YEAR");
  const [calendarYear, setCalendarYear] = useState("");
  const [cycleLabel, setCycleLabel] = useState("");
  const [startsOn, setStartsOn] = useState("");
  const [endsOn, setEndsOn] = useState("");
  const [group, setGroup] = useState<StaffGroup>("BASIC_ED");
  const [replacementCycleId, setReplacementCycleId] = useState("");
  const [baseVersionId, setBaseVersionId] = useState("");
  const [yearFilter, setYearFilter] = useState("all");
  const [importOpen, setImportOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const registry = useQuery({
    queryKey: registryQueryKey,
    queryFn: () => unwrap(listAttendanceWorkbookRegistryFn({ data: {} })),
    refetchInterval: 30_000,
  });
  const cycles = registry.data ?? [];
  const years = [...new Set(cycles.map((cycle) => cycle.startsOn.slice(0, 4)))].sort().reverse();
  const selectedCycleLabel = cycleType === "CALENDAR_YEAR" ? calendarYear : cycleLabel.trim();
  const existingCycle = cycles.find((cycle) =>
    settings
      ? cycle.id === replacementCycleId
      : cycle.cycleType === cycleType && cycle.cycleLabel === selectedCycleLabel,
  );
  const existingVersions =
    existingCycle?.workbooks.find((workbook) => workbook.group === group)?.versions ?? [];
  const expectedVersionId = existingVersions.some((version) => version.id === baseVersionId)
    ? baseVersionId
    : undefined;
  const title = settings ? "Workbook settings" : "Workbook Management";
  const visibleCycles =
    yearFilter === "all" ? cycles : cycles.filter((cycle) => cycle.startsOn.startsWith(yearFilter));

  async function register(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || (settings ? !expectedVersionId : existingVersions.length > 0)) return;
    const file = fileRef.current?.files?.[0];
    if (!file) {
      setError("Choose the original XLSM workbook to register.");
      return;
    }
    if (file.size < 1 || file.size > 25 * 1024 * 1024 || !/\.xlsm$/i.test(file.name)) {
      setError("Choose an XLSM workbook no larger than 25 MiB.");
      return;
    }
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const cycle =
        settings && existingCycle
          ? {
              cycleType: existingCycle.cycleType,
              cycleLabel: existingCycle.cycleLabel,
              startsOn: existingCycle.startsOn,
              endsOn: existingCycle.endsOn,
            }
          : cycleType === "CALENDAR_YEAR"
            ? {
                cycleType,
                cycleLabel: calendarYear,
                startsOn: `${calendarYear}-01-01`,
                endsOn: `${calendarYear}-12-31`,
              }
            : { cycleType, cycleLabel, startsOn, endsOn };
      const result = await unwrap(
        registerAttendanceWorkbookFn({
          data: {
            ...cycle,
            group,
            expectedVersionId: settings ? expectedVersionId : undefined,
            filename: file.name,
            fileBase64: await readFileAsBase64(file),
          },
        }),
      );
      await Promise.all([
        cache.invalidateQueries({ queryKey: registryQueryKey }),
        cache.invalidateQueries({ queryKey: ["attendance-trackers"] }),
      ]);
      setImportOpen(false);
      setBaseVersionId("");
      setStatus(
        result.duplicate
          ? "This exact workbook version is already registered; no duplicate was stored."
          : "Workbook version registered and retained as an immutable original.",
      );
      if (fileRef.current) fileRef.current.value = "";
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : "The workbook could not be registered.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function downloadVersion(versionId: string) {
    setBusy(true);
    setError("");
    try {
      const result = await unwrap(loadRegisteredAttendanceWorkbookFn({ data: { versionId } }));
      downloadBase64(result.filename, result.base64);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The workbook could not be retrieved.");
    } finally {
      setBusy(false);
    }
  }

  async function revokeConnector(connectorId: string) {
    if (
      !window.confirm(
        "Revoke this workstation connector? Its watcher will stop and its active editing lease will be released.",
      )
    ) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      await unwrap(revokeAttendanceWorkbookConnectorFn({ data: { connectorId } }));
      await Promise.all([
        cache.invalidateQueries({ queryKey: registryQueryKey }),
        cache.invalidateQueries({ queryKey: ["attendance-trackers"] }),
      ]);
      setStatus("The workstation connector was revoked.");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The connector could not be revoked.");
    } finally {
      setBusy(false);
    }
  }

  if (registry.isPending) {
    return (
      <Section title={title}>
        <p role="status">Loading registered workbook cycles…</p>
      </Section>
    );
  }
  if (registry.isError) {
    return (
      <Section title={title}>
        <p role="alert">Registered workbooks could not be loaded.</p>
        <Button className="mt-3 min-h-11" variant="outline" onClick={() => void registry.refetch()}>
          Retry
        </Button>
      </Section>
    );
  }

  return (
    <Section title={title}>
      <div className="flex flex-wrap gap-2">
        <Dialog
          open={importOpen}
          onOpenChange={(open) => {
            if (busy) return;
            setImportOpen(open);
            setError("");
          }}
        >
          <DialogTrigger asChild>
            <Button className="min-h-11" disabled={busy || (settings && !cycles.length)}>
              {settings ? "Replace workbook" : "Import Excel"}
            </Button>
          </DialogTrigger>
          <DialogContent className="max-h-[90dvh] w-[calc(100%-2rem)] overflow-y-auto rounded-lg">
            <DialogTitle>{settings ? "Replace workbook" : "Import Excel"}</DialogTitle>
            <DialogDescription>
              {settings
                ? "Upload a new version of a registered template."
                : "Register an original XLSM template for a year or academic cycle."}
            </DialogDescription>
            <form className="space-y-4" onSubmit={(event) => void register(event)}>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {settings ? (
                  <label className="min-w-0 text-sm font-medium">
                    Registered cycle
                    <select
                      className="mt-1 h-11 w-full rounded-md border bg-background px-3 text-base"
                      required
                      value={replacementCycleId}
                      onChange={(event) => {
                        setReplacementCycleId(event.target.value);
                        setBaseVersionId("");
                      }}
                    >
                      <option value="">Choose a cycle</option>
                      {cycles.map((cycle) => (
                        <option key={cycle.id} value={cycle.id}>
                          {cycle.cycleLabel} (
                          {cycle.cycleType === "CALENDAR_YEAR" ? "Calendar year" : "Academic cycle"}
                          )
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <label className="min-w-0 text-sm font-medium">
                    Cycle type
                    <select
                      className="mt-1 h-11 w-full rounded-md border bg-background px-3 text-base"
                      value={cycleType}
                      onChange={(event) => setCycleType(event.target.value as CycleType)}
                    >
                      <option value="CALENDAR_YEAR">Calendar year</option>
                      <option value="ACADEMIC_CYCLE">Academic cycle</option>
                    </select>
                  </label>
                )}
                {!settings &&
                  (cycleType === "CALENDAR_YEAR" ? (
                    <label className="min-w-0 text-sm font-medium">
                      Calendar year
                      <input
                        className="mt-1 h-11 w-full rounded-md border bg-background px-3 text-base"
                        inputMode="numeric"
                        pattern="[0-9]{4}"
                        required
                        value={calendarYear}
                        onChange={(event) => setCalendarYear(event.target.value)}
                        placeholder="Enter year"
                      />
                    </label>
                  ) : (
                    <>
                      <label className="min-w-0 text-sm font-medium">
                        Cycle label
                        <input
                          className="mt-1 h-11 w-full rounded-md border bg-background px-3 text-base"
                          required
                          maxLength={120}
                          value={cycleLabel}
                          onChange={(event) => setCycleLabel(event.target.value)}
                          placeholder="For example, 2027–2028"
                        />
                      </label>
                      <label className="min-w-0 text-sm font-medium">
                        Starts on
                        <input
                          className="mt-1 h-11 w-full rounded-md border bg-background px-3 text-base"
                          type="date"
                          required
                          value={startsOn}
                          onChange={(event) => setStartsOn(event.target.value)}
                        />
                      </label>
                      <label className="min-w-0 text-sm font-medium">
                        Ends on
                        <input
                          className="mt-1 h-11 w-full rounded-md border bg-background px-3 text-base"
                          type="date"
                          required
                          value={endsOn}
                          onChange={(event) => setEndsOn(event.target.value)}
                        />
                      </label>
                    </>
                  ))}
                <label className="min-w-0 text-sm font-medium">
                  Employee classification
                  <select
                    className="mt-1 h-11 w-full rounded-md border bg-background px-3 text-base"
                    value={group}
                    onChange={(event) => {
                      setGroup(event.target.value as StaffGroup);
                      setBaseVersionId("");
                    }}
                  >
                    {groups.map((item) => (
                      <option key={item} value={item}>
                        {DEPARTMENT_LABELS[item]}
                      </option>
                    ))}
                  </select>
                </label>
                {settings && existingVersions.length > 0 && (
                  <label className="min-w-0 text-sm font-medium sm:col-span-2">
                    Version this Excel Desktop copy was based on
                    <select
                      className="mt-1 h-11 w-full rounded-md border bg-background px-3 text-base"
                      required
                      value={expectedVersionId ?? ""}
                      onChange={(event) => setBaseVersionId(event.target.value)}
                    >
                      <option value="">Choose the base version</option>
                      {existingVersions.map((version, index) => (
                        <option key={version.id} value={version.id}>
                          {index === 0 ? "Latest" : "Historical"} · {version.createdAt} ·{" "}
                          {version.filename}
                        </option>
                      ))}
                    </select>
                    <span className="mt-1 block font-normal text-muted-foreground">
                      Uploads based on an older version are rejected to prevent overwriting newer
                      edits.
                    </span>
                  </label>
                )}
                <label className="min-w-0 text-sm font-medium sm:col-span-2">
                  Original XLSM workbook (maximum 25 MiB)
                  <input
                    ref={fileRef}
                    className="mt-1 block min-h-11 w-full min-w-0 rounded-md border bg-background px-3 py-2 text-base file:mr-3 file:rounded file:border-0 file:bg-muted file:px-3 file:py-1"
                    type="file"
                    accept=".xlsm,application/vnd.ms-excel.sheet.macroEnabled.12"
                    required
                  />
                </label>
              </div>
              {!settings && existingVersions.length > 0 && (
                <p className="text-sm text-muted-foreground">
                  A template already exists. Use Workbook settings to replace it.
                </p>
              )}
              <Button
                className="min-h-11 w-full sm:w-auto"
                disabled={busy || (settings ? !expectedVersionId : existingVersions.length > 0)}
                type="submit"
              >
                {busy ? "Uploading..." : settings ? "Register replacement" : "Import workbook"}
              </Button>
              {error && (
                <p className="text-sm text-destructive" role="alert">
                  {error}
                </p>
              )}
            </form>
          </DialogContent>
        </Dialog>
        {!settings && (
          <Button asChild variant="outline" className="min-h-11">
            <Link to="/leaves/workbook-settings">Workbook settings</Link>
          </Button>
        )}
      </div>
      {!importOpen && error && (
        <p className="mt-3 text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      {status && (
        <p className="mt-3 text-sm text-muted-foreground" role="status">
          {status}
        </p>
      )}
      {settings && <AuthorizedWorkstations />}
      <div className="mt-6 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <h3 className="font-semibold">
          {settings ? "Registered cycles and historical versions" : "Registered templates"}
        </h3>
        <label className="flex min-h-11 items-center gap-2 text-sm">
          Filter by start year
          <select
            className="h-11 max-w-full rounded-md border bg-background px-3 text-base"
            value={yearFilter}
            onChange={(event) => setYearFilter(event.target.value)}
          >
            <option value="all">All years</option>
            {years.map((year) => (
              <option key={year} value={year}>
                {year}
              </option>
            ))}
          </select>
        </label>
      </div>
      {visibleCycles.length === 0 ? (
        <EmptyState title="No workbook cycles are registered for this selection." />
      ) : (
        <div className="mt-3 space-y-3">
          {visibleCycles.map((cycle) => (
            <article key={cycle.id} className="min-w-0 rounded-md border p-4">
              <div className="flex min-w-0 flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
                <h4 className="break-words font-semibold">{cycle.cycleLabel}</h4>
                <p className="text-sm text-muted-foreground">
                  {cycle.startsOn} – {cycle.endsOn}
                  {" · "}
                  {cycle.cycleType === "CALENDAR_YEAR" ? "Calendar year" : "Academic cycle"}
                </p>
              </div>
              <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                {groups.map((staffGroup) => {
                  const workbook = cycle.workbooks.find((entry) => entry.group === staffGroup);
                  const latest = workbook?.versions[0];
                  return (
                    <section key={staffGroup} className="min-w-0 rounded border p-3">
                      <h5 className="break-words text-sm font-medium">
                        {DEPARTMENT_LABELS[staffGroup]}
                      </h5>
                      {!workbook || !latest ? (
                        <p className="mt-2 text-sm text-muted-foreground">
                          No workbook registered.
                        </p>
                      ) : !settings ? (
                        <p className="mt-2 break-words text-sm">{latest.filename}</p>
                      ) : (
                        <>
                          <p className="mt-2 text-xs text-muted-foreground">
                            Legacy connector status: <strong>{workbookStatus(workbook)}</strong>.
                            Last connector contact: {workbook.connectorLastSeenAt ?? "never"}. File
                            versions only; attendance and leave writes await HR calendar validation.
                          </p>
                          {workbook.lease && (
                            <p className="mt-2 text-xs text-amber-700">
                              In Use by {workbook.lease.workstationName} until{" "}
                              {new Date(workbook.lease.expiresAt).toLocaleTimeString()}. The
                              workbook is Read Only for other workstations until the lease is
                              released or expires.
                            </p>
                          )}
                          {workbook.connectors.length > 0 && (
                            <ul className="mt-2 space-y-2">
                              {workbook.connectors.map((connector) => (
                                <li
                                  key={connector.id}
                                  className="flex flex-col gap-1 border-t pt-2 text-xs first:border-0 first:pt-0 sm:flex-row sm:items-center sm:justify-between"
                                >
                                  <span className="break-all">
                                    {connector.workstationName ?? "Unnamed workstation"} · last seen{" "}
                                    {connector.lastSeenAt ?? "never"}
                                  </span>
                                  <Button
                                    className="min-h-9"
                                    disabled={busy}
                                    variant="outline"
                                    onClick={() => void revokeConnector(connector.id)}
                                  >
                                    Revoke
                                  </Button>
                                </li>
                              ))}
                            </ul>
                          )}
                          <details className="mt-3 text-sm">
                            <summary className="cursor-pointer font-medium">
                              Synchronization log
                            </summary>
                            {workbook.syncLog.length ? (
                              <ul className="mt-2 space-y-2">
                                {workbook.syncLog.map((entry) => (
                                  <li key={entry.operationId} className="break-words">
                                    {new Date(entry.createdAt).toLocaleString()} &middot;{" "}
                                    {entry.filename} &middot; Workbook Synced &middot;{" "}
                                    {entry.recordStatus === "APPLIED"
                                      ? "Records Applied"
                                      : entry.recordStatus === "FAILED"
                                        ? "Records Sync Failed"
                                        : "Records Pending Validation"}{" "}
                                    &middot; {entry.message ?? "Workbook upload recorded."}
                                  </li>
                                ))}
                              </ul>
                            ) : (
                              <p className="mt-2 text-muted-foreground">
                                No workbook uploads recorded.
                              </p>
                            )}
                          </details>
                          <ul className="mt-2 space-y-3">
                            {workbook.versions.map((version, index) => (
                              <li
                                key={version.id}
                                className="min-w-0 border-t pt-2 first:border-0 first:pt-0"
                              >
                                <p className="break-all text-sm">
                                  {index === 0 ? "Latest" : "Historical"} · {version.filename}
                                </p>
                                <p className="mt-1 break-all text-xs text-muted-foreground">
                                  SHA-256 {version.sha256}
                                </p>
                                <Button
                                  className="mt-2 min-h-11 w-full sm:w-auto"
                                  disabled={busy}
                                  variant="outline"
                                  onClick={() => void downloadVersion(version.id)}
                                >
                                  Download original version
                                </Button>
                              </li>
                            ))}
                          </ul>
                        </>
                      )}
                    </section>
                  );
                })}
              </div>
            </article>
          ))}
        </div>
      )}
    </Section>
  );
}

function AuthorizedWorkstations() {
  const devices = useQuery({
    queryKey: ["attendance-excel-devices-admin"],
    queryFn: () => unwrap(attendanceExcelDeviceAdminFn({ data: {} })),
    refetchInterval: 30_000,
  });
  const [error, setError] = useState("");
  const [revoking, setRevoking] = useState(false);
  async function revoke(id: string) {
    if (!window.confirm("Revoke this workstation and release its editing leases?")) return;
    setRevoking(true);
    setError("");
    try {
      await unwrap(attendanceExcelDeviceAdminFn({ data: { revoke: id } }));
      await devices.refetch();
    } catch {
      setError("The workstation could not be revoked.");
    } finally {
      setRevoking(false);
    }
  }
  return (
    <div className="mt-6 space-y-2 rounded-md border p-4">
      <h3 className="font-semibold">Authorized workstations</h3>
      {(devices.isError || error) && (
        <p role="alert" className="text-sm text-destructive">
          {error || "Workstations could not be loaded."}
        </p>
      )}
      {devices.isPending && (
        <p role="status" className="text-sm">
          Loading workstations...
        </p>
      )}
      {devices.data?.length === 0 && (
        <p className="text-sm text-muted-foreground">No workstations enrolled.</p>
      )}
      {devices.data?.map((device) => (
        <div
          key={device.id}
          className="flex flex-wrap items-center justify-between gap-2 border-t py-2 text-sm"
        >
          <div className="min-w-0 break-words">
            <p>{device.name}</p>
            <p className="text-muted-foreground">
              Last contact {device.lastSeen}
              {device.revokedAt ? " (revoked)" : ""}
            </p>
          </div>
          {!device.revokedAt && (
            <Button
              variant="outline"
              className="min-h-11"
              disabled={revoking}
              onClick={() => void revoke(device.id)}
            >
              Revoke workstation
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}
