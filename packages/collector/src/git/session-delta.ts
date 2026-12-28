/**
 * git/session-delta.ts — the session-bounded git delta (Capture Roadmap item 3):
 * the uncommitted working-tree counts, plus the LOCAL start cursor that lets
 * session end report what landed during the session.
 *
 * PRIVACY: the cursor holds a sha and a branch name, both LOCAL ONLY — the sha is
 * consumed for commit counting and the branch as a git ref at survival-sweep time.
 * Neither ever ships. The event carries COUNTS + enums only.
 */
import type { GitContext } from "@seorak/types";
import { SESSION_ID_SHAPE } from "../adapters/types.ts";
import {
  amendSessionCursor,
  deleteSessionCursor,
  peekSessionCursor,
  peekSessionCursorsWith,
  readStoredSessionCursor,
  writeSessionCursor,
} from "../session-cursors.ts";
import { repoIdentity } from "./identity.ts";
import { momentumIgnoreGlobs } from "./momentum.ts";
import { compileIgnore } from "./numstat.ts";
import { checkoutId } from "../checkout-id.ts";
import type { OpenWork } from "../open-work.ts";
import {
  type Checkout,
  checkoutOf,
  commitsBehind,
  commitShasBetween,
  commitsBetween,
  copiesOf,
  countAbandoned,
  currentBranch,
  type EndedRebase,
  gitContextIfAnswered,
  hasCommit,
  headIn,
  type HeadMoves,
  headSha,
  headsBetween,
  headShaAt,
  openRebase,
  readHeadAt,
  readHeadReflog,
  type Rebase,
  rebaseOpenAt,
  rebasesEnded,
} from "./repo-state.ts";
import { EMPTY_TREE_SHA1, finishSteps, git, type GitSteps, ifGitAnswers } from "./runner.ts";
import { type AnyGuard, contentGuard, pathText, trackedChanges, type ContentGuard, untrackedFiles } from "./work-tree.ts";

export interface UncommittedCounts {
  filesTouched: number;
  linesAdded: number;
  linesDeleted: number;
  generatedLinesExcluded: number;
}

/**
 * Counts of the uncommitted working-tree change at this moment: NET lines over
 * tracked modifications vs HEAD (`git diff --numstat HEAD`) plus a count of
 * untracked files, all behind the SAME lockfile/generated ignore-glob as
 * momentum (generated lines surfaced separately, never folded into the headline).
 * They are of the whole repository, whichever folder of it `cwd` is.
 * Null when cwd is not a repo, and when git could not count: 0 says that nothing is
 * uncommitted. Paths are read for ignore-matching only, never emitted.
 */
export function uncommittedCounts(
  cwd: string,
  ignoreGlobs: string[],
  guard: ContentGuard | null = contentGuard(cwd),
): UncommittedCounts | null {
  return finishSteps(uncommittedSteps(ignoreGlobs, guard));
}

/** `uncommittedCounts` as steps, in the form of its guard. */
export function* uncommittedSteps(
  ignoreGlobs: string[],
  guard: AnyGuard | null,
): GitSteps<UncommittedCounts | null> {
  if (guard === null) return null;
  // Everything is read from the top: elsewhere git lists the untracked files of that folder
  // alone and by a path from there, while the diff is of the whole repository.
  const { toplevel } = guard;
  const isIgnored = compileIgnore(ignoreGlobs);
  const touched = new Set<string>();
  let linesAdded = 0;
  let linesDeleted = 0;
  let generatedLinesExcluded = 0;

  const tracked = yield* trackedChanges(toplevel, guard);
  if (tracked === null) return null;
  for (const change of tracked) {
    if (isIgnored(pathText(change.path))) {
      generatedLinesExcluded += change.added + change.deleted;
      continue;
    }
    touched.add(change.path);
    linesAdded += change.added;
    linesDeleted += change.deleted;
  }

  // Untracked files: counted as touched (no cheap line count), ignore-filtered.
  const untracked = yield* untrackedFiles(guard);
  if (untracked === null) return null;
  for (const path of untracked) {
    if (isIgnored(pathText(path))) continue;
    touched.add(path);
  }

  return { filesTouched: touched.size, linesAdded, linesDeleted, generatedLinesExcluded };
}

