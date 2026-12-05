import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, ExternalLink, FileSpreadsheet } from "lucide-react";
import { EmptyState } from "@/components/app/PageHeader";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DEPARTMENT_LABELS } from "@/lib/attendance";
import { ApiError, unwrap } from "@/lib/api";
import { attendanceExcelBrowserFn, listAttendanceTrackersFn } from "@/server-functions";

const workstationKey = "loa-attendance-workstation";

const classifications = ["BASIC_ED", "COLLEGE", "NON_TEACHING"] as const;

function openExcelProtocol(uri: string) {
  const anchor = document.createElement("a");
  anchor.href = uri;
  anchor.hidden = true;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export function AttendanceTracker({ actorId }: { actorId: string }) {
  const [selectedCycle, setSelectedCycle] = useState("");
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ message: string; error?: boolean }>();
  const [remembered, setRemembered] = useState<{ serverId: string; deviceId: string | null }>();
  const [pairing, setPairing] = useState<{ id: string; until: number }>();
  const [pendingWorkbookId, setPendingWorkbookId] = useState<string | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const autoResumedRef = useRef<string | null>(null);
  const identity = useQuery({
    queryKey: ["attendance-excel-server-identity", actorId],
    queryFn: () => unwrap(attendanceExcelBrowserFn({ data: { action: "server-identity" } })),
  });
  const serverId = identity.data?.serverId;
  const serverWorkstationKey = serverId ? `${workstationKey}:${serverId}` : null;
  useEffect(() => {
    if (!serverId || !serverWorkstationKey) return;
    try {
      setRemembered({
        serverId,
        deviceId: window.localStorage.getItem(serverWorkstationKey),
      });
    } catch {
      /* Storage can be disabled by browser policy. */
    }
  }, [serverId, serverWorkstationKey]);
  const paired = useQuery({
    queryKey: ["attendance-excel-pair", actorId, pairing?.id],
    queryFn: () =>
      unwrap(attendanceExcelBrowserFn({ data: { action: "pair-status", id: pairing?.id } })),
    enabled: Boolean(pairing),
    refetchInterval: (query) =>
      pairing && Date.now() < pairing.until && !query.state.data?.deviceId ? 2_000 : false,
  });
  const pairedId = paired.data?.deviceId;
  useEffect(() => {
    if (pairedId && serverId && serverWorkstationKey) {
      try {
        window.localStorage.setItem(serverWorkstationKey, pairedId);
        setRemembered({ serverId, deviceId: pairedId });
      } catch {
        /* This page can still use the paired device. */
      }
    }
  }, [pairedId, serverId, serverWorkstationKey]);
  const rememberedId = remembered && remembered.serverId === serverId ? remembered.deviceId : null;
  const deviceId = pairedId ?? rememberedId;
  const device = useQuery({
    queryKey: ["attendance-excel-device", actorId, serverId, deviceId],
    queryFn: () =>
      unwrap(attendanceExcelBrowserFn({ data: { action: "device-status", id: deviceId } })),
    enabled: Boolean(deviceId),
    refetchInterval: 30_000,
  });
  const recognizedDevice = device.data?.deviceId ?? pairedId ?? null;
  const trackers = useQuery({
    queryKey: ["attendance-trackers", actorId],
    queryFn: () => unwrap(listAttendanceTrackersFn()),
    refetchInterval: (query) => {
      const items = query.state.data ?? [];
      return items.some((item) => item.editing === "in-use") ? 2_000 : 5_000;
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
  const refetchTrackers = trackers.refetch;
  const workbooks = trackers.data ?? [];
  const cycles = [...new Map(workbooks.map((workbook) => [workbook.cycleId, workbook])).values()];
  const cycleId =
    cycles.find((cycle) => cycle.cycleId === selectedCycle)?.cycleId ?? cycles[0]?.cycleId;

  const launchAuthorizedWorkbook = useCallback(
    async (workbookId: string, activeDeviceId: string) => {
      setOpeningId(workbookId);
      setFeedback(undefined);
      try {
        const origin = window.location.origin;
        const { uri } = await unwrap(
          attendanceExcelBrowserFn({
            data: { action: "launch", workbookId, origin, deviceId: activeDeviceId },
          }),
        );
        if (!uri) throw new Error();
        openExcelProtocol(uri);
        window.setTimeout(() => void refetchTrackers(), 1_500);
        setFeedback({
          message:
            "Opening in Microsoft Excel. Save normally in Excel to synchronize automatically across all computers.",
        });
      } catch (error) {
        setFeedback({
          message:
            error instanceof Error
              ? error.message
              : "Could not open Microsoft Excel. Make sure Microsoft Excel Desktop is installed on this computer.",
          error: true,
        });
      } finally {
        setOpeningId(null);
      }
    },
    [refetchTrackers],
  );

  async function startBootstrapAuthorization(targetWorkbookId?: string) {
    if (targetWorkbookId) setPendingWorkbookId(targetWorkbookId);
    setSetupOpen(true);
    setOpeningId("pair");
    try {
      if (!serverId) throw new Error("The attendance server identity is unavailable.");
      const ticket = await unwrap(
        attendanceExcelBrowserFn({
          data: { action: "pair", origin: window.location.origin },
        }),
      );
      if (!ticket.id || !ticket.uri || ticket.serverId !== serverId) throw new Error();
      setPairing({ id: ticket.id, until: Date.now() + 180_000 });
      openExcelProtocol(ticket.uri);
    } catch {
      setFeedback({
        error: true,
        message: "Workstation authorization could not start. Refresh the page and try again.",
      });
    } finally {
      setOpeningId(null);
    }
  }

  async function openInExcel(workbookId: string) {
    if (!recognizedDevice) {
      await startBootstrapAuthorization(workbookId);
      return;
    }
    await launchAuthorizedWorkbook(workbookId, recognizedDevice);
  }

  // Automatically resume the originally clicked workbook as soon as first-time authorization completes.
  useEffect(() => {
    if (!recognizedDevice || !pendingWorkbookId) return;
    const resumeKey = `${recognizedDevice}:${pendingWorkbookId}`;
    if (autoResumedRef.current === resumeKey) return;
    autoResumedRef.current = resumeKey;
    const targetId = pendingWorkbookId;
    setPendingWorkbookId(null);
    setSetupOpen(false);
    setPairing(undefined);
    void launchAuthorizedWorkbook(targetId, recognizedDevice);
  }, [recognizedDevice, pendingWorkbookId, launchAuthorizedWorkbook]);

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5">
      <header className="border-b pb-4">
        <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
          Lyceum of Alabang · HRDO
        </p>
        <h1 className="mt-0.5 text-2xl font-semibold tracking-tight text-foreground">
          Attendance Trackers
        </h1>
      </header>

      {recognizedDevice ? (
        <p role="status" className="text-sm text-muted-foreground">
          Workstation authorized
          {device.data?.online === false
            ? " · connector reconnecting automatically when you open Excel"
            : ""}
        </p>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-4 py-3 text-sm">
          <p className="text-muted-foreground">
            First time on this computer? Click any workbook&apos;s{" "}
            <span className="font-medium text-foreground">Open in Microsoft Excel</span> button to
            run quick 1-minute setup.
          </p>
          <button
            type="button"
            className="text-xs font-medium text-primary hover:underline"
            onClick={() => void startBootstrapAuthorization()}
          >
            Setup &amp; authorize now
          </button>
        </div>
      )}
      {identity.isError && (
        <p role="alert" className="text-sm text-destructive">
          Could not verify the attendance server. Refresh the page and try again.
        </p>
      )}

      {trackers.isPending ? (
        <p role="status" className="rounded-lg border bg-card p-6 text-center text-sm">
          Loading attendance trackers…
        </p>
      ) : trackers.isError ? (
        <div className="space-y-3 rounded-lg border bg-card p-5">
          <p role="alert" className="text-sm text-destructive">
            {trackers.error instanceof ApiError
              ? trackers.error.message
              : "Attendance trackers could not be loaded."}
          </p>
          <Button variant="outline" onClick={() => void trackers.refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <>
          {cycles.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3">
              <span className="text-sm font-medium text-foreground">School Year / Cycle</span>
              <select
                aria-label="Year or academic cycle"
                className="h-9 w-full max-w-xs rounded-md border bg-background px-3 text-sm"
                value={cycleId}
                onChange={(event) => {
                  setSelectedCycle(event.target.value);
                  setFeedback(undefined);
                }}
              >
                {cycles.map((cycle) => (
                  <option key={cycle.cycleId} value={cycle.cycleId}>
                    {cycle.cycleLabel} ·{" "}
                    {cycle.cycleType === "CALENDAR_YEAR" ? "Calendar Year" : "Academic Cycle"}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <EmptyState title="No workbook cycles have been registered yet." />
          )}
          {feedback && (
            <p
              role={feedback.error ? "alert" : "status"}
              className={`rounded-lg border p-3 text-sm ${
                feedback.error
                  ? "border-destructive/40 bg-destructive/5 text-destructive"
                  : "border-border bg-card text-foreground"
              }`}
            >
              {feedback.message}
            </p>
          )}
          <div className="grid gap-4 lg:grid-cols-3">
            {classifications.map((group) => {
              const workbook = workbooks.find(
                (entry) => entry.cycleId === cycleId && entry.group === group,
              );
              const inUse = workbook?.editing === "in-use";
              const busy = openingId !== null;
              const label =
                group === "NON_TEACHING" ? "Non-Teaching Staff" : DEPARTMENT_LABELS[group];
              return (
                <article
                  key={group}
                  className="flex flex-col justify-between gap-4 rounded-lg border bg-card p-5"
                >
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="flex items-center gap-2 text-base font-semibold text-foreground">
                        <FileSpreadsheet className="h-4 w-4 text-muted-foreground" aria-hidden />
                        {label}
                      </h2>
                      {workbook && (
                        <span className="text-xs font-medium text-muted-foreground">
                          {inUse ? "In use" : "Ready"}
                        </span>
                      )}
                    </div>
                    {workbook ? (
                      <div className="space-y-1 text-xs text-muted-foreground">
                        <p className="break-words font-medium text-foreground">
                          {workbook.filename}
                        </p>
                        <p>
                          {workbook.currentUploadVerified
                            ? "Latest Excel version verified"
                            : "Workbook synchronization unverified"}
                        </p>
                        {workbook.lastFileSyncAt && (
                          <p>Last saved: {new Date(workbook.lastFileSyncAt).toLocaleString()}</p>
                        )}
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        No workbook registered for this cycle yet.
                      </p>
                    )}
                  </div>
                  {workbook && (
                    <Button
                      className="min-h-10 w-full"
                      disabled={busy || inUse || !serverId}
                      onClick={() => void openInExcel(workbook.workbookId)}
                    >
                      <ExternalLink className="mr-1.5 h-4 w-4" aria-hidden />
                      {openingId === workbook.workbookId
                        ? "Opening Excel…"
                        : "Open in Microsoft Excel"}
                    </Button>
                  )}
                </article>
              );
            })}
          </div>
        </>
      )}

      <Dialog
        open={setupOpen && !recognizedDevice}
        onOpenChange={(open) => {
          setSetupOpen(open);
          if (!open) setPendingWorkbookId(null);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>One-time setup for Microsoft Excel</DialogTitle>
            <DialogDescription>
              Requires Windows and Microsoft Excel Desktop. Your selected workbook will open
              automatically as soon as this computer is authorized.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 text-sm">
            <div className="rounded-md border bg-muted/40 p-3.5 space-y-2">
              <p className="font-medium text-foreground">
                1. First time on this laptop or office PC?
              </p>
              <p className="text-xs text-muted-foreground">
                Download and run the single-file installer, then click <strong>Install</strong>. No
                ZIP extraction or admin password needed.
              </p>
              <a
                className="inline-flex min-h-10 items-center gap-1.5 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                href="/downloads/LOA-Excel-Connector-Setup.exe"
                download
              >
                <Download className="h-4 w-4" aria-hidden />
                Download Excel Connector
              </a>
            </div>
            <div className="rounded-md border p-3.5 space-y-2">
              <p className="font-medium text-foreground">
                2. Authorize &amp; open Excel automatically
              </p>
              <p className="text-xs text-muted-foreground">
                If your browser already asked to open <strong>LOA Excel Connector</strong>, click{" "}
                <strong>Open</strong>. Otherwise, once installation finishes, click below:
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-10"
                  disabled={openingId !== null || !serverId}
                  onClick={() => void startBootstrapAuthorization(pendingWorkbookId ?? undefined)}
                >
                  Authorize this workstation
                </Button>
                {pairing && (
                  <span role="status" className="text-xs text-muted-foreground">
                    Waiting for authorization…
                  </span>
                )}
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
