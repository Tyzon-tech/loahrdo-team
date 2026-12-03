import { createFileRoute } from "@tanstack/react-router";
import {
  boundedConnectorJson,
  connectorErrorResponse,
  connectorResponse,
  connectorTokenFromRequest,
} from "@/server/attendance-workbook-connector-http";

export const Route = createFileRoute("/api/attendance/workbook-launch")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const token = connectorTokenFromRequest(request);
        if (!token) return connectorResponse({ error: "Bearer connector token required." }, 401);
        try {
          const input = await boundedConnectorJson(
            request,
            16_384,
            "Workbook launch request is too large.",
          );
          const { consumeAttendanceWorkbookLaunch } =
            await import("@/server/attendance-workbook-registry");
          return connectorResponse(await consumeAttendanceWorkbookLaunch(token, input), 200);
        } catch (error) {
          return connectorErrorResponse(error);
        }
      },
    },
  },
});