export interface SessionStartGit {
  startSha: string | null;
  /** Git did not say where HEAD was. The start has begun all the same, and no end used it up. */
  isHeadOwed?: boolean;
  /** null in a record that only keeps `diffSha`, and when git gave no answer. */
  startGitContext: GitContext | null;
  /** The branch HEAD was on at session start — LOCAL ONLY (a branch name is
   *  content and is NEVER emitted), used at survival-sweep time as the on-branch
   *  tip to measure line-survival against (OUTCOME-ATTRIBUTION ADR-OA1b). null
   *  when HEAD was detached at start, or for a cursor written before this shipped. */
  startBranch?: string | null;
  /** Where the diff begins when that is before this start: at the start of a run that never
   *  ended, or whose end found a shortcut or could not inspect the diff. LOCAL ONLY. */
  diffSha?: string | null;
  /** That earlier commit cannot be told, so the diff of the run cannot be read either. */
  isDiffLost?: boolean;
  /** Git did not answer when it was asked for that commit, so who reads the diff asks again. */
  isDiffShaOwed?: boolean;
  /** The salted id of the repository the commits are of. Absent in an older record. */
  repoId?: string | null;
  /** The newest row of the session when this was recorded. Absent in an older record. */
  storedThrough?: number | null;
  /** The checkout it was recorded in, absent in an older record. LOCAL ONLY. */
  checkout?: Checkout | null;
  /** The last edit that the session made in it, where it went there without a start. */
  editedAt?: string | undefined;
  /** The session was in another checkout before, and its last receipt is about that one. */
  hasMoved?: boolean;
  /** The diffs that the session left open in other checkouts, for when it goes back. */
  openElsewhere?: OpenCheckout[];
  /** The last two times that git was asked in vain about another checkout, by the id of that. */
  askedInVain?: Record<string, string[]>;
  /** The checkouts of other repositories that the session made edits in, by their ids. */
  strangers?: string[];
  /** Why the end that left the diff open did not inspect it, where it knew that. The files can
   *  have changed since. */
  diffUnread?: string | null;
  /** The receipt of that end, by its event id. */
  receiptId?: string | null;
  /** The rebase that stood open here at this start. */
  rebase?: Rebase | null;
  /** The starts before this one that no end has used up, and the commits made from each. */
  uncounted?: UncountedStart[];
}

/** Where the diff begins in one checkout. null when nobody can tell. LOCAL ONLY. */
export interface OpenCheckout {
  checkout: Checkout;
  diffSha: string | null;
  /** Git did not answer, as in `isDiffShaOwed`. */
  isOwed?: boolean;
  /** The last edit that the session made there, where it went there without a start. */
  editedAt?: string | undefined;
}

/** The time of a start tells its delta from every other, should its end still be running. The
 *  commits are named, because the next start can come upon them again. LOCAL ONLY. */
export interface UncountedStart {
  recordedAtMs: number;
  /** The last call of its run, epoch ms, from when on somebody else can have moved HEAD. */
  until?: number;
  repoId: string | null;
  startSha: string;
  commits: string[];
  /** Those that its run made while a rebase stood open. No branch has them before it went through,
   *  and none ever when it was given up. */
  atStop?: string[];
  /** That rebase went through with them. */
  isLanded?: boolean;
  /** The commits of the starts before this one that its run left behind. */
  left?: string[];
  /** The rebase that stood open at this start. What it copies was there before. */
  rebase?: Rebase;
  /** Git has not said yet what was committed: the checkout, and the last call of the run. */
  owed?: { checkout: Checkout | null; lastAt: string };
}

/** A start as it was read back. `recordedAtMs` tells it from every other start of the session. */
export interface RecordedSessionStart extends SessionStartGit {
  recordedAtMs: number;
}

/** Remember the start HEAD + git context + branch for `sessionId` in a LOCAL cursor
 *  (the sha + branch never ship). `work` is what no receipt has closed yet, and the diff goes
 *  on from where that began. Best-effort: a write failure just means the end
 *  delta has no start reference (honest-empty), never a throw. */
export function writeSessionStartGit(
  sessionId: string,
  cwd: string,
  repoId: string | null = null,
  work: OpenWork | null = null,
): void {
  try {
    const head = ifGitAnswers(() => ({ sha: headSha(cwd) }));
    const startSha = head?.sha ?? null;
    const before = readSessionStartGit(sessionId);
    const checkout = checkoutOf(cwd);
    const left = leftOpenIn(before, checkout);
    const hasMoved = isElsewhere(before, checkout);
    const asked = ifGitAnswers(() => ({
      sha:
        hasMoved && left === undefined
          ? shaWhereWorkBegan(cwd, before, work, startSha)
          : diffBaseOf(cwd, repoId, before, work, startSha).sha,
    }));
    const open = asked?.sha ?? null;
    const isDiffLost =
      asked !== null && open === null && (left !== undefined || work?.hasEdits === true);
    const openElsewhere = diffsLeftOpen(before, checkout, work?.closings ?? []);
    const uncounted = uncountedStarts(cwd, checkout, repoId, startSha, before, work);
    // A folder outside any repository says nothing of where the commit is from.
    const recordedRepoId = repoId ?? before?.repoId ?? null;
    const isUnread =
      !hasMoved && left === undefined && before !== null && isWordOfReceipt(before, work?.lastReceipt);
    const rebase = checkout && openRebase(checkout.path);
    const record: SessionStartGit = {
      startSha,
      ...(head === null ? { isHeadOwed: true } : {}),
      startGitContext: gitContextIfAnswered(cwd),
      startBranch: currentBranch(cwd),
      ...(recordedRepoId === null ? {} : { repoId: recordedRepoId }),
      ...(work === null ? {} : { storedThrough: work.storedThrough, checkout }),
      ...(open !== null && open !== startSha ? { diffSha: open } : {}),
      ...(isDiffLost ? { isDiffLost } : {}),
      ...(asked === null ? { isDiffShaOwed: true } : {}),
      ...(hasMoved || before?.hasMoved ? { hasMoved: true } : {}),
      ...(isUnread ? { diffUnread: before.diffUnread, receiptId: before.receiptId } : {}),
      ...(rebase === null ? {} : { rebase }),
      ...(openElsewhere.length === 0 ? {} : { openElsewhere }),
      ...(uncounted.length === 0 ? {} : { uncounted }),
    };
    writeSessionCursor("git", sessionId, JSON.stringify(record));
  } catch {
    // best-effort; absent cursor → uncommitted-only delta at end.
  }
}

