/**
 * git/run-commits.ts: which commits a run made (docs/specs/run-diff-scope.md). Git writes into
 * the log of a HEAD, and of a branch, how each commit came there. A log goes with its worktree,
 * can be off and is cut in time. Then the author decides, or nobody can tell.
 *
 * PRIVACY: shas, names and addresses are compared here in memory and never leave.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gitFolders, type HeadLog, type HeadMove, isRebasing, readHeadLog } from "./folders.ts";
import { EMPTY_TREE_SHA1, git, type GitSteps } from "./runner.ts";
import { type AnyGuard, pathText } from "./work-tree.ts";

/** What `sha` has and those before it have not. */
export interface RunCommit {
  sha: string;
  /** Its parents, or the commit that it replaced. None: it is the first one. */
  before: string[];
}

export interface RunCommits {
  /** Those that HEAD holds. */
  own: RunCommit[];
  /** Those that it does not hold: left on another branch, dropped, or squashed on a server. */
  left: RunCommit[];
  /** Empty, or else its own with those of which nobody can tell. */
  atMost: RunCommit[];
  /** Whether the diff since `base` holds nothing but the run's commits and what is not committed. */
  isAll: boolean;
  /** Whether a merge, a rebase or a cherry-pick is under way: files can hold what others changed. */
  isMerging: boolean;
  /** The local branches that hold commits of the run that HEAD does not. */
  branches: BranchCommits[];
  /** Whether nobody can tell of more branches: they are too many, or git says too much of one. */
  hasMoreBranches: boolean;
}

/** The run's commits on one branch, as `RunCommits` has them for HEAD. */
export interface BranchCommits extends Pick<RunCommits, "own" | "atMost" | "isAll"> {
  tip: string;
}

/** The most branches that are looked at for commits that HEAD does not hold. */
const MAX_BRANCHES = 16;

/** The logs of the other worktrees and of the branches. A worktree is `isOther` where another
 *  session is on record. */
function* otherLogs(
  { own, shared }: { own: string; shared: string },
  isOfOthers: (gitFolder: string) => boolean,
): Generator<{ log: HeadLog | null; isOther: boolean; isBranch: boolean }> {
  const worktrees = join(shared, "worktrees");
  const folders = existsSync(worktrees) ? readdirSync(worktrees).map((name) => join(worktrees, name)) : [];
  for (const folder of [shared, ...folders]) {
    if (folder !== own) yield { log: readHeadLog(folder), isOther: isOfOthers(folder), isBranch: false };
  }
  const heads = join("refs", "heads");
  const branches = join(shared, "logs", heads);
  const names = existsSync(branches) ? (readdirSync(branches, { recursive: true }) as string[]) : [];
  for (const name of names) yield { log: readHeadLog(shared, join(heads, name)), isOther: false, isBranch: true };
}

/** Who wrote each of these commits and when, as git stores it. */
function* authorsOf(guard: AnyGuard, shas: readonly string[]): GitSteps<Map<string, string> | null> {
  if (shas.length === 0) return new Map();
  const listed = yield git(guard.toplevel, ["cat-file", "--batch"], {
    environment: guard.repository,
    stop: guard.read.stop,
    mustAnswer: guard.read.mustAnswer,
    bytes: true,
    input: `${shas.join("\n")}\n`,
  });
  const authors = listed?.matchAll(/^([0-9a-f]{40}) commit \d+\n[^]*?\nauthor (.*> \d+) /gm);
  return authors === undefined ? null : new Map([...authors].map(([, sha, author]) => [sha!, pathText(author!)]));
}

/** A commit as `git log` lists it. */
interface Listed {
  parents: string[];
  at: number;
  author: string;
}

