/**
 * commit-watcher.ts — the daemon's COMMIT WATCHER (HEAD-TO-HEAD, Tier 2).
 *
 * It is what replaces `session.end` as the trigger for outcome attribution, and that
 * single change is what makes survival tool-independent:
 *
 *   BEFORE  session ends (a CLAUDE HOOK) → remember every commit in the session's
 *           window → blame later. Codex has no session end, so Codex had no outcomes.
 *   AFTER   a commit LANDS (a daemon git poll) → attribute its files to whichever
 *           agent edited them → blame later. Git does not care which tool wrote a line.
 *
 * The clock now starts when work LANDS rather than when a chat ENDS (ADR-H3), which is
 * both the more principled reading of "did this work last?" and, incidentally, the
 * thing that frees every future tool at once.
 *
 * Per registered repo (registry.ts already maps repoId → toplevel for the hourly
 * momentum sweep, so the watcher is free to ride the same registry), over all of its
 * branches, worktrees and clones that are known (work-folders.ts):
 *
 *   1. walk the commits landed since our cursor           (commit-walk.walkCommits)
 *      and find those they were made in place of          (commit-heirs.Heirs)
 *   2. attribute each (commit × file) to an agent          (attribution.attributeCommits)
 *   3. group the attributed files by the session that earned them
 *   4. advance the cursor, and note beside it what those sessions are owed
 *
 * The daemon saves both in one write and then turns what each session is owed into an
 * attribution-pending record (survival.recordAttributionPending), which matures on ITS OWN
 * commit clock and sweeps into a `session.linesurvival` event. This module still emits
 * nothing itself.
 *
 * PRIVACY: shas, branch names, and repo-relative paths live in this module and in its
 * local state file ONLY. Nothing here is emitted; the survival event that eventually
 * consumes it carries counts, closed enums, and salted ids.
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { AgentId } from "@seorak/types";
import { NoAnswer } from "./answer-limit.ts";
import {
  ANY_FILE,
  ANY_FOLDER,
  type AttributionWalk,
  type CopiedFile,
  type CoverageTotals,
  type CreditedCommit,
  type LandedCommit,
  type LastCommitAt,
  type OldFile,
  type SessionAttribution,
  attributeCommits,
  groupBySession,
} from "./attribution.ts";
import { daysSince, Heirs } from "./commit-heirs.ts";
import {
  COMMIT_BACKFILL_DAYS,
  type WalkedCommit,
  type WalkState,
  newestCommits,
  renamesIn,
  walkCommits,
} from "./commit-walk.ts";
import { fileIdentityForPath, fileIdOf } from "./file-id.ts";
import { folderAnswers, sortOutHanging } from "./folder-answer.ts";
import { keepDamaged, lstatOrNull, NewerFile, readTextIfExists } from "./fs-utils.ts";
import {
  awaitSteps,
  type CommitNode,
  filesOfMerge,
  gitFolders,
  type HeadLog,
  type HeadMove,
  hasObject,
  leftEveryBranch,
  listBranches,
  listCommits,
  type LocatedRepo,
  locateRepo,
  momentumIgnoreGlobs,
  type ObservedCommit,
  seedLastCommitAt,
  watchSteps,
} from "./git.ts";
import { GitAnswers } from "./git-answers.ts";
import { goneCommits } from "./gone-commits.ts";
import { LEDGER_RETENTION_DAYS, type FileTouchLedger } from "./ledger.ts";
import { commitWatchStatePath } from "./paths.ts";
import { type RepoRegistryEntry, repoIsGone } from "./registry.ts";
import {
  type AttributionPending,
  creditOnRecord,
  mergePending,
  parsePending,
  survivalAgeDays,
  pendingFromAttribution,
} from "./survival.ts";
import { type FolderLook, readLook } from "./undone-edits.ts";
import { knownFolders, readStore, type Store, workFolders } from "./work-folders.ts";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** How far back the cold-start SEED pass reaches BEFORE the backfill window, so every
 *  file's previous commit inside the ledger's touch horizon is known. Must be >= the
 *  ledger retention or the cold-start walk could charge an agent for an already-committed
 *  touch (see git.seedLastCommitAt). */
const SEED_LOOKBACK_DAYS = LEDGER_RETENTION_DAYS;

/** Drop `lastCommitAt` entries older than this so the state file cannot grow forever on
 *  deleted paths. Anything this old is past the ledger horizon, so its exact previous-commit
 *  time no longer changes any attribution. */
const LAST_COMMIT_RETENTION_DAYS = COMMIT_BACKFILL_DAYS + SEED_LOOKBACK_DAYS;

export interface RepoWatchState {
  /** The newest commit already attributed for this repo. LOCAL ONLY. null = cold. */
  cursorSha: string | null;
  /** Repo-relative path → epoch ms of its most recent observed commit. LOCAL ONLY.
   *  This is the bound that stops a touch already carried by an earlier commit from
   *  being charged to a later one, and it must persist because a file's consecutive
   *  commits routinely land on different daemon ticks. */
  lastCommitAt: LastCommitAt;
  /** Where git keeps the branches of the repo, to how far they were walked there. A clone
   *  has branches of its own. This and what follows is LOCAL ONLY, and missing in what a
   *  version wrote that knew only the HEAD of one folder. */
  walks?: Record<string, WalkState>;
  /** `lastCommitAt` for each folder of the repo, see attributeCommits. */
  folders?: Record<string, LastCommitAt>;
  /** Commit to who has the credit for it, for when another takes its place. */
  credited?: Record<string, CreditedCommit>;
  /** Folder that is gone to when that was first seen, epoch ms. No later commit has what was
   *  edited there before. */
  gone?: Record<string, number>;
  /** Folder to what the last look for edits that were undone saw in it. */
  looks?: Record<string, FolderLook>;
  /** When the repo was last registered, epoch ms. */
  seenAt?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The entries of `value` that `isValid` lets through, in a record that can be changed. */
function entriesOf<T>(value: unknown, isValid: (each: unknown) => each is T): Record<string, T> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((each): each is [string, T] => isValid(each[1])),
  );
}

const isString = (value: unknown): value is string => typeof value === "string";
const isSha = (value: unknown): value is string =>
  isString(value) && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value);
const isTime = (value: unknown): value is number => Number.isFinite(value);

/** What was saved about a repo, without what cannot be used. PURE. */
function readRepoState(
  saved: RepoWatchState,
): RepoWatchState & Required<Pick<RepoWatchState, "walks" | "gone" | "looks">> {
  const raw: Record<string, unknown> = isRecord(saved) ? saved : {};
  const walks = entriesOf(raw.walks, isRecord);
  const credited = entriesOf(raw.credited, isRecord);
  // Without all of its times, `lastCommitAt` still has them.
  const folders = entriesOf(raw.folders, isRecord);
  const isWhole =
    folders[ANY_FOLDER] !== undefined &&
    Object.values(folders).every((times) => Object.values(times).every(isTime));
  return {
    cursorSha: isSha(raw.cursorSha) ? raw.cursorSha : null,
    lastCommitAt: entriesOf(raw.lastCommitAt, isTime),
    walks: Object.fromEntries(
      Object.entries(walks).map(([store, { tips, partly, loggedAt, logged }]) => [
        store,
        {
          tips: entriesOf(tips, isSha),
          ...(Array.isArray(partly) ? { partly: partly.filter(isSha) } : {}),
          ...(isTime(loggedAt) ? { loggedAt } : {}),
          ...(Array.isArray(logged) ? { logged: logged.filter(isSha) } : {}),
        },
      ]),
    ),
    gone: entriesOf(raw.gone, isTime),
    looks: Object.fromEntries(
      Object.entries(entriesOf(raw.looks, isRecord)).flatMap(([folder, saved]) => {
        const look = readLook(saved);
        return look === undefined ? [] : [[folder, look]];
      }),
    ),
    ...(isWhole ? { folders: folders as Record<string, LastCommitAt> } : {}),
    ...(isRecord(raw.credited)
      ? {
          credited: Object.fromEntries(
            Object.entries(credited).flatMap(([sha, { at, files, gone, left, renamed }]) =>
              isTime(at)
                ? [
                    [
                      sha,
                      {
                        at,
                        files: entriesOf(files, (each) => each === null || isString(each)),
                        ...(isRecord(left)
                          ? { left: entriesOf(left, (each) => Array.isArray(each) && each.every(isString)) }
                          : {}),
                        ...(isRecord(renamed)
                          ? { renamed: entriesOf(renamed, (each) => Array.isArray(each) && each.every(isString)) }
                          : {}),
                        ...(gone === true ? { gone } : {}),
                      },
                    ],
                  ]
                : [],
            ),
          ),
        }
      : {}),
  };
}

