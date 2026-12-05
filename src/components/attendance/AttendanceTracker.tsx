import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, FileSpreadsheet } from "lucide-react";
import { EmptyState } from "@/components/app/PageHeader";
import { Button } from "@/components/ui/button";
import { ATTENDANCE_REFRESH_MS, DEPARTMENT_LABELS } from "@/lib/attendance";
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
  const recognizedDevice = device.data?.deviceId;
  const trackers = useQuery({
    queryKey: ["attendance-trackers", actorId],
    queryFn: () => unwrap(listAttendanceTrackersFn()),
    refetchInterval: ATTENDANCE_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
  const workbooks = trackers.data ?? [];
  const cycles = [...new Map(workbooks.map((workbook) => [workbook.cycleId, workbook])).values()];
  const cycleId =
    cycles.find((cycle) => cycle.cycleId === selectedCycle)?.cycleId ?? cycles[0]?.cycleId;

  async function pairWorkstation() {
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
      setFeedback({
        message:
          "Allow LOA Excel Connector to open, then wait for Workstation authorized. If nothing opens, install the connector below and try again.",
      });
    } catch {
      setFeedback({
        error: true,
        message: "Workstation authorization could not start. Try again or contact IT.",
      });
    } finally {
      setOpeningId(null);
    }
  }

  async function openInExcel(workbookId: string) {
    setOpeningId(workbookId);
    setFeedback(undefined);
    try {
      if (!recognizedDevice) throw new Error("Authorize this workstation first.");
      const origin = window.location.origin;
      const { uri } = await unwrap(
        attendanceExcelBrowserFn({
          data: { action: "launch", workbookId, origin, deviceId: recognizedDevice },
        }),
      );
      if (!uri) throw new Error();
      openExcelProtocol(uri);
      setFeedback({
        message:
          "Launch request sent to LOA Excel Connector. Save in Excel to synchronize automatically; keep this PC online until the upload completes.",
      });
    } catch (error) {
      setFeedback({
        message:
          error instanceof Error
            ? error.message
            : "Could not open Microsoft Excel. Make sure Microsoft Excel is installed on this PC.",
        error: true,
      });
    } finally {
      setOpeningId(null);
    }
  }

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
          {device.data?.online ? "" : " · connector offline; opening Excel will reconnect"}
        </p>
      ) : (
        <section
          aria-label="Excel connector setup"
          className="space-y-3 rounded-lg border bg-card p-4"
        >
          <h2 className="font-semibold">One-time setup on this HR computer</h2>
          <p className="text-sm text-muted-foreground">
            Windows and desktop Microsoft Excel are required. Download and extract the installer,
            then double-click Install LOA Excel Connector. After installation, authorize this
            workstation below. The connector starts automatically at sign-in. Employees do not need
            it.
          </p>
          <div className="flex flex-wrap gap-3">
            <a
              className="inline-flex min-h-11 items-center rounded-md border px-4 text-sm font-medium"
              href="/downloads/LOA-Excel-Connector.zip"
              download
            >
              Download Excel Connector
            </a>
            <Button
              className="min-h-11"
              disabled={openingId !== null || !serverId}
              onClick={() => void pairWorkstation()}
            >
              Authorize this workstation
            </Button>
          </div>
          {identity.isError && (
            <p role="alert" className="text-sm text-destructive">
              Could not verify the attendance server. Refresh the page and try again.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Allow the browser to open LOA Excel Connector when prompted. Your organization’s Windows
            and Office security policies still apply.
          </p>
        </section>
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
                          {inUse ? "In use" : recognizedDevice ? "Ready" : "Setup required"}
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
                      disabled={busy || inUse || !recognizedDevice}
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
    </div>
  );
}
