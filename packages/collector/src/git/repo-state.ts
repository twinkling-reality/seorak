/**
 * git/repo-state.ts — the repo-state and ref primitives every other git module
 * reads: the honest-empty context gate, the toplevel, HEAD, branch names, and
 * commit counting between two shas.
 *
 * PRIVACY: shas, branch names, and the toplevel path are LOCAL ONLY. A branch name
 * is content and never leaves this machine; a sha is a globally-correlatable
 * fingerprint and is consumed for counting or as a git ref, never emitted. Only
 * `gitContext` (a closed enum) and counts travel.
 */
import { isAbsolute, join } from "node:path";
import type { GitContext } from "@seorak/types";
import { readRegularFile } from "../actions/regular-file.ts";
import { checkoutAbove, checkoutId } from "../checkout-id.ts";
import { gitFolders } from "./folders.ts";
import {
  awaitSteps,
  EMPTY_TREE_SHA1,
  finishSteps,
  git,
  type GitSteps,
  ifGitAnswers,
  ifStepsAnswered,
  exitStatusSteps,
  runGitStatus,
} from "./runner.ts";
import { type AnyGuard, type ContentGuard, contentGuardSteps, workTreeDirty } from "./work-tree.ts";

/**
 * gitContext(cwd) — the honest-empty gate. A single documented precedence:
 *
 *   no-repo > detached > dirty-at-start > no-remote > clean
 *
 * - no-repo:        `git rev-parse --is-inside-work-tree` is not "true" (or fails)
 * - detached:       `git symbolic-ref -q HEAD` fails (HEAD is not on a branch)
 * - dirty-at-start: the work tree has uncommitted changes (git/work-tree.ts)
 * - no-remote:      `git remote` is empty (no configured remote)
 * - clean:          on a branch, no uncommitted changes, has a remote
 *
 * Each step's git read is guarded; a failed read at a non-gating step degrades
 * conservatively rather than throwing. `guard` is for a caller that reads the same
 * work tree again, so that both answers come from one read.
 */
export function gitContext(cwd: string, guard?: ContentGuard | null): GitContext {
  return finishSteps(contextSteps(cwd, { guard }));
}

/** `gitContext` as steps, awaited with `stop`. */
export function* contextSteps(
  cwd: string,
  { guard, stop, statusLimitMs, onUnseen }: {
    guard?: AnyGuard | null | undefined;
    stop?: AbortSignal | undefined;
    /** How long the awaited look for changed files may take. */
    statusLimitMs?: number;
    /** Told when git could not say whether a file has changed. */
    onUnseen?: () => void;
  },
): GitSteps<GitContext> {
  const inside = yield git(cwd, ["rev-parse", "--is-inside-work-tree"], { stop });
  if (inside !== "true") return "no-repo";

  // detached: symbolic-ref fails (non-zero -> null) when HEAD is detached.
  const symRef = yield git(cwd, ["symbolic-ref", "-q", "HEAD"], { stop });
  if (symRef === null) return "detached";

  // dirty-at-start: any uncommitted change. When git cannot say, the enum has no value for
  // that either, and the answer below claims a clean work tree nobody saw.
  const asked = guard === undefined ? yield* contentGuardSteps(cwd, stop) : guard;
  const isDirty = yield* workTreeDirty(cwd, asked, statusLimitMs);
  if (isDirty === null && asked !== null) onUnseen?.();
  if (isDirty === true) return "dirty-at-start";

  // no-remote: empty remote list.
  const remotes = yield git(cwd, ["remote"], { stop });
  return remotes === null || remotes.length === 0 ? "no-remote" : "clean";
}

/** `gitContext`, or null when git gave no answer to one of its questions. */
export function gitContextIfAnswered(cwd: string, guard?: ContentGuard | null): GitContext | null {
  return finishSteps(ifStepsAnswered(contextSteps(cwd, { guard })));
}