/** How long a repo waits for a git that does not answer. */
interface Wait {
  /** Sweeps in a row that waited. */
  sweeps: number;
  /** When the last was counted, epoch ms. */
  at: number;
  /** How many answers the last sweep that went on did without. */
  missed: number;
}

export interface CommitWatchState {
  version: 1;
  repos: Record<string, RepoWatchState>;
  /**
   * What sessions earned with commits the cursors have passed, until it is in their
   * survival records. LOCAL ONLY. A commit is walked once, so this has to reach the disk in
   * the same write as the cursors. Written after them, it is lost to a crash or a full disk
   * in between. Recorded before them, the commit is walked again after a crash, and one
   * that was amended or rebased by then is credited a second time.
   */
  owed: AttributionPending[];
  /** Repository to how long it waits, so that a daemon that is started again goes on with the
   *  count. An older version drops it, and the count is then from the start. */
  waits?: Record<string, Wait>;
}

const isWait = (value: unknown): value is Wait =>
  isRecord(value) && [value.sweeps, value.at, value.missed].every((each) => isTime(each) && each >= 0);

export function emptyWatchState(): CommitWatchState {
  return { version: 1, repos: {}, owed: [], waits: {} };
}

/** The watch state as this process read or wrote it last, and what file that was. A large one
 *  takes hundreds of milliseconds to parse, and it is asked for at the end of every turn. */
let held: { path: string; file: string; state: CommitWatchState } | null = null;

/** What tells the file at `path` from any that takes its place, or changes in it, or null when
 *  there is no plain file. */
function fileMark(path: string): string | null {
  const stats = lstatOrNull(path);
  if (stats === null || !stats.isFile()) return null;
  return `${stats.dev} ${stats.ino} ${stats.size} ${stats.mtimeMs} ${stats.ctimeMs}`;
}

/** The state that is held, when it is what the disk has. */
function heldState(path: string): CommitWatchState | null {
  return held !== null && held.path === path && held.file === fileMark(path) ? held.state : null;
}

/** A state of its own for whoever changes one. A repo in it is replaced and never changed. */
const copyOf = ({ repos, owed, waits }: CommitWatchState): CommitWatchState => ({
  version: 1,
  repos: { ...repos },
  owed: [...owed],
  waits: { ...waits },
});

function hold(path: string, state: CommitWatchState): void {
  const file = fileMark(path);
  held = file === null ? null : { path, file, state: copyOf(state) };
}

/** Read the watch state. It is empty without a file, and the repos are then seeded and their
 *  backfill window walked again. Throws when the file is there and cannot be read, or is from a
 *  newer version. One that is damaged is kept beside it, unless `leaves` says to touch nothing. */
export function loadWatchState({ leaves = false } = {}): CommitWatchState {
  const path = commitWatchStatePath();
  const known = heldState(path);
  if (known !== null) return copyOf(known);
  // Taken before the read: what is written meanwhile is read again.
  const file = fileMark(path);
  const text = readTextIfExists(path);
  if (text === null) return emptyWatchState();
  let parsed: Partial<CommitWatchState> | null = null;
  try {
    parsed = JSON.parse(text) as Partial<CommitWatchState> | null;
  } catch {
    // It is damaged.
  }
  if (Number(parsed?.version) > 1) throw new NewerFile(path);
  if (parsed?.version !== 1 || !isRecord(parsed.repos)) {
    if (!leaves) keepDamaged(path);
    return emptyWatchState();
  }
  const owed = Array.isArray(parsed.owed) ? parsed.owed : [];
  const state: CommitWatchState = {
    version: 1,
    repos: parsed.repos as Record<string, RepoWatchState>,
    owed: owed.flatMap((entry) => parsePending(entry) ?? []),
    waits: entriesOf(parsed.waits, isWait),
  };
  held = file === null ? null : { path, file, state: copyOf(state) };
  return state;
}

/** Persist atomically (flushed tmp + rename): a torn write would reset the cursors and
 *  lose what the sessions are owed. Throws when it cannot, and the disk then still has the
 *  state from before. */
export function saveWatchState(state: CommitWatchState): void {
  const path = commitWatchStatePath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { encoding: "utf8", flush: true });
  renameSync(tmp, path);
  hold(path, state);
}

/** Whether the disk has `state` already, and nobody has changed or taken away the file. */
export function isSavedState({ repos, owed, waits }: CommitWatchState): boolean {
  const saved = heldState(commitWatchStatePath());
  const ids = Object.keys(repos);
  return (
    saved !== null &&
    ids.length === Object.keys(saved.repos).length &&
    ids.every((repoId) => saved.repos[repoId] === repos[repoId]) &&
    owed.length === saved.owed.length &&
    owed.every((pending, index) => saved.owed[index] === pending) &&
    isDeepStrictEqual(saved.waits, waits)
  );
}

/** Drop `lastCommitAt` paths older than the retention horizon (deleted files, mostly). A
 *  commit dated later than now has a wrong date and was made by now: left as it is, its file
 *  would have no window until that date. PURE. */
export function pruneLastCommitAt(map: LastCommitAt, nowMs: number): LastCommitAt {
  const floor = nowMs - LAST_COMMIT_RETENTION_DAYS * MS_PER_DAY;
  const kept: LastCommitAt = {};
  for (const [path, at] of Object.entries(map)) {
    if (at >= floor) kept[path] = Math.min(at, nowMs);
  }
  return kept;
}

/**
 * Forget the repos that have not been registered for as long as the ledger remembers an edit:
 * nobody can get credit there for what was done before that. A repo that is missing for a
 * shorter time can come back, as from a disk that was off, and goes on where it was. A
 * registry that is empty can be one that could not be read.
 */
export function forgetOldRepos(
  state: CommitWatchState,
  registered: Set<string>,
  nowMs: number,
): void {
  if (registered.size === 0) return;
  for (const repoId of Object.keys(state.waits ?? {})) {
    if (!registered.has(repoId)) delete state.waits![repoId];
  }
  for (const [repoId, repo] of Object.entries(state.repos)) {
    if (registered.has(repoId) || !isRecord(repo)) continue;
    // A version that did not note the time leaves its repos without one.
    const seenAt = isTime(repo.seenAt) ? repo.seenAt : nowMs;
    if (nowMs - seenAt > LEDGER_RETENTION_DAYS * MS_PER_DAY) delete state.repos[repoId];
    else if (repo.seenAt !== seenAt) state.repos[repoId] = { ...repo, seenAt };
  }
}

/** For each path of either the later of its times. */
function latest(some: LastCommitAt, others: LastCommitAt): LastCommitAt {
  const times = { ...some };
  for (const [path, at] of Object.entries(others)) times[path] = Math.max(at, times[path] ?? 0);
  return times;
}

