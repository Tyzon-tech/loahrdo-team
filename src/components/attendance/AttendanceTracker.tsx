import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { EmptyState, PageHeader, Section } from "@/components/app/PageHeader";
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
    queryFn: () =>
      unwrap(attendanceExcelBrowserFn({ data: { action: "server-identity" } })),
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
  const rememberedId =
    remembered && remembered.serverId === serverId ? remembered.deviceId : null;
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
    <div className="mx-auto w-full max-w-7xl space-y-5">
      <PageHeader
        title="Attendance Tracker"
        description="Open your registered tracker in Microsoft Excel."
        actions={
          recognizedDevice ? (
            <span className="text-sm text-muted-foreground">
              {device.data?.online ? "Workstation authorized" : "Workstation authorized · offline"}
            </span>
          ) : (
            <Button
              variant="outline"
              className="min-h-11"
              disabled={opening || !serverId}
              onClick={() => void pairWorkstation()}
            >
              Authorize this workstation
            </Button>
          )
        }
      />
      {identity.isError && !trackers.isError && (
        <p role="alert" className="text-sm text-destructive">
          The attendance server identity could not be verified. Refresh the page and try again.
        </p>
      )}
      {trackers.isPending ? (
        <p role="status">Loading attendance trackers…</p>
      ) : trackers.isError ? (
        <div className="space-y-3">
          <p role="alert">
            {trackers.error instanceof ApiError
              ? trackers.error.message
              : "Attendance trackers could not be loaded."}
          </p>
          <Button className="min-h-11" variant="outline" onClick={() => void trackers.refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <>
          {cycles.length > 0 ? (
            <label className="block w-full max-w-sm text-sm font-medium">
              Year or academic cycle
              <select
                className="mt-1 h-11 w-full rounded-md border bg-background px-3 text-base"
                value={cycleId}
                onChange={(event) => {
                  setSelectedCycle(event.target.value);
                  setFeedback(undefined);
                }}
              >
                {cycles.map((cycle) => (
                  <option key={cycle.cycleId} value={cycle.cycleId}>
                    {cycle.cycleLabel} ·{" "}
                    {cycle.cycleType === "CALENDAR_YEAR" ? "Calendar year" : "Academic cycle"}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <EmptyState title="No workbook cycles have been registered yet." />
          )}
          {feedback && (
            <p
              role={feedback.error ? "alert" : "status"}
              className={
                feedback.error ? "text-sm text-destructive" : "text-sm text-muted-foreground"
              }
            >
              {feedback.message}
            </p>
          )}
          <div className="grid gap-3 lg:grid-cols-3">
            {classifications.map((group) => {
              const workbook = workbooks.find(
                (entry) => entry.cycleId === cycleId && entry.group === group,
              );
              const available =
                workbook?.editing !== "in-use" &&
                (Boolean(recognizedDevice) || workbook?.editing === "available");
              return (
                <Section
                  key={group}
                  title={group === "NON_TEACHING" ? "Non-Teaching Staff" : DEPARTMENT_LABELS[group]}
                >
                  {workbook ? (
                    <div className="min-w-0 space-y-3 text-sm">
                      <p className="break-words font-medium">{workbook.filename}</p>
                      <dl className="space-y-2">
                        <div>
                          <dt className="font-medium">File synchronization</dt>
                          <dd className="text-muted-foreground">
                            {workbook.currentUploadVerified
                              ? "Current version upload verified"
                              : "Current version synchronization unverified"}
                          </dd>
                        </div>
                        {workbook.lastFileSyncAt && (
                          <div>
                            <dt className="font-medium">Last successful file upload</dt>
                            <dd className="text-muted-foreground">
                              {new Date(workbook.lastFileSyncAt).toLocaleString()}
                            </dd>
                          </div>
                        )}
                        <div>
                          <dt className="font-medium">Editing availability</dt>
                          <dd className="text-muted-foreground">
                            {workbook.editing === "in-use"
                              ? "In use"
                              : available
                                ? "Available on an enrolled workstation"
                                : "Unavailable. Contact HR administration."}
                          </dd>
                        </div>
                      </dl>
                      <Button
                        className="min-h-11 w-full"
                        disabled={opening || !available}
                        onClick={() => void openInExcel(workbook.workbookId)}
                      >
                        Open in Microsoft Excel
                      </Button>
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">No workbook registered.</p>
                  )}
                </Section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
