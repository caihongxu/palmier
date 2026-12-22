import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { repairBrowserProfiles, stripEmptyWindowPlacement } from "../src/browser-profile.js";

const NO_SCREEN = { left: 10, right: 554, work_area_left: 0, work_area_right: 0, work_area_top: 0, work_area_bottom: 0 };
const SCREEN = { left: 0, right: 544, work_area_left: 0, work_area_right: 1440, work_area_top: 0, work_area_bottom: 900 };

describe("stripEmptyWindowPlacement", () => {
  for (const [name, browser, expected] of [
    ["only key", { window_placement: NO_SCREEN }, {}],
    ["first key", { window_placement: NO_SCREEN, b: 1 }, { b: 1 }],
    ["middle key", { a: 1, window_placement: NO_SCREEN, b: 1 }, { a: 1, b: 1 }],
    ["last key", { a: 1, window_placement: NO_SCREEN }, { a: 1 }],
  ] as const) {
    it(`removes it as the ${name}`, () => {
      for (const indent of [0, 2]) {
        const out = stripEmptyWindowPlacement(JSON.stringify({ browser, z: 1 }, null, indent));
        assert.deepEqual(JSON.parse(out), { browser: expected, z: 1 });
      }
    });
  }

  it("keeps a position saved with a screen, and unrelated keys", () => {
    const prefs = JSON.stringify({ browser: { window_placement: SCREEN }, exceptions: { window_placement: {} }, app_window_placement: NO_SCREEN });
    assert.equal(stripEmptyWindowPlacement(prefs), prefs);
  });
});

describe("repairBrowserProfiles", { skip: process.platform !== "linux" }, () => {
  const savedCache = process.env.XDG_CACHE_HOME;
  let root: string;
  let runDir: string;
  let profileDir: string;
  let prefsPath: string;
  const bad = JSON.stringify({ browser: { window_placement: NO_SCREEN } });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "palmier-profile-"));
    process.env.XDG_CACHE_HOME = path.join(root, "cache");
    runDir = path.join(root, "ws", "tasks", "t", "1");
    fs.mkdirSync(runDir, { recursive: true });
    fs.mkdirSync(path.join(root, "ws", ".playwright"));
    const hash = createHash("sha1").update(path.join(root, "ws")).digest("hex").substring(0, 16);
    profileDir = path.join(root, "cache", "ms-playwright", "daemon", hash, "ud-default-chrome");
    prefsPath = path.join(profileDir, "Default", "Preferences");
    fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
    fs.writeFileSync(prefsPath, bad);
  });

  afterEach(() => {
    if (savedCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = savedCache;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("repairs the workspace's default profile", () => {
    repairBrowserProfiles(runDir);
    assert.equal(fs.readFileSync(prefsPath, "utf-8"), '{"browser":{}}');
  });

  it("does not touch a profile Chrome has open", () => {
    fs.symlinkSync(`host-${process.pid}`, path.join(profileDir, "SingletonLock"));
    repairBrowserProfiles(runDir);
    assert.equal(fs.readFileSync(prefsPath, "utf-8"), bad);
  });

  it("ignores a lock left behind by a crash", () => {
    fs.symlinkSync("host-2147483646", path.join(profileDir, "SingletonLock"));
    repairBrowserProfiles(runDir);
    assert.equal(fs.readFileSync(prefsPath, "utf-8"), '{"browser":{}}');
  });

  it("does nothing when no profile exists yet", () => {
    fs.rmSync(profileDir, { recursive: true });
    assert.doesNotThrow(() => repairBrowserProfiles(runDir));
  });
});