/** What was known of one repo under two ids, as one. A commit has the credit that either gave
 *  it, and is gone when neither has a branch with it. PURE. */
function joined(
  older: ReturnType<typeof readRepoState>,
  current: ReturnType<typeof readRepoState>,
): RepoWatchState {
  const walks = { ...older.walks, ...current.walks };
  for (const [store, { tips, partly = [], loggedAt }] of Object.entries(older.walks)) {
    const other = current.walks[store];
    if (other === undefined) continue;
    const both = { ...other.tips };
    // One that a branch has left since has to be missed there, so it stays under its own name.
    for (const [name, tip] of Object.entries(tips)) {
      if (both[name] !== tip) both[both[name] === undefined ? name : tip] = tip;
    }
    const newest = [...partly, ...(other.partly ?? [])];
    walks[store] = {
      tips: both,
      ...(newest.length > 0 ? { partly: newest } : {}),
      ...(loggedAt === undefined || other.loggedAt === undefined
        ? {}
        : { loggedAt: Math.min(loggedAt, other.loggedAt) }),
    };
  }
  const credited = { ...older.credited, ...current.credited };
  for (const [sha, { files, gone }] of Object.entries(older.credited ?? {})) {
    const { gone: isGone, ...other } = credited[sha]!;
    credited[sha] = { ...other, files: { ...other.files }, ...(gone && isGone ? { gone } : {}) };
    for (const [path, who] of Object.entries(files)) credited[sha].files[path] ??= who;
  }
  const folders = { ...(older.folders ?? { [ANY_FOLDER]: older.lastCommitAt }) };
  const others = current.folders ?? { [ANY_FOLDER]: current.lastCommitAt };
  for (const [folder, times] of Object.entries(others)) {
    folders[folder] = latest(times, folders[folder] ?? {});
  }
  return {
    cursorSha: current.cursorSha ?? older.cursorSha,
    lastCommitAt: latest(older.lastCommitAt, current.lastCommitAt),
    walks,
    folders,
    gone: { ...older.gone, ...current.gone },
    ...((older.credited ?? current.credited) ? { credited } : {}),
  };
}

/** Go on under the id that the folder of a repo has now: its commits are the same, or took the
 *  place of those that had credit. */
export function renameRepo(state: CommitWatchState, older: string, current: string): void {
  if (state.repos[older] === undefined) return;
  const known = readRepoState(state.repos[older]);
  const other = state.repos[current];
  state.repos[current] = other === undefined ? known : joined(known, readRepoState(other));
  delete state.repos[older];
}

/** What one repo's tick produced. Emitted by nobody — returned for the daemon to log and
 *  to turn into attribution-pending records. */
export interface RepoAttribution {
  repoId: string;
  repoLabel: string;
  /** LOCAL ONLY — the blame cwd. */
  toplevel: string;
  /** LOCAL ONLY — the branch HEAD was on when the work was observed, and so the PREFERRED
   *  blame ref. Null (detached HEAD) is not fatal: ADR-H0 then resolves the ref by
   *  CONTAINMENT, which is the honest question anyway ("does this work still exist?"). */
  branch: string | null;
  /** Sessions credited with landed work, each with its own maturation clock. */
  sessions: SessionAttribution[];
  /** The three-bucket coverage split over every committed line in this tick's window.
   *  `attributed + contested + unattributed` is the whole denominator: rendering an
   *  agent's line count WITHOUT this is claiming a completeness the capture does not have. */
  coverage: CoverageTotals;
  /** Commits walked this tick (including ones that attributed to nobody). */
  commitsWalked: number;
}

/** What git says has landed in one repo since its cursor. */
export interface LandedCommits {
  /** Oldest first, no more than one tick takes. */
  commits: LandedCommit[];
  /** Path to what the ledger knows the file by. */
  fileIds: Map<string, string>;
  /** What the state of the repo is once they are credited, but for who gets the credit. */
  next: Required<Pick<RepoWatchState, "cursorSha" | "walks" | "folders" | "credited" | "gone" | "looks">>;
  /** Folder to when there was nothing of what had been edited there before. */
  emptied: Record<string, number>;
  /** Folder to what the look before these commits saw. */
  looksBefore: Record<string, FolderLook>;
  /** Every folder of the repo that is there. */
  live: string[];
  /** LOCAL ONLY, see RepoAttribution. */
  toplevel: string;
  branch: string | null;
  /** Commits that git could not read although it answered. Nobody gets credit for them. */
  unreadable: number;
}

const shortName = (ref: string): string | null =>
  ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;

/**
 * Each file's most recent commit from before the walk, across the ledger's horizon, so that
 * the first walk is exact rather than merely conservative. A history that is too long for one
 * command is asked about in halves. Of a day that git refuses, as in a partial clone that has
 * not the files it would compare, any file can be, so no edit from before its end counts.
 */
async function seedTimes(
  cwd: string,
  since: number,
  until: number,
  nowMs: number,
  answers: GitAnswers,
  signal: AbortSignal,
): Promise<LastCommitAt> {
  let isSilent = false;
  try {
    const seeded = await seedLastCommitAt(cwd, since, until, momentumIgnoreGlobs(), signal);
    if (seeded !== null) return seeded;
  } catch (error) {
    if (!(error instanceof NoAnswer)) throw error;
    isSilent = true;
  }
  if (since - until < 2 || signal.aborted) {
    if (isSilent) answers.goWithout();
    return { [ANY_FILE]: nowMs - until * MS_PER_DAY };
  }
  const middle = Math.floor((since + until) / 2);
  const newer = await seedTimes(cwd, middle, until, nowMs, answers, signal);
  if (newer[ANY_FILE] !== undefined) return newer; // no older time changes anything
  return { ...(await seedTimes(cwd, since, middle, nowMs, answers, signal)), ...newer };
}

/** Where the branches of a store are, and its worktrees that are on none. The branch that its
 *  folder is on comes first. Null when git could not say. */
async function readTips(
  store: Store,
  prior: WalkState,
  nowMs: number,
  madeAt: Map<string, number>,
  answers: GitAnswers,
): Promise<Record<string, string> | null> {
  const branches = await answers.ask((stop) => listBranches(store.cwd, "refs/heads", stop));
  if (branches === null) return null;
  const tips: Record<string, string> = {};
  const [main] = store.folders;
  if (main?.branch != null) tips[main.branch] = main.head;
  const inUse = new Set(store.folders.map(({ branch }) => branch));
  for (const { ref, tip, made } of branches) {
    // A branch that nobody has touched for so long has nothing to walk, and there can be
    // hundreds. Its tip is noted, so that only what comes after it is new. One that a folder
    // is on, or that is new since the last walk, can have new commits under a tip with an old
    // date.
    const old = prior.loggedAt === undefined && made < nowMs - COMMIT_BACKFILL_DAYS * MS_PER_DAY;
    if (old && prior.tips[ref] === undefined && !inUse.has(ref)) prior.tips[ref] = tip;
    madeAt.set(tip, made);
    tips[ref] = tip;
  }
  for (const { folder, head, branch, rebasing } of store.folders) {
    if (branch !== null) continue;
    // The commits of a rebase that is not over stand beside those they will replace.
    const tip = rebasing ? prior.tips[folder] : head;
    if (tip !== undefined) tips[folder] = tip;
  }
  return tips;
}

/** In how many sweeps in a row a repository waits for a git that does not answer. Sweeps are
 *  counted and not hours, because a machine that was asleep was not slow all that time. */
export const WAITS_FOR_SWEEPS = 3;

/** One that comes sooner after the last, as at the end of a session, is not counted. */
export const SWEEP_COUNTS_MS = 30 * 60 * 1000;

/** Repository to when a look first found a folder of it that git cannot read, epoch ms. In
 *  memory only: the folder can have been whole again while no daemon looked. */