/** What `tip` has and `base` has not. `onExit` is told how git ended. */
function* commitsSince(
  guard: AnyGuard,
  base: string,
  tip: string,
  onExit?: (status: number | null) => void,
): GitSteps<Map<string, Listed> | null> {
  const format = "--format=%H%x00%P%x00%ct%x00%an <%ae> %at";
  const listed = yield git(guard.toplevel, ["log", format, base === EMPTY_TREE_SHA1 ? tip : `${base}..${tip}`, "--"], {
    environment: guard.repository,
    stop: guard.read.stop,
    mustAnswer: guard.read.mustAnswer,
    bytes: true,
    ...(onExit && { onExit }),
  });
  if (listed === null) return null;
  const commits = new Map<string, Listed>();
  for (const line of listed.split("\n").filter(Boolean)) {
    const [sha = "", parents = "", at, author = ""] = line.split("\0");
    commits.set(sha, { parents: parents.split(" ").filter(Boolean), at: Number(at) * 1000, author: pathText(author) });
  }
  return commits;
}

/** The branches that hold one of the commits `sought`, by their logs, with what each has since
 *  `base`. One that holds a commit moved after it was made, so older logs are not looked at. */
function* branchesWith(
  guard: AnyGuard,
  base: string,
  from: number,
  sought: ReadonlySet<string>,
  logs: readonly HeadLog[],
): GitSteps<{ found: Map<string, Map<string, Listed>>; hasMore: boolean }> {
  const found = new Map<string, Map<string, Listed>>();
  const open = new Set(sought);
  const isNamedIn = ({ moves }: HeadLog): boolean => [...sought].some((sha) => moves.has(sha));
  const recent = logs.filter(({ head, moves }) => (moves.get(head)?.at ?? 0) >= from);
  const tips = new Map([...recent.filter(isNamedIn), ...recent].map((log) => [log.head, isNamedIn(log)]));
  // Those that name one come first. The others can have been begun at it, or have merged it.
  let left = MAX_BRANCHES;
  let hasMore = false;
  for (const [tip, isNamed] of tips) {
    // What one has below another was read with it, but it counts as it stands.
    if (!isNamed && (open.size === 0 || [...found.values()].some((commits) => commits.has(tip)))) continue;
    if (left-- === 0) return { found, hasMore: hasMore || isNamed };
    let isCut = false;
    const commits = yield* commitsSince(guard, base, tip, (status) => void (isCut = status === null));
    // A branch that is gone can have left its log behind.
    if (commits === null) hasMore ||= isCut && isNamed;
    else if ([...sought].some((sha) => commits.has(sha))) {
      found.set(tip, commits);
      for (const sha of commits.keys()) open.delete(sha);
    }
  }
  return { found, hasMore };
}

/**
 * The commits of the run that began at `since` (epoch ms) with HEAD at `base`. `isOfOthers`
 * says of the git folder of a worktree that another session is on record there. Null when git
 * does not answer, and `NoAnswer` is thrown when it is silent about a branch.
 */
