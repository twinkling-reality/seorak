/**
 * git/momentum.ts — the lockfile-aware NET-change momentum capture (Capture
 * Roadmap Phase 1, item 4 + 5) and the three env resolvers that configure it.
 *
 * PRIVACY: this module reads the working tree but NEVER returns or emits a path, a
 * diff, a commit message, or any code text. Callers receive COUNTS + enums + a
 * salted repo id + a basename-only label. A non-git cwd resolves to "no-repo" /
 * null, which gates the momentum event out entirely (honest-empty, never a silent
 * zero).
 */
import type { GitContext, GitMomentumEvent, RepoShape } from "@seorak/types";
import { captureSettings } from "../capture-settings.ts";
import { repoShapeOf } from "../repo-shape.ts";
import { locateRepo } from "./identity.ts";
import { compileIgnore, DEFAULT_IGNORE_GLOBS, parseNumstatLine, storedPath } from "./numstat.ts";
import { contextSteps } from "./repo-state.ts";
import {
  awaitSteps,
  finishSteps,
  git,
  type GitAnswer,
  type GitSteps,
  ifStepsAnswered,
} from "./runner.ts";

export interface MomentumCounts {
  windowDays: number;
  commits: number;
  filesTouched: number;
  linesAdded: number;
  linesDeleted: number;
  generatedLinesExcluded: number;
}

/** How long the awaited log of one repository may take. The hourly sweep has 30 s for all. */
const LOG_LIMIT_MS = 10_000;

/** The commits of the window with their files, as git lists them. Awaited with `stop`: git
 *  takes a second or two for the week of a busy repository. */
function momentumLog(cwd: string, windowDays: number, stop?: AbortSignal): GitAnswer {
  return git(cwd, [
    "-c",
    "core.quotePath=false",
    "log",
    `--since=${windowDays} days ago`,
    "--numstat",
    "--no-color",
    "--pretty=format:%H",
  ], { stop, limitMs: LOG_LIMIT_MS });
}

/**
 * captureMomentum(cwd, opts) — a lockfile-aware NET-change counts object, or
 * null when cwd is not a git repo (honest-empty gate).
 *
 * Reads `git log --since="<windowDays> days ago" --numstat --pretty=format:%H`
 * (guarded). filesTouched = distinct NON-ignored paths; linesAdded/Deleted =
 * summed over NON-ignored files; generatedLinesExcluded = added+deleted over
 * IGNORED files; commits = count of %H lines in the window.
 *
 * COUNTS ONLY — no path, no diff, no message ever leaves this function.
 */
export function captureMomentum(
  cwd: string,
  opts: { windowDays: number; ignoreGlobs: string[] },
): MomentumCounts | null {
  // Gate: not a repo -> null, never a zero-filled object.
  if (git(cwd, ["rev-parse", "--is-inside-work-tree"]) !== "true") return null;

  const out = momentumLog(cwd, opts.windowDays) as string | null;
  return out === null ? null : countMomentum(out, opts);
}

function countMomentum(
  out: string,
  { windowDays, ignoreGlobs }: { windowDays: number; ignoreGlobs: string[] },
): MomentumCounts {
  const isIgnored = compileIgnore(ignoreGlobs);
  const touched = new Set<string>();
  let commits = 0;
  let linesAdded = 0;
  let linesDeleted = 0;
  let generatedLinesExcluded = 0;

  for (const line of out.split("\n")) {
    if (line.length === 0) continue;
    const stat = parseNumstatLine(line);
    if (stat === null) {
      // A %H commit-hash line (40 hex chars) or a degenerate line. Count commit
      // hashes; ignore anything else.
      if (/^[0-9a-f]{7,40}$/.test(line)) commits += 1;
      continue;
    }
    const path = storedPath(stat.path);
    if (isIgnored(path)) {
      generatedLinesExcluded += stat.added + stat.deleted;
      continue;
    }
    touched.add(path);
    linesAdded += stat.added;
    linesDeleted += stat.deleted;
  }

  return {
    windowDays,
    commits,
    filesTouched: touched.size,
    linesAdded,
    linesDeleted,
    generatedLinesExcluded,
  };
}

/** Whether momentum/git capture is on. The local env is the explicit word and
 *  wins (SEORAK_MOMENTUM=0 disables entirely, any other set value forces on);
 *  with no env set, the Data & capture toggle (worker-served, locally cached
 *  by the daemon — see capture-settings.ts) decides. Defaults-on. */
