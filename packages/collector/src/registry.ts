/**
 * registry.ts — the local repo registry behind the daemon's commit-history
 * momentum sweep (Capture Roadmap item: cross-repo momentum incl. non-Claude
 * commits).
 *
 * The daemon is LOCAL, so it may keep a registry that maps each observed
 * `repoId` to its absolute toplevel path. The path lives ONLY here (a local JSON
 * file under collectorDir()) and is used solely as a git `cwd` — it is NEVER put
 * on an event. Only counts + the salted `repoId` + the basename label ship,
 * as on every event. Same trust boundary as the repo salt.
 *
 * Populated at session-start time (the session-start hook calls
 * `registerRepoFromCwd` with the raw cwd in hand, since the emitted session.start
 * no longer carries the absolute path) plus the user repo-config list, and read
 * by repo-sweep.ts soon after a session began and on a timer: each still-valid repo emits a
 * `git.momentum` (with the lockfile filter + honest-empty gate); paths that are no longer git
 * repos are pruned.
 */
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { folderAnswers } from "./folder-answer.ts";
import { readTextIfExists, textOver } from "./fs-utils.ts";
import { awaitSteps, finishSteps, type LocatedRepo, locateRepo } from "./git.ts";
import { reposConfigPath, reposRegistryPath } from "./paths.ts";

export interface RepoRegistryEntry {
  /** Absolute repo toplevel — LOCAL ONLY, used as a git cwd, never emitted. */
  toplevel: string;
  repoLabel: string;
  lastSeenAt: string;
  /** When the newest session began there. Other sightings leave it as it is. */
  startedAt?: string;
}
export type RepoRegistry = Record<string, RepoRegistryEntry>;

/** The registry in `text`, {} when it holds none: there is nothing in it to keep. */
function parseRegistry(text: string | null): RepoRegistry {
  if (text === null) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as RepoRegistry)
      : {};
  } catch {
    return {};
  }
}

/** Read the registry, degrading to {} on a missing/corrupt/unreadable file (never
 *  throws). It mirrors daemon.readOffset / git.readOrCreateSalt fault tolerance. */
export function loadRegistry(directory?: string): RepoRegistry {
  try {
    return parseRegistry(readTextIfExists(reposRegistryPath(directory)));
  } catch {
    return {};
  }
}

/** How often one write starts over because another process changed the file under it. */
const UPDATE_ATTEMPTS = 10;

/**
 * Apply `change` to the registry on disk. `change` returns false when there is
 * nothing to write.
 *
 * The file is replaced whole by a rename, so no reader sees half of it. That alone
 * does not keep a repository: hooks, the daemon and both ingest SDKs write this file
 * and none of them holds a lock. So the file is read once more when the new text is
 * ready, and if another writer was there in between, `change` is applied again to
 * what that writer left.
 *
 * What remains is the moment between that last read and the rename. Two writers that
 * both pass it before either renames keep only the later one's change. The SDKs leave
 * more room for that, because they read once and then write. A repository lost this
 * way is back when the next session starts in it, or at the next sweep when it is in
 * the user's own list.
 *
 * A file that is there but cannot be read is left as it is: a rename would replace it
 * all the same, and drop every repository in it. A rename also brings its own file
 * mode, so the new file is readable by its owner only, like the one the Python SDK makes.
 */
function updateRegistry(change: (registry: RepoRegistry) => boolean): void {
  try {
    const path = reposRegistryPath();
    const tmp = `${path}.tmp-${process.pid}`;
    mkdirSync(dirname(path), { recursive: true });
    let before = readTextIfExists(path);
    for (let attempt = 1; ; attempt += 1) {
      const registry = parseRegistry(before);
      if (!change(registry)) return;
      writeFileSync(tmp, JSON.stringify(registry), { encoding: "utf8", mode: 0o600 });
      const now = readTextIfExists(path);
      if (now === before || attempt === UPDATE_ATTEMPTS) break;
      before = now;
    }
    renameSync(tmp, path);
  } catch {
    // Local-only state; a write failure just means the sweep set is stale.
  }
}

/**
 * Upsert the repo containing `cwd` into the registry (no-op when cwd is not a
 * git repo). Idempotent — refreshes `lastSeenAt`. Called at session-start time
 * (from the hook, with the raw cwd in hand) and by the user repo-config path.
 */
export function registerRepoFromCwd(cwd: string, nowIso: string, how: Sighting = {}): void {
  const located = finishSteps(locateRepo(cwd));
  if (located !== null) registerRepo(located, nowIso, undefined, how);
}

/** `isStart` when a session began there: repo-sweep.ts records the momentum soon after. */
interface Sighting {
  isStart?: boolean;
}

/**
 * Upsert a repo that git was asked about. `before` is the registry from before that, for who
 * waited for git without holding the event loop: a session can have registered the repo
 * meanwhile. Whoever saw the repo last is right, and who took an older folder of it away or
 * put another older one there did not see this one. A start and a sight that are read late do
 * not take the place of newer ones.
 */
export function registerRepo(
  { repoId, repoLabel, toplevel }: LocatedRepo,
  nowIso: string,
  before?: RepoRegistry,
  { isStart = false }: Sighting = {},
): void {
  updateRegistry((registry) => {
    const now = registry[repoId];
    const isNew = before !== undefined && now !== undefined && !isSameEntry(now, before[repoId]);
    if (isNew && Date.parse(now.lastSeenAt) >= Date.parse(nowIso)) return false;
    const startedAt = isStart ? newerOf(now?.startedAt, nowIso) : now?.startedAt;
    registry[repoId] = {
      toplevel,
      repoLabel,
      lastSeenAt: newerOf(now?.lastSeenAt, nowIso),
      ...(startedAt === undefined ? {} : { startedAt }),
    };
    return true;
  });
}

