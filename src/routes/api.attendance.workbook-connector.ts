import { createFileRoute } from "@tanstack/react-router";
import {
  boundedConnectorJson,
  connectorDeviceFromRequest,
  connectorErrorResponse,
  connectorResponse,
  connectorTokenFromRequest,
  connectorWorkstationFromRequest,
} from "@/server/attendance-workbook-connector-http";

const maxRequestBytes = 36_700_000;

export const Route = createFileRoute("/api/attendance/workbook-connector")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const token = connectorTokenFromRequest(request);
        if (!token) return connectorResponse({ error: "Bearer connector token required." }, 401);
        try {
          const versionId = new URL(request.url).searchParams.get("versionId");
          if (versionId !== null) {
            const { downloadAttendanceWorkbookConnectorVersion } =
              await import("@/server/attendance-workbook-registry");
            const version = await downloadAttendanceWorkbookConnectorVersion(
              token,
              versionId,
              connectorDeviceFromRequest(request),
            );
            return new Response(new Uint8Array(version.bytes), {
              status: 200,
              headers: {
                "Cache-Control": "no-store",
                "Content-Type": "application/vnd.ms-excel.sheet.macroEnabled.12",
                "Content-Disposition": "attachment; filename=workbook.xlsm",
                "X-Content-Type-Options": "nosniff",
              },
            });
          }
          const { getAttendanceWorkbookConnectorState } =
            await import("@/server/attendance-workbook-registry");
          return connectorResponse(
            await getAttendanceWorkbookConnectorState(
              token,
              connectorWorkstationFromRequest(request),
              connectorDeviceFromRequest(request),
            ),
            200,
          );
        } catch (error) {
          return connectorErrorResponse(error);
        }
      },
      POST: async ({ request }) => {
        const token = connectorTokenFromRequest(request);
        if (!token) return connectorResponse({ error: "Bearer connector token required." }, 401);
        const contentLength = Number(request.headers.get("content-length") ?? 0);
        if (contentLength > maxRequestBytes) {
          return connectorResponse({ error: "Workbook upload exceeds the 35 MiB limit." }, 413);
        }
        try {
          const input: unknown = await boundedConnectorJson(
            request,
            maxRequestBytes,
            "Workbook upload exceeds the 35 MiB limit.",
          );
          const { syncAttendanceWorkbookConnector } =
            await import("@/server/attendance-workbook-registry");
          return connectorResponse(
            await syncAttendanceWorkbookConnector(
              token,
              input,
              connectorDeviceFromRequest(request),
            ),
            200,
          );
        } catch (error) {
          return connectorErrorResponse(error);
        }
      },
    },
  },
});