export function* runCommits(
  guard: AnyGuard,
  base: string,
  since: number,
  isOfOthers: (gitFolder: string) => boolean,
): GitSteps<RunCommits | null> {
  const folders = gitFolders(guard.toplevel) ?? { own: guard.repository.GIT_DIR!, shared: guard.repository.GIT_DIR! };
  const isMerging = isRebasing(folders.own) || ["MERGE_HEAD", "CHERRY_PICK_HEAD"].some((name) => existsSync(join(folders.own, name)));
  const asked = { environment: guard.repository, stop: guard.read.stop, mustAnswer: guard.read.mustAnswer };
  let isUnborn = false;
  const head = yield git(guard.toplevel, ["rev-parse", "--verify", "--quiet", "HEAD"], {
    ...asked,
    onExit: (status) => void (isUnborn = status === 1),
  });
  if (head === null && !isUnborn) return null;
  const nothing = { own: [], left: [], atMost: [], isAll: !isMerging, isMerging, branches: [], hasMoreBranches: false };
  if (head === null) return nothing;

  // Git stores whole seconds.
  const second = Math.floor(since / 1000) * 1000;
  const here = readHeadLog(folders.own);
  // What was made before HEAD came to the base is older work, which another receipt holds.
  const from = Math.max(second, here?.moves.get(base)?.at ?? 0);
  const isSince = (sha: string, move: HeadMove): boolean => move.at >= from && move.how !== "moved" && sha !== base;
  const madeHere = [...(here?.moves ?? [])].filter(([sha, move]) => isSince(sha, move));
  const isAtBase = head.trim() === base;
  // As for nearly every run without a commit.
  if (isAtBase && madeHere.length === 0) return nothing;
  const reached = isAtBase ? new Map<string, Listed>() : yield* commitsSince(guard, base, "HEAD");
  if (reached === null) return null;

  const people = new Set(guard.user);
  const made = new Map<string, HeadMove>();
  const byOthers = new Set<string>();
  const unclear = new Set<string>();
  const namedByHead = new Set<string>();
  const branchLogs: HeadLog[] = [];
  for (const { log, isOther, isBranch } of [{ log: here, isOther: false, isBranch: false }, ...otherLogs(folders, isOfOthers)]) {
    if (log === null) continue;
    if (isBranch) branchLogs.push(log);
    for (const mail of log.by) people.add(mail);
    for (const [sha, move] of log.moves) {
      if (!isSince(sha, move)) continue;
      if (!isBranch) namedByHead.add(sha);
      if (move.how === "unknown") unclear.add(sha);
      else if (isOther) byOthers.add(sha);
      else if (!made.has(sha)) made.set(sha, move);
    }
  }
  const isOurs = (author: string): boolean => {
    const [, name, mail] = /^(.*) <(.*)> \d+$/.exec(author) ?? [];
    // Without a name for whoever commits here, nothing says that a commit is somebody else's.
    return people.size === 0 || people.has(name!) || people.has(mail!);
  };
  const isNew = (author: string): boolean => isOurs(author) && Number(/\d+$/.exec(author)) * 1000 >= second;

  const authors = yield* authorsOf(guard, [...made.keys()].filter((sha) => !reached.has(sha)));
  if (authors === null) return null;
  const authorOf = (sha: string): string => reached.get(sha)?.author ?? authors.get(sha) ?? "";
  // A copy keeps its author and the time. So it can be somebody else's, or it is older work.
  const isCopy = ({ how }: HeadMove): boolean => how === "copied" || how === "rebased";
  const copies = new Set<string>();
  for (const [sha, move] of made) {
    if (isCopy(move) && !isNew(authorOf(sha))) byOthers.add(sha);
    if (byOthers.has(sha)) made.delete(sha);
    else if (isCopy(move) && reached.has(sha)) copies.add(authorOf(sha));
  }
  const copiedToHead = new Set([...made.keys()].filter((sha) => !reached.has(sha) && copies.has(authorOf(sha))));

  let shared: Set<string> | null = null;
  /** Which of `commits`, all that HEAD or a branch has since the base, are the run's, without `replaced`. */
  function* ofRun(
    commits: ReadonlyMap<string, Listed>,
    replaced: ReadonlySet<string>,
    isBranch: boolean,
  ): GitSteps<Pick<RunCommits, "own" | "left" | "atMost" | "isAll"> | null> {
    const parentsOf = (sha: string): RunCommit => ({ sha, before: commits.get(sha)!.parents });
    const isCounted = (sha: string): boolean => made.has(sha) && !replaced.has(sha);
    // Another session can have made it in a worktree that took its log along.
    const isUnnamed = (sha: string): boolean => isBranch && !namedByHead.has(sha);
    /** Those of which only what the amend changed is counted. */
    const amended = new Set<string>();
    const own: RunCommit[] = [];
    for (const [sha, { how, from: old }] of made) {
      if (!isCounted(sha) || isUnnamed(sha) || (isBranch && !commits.has(sha))) continue;
      // What an amend replaced can be the run's too, though no log holds it. A branch has only the
      // last of several, and all of it is the run's where the first one is.
      const first = isBranch ? firstBefore(sha, made) : old;
      const isOlder = byOthers.has(first) || (!made.has(first) && !isNew(authorOf(sha)));
      const isAmend = how === "amended" && (isOlder || (!isBranch && isCounted(first)));
      if (isAmend) amended.add(sha);
      if (!isAmend && commits.has(sha)) own.push(parentsOf(sha));
      else own.push({ sha, before: /^0+$/.test(first) ? [] : [first] });
    }
    const isKnown = (sha: string): boolean => made.has(sha) || byOthers.has(sha);
    const unlogged = [...commits].filter(
      ([sha, { author, at }]) => !isKnown(sha) && !unclear.has(sha) && (isNew(author) || (at >= second && isOurs(author))),
    ).map(([sha]) => sha);
    if (unlogged.length > 0 && shared === null) {
      const listed = yield git(
        guard.toplevel,
        base === EMPTY_TREE_SHA1 ? ["rev-list", "--remotes"] : ["rev-list", "--remotes", "--not", base],
        asked,
      );
      if (listed === null) return null;
      shared = new Set(listed.split("\n"));
    }
    own.push(...unlogged.filter((sha) => !shared!.has(sha)).map(parentsOf));
    const unknown = [...unclear].filter((sha) => commits.has(sha) && !isKnown(sha));
    unknown.push(...unlogged.filter((sha) => shared!.has(sha)));
    unknown.push(...[...commits.keys()].filter((sha) => isCounted(sha) && isUnnamed(sha)));

    const counted = new Set(own.map(({ sha }) => sha));
    // An amend of older work holds that work too.
    const isWhole = own.every(({ sha, before }) => !amended.has(sha) || counted.has(before[0]!));
    const isAll = isWhole && [...commits.keys()].every((sha) => counted.has(sha))
      && (base === EMPTY_TREE_SHA1 || [...commits.values()].some(({ parents }) => parents.includes(base)));
    const [held, left] = [true, false].map((isHeld) => own.filter(({ sha }) => commits.has(sha) === isHeld));
    if (unknown.length === 0) return { own: held!, left: left!, atMost: [], isAll };
    // One of the unknown can be those left, so an amended commit counts whole, and they do not.
    const whole = held!.map((commit) => (counted.has(commit.before[0]!) ? parentsOf(commit.sha) : commit));
    return { own: held!, left: left!, atMost: [...whole, ...unknown.map(parentsOf)], isAll };
  }
  const ofHead = isAtBase ? nothing : yield* ofRun(reached, copiedToHead, false);
  if (ofHead === null) return null;

  const isLeft = ([sha]: [string, HeadMove]): boolean =>
    !reached.has(sha) && (made.has(sha) || (unclear.has(sha) && !byOthers.has(sha)));
  const sought = new Set(madeHere.filter(isLeft).map(([sha]) => sha));
  // A null is then what git refuses, and the branch is one that nobody can tell of.
  const sure = { ...guard, read: { ...guard.read, mustAnswer: true } };
  const { found, hasMore } = yield* branchesWith(sure, base, from, sought, branchLogs.filter((log) => !reached.has(log.head)));
  const branches: BranchCommits[] = [];
  for (const [tip, commits] of found) {
    const ofBranch = yield* ofRun(commits, replacedOn(commits, [reached, ...found.values()], made, authorOf), true);
    if (ofBranch === null) return null;
    if (ofBranch.own.length + ofBranch.atMost.length > 0) branches.push({ ...ofBranch, tip });
  }
  return { ...ofHead, isAll: ofHead.isAll && !isMerging, isMerging, branches, hasMoreBranches: hasMore };
}

