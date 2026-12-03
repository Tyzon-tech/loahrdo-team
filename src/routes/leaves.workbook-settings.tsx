import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { AttendanceWorkbookEditor } from "@/components/attendance/AttendanceWorkbookEditor";
import { AttendanceWorkbookRegistry } from "@/components/attendance/AttendanceWorkbookRegistry";
import { Button } from "@/components/ui/button";
import { Section } from "@/components/app/PageHeader";
import { attendanceAdminAllowed } from "@/lib/attendance-access";

export const Route = createFileRoute("/leaves/workbook-settings")({
  beforeLoad: ({ context }) => {
    if (!attendanceAdminAllowed(context.attendanceViewer)) throw redirect({ to: "/leaves" });
  },
  head: () => ({ meta: [{ title: "Workbook Settings | LOA HRDO Desk" }] }),
  component: WorkbookSettings,
});

function WorkbookSettings() {
  return (
    <div className="mx-auto w-full max-w-7xl space-y-5">
      <Button asChild variant="outline" className="min-h-11">
        <Link to="/admin/late-absences">Back to Workbook Management</Link>
      </Button>
      <AttendanceWorkbookRegistry settings />
      {import.meta.env.DEV && import.meta.env["VITE_ATTENDANCE_XLSM_EDITOR"] === "true" && (
        <Section title="Original Excel Leave Trackers · Local Evaluation">
          <p className="mb-4 text-sm text-muted-foreground">
            This development-only editor opens the protected XLSM copies. It does not replace the
            production Google Sheets flow or synchronize records to MySQL.
          </p>
          <AttendanceWorkbookEditor />
        </Section>
      )}
    </div>
  );
}
