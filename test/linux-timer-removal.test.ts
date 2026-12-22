import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { LinuxPlatform } from "../src/platform/linux.js";

const TASK_ID = "task-1";
const savedEnv = { HOME: process.env.HOME, PATH: process.env.PATH };
let home: string;
let unitDir: string;
let callLog: string;
let platform: LinuxPlatform;

function systemctlCalls(): string[] {
  if (!fs.existsSync(callLog)) return [];
  return fs.readFileSync(callLog, "utf-8").split("\n").filter(Boolean);
}

describe("LinuxPlatform.removeTaskTimer", { skip: process.platform === "win32" }, () => {
  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "palmier-timer-"));
    unitDir = path.join(home, ".config", "systemd", "user");
    callLog = path.join(home, "systemctl.log");
    const binDir = path.join(home, "bin");
    fs.mkdirSync(unitDir, { recursive: true });
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, "systemctl"), `#!/bin/sh\necho "$*" >> "${callLog}"\n`, { mode: 0o755 });

    // The unit directory is resolved from HOME at import time.
    process.env.HOME = home;
    process.env.PATH = `${binDir}:${process.env.PATH}`;
    const { LinuxPlatform } = await import("../src/platform/linux.js");
    platform = new LinuxPlatform();
  });

  beforeEach(() => fs.rmSync(callLog, { force: true }));

  after(() => {
    process.env.HOME = savedEnv.HOME;
    process.env.PATH = savedEnv.PATH;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("does not touch systemd when the task has no units", () => {
    platform.removeTaskTimer(TASK_ID);
    assert.deepEqual(systemctlCalls(), []);
  });

  it("removes a lone service unit and reloads once", () => {
    const service = path.join(unitDir, `palmier-task-${TASK_ID}.service`);
    fs.writeFileSync(service, "");

    platform.removeTaskTimer(TASK_ID);
    platform.removeTaskTimer(TASK_ID);

    assert.equal(fs.existsSync(service), false);
    assert.deepEqual(systemctlCalls(), ["--user daemon-reload"]);
  });

  it("stops and disables the timer before reloading", () => {
    const timer = `palmier-task-${TASK_ID}.timer`;
    fs.writeFileSync(path.join(unitDir, timer), "");
    fs.writeFileSync(path.join(unitDir, `palmier-task-${TASK_ID}.service`), "");

    platform.removeTaskTimer(TASK_ID);

    assert.deepEqual(fs.readdirSync(unitDir), []);
    assert.deepEqual(systemctlCalls(), [
      `--user stop ${timer}`,
      `--user disable ${timer}`,
      "--user daemon-reload",
    ]);
  });
});