/** What stood in the place of `sha` before the first of the amends that led to it. */
function firstBefore(sha: string, made: ReadonlyMap<string, HeadMove>): string {
  const seen = new Set([sha]);
  let first = made.get(sha)!.from;
  for (let move = made.get(first); move?.how === "amended" && !seen.has(first); move = made.get(first)) {
    seen.add(first);
    first = move.from;
  }
  return first;
}

/** The commits of one branch that an amend or a rebase put others in the place of, which HEAD or
 *  another branch holds, as where a branch was kept aside before. A cherry-pick replaces none. */
function replacedOn(
  commits: ReadonlyMap<string, Listed>,
  places: readonly ReadonlyMap<string, Listed>[],
  made: ReadonlyMap<string, HeadMove>,
  authorOf: (sha: string) => string,
): Set<string> {
  const replaced = new Set<string>();
  // By author and time, which both keep, the place in the log of the last one that a rebase wrote.
  const rebased = new Map<string, number>();
  const order = new Map([...made.keys()].map((sha, index) => [sha, index]));
  for (const held of made.keys()) {
    if (commits.has(held) || !places.some((place) => place.has(held))) continue;
    for (let sha = held, move = made.get(sha); move !== undefined; move = made.get(sha)) {
      if (move.how === "rebased") rebased.set(authorOf(sha), Math.max(order.get(sha)!, rebased.get(authorOf(sha)) ?? 0));
      if (move.how !== "amended" || replaced.has(move.from)) break;
      sha = move.from;
      replaced.add(sha);
    }
  }
  for (const [sha, index] of order) if (index < (rebased.get(authorOf(sha)) ?? 0)) replaced.add(sha);
  return replaced;
}

