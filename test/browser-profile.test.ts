import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const NO_SCREEN = { left: 10, right: 554, work_area_left: 0, work_area_right: 0, work_area_top: 0, work_area_bottom: 0 };
const SCREEN = { left: 0, right: 544, work_area_left: 0, work_area_right: 1440, work_area_top: 0, work_area_bottom: 900 };

// The profile location is resolved from the home directory at import time.
const originalEnv = { ...process.env };
const home = fs.mkdtempSync(path.join(os.tmpdir(), "palmier-profile-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.XDG_CACHE_HOME;
const { prepareBrowserProfile, SECOND_PROFILE_DIR, stripWindowPlacement } = await import("../src/browser-profile.js");
const { renderAgentInstructions } = await import("../src/agents/shared-prompt.js");
assert.ok(SECOND_PROFILE_DIR.startsWith(home), "tests must not touch the real profile");

after(() => {
  process.env = originalEnv;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("stripWindowPlacement", () => {
  for (const placement of [NO_SCREEN, SCREEN]) for (const [name, browser, expected] of [
    ["only key", { window_placement: placement }, {}],
    ["first key", { window_placement: placement, b: 1 }, { b: 1 }],
    ["middle key", { a: 1, window_placement: placement, b: 1 }, { a: 1, b: 1 }],
    ["last key", { a: 1, window_placement: placement }, { a: 1 }],
  ] as const) {
    it(`removes one saved ${placement === SCREEN ? "with" : "without"} a screen as the ${name}`, () => {
      for (const indent of [0, 2]) {
        const out = stripWindowPlacement(JSON.stringify({ browser, z: 1 }, null, indent));
        assert.deepEqual(JSON.parse(out), { browser: expected, z: 1 });
      }
    });
  }

  it("keeps unrelated keys", () => {
    const prefs = JSON.stringify({ exceptions: { a: {}, window_placement: {} }, app_window_placement: NO_SCREEN });
    assert.equal(stripWindowPlacement(prefs), prefs);
  });
});

describe("prepareBrowserProfile", { skip: process.platform !== "linux" }, () => {
  const projectRoot = path.join(home, "palmier");
  const profile = path.join(home, ".config", "palmier", "chrome-profile");
  const hash = createHash("sha1").update(projectRoot).digest("hex").substring(0, 16);
  const legacy = path.join(home, ".cache", "ms-playwright", "daemon", hash, "ud-default-chrome");
  const bad = JSON.stringify({ browser: { window_placement: NO_SCREEN } });
  const prepare = () => prepareBrowserProfile(projectRoot);

  function write(file: string, content: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  beforeEach(() => {
    delete process.env.PLAYWRIGHT_MCP_USER_DATA_DIR;
    for (const entry of fs.readdirSync(home)) fs.rmSync(path.join(home, entry), { recursive: true, force: true });
    fs.mkdirSync(path.join(projectRoot, ".playwright"), { recursive: true });
    write(path.join(legacy, "Default", "Cookies"), "logins");
    write(path.join(legacy, "Default", "Cache", "data"), "x");
    fs.symlinkSync("host-2147483646", path.join(legacy, "SingletonLock"));
  });

  it("copies the previous profile once, without caches or locks", async () => {
    assert.deepEqual(await prepare(), { PLAYWRIGHT_MCP_USER_DATA_DIR: profile });
    assert.equal(fs.readFileSync(path.join(profile, "Default", "Cookies"), "utf-8"), "logins");
    assert.deepEqual(fs.readdirSync(profile), ["Default"]);
    assert.deepEqual(fs.readdirSync(path.join(profile, "Default")), ["Cookies"]);
    assert.equal(fs.statSync(profile).mode & 0o777, 0o700);
    assert.ok(fs.existsSync(path.join(legacy, "Default", "Cookies")));

    write(path.join(profile, "Default", "Cookies"), "newer logins");
    await prepare();
    assert.equal(fs.readFileSync(path.join(profile, "Default", "Cookies"), "utf-8"), "newer logins");
  });

  it("keeps using the previous profile until it can be copied", async () => {
    fs.rmSync(path.join(legacy, "SingletonLock"));
    fs.symlinkSync(`host-${process.pid}`, path.join(legacy, "SingletonLock"));
    assert.deepEqual(await prepare(), { PLAYWRIGHT_MCP_USER_DATA_DIR: legacy });
    fs.rmSync(path.join(legacy, "SingletonLock"));
    assert.deepEqual(await prepare(), { PLAYWRIGHT_MCP_USER_DATA_DIR: profile });
  });

  it("copes with two tasks copying at the same time", async () => {
    const results = await Promise.all([prepare(), prepare(), prepare()]);
    for (const env of results) assert.deepEqual(env, { PLAYWRIGHT_MCP_USER_DATA_DIR: profile });
    assert.deepEqual(fs.readdirSync(path.dirname(profile)), ["chrome-profile"]);
  });

  it("uses the fixed profile when there is nothing to copy", async () => {
    fs.rmSync(legacy, { recursive: true });
    assert.deepEqual(await prepare(), { PLAYWRIGHT_MCP_USER_DATA_DIR: profile });
  });

  it("respects a profile the user already set", async () => {
    process.env.PLAYWRIGHT_MCP_USER_DATA_DIR = path.join(home, "mine");
    assert.deepEqual(await prepare(), { PLAYWRIGHT_MCP_USER_DATA_DIR: path.join(home, "mine") });
    assert.equal(fs.existsSync(profile), false);
  });

  it("removes the saved window position, unless Chrome is open", async () => {
    const prefs = [profile, SECOND_PROFILE_DIR].map((dir) => path.join(dir, "Default", "Preferences"));
    for (const p of prefs) write(p, bad);
    fs.symlinkSync(`host-${process.pid}`, path.join(profile, "SingletonLock"));
    await prepare();
    assert.deepEqual(prefs.map((p) => fs.readFileSync(p, "utf-8")), [bad, '{"browser":{}}']);
    fs.rmSync(path.join(profile, "SingletonLock"));
    await prepare();
    assert.equal(fs.readFileSync(prefs[0], "utf-8"), '{"browser":{}}');
  });

  it("puts both profile paths in the launch commands", () => {
    const text = renderAgentInstructions({ endpointDocs: "", profileDir: profile, taskDescription: "" });
    assert.ok(text.includes(`"--profile=${profile}"`));
    assert.ok(text.includes(`"--profile=${SECOND_PROFILE_DIR}"`));
  });
});
