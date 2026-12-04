import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { EmployeeReconciliationPreview } from "@/components/attendance/EmployeeReconciliationPreview";

const previewMock = vi.fn();
const applyMock = vi.fn();

vi.mock("@/server-functions", () => ({
  previewAttendanceEmployeeReconciliationFn: (...args: unknown[]) => previewMock(...args),
  applyHrEmployeeMappingActionFn: (...args: unknown[]) => applyMock(...args),
}));

function renderPreview() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  render(
    <QueryClientProvider client={client}>
      <EmployeeReconciliationPreview />
    </QueryClientProvider>,
  );
  return { invalidate };
}

describe("EmployeeReconciliationPreview UI", () => {
  it("shows read-only hold notice when actionsAllowed is false and triggers mapping actions when allowed", async () => {
    previewMock.mockResolvedValueOnce({
      ok: true,
      data: {
        actionsAllowed: false,
        workbooks: [
          {
            group: "BASIC_ED",
            status: "READ",
            version: 1,
            namedRows: 1,
            validatedRows: 1,
            issues: 0,
          },
        ],
        missingFiles: [],
        counts: { LEGACY_CLASSIFICATION: 1 },
        items: [
          {
            status: "LEGACY_CLASSIFICATION",
            excel: {
              group: "BASIC_ED",
              workbookId: "wb-1",
              cycleId: "c-1",
              versionId: "v-1",
              row: 8,
              fullName: "ADOLFO, STEPHANIE JOY A.",
            },
            mysql: {
              id: "p-1",
              group: "NON_TEACHING",
              row: 8,
              fullName: "ADOLFO, STEPHANIE JOY A.",
            },
            mappingReady: false,
            note: "MySQL records this name under a different classification.",
          },
        ],
      },
    });
    const { invalidate } = renderPreview();
    fireEvent.click(screen.getByRole("button", { name: "Compare with Excel" }));
    await screen.findByText(/Read-only preview: mapping changes are held/);
    expect(screen.queryByRole("button", { name: "Correct Classification" })).toBeNull();

    // Isolated mode enabled: action button calls applyHrEmployeeMappingActionFn & invalidates dashboard
    previewMock.mockResolvedValueOnce({
      ok: true,
      data: {
        actionsAllowed: true,
        workbooks: [
          {
            group: "BASIC_ED",
            status: "READ",
            version: 1,
            namedRows: 1,
            validatedRows: 1,
            issues: 0,
          },
        ],
        missingFiles: [],
        counts: { LEGACY_CLASSIFICATION: 1 },
        items: [
          {
            status: "LEGACY_CLASSIFICATION",
            excel: {
              group: "BASIC_ED",
              workbookId: "wb-1",
              cycleId: "c-1",
              versionId: "v-1",
              row: 8,
              fullName: "SYNTHETIC, BASICED A.",
            },
            mysql: {
              id: "p-1",
              group: "NON_TEACHING",
              row: 8,
              fullName: "SYNTHETIC, BASICED A.",
            },
            mappingReady: false,
            note: "Classification differs.",
          },
        ],
      },
    });
    applyMock.mockResolvedValueOnce({
      ok: true,
      data: { group: "BASIC_ED", row: 8, fullName: "SYNTHETIC, BASICED A." },
    });
    previewMock.mockResolvedValueOnce({
      ok: true,
      data: { actionsAllowed: true, workbooks: [], missingFiles: [], counts: {}, items: [] },
    });

    fireEvent.click(screen.getByRole("button", { name: "Compare again" }));
    const correctBtn = await screen.findByRole("button", { name: "Correct Classification" });
    fireEvent.click(correctBtn);
    await waitFor(() =>
      expect(applyMock).toHaveBeenCalledWith({
        data: {
          action: "CORRECT_CLASSIFICATION",
          workbookId: "wb-1",
          versionId: "v-1",
          group: "BASIC_ED",
          row: 8,
          expectedFullName: "SYNTHETIC, BASICED A.",
          profileId: "p-1",
        },
      }),
    );
    await screen.findByText(/Saved Basic Education row 8 for SYNTHETIC, BASICED A\./);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["attendance-admin"] });
  });
});