/** A known time from before the clock was put back is ahead of it, and not newer. */
function newerOf(known: string | undefined, at: string): string {
  const knownMs = Date.parse(known ?? "");
  return knownMs > Date.parse(at) && knownMs <= Date.now() ? known! : at;
}

function isSameEntry(a: RepoRegistryEntry | undefined, b: RepoRegistryEntry | undefined): boolean {
  return a?.toplevel === b?.toplevel && a?.lastSeenAt === b?.lastSeenAt;
}

/**
 * Whether the folder of a registered repo has certainly stopped being one: it is gone,
 * or there is no `.git` in it. Every work tree the registry can hold has that entry, a
 * linked one as a file. `gitContext` cannot say this: it answers "no-repo" whenever git
 * fails, so also when git timed out, is not installed, or refuses to read the repo.
 */
export function repoIsGone(toplevel: string): boolean {
  try {
    lstatSync(join(toplevel, ".git"));
    return false;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

/** Drop a repo the sweep found gone, unless it was registered again since `entry` was
 *  read: whoever did that saw a repo there. */
export function forgetRepo(repoId: string, entry: RepoRegistryEntry): void {
  updateRegistry((registry) => {
    if (!isSameEntry(registry[repoId], entry)) return false;
    delete registry[repoId];
    return true;
  });
}

// ── Manual repo-add: user-maintained config list (LOCAL ONLY) ───────────────
//
// Closes the coverage gap where the registry was bootstrapped only from observed
// session.start cwds — a repo never touched by an instrumented session was never
// swept. The config list lets a user include un-instrumented repos in portfolio
// momentum. Absolute paths live ONLY in repos.config.json (used as a git cwd);
// only counts + salted repoId + basename label ever ship.

/** The list in the file, [] when there is no file. Throws when the file is there and does
 *  not tell what it holds: a writer would put a list without the user's repos over it. */
function readConfigRepos(): string[] {
  const parsed: unknown = JSON.parse(readTextIfExists(reposConfigPath()) ?? "[]");
  if (!Array.isArray(parsed)) throw new Error("it holds no list");
  return parsed.filter((p): p is string => typeof p === "string" && p.length > 0);
}

/** Read the user repo-config list (array of absolute toplevels), degrading to []
 *  on a missing/corrupt file — mirrors loadRegistry fault tolerance. */
export function loadConfigRepos(): string[] {
  try {
    return readConfigRepos();
  } catch {
    return [];
  }
}

/** Writes over the old list and never cuts it first: a full disk or a kill would lose the only
 *  copy. Room for a longer one is made with blanks, and where there is none the old one stands. */
function saveConfigRepos(paths: string[]): void {
  const path = reposConfigPath();
  const text = JSON.stringify(paths, null, 2);
  const old = readTextIfExists(path);
  if (old === null) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, "utf8");
    return;
  }
  const size = Buffer.byteLength(old, "utf8");
  const more = Buffer.byteLength(text, "utf8") - size;
  if (more > 0) appendFileSync(path, " ".repeat(more));
  writeFileSync(path, textOver(text, size), { encoding: "utf8", flag: "r+" });
}

/** The git repo at `cwd`, or null when there is none. */
export function repoAt(cwd: string): LocatedRepo | null {
  return finishSteps(locateRepo(resolve(cwd)));
}

/**
 * Add a repo toplevel to the config list (idempotent). Throws when the list could not
 * be read or saved. The `seorak-collector repo add` CLI calls it under the settings
 * lock, because two of them can run at once.
 */
export function addConfigRepo(toplevel: string): void {
  const list = readConfigRepos();
  if (!list.includes(toplevel)) saveConfigRepos([...list, toplevel]);
}

/**
 * Remove a repo from the config list by basename label OR absolute path. Returns
 * the count removed, and throws like `addConfigRepo`. (The observed registry
 * self-prunes on the next sweep when a path is no longer a repo; this only edits
 * the user list.)
 */
export function removeConfigRepo(labelOrPath: string): number {
  const list = readConfigRepos();
  const target = resolve(labelOrPath);
  const kept = list.filter((p) => {
    const base = p.split("/").filter(Boolean).pop() ?? p;
    return p !== target && base !== labelOrPath;
  });
  if (kept.length !== list.length) saveConfigRepos(kept);
  return list.length - kept.length;
}

/**
 * Register every repo in the config list into the observed registry (no-op for
 * non-repos, already guarded in registerRepoFromCwd). Called by the daemon at
 * startup + each sweep so config edits are picked up without a restart.
 *
 * Git is awaited, and no further repo is asked about once `signal` is aborted. The loop gets
 * its turn after each one all the same: many answers can be there at once, and the registry
 * is written for each.
 */
export async function registerConfiguredRepos(
  nowIso: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<void> {
  for (const toplevel of loadConfigRepos()) {
    if (!(await folderAnswers(toplevel))) continue;
    const before = loadRegistry();
    const located = await awaitSteps(locateRepo(toplevel, signal));
    if (signal.aborted) return;
    // The user can have taken it from the list meanwhile.
    if (located !== null && loadConfigRepos().includes(toplevel)) registerRepo(located, nowIso, before);
    await nextTurn();
  }
}

/**
 * A screenshot-safe listing of registered repos: basename label + a MASKED
 * repoId only. NEVER returns the absolute toplevel — even local CLI stdout must
 * not leak a path. Used by `seorak-collector repo list`.
 */
export function listRegisteredRepos(): { repoLabel: string; repoIdMasked: string }[] {
  const reg = loadRegistry();
  return Object.entries(reg).map(([repoId, entry]) => ({
    repoLabel: entry.repoLabel,
    repoIdMasked: `${repoId.slice(0, 8)}…`,
  }));
}