export function momentumEnabled(): boolean {
  const env = process.env.SEORAK_MOMENTUM;
  if (env !== undefined) return env !== "0";
  return captureSettings().gitMomentum;
}

/** Trailing window in days (SEORAK_MOMENTUM_WINDOW_DAYS, default 7). A bad value
 *  falls back to the default rather than throwing. */
export function momentumWindowDays(): number {
  const raw = process.env.SEORAK_MOMENTUM_WINDOW_DAYS;
  if (!raw) return 7;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 7;
}

/** The effective ignore-glob set: defaults plus any comma-separated entries from
 *  SEORAK_MOMENTUM_IGNORE (appended, so defaults always apply). */
export function momentumIgnoreGlobs(): string[] {
  const extra = (process.env.SEORAK_MOMENTUM_IGNORE ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return [...DEFAULT_IGNORE_GLOBS, ...extra];
}

/**
 * The shape of the repository at `toplevel`. It is asked for there: elsewhere git lists the
 * files of that folder alone, and the workspace markers are not there.
 *
 * With `index.sparse=true` and something staged, git can write tree objects at `ls-files`, as in
 * any read of the index, to turn a full index into a sparse one or back. They are unreferenced,
 * and the index and the files stay as they are. `index.sparse=false` would not end it: a
 * `git diff` or `git status` that finds a sparse index then writes them too, and today does not.
 */
function* shapeSteps(toplevel: string, stop?: AbortSignal): GitSteps<RepoShape | undefined> {
  const files = yield git(toplevel, ["ls-files"], { stop });
  const rootTimes = yield git(toplevel, ["log", "--max-parents=0", "--format=%ct"], { stop });
  return repoShapeOf(toplevel, files, rootTimes);
}

/**
 * buildGitMomentum(cwd, sessionId, eventId, at) — assemble a publish-safe
 * GitMomentumEvent, or undefined when momentum is disabled, cwd is "no-repo",
 * identity is unresolvable, or git gave no answer about its state or the counts. COUNTS + ids/enum
 * only; no path field exists on the event by construction.
 */
export function buildGitMomentum(
  cwd: string,
  sessionId: string,
  eventId: string,
  at: string,
): GitMomentumEvent | undefined {
  return finishSteps(momentumSteps(cwd, sessionId, eventId, at));
}

/**
 * `buildGitMomentum` for one who can wait. `known` is what readGitContext(cwd) just
 * answered, for a caller that had to ask anyway: it saves the same git commands a second
 * time. Undefined too once `stop` is aborted, or when momentum is switched off meanwhile.
 */
export function readGitMomentum(
  cwd: string,
  sessionId: string,
  eventId: string,
  at: string,
  known: GitContext,
  stop: AbortSignal,
): Promise<GitMomentumEvent | undefined> {
  return awaitSteps(momentumSteps(cwd, sessionId, eventId, at, known, stop));
}

function* momentumSteps(
  cwd: string,
  sessionId: string,
  eventId: string,
  at: string,
  known?: GitContext,
  stop?: AbortSignal,
): GitSteps<GitMomentumEvent | undefined> {
  if (!momentumEnabled()) return undefined;

  const context = known ?? (yield* ifStepsAnswered(contextSteps(cwd, { stop })));
  if (context === null || context === "no-repo") return undefined;

  const located = yield* locateRepo(cwd, stop);
  if (located === null) return undefined;

  const windowDays = momentumWindowDays();
  const log = yield momentumLog(cwd, windowDays, stop);
  if (log === null) return undefined;

  // Coarse repo shape (bands only), derived + bucketed on-machine; absent when
  // underivable. Bounded + fail-soft, only where momentum is built: by the daemon
  // soon after a session began and in its hourly sweep, never by a hook.
  const repoShape = yield* shapeSteps(located.toplevel, stop);
  if (stop?.aborted || !momentumEnabled()) return undefined;

  const counts = countMomentum(log, { windowDays, ignoreGlobs: momentumIgnoreGlobs() });

  return {
    kind: "git.momentum",
    eventId,
    sessionId,
    at,
    repoId: located.repoId,
    repoLabel: located.repoLabel,
    gitContext: context,
    windowDays: counts.windowDays,
    commits: counts.commits,
    filesTouched: counts.filesTouched,
    linesAdded: counts.linesAdded,
    linesDeleted: counts.linesDeleted,
    generatedLinesExcluded: counts.generatedLinesExcluded,
    ...(repoShape !== undefined ? { repoShape } : {}),
  };
}
