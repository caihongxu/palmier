import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LinuxPlatform, playwrightConfigEnv } from "../src/platform/linux.js";

const originalConfig = process.env.PLAYWRIGHT_MCP_CONFIG;
let root: string;
let configDir: string;
let xSocket: string;

describe("playwrightConfigEnv", () => {
  beforeEach(() => {
    delete process.env.PLAYWRIGHT_MCP_CONFIG;
    root = fs.mkdtempSync(path.join(os.tmpdir(), "palmier-pw-config-"));
    configDir = path.join(root, "config");
    xSocket = path.join(root, "X0");
    fs.writeFileSync(xSocket, "");
  });

  afterEach(() => {
    if (originalConfig === undefined) delete process.env.PLAYWRIGHT_MCP_CONFIG;
    else process.env.PLAYWRIGHT_MCP_CONFIG = originalConfig;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("points playwright-cli at a config that forces X11 and a usable window size", () => {
    const { PLAYWRIGHT_MCP_CONFIG } = playwrightConfigEnv(configDir, xSocket);
    assert.equal(path.dirname(PLAYWRIGHT_MCP_CONFIG), configDir);
    const config = JSON.parse(fs.readFileSync(PLAYWRIGHT_MCP_CONFIG, "utf-8"));
    assert.deepEqual(config.browser.launchOptions.args, ["--ozone-platform=x11", "--window-size=1280,900"]);
  });

  it("repairs a damaged config file", () => {
    const { PLAYWRIGHT_MCP_CONFIG } = playwrightConfigEnv(configDir, xSocket);
    fs.writeFileSync(PLAYWRIGHT_MCP_CONFIG, "{");
    playwrightConfigEnv(configDir, xSocket);
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(PLAYWRIGHT_MCP_CONFIG, "utf-8")));
  });

  it("leaves Chrome alone when there is no X display", () => {
    fs.rmSync(xSocket);
    assert.deepEqual(playwrightConfigEnv(configDir, xSocket), {});
    assert.equal(fs.existsSync(configDir), false);
  });

  it("respects a config the user already set", () => {
    process.env.PLAYWRIGHT_MCP_CONFIG = "/custom.json";
    assert.deepEqual(playwrightConfigEnv(configDir, xSocket), {});
  });
});

describe("LinuxPlatform.getGuiEnv", { skip: process.platform === "win32" }, () => {
  let home: string;
  const saved = { PATH: process.env.PATH };

  function fakeSystemctl(body: string): void {
    fs.writeFileSync(path.join(home, "systemctl"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "palmier-gui-env-"));
    process.env.PATH = `${home}:${saved.PATH}`;
    // Keeps the config file, whose directory is fixed at import time, from being written.
    process.env.PLAYWRIGHT_MCP_CONFIG = "/custom.json";
  });

  afterEach(() => {
    process.env.PATH = saved.PATH;
    if (originalConfig === undefined) delete process.env.PLAYWRIGHT_MCP_CONFIG;
    else process.env.PLAYWRIGHT_MCP_CONFIG = originalConfig;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("takes the X11 cookie from the systemd user session", () => {
    fakeSystemctl("printf 'DISPLAY=:0\\nXAUTHORITY=/run/user/1000/.auth\\nLANG=C\\n'");
    assert.equal(new LinuxPlatform().getGuiEnv().XAUTHORITY, "/run/user/1000/.auth");
  });

  it("omits the cookie when systemd has none", () => {
    fakeSystemctl("exit 1");
    assert.equal("XAUTHORITY" in new LinuxPlatform().getGuiEnv(), false);
  });
});
