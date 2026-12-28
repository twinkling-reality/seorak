/**
 * commit-walk.ts: which commits of a repository are new since the last sweep, read so that
 * no history is too long for it.
 *
 * Git is asked twice. First for the bare list of commits, which is quick for any number of
 * them. Then for what each changed, a stretch at a time, because that takes as long as the
 * commits are large. Every command is awaited, so that the event loop goes on.
 *
 * Every local branch is walked, and every worktree that is on none. Work that is committed
 * counts from then on, and not from when somebody happens to look at the branch it is on or
 * merges it: by that time a newer commit can have taken its place in the window of a file.
 *
 * PRIVACY: shas, branch names and folders are LOCAL ONLY.
 */
import { NoAnswer } from "./answer-limit.ts";
import { type CommitNode, cutOffAt, listCommits, type ObservedCommit, readCommits } from "./git.ts";
import type { GitAnswers } from "./git-answers.ts";

/** How far back commits are walked that no sweep has looked for: on a cold start, and on a
 *  branch that is new. Deliberately modest: enough to show real history on the first day. */
export const COMMIT_BACKFILL_DAYS = 30;

/** The most commits one sweep takes from a repository. The rest is for the next one, which
 *  goes on where this one ends. */
const COMMITS_PER_SWEEP = 500;

/** The most commits git is asked about at once. */
const STRETCH = 64;

/** How far the walk of one object store has come. LOCAL ONLY. */
export interface WalkState {
  /** Branch, or folder for a HEAD that is on none, to its newest commit when the last walk
   *  was over. */
  tips: Record<string, string>;
  /** The newest commits a walk had read that took all it may from a longer list. */
  partly?: string[];
  /** The time of the newest entry in the logs of HEAD, epoch ms, when the last walk took all
   *  there was. */
  loggedAt?: number;
  /** The commits in those logs from that second. More can have come in the same one since. */
  logged?: string[];
}

export interface WalkedCommit extends ObservedCommit {
  /** COMMITTER time in epoch ms. */
  made: number;
  /** See CommitNode. */
  by: string;
  /** The first of the walked tips that has it, or null when only an abandoned one does. */
  tip: string | null;
}

export interface Walked {
  /** Oldest first, and none before one of its parents. Merges are left out. */
  commits: WalkedCommit[];
  /** The merges among them that a branch has. */
  merges: CommitNode[];
  next: WalkState;
  /** How many commits git could not read although it answered. They are passed. */
  unreadable: number;
}

/** `nodes` oldest first, except that one whose clock was behind waits for its parents. */
export function parentsFirst(nodes: Iterable<CommitNode>): CommitNode[] {
  // Git lists the newest first, which decides between commits of the same second.
  const byTime = [...nodes].reverse().sort((a, b) => a.made - b.made);
  const waiting = new Map(byTime.map((node) => [node.sha, node]));
  const ordered: CommitNode[] = [];
  for (const node of byTime) {
    const stack = [node];
    while (stack.length > 0) {
      const next = stack.at(-1)!;
      const parents = next.parents.flatMap((sha) => waiting.get(sha) ?? []);
      if (waiting.has(next.sha) && parents.length > 0) {
        stack.push(...parents);
        continue;
      }
      stack.pop();
      if (waiting.delete(next.sha)) ordered.push(next);
    }
  }
  return ordered;
}

/** Take `finished` and everything before them out of `nodes`. */
function forget(nodes: Map<string, CommitNode>, finished: string[]): void {
  const stack = [...finished];
  while (stack.length > 0) {
    const sha = stack.pop()!;
    const node = nodes.get(sha);
    if (node === undefined) continue;
    nodes.delete(sha);
    stack.push(...node.parents);
  }
}

/** The lines of history in `nodes`: each commit's only parent is the one before it. Without
 *  those a shallow clone is cut off at: only a clone that has their parents can say what they
 *  changed. */
