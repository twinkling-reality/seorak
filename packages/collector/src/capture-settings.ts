/**
 * capture-settings.ts — on-machine enforcement of the Data & capture toggles.
 *
 * The web writes toggles to the worker (PUT /settings); the DAEMON polls them
 * down into a local cache file (capture.json) on a slow cadence. Without a worker
 * the local plane's own PUT /settings writes that file. The capture
 * sites — the hook adapters and the momentum sweep — read the CACHE, never the
 * network, so a hook invocation stays fast and offline-safe.
 *
 * Direction of trust (CAPTURE-PRINCIPLE): these settings only ever REDUCE
 * capture. A worker can never instruct this collector to send more than the
 * emit allowlist permits — the allowlist is the boundary, this is a dial below
 * it. A missing cache reads as DEFAULT_CAPTURE_SETTINGS, and an unreachable
 * worker leaves the cache as it is. A cache that is there and cannot be read may
 * hold a switch that is off, so it never switches one on: what was read last
 * stays in force, and where nothing was, every switch is off.
 */
import { renameSync, statSync, writeFileSync } from "node:fs";
import {
  bearerHeader,
  coerceCaptureSettings,
  seorakRoutes,
  type CaptureSettings,
} from "@seorak/types";
import { signalWithTimeout } from "./abort.ts";
import { readTextIfExists } from "./fs-utils.ts";
import { isPlainObject } from "./json-guards.ts";
import { captureSettingsPath, collectorDir } from "./paths.ts";
import { withSettingsLock } from "./settings-lock.ts";

// Parsed once for each version of the file. The daemon lives for weeks, and the file is
// also written by its plane and by a plane in another process: a copy that outlived the
// file would go on recording what the owner has switched off.
let cached: { path: string; version: string; settings: CaptureSettings } | undefined;
/** The file this process already said it cannot read. */
let reported: string | undefined;

const EVERY_SWITCH_OFF: CaptureSettings = {
  lineCounts: false,
  gitMomentum: false,
  fileSignals: false,
  fileLabels: false,
  toolchain: false,
  repoLabels: false,
  githubRepository: false,
};

/** Which file is there now. Every writer replaces it, so a new one is another inode. */
function versionOf(path: string): string {
  try {
    const stat = statSync(path, { bigint: true });
    return `${path}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch {
    return path;
  }
}

/** The settings in the file, or the defaults when there is none. Throws when it is there
 *  and does not tell. */
function readCaptureSettings(path: string): CaptureSettings {
  const stored: unknown = JSON.parse(readTextIfExists(path) ?? "{}");
  if (!isPlainObject(stored)) throw new Error("it holds no settings");
  return coerceCaptureSettings(stored);
}

/** The effective capture settings, from the local cache file. */
export function captureSettings(): CaptureSettings {
  const path = captureSettingsPath();
  // Looked at before it is read: a file replaced in between is read again next time.
  const version = versionOf(path);
  if (cached?.version === version) return cached.settings;
  try {
    cached = { path, version, settings: readCaptureSettings(path) };
    reported = undefined;
    return cached.settings;
  } catch (error) {
    // Not kept as this version's answer: the next call reads the file again.
    const last = cached?.path === path ? cached.settings : undefined;
    if (reported !== path) {
      reported = path;
      console.error(
        `[seorak/collector] ${path} cannot be read (${(error as Error).message}), so ${
          last ? "the capture switches stay as they were" : "every capture switch is off"
        }`,
      );
    }
    return last ?? EVERY_SWITCH_OFF;
  }
}

/**
 * The capture settings stored for one collector directory, read fresh. For a
 * read that must honor the owner's CURRENT choice rather than this process's
 * cache: the private projects read withholds names the moment the opt-in is off.
 * Every switch is off while the file cannot be read.
 */
export function captureSettingsIn(directory?: string): CaptureSettings {
  try {
    return readCaptureSettings(captureSettingsPath(directory));
  } catch {
    return EVERY_SWITCH_OFF;
  }
}

/** Drop the per-process cache so the next captureSettings() re-reads the file.
 *  Called by the daemon after a sync, and by tests. A changed file needs no call. */
export function resetCaptureSettingsCache(): void {
  cached = undefined;
  reported = undefined;
}

/**
 * Daemon-side sync: GET the worker's /settings and refresh the local cache
 * atomically (temp + rename, same crash-safety move as writeOffset). Never
 * throws — an unreachable worker leaves the previous cache (or the defaults)
 * in force; capture must not flap on network weather.
 *
 * `readKey` is the owner-lock READ token: GET /settings is gated by the worker's
 * `requireReadAuth` (SEORAK_READ_KEY), NOT the ingest guard, so the caller passes
 * `SEORAK_READ_KEY ?? SEORAK_INGEST_KEY` — an armed worker 401s an ingest-only
 * key. Empty against an open/local worker (no header sent).
 */
export async function syncCaptureSettings(
  workerUrl: string,
  readKey = "",
  shutdownSignal?: AbortSignal,
): Promise<void> {
  try {
    const signal = signalWithTimeout(shutdownSignal, 5_000);
    const res = await fetch(`${workerUrl}${seorakRoutes.settings()}`, {
      headers: bearerHeader(readKey),
      signal,
    });
    if (!res.ok) return;
    const body = (await res.json()) as { capture?: unknown };
    const next = coerceCaptureSettings(body?.capture);
    // The lock would make a folder that a purge has taken away.
    statSync(collectorDir());
    await withSettingsLock(() => {
      const path = captureSettingsPath();
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(next), { encoding: "utf8", flush: true });
      renameSync(tmp, path);
    });
    resetCaptureSettingsCache();
  } catch (error) {
    if (shutdownSignal?.aborted) return;
    console.error("[seorak/collector] capture-settings sync failed", error);
  }
}