const unreadSince = new Map<string, number>();

/**
 * Ask git what landed in one repo since `prior`, which is undefined for a repo that has
 * never been walked. Null when git cannot be consulted: the caller then leaves the cursor
 * put, so the repo retries next tick rather than advancing over commits it never saw. How long
 * the repo waited for git is in `waits`, before and after.
 */
export async function landedCommits(
  repoId: string,
  entry: RepoRegistryEntry,
  saved: RepoWatchState | undefined,
  nowMs: number,
  signal = new AbortController().signal,
  waits: Record<string, Wait> = {},
): Promise<LandedCommits | null> {
  const { sweeps, at, missed } = waits[repoId] ?? { sweeps: 0, at: 0, missed: 0 };
  // The clock can have been set back.
  const counts = Math.abs(nowMs - at) >= SWEEP_COUNTS_MS;
  const isPatient = sweeps < WAITS_FOR_SWEEPS || !counts;
  const answers = new GitAnswers(isPatient ? missed : Infinity, signal);
  try {
    let landed = await readLanded(repoId, entry, saved, nowMs, answers, signal);
    if (landed === null) {
      // The folder that was registered last is broken. What a clone has can be from there, so it
      // is asked only once that one was waited for.
      answers.goWithout();
      const store = gitFolders(entry.toplevel)?.shared;
      const other = await otherFolder(repoId, saved, signal, store).catch((error: unknown) => {
        if (error instanceof NoAnswer) return null; // git is silent there too
        throw error;
      });
      if (other !== null) {
        const { toplevel } = other;
        const instead = { ...entry, toplevel };
        landed = await readLanded(repoId, instead, saved, nowMs, answers, signal, true);
      }
    }
    if (landed === null) return null;
    // A commit that was passed is over. An old clone goes on to give no answer, and the others
    // do not wait for it again, also not at the end of a turn. For one more they do.
    const did = landed.unreadable === 0 ? answers.missed : 0;
    if (did === 0) delete waits[repoId];
    else if (sweeps > 0 || did !== missed) waits[repoId] = { sweeps: 0, at: nowMs, missed: did };
    if (answers.missed > 0) {
      console.error(
        `[seorak/collector] attribution went on without ${answers.missed} answer(s) that git did not give in ${WAITS_FOR_SWEEPS} sweeps`,
      );
    }
    return landed;
  } catch (error) {
    if (!(error instanceof NoAnswer)) throw error;
    if (counts && !signal.aborted) waits[repoId] = { sweeps: sweeps + 1, at: nowMs, missed };
    return null;
  }
}

/** Who has the credit for the commits of a repo, by the survival records, and which of them
 *  the main checkout does not have now. */
async function recallCredit(
  repoId: string,
  stores: Store[],
  answers: GitAnswers,
): Promise<{ credited: Record<string, CreditedCommit>; elsewhere: CommitNode[] }> {
  const credited: Record<string, CreditedCommit> = {};
  const elsewhere: CommitNode[] = [];
  const left = await creditOnRecord(repoId);
  const note = ({ sha, at }: CommitNode): void => {
    const files = left.get(sha);
    if (files !== undefined) credited[sha] = { at, files: Object.fromEntries(files) };
    left.delete(sha);
  };
  for (const { cwd, folders: [main] } of stores) {
    if (left.size === 0) break;
    const head = main?.head ?? "HEAD";
    const listed = await answers.ask((stop) => listCommits(cwd, null, head, LEDGER_RETENTION_DAYS, stop));
    listed?.forEach(note);
    for (const sha of left.keys()) {
      const node = await answers.ask((stop) => listCommits(cwd, null, `${sha}^!`, null, stop));
      if (node?.[0] === undefined) continue; // git has cleaned it up, or another store has it
      elsewhere.push(node[0]);
      note(node[0]);
    }
  }
  return { credited, elsewhere };
}