function stretches(cwd: string, nodes: CommitNode[]): CommitNode[][] {
  const cut = cutOffAt(cwd);
  const all: CommitNode[][] = [];
  const endingAt = new Map<string, CommitNode[]>();
  for (const node of nodes) {
    if (node.parents.length > 1 || cut.has(node.sha)) continue;
    const parent = node.parents[0] ?? "";
    let stretch = endingAt.get(parent);
    if (stretch === undefined || stretch.length === STRETCH) {
      stretch = [];
      all.push(stretch);
    } else {
      endingAt.delete(parent);
    }
    stretch.push(node);
    endingAt.set(node.sha, stretch);
  }
  return all;
}

/** The commits, each after its folder, that git has in the list of a branch and refuses to
 *  read, as in a clone without the contents of old files. It takes some five questions to learn
 *  that of one, so a second look leaves them out as long as this process runs. */
const refusedBefore = new Set<string>();
const REFUSED_KEPT = 20_000;

/** Read what `stretch` changed into `read`. Returns how many commits git cannot read, or null
 *  when it answers nothing. One that takes git too long is waited for as `answers` says. */
async function readStretch(
  cwd: string,
  stretch: CommitNode[],
  ignore: string[],
  read: Map<string, ObservedCommit>,
  answers: GitAnswers,
  signal: AbortSignal,
): Promise<number | null> {
  if (signal.aborted) return null;
  const base = stretch[0]!.parents[0] ?? null;
  const tip = stretch.at(-1)!.sha;
  let isSilent = false;
  const ask = async (followRenames: boolean): Promise<ObservedCommit[] | null> => {
    try {
      return await readCommits(cwd, base, tip, ignore, followRenames, signal);
    } catch (error) {
      if (!(error instanceof NoAnswer)) throw error;
      isSilent = true;
      return null;
    }
  };
  let commits = await ask(true);
  // One commit can be too large for the search for renames alone. Without it the lines of a
  // renamed file can count as new, so not after a single slow answer or a single no.
  for (const followRenames of stretch.length === 1 ? [true, false] : []) {
    if (commits !== null) break;
    if (isSilent) answers.goWithout();
    commits = await ask(followRenames);
  }
  if (commits !== null) {
    for (const commit of commits) read.set(commit.sha, commit);
    return 0;
  }
  if (stretch.length === 1) {
    if (isSilent) return 1;
    const listed = await answers.ask((stop) => listCommits(cwd, base, tip, null, stop));
    if (listed?.length !== 1) return null;
    if (refusedBefore.size >= REFUSED_KEPT) refusedBefore.clear();
    refusedBefore.add(`${cwd} ${tip}`);
    return 1;
  }
  const half = stretch.length >> 1;
  const older = await readStretch(cwd, stretch.slice(0, half), ignore, read, answers, signal);
  if (older === null) return null;
  const newer = await readStretch(cwd, stretch.slice(half), ignore, read, answers, signal);
  return newer === null ? null : older + newer;
}

/**
 * Walk what is new in the object store that `cwd` reads. `tips` is where its branches are
 * now, the first being the one that new branches most likely began at, and `came` is where the
 * first one was in the last walk, at which this one began if it is new. `abandoned` are commits
 * that may be on no branch any more. Null when git could not be consulted, and once `signal`
 * is aborted: nothing is passed then, as when `answers` ends the sweep.
 */