/** A large checkout that nobody has read for a while takes git longer than a hook can wait. */
export const STATUS_LIMIT_MS = 30_000;

/** `gitContextIfAnswered` for one who can wait. The look for changed files, which can take git
 *  seconds, has more time here. Also null once `stop` is aborted. */
export function readGitContext(cwd: string, stop: AbortSignal): Promise<GitContext | null> {
  return awaitSteps(ifStepsAnswered(contextSteps(cwd, { stop, statusLimitMs: STATUS_LIMIT_MS })));
}

/** The absolute repo toplevel for `cwd`, or null when not a repo. LOCAL ONLY —
 *  used by the daemon's repo registry as a git `cwd`; never emitted. */
export function repoToplevel(cwd: string): string | null {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  return top && top.length > 0 ? top : null;
}

/** One working tree. The id is of its own git folder, so it is the same one after it was moved,
 *  and another one where a removed one was. LOCAL ONLY. */
export interface Checkout {
  id: string;
  path: string;
}

export function checkoutOf(cwd: string): Checkout | null {
  const asked = ifGitAnswers(() => ({
    found: git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir"]),
  }));
  try {
    // To say "none" where git was silent would be to say that the folder is in no repository.
    if (asked === null) return checkoutAbove(cwd);
    const [path, gitDir] = asked.found?.split("\n") ?? [];
    if (!path || !gitDir) return null;
    return { id: checkoutId(gitDir), path };
  } catch {
    return null;
  }
}

/** The full HEAD sha (40-hex), or null when there is no commit / not a repo. The
 *  sha is used LOCALLY only (cursor + commit counting) and is NEVER emitted. */
export function headSha(cwd: string): string | null {
  const sha = git(cwd, ["rev-parse", "HEAD"]);
  return sha && /^[0-9a-f]{7,40}$/.test(sha) ? sha : null;
}

/** Whether git has this commit here. Also false when git gave no answer. */
export function hasCommit(cwd: string, sha: string): boolean {
  return runGitStatus(cwd, ["cat-file", "-e", `${sha}^{commit}`]) === 0;
}

/** Whether git says that it does not have what a diff begins at, which a slow git does not say. */
export function lacksDiffBase(cwd: string, sha: string): boolean {
  const status = runGitStatus(cwd, ["cat-file", "-e", `${sha}^{tree}`]);
  return status !== null && status !== 0;
}

function* hasNoCommit(cwd: string, stop: AbortSignal | undefined): GitSteps<boolean> {
  const onBranch = yield* exitStatusSteps((onExit) =>
    git(cwd, ["symbolic-ref", "-q", "HEAD"], { stop, onExit }),
  );
  if (onBranch !== 0) return false;
  const commit = yield* exitStatusSteps((onExit) =>
    git(cwd, ["rev-parse", "--quiet", "--verify", "HEAD"], { stop, onExit }),
  );
  return commit === 1;
}

/** The most bytes read from the end of HEAD's reflog, some 1,500 moves. */
const HEAD_REFLOG_BYTES = 256 * 1024;

/** The old and the new HEAD and the second of a reflog line. A name or a mail can hold spaces and digits,
 *  so the second is what stands before a time zone and the message. */
const HEAD_MOVE = /^([0-9a-f]{40}) ([0-9a-f]{40}) .*?> (\d+) [+-]\d{4}(?:\t(.*)|$)/;

/** What git writes as the first move of a checkout: nothing for a linked worktree. */
const MADE_BY = /^(?:$|clone: from |initial pull$)/;

interface HeadReflog {
  head: string;
  /** The newest first. */
  lines: string[];
  /** There are older ones that were not read. */
  isCut: boolean;
  /** The folder that belongs to this checkout alone. */
  ownDir: string;
  /** The folder that holds the branches of all worktrees. */
  sharedDir: string;
}

/** null when git keeps no reflog that says where HEAD is. LOCAL ONLY. */
export type HeadMoves = HeadReflog | "no-commit" | null;

