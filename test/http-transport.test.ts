import { after, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import type { HostConfig, RpcMessage } from "../src/types.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "palmier-http-"));
// The config directory is resolved from the home folder at import time.
process.env.HOME = home;
process.env.USERPROFILE = home;
const { startHttpTransport } = await import("../src/transports/http-transport.js");
const { addClient } = await import("../src/client-store.js");

const EVIL = "http://attacker.example";
const rpcCalls: RpcMessage[] = [];
let server: http.Server;
let port: number;

function request(
  method: string,
  url: string,
  headers: http.OutgoingHttpHeaders = {},
  localAddress?: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: url, method, headers, localAddress, agent: false },
      (res) => {
        resolve(res.statusCode!);
        res.destroy();
      },
    );
    req.on("error", reject);
    req.end(method === "POST" ? "{}" : undefined);
  });
}

async function rpc(headers: http.OutgoingHttpHeaders, localAddress?: string) {
  rpcCalls.length = 0;
  const status = await request("POST", "/rpc/task.create", headers, localAddress);
  return { status, handled: rpcCalls.length > 0 };
}

const ACCEPTED = { status: 200, handled: true };
const FORBIDDEN = { status: 403, handled: false };

describe("HTTP transport trust of loopback callers", () => {
  before(async () => {
    const listen = mock.method(http.Server.prototype, "listen");
    const config = { hostId: "test-host", projectRoot: home } as HostConfig;
    await new Promise<void>((resolve, reject) => {
      startHttpTransport(
        config,
        async (req) => { rpcCalls.push(req); return { ok: true }; },
        0,
        () => undefined,
        undefined,
        resolve,
      ).catch(reject);
    });
    server = listen.mock.calls[0].this as http.Server;
    listen.mock.restore();
    port = (server.address() as AddressInfo).port;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("accepts local tools that send no Origin", async () => {
    assert.deepEqual(await rpc({}), ACCEPTED);
  });

  it("accepts the local web UI under every loopback name", async () => {
    for (const name of ["localhost", "127.0.0.1", "[::1]"]) {
      const host = `${name}:${port}`;
      assert.deepEqual(await rpc({ host, origin: `http://${host}` }), ACCEPTED, name);
    }
  });

  it("rejects another site's Origin", async () => {
    const host = `localhost:${port}`;
    for (const origin of [EVIL, "null", "http://localhost:1", `https://${host}`]) {
      assert.deepEqual(await rpc({ host, origin, "content-type": "text/plain" }), FORBIDDEN, origin);
    }
  });

  it("rejects a non-loopback Host even when Origin matches it", async () => {
    for (const name of ["attacker.example", "localhost.attacker.example", "127.0.0.1.attacker.example"]) {
      const host = `${name}:${port}`;
      assert.deepEqual(await rpc({ host, origin: `http://${host}` }), FORBIDDEN, name);
      assert.deepEqual(await rpc({ host }), FORBIDDEN, name);
    }
  });

  it("rejects another site's Origin on the other loopback-only routes", async () => {
    const routes = [
      ["POST", "/notify?taskId=x"],
      ["POST", "/request-confirmation?taskId=x"],
      ["POST", "/task-event/pop?taskId=x"],
      ["POST", "/event"],
      ["POST", "/pair-register"],
      ["POST", "/pair"],
      ["GET", "/events"],
      ["GET", "/"],
    ];
    for (const [method, url] of routes) {
      assert.equal(await request(method, url, { origin: EVIL }), 403, url);
    }
  });

  it("keeps /health open", async () => {
    assert.equal(await request("GET", "/health", { host: "attacker.example", origin: EVIL }), 200);
  });

  it("accepts a valid client token regardless of Host and Origin", async () => {
    const authorization = `Bearer ${addClient("test").token}`;
    assert.deepEqual(await rpc({ authorization, host: "proxy.example", origin: "https://proxy.example" }), ACCEPTED);
    assert.deepEqual(await rpc({ authorization: "Bearer wrong", origin: EVIL }), FORBIDDEN);
  });

  it("still requires a token from non-loopback callers", { skip: process.platform !== "linux" }, async () => {
    assert.deepEqual(await rpc({}, "127.0.0.2"), { status: 401, handled: false });
    const authorization = `Bearer ${addClient("lan").token}`;
    assert.deepEqual(await rpc({ authorization }, "127.0.0.2"), ACCEPTED);
  });
});