export async function walkCommits(
  cwd: string,
  tips: Record<string, string>,
  prior: WalkState & { came?: string | undefined },
  abandoned: string[],
  sinceDays: number,
  ignore: string[],
  answers: GitAnswers,
  signal: AbortSignal,
): Promise<Walked | null> {
  const finished = [...Object.values(prior.tips), ...(prior.partly ?? [])];
  const seen = new Set(finished);
  const nodes = new Map<string, CommitNode>();
  const tipOf = new Map<string, string | null>();
  const [first] = Object.keys(tips);
  const all: [string | null, string][] = [
    ...Object.entries(tips),
    ...abandoned.map((sha): [null, string] => [null, sha]),
  ];
  let refused = 0;
  let answered = 0;
  for (const [name, tip] of all) {
    if (seen.has(tip) || nodes.has(tip)) {
      if (name !== null) answered += 1;
      continue;
    }
    const own = name === null ? undefined : prior.tips[name];
    const base = own ?? (name === first ? prior.came : (prior.tips[first!] ?? tips[first!]));
    let listed: CommitNode[] | null = null;
    if (base !== undefined) {
      const days = own === undefined ? COMMIT_BACKFILL_DAYS : sinceDays;
      listed = await answers.ask((stop) => listCommits(cwd, base, tip, days, stop));
    }
    // The base can be gone since, as after a rebase.
    listed ??= await answers.ask((stop) =>
      listCommits(cwd, null, tip, COMMIT_BACKFILL_DAYS, stop),
    );
    if (listed === null) {
      if (name === null) continue; // git has cleaned it up
      refused += 1;
      // A branch that is damaged costs the others nothing, and is asked for again.
      if (own === undefined) delete tips[name];
      else tips[name] = own;
      continue;
    }
    if (name !== null) answered += 1;
    for (const node of listed) {
      nodes.set(node.sha, node);
      if (!tipOf.has(node.sha)) tipOf.set(node.sha, name);
    }
  }
  if (refused > 0 && answered === 0) return null; // it is git that is broken, or all there is
  forget(nodes, finished);

  const ordered = parentsFirst(nodes.values());
  let count = 0;
  const taken = ordered.filter(({ parents }) => {
    if (parents.length < 2) count += 1;
    return count <= COMMITS_PER_SWEEP;
  });
  const read = new Map<string, ObservedCommit>();
  let unreadable = 0;
  for (const stretch of stretches(cwd, taken)) {
    const failed = await readStretch(cwd, stretch, ignore, read, answers, signal);
    if (failed === null) return null;
    unreadable += failed;
  }

  let next: WalkState = { tips };
  if (taken.length < ordered.length) {
    const passed = new Set(taken.flatMap(({ parents }) => parents));
    const newest = [...(prior.partly ?? []), ...taken.map(({ sha }) => sha)];
    next = { tips: prior.tips, partly: newest.filter((sha) => !passed.has(sha)) };
  }
  const commits = taken.flatMap(({ sha, made, by }) => {
    const commit = read.get(sha);
    return commit === undefined ? [] : [{ ...commit, made, by, tip: tipOf.get(sha) ?? null }];
  });
  const merges = taken.filter(({ sha, parents }) => parents.length > 1 && tipOf.get(sha) !== null);
  return { commits, merges, next, unreadable };
}

/** The renames in `nodes`, of which only the last 500 are read. What git refuses is left out. */
export async function renamesIn(
  cwd: string,
  nodes: CommitNode[],
  ignore: string[],
  answers: GitAnswers,
  signal: AbortSignal,
): Promise<{ from: string; path: string }[]> {
  const read = new Map<string, ObservedCommit>();
  const known = parentsFirst(nodes).filter(({ sha }) => !refusedBefore.has(`${cwd} ${sha}`));
  for (const stretch of stretches(cwd, known.slice(-COMMITS_PER_SWEEP))) {
    await readStretch(cwd, stretch, ignore, read, answers, signal);
  }
  return [...read.values()].flatMap(({ files }) =>
    files.flatMap(({ from, path }) => (from === undefined ? [] : { from, path })),
  );
}

/** The newest commits that `tip` has of the last `days`, walked before or not, for a second
 *  look, but none of `seen`, to which they are added. Those that git refuses are left out. */
export async function newestCommits(
  cwd: string,
  tip: string,
  days: number,
  seen: Set<string>,
  ignore: string[],
  answers: GitAnswers,
  signal: AbortSignal,
): Promise<WalkedCommit[]> {
  const listed = await answers.ask((stop) => listCommits(cwd, null, tip, days, stop));
  const cut = cutOffAt(cwd); // which another clone can read
  const nodes = (listed ?? [])
    .slice(0, COMMITS_PER_SWEEP)
    .filter(({ sha }) => !seen.has(sha) && !cut.has(sha) && !refusedBefore.has(`${cwd} ${sha}`));
  for (const { sha } of nodes) seen.add(sha);
  const read = new Map<string, ObservedCommit>();
  for (const stretch of stretches(cwd, parentsFirst(nodes))) {
    await readStretch(cwd, stretch, ignore, read, answers, signal);
  }
  return nodes.reverse().flatMap(({ sha, made, by }) => {
    const commit = read.get(sha);
    return commit === undefined ? [] : [{ ...commit, made, by, tip }];
  });
}
