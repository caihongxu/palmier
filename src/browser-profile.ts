import { createHash } from "crypto";
import * as fs from "fs";
import { homedir } from "os";
import * as path from "path";

/** The only session names the agent instructions allow. */
const PROFILE_DIRS = ["ud-default-chrome", "ud-second-chrome"];
const PLACEMENT = String.raw`"window_placement"\s*:\s*(\{[^{}]*\})`;

/** Mirrors playwright-cli, which keys profiles by the nearest ancestor holding a `.playwright` directory. */
function findProfilesRoot(cwd: string): string | undefined {
  let dir = cwd;
  while (!fs.existsSync(path.join(dir, ".playwright"))) {
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  const hash = createHash("sha1").update(dir).digest("hex").substring(0, 16);
  const cacheDir = process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache");
  return path.join(cacheDir, "ms-playwright", "daemon", hash);
}

function isProfileInUse(profileDir: string): boolean {
  let lock: string;
  try {
    lock = fs.readlinkSync(path.join(profileDir, "SingletonLock"));
  } catch {
    return false;
  }
  const pid = Number(lock.slice(lock.lastIndexOf("-") + 1));
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function hasEmptyWorkArea(placementJson: string): boolean {
  try {
    const p = JSON.parse(placementJson);
    return p.work_area_right - p.work_area_left <= 0 || p.work_area_bottom - p.work_area_top <= 0;
  } catch {
    return false;
  }
}

/** Edits the raw text so every other preference stays byte-identical. */
export function stripEmptyWindowPlacement(preferences: string): string {
  return preferences.replace(
    new RegExp(String.raw`,\s*${PLACEMENT}|${PLACEMENT}\s*,?`, "g"),
    (match, afterComma?: string, first?: string) => (hasEmptyWorkArea((afterComma ?? first)!) ? "" : match),
  );
}

/**
 * Chrome crashes on launch when its saved window position was recorded with no
 * screen attached, as happens on a disconnected remote desktop.
 */
export function repairBrowserProfiles(cwd: string): void {
  if (process.platform !== "linux") return;
  const root = findProfilesRoot(cwd);
  if (!root) return;
  for (const name of PROFILE_DIRS) {
    const profileDir = path.join(root, name);
    const prefsPath = path.join(profileDir, "Default", "Preferences");
    try {
      if (!fs.existsSync(prefsPath) || isProfileInUse(profileDir)) continue;
      const original = fs.readFileSync(prefsPath, "utf-8");
      const repaired = stripEmptyWindowPlacement(original);
      if (repaired === original) continue;
      const tmpPath = `${prefsPath}.palmier-tmp`;
      fs.writeFileSync(tmpPath, repaired, { encoding: "utf-8", mode: 0o600 });
      fs.renameSync(tmpPath, prefsPath);
      console.log(`[browser] Removed a saved window position with no screen from ${name}`);
    } catch (err) {
      console.error(`[browser] Could not check ${prefsPath}: ${err}`);
    }
  }
}