/** HEAD and its reflog. null when that is off, empty or no file, or its newest line is not HEAD. */
export const readHeadReflog = (cwd: string): HeadMoves => finishSteps(headReflogSteps(cwd));

function* headReflogSteps(cwd: string, stop?: AbortSignal): GitSteps<HeadMoves> {
  // A linked worktree has a HEAD and a reflog of its own, in the second folder that this names.
  const found = yield git(cwd, [
    "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir", "HEAD",
  ], { stop });
  const [sharedDir = "", gitDir, head = ""] = found?.split("\n") ?? [];
  if (gitDir === undefined || !isAbsolute(gitDir)) {
    return (yield* hasNoCommit(cwd, stop)) ? "no-commit" : null;
  }
  const reflog = readRegularFile(join(gitDir, "logs", "HEAD"), HEAD_REFLOG_BYTES, { tail: true });
  if (reflog.kind !== "file") return null;
  const lines = reflog.text.split("\n");
  lines.pop(); // empty, or a line that git is still writing
  const isCut = reflog.stats.size > HEAD_REFLOG_BYTES;
  if (isCut) lines.shift();
  if (HEAD_MOVE.exec(lines.at(-1) ?? "")?.[2] !== head) return null;
  return { head, lines: lines.reverse(), isCut, ownDir: gitDir, sharedDir };
}

/**
 * Where HEAD was at `at`, from the reflog, to which git adds a line at every commit, checkout
 * and reset. A line holds whole seconds. A move in the second of `at` counts as made before it,
 * because an agent asks its model before it can commit. null when the reflog cannot say: it is
 * off, empty or no file, what was read of it begins later, its newest line is not HEAD, an
 * older one carries a later time than a newer one, or the next move does not begin there: git
 * drops the moves to commits that are on no branch after 30 days. LOCAL ONLY.
 */
export function headShaAt(cwd: string, at: string): string | null {
  return readHeadAt(cwd, at).sha;
}

/** The same, or in `madeAt` where a clone or a linked worktree was made that is younger, and the
 *  empty tree where there was no commit yet. */
export function readHeadAt(cwd: string, at: string): HeadAt {
  return finishSteps(headAtSteps(cwd, at));
}

interface HeadAt {
  sha: string | null;
  madeAt: string | null;
}

/** `readHeadAt` as steps, awaited with `stop`. */
export function* headAtSteps(cwd: string, at: string, stop?: AbortSignal): GitSteps<HeadAt> {
  return headIn(yield* headReflogSteps(cwd, stop), Date.parse(at));
}

/** What git writes for each step of a rebase: `rebase (pick): `, `pull --rebase (start): `. */
const REBASE_STEP =
  /^(?!merge |commit \((?!rebase\)))(?:(?!: ).)*\((start|pick|continue|reword|edit|squash|fixup|merge|reset|finish|abort|rebase)\): /;

/** The commit that a rebase began from, which its branch has until the end, and the one that it
 *  puts the work on. LOCAL ONLY. */
export interface Rebase {
  from: string;
  onto: string;
}

/** The rebase that stands open in the checkout with this folder at its top, as at a conflict. */
export function openRebase(toplevel: string): Rebase | null {
  const own = gitFolders(toplevel)?.own;
  return own === undefined ? null : openRebaseIn(own);
}

function openRebaseIn(ownDir: string): Rebase | null {
  for (const name of ["rebase-merge", "rebase-apply"]) {
    // Git writes both once, at the beginning, and `git am` neither.
    const [from = "", onto = ""] = ["orig-head", "onto"].map((file) => {
      const read = readRegularFile(join(ownDir, name, file), 128);
      return read.kind === "file" ? read.text.trim() : "";
    });
    if ([from, onto].every((sha) => /^[0-9a-f]{40}$/.test(sha))) return { from, onto };
  }
  return null;
}

