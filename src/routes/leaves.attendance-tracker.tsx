import { redirect, createFileRoute } from "@tanstack/react-router";
import { AttendanceTracker } from "@/components/attendance/AttendanceTracker";
import { attendanceTrackerAllowed } from "@/lib/attendance-access";

export const Route = createFileRoute("/leaves/attendance-tracker")({
  beforeLoad: ({ context }) => {
    if (!attendanceTrackerAllowed(context.attendanceViewer)) throw redirect({ to: "/leaves" });
  },
  head: () => ({ meta: [{ title: "Attendance Tracker | LOA HRDO Desk" }] }),
  component: TrackerPage,
});

function TrackerPage() {
  const { attendanceViewer } = Route.useRouteContext();
  return attendanceViewer ? <AttendanceTracker actorId={attendanceViewer.id} /> : null;
}
