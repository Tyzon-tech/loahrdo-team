import { createFileRoute } from "@tanstack/react-router";
import {
  boundedConnectorJson,
  connectorErrorResponse,
  connectorResponse,
  connectorTokenFromRequest,
} from "@/server/attendance-workbook-connector-http";

export const Route = createFileRoute("/api/attendance/excel-device")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          const data = await boundedConnectorJson(request, 4096, "Device request is too large.");
          const { attendanceExcelDevice } = await import("@/server/attendance-excel-devices");
          return connectorResponse(
            await attendanceExcelDevice(data, connectorTokenFromRequest(request)),
            200,
          );
        } catch (error) {
          return connectorErrorResponse(error);
        }
      },
    },
  },
});
