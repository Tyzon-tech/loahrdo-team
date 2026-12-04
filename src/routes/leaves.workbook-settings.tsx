import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { AttendanceWorkbookRegistry } from "@/components/attendance/AttendanceWorkbookRegistry";
import { EmployeeReconciliationPreview } from "@/components/attendance/EmployeeReconciliationPreview";
import { Button } from "@/components/ui/button";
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
      <EmployeeReconciliationPreview />
    </div>
  );
}
