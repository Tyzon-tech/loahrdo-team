import { createPublicKey, randomBytes, verify } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function verifyIdentity(proof, nonce) {
  if (
    !/^[a-f0-9]{64}$/.test(proof?.serverId ?? "") ||
    !/^[A-Za-z0-9_-]{43}$/.test(nonce) ||
    !/^[A-Za-z0-9_-]{50,100}$/.test(proof?.publicKey ?? "") ||
    !/^[A-Za-z0-9_-]{86}$/.test(proof?.signature ?? "")
  ) {
    throw new Error("The website did not prove its Excel connector identity.");
  }
  const publicKey = createPublicKey({
    key: Buffer.from(proof.publicKey, "base64url"),
    type: "spki",
    format: "der",
  });
  if (
    publicKey.asymmetricKeyType !== "ed25519" ||
    !verify(
      null,
      Buffer.from(`loa-excel-identity:v1\n${proof.serverId}\n${nonce}`),
      publicKey,
      Buffer.from(proof.signature, "base64url"),
    )
  ) {
    throw new Error("The website did not prove its Excel connector identity.");
  }
  return { serverId: proof.serverId, publicKey: proof.publicKey };
}

export function verifyLaunchTicket({ publicKey, signature, action, origin, ticket }) {
  if (
    !["pair", "session"].includes(action) ||
    !/^[A-Za-z0-9_-]{43}$/.test(ticket ?? "") ||
    !/^[A-Za-z0-9_-]{86}$/.test(signature ?? "") ||
    !/^[A-Za-z0-9_-]{50,100}$/.test(publicKey ?? "")
  ) {
    throw new Error("The website launch authorization is invalid.");
  }
  const key = createPublicKey({
    key: Buffer.from(publicKey, "base64url"),
    type: "spki",
    format: "der",
  });
  if (
    key.asymmetricKeyType !== "ed25519" ||
    !verify(
      null,
      Buffer.from(`loa-excel-launch:v1\n${action}\n${origin}\n${ticket}`),
      key,
      Buffer.from(signature, "base64url"),
    )
  ) {
    throw new Error("The website launch authorization is invalid.");
  }
}

export async function fetchIdentity(rawOrigin) {
  const origin = new URL(rawOrigin);
  if (
    (origin.protocol !== "https:" &&
      !(origin.protocol === "http:" && ["localhost", "127.0.0.1"].includes(origin.hostname))) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    throw new Error("Use an HTTPS website origin (localhost is allowed for development).");
  }
  const nonce = randomBytes(32).toString("base64url");
  const response = await fetch(new URL("/api/attendance/excel-device", origin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "server-identity", nonce }),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error("The website's Excel connector identity is unavailable.");
  const text = await response.text();
  if (text.length > 4096) throw new Error("The website returned an invalid identity proof.");
  return verifyIdentity(JSON.parse(text), nonce);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const operation =
    process.argv[2] === "--ticket-proof"
      ? Promise.resolve().then(() => {
          verifyLaunchTicket({
            action: process.env.LOA_EXCEL_ACTION,
            origin: process.env.LOA_EXCEL_ORIGIN,
            ticket: process.env.LOA_EXCEL_TICKET,
            signature: process.env.LOA_EXCEL_SIGNATURE,
            publicKey: process.env.LOA_EXCEL_PINNED_KEY,
          });
          console.log("verified");
        })
      : fetchIdentity(process.argv[2]).then((identity) => console.log(JSON.stringify(identity)));
  operation.catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