/**
 * An edit of the session names `cwd`. Where that is another checkout of the repository than the
 * start is of, as a worktree that the agent entered, the run has a diff open there too, from
 * where its work began. The start stays as it is. Best-effort, as `writeSessionStartGit`.
 */
export function noteCheckoutOfEdit(
  sessionId: string,
  cwd: string,
  editedAt: string,
  workIn: (repoId: string) => OpenWork | null,
): void {
  try {
    const stored = peekSessionCursor("git", sessionId);
    const start = stored === null ? null : parseStart(stored.value);
    if (!start?.checkout || !start.repoId) return;
    const here = checkoutOf(cwd);
    if (here === null || isNoted(start, here.id)) return;
    const asked = ifGitAnswers(() => ({ repoId: repoIdentity(cwd)?.repoId }));
    if (!asked?.repoId) return noteAskedInVain(sessionId, here.id, editedAt);
    if (asked.repoId !== start.repoId) {
      return amendStart(sessionId, stored!.updatedAtMs, here.id, ({ strangers = [] }) => ({
        strangers: [...strangers, here.id].slice(-MAX_OPEN_ELSEWHERE),
      }));
    }
    const work = workIn(start.repoId);
    const began = ifGitAnswers(() => ({ sha: shaWhereWorkBegan(cwd, start, work) }));
    if (began === null) return noteAskedInVain(sessionId, here.id, editedAt);
    amendStart(sessionId, stored!.updatedAtMs, here.id, ({ openElsewhere = [] }) => ({
      openElsewhere: [...openElsewhere, { checkout: here, diffSha: began.sha, editedAt }].slice(-MAX_OPEN_ELSEWHERE),
    }));
  } catch {
    // The run is then on record in the folder of its start alone.
  }
}

/** The next edit asks again, and after a second silence one some minutes later (`isOnRecord`). */
function noteAskedInVain(sessionId: string, id: string, at: string): void {
  const stored = peekSessionCursor("git", sessionId);
  if (stored === null) return;
  const start = JSON.parse(stored.value) as Partial<SessionStartGit>;
  const askedInVain = { ...start.askedInVain, [id]: [...(start.askedInVain?.[id] ?? []), at].slice(-2) };
  amendSessionCursor("git", sessionId, stored.value, JSON.stringify({ ...start, askedInVain }));
}

const isNoted = ({ checkout, openElsewhere = [], strangers = [] }: Partial<SessionStartGit>, id: string): boolean =>
  checkout?.id === id || strangers.includes(id) || openElsewhere.some((open) => open.checkout.id === id);

/** Put what `more` makes of it into the record of this one start, unless it holds the checkout with
 *  this id by now. Of the hooks that write at the same time one succeeds in each round. */
function amendStart(
  sessionId: string,
  recordedAtMs: number,
  id: string,
  more: (start: Partial<SessionStartGit>) => Partial<SessionStartGit>,
): void {
  for (let tries = 0; tries < 100; tries++) {
    const stored = peekSessionCursor("git", sessionId);
    if (stored?.updatedAtMs !== recordedAtMs) return;
    const start = JSON.parse(stored.value) as Partial<SessionStartGit>;
    if (isNoted(start, id)) return;
    if (amendSessionCursor("git", sessionId, stored.value, JSON.stringify({ ...start, ...more(start) }))) return;
  }
}

const isElsewhere = (start: SessionStartGit | null, here: Checkout | null): boolean =>
  start?.checkout != null && start.checkout.id !== here?.id;

const leftOpenIn = (
  start: SessionStartGit | null,
  here: Checkout | null,
): OpenCheckout | undefined =>
  isElsewhere(start, here) || start?.checkout == null
    ? start?.openElsewhere?.find(({ checkout }) => checkout.id === here?.id)
    : undefined;

/** Whether a start made this record and no end has used it up. */
export const isOfStart = (record: SessionStartGit): boolean =>
  record.startSha !== null || record.isHeadOwed === true;

/** Whether the end that stored this receipt left its word here. A start takes the word over, and
 *  an end outside any repository then leaves it as it was. */
export const isWordOfReceipt = (record: SessionStartGit, receiptId: string | null = null): boolean =>
  receiptId !== null && record.receiptId === receiptId;

/** The commit that this record says the diff begins at, null when it says none. */
export const diffShaOnRecord = (start: SessionStartGit): string | null =>
  start.isDiffLost || start.isDiffShaOwed ? null : start.diffSha || start.startSha || null;

/** Nobody can tell a checkout that was removed from one that was moved, so the oldest go. */
const MAX_OPEN_ELSEWHERE = 16;

/** The diffs that stay open in other checkouts while the session is here. The one that this
 *  start began is among them, unless a receipt of its repository closed it after the start. */
