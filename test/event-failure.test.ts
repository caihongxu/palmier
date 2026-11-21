import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import type { AddressInfo } from "net";

const FAKE_CODEX = `
let input = "";
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  const marker = input.includes("bad-event") ? "[PALMIER_TASK_FAILURE]" : "[PALMIER_TASK_SUCCESS]";
  process.stdout.write("done\\n" + marker + "\\n");
});
`;

let root: string;
let server: http.Server;
let originalEnv: NodeJS.ProcessEnv;
const queue: string[] = [];
const hostEvents: Record<string, unknown>[] = [];

function installFakeCodex(binDir: string): void {
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "fake-codex.cjs"), FAKE_CODEX);
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(binDir, "codex.cmd"), `@node "%~dp0fake-codex.cjs"\r\n@exit /b %errorlevel%\r\n`);
  } else {
    fs.writeFileSync(path.join(binDir, "codex"), `#!/bin/sh\nexec node "$(dirname "$0")/fake-codex.cjs"\n`, { mode: 0o755 });
  }
}

describe("event-triggered run with a failed event", () => {
  before(async () => {
    originalEnv = { ...process.env };
    root = fs.mkdtempSync(path.join(os.tmpdir(), "palmier-event-failure-"));
    const binDir = path.join(root, "bin");
    installFakeCodex(binDir);

    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; });
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        if (req.url?.startsWith("/task-event/pop")) {
          const event = queue.shift();
          res.end(JSON.stringify(event ? { event } : { empty: true }));
          return;
        }
        if (req.url === "/event") hostEvents.push(JSON.parse(body));
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH}`;

    const configDir = path.join(root, ".config", "palmier");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "host.json"), JSON.stringify({
      hostId: "test-host",
      projectRoot: root,
      natsUrl: "nats://localhost",
      natsJwt: "jwt",
      natsNkeySeed: "seed",
      httpPort: port,
    }));
  });

  after(() => {
    server.close();
    process.env = originalEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("ends failed and publishes the failure even when a later event succeeds", async () => {
    // CONFIG_DIR is computed from the home directory when the config module loads.
    const { runCommand } = await import("../src/commands/run.js");
    const task = await import("../src/task.js");

    const taskId = "sms-handler";
    const taskDir = task.getTaskDir(root, taskId);
    task.writeTaskFile(taskDir, {
      frontmatter: {
        id: taskId,
        name: "SMS handler",
        user_prompt: "Handle the message",
        agent: "codex",
        schedule_type: "on_new_sms",
        schedule_enabled: true,
        requires_confirmation: false,
      },
    });
    queue.push("bad-event", "good-event");

    await runCommand(taskId);

    assert.equal(task.readTaskStatus(taskDir)?.running_state, "failed");
    const finalState = hostEvents.filter((e) => e.event_type === "running-state").pop();
    assert.equal(finalState?.running_state, "failed");
  });
});
