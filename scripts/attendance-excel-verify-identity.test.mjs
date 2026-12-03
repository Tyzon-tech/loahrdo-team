import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { test } from "node:test";
import { verifyIdentity, verifyLaunchTicket } from "./attendance-excel-verify-identity.mjs";

test("signed identity rejects copied IDs, altered proofs and replayed challenges", () => {
  const serverId = "a".repeat(64);
  const nonce = randomBytes(32).toString("base64url");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const proof = {
    serverId,
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    signature: sign(
      null,
      Buffer.from(`loa-excel-identity:v1\n${serverId}\n${nonce}`),
      privateKey,
    ).toString("base64url"),
  };
  assert.deepEqual(verifyIdentity(proof, nonce), {
    serverId,
    publicKey: proof.publicKey,
  });
  assert.throws(() => verifyIdentity(proof, randomBytes(32).toString("base64url")), /identity/);
  assert.throws(() => verifyIdentity({ ...proof, serverId: "b".repeat(64) }, nonce), /identity/);
  const forged = generateKeyPairSync("ed25519");
  const copiedId = {
    ...proof,
    publicKey: forged.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
  };
  assert.throws(() => verifyIdentity(copiedId, nonce), /identity/);
});

test("only a signed ticket for this action, origin and token can authorize a launch", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const origin = "https://new-site.example";
  const ticket = randomBytes(32).toString("base64url");
  const proof = {
    action: "session",
    origin,
    ticket,
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    signature: sign(
      null,
      Buffer.from(`loa-excel-launch:v1\nsession\n${origin}\n${ticket}`),
      privateKey,
    ).toString("base64url"),
  };
  assert.doesNotThrow(() => verifyLaunchTicket(proof));
  assert.throws(() => verifyLaunchTicket({ ...proof, action: "pair" }), /authorization/);
  assert.throws(
    () => verifyLaunchTicket({ ...proof, origin: "https://evil.example" }),
    /authorization/,
  );
  assert.throws(
    () => verifyLaunchTicket({ ...proof, ticket: randomBytes(32).toString("base64url") }),
    /authorization/,
  );
});
