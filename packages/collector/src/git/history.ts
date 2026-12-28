/**
 * git/history.ts — commit observation (HEAD-TO-HEAD: the daemon's commit watcher).
 * Walks newly-landed commits with per-file added-line counts, and seeds each path's
 * most recent commit time so a cold-start attribution is exact rather than merely
 * conservative.
 *
 * PRIVACY: shas and paths here are LOCAL ONLY. A sha is salted before it can ride an
 * event; the paths are used to derive salted file ids and as blame targets and never
 * reach an event.
 */
import {
  compileIgnore,
  parseNumstatLine,
  renamedFrom,
  resolveNumstatPath,
  SENTINEL,
  unquotePath,
} from "./numstat.ts";
import { git, GIT_HISTORY_TIMEOUT_MS, runGitStatus } from "./runner.ts";

/** One file's change inside an observed commit. LOCAL ONLY — the path is used to
 *  derive the salted fileId and as a blame target; it never reaches an event. */
export interface CommitFileChange {
  /** Repo-relative path the lines LIVE AT after this commit (i.e. the rename TARGET,
   *  since that is what blame reads at the tip). */
  path: string;
  /** The path it had before, when the commit renamed it. */
  from?: string;
  /** Non-ignored lines this commit ADDED to this file. Line-survival is scoped to
   *  added-line persistence, so a file with 0 added lines carries no denominator and
   *  is dropped by the caller. */
  added: number;
}

/** A commit the watcher has newly observed. LOCAL ONLY: the sha is salted before it
 *  can ride an event, and the paths never leave the machine. */
export interface ObservedCommit {
  sha: string;
  /** AUTHOR time in epoch ms — when the work was MADE. Preserved across a rebase,
   *  unlike the committer date, so the attribution window stays tied to when the
   *  agent actually edited (HEAD-TO-HEAD ADR-H3). */
  at: number;
  files: CommitFileChange[];
}

/** The non-merge commits in `range`, newest first, with the lines each added to each file. With
 *  `stop` it is awaited, null is only what git refuses, and `NoAnswer` is thrown without one. */
function readNumstat(
  cwd: string,
  range: string,
  sinceDays: number | null,
  ignoreGlobs: string[],
): ObservedCommit[] | null;
function readNumstat(
  cwd: string,
  range: string,
  sinceDays: number | null,
  ignoreGlobs: string[],
  how: { followRenames: boolean; withOldNames: boolean },
  stop: AbortSignal,
): Promise<ObservedCommit[] | null>;
function readNumstat(
  cwd: string,
  range: string,
  sinceDays: number | null,
  ignoreGlobs: string[],
  { followRenames = true, withOldNames = false } = {},
  stop?: AbortSignal,
): ObservedCommit[] | null | Promise<ObservedCommit[] | null> {
  const out = git(cwd, [
    "-c",
    "core.quotePath=false",
    "log",
    range,
    ...(sinceDays === null ? [] : [`--since=${sinceDays} days ago`]),
    "--no-merges",
    "--numstat",
    "--no-color",
    ...(followRenames ? ["-M"] : []),
    "--pretty=format:@@@%H %at",
  ], { stop, limitMs: GIT_HISTORY_TIMEOUT_MS, mustAnswer: stop !== undefined });
  const parse = (text: string | null): ObservedCommit[] | null =>
    text === null ? null : parseNumstat(text, ignoreGlobs, withOldNames);
  return out instanceof Promise ? out.then(parse) : parse(out);
}

function parseNumstat(out: string, ignoreGlobs: string[], withOldNames: boolean): ObservedCommit[] {
  const isIgnored = compileIgnore(ignoreGlobs);
  const commits: ObservedCommit[] = [];
  let current: ObservedCommit | null = null;

  for (const line of out.split("\n")) {
    if (line.startsWith(SENTINEL)) {
      const [sha, at] = line.slice(SENTINEL.length).split(" ");
      if (!sha || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) {
        current = null;
        continue;
      }
      const seconds = Number.parseInt(at ?? "", 10);
      if (!Number.isFinite(seconds)) {
        current = null;
        continue;
      }
      current = { sha, at: seconds * 1000, files: [] };
      commits.push(current);
      continue;
    }
    if (line.length === 0 || current === null) continue;
    const stat = parseNumstatLine(line);
    if (stat === null) continue;
    const path = resolveNumstatPath(stat.path);
    const from = withOldNames ? renamedFrom(stat.path) : null;
    if (isIgnored(path)) continue;
    // 0 added lines carries no survival denominator (a pure deletion, a pure rename,
    // or a binary file). Dropped here so it never reaches the attribution walk.
    // A walk that wants old names also wants to know that the file was committed.
    if (stat.added === 0 && !withOldNames) continue;
    current.files.push({ path, ...(from === null ? {} : { from }), added: stat.added });
  }
  return commits;
}

/** The most commits `commitsSince` returns, the oldest first. */
const COMMIT_WATCH_CAP = 500;