/** The rebase that stood open at `at`, epoch ms, also where it was ended since. */
export function rebaseOpenAt(reflog: HeadMoves, at: number): Rebase | null {
  if (reflog === null || reflog === "no-commit") return null;
  const openNow = openRebaseIn(reflog.ownDir);
  // The first step after `at` tells. On a detached HEAD git writes no line when one is finished.
  let isOpen = openNow !== null;
  for (const line of reflog.lines) {
    const [, movedFrom = "", movedTo = "", second, message = ""] = HEAD_MOVE.exec(line) ?? [];
    const step = REBASE_STEP.exec(message)?.[1];
    if (Number(second) > Math.floor(at / 1000)) {
      if (step !== undefined) isOpen = step !== "start";
      continue;
    }
    if (!isOpen) return null;
    if (step === "start") return { from: movedFrom, onto: movedTo };
  }
  return isOpen ? openNow : null;
}

/** One that is over, with the seconds of its first and its last move. `tip` is where it put HEAD,
 *  with the copies that it made, or where it began when it was given up. */
export interface EndedRebase extends Rebase {
  tip: string;
  beganAt: number;
  endedAt: number;
}

/** Each takes two questions to git. The copies of more read as commits of their own. */
const MAX_REBASES_ENDED = 16;

/** The rebases that were over after `after` and by `until`, epoch ms, and that began by `begun`, the
 *  oldest first. */
export function rebasesEnded(
  cwd: string,
  reflog: HeadMoves,
  { after, begun, until }: { after: number; begun: number; until: number },
): EndedRebase[] {
  if (reflog === null || reflog === "no-commit") return [];
  const openNow = openRebaseIn(reflog.ownDir);
  const [afterSecond, begunSecond, untilSecond] = [after, begun, until].map((at) => Math.floor(at / 1000));
  const ended: EndedRebase[] = [];
  // The newest step of the one that is being read tells how it went.
  let last: { step: string; sha: string; second: number } | null = null;
  for (const line of reflog.lines) {
    const [, movedFrom = "", movedTo = "", second, message = ""] = HEAD_MOVE.exec(line) ?? [];
    if (Number(second) > untilSecond!) continue;
    if (last === null && Number(second) <= afterSecond!) break;
    const step = REBASE_STEP.exec(message)?.[1];
    if (step === undefined) continue;
    last ??= { step, sha: movedTo, second: Number(second) };
    if (step !== "start") continue;
    // On a detached HEAD git writes no line at the end. One that was quit leaves its branch as it was.
    const hasEnd = last.step === "finish" || last.step === "abort";
    const isOver = (): boolean =>
      hasEnd || (openNow?.from !== movedFrom && countAbandoned(cwd, [movedFrom]) > 0);
    if (Number(second) <= begunSecond! && isOver()) {
      const [beganAt, endedAt] = [Number(second), last.second];
      ended.push({ from: movedFrom, onto: movedTo, tip: last.sha, beganAt, endedAt });
    }
    last = null;
  }
  return ended.reverse().slice(0, MAX_REBASES_ENDED);
}

/** Where HEAD was at `at`, epoch ms, as `readHeadAt` says it. */
export function headIn(reflog: HeadMoves, at: number): HeadAt {
  const unknown = { sha: null, madeAt: null };
  const atSecond = Math.floor(at / 1000);
  if (!Number.isFinite(atSecond)) return unknown;
  if (reflog === "no-commit") return { sha: null, madeAt: EMPTY_TREE_SHA1 };
  if (reflog === null) return unknown;
  let sha: string | null = null;
  let next: string | undefined = reflog.head;
  let madeAt: string | null = null;
  for (const line of reflog.lines) {
    const [, movedFrom, movedTo, second, message = ""] = HEAD_MOVE.exec(line) ?? [];
    if (movedTo === undefined) return unknown;
    if (Number(second) > atSecond) {
      if (sha !== null) return unknown;
    } else if (sha === null) {
      if (movedTo !== next) return unknown;
      sha = movedTo;
    }
    next = movedFrom;
    if (!/^0+$/.test(movedFrom!)) madeAt = null;
    else if (message.startsWith("commit (initial)")) madeAt = EMPTY_TREE_SHA1;
    else madeAt = MADE_BY.test(message) ? movedTo : null;
  }
  return { sha, madeAt: sha === null && !reflog.isCut ? madeAt : null };
}