export function diffsLeftOpen(
  start: SessionStartGit | null,
  here: Checkout | null,
  closings: OpenWork["closings"],
): OpenCheckout[] {
  if (start === null) return [];
  const { checkout } = start;
  const left = (start.openElsewhere ?? []).filter(
    (open) => open.checkout.id !== here?.id && open.checkout.id !== checkout?.id,
  );
  const isClosed = closings.some(
    ({ seq, repoId }) => seq > (start.storedThrough ?? 0) && (!start.repoId || repoId === start.repoId),
  );
  const diffSha = diffShaOnRecord(start);
  const isOwed = start.isDiffShaOwed === true;
  const hasBegun = diffSha !== null || isOwed || start.isDiffLost || start.startGitContext !== null;
  if (checkout && isElsewhere(start, here) && !isClosed && hasBegun) {
    left.push({ checkout, diffSha, editedAt: start.editedAt, ...(isOwed ? { isOwed } : {}) });
  }
  return left.slice(-MAX_OPEN_ELSEWHERE);
}

/** When the session last made an edit in `here`, if it went there without a start. */
export const editedWithoutStartIn = (start: SessionStartGit | null, here: Checkout | null): string | undefined =>
  start?.checkout?.id === here?.id ? start?.editedAt : leftOpenIn(start, here)?.editedAt;

/** The starts that no end has used up, with what the session committed from each. */
function uncountedStarts(
  cwd: string,
  here: Checkout | null,
  repoId: string | null,
  nextSha: string | null,
  before: RecordedSessionStart | null,
  work: OpenWork | null,
): UncountedStart[] {
  if (before === null) return [];
  const earlier = before.uncounted ?? [];
  const { startSha, checkout = null, recordedAtMs, rebase } = before;
  const startedIn = before.repoId ?? null;
  if (!startSha || work === null || work.lastAt === null) return earlier;
  const owed = { checkout, lastAt: work.lastAt };
  const newest = { recordedAtMs, repoId: startedIn, startSha, commits: [], ...(rebase ? { rebase } : {}), owed };
  const starts = measured(cwd, here, repoId, [...earlier, newest]);
  // With HEAD on another commit now, the way back would count what the run had at this start. And
  // its end can have stored the commits of the earlier ones and been killed, so it stays with them.
  const isMoved = startedIn === repoId && startSha !== nextSha;
  const isEmpty = commitsOf(starts).length === 0 && starts.at(-1)?.owed === undefined;
  return earlier.length === 0 && isEmpty && !isMoved ? [] : starts;
}

/** The same starts, and what git says by now of those that it did not answer for. One waits for
 *  those before it, because its run can have left behind what they committed. */
function measured(
  cwd: string,
  here: Checkout | null,
  repoId: string | null,
  starts: UncountedStart[],
): UncountedStart[] {
  let known: UncountedStart[] = [];
  for (const start of starts) {
    const { owed, ...run } = start;
    const earlier = known.filter((each) => each.repoId === start.repoId);
    const found =
      owed === undefined || earlier.some((each) => each.owed !== undefined)
        ? null
        : ifGitAnswers(() => {
            let folder: string | null = null;
            if (owed.checkout === null) folder = start.repoId === repoId ? cwd : null;
            else if (owed.checkout.id === here?.id) folder = cwd;
            else if (checkoutOf(owed.checkout.path)?.id === owed.checkout.id) folder = owed.checkout.path;
            return folder === null ? [...earlier, run] : committedBy(folder, run, owed, earlier);
          });
    const byStart = new Map(found?.map((each) => [each.recordedAtMs, each]));
    known = [...known, start].map((each) => byStart.get(each.recordedAtMs) ?? each);
  }
  return known;
}

/** What a run committed until its last call, behind the `earlier` ones. HEAD can have moved since,
 *  and nobody knows by whom, so it counts to where HEAD was then. */
function committedBy(
  cwd: string,
  run: UncountedStart,
  { checkout, lastAt }: NonNullable<UncountedStart["owed"]>,
  earlier: UncountedStart[],
): UncountedStart[] {
  const until = Date.parse(lastAt);
  const reflog = readHeadReflog(cwd);
  const lastSha = headIn(reflog, until).sha;
  if (lastSha === null || reflog === null || reflog === "no-commit") return [...earlier, run];
  const rebase = run.rebase ?? (checkout === null ? rebaseOpenAt(reflog, run.recordedAtMs) : null);
  const open = rebaseOpenAt(reflog, until);
  // One that the run began puts others in the place of its commits, or is given up. Its branch
  // still has them, and HEAD what was committed at a stop.
  const isBegun = open !== null && !isSameRebase(open, rebase);
  const atSha = isBegun ? open.from : lastSha;
  const { starts, old } = afterRebases(cwd, reflog, earlier, { ...run, rebase }, { until, sha: atSha, open });
  const places = [run.startSha, ...starts.map(({ startSha }) => startSha)];
  const madeAt = (sha: string, onto: string[] = []): string[] =>
    (gainedSince(cwd, [...places, ...onto], sha) ?? []).filter((each) => !old.has(each));
  const commits = open === null || isBegun ? madeAt(atSha) : [];
  const copies = new Set(open && copiesOf(cwd, open, lastSha).copies.values());
  const atStop = open === null ? [] : madeAt(lastSha, [open.onto]).filter((sha) => !copies.has(sha));
  const heads = headsBetween(reflog, run.recordedAtMs, until);
  const isOver = rebase !== null && (isBegun || open === null);
  const left = leftBehind(cwd, starts, run.startSha, isOver ? rebase : null, heads, atSha);
  const found: UncountedStart = {
    ...run,
    until,
    commits,
    ...(atStop.length === 0 ? {} : { atStop }),
    ...(left.length === 0 ? {} : { left }),
    ...(rebase === null ? {} : { rebase }),
  };
  // What was rebased since has other names by now, and the next start can be in another checkout.
  const { head } = reflog;
  const since = { after: until, until: Infinity, sha: head, open: rebaseOpenAt(reflog, Infinity) };
  const next = { startSha: head, recordedAtMs: Infinity, rebase: null };
  return afterRebases(cwd, reflog, [...starts, found], next, since).starts;
}