async function readLanded(
  repoId: string,
  entry: RepoRegistryEntry,
  saved: RepoWatchState | undefined,
  nowMs: number,
  answers: GitAnswers,
  signal: AbortSignal,
  isInstead = false,
): Promise<LandedCommits | null> {
  const prior = saved === undefined ? undefined : readRepoState(saved);
  const known = [
    // Those of the last sweep first: of the folders that are gone, only so many are looked at.
    ...Object.keys(prior?.folders ?? {}).filter((folder) => folder !== ANY_FOLDER),
    // A clone that was known under another id of the repo.
    ...Object.keys(prior?.walks ?? {}).map(dirname),
    ...knownFolders(repoId),
  ];
  const found = await workFolders(entry.toplevel, known, answers);
  if (found === null) return null;

  let folders = prior?.folders;
  if (folders === undefined) {
    const before =
      prior === undefined
        ? await seedTimes(
            entry.toplevel,
            COMMIT_BACKFILL_DAYS + SEED_LOOKBACK_DAYS,
            COMMIT_BACKFILL_DAYS,
            nowMs,
            answers,
            signal,
          )
        : prior.lastCommitAt;
    folders = { [ANY_FOLDER]: before };
  }

  // What was made before a folder could not be read can be from there.
  const isWhole = !isInstead && !found.refused;
  if (!isWhole && !unreadSince.has(repoId)) unreadSince.set(repoId, Math.max(nowMs, Date.now()));
  const unread = isWhole ? -Infinity : unreadSince.get(repoId)!;

  const walks: Record<string, WalkState> = { ...prior?.walks };
  const walked: (WalkedCommit & { store: Store; merge?: true; again?: true; on?: string })[][] = [];
  const merged: { store: Store; merges: CommitNode[] }[] = [];
  // A state without them is from a version that kept none, or was lost.
  const recalled = prior?.credited === undefined ? await recallCredit(repoId, found.stores, answers) : null;
  if (signal.aborted) return null;
  const credited = prior?.credited ?? recalled!.credited;
  const dropped: CommitNode[] = recalled?.elsewhere ?? [];
  const droppedIn = new Map<Store, CommitNode[]>();
  /** Tip to its commit, in each store. */
  const tipsOf = new Map<Store, Record<string, string>>();
  /** Tip of a branch to when that commit was made. */
  const tipMade = new Map<string, number>();
  let unreadable = 0;
  let cursorSha = prior?.cursorSha ?? null;
  for (const store of found.stores) {
    await nextTurn();
    if (signal.aborted) return null;
    const [main] = store.folders;
    const first = store === found.stores[0] && !isInstead;
    const isNew = walks[store.path] === undefined;
    const before: WalkState = { ...walks[store.path], tips: { ...walks[store.path]?.tips } };
    if (isNew && first && cursorSha !== null) {
      // A version that walked nothing but the HEAD of this folder came so far.
      before.tips[main?.branch ?? entry.toplevel] = cursorSha;
    }
    const [came] = Object.values(before.tips);
    // Silence in one clone holds up the others: what they have can be in place of what it has.
    const tips = await readTips(store, before, nowMs, tipMade, answers);
    const walk =
      tips === null
        ? null
        : await walkCommits(
            store.cwd,
            tips,
            { ...before, came },
            abandonedIn(store, before.loggedAt ?? nowMs - COMMIT_BACKFILL_DAYS * MS_PER_DAY, before.logged),
            COMMIT_BACKFILL_DAYS + SEED_LOOKBACK_DAYS,
            momentumIgnoreGlobs(),
            answers,
            signal,
          );
    if (tips === null || walk === null) {
      if (store === found.stores[0]) return null;
      continue;
    }
    tipsOf.set(store, tips);
    const counted = Object.entries(credited).flatMap(
      ([sha, { at, gone }]) => (gone ? [] : [{ sha, at, made: at, by: "", parents: [] }]),
    );
    const lost = await droppedFrom(store, before.tips, tips, counted, answers);
    // Its history was begun anew, so what is known says nothing of the commits there are now.
    // One that came beside others need not have all of their commits.
    if (lost === null && first && !(isNew && Object.keys(walks).length > 0)) return await readLanded(repoId, entry, undefined, nowMs, answers, signal);
    dropped.push(...(lost?.dropped ?? []));
    droppedIn.set(store, lost?.dropped ?? []);
    walks[store.path] =
      walk.next.partly === undefined
        ? { ...walk.next, ...newestEntry(store) }
        : {
            ...walk.next,
            ...(before.loggedAt === undefined ? {} : { loggedAt: before.loggedAt, logged: before.logged ?? [] }),
          };
    // The next sweep asks for them again.
    walks[store.path]!.tips = { ...walk.next.tips, ...lost?.refused };
    unreadable += walk.unreadable;
    walked.push(walk.commits.map((commit) => ({ ...commit, store })));
    merged.push({ store, merges: walk.merges });
    if (first && walk.next.partly === undefined) cursorSha = main?.head ?? cursorSha;
  }

  // The folders again, because what was committed since the first look can be on the branches,
  // also in a worktree that was made since. One that was removed since is as it was.
  for (const store of found.stores) {
    const first = store.folders[0]?.folder ?? store.cwd;
    const { there } = await sortOutHanging(known);
    const again = (await readStore(store.path, first, there, answers))?.folders ?? [];
    const seen = new Set(again.map(({ folder }) => folder));
    store.folders = [...again, ...store.folders.filter(({ folder }) => !seen.has(folder))];
  }
  const live = found.stores.flatMap((store) => store.folders.map((folder) => ({ ...folder, store })));
  // Every one is remembered, or a worktree that a session made itself would not be known when it
  // is gone, and what was committed there could go to whoever edited the file elsewhere.
  folders = { ...Object.fromEntries(live.map(({ folder }) => [folder, {}])), ...folders };
  const gone: Record<string, number> = {};
  for (const folder of found.gone) {
    gone[folder] = prior?.gone[folder] ?? Math.max(nowMs, Date.now());
  }
  for (const folder of found.away) {
    const wasGone = prior?.gone[folder];
    if (wasGone !== undefined) gone[folder] = wasGone;
  }
  /** The same, and for a worktree or a clone when it was made: its path can have had another. */
  const emptied = { ...gone };
  for (const { folder, log } of live) {
    const [first] = log?.since === 0 ? log.moves.values() : [];
    // Its log has whole seconds, and an edit in the first one is in it.
    if (first?.how === "moved") emptied[folder] = log!.began - 1000;
  }
  const held = dropped.flatMap(({ sha }) => (credited[sha] === undefined ? [] : sha));
  const left = await goneCommits(new Set(held), dropped, async (sha) => {
    // Not while another branch has it, in this store or in another.
    for (const { cwd, folders: [main] } of found.stores) {
      const has = main?.head ?? "HEAD";
      const answer = await answers.ask((stop) => leftEveryBranch(cwd, sha, has, stop));
      if (answer !== true) return answer;
    }
    return true;
  });
  if (recalled === null) {
    // One that has its credit, walked again because git refused something, can still be looked at.
    const isNew = ({ sha }: WalkedCommit): boolean => credited[sha] === undefined || credited[sha].gone === true;
    walked.forEach((commits, index) => (walked[index] = commits.filter(isNew)));
  }
  const newlyGone = left.map((sha) => credited[sha]!);
  for (const commit of newlyGone) commit.gone = true;
  // Another can have taken its place long before the last branch that had it was deleted.
  // After the records had to tell, the walk can be past that one even when it finds another.
  const taking = recalled === null ? walked.flat() : [];
  const timesWalked = new Set(taking.map(({ at }) => at));
  /** Whether it left lines to commits that do not count them any more, as after an amend. */
  const canHaveMore = ({ left }: CreditedCommit): boolean =>
    Object.values(left ?? {}).flat().some((sha) => credited[sha]?.gone !== undefined || credited[sha] === undefined);
  const leftTo = new Set(
    Object.values(credited).flatMap((commit) => (canHaveMore(commit) ? Object.values(commit.left!).flat() : [])),
  );
  const orphaned = left
    .filter((sha) => leftTo.has(sha) || !timesWalked.has(credited[sha]!.at))
    .map((sha) => credited[sha]!.at);
  const unlooked = notLooked.get(repoId);
  const later = new Set<string>();
  const since = Math.min(...orphaned, unlooked?.since ?? Infinity);
  if (since < Infinity) {
    const known = new Set(walked.flat().map(({ sha }) => sha));
    const places = new Map(
      // As they were for the walk. What was committed since is new to the next sweep.
      [...tipsOf]
        .flatMap(([store, tips]) => Object.entries(tips).map(([on, tip]) => ({ tip, on, store })))
        // What took the place of a commit is no older than that, and nor is the tip above it.
        .filter(({ tip }) => (tipMade.get(tip) ?? Infinity) >= since)
        .filter(({ on, store }) => orphaned.length > 0 || unlooked!.places.has(`${store.path} ${on}`))
        .map((place) => [place.tip, place]),
    );
    const heads = new Set(
      [...tipsOf].map(([{ folders: [main] }, tips]) => main && tips[main.branch ?? main.folder]),
    );
    const rank = ({ tip }: { tip: string }): number =>
      heads.has(tip) ? Infinity : (tipMade.get(tip) ?? Number.MAX_VALUE);
    const inOrder = [...places.values()].sort((a, b) => (rank(a) < rank(b) ? 1 : rank(a) > rank(b) ? -1 : 0));
    for (const { on, store } of inOrder.slice(SECOND_LOOKS)) later.add(`${store.path} ${on}`);
    const seen = new Set(known);
    for (const { tip, on, store } of inOrder.slice(0, SECOND_LOOKS)) {
      if (walks[store.path]?.partly !== undefined) {
        later.add(`${store.path} ${on}`); // the walk has not come to all that is there
        continue;
      }
      const days = daysSince(since);
      const ignore = momentumIgnoreGlobs();
      const again = await newestCommits(store.cwd, tip, days, seen, ignore, answers, signal);
      if (signal.aborted) return null;
      walked.push(
        again
          .filter(({ made }) => made >= since)
          .map((commit) => ({ ...commit, store, again: true, on })),
      );
    }
  }

  const madeIn = (sha: string): typeof live =>
    live.filter(({ log }) => {
      const how = log?.moves.get(sha)?.how;
      return how !== undefined && how !== "moved";
    });
  for (const { store, merges } of merged) {
    for (const { sha, at, made, by, parents } of merges) {
      if (madeIn(sha).length === 0) continue; // git wrote it alone, or it was made elsewhere
      const changed = await answers.ask((stop) => filesOfMerge(store.cwd, sha, parents, stop));
      const files = (changed ?? []).map((path) => ({ path, added: 0 }));
      walked.push([{ sha, at, made, by, files, tip: "", store, merge: true }]);
    }
  }

  // Whoever moves HEAD in one of the folders works on this machine.
  const people = new Set(live.flatMap(({ log }) => [...(log?.by ?? [])]));
  const fetched = new Set<string>();
  /** Folder to the commits its HEAD has. Git does not move HEAD over a file with edits that
   *  are not committed, so what is edited in another folder was not for them. */
  const reached = new Map<string, Set<string>>();
  for (const commits of walked) {
    const unknown = commits.filter(({ sha, again }) => !again && madeIn(sha).length === 0);
    if (unknown.length === 0) continue;
    const { store } = unknown[0]!;
    const tips = tipsOf.get(store) ?? {};
    for (const sha of await fetchedIn(store, unknown, tips, answers)) fetched.add(sha);
    const days = daysSince(Math.min(...unknown.map(({ made }) => made)));
    for (const { folder, head } of store.folders) {
      const base = `${unknown[0]!.sha}^`; // which the first commit there is has not
      const nodes =
        (await answers.ask((stop) => listCommits(store.cwd, base, head, days, stop))) ??
        (await answers.ask((stop) => listCommits(store.cwd, null, head, days, stop)));
      reached.set(folder, new Set(nodes?.map(({ sha }) => sha)));
    }
  }
  if (signal.aborted) return null;
  const madeTimes = new Map<string, number>();
  /** The log of a worktree that is gone went with it, and then the commit itself says when. */
  const madeAt = async (cwd: string, sha: string): Promise<number> => {
    const known = madeTimes.get(sha);
    if (known !== undefined) return known;
    let at = Math.max(0, ...live.map(({ log }) => log?.moves.get(sha)?.at ?? 0));
    // Another clone can have it.
    for (const folder of new Set([cwd, ...found.stores.map((store) => store.cwd)])) {
      if (at > 0) break;
      const nodes = await answers.ask((stop) => listCommits(folder, null, `${sha}^!`, null, stop));
      at = nodes?.[0]?.made ?? 0;
    }
    madeTimes.set(sha, at);
    return at;
  };
  const heirs = new Heirs(credited, walked.flat(), found.stores.map(({ cwd }) => cwd), answers);
  // A file can have been renamed on a branch before that was squashed.
  for (const [{ cwd }, nodes] of newlyGone.length > 0 ? droppedIn : []) {
    heirs.noteRenames(await renamesIn(cwd, nodes, momentumIgnoreGlobs(), answers, signal));
  }
  if (signal.aborted) return null;
  // What takes the place of these can come in a later sweep.
  for (const commit of newlyGone) Object.assign(commit, heirs.renamesOf(Object.keys(commit.files)));
  const commits: LandedCommit[] = [];
  const leavesLines = ({ sha, again }: LandedCommit): boolean =>
    again === true && credited[sha]?.left !== undefined;
  for (const { store, made, by, tip, on, ...commit } of mergeByTime(walked)) {
    if (signal.aborted) return null;
    const has = credited[commit.sha];
    let again = commit.again === true;
    let isBack = false;
    const isKnown = has !== undefined && recalled !== null && !again;
    if (has !== undefined && !again && !isKnown) {
      // A branch can have it again, and then it may never have been in a record.
      if (tip === null || !has.gone) continue;
      delete has.gone;
      again = true;
      isBack = true;
    }
    const makers = madeIn(commit.sha);
    const maker = makers[0]?.log?.moves.get(commit.sha);
    const isFresh = maker?.how === "made";
    const isAmended = maker?.how === "amended";
    const amended = isAmended ? amendedFrom(maker, makers[0]!.log!) : [];
    // One that is back since its amend was undone is read as if it were made of that. One that
    // was on a branch all the time has not taken anything back.
    const undone = commit.again
      ? []
      : heirs.goneAt(commit.at).filter((sha) =>
          makers.some(({ log }) => log !== null && amendedFrom(log.moves.get(sha), log).includes(commit.sha)),
        );
    const settled = new Map<string, number>();
    let same = commit.files.map(({ path }) => path);
    for (const [index, sha] of amended.entries()) {
      if (same.length === 0) break;
      const changed = await heirs.changedFiles(store.cwd, sha, amended[index - 1] ?? commit.sha);
      same = same.filter((path) => changed?.has(path) === false);
      const before = makers[0]!.log!.moves.get(sha)?.at ?? commit.at;
      for (const path of same) settled.set(path, before);
    }
    const before = maker === undefined || again
      ? []
      : amended.length > 0 ? amended.slice(0, 1) : takenBack(maker.from, makers[0]!.log!);
    const theirs = [...before, ...amended].map((sha) => credited[sha]?.files ?? {});
    const hasHolder = (path: string): boolean => theirs.some((files) => Object.hasOwn(files, path));
    const kept =
      before.length === 0 ? null : await heirs.keptFrom(store.cwd, commit, before, hasHolder, signal);
    const insteadOf = commit.merge || isKnown
      ? null
      : await heirs.takenOver(store.cwd, commit, isAmended ? amended : undone, isFresh, signal);
    if (signal.aborted) return null;
    if (commit.again && insteadOf === null && (has === undefined || !canHaveMore(has))) continue;
    const newest = tip === null ? undefined : (tipsOf.get(store)?.[tip] ?? tip);
    const copyOf =
      newest === undefined || commit.merge || isKnown
        ? new Map<string, CopiedFile>()
        : await heirs.copiedFrom(store.cwd, commit, made, newest, amended, signal);
    const ofSameTime = Object.keys(credited).filter((sha) => sha !== commit.sha && credited[sha]!.at === commit.at);
    const beside = newest === undefined ? null : await heirs.onBranch(store.cwd, newest, ofSameTime);
    if (signal.aborted) return null;
    if (tip === null && !isKnown) heirs.add(commit);

    // What no folder has in its log was made in one that keeps none, or in one that is gone, or
    // by a tool that does not write there, unless it came from a remote.
    const isOurs = people.size === 0 || people.has(by);
    const isInDoubt =
      isOurs && makers.length === 0 && !isKnown && !fetched.has(commit.sha) && made <= unread;
    let having = live.filter(({ folder }) => reached.get(folder)?.has(commit.sha));
    if (having.length === 0 && makers.length === 0 && !again && !fetched.has(commit.sha)) {
      // With one folder that keeps no log, it was made there, and the folder has left its branch.
      having = live.length === 1 && live[0]!.log === null ? live : [];
    }
    const candidates =
      makers.length > 0 ? makers : having.filter(({ log }) => log === null || log.since > made);
    const otherwise =
      makers.length > 0 || !isOurs || isInDoubt || fetched.has(commit.sha)
        ? []
        : having.filter((folder) => !candidates.includes(folder));
    // A folder that is newer than the commit has the path of one that is gone.
    const formerly = live.filter(({ log }) => log?.since === 0 && log.began > made);
    commits.push({
      ...commit,
      folders: [
        ...candidates.map(({ folder }) => folder),
        ...(makers.length === 0 && isOurs && !isInDoubt
          ? [...formerly.map(({ folder }) => folder), ...found.gone, ...found.away]
          : []),
      ],
      otherwise: otherwise.map(({ folder }) => folder),
      until: isFresh || isAmended ? made : commit.at,
      ...(maker?.stopped ? { stoppedUntil: made } : {}),
      ...(settled.size > 0 ? { settled } : {}),
      ...(copyOf.size > 0 ? { copyOf } : {}),
      ...(beside === null || beside.size === 0 ? {} : { beside }),
      ...(isFresh || isAmended ? { fresh: true } : {}),
      ...(amended.length > 0 ? { amendedFrom: amended } : {}),
      ...(kept === null || kept.size === 0
        ? {}
        : { onTopOf: { shas: before, made: await madeAt(store.cwd, before[0]!), kept } }),
      ...(again ? { again } : {}),
      ...(isKnown ? { known: true } : {}),
      ...(isBack ? { back: true } : {}),
      ...(insteadOf === null
        ? {}
        : { insteadOf: await noteNewer(insteadOf, made, (sha) => madeAt(store.cwd, sha)) }),
      ...(tip === null ? { abandoned: true, ...heirs.renamesOf(commit.files.map(({ path }) => path)) } : {}),
      toplevel: store.cwd,
      branch: shortName(on ?? tip ?? ""),
    });
  }
  if (heirs.isCut) {
    console.error("[seorak/collector] an amend renamed more files than are looked at; the rest has no credit");
  }
  // What was made in place of a commit has its lines before the one that left them to it.
  commits.sort((a, b) => Number(leavesLines(a)) - Number(leavesLines(b)));
  const fileIds = await identifyFiles(commits, new Set(found.away), signal);
  if (fileIds === null) return null;
  if (later.size > 0) notLooked.set(repoId, { since, places: later });
  else notLooked.delete(repoId);
  if (isWhole) unreadSince.delete(repoId);
  return {
    commits,
    fileIds,
    next: { cursorSha, walks, folders, credited, gone, looks: prior?.looks ?? {} },
    emptied,
    toplevel: entry.toplevel,
    looksBefore: prior?.looks ?? {},
    live: live.map(({ folder }) => folder),
    branch: shortName(found.stores[0]!.folders[0]?.branch ?? ""),
    unreadable,
  };
}