/**
 * commitsSince(cwd, cursorSha, ref, ignoreGlobs) — every NON-MERGE commit reachable
 * from `ref` but not from `cursorSha`, **oldest first**, with per-file ADDED line
 * counts. `null` when git could not be consulted (the caller leaves its cursor put
 * and retries). `[]` when nothing new has landed.
 *
 * - `cursorSha === null` (cold start) or an unresolvable cursor (history rewritten)
 *   falls back to a bounded `--since` window rather than walking all of history.
 * - Merge commits are excluded: they author no lines, and their numstat against the
 *   first parent would double-count the branch they merge.
 * - Rename detection is ON (`-M`), so a pure rename reports 0 added lines and drops
 *   out. That is correct and load-bearing: `git blame -M -C` at the tip traces moved
 *   lines back to the commit that ORIGINALLY wrote them, so counting a rename's lines
 *   as newly-authored would give the renaming session a denominator whose lines blame
 *   to someone else — its work would read as dead.
 * - Oldest-first is required by the attribution walk, which needs each file's PREVIOUS
 *   commit to bound the touch window.
 *
 * COUNTS + LOCAL paths/shas only; nothing here is emitted.
 */
export function commitsSince(
  cwd: string,
  cursorSha: string | null,
  ref: string,
  ignoreGlobs: string[],
  fallbackDays: number,
): ObservedCommit[] | null {
  // A cursor that no longer resolves (rebase, reset, fresh clone) must not walk all
  // of history — fall back to the bounded window and let idempotency sort it out.
  const cursorOk =
    cursorSha !== null &&
    /^[0-9a-f]{7,40}$/.test(cursorSha) &&
    runGitStatus(cwd, ["cat-file", "-e", `${cursorSha}^{commit}`]) === 0;

  const commits = cursorOk
    ? readNumstat(cwd, `${cursorSha}..${ref}`, null, ignoreGlobs)
    : readNumstat(cwd, ref, fallbackDays, ignoreGlobs);
  if (commits === null) return null;

  // git log yields newest-first; the attribution walk needs oldest-first.
  commits.reverse();
  return commits.length > COMMIT_WATCH_CAP ? commits.slice(0, COMMIT_WATCH_CAP) : commits;
}

/** One commit in the history of a repository, without what it changed. LOCAL ONLY. */
export interface CommitNode {
  sha: string;
  /** AUTHOR time in epoch ms, which a rebase keeps. */
  at: number;
  /** COMMITTER time in epoch ms: when this very commit was made. */
  made: number;
  /** The mail address of who made it. Compared here and thrown away, never stored. */
  by: string;
  parents: string[];
}

/**
 * Every commit that `tip` has and `base` does not, merges included, back to `sinceDays` ago
 * unless that is null. Null when git refuses, as when one of them is gone, and `NoAnswer`
 * is thrown when it does not answer.
 *
 * With `--since` git stops at the first commit that is older, and a rebase can put one with an
 * old date on top of new ones. So where there is a base, git lists all since then and what is
 * older is taken out here.
 */
export async function listCommits(
  cwd: string,
  base: string | null,
  tip: string,
  sinceDays: number | null,
  stop: AbortSignal,
): Promise<CommitNode[] | null> {
  const out = await git(cwd, [
    "log",
    base === null ? tip : `${base}..${tip}`,
    ...(base !== null || sinceDays === null ? [] : [`--since=${sinceDays} days ago`]),
    "--no-color",
    "--pretty=format:%H %at %ct <%ce> %P",
  ], { stop, limitMs: GIT_HISTORY_TIMEOUT_MS, mustAnswer: true });
  if (out === null) return null;
  const oldest = sinceDays === null ? 0 : Date.now() - sinceDays * 24 * 60 * 60 * 1000;
  return out.split("\n").flatMap((line) => {
    const entry = /^([0-9a-f]{40}|[0-9a-f]{64}) (\d+) (\d+) <(.*)>([0-9a-f ]*)$/.exec(line);
    if (entry === null) return [];
    const [, sha = "", at, made, by = "", parents = ""] = entry;
    if (base !== null && Number(made) * 1000 < oldest) return [];
    return [
      {
        sha,
        at: Number(at) * 1000,
        made: Number(made) * 1000,
        by,
        parents: parents.split(" ").filter((parent) => parent !== ""),
      },
    ];
  });
}

/**
 * What the commits of a line of history changed, oldest first: those after `base`, up to and
 * including `tip`. Null when git refuses, which can be because they are too many, and
 * `NoAnswer` is thrown when it does not answer.
 */
export async function readCommits(
  cwd: string,
  base: string | null,
  tip: string,
  ignoreGlobs: string[],
  followRenames: boolean,
  stop: AbortSignal,
): Promise<ObservedCommit[] | null> {
  const range = base === null ? tip : `${base}..${tip}`;
  const how = { followRenames, withOldNames: true };
  const commits = await readNumstat(cwd, range, null, ignoreGlobs, how, stop);
  return commits?.reverse() ?? null;
}

