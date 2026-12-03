const connectorHeaders = {
  "Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export function connectorResponse(body: unknown, status: number) {
  return new Response(JSON.stringify(body), { status, headers: connectorHeaders });
}

export async function boundedConnectorJson(
  request: Request,
  maxBytes: number,
  limitMessage: string,
) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Invalid workbook connector JSON: request body is required.");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(limitMessage);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new Error("Invalid workbook connector JSON.");
  }
}

export function connectorTokenFromRequest(request: Request) {
  const authorization = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization);
  return match?.[1] ?? null;
}

export function connectorWorkstationFromRequest(request: Request) {
  return request.headers.get("x-loa-workstation") ?? undefined;
}

export function connectorDeviceFromRequest(request: Request) {
  const credential = request.headers.get("x-loa-device");
  if (credential === null) return undefined;
  if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) {
    throw new Error("This Excel Desktop connector is invalid, revoked, or no longer authorized.");
  }
  return credential;
}

export function connectorErrorResponse(error: unknown) {
  const message = error instanceof Error ? error.message : "The workbook connector failed.";
  if (
    /invalid, revoked, or no longer authorized|launch link is invalid|Bearer connector token required/i.test(
      message,
    )
  ) {
    return connectorResponse({ error: "Excel Desktop connector authorization failed." }, 401);
  }
  if (
    /Connector conflict|Workbook is in use by|editing lease has expired|editing lease is no longer active/i.test(
      message,
    )
  ) {
    return connectorResponse({ error: message }, 409);
  }
  if (/exceeds the .* limit|too large/i.test(message)) {
    return connectorResponse({ error: message }, 413);
  }
  if (
    /registered workbook|XLSM|workbook upload|workbook package|uploaded workbook|Invalid workbook connector JSON|Setup Required|Register an original|launch/i.test(
      message,
    ) ||
    (error instanceof Error && error.name === "AppError")
  ) {
    return connectorResponse({ error: message }, 400);
  }
  console.error(`[attendance-workbook-connector] ${message}`);
  return connectorResponse({ error: "Workbook synchronization is unavailable." }, 500);
}