/** The `starts` before this run by the names that their commits have at `sha`: a rebase that went
 *  through put copies in their place, whoever began or ended it. One that the run began and ended
 *  between two calls is not looked at, because its copies count as commits of the run. `old` is
 *  what a rebase that stood open at a start moved: it was there before. */
function afterRebases(
  cwd: string,
  reflog: HeadMoves,
  starts: UncountedStart[],
  run: { startSha: string; recordedAtMs: number; rebase: Rebase | null },
  { after = 0, until, sha, open }: { after?: number; until: number; sha: string; open: Rebase | null },
): { starts: UncountedStart[]; old: Set<string> } {
  const old = new Set<string>();
  const first = starts[0] ?? run;
  const isOfRun = ({ beganAt, endedAt }: EndedRebase): boolean =>
    starts.some(
      (start) =>
        start.until !== undefined &&
        beganAt >= Math.floor(start.recordedAtMs / 1000) &&
        endedAt <= Math.floor(start.until / 1000),
    );
  const during = { after: first.recordedAtMs, begun: run.recordedAtMs, until };
  const over = rebasesEnded(cwd, reflog, during).filter((rebase) => !isOfRun(rebase));
  const ended = over.filter(({ endedAt }) => endedAt > Math.floor(after / 1000));
  const stood = rebasesOf([...starts, run]);
  // One of another checkout, or of which the log does not say how it went.
  const others = stood.filter((each) => !over.some((one) => isSameRebase(one, each)));
  if (ended.length + others.length === 0) return { starts, old };
  const names = new Map(commitsOf(starts).map((commit) => [commit, [commit]]));
  const landed = new Set<string>();
  for (const rebase of [...ended, ...others.map((each) => ({ ...each, tip: sha }))]) {
    const { copies, atTip } = copiesOf(cwd, rebase, rebase.tip);
    if (stood.some((each) => isSameRebase(each, rebase))) {
      for (const [commit, copy] of copies) old.add(commit).add(copy ?? commit);
    }
    if (isSameRebase(rebase, open)) continue;
    for (const commit of atTip) landed.add(commit);
    // The name that is known can be the one of the copy too.
    const origins = new Map([...copies].map(([commit, copy]) => [copy, commit]));
    for (const all of names.values()) {
      all.push(...all.flatMap((name) => copies.get(name) ?? origins.get(name) ?? []).slice(0, 1));
    }
  }
  // One that was undone since has its commits back, by this run or before it.
  const places = names.size === 0 ? [] : [sha, run.startSha];
  const there = places.map((place) => new Set(commitShasBetween(cwd, first.startSha, place)));
  const nameOf = (commit: string): string => {
    const all = names.get(commit) ?? [commit];
    return there.flatMap((shas) => all.find((name) => shas.has(name)) ?? [])[0] ?? all.at(-1)!;
  };
  const renamed = starts.map(({ commits, atStop, left, ...start }) => ({
    ...start,
    commits: commits.map(nameOf),
    ...(atStop === undefined ? {} : { atStop: atStop.map(nameOf) }),
    ...(atStop?.some((commit) => landed.has(commit)) ? { isLanded: true } : {}),
    ...(left === undefined ? {} : { left: left.map(nameOf) }),
  }));
  return { starts: renamed, old };
}

const isSameRebase = (one: Rebase, other: Rebase | null): boolean =>
  one.from === other?.from && one.onto === other.onto;

/** The commits at `sha` that the run had at none of its `starts`, or null as for `commitsBetween`
 *  when git does not know the first of them. */
function gainedSince(cwd: string, starts: string[], sha: string): string[] | null {
  const [newest, ...others] = new Set(starts);
  let gained = newest === undefined ? null : commitShasBetween(cwd, newest, sha);
  for (const start of others) {
    if (gained === null || gained.length === 0) break;
    const since = commitShasBetween(cwd, start, sha);
    const known = since === null ? null : new Set(since);
    if (known !== null) gained = gained.filter((each) => known.has(each));
  }
  return gained;
}

/** Which commits of the `earlier` starts a run had on HEAD, at `startSha` or at one of the `heads`
 *  after it, and has not at `endSha`. An amend, a rebase or a reset leaves one behind, and so does
 *  a step to another branch. All of them where git does not say where HEAD was. */
function leftBehind(
  cwd: string,
  earlier: UncountedStart[],
  startSha: string,
  ended: Rebase | null,
  heads: string[] | null,
  endSha: string,
): string[] {
  const open = new Set(commitsOf(earlier));
  if (open.size === 0) return [];
  if (heads === null) return [...open];
  // No log of the run says where a rebase began that it only went on with and `ended`.
  const places = [startSha, ...(ended === null ? [] : [ended.from]), ...heads];
  return commitsBehind(cwd, open, places, endSha) ?? [...open];
}