/** Which of the files in `old` are of commits that were made after `made`. */
async function noteNewer(
  old: Map<string, OldFile[]>,
  made: number,
  madeAt: (sha: string) => Promise<number>,
): Promise<Map<string, OldFile[]>> {
  const noted = new Map<string, OldFile[]>();
  for (const [path, files] of old) {
    const each: OldFile[] = [];
    for (const file of files) {
      each.push((await madeAt(file.sha)) > made ? { ...file, newer: true } : file);
    }
    noted.set(path, each);
  }
  return noted;
}

/** When HEAD was last moved in a folder of the store. */
function newestEntry({ folders }: Store): { loggedAt: number; logged: string[] } {
  const moves = folders.flatMap(({ log }) => [...(log?.moves ?? [])]);
  const loggedAt = moves.reduce((newest, [, { at }]) => Math.max(newest, at), 0);
  return { loggedAt, logged: moves.flatMap(([sha, { at }]) => (at === loggedAt ? [sha] : [])) };
}

/** In how many places one sweep takes a second look for who has the lines of a commit that is
 *  gone. The next sweep goes on with the others. */
const SECOND_LOOKS = 100;

/** Repository to the places that are left for that, and how far back to look there. In memory
 *  only: after a restart the lines stay with the commit that is gone. */
