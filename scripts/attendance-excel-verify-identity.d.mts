export function verifyIdentity(
  proof: { serverId: string; publicKey: string; signature: string },
  nonce: string,
): { serverId: string; publicKey: string };

export function verifyLaunchTicket(input: {
  action: "pair" | "session";
  origin: string;
  ticket: string;
  signature: string;
  publicKey: string;
}): void;
