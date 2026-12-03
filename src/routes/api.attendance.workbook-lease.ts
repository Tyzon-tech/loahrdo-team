import { createFileRoute } from "@tanstack/react-router";
import {
  boundedConnectorJson,
  connectorDeviceFromRequest,
  connectorErrorResponse,
  connectorResponse,
  connectorTokenFromRequest,
} from "@/server/attendance-workbook-connector-http";

export const Route = createFileRoute("/api/attendance/workbook-lease")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const token = connectorTokenFromRequest(request);
        if (!token) return connectorResponse({ error: "Bearer connector token required." }, 401);
        try {
          const input = await boundedConnectorJson(
            request,
            4_096,
            "Workbook lease request is too large.",
          );
          const { manageAttendanceWorkbookLease } =
            await import("@/server/attendance-workbook-registry");
          return connectorResponse(
            await manageAttendanceWorkbookLease(token, input, connectorDeviceFromRequest(request)),
            200,
          );
        } catch (error) {
          return connectorErrorResponse(error);
        }
      },
    },
  },
});