const notLooked = new Map<string, { since: number; places: Set<string> }>();

/** How many of the branches that were fetched one sweep looks through, the newest first. */
const FETCHED_CAP = 20;

/** Which of `commits` are on a branch that was fetched. `tips` are the local ones. */
async function fetchedIn(
  { cwd }: Store,
  commits: WalkedCommit[],
  tips: Record<string, string>,
  answers: GitAnswers,
): Promise<Set<string>> {
  const missing = new Set(commits.map(({ sha }) => sha));
  const found = new Set<string>();
  const oldest = Math.min(...commits.map(({ made }) => made));
  const here = new Set(commits.flatMap(({ tip }) => (tip === null ? [] : (tips[tip] ?? []))));
  const base = `${commits[0]!.sha}^`; // which the first commit there is has not
  const days = daysSince(oldest);
  const remote = await answers.ask((stop) => listBranches(cwd, "refs/remotes", stop));
  // Rather no credit than that of a commit from another machine.
  if (remote === null) return missing;
  const branches = remote
    // One with an old date can be on top. After a pull a local branch is there as well.
    .map((branch) => ({ ...branch, made: here.has(branch.tip) ? Infinity : branch.made }))
    .filter(({ made }) => made >= oldest)
    .sort((a, b) => b.made - a.made);
  for (const tip of [...new Set(branches.map((each) => each.tip))].slice(0, FETCHED_CAP)) {
    if (missing.size === 0) break;
    const listed =
      (await answers.ask((stop) => listCommits(cwd, base, tip, days, stop))) ??
      (await answers.ask((stop) => listCommits(cwd, null, tip, days, stop)));
    for (const { sha } of listed ?? []) {
      if (missing.delete(sha)) found.add(sha);
    }
  }
  return found;
}

/** How many files are looked up on the disk before the event loop gets its turn. */
const FILES_PER_TURN = 200;

/** What the ledger knows the files of `commits` by, in each folder their edits can be in. Null
 *  once `signal` is aborted. */
async function identifyFiles(
  commits: LandedCommit[],
  away: Set<string>,
  signal: AbortSignal,
): Promise<Map<string, string> | null> {
  const fileIds = new Map<string, string>();
  for (const { files, folders, otherwise = [] } of commits) {
    for (const folder of [...folders, ...otherwise]) {
      for (const name of files.flatMap(({ path, from }) => (from ? [from, path] : [path]))) {
        const path = `${folder}/${name}`;
        if (fileIds.has(path)) continue;
        if (fileIds.size % FILES_PER_TURN === FILES_PER_TURN - 1) await nextTurn();
        if (signal.aborted) return null;
        fileIds.set(path, away.has(folder) ? fileIdOf(path) : fileIdentityForPath(path, false).fileId);
      }
    }
  }
  return fileIds;
}

/** How many commits that were made and abandoned one sweep looks at. */
const ABANDONED_CAP = 100;

/** What was committed in the folders of a store since `since`, whether a branch has it or not,
 *  without those of `known`, which are from that second and were walked.
 *  A commit can be amended or squashed before any sweep has seen it. */
function abandonedIn({ folders }: Store, since: number, known: string[] = []): string[] {
  return folders
    .flatMap(({ log }) => [...(log?.moves ?? [])])
    .filter(([sha, { how, at }]) => (how === "made" || how === "amended") && at >= since && !(at === since && known.includes(sha)))
    .slice(-ABANDONED_CAP)
    .map(([sha]) => sha);
}

/** How many tips that git refuses to look at are asked for again, the latest. */
const REFUSED_KEPT = 5;

/**
 * The commits that a branch had in the last sweep and has not now, and the `refused` tips from
 * then of which git did not say it. Also those of `counted`, the commits with credit, that git has
 * cleaned up with such a tip. Null when git knows none of the tips from then, nor of `counted`.
 */
async function droppedFrom(
  { cwd }: Store,
  before: Record<string, string>,
  tips: Record<string, string>,
  counted: CommitNode[],
  answers: GitAnswers,
): Promise<{ dropped: CommitNode[]; refused: Record<string, string> } | null> {
  const dropped: CommitNode[] = [];
  const refused: Record<string, string> = {};
  const [first] = Object.values(tips);
  const current = new Set(Object.values(tips));
  let isKnown = Object.keys(before).length === 0;
  let isCleaned = false;
  const has = (sha: string): Promise<boolean | null> =>
    answers.ask((stop) => hasObject(cwd, `${sha}^{commit}`, stop));
  // A git that refuses everything says no as well, also of what is certainly there.
  const isThere = async (sha: string): Promise<boolean> =>
    (await has(sha)) !== false || first === undefined || (await has(first)) !== true;
  for (const [name, old] of Object.entries(before)) {
    if (current.has(old)) {
      isKnown = true;
      continue;
    }
    const base = tips[name] ?? first ?? null;
    const { missed } = answers;
    const lost = await answers.ask((stop) =>
      listCommits(cwd, base, old, LEDGER_RETENTION_DAYS, stop),
    );
    if (lost !== null) dropped.push(...lost);
    // Silence is not waited for once more.
    else if (answers.missed === missed) {
      if (!(await isThere(old))) {
        isCleaned = true;
        continue;
      }
      refused[old] = old; // by its own name, as the branch has another one now
    }
    isKnown = true;
  }
  for (const commit of isCleaned ? counted : []) {
    if (await isThere(commit.sha)) isKnown = true;
    else dropped.push(commit);
  }
  // One of which git never says it, as in a damaged store, is not asked for in every sweep.
  for (const old of Object.keys(refused).slice(0, -REFUSED_KEPT)) delete refused[old];
  return isKnown ? { dropped, refused } : null;
}