/** How git writes that a commit was put on top of HEAD, so what HEAD had is behind the new one. */
const ON_TOP = /^(?:commit(?: \(merge\))?|cherry-pick|revert|rebase(?: -i)? \(pick\)): /;

/** The branch that HEAD went to, by a checkout or at the end of a rebase. */
const WENT_TO = /^(?:checkout|(?:(?!: ).)*\(finish\)): .* to (?:refs\/heads\/)?(\S+)$/;

/**
 * Where HEAD was after each of its moves from `from` to `to`, epoch ms, without what is behind a
 * later one. A branch that HEAD went to can have been moved in that time while HEAD was not on
 * it, as by a rebase, so where it was before such a move is here too. null when the reflog
 * cannot say. LOCAL ONLY.
 */
export function headsBetween(reflog: HeadMoves, from: number, to: number): string[] | null {
  if (reflog === "no-commit") return [];
  if (reflog === null) return null;
  const heads = new Set<string>();
  const branches = new Set<string>();
  const since = Math.floor(from / 1000);
  let isCut = reflog.isCut;
  let isBehindNext = false;
  for (const line of reflog.lines) {
    const [, , movedTo, second, message = ""] = HEAD_MOVE.exec(line) ?? [];
    if (movedTo === undefined) return null;
    if (Number(second) < since) {
      isCut = false;
      break;
    }
    if (Number(second) * 1000 > to) continue;
    if (!isBehindNext) heads.add(movedTo);
    isBehindNext = ON_TOP.test(message);
    const branch = WENT_TO.exec(message)?.[1];
    if (branch !== undefined && !branch.includes("..")) branches.add(branch);
  }
  if (isCut) return null;
  for (const branch of branches) {
    const path = join(reflog.sharedDir, "logs", "refs", "heads", branch);
    const moves = readRegularFile(path, HEAD_REFLOG_BYTES, { tail: true });
    for (const line of moves.kind === "file" ? moves.text.split("\n") : []) {
      const [, movedFrom, , second, message = ""] = HEAD_MOVE.exec(line) ?? [];
      const isThen = Number(second) >= since && Number(second) * 1000 <= to;
      if (movedFrom === undefined || !isThen || ON_TOP.test(message)) continue;
      if (!/^0+$/.test(movedFrom)) heads.add(movedFrom);
    }
  }
  return [...heads];
}

/** How git writes that HEAD went to a commit that was there before, so none of the work tree is in it. */
const WENT = /^(?:checkout|reset|merge|pull)\b/;

/**
 * Whether a checkout still has all the work that was in it at `at`, epoch ms: where HEAD was then
 * and what was committed since is behind HEAD, and no stash of since then is left. What was thrown
 * away is nowhere, and does not count. A move in the second of `at` counts as made after it. Also
 * false when git or the reflog cannot say. LOCAL ONLY.
 */