const commitsOf = (starts: UncountedStart[]): string[] =>
  starts.flatMap(({ commits, atStop = [] }) => [...commits, ...atStop]);

/** Each once, also where one stood open at several starts. */
const rebasesOf = (starts: { rebase?: Rebase | null }[]): Rebase[] =>
  starts
    .flatMap(({ rebase }) => rebase ?? [])
    .filter((rebase, index, all) => all.findIndex((each) => isSameRebase(each, rebase)) === index);

/** The starts whose commits this delta has to hold. One names one repository alone. */
export const uncountedIn = (start: SessionStartGit, repoId: string | null): UncountedStart[] =>
  (start.uncounted ?? []).filter((earlier) => earlier.repoId === repoId);

/** How many commits the run made since this start, `landed`, and since the earlier ones that no
 *  end has used up, each of them once. Null when git does not say which of them are the same, and
 *  while a rebase stands open: which of them it keeps is known once it is over. */
export function commitsWithEarlier(
  cwd: string,
  start: RecordedSessionStart,
  repoId: string | null,
  landed: number,
): number | null {
  const uncounted = uncountedIn(start, repoId);
  if (uncounted.length === 0) return landed;
  return ifGitAnswers(() => {
    const { startSha, checkout, recordedAtMs } = start;
    const here = checkoutOf(cwd);
    const endSha = headSha(cwd);
    if (!startSha || endSha === null || (here !== null && openRebase(here.path) !== null)) return null;
    const known = measured(cwd, here, repoId, uncounted);
    if (known.some(({ owed }) => owed !== undefined)) return null;
    const reflog = readHeadReflog(cwd);
    const rebase = start.rebase ?? (checkout ? null : rebaseOpenAt(reflog, recordedAtMs));
    const now = { until: Infinity, sha: endSha, open: null };
    const { starts, old } = afterRebases(cwd, reflog, known, { startSha, recordedAtMs, rebase }, now);
    const gained = gainedSince(cwd, [startSha, ...starts.map((each) => each.startSha)], endSha);
    if (gained === null) return null;
    const made = new Set(gained.filter((sha) => !old.has(sha)));
    const others = new Set(commitsOf(starts).filter((sha) => !made.has(sha)));
    const total = made.size + others.size;
    // What the run left behind is gone if no branch has it. An amend or a rebase made the same
    // work a new commit. What it did not leave stays: there somebody else squashed its branch.
    // Only what was made at a stop is gone also when somebody else gave up the rebase.
    const left = new Set(
      starts.flatMap((each) => [...(each.left ?? []), ...(each.isLanded ? [] : (each.atStop ?? []))]),
    );
    const heads = headsBetween(reflog, recordedAtMs, Infinity);
    for (const sha of leftBehind(cwd, starts, startSha, rebase, heads, endSha)) left.add(sha);
    const lines = starts.flatMap(({ commits, atStop = [] }) => [commits, atStop]);
    const abandoned = lines.map((commits) =>
      countAbandoned(cwd, commits.filter((sha) => left.has(sha) && others.delete(sha))),
    );
    return total - abandoned.reduce((sum, count) => sum + count, 0);
  });
}

function parseStart(value: string): SessionStartGit {
  const parsed = JSON.parse(value) as Partial<SessionStartGit>;
  return {
    startSha: typeof parsed.startSha === "string" ? parsed.startSha : null,
    isHeadOwed: parsed.isHeadOwed === true,
    startGitContext: parsed.startGitContext === undefined ? "no-repo" : parsed.startGitContext,
    startBranch: typeof parsed.startBranch === "string" ? parsed.startBranch : null,
    diffSha: typeof parsed.diffSha === "string" ? parsed.diffSha : null,
    isDiffLost: parsed.isDiffLost === true,
    isDiffShaOwed: parsed.isDiffShaOwed === true,
    repoId: typeof parsed.repoId === "string" ? parsed.repoId : null,
    storedThrough: typeof parsed.storedThrough === "number" ? parsed.storedThrough : null,
    checkout: parsed.checkout ?? null,
    editedAt: parsed.editedAt,
    hasMoved: parsed.hasMoved === true,
    openElsewhere: Array.isArray(parsed.openElsewhere) ? parsed.openElsewhere : [],
    uncounted: Array.isArray(parsed.uncounted) ? parsed.uncounted : [],
    diffUnread: typeof parsed.diffUnread === "string" ? parsed.diffUnread : null,
    receiptId: typeof parsed.receiptId === "string" ? parsed.receiptId : null,
    rebase: parsed.rebase ?? null,
  };
}

export function readSessionStartGit(sessionId: string): RecordedSessionStart | null {
  try {
    const stored = readStoredSessionCursor("git", sessionId);
    if (!stored) return null;
    return { ...parseStart(stored.value), recordedAtMs: stored.updatedAtMs };
  } catch {
    return null;
  }
}

/** The same record for one who only reads: asking makes and changes nothing. LOCAL ONLY. */
export function peekSessionStartGit(sessionId: string): RecordedSessionStart | null {
  if (!SESSION_ID_SHAPE.test(sessionId)) return null;
  try {
    const stored = peekSessionCursor("git", sessionId);
    return stored === null ? null : { ...parseStart(stored.value), recordedAtMs: stored.updatedAtMs };
  } catch {
    return null;
  }
}

