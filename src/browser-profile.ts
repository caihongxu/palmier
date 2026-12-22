import { createHash, randomUUID } from "crypto";
import * as fs from "fs";
import { homedir } from "os";
import * as path from "path";
import { CONFIG_DIR } from "./config.js";

const PROFILE_DIR = path.join(CONFIG_DIR, "chrome-profile");
/** Chrome allows one instance per profile, so a concurrent task needs its own. */
export const SECOND_PROFILE_DIR = path.join(CONFIG_DIR, "chrome-profile-2");

// Site settings use the same key for an unrelated object, which has no work area.
const PLACEMENT = String.raw`"window_placement"\s*:\s*\{[^{}]*"work_area_[^{}]*\}`;
const NOT_COPIED = /^(Singleton.*|lockfile|DevToolsActivePort|Cache|Code Cache|GPUCache|GPUPersistentCache|ShaderCache|GrShaderCache|GraphiteDawnCache|Dawn.*Cache|BrowserMetrics.*)$/;

/** Where playwright-cli kept the default session's profile, keyed by the nearest ancestor holding a `.playwright` directory. */
function findLegacyProfile(projectRoot: string): string | undefined {
  let dir = projectRoot;
  while (!fs.existsSync(path.join(dir, ".playwright"))) {
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  const hash = createHash("sha1").update(dir).digest("hex").substring(0, 16);
  let cacheDir = process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache");
  if (process.platform === "darwin") cacheDir = path.join(homedir(), "Library", "Caches");
  if (process.platform === "win32") cacheDir = process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local");
  const profileDir = path.join(cacheDir, "ms-playwright", "daemon", hash, "ud-default-chrome");
  return fs.existsSync(profileDir) ? profileDir : undefined;
}

function isProfileInUse(profileDir: string): boolean {
  if (process.platform === "win32") return fs.existsSync(path.join(profileDir, "lockfile"));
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

/** The profile agents should open now: the previous one until it has been copied. */
export function currentProfileDir(projectRoot: string): string {
  const custom = process.env.PLAYWRIGHT_MCP_USER_DATA_DIR;
  if (custom) return custom;
  if (fs.existsSync(PROFILE_DIR)) return PROFILE_DIR;
  return findLegacyProfile(projectRoot) ?? PROFILE_DIR;
}

/** Copies the profile agents used before, so the user stays signed in. */
async function copyLegacyProfile(projectRoot: string): Promise<void> {
  const legacy = currentProfileDir(projectRoot);
  if (legacy !== findLegacyProfile(projectRoot) || isProfileInUse(legacy)) return;

  const tmpDir = `${PROFILE_DIR}.${randomUUID()}.tmp`;
  try {
    await fs.promises.mkdir(tmpDir, { recursive: true, mode: 0o700 });
    await fs.promises.cp(legacy, tmpDir, {
      recursive: true,
      preserveTimestamps: true,
      filter: (src) => !NOT_COPIED.test(path.basename(src)),
    });
    await fs.promises.rename(tmpDir, PROFILE_DIR);
    console.log(`[browser] Copied the existing browser profile to ${PROFILE_DIR}`);
  } catch (err) {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
    if (!fs.existsSync(PROFILE_DIR)) console.error(`[browser] Could not copy the existing browser profile: ${err}`);
  }
}

/** Returns env that keeps an agent on the right profile even if it leaves out `--profile`. */
export async function prepareBrowserProfile(projectRoot: string): Promise<Record<string, string>> {
  await copyLegacyProfile(projectRoot);
  const profileDir = currentProfileDir(projectRoot);
  for (const dir of [profileDir, SECOND_PROFILE_DIR]) removeWindowPlacement(dir);
  return { PLAYWRIGHT_MCP_USER_DATA_DIR: profileDir };
}

/** Edits the raw text so every other preference stays byte-identical. */
export function stripWindowPlacement(preferences: string): string {
  return preferences.replace(new RegExp(String.raw`,\s*${PLACEMENT}|${PLACEMENT}\s*,?`, "g"), "");
}

/**
 * Chrome crashes on launch if it has a saved window position to restore while no
 * screen is attached, as happens on a disconnected remote desktop.
 */
function removeWindowPlacement(profileDir: string): void {
  if (process.platform !== "linux") return;
  const prefsPath = path.join(profileDir, "Default", "Preferences");
  try {
    if (!fs.existsSync(prefsPath) || isProfileInUse(profileDir)) return;
    const original = fs.readFileSync(prefsPath, "utf-8");
    const repaired = stripWindowPlacement(original);
    if (repaired === original) return;
    const tmpPath = `${prefsPath}.palmier-tmp`;
    fs.writeFileSync(tmpPath, repaired, { encoding: "utf-8", mode: 0o600 });
    fs.renameSync(tmpPath, prefsPath);
    console.log(`[browser] Removed the saved window position from ${path.basename(profileDir)}`);
  } catch (err) {
    console.error(`[browser] Could not check ${prefsPath}: ${err}`);
  }
}
