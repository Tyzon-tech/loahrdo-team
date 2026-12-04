import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, FileSpreadsheet, Laptop } from "lucide-react";
import { EmptyState } from "@/components/app/PageHeader";
import { Button } from "@/components/ui/button";
import { DEPARTMENT_LABELS } from "@/lib/attendance";
import { ApiError, unwrap } from "@/lib/api";
import {
  attendanceExcelBrowserFn,
  createAttendanceWorkbookLaunchFn,
  listAttendanceTrackersFn,
} from "@/server-functions";

const classifications = ["BASIC_ED", "COLLEGE", "NON_TEACHING"] as const;
const workstationKey = "loa-attendance-workstation";

function openProtocol(uri: string) {
  const anchor = document.createElement("a");
  anchor.href = uri;
  anchor.hidden = true;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export function AttendanceTracker({ actorId }: { actorId: string }) {
  const [selectedCycle, setSelectedCycle] = useState("");
  const [opening, setOpening] = useState(false);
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
    refetchInterval: 15_000,
  });
  const workbooks = trackers.data ?? [];
  const cycles = [...new Map(workbooks.map((workbook) => [workbook.cycleId, workbook])).values()];
  const cycleId =
    cycles.find((cycle) => cycle.cycleId === selectedCycle)?.cycleId ?? cycles[0]?.cycleId;

  async function pairWorkstation() {
    setOpening(true);
    try {
      if (!serverId) throw new Error("The attendance server identity is unavailable.");
      const ticket = await unwrap(
        attendanceExcelBrowserFn({
          data: { action: "pair", origin: window.location.origin },
        }),
      );
      if (!ticket.id || !ticket.uri || ticket.serverId !== serverId) throw new Error();
      setPairing({ id: ticket.id, until: Date.now() + 180_000 });
      openProtocol(ticket.uri);
      setFeedback({
        message:
          "Allow the LOA Excel Desktop Connector to open. Install it through IT if prompted.",
      });
    } catch {
      setFeedback({
        error: true,
        message: "Workstation authorization could not start. Try again or contact IT.",
      });
    } finally {
      setOpening(false);
    }
  }

  async function openInExcel(workbookId: string) {
    setOpening(true);
    setFeedback(undefined);
    try {
      const origin = window.location.origin;
      const { uri } = recognizedDevice
        ? await unwrap(
            attendanceExcelBrowserFn({
              data: { action: "launch", workbookId, origin, deviceId: recognizedDevice },
            }),
          )
        : await unwrap(createAttendanceWorkbookLaunchFn({ data: { workbookId, origin } }));
      if (!uri) throw new Error();
      openProtocol(uri);
      setFeedback({
        message: "Launch request sent. If Excel does not open, contact your HR administrator.",
      });
    } catch {
      setFeedback({
        message: "Could not start Excel. Try again or contact your HR administrator.",
        error: true,
      });
    } finally {
      setOpening(false);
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
            Attendance Trackers
          </h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Open a registered workbook in Microsoft Excel. Saved changes sync automatically.
          </p>
        </div>
        {recognizedDevice ? (
          <span className="rounded-md border bg-card px-3 py-1.5 text-xs font-medium text-foreground">
            {device.data?.online ? "Workstation authorized" : "Authorized · connector offline"}
          </span>
        ) : (
          <Button
            variant="outline"
            className="min-h-10"
            disabled={opening || !serverId}
            onClick={() => void pairWorkstation()}
          >
            <Laptop className="mr-1.5 h-4 w-4" aria-hidden />
            Authorize this workstation
          </Button>
        )}
      </header>

      {identity.isError && !trackers.isError && (
        <p
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive"
        >
          The attendance server identity could not be verified. Refresh the page and try again.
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
              const available =
                workbook?.editing !== "in-use" &&
                (Boolean(recognizedDevice) || workbook?.editing === "available");
              const inUse = workbook?.editing === "in-use";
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
                          {inUse ? "In use" : available ? "Ready" : "Unavailable"}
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
                      disabled={opening || !available}
                      onClick={() => void openInExcel(workbook.workbookId)}
                    >
                      <ExternalLink className="mr-1.5 h-4 w-4" aria-hidden />
                      Open in Microsoft Excel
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