/** The sessions whose record names this checkout: `begun` are in it, and `leftOpen` left a diff
 *  open in it and are in another one since. `editedAt` is of those that went there without a start. */
export interface SessionsOfCheckout {
  begun: Set<string>;
  leftOpen: Set<string>;
  editedAt: Map<string, string>;
}

export function sessionsOfCheckout(cwd: string | null): SessionsOfCheckout {
  const found: SessionsOfCheckout = { begun: new Set(), leftOpen: new Set(), editedAt: new Map() };
  try {
    const here = cwd === null ? null : checkoutOf(cwd);
    const records = here === null ? [] : peekSessionCursorsWith("git", `"id":${JSON.stringify(here.id)}`);
    for (const { sessionId, value } of records) {
      const start = parseStart(value);
      if (start.checkout?.id === here?.id) found.begun.add(sessionId);
      else if (leftOpenIn(start, here) !== undefined) found.leftOpen.add(sessionId);
      else continue;
      const editedAt = editedWithoutStartIn(start, here);
      if (editedAt !== undefined) found.editedAt.set(sessionId, editedAt);
    }
  } catch {
    // Nobody can tell, and then the repository and the label decide alone.
  }
  return found;
}

/** The sessions that are on record in the checkout with this git folder. */
export function sessionsIn(gitFolder: string): string[] {
  try {
    const id = JSON.stringify(checkoutId(gitFolder));
    return peekSessionCursorsWith("git", `"id":${id}`)
      .filter(({ value }) => JSON.stringify(parseStart(value).checkout?.id) === id)
      .map(({ sessionId }) => sessionId);
  } catch {
    return [];
  }
}

/** Whether the diff that this record begins still goes on in this repository. The id changes
 *  with the first commit, so another one counts only where git says that it has no such commit. */
function isDiffOpenIn(
  cwd: string,
  repoId: string | null,
  start: RecordedSessionStart,
  work: OpenWork | null,
): boolean {
  const sha = start.diffSha || start.startSha;
  const isHere =
    repoId === null ||
    start.repoId === repoId ||
    !sha ||
    sha === EMPTY_TREE_SHA1 ||
    ifGitAnswers(() => hasCommit(cwd, sha)) !== false;
  if (!isHere) return false;
  if (work === null || work.closed === null) return true;
  // By the order of storing, because a clock can step back.
  return start.storedThrough == null
    ? Date.parse(work.closed.at) <= start.recordedAtMs
    : work.closed.seq <= start.storedThrough;
}

/** Where the diff of a run begins, and since when the commits in it can be its own. */
export interface DiffBase {
  sha: string | null;
  since: string | null;
}

/**
 * The commit that the diff of a run begins at: the one on record, unless a receipt closed that
 * diff since or it is of another repository, or else where HEAD was when the open work began.
 * null when neither is known. LOCAL ONLY.
 */
function diffBaseOf(
  cwd: string,
  repoId: string | null,
  start: RecordedSessionStart | null,
  work: OpenWork | null,
  headAtStart: string | null = null,
): DiffBase {
  // A diff that an end left open is older than the work since, and nobody noted from when.
  const kept = (sha: string | null): DiffBase => ({ sha, since: work?.firstAt ?? null });
  if (start?.openElsewhere?.length) {
    const left = leftOpenIn(start, checkoutOf(cwd));
    if (left?.isOwed) return kept(shaWhereWorkBegan(cwd, start, work));
    if (left !== undefined) return kept(left.diffSha);
  }
  const since = work?.begunAt ?? null;
  if (start !== null && isDiffOpenIn(cwd, repoId, start, work)) {
    if (start.isDiffLost) return { sha: null, since };
    const recorded = diffShaOnRecord(start);
    if (recorded) return start.diffSha ? kept(recorded) : { sha: recorded, since };
  }
  return { sha: shaWhereWorkBegan(cwd, start, work, headAtStart), since };
}

/** The same, or null when git did not answer, which is not to say that nobody can tell. */
export const sessionDiffBase = (...of: Parameters<typeof diffBaseOf>): DiffBase | null =>
  ifGitAnswers(() => diffBaseOf(...of));

/** A checkout that was made during the work can hold commits of it from another one. So its
 *  diff begins where the open one of that begins, if git knows the commit here. */
function shaBeforeMade(cwd: string, start: SessionStartGit | null, madeAt: string): string | null {
  if (madeAt === EMPTY_TREE_SHA1) return madeAt;
  if (start === null) return null;
  const own = diffShaOnRecord(start);
  const open = (start.openElsewhere ?? []).map(({ diffSha }) => diffSha);
  if (own || start.isDiffLost || start.isDiffShaOwed) open.unshift(own);
  if (open.length === 0 || open.includes(null)) return null;
  const isKnown = (sha: string | null) =>
    sha === EMPTY_TREE_SHA1 || (sha !== null && hasCommit(cwd, sha));
  return open.find(isKnown) ?? madeAt;
}

function shaWhereWorkBegan(
  cwd: string,
  start: SessionStartGit | null,
  work: OpenWork | null,
  headAtStart: string | null = null,
): string | null {
  if (work?.begunAt == null) return null;
  if (work.isJustBegun && headAtStart !== null) return headAtStart;
  const { sha: begunSha, madeAt } = readHeadAt(cwd, work.begunAt);
  if (madeAt !== null) return shaBeforeMade(cwd, start, madeAt);
  // A call is stored once it is over, and may have moved HEAD itself.
  const isMovedByCall =
    work.beginsWithCall && work.closed !== null && headShaAt(cwd, work.closed.at) !== begunSha;
  return isMovedByCall ? null : begunSha;
}

