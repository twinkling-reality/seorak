/**
 * What a catalog entry's app and version preconditions read (ADR 011
 * decision 4): the file that proves what made an item, whether a version is
 * the one its launcher or the app's own list still uses, whether the app is
 * running, and whether it has restarted since an update was staged.
 *
 * Each answer is null when it cannot be checked, and the classifier makes a
 * null it consults `unverified`. Reads are lstat beside the item and one
 * readlink of a launcher; every path is checked with the privacy guard before
 * it is touched. No file's contents are opened (ADR 011 refuses "Reading file
 * contents to classify"). Nothing here writes, removes or moves anything.
 */
import { lstatSync, readdirSync, readlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { samePlace, type CaseLookup } from "./case-folding.ts";
import { appRestartedSince, appRunning } from "./app-processes.ts";
import type { CatalogEntry, VersionSource } from "./catalog.ts";
import type { ClassifierEvidence } from "./classifier.ts";
import type { ProcessSnapshot } from "./platform/types.ts";
import { compareVersions } from "./versions.ts";

/** The folder suffix Squirrel.Mac stages an update under: `<bundle-id>.ShipIt/update.*`. */
export const SHIPIT_SUFFIX = ".ShipIt";

/**
 * Entries a staged update's walk reads at most (the folder included); past it
 * the staged time is unknown. A staged Cursor.app holds about 16,000.
 */
export const SHIPIT_STAGED_MAX_ENTRIES = 65_536;

/** Folders deep a staged update's walk goes at most; deeper, the staged time is unknown. */
export const SHIPIT_STAGED_MAX_DEPTH = 64;

export interface AppEvidenceContext {
  platform: "darwin" | "linux";
  home: string;
  snapshot: ProcessSnapshot | null;
  /** The privacy guard's check: true when reading `path` could reach a protected folder. */
  isProtected: (path: string) => boolean;
  /** Whether the volume holding a path folds case (case-folding.ts); unknown compares exactly. */
  foldsCase: CaseLookup;
}

const missing = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/** Whether any of `names` exists beside `path`, file or folder. Null when none is found and one could not be checked. */
export function siblingExists(path: string, names: readonly string[], isProtected: AppEvidenceContext["isProtected"]): boolean | null {
  if (names.length === 0) return null;
  let unknown = false;
  for (const name of names) {
    const sibling = join(dirname(path), name);
    if (isProtected(sibling)) {
      unknown = true;
      continue;
    }
    try {
      lstatSync(sibling);
      return true;
    } catch (error) {
      if (!missing(error)) unknown = true;
    }
  }
  return unknown ? null : false;
}

const expandHome = (pattern: string, home: string) => (pattern === "~" ? home : pattern.startsWith("~/") ? join(home, pattern.slice(2)) : pattern);

/**
 * Whether the version at `path` is current by its launcher: the launcher
 * points at it, or it is newer than what the launcher points at (an update
 * downloaded but not switched to). False when the launcher points at another
 * version beside it and this one is older. Null when the launcher is missing,
 * not a symlink, points elsewhere or at anything but a file that is there, is
 * refused by the guard, or either name is not a version.
 */
export function launcherVersionCurrent(path: string, launcher: string, context: AppEvidenceContext): boolean | null {
  if (context.isProtected(launcher)) return null;
  let link: string;
  try {
    if (!lstatSync(launcher).isSymbolicLink()) return null;
    link = readlinkSync(launcher);
  } catch {
    return null;
  }
  const target = resolve(dirname(launcher), link);
  // The same folder only as spelled, or in another case where every volume involved is known to fold case.
  if (!samePlace(context.foldsCase, dirname(target), dirname(path))) return null;
  // A launcher left pointing at a version that is gone says nothing about which is in use.
  if (context.isProtected(target)) return null;
  try {
    if (!lstatSync(target).isFile()) return null;
  } catch {
    return null;
  }
  const version = basename(path);
  const active = basename(target);
  if (version === active) return true;
  const order = compareVersions(version, active);
  return order === null ? null : order >= 0;
}

/** Whether a version is current by the source its catalog entry names; null when it names none. */
export function versionCurrent(path: string, source: VersionSource, context: AppEvidenceContext): boolean | null {
  // No source to read: ADR 011 refuses "Reading file contents to classify", so an app's own list of retired versions is never opened.
  if (source === null) return null;
  return launcherVersionCurrent(path, expandHome(source.launcher, context.home), context);
}

/**
 * The latest mtime or ctime of `path` and every entry under it, by lstat and
 * readdir only, following no link. Null past SHIPIT_STAGED_MAX_ENTRIES
 * entries or SHIPIT_STAGED_MAX_DEPTH folders down, or when an entry is
 * refused by the guard or cannot be read.
 */
export function latestChangeUnder(
  path: string,
  isProtected: AppEvidenceContext["isProtected"],
  maxEntries = SHIPIT_STAGED_MAX_ENTRIES,
  maxDepth = SHIPIT_STAGED_MAX_DEPTH,
): number | null {
  let latest = Number.NEGATIVE_INFINITY;
  let seen = 0;
  const stack: Array<{ path: string; depth: number }> = [{ path, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (isProtected(current.path)) return null;
    seen += 1;
    if (seen > maxEntries) return null;
    let names: string[] = [];
    try {
      const stat = lstatSync(current.path);
      latest = Math.max(latest, stat.mtimeMs, stat.ctimeMs);
      if (stat.isDirectory()) names = readdirSync(current.path);
    } catch {
      return null;
    }
    if (names.length > 0 && current.depth >= maxDepth) return null;
    for (const name of names) stack.push({ path: join(current.path, name), depth: current.depth + 1 });
  }
  return Number.isFinite(latest) ? latest : null;
}

/**
 * Whether the app that staged the update at `path`
 * (`<bundle-id>.ShipIt/update.*`) has restarted since: its bundle id must be
 * in `apps`, and the staged time is the latest mtime or ctime over the
 * update folder and everything in it (latestChangeUnder), since ctime cannot
 * be set back and staging may finish deep inside.
 */
export function stagedUpdateRestarted(path: string, apps: Readonly<Record<string, readonly string[]>>, context: AppEvidenceContext): boolean | null {
  const folder = basename(dirname(path));
  if (!folder.endsWith(SHIPIT_SUFFIX)) return null;
  const bundle = folder.slice(0, -SHIPIT_SUFFIX.length);
  if (!Object.hasOwn(apps, bundle)) return null;
  const stagedAtMs = latestChangeUnder(path, context.isProtected);
  return stagedAtMs === null ? null : appRestartedSince(context.snapshot, apps[bundle]!, stagedAtMs);
}

/**
 * The apps a catalog entry's `app_restarted_since_staged` names; null when it
 * has none. Its walk is not in gatherAppEvidence: it costs a read of every
 * entry in the update, so it is paid only for a row it could make safe.
 */
export function stagedUpdateApps(entry: CatalogEntry | null): Readonly<Record<string, readonly string[]>> | null {
  for (const precondition of entry?.preconditions ?? []) {
    if (precondition.check === "app_restarted_since_staged") return precondition.apps;
  }
  return null;
}

type AppFields = Pick<ClassifierEvidence, "appRunning" | "siblingExists" | "currentVersion" | "appRestartedSinceStaged">;

/**
 * The app and version evidence the row's catalog entry asks for; every field
 * it does not ask for stays null, and so does `appRestartedSinceStaged`,
 * which the caller asks for with stagedUpdateRestarted once the row is a
 * candidate.
 */
export function gatherAppEvidence(path: string, entry: CatalogEntry | null, context: AppEvidenceContext): AppFields {
  const fields: AppFields = { appRunning: null, siblingExists: null, currentVersion: null, appRestartedSinceStaged: null };
  if (entry === null) return fields;
  const running: string[] = [];
  const siblings: string[] = [];
  for (const precondition of entry.preconditions) {
    switch (precondition.check) {
      case "app_not_running":
        running.push(...precondition.processes);
        break;
      case "sibling_exists":
        siblings.push(...precondition.names);
        break;
      case "not_active_version":
        fields.currentVersion = versionCurrent(path, precondition.active, context);
        break;
      default:
        break;
    }
  }
  if (running.length > 0) fields.appRunning = appRunning(context.snapshot, running);
  if (siblings.length > 0) fields.siblingExists = siblingExists(path, siblings, context.isProtected);
  return fields;
}