/** The commits that one was made in place of, the latest first. */
function amendedFrom(move: HeadMove | undefined, log: HeadLog): string[] {
  const shas = new Set<string>();
  for (let at = move; at?.how === "amended" && !shas.has(at.from); at = log.moves.get(at.from)) {
    shas.add(at.from);
  }
  return [...shas];
}

/** How many commits a soft reset can take back for what was in them to be told apart. */
const TAKEN_BACK_CAP = 20;

/** The commits that were on top of `sha` before a reset to it, the latest first. */
function takenBack(sha: string, { moves, resets }: HeadLog): string[] {
  const shas: string[] = [];
  for (let at = resets.get(sha); at !== undefined && at !== sha; at = moves.get(at)?.from) {
    if (shas.length === TAKEN_BACK_CAP || shas.includes(at)) return shas;
    shas.push(at);
  }
  return shas;
}

/** Several lists that are each in order as one, by when each commit was made. */
function mergeByTime<T extends { sha: string; made: number; tip: string | null }>(lists: T[][]): T[] {
  const merged = new Map<string, T>();
  const at = lists.map(() => 0);
  while (true) {
    let next = -1;
    for (const [index, list] of lists.entries()) {
      const commit = list[at[index]!];
      if (commit !== undefined && (next < 0 || commit.made < lists[next]![at[next]!]!.made)) {
        next = index;
      }
    }
    if (next < 0) return [...merged.values()];
    const commit = lists[next]![at[next]!]!;
    at[next]! += 1;
    const known = merged.get(commit.sha);
    // One clone can have given up what is on a branch of another.
    if (known === undefined || (known.tip === null && commit.tip !== null)) merged.set(commit.sha, commit);
  }
}

/** Another folder that has the repo, for when the registered one is gone: a worktree is
 *  removed when its work is done, and the repo goes on without it. Or for when that one has
 *  another repo now, and then none that shares its store. Throws `NoAnswer` when none is known
 *  and git or the drive was silent about one of them, also once `stop` is aborted. */
export async function otherFolder(
  repoId: string,
  saved: RepoWatchState | undefined,
  stop: AbortSignal,
  store?: string,
): Promise<LocatedRepo | null> {
  const main = Object.keys(saved === undefined ? {} : readRepoState(saved).walks).map(dirname);
  let isSilent = false;
  for (const folder of new Set([...knownFolders(repoId), ...main])) {
    if (!(await folderAnswers(folder))) {
      isSilent = true;
      continue;
    }
    if (repoIsGone(folder)) continue;
    if (store !== undefined && gitFolders(folder)?.shared === store) continue;
    const { result: located, isWhole } = await awaitSteps(watchSteps(locateRepo(folder, stop)));
    // A folder can have the id by its path alone, from another repository that was there.
    if (isWhole && located?.repoId === repoId) return located;
    isSilent ||= !isWhole;
  }
  if (isSilent) throw new NoAnswer("git did not say what another folder has");
  return null;
}

/** The state of a repo in which nothing landed is written again after so long, for `seenAt`. */
const SEEN_WITHIN_MS = MS_PER_DAY;

/** Whether the state of a repo says already what a walk that found no commit would add to it. */
function isUnchanged(saved: unknown, { commits, next, live }: LandedCommits, nowMs: number): boolean {
  if (commits.length > 0 || !isRecord(saved) || !isRecord(saved.folders)) return false;
  if (!isRecord(saved.credited) || !isTime(saved.seenAt)) return false;
  const { folders } = saved;
  if (live.some((folder) => !Object.hasOwn(folders, folder))) return false;
  const marksOf = (credited: Record<string, unknown>): string[] =>
    Object.keys(credited).filter((sha) => (credited[sha] as Partial<CreditedCommit> | null)?.gone);
  return (
    Math.abs(nowMs - saved.seenAt) < SEEN_WITHIN_MS &&
    saved.cursorSha === next.cursorSha &&
    isDeepStrictEqual(saved.walks, next.walks) &&
    isDeepStrictEqual(saved.gone, next.gone) &&
    isDeepStrictEqual(saved.looks ?? {}, next.looks) &&
    isDeepStrictEqual(marksOf(saved.credited), marksOf(next.credited))
  );
}

/**
 * Credit what landed in one repo to the sessions whose edits are in it, and move the
 * repo's cursor in `state` past it. What those sessions are owed is added to `state` in the
 * same step, so that whoever saves it saves both. Returns null when nothing landed.
 */
export function creditCommits(
  state: CommitWatchState,
  repoId: string,
  entry: RepoRegistryEntry,
  landed: LandedCommits,
  ledger: FileTouchLedger,
  nowMs: number,
): RepoAttribution | null {
  const { commits, fileIds, next, emptied, looksBefore, live, toplevel, branch } = landed;
  if (isUnchanged(state.repos[repoId], landed, nowMs)) return null;
  const walk: AttributionWalk = attributeCommits(commits, {
    ledger,
    // A touch older than the ledger's horizon cannot exist, so this is the natural floor
    // for any file whose previous commit we do not know.
    windowFloorMs: nowMs - LEDGER_RETENTION_DAYS * MS_PER_DAY,
    fileIdOf: (path) => fileIds.get(path)!,
    reportedAfterMs: survivalAgeDays() * MS_PER_DAY,
    folders: next.folders,
    credited: next.credited,
    emptied,
    looks: looksBefore,
  });

  const credited: RepoAttribution = {
    repoId,
    repoLabel: entry.repoLabel,
    toplevel,
    branch,
    sessions: groupBySession(walk),
    coverage: walk.coverage,
    commitsWalked: commits.filter(({ merge, again, known }) => !merge && !again && !known).length,
  };
  // One entry for each session, in the order its work landed, however long it has to wait.
  const owed = new Map(state.owed.map((pending) => [pending.sessionId, pending]));
  const owe = (pending: AttributionPending): void => {
    owed.set(pending.sessionId, mergePending(owed.get(pending.sessionId) ?? null, pending));
  };
  for (const [sessionId, replaced] of Object.entries(walk.replaced)) {
    const agent = ledger.agents[sessionId] ?? "";
    owe({
      ...pendingFromAttribution(credited, {
        sessionId,
        agent: agent as AgentId,
        commits: [],
        linesAuthored: 0,
        lastCommitAt: 0,
      }),
      replaced,
    });
  }
  for (const session of credited.sessions) owe(pendingFromAttribution(credited, session));

  // Nothing below can fail, so a repo either has its cursor moved and is owed all of this,
  // or neither. Advance the cursor only over what we actually walked. If the batch hit the
  // per-tick cap, the next tick resumes from here, bounded and never skipped.
  const folders: Record<string, LastCommitAt> = {};
  const lastCommitAt: LastCommitAt = Object.create(null);
  for (const [folder, times] of Object.entries(walk.folders)) {
    const kept = pruneLastCommitAt(times, nowMs);
    if (Object.keys(kept).length > 0 || folder === ANY_FOLDER || live.includes(folder)) folders[folder] = kept;
    for (const [path, at] of Object.entries(kept)) {
      lastCommitAt[path] = Math.max(at, lastCommitAt[path] ?? 0);
    }
  }
  const floor = nowMs - LEDGER_RETENTION_DAYS * MS_PER_DAY;
  state.repos[repoId] = {
    cursorSha: next.cursorSha,
    lastCommitAt,
    walks: next.walks,
    folders,
    gone: next.gone,
    looks: next.looks,
    seenAt: nowMs,
    credited: Object.fromEntries(
      Object.entries(walk.credited).filter(([, { at }]) => at >= floor),
    ),
  };
  state.owed = [...owed.values()];
  return credited.commitsWalked > 0 ? credited : null; // nothing landed; state still refreshed above
}