/** What the diff from `base` to the files as they are names, in bytes. */
export function* filesInDiff(guard: AnyGuard, base: string): GitSteps<{ path: string; from?: string }[] | null> {
  const listed = yield git(
    guard.toplevel,
    ["diff", "--numstat", "-z", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", base, "--"],
    guard.read,
  );
  if (listed === null) return null;
  // A renamed file has its two names in fields of their own.
  return [...listed.matchAll(/[^\t\0]*\t[^\t\0]*\t(?:([^\0]+)|\0([^\0]*)\0([^\0]*))\0/g)].map(
    ([, path, from, to]) => (path === undefined ? { path: to!, from: from! } : { path }),
  );
}

/** What the commits of a run changed. That of a merge is as git writes it for more than one side. */
export function* changesOf(guard: AnyGuard, commits: readonly RunCommit[]): GitSteps<string | null> {
  let diffs = "";
  for (const { sha, before } of inStretches(commits)) {
    // Of a merge, itself and all of its parents.
    const [one, other] = before.length > 1 ? [sha, `${sha}^@`] : [before[0] ?? EMPTY_TREE_SHA1, sha];
    const diff: string | null = yield git(
      guard.toplevel,
      ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--src-prefix=a/", "--dst-prefix=b/", one, other, "--"],
      guard.read,
    );
    if (diff === null) return null;
    diffs += pathText(diff);
  }
  return diffs;
}

/** What the branch at `tip` changed since it parted from `base`, or all of it where it never did. */
export function* changeOfBranch(guard: AnyGuard, base: string, tip: string): GitSteps<string | null> {
  if (base === EMPTY_TREE_SHA1) return yield* changesOf(guard, [{ sha: tip, before: [] }]);
  const diff = yield git(
    guard.toplevel,
    ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--src-prefix=a/", "--dst-prefix=b/", `${base}...${tip}`, "--"],
    guard.read,
  );
  return diff === null ? yield* changesOf(guard, [{ sha: tip, before: [] }]) : pathText(diff);
}

/** The same changes in fewer steps: one that begins where another ends goes on from it. */
function inStretches(commits: readonly RunCommit[]): RunCommit[] {
  const merges = commits.filter(({ before }) => before.length > 1);
  const steps = new Map<string, string[]>();
  for (const { sha, before } of commits) {
    if (before.length > 1) continue;
    const from = before[0] ?? EMPTY_TREE_SHA1;
    steps.set(from, [...(steps.get(from) ?? []), sha]);
  }
  const ends = new Set([...steps.values()].flat());
  const stretches: RunCommit[] = [];
  for (const start of [...steps.keys()].sort((a, b) => Number(ends.has(a)) - Number(ends.has(b)))) {
    for (let sha = steps.get(start)!.pop(); sha !== undefined; sha = steps.get(start)!.pop()) {
      for (let next = steps.get(sha)?.pop(); next !== undefined; next = steps.get(sha)?.pop()) sha = next;
      stretches.push({ sha, before: [start] });
    }
  }
  return [...merges, ...stretches];
}
