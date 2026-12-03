import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const enabled = process.platform === "win32";
const ticket = "A".repeat(43);

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function runProtocol({
  localAppData,
  scriptPath,
  origin,
  requests,
  signer,
  operation = "pair",
}) {
  const proof = sign(
    null,
    Buffer.from(`loa-excel-launch:v1\n${operation}\n${origin}\n${ticket}`),
    signer,
  ).toString("base64url");
  const uri = `loa-excel://${operation}?ticket=${ticket}&origin=${encodeURIComponent(origin)}&proof=${proof}`;
  const child = spawn(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-File",
      scriptPath,
      "-LaunchUri",
      uri,
    ],
    {
      env: {
        ...process.env,
        LOCALAPPDATA: localAppData,
        LOA_EXCEL_CONNECTOR_TEST_MODE: "1",
      },
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const result = await new Promise((resolve) => {
    const timeout = setTimeout(() => {
      child.kill();
      resolve({ error: new Error("The PowerShell connector test timed out."), status: null });
    }, 20_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      resolve({ error, status: null });
    });
    child.once("close", (status) => {
      clearTimeout(timeout);
      resolve({ status });
    });
  });
  assert.ifError(result.error);
  if (result.status !== 0) {
    let diagnostic = "";
    try {
      diagnostic = await readFile(
        path.join(localAppData, "LOA", "excel-connector", "connector.log"),
        "utf8",
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const observed = requests.map(
      ({ serverId, action, responseFinished, responseSent, method, path: requestPath }) => ({
        serverId,
        action,
        responseFinished,
        responseSent,
        method,
        path: requestPath,
      }),
    );
    throw new Error(`${stdout}\n${stderr}\n${diagnostic}\n${JSON.stringify(observed)}`);
  }
}

test(
  "routes pairing by ticket origin and keeps credentials isolated by server identity",
  { skip: !enabled && "The installed protocol launcher runs on Windows PowerShell." },
  async () => {
    const localAppData = await mkdtemp(path.join(os.tmpdir(), "loa-excel-origin-test-"));
    const connectorRoot = path.join(localAppData, "LOA", "excel-connector");
    const scriptsRoot = path.join(connectorRoot, "app", "scripts");
    const scriptPath = path.join(scriptsRoot, "attendance-workbook-desktop-startup.ps1");
    const configPath = path.join(connectorRoot, "workstation.json");
    const mainServerId = "a".repeat(64);
    const isolatedServerId = "b".repeat(64);
    const requests = [];
    const devices = new Map();
    const keys = new Map([
      [mainServerId, generateKeyPairSync("ed25519")],
      [isolatedServerId, generateKeyPairSync("ed25519")],
    ]);
    const makeServer = (serverId, signer = null) =>
      http.createServer((request, response) => {
        let body = "";
        const observed = {
          serverId,
          method: request.method,
          path: request.url,
          action: null,
          responseFinished: false,
        };
        requests.push(observed);
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          let parsedBody;
          try {
            parsedBody = JSON.parse(body);
          } catch {
            observed.invalidJson = true;
            response.writeHead(400, { connection: "close" });
            response.end();
            return;
          }
          const action = parsedBody.action;
          observed.action = action;
          observed.authorizationPresent = Boolean(request.headers.authorization);
          const send = (payload) => {
            const data = JSON.stringify(payload);
            observed.responseSent = true;
            response.on("finish", () => {
              observed.responseFinished = true;
            });
            response.writeHead(200, {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(data),
              connection: "close",
            });
            response.end(data);
          };
          if (action === "server-identity") {
            const { privateKey, publicKey } = signer ?? keys.get(serverId);
            send({
              serverId,
              publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
              signature: sign(
                null,
                Buffer.from(`loa-excel-identity:v1\n${serverId}\n${parsedBody.nonce}`),
                privateKey,
              ).toString("base64url"),
            });
            return;
          }
          if (action === "health") {
            send({ id: devices.get(request.headers.authorization) });
            return;
          }
          if (action === "pair") {
            const key = request.headers.authorization ?? `Bearer ${parsedBody.credential}`;
            let deviceId = devices.get(key);
            if (!deviceId) {
              deviceId = `device-${devices.size + 1}`;
              devices.set(key, deviceId);
            }
            send({ id: deviceId });
            return;
          }
          if (action === "launch") {
            send({
              sessionToken: ticket,
              workbookId: "123e4567-e89b-12d3-a456-426614174000",
              actorId: "hr-test-user",
            });
            return;
          }
          response.writeHead(400);
          response.end("{}");
        });
      });

    const mainServer = makeServer(mainServerId);
    const isolatedServer = makeServer(isolatedServerId);
    const cloneKey = generateKeyPairSync("ed25519");
    const cloneServer = makeServer(mainServerId, cloneKey);
    const mainOrigin = await listen(mainServer);
    const aliasOrigin = mainOrigin.replace("127.0.0.1", "localhost");
    const isolatedOrigin = await listen(isolatedServer);
    const cloneOrigin = await listen(cloneServer);
    const fakeNode = path.join(connectorRoot, "fake-node.cmd");
    try {
      await mkdir(scriptsRoot, { recursive: true });
      await writeFile(
        scriptPath,
        await readFile(path.join(root, "scripts", "attendance-workbook-desktop-startup.ps1")),
      );
      await writeFile(
        path.join(scriptsRoot, "attendance-excel-verify-identity.mjs"),
        await readFile(path.join(root, "scripts", "attendance-excel-verify-identity.mjs")),
      );
      await writeFile(
        configPath,
        JSON.stringify({
          url: "http://127.0.0.1:8081",
          node: process.execPath,
          credential: null,
          pending: null,
        }),
      );

      await runProtocol({
        localAppData,
        scriptPath,
        origin: mainOrigin,
        requests,
        signer: keys.get(mainServerId).privateKey,
      });
      assert.equal(
        requests.some((request) => request.action === "pair" && request.serverId === mainServerId),
        true,
      );
      assert.equal(
        requests.some((request) => request.serverId === isolatedServerId),
        false,
      );

      const settings = JSON.parse((await readFile(configPath, "utf8")).replace(/^\uFEFF/, ""));
      settings.node = fakeNode;
      await writeFile(configPath, JSON.stringify(settings));
      await writeFile(
        fakeNode,
        `@echo off\r\nif /i "%~nx1"=="attendance-excel-verify-identity.mjs" "${process.execPath}" %*\r\nexit /b 0\r\n`,
      );
      await runProtocol({
        localAppData,
        scriptPath,
        origin: mainOrigin,
        requests,
        signer: keys.get(mainServerId).privateKey,
        operation: "session",
      });
      assert.equal(
        requests.some(
          (request) => request.action === "launch" && request.serverId === mainServerId,
        ),
        true,
      );

      const beforeForged = requests.length;
      await assert.rejects(
        runProtocol({
          localAppData,
          scriptPath,
          origin: mainOrigin,
          requests,
          signer: keys.get(isolatedServerId).privateKey,
          operation: "session",
        }),
        /connector could not/i,
      );
      assert.equal(
        requests
          .slice(beforeForged)
          .some((request) => request.action === "launch" || request.action === "health"),
        false,
      );

      const beforeAlias = devices.size;
      await runProtocol({
        localAppData,
        scriptPath,
        origin: aliasOrigin,
        requests,
        signer: keys.get(mainServerId).privateKey,
      });
      assert.equal(devices.size, beforeAlias);

      await runProtocol({
        localAppData,
        scriptPath,
        origin: isolatedOrigin,
        requests,
        signer: keys.get(isolatedServerId).privateKey,
      });
      assert.equal(devices.size, beforeAlias + 1);
      const isolatedSettings = JSON.parse(
        (await readFile(configPath, "utf8")).replace(/^\uFEFF/, ""),
      );
      assert.equal(isolatedSettings.servers.length, 2);
      assert.notEqual(
        isolatedSettings.servers[0].credential,
        isolatedSettings.servers[1].credential,
      );

      await runProtocol({
        localAppData,
        scriptPath,
        origin: cloneOrigin,
        requests,
        signer: cloneKey.privateKey,
      });
      const clonedSettings = JSON.parse(
        (await readFile(configPath, "utf8")).replace(/^\uFEFF/, ""),
      );
      assert.equal(clonedSettings.servers.length, 3);
      assert.equal(clonedSettings.servers[0].serverId, clonedSettings.servers[2].serverId);
      assert.notEqual(clonedSettings.servers[0].publicKey, clonedSettings.servers[2].publicKey);
      assert.notEqual(clonedSettings.servers[0].credential, clonedSettings.servers[2].credential);

      const original = keys.get(mainServerId);
      keys.set(mainServerId, generateKeyPairSync("ed25519"));
      const previouslyAuthorized = devices.size;
      await assert.rejects(
        runProtocol({
          localAppData,
          scriptPath,
          origin: mainOrigin,
          requests,
          signer: original.privateKey,
          operation: "session",
        }),
        /identity|connector could not/i,
      );
      assert.equal(devices.size, previouslyAuthorized);
      keys.set(mainServerId, original);
    } finally {
      await Promise.all([
        new Promise((resolve) => mainServer.close(resolve)),
        new Promise((resolve) => isolatedServer.close(resolve)),
        new Promise((resolve) => cloneServer.close(resolve)),
      ]);
      await rm(localAppData, { recursive: true, force: true });
    }
  },
);
