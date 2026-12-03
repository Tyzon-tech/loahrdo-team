import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
} from "node:crypto";
import { link, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { privateWorkbookRoot } from "../../scripts/attendance-workbooks.mjs";
import { serverEnv } from "./env";

const serverIdentityContext = "loa-attendance-excel-server-identity:v1\0";

export function deriveAttendanceExcelServerId(secret: string, databaseName: string) {
  if (Buffer.byteLength(secret) < 32) {
    throw new Error("TICKET_VERIFICATION_SECRET must contain at least 32 bytes.");
  }
  if (!databaseName.trim()) throw new Error("DB_NAME must be configured.");
  return createHmac("sha256", secret)
    .update(serverIdentityContext)
    .update(databaseName)
    .digest("hex");
}

export function attendanceExcelServerId() {
  return deriveAttendanceExcelServerId(
    serverEnv("TICKET_VERIFICATION_SECRET"),
    serverEnv("DB_NAME"),
  );
}

const proofContext = "loa-excel-identity:v1\n";
const noncePattern = /^[A-Za-z0-9_-]{43}$/;

async function instanceKey(root: string, databaseName: string) {
  const filename = path.join(
    root,
    `excel-instance-identity-${createHash("sha256").update(databaseName).digest("hex").slice(0, 16)}.pem`,
  );
  let pem: string;
  try {
    pem = await readFile(filename, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const { privateKey } = generateKeyPairSync("ed25519");
    const temporary = path.join(root, `.excel-instance-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, privateKey.export({ format: "pem", type: "pkcs8" }), {
        flag: "wx",
        mode: 0o600,
      });
      try {
        await link(temporary, filename);
      } catch (linkError) {
        if ((linkError as NodeJS.ErrnoException).code !== "EEXIST") throw linkError;
      }
    } finally {
      await rm(temporary, { force: true });
    }
    pem = await readFile(filename, "utf8");
  }
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Invalid Excel instance identity key.");
  const publicKey = createPublicKey(key)
    .export({ format: "der", type: "spki" })
    .toString("base64url");
  return { key, publicKey };
}

export async function attendanceExcelIdentityProof(nonce: string, root?: string) {
  if (!noncePattern.test(nonce)) throw new Error("Invalid Excel identity challenge.");
  const { key, publicKey } = await instanceKey(
    root ?? (await privateWorkbookRoot()),
    serverEnv("DB_NAME"),
  );
  const serverId = attendanceExcelServerId();
  return {
    serverId,
    publicKey,
    keyId: createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex"),
    signature: sign(null, Buffer.from(`${proofContext}${serverId}\n${nonce}`), key).toString(
      "base64url",
    ),
  };
}

export async function signAttendanceExcelTicket(
  action: "pair" | "session",
  origin: string,
  ticket: string,
) {
  const { key } = await instanceKey(await privateWorkbookRoot(), serverEnv("DB_NAME"));
  return sign(
    null,
    Buffer.from(`loa-excel-launch:v1\n${action}\n${origin}\n${ticket}`),
    key,
  ).toString("base64url");
}