/** What a record holds as `diffUnread` where the end found git silent, which it need not stay. */
export const GIT_WAS_SILENT = "git_was_silent";

/** Where the diff begins again if a run goes on after its end. */
export type KeptDiff = Pick<
  SessionStartGit,
  "diffSha" | "repoId" | "storedThrough" | "checkout" | "editedAt" | "openElsewhere" | "uncounted" | "diffUnread" | "receiptId" | "hasMoved"
>;

/** Forget this start, and no later one of the same session, but for the diff that is `kept`. */
export function forgetSessionStartGit(
  sessionId: string,
  start: RecordedSessionStart | null,
  kept: KeptDiff | null = null,
): void {
  try {
    if (kept?.diffSha || kept?.diffUnread || kept?.openElsewhere?.length || kept?.uncounted?.length) {
      const record: SessionStartGit = { startSha: null, startGitContext: null, ...kept };
      writeSessionCursor("git", sessionId, JSON.stringify(record), start?.recordedAtMs ?? 0);
    } else if (start !== null) {
      deleteSessionCursor("git", sessionId, start.recordedAtMs);
    }
  } catch {
    // A start left behind gives its delta the id it already has, so nothing counts twice.
  }
}

/** Keep a start that is still to be counted from, with what an end `added` to it. One that was
 *  recorded since is left as it is. */
export function addToStart(
  sessionId: string,
  { recordedAtMs }: RecordedSessionStart,
  added: Pick<SessionStartGit, "diffUnread" | "receiptId" | "hasMoved" | "storedThrough">,
): void {
  try {
    const stored = peekSessionCursor("git", sessionId);
    if (stored?.updatedAtMs !== recordedAtMs) return;
    const amended = JSON.stringify({ ...JSON.parse(stored.value), ...added });
    amendSessionCursor("git", sessionId, stored.value, amended);
  } catch {
    // Without it the receipt reads as one of an end elsewhere.
  }
}

/** The commits of other repositories, which wait for an end there. */
export const uncountedElsewhere = (
  start: SessionStartGit | null,
  countedIn: string | null | undefined,
): UncountedStart[] => (start?.uncounted ?? []).filter(({ repoId }) => repoId !== countedIn);

/** Forget a start to count from, and keep the diff that it begins and what else is to be counted. */
export function forgetSessionStartCount(
  sessionId: string,
  start: RecordedSessionStart,
  countedIn?: string,
): void {
  const { repoId, storedThrough, checkout, openElsewhere, diffUnread = null, receiptId, hasMoved } = start;
  forgetSessionStartGit(sessionId, start, {
    diffSha: diffShaOnRecord(start),
    repoId: repoId ?? null,
    storedThrough: storedThrough ?? null,
    checkout: checkout ?? null,
    openElsewhere: openElsewhere ?? [],
    uncounted: uncountedElsewhere(start, countedIn),
    ...(receiptId ? { diffUnread, receiptId } : {}),
    // The receipts so far are still those of another checkout.
    ...(hasMoved ? { hasMoved } : {}),
  });
}

export interface SessionDeltaCounts {
  gitContext: GitContext;
  startGitContext: GitContext;
  commitsLanded: number | undefined;
  headMoved: boolean;
  filesTouchedUncommitted: number;
  linesAddedUncommitted: number;
  linesDeletedUncommitted: number;
  generatedLinesExcludedUncommitted: number;
}

/**
 * Compute the session-bounded git delta at session end, from the start that was read back.
 * Null when cwd is not a repo (honest-empty gate) or git gave no answer: the event cannot say
 * that a count is unknown, and a session without one reads so. The start then stays on record
 * for the next end. `commitsLanded` is undefined when the start HEAD was unknown or
 * unresolvable, never a fabricated 0. COUNTS + enums only; the start's sha is used for
 * counting and discarded.
 */
export function captureSessionDelta(
  cwd: string,
  start: SessionStartGit | null,
): SessionDeltaCounts | null {
  const guard = contentGuard(cwd);
  const endContext = gitContextIfAnswered(cwd, guard);
  if (endContext === null || endContext === "no-repo") return null;
  const end = ifGitAnswers(() => ({ sha: headSha(cwd) }));
  const uncommitted = uncommittedCounts(cwd, momentumIgnoreGlobs(), guard);
  if (end === null || uncommitted === null) return null;
  const endSha = end.sha;

  let commitsLanded: number | undefined;
  let headMoved = false;
  if (start && start.startSha && endSha) {
    const between = commitsBetween(cwd, start.startSha, endSha);
    commitsLanded = between === null ? undefined : between;
    headMoved = start.startSha !== endSha;
  }

  return {
    gitContext: endContext,
    startGitContext: start?.startGitContext ?? endContext,
    commitsLanded,
    headMoved,
    filesTouchedUncommitted: uncommitted.filesTouched,
    linesAddedUncommitted: uncommitted.linesAdded,
    linesDeletedUncommitted: uncommitted.linesDeleted,
    generatedLinesExcludedUncommitted: uncommitted.generatedLinesExcluded,
  };
}