export function hasKeptWork(cwd: string, at: number): boolean {
  const reflog = readHeadReflog(cwd);
  const since = Math.floor(at / 1000);
  if (reflog === null || reflog === "no-commit" || !Number.isFinite(since)) return false;
  const places = new Set<string>();
  // No commit yet, and the middle of a `git branch -m`.
  const passed = new Set(["0".repeat(40)]);
  let place = reflog.head;
  let isBehindNext = false;
  let isBefore = false;
  for (const line of reflog.lines) {
    const [, movedFrom, movedTo, second, message = ""] = HEAD_MOVE.exec(line) ?? [];
    if (movedFrom === undefined || (!isBefore && movedTo !== place)) return false;
    if (Number(second) < since) {
      isBefore = true;
      continue;
    }
    if (isBefore) return false;
    if (!isBehindNext && (!WENT.test(message) || REBASE_STEP.test(message))) places.add(place);
    isBehindNext = ON_TOP.test(message);
    // An amend replaces a commit, and leaves the files as they are.
    if (message.startsWith("commit (amend): ")) passed.add(movedFrom);
    place = movedFrom;
  }
  if (!isBefore && reflog.isCut) return false;
  if (!isBehindNext) places.add(place);
  // The stashes are those of all worktrees. One that was popped or dropped has no line any more.
  const stashLog = join(reflog.sharedDir, "logs", "refs", "stash");
  const stashes = readRegularFile(stashLog, HEAD_REFLOG_BYTES, { tail: true });
  if (stashes.kind === "other") return false;
  const lines = stashes.kind === "file" ? stashes.text.split("\n") : [];
  if (lines.some((line) => Number(HEAD_MOVE.exec(line)?.[3]) >= since)) return false;
  const made = [...places].filter((sha) => !passed.has(sha));
  return commitsBehind(cwd, made, made, reflog.head)?.length === 0;
}

/** The current branch short name (e.g. "main", "feat/x"), or null when HEAD is
 *  detached / not a repo. LOCAL ONLY — a branch name is content and never leaves
 *  this machine; it is used only as a local ref at survival-sweep time. */
export function currentBranch(cwd: string): string | null {
  return finishSteps(branchSteps(cwd));
}

/** `currentBranch` as steps, awaited with `stop`. */
export function* branchSteps(cwd: string, stop?: AbortSignal): GitSteps<string | null> {
  const name = yield git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"], { stop });
  return name && name.length > 0 ? name : null;
}

/**
 * The repo's default branch short name: origin/HEAD's target when configured, else
 * a local `main`, else a local `master`. null when none resolves. LOCAL ONLY — a
 * branch name is content and never ships; it is used purely as a git ref here.
 */
export function defaultBranch(cwd: string): string | null {
  const head = git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (head !== null && head.length > 0) {
    const short = head.startsWith("origin/") ? head.slice("origin/".length) : head;
    if (short.length > 0) return short;
  }
  for (const name of ["main", "master"]) {
    if (runGitStatus(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]) === 0) {
      return name;
    }
  }
  return null;
}

/** The commits on `endSha` that are not on `startSha`, or null as for `commitsBetween`. */
export function commitShasBetween(cwd: string, startSha: string, endSha: string): string[] | null {
  const out = git(cwd, ["rev-list", `${startSha}..${endSha}`]);
  return out === null ? null : out.split("\n").filter(Boolean);
}

/** Who wrote each commit on `endSha` that is not on `startSha`, and when: a copy that a rebase, an
 *  amend or a cherry-pick makes keeps both. Nothing where git does not know one of the two.
 *  LOCAL ONLY: the mail address is compared and thrown away. */
function authorsBetween(cwd: string, startSha: string, endSha: string): Map<string, string> {
  const out = git(cwd, ["log", "--no-color", "--pretty=format:%H %at <%ae>", `${startSha}..${endSha}`]);
  const commits = (out ?? "").matchAll(/^([0-9a-f]{40}) (\d+ <.*>)$/gm);
  return new Map([...commits].map(([, sha = "", by = ""]) => [sha, by]));
}

/** The commits that a rebase moved, with the copy of each that `tip` has: null for one that was
 *  dropped, and itself where the rebase was given up. And all that `tip` has of the rebase. */