/**
 * seedLastCommitAt(cwd, sinceDays, untilDays, ignoreGlobs) — each non-ignored path's
 * most recent commit time (epoch ms) over the window `[now-sinceDays, now-untilDays)`.
 *
 * This is what makes a COLD-START attribution exact rather than merely conservative.
 * The walk bounds each file's touch window below by that file's PREVIOUS commit; on a
 * cold start no previous commit is known, so without this a file's window would open
 * all the way back and could charge an agent for a touch that had ALREADY been
 * committed. Seeding the commits in the ledger-retention span BEFORE the attribution
 * window closes that hole: a path missing from the seed provably has no commit inside
 * the ledger's horizon, so an open window below is then genuinely safe.
 *
 * `--name-only` (not `--numstat`): we need only paths and times here, which keeps the
 * output small enough for one guarded call even over a long span.
 * With `stop` it is awaited, git has longer for it, and `NoAnswer` is thrown when it gives none.
 * LOCAL ONLY — paths and times stay on this machine.
 */
export function seedLastCommitAt(
  cwd: string,
  sinceDays: number,
  untilDays: number,
  ignoreGlobs: string[],
): Record<string, number> | null;
export function seedLastCommitAt(
  cwd: string,
  sinceDays: number,
  untilDays: number,
  ignoreGlobs: string[],
  stop: AbortSignal,
): Promise<Record<string, number> | null>;
export function seedLastCommitAt(
  cwd: string,
  sinceDays: number,
  untilDays: number,
  ignoreGlobs: string[],
  stop?: AbortSignal,
): Record<string, number> | null | Promise<Record<string, number> | null> {
  const out = git(cwd, [
    "-c",
    "core.quotePath=false",
    "log",
    `--since=${sinceDays} days ago`,
    `--until=${untilDays} days ago`,
    "--no-merges",
    "--name-only",
    "--no-color",
    "-M",
    // A NUL, because a file name can begin with anything else.
    "--pretty=format:%x00%at",
  ], { stop, limitMs: GIT_HISTORY_TIMEOUT_MS, mustAnswer: stop !== undefined });
  const parse = (text: string | null): Record<string, number> | null =>
    text === null ? null : newestTimes(text, ignoreGlobs);
  return out instanceof Promise ? out.then(parse) : parse(out);
}

/** File to its newest commit, from a log with a NUL and the time before the files of each. */
function newestTimes(out: string, ignoreGlobs: string[]): Record<string, number> {
  const isIgnored = compileIgnore(ignoreGlobs);
  const seed: Record<string, number> = {};
  let at = 0;
  for (const line of out.split("\n")) {
    if (line.startsWith("\0")) {
      const seconds = Number.parseInt(line.slice(1), 10);
      at = Number.isFinite(seconds) ? seconds * 1000 : 0;
      continue;
    }
    if (line.length === 0 || at === 0) continue;
    const path = unquotePath(line);
    if (isIgnored(path)) continue;
    // git log is newest-first, so the FIRST time we see a path is its latest commit.
    if (seed[path] === undefined) seed[path] = at;
  }
  return seed;
}

/** How a file differs between two commits, and its name in the first when it has another. */
export interface FileChange {
  from?: string;
  added: number;
  deleted: number;
}

/** The files that differ between two commits, one that was renamed by its new name. Null when
 *  git refuses, and `NoAnswer` is thrown when it does not answer. LOCAL ONLY. */
export async function changedFiles(
  cwd: string,
  from: string,
  to: string,
  stop: AbortSignal,
): Promise<Map<string, FileChange> | null> {
  const out = await git(cwd, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--numstat",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    from,
    to,
  ], { stop, limitMs: GIT_HISTORY_TIMEOUT_MS, mustAnswer: true });
  if (out === null) return null;
  const changed = new Map<string, FileChange>();
  for (const line of out.split("\n")) {
    const stat = parseNumstatLine(line);
    if (stat === null) continue;
    const old = renamedFrom(stat.path);
    const { added, deleted } = stat;
    changed.set(resolveNumstatPath(stat.path), { ...(old === null ? {} : { from: old }), added, deleted });
  }
  return changed;
}

/**
 * The files that are in the merge `sha` as in none of its parents, so that somebody wrote
 * them for it, as to settle a conflict. Null when git refuses, and `NoAnswer`
 * is thrown when it does not answer. LOCAL ONLY.
 */
export async function filesOfMerge(
  cwd: string,
  sha: string,
  parents: string[],
  stop = new AbortController().signal,
): Promise<string[] | null> {
  let files: string[] | null = null;
  for (const parent of parents) {
    const changed = await changedFiles(cwd, parent, sha, stop);
    if (changed === null) return null;
    files = files === null ? [...changed.keys()] : files.filter((path) => changed.has(path));
    if (files.length === 0) break;
  }
  return files;
}
