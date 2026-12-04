import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Section } from "@/components/app/PageHeader";
import { DEPARTMENT_LABELS } from "@/lib/attendance";
import { unwrap } from "@/lib/api";
import type { ReconciliationItem } from "@/lib/attendance-employee-reconciliation";
import {
  applyHrEmployeeMappingActionFn,
  previewAttendanceEmployeeReconciliationFn,
} from "@/server-functions";

const statusLabels: Record<string, string> = {
  MATCHED: "Matched",
  ROW_CHANGED: "Row changed",
  LEGACY_CLASSIFICATION: "Classification differs",
  NEW_IN_EXCEL: "Not in MySQL",
  DUPLICATE_IDENTITY: "Duplicate identity",
  ROW_CONFLICT: "Row holds another employee",
  NEEDS_ROW_VALIDATION: "Row needs cell review",
  MISSING_FROM_EXCEL: "Not in Excel",
};

type MappingActionKind = "CONFIRM" | "CORRECT_CLASSIFICATION" | "CREATE_PROFILE" | "MOVE_ROW";

function actionFor(item: ReconciliationItem): { action: MappingActionKind; label: string } | null {
  if (!item.excel) return null;
  if (item.status === "MATCHED" && item.mysql) {
    return { action: "CONFIRM", label: "Confirm Mapping" };
  }
  if (item.status === "LEGACY_CLASSIFICATION" && item.mysql) {
    return { action: "CORRECT_CLASSIFICATION", label: "Correct Classification" };
  }
  if (item.status === "NEW_IN_EXCEL") {
    return { action: "CREATE_PROFILE", label: "Create Profile" };
  }
  if (item.status === "ROW_CHANGED" && item.mysql) {
    return { action: "MOVE_ROW", label: "Update Row" };
  }
  return null;
}

export function EmployeeReconciliationPreview() {
  const cache = useQueryClient();
  const [busyKey, setBusyKey] = useState("");
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const preview = useQuery({
    queryKey: ["attendance-employee-reconciliation"],
    queryFn: () => unwrap(previewAttendanceEmployeeReconciliationFn({ data: {} })),
    enabled: false,
  });
  const data = preview.data;

  async function applyAction(item: ReconciliationItem, action: MappingActionKind, key: string) {
    if (!item.excel || busyKey) return;
    setBusyKey(key);
    setFeedback(null);
    try {
      const saved = await unwrap(
        applyHrEmployeeMappingActionFn({
          data: {
            action,
            workbookId: item.excel.workbookId,
            versionId: item.excel.versionId,
            group: item.excel.group,
            row: item.excel.row,
            expectedFullName: item.excel.fullName,
            profileId: item.mysql?.id,
          },
        }),
      );
      setFeedback({
        kind: "ok",
        text: `Saved ${DEPARTMENT_LABELS[saved.group]} row ${saved.row} for ${saved.fullName}.`,
      });
      await Promise.all([
        preview.refetch(),
        cache.invalidateQueries({ queryKey: ["attendance-admin"] }),
      ]);
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : "The mapping action could not be completed.",
      });
    } finally {
      setBusyKey("");
    }
  }

  return (
    <Section title="Employee Mapping Review">
      <p className="mb-3 text-sm text-muted-foreground">
        Compares the latest registered Excel workbooks with existing attendance profiles.
      </p>
      <Button
        className="min-h-11"
        variant="outline"
        disabled={preview.isFetching}
        onClick={() => void preview.refetch()}
      >
        {preview.isFetching ? "Comparing…" : data ? "Compare again" : "Compare with Excel"}
      </Button>
      {preview.isError && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {preview.error instanceof Error ? preview.error.message : "The comparison failed."}
        </p>
      )}
      {feedback && (
        <p
          role={feedback.kind === "error" ? "alert" : "status"}
          className={`mt-3 text-sm ${feedback.kind === "error" ? "text-destructive" : "text-foreground"}`}
        >
          {feedback.text}
        </p>
      )}
      {data && (
        <div className="mt-4 space-y-4">
          {!data.actionsAllowed && (
            <p
              role="status"
              className="rounded-md border bg-muted p-3 text-sm text-muted-foreground"
            >
              Read-only preview: mapping changes are held while HR calendar validation and source
              arbitration holds remain active.
            </p>
          )}
          <ul className="grid gap-2 text-sm sm:grid-cols-3">
            {data.workbooks.map((workbook) => (
              <li key={workbook.group} className="rounded-md border p-3">
                <p className="font-medium">{DEPARTMENT_LABELS[workbook.group]}</p>
                {workbook.status === "READ" ? (
                  <p className="text-muted-foreground">
                    Version {workbook.version}: {workbook.validatedRows} of {workbook.namedRows}{" "}
                    rows validated
                  </p>
                ) : (
                  <p className="text-muted-foreground">
                    {workbook.status === "NOT_REGISTERED"
                      ? "No registered workbook"
                      : workbook.message}
                  </p>
                )}
              </li>
            ))}
          </ul>
          {data.missingFiles.length > 0 && (
            <p role="alert" className="rounded-md border border-destructive p-3 text-sm">
              {data.missingFiles.length} registered workbook version file(s) are missing from
              private storage:{" "}
              {data.missingFiles
                .map((file) => `${DEPARTMENT_LABELS[file.group]} v${file.version}`)
                .join(", ")}
              .
            </p>
          )}
          <p className="text-sm">
            {Object.entries(data.counts)
              .map(([status, count]) => `${statusLabels[status] ?? status}: ${count}`)
              .join(" · ")}
          </p>
          {data.items.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-left text-sm">
                <thead>
                  <tr className="border-b">
                    <th className="p-2">Status</th>
                    <th className="p-2">Excel</th>
                    <th className="p-2">MySQL</th>
                    <th className="p-2">Note</th>
                    <th className="p-2">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((item, index) => {
                    const action = actionFor(item);
                    const rowKey = `${item.status}:${item.excel?.group ?? ""}:${item.excel?.row ?? ""}:${item.mysql?.id ?? index}`;
                    return (
                      <tr key={rowKey} className="border-b align-top">
                        <td className="p-2">{statusLabels[item.status]}</td>
                        <td className="p-2">
                          {item.excel
                            ? `${item.excel.fullName} · ${DEPARTMENT_LABELS[item.excel.group]} row ${item.excel.row}`
                            : "—"}
                        </td>
                        <td className="p-2">
                          {item.mysql
                            ? `${item.mysql.fullName} · ${DEPARTMENT_LABELS[item.mysql.group]} row ${item.mysql.row}`
                            : "—"}
                        </td>
                        <td className="p-2 text-muted-foreground">{item.note}</td>
                        <td className="p-2">
                          {action && data.actionsAllowed ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={Boolean(busyKey)}
                              onClick={() => void applyAction(item, action.action, rowKey)}
                            >
                              {busyKey === rowKey ? "Saving…" : action.label}
                            </Button>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Section>
  );
}