export function copiesOf(
  cwd: string,
  { from, onto }: Rebase,
  tip: string,
): { copies: Map<string, string | null>; atTip: Set<string> } {
  const byAuthor = new Map<string, string[]>();
  const atTip = authorsBetween(cwd, onto, tip);
  for (const [sha, by] of atTip) byAuthor.set(by, [...(byAuthor.get(by) ?? []), sha]);
  // An agent can commit twice in a second, and one of the two can be dropped. The oldest is copied
  // first, and what the agent adds at a stop comes after it.
  const copyBy = (by: string): string | null => byAuthor.get(by)?.pop() ?? null;
  const moved = [...authorsBetween(cwd, onto, from)].reverse();
  return {
    copies: new Map(moved.map(([sha, by]) => [sha, copyBy(by)])),
    atTip: new Set(atTip.keys()),
  };
}

/** Which of these commits one of `places` has and `endSha` has not, or null as for `commitsBetween`.
 *  Git is asked about 16 places at once: a bisect takes HEAD to as many, and one command can take
 *  a second in a large clone. */
export function commitsBehind(
  cwd: string,
  commits: Iterable<string>,
  places: Iterable<string>,
  endSha: string,
): string[] | null {
  const open = new Set(commits);
  const behind: string[] = [];
  const others = [...new Set(places)].filter((place) => place !== endSha);
  for (let first = 0; first < others.length && open.size > 0; first += 16) {
    const place = (n: number): string => others[first + n] ?? others[first]!;
    const out = git(cwd, [
      "rev-list",
      `^${endSha}`,
      place(0), place(1), place(2), place(3), place(4), place(5), place(6), place(7),
      place(8), place(9), place(10), place(11), place(12), place(13), place(14), place(15),
    ]);
    if (out === null) return null;
    for (const sha of out.split("\n")) if (open.delete(sha)) behind.push(sha);
  }
  return behind;
}

/** How many of these commits, the newest first, no branch and no HEAD of a worktree holds, as
 *  after an amend. A branch that holds one holds those behind it, so few are looked up: each look
 *  can take git a second where a clone has many branches. One that git does not know here was made
 *  in another clone, and is not abandoned. */
export function countAbandoned(cwd: string, shas: readonly string[]): number {
  if (shas.length === 0) return 0;
  const worktrees = git(cwd, ["worktree", "list", "--porcelain"]) ?? "";
  const heads = [...worktrees.matchAll(/^HEAD ([0-9a-f]{40})\ndetached$/gm)].map(([, head]) => head!);
  const isAbandoned = (sha: string) =>
    git(cwd, ["branch", "-a", "--contains", sha, "--format=%(refname)"]) === "" &&
    !heads.some((head) => runGitStatus(cwd, ["merge-base", "--is-ancestor", sha, head]) === 0);
  if (!isAbandoned(shas[0]!)) return 0;
  let abandoned = 1;
  let held = shas.length;
  while (abandoned < held) {
    const middle = (abandoned + held) >> 1;
    if (isAbandoned(shas[middle]!)) abandoned = middle + 1;
    else held = middle;
  }
  return abandoned;
}

/** Number of commits on `endSha` not reachable from `startSha` (rev-list count),
 *  or null when either sha is missing/unresolvable (shallow clone, rebase). 0
 *  when the shas are equal. COUNT only — no sha ever leaves this function. */
export function commitsBetween(cwd: string, startSha: string, endSha: string): number | null {
  return finishSteps(commitsBetweenSteps(cwd, startSha, endSha));
}

/** `commitsBetween` as steps, awaited with `stop`. */
export function* commitsBetweenSteps(
  cwd: string,
  startSha: string,
  endSha: string,
  stop?: AbortSignal,
): GitSteps<number | null> {
  if (!startSha || !endSha) return null;
  if (startSha === endSha) return 0;
  const out = yield git(cwd, ["rev-list", "--count", `${startSha}..${endSha}`], { stop });
  if (out === null) return null;
  const n = Number.parseInt(out, 10);
  return Number.isFinite(n) ? n : null;
}
