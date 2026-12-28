/**
 * git/folders.ts: the folders one repository is worked on in, and which commits were made in
 * each. Every worktree has its own HEAD and its own log of where that HEAD has been.
 *
 * PRIVACY: folders, branch names and shas here are LOCAL ONLY. The HEAD log also holds a
 * name, an address and the first line of each message; they are read past and DISCARDED.
 */
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { NoAnswer } from "../answer-limit.ts";
import { readTextIfExists } from "../fs-utils.ts";
import { changedFiles, type FileChange } from "./history.ts";
import { EMPTY_TREE_SHA1, EMPTY_TREE_SHA256, exitStatusOf, git, GIT_HISTORY_TIMEOUT_MS } from "./runner.ts";

export interface Worktree {
  folder: string;
  head: string;
  /** Null when HEAD is detached. */
  branch: string | null;
}

/** The worktrees of the repository at `cwd`, the main one first, also those whose folder is
 *  gone. The head of one on a branch without a commit is empty. Null when git refuses, and `NoAnswer` is thrown when
 *  it does not answer. */
export async function listWorktrees(cwd: string, stop: AbortSignal): Promise<Worktree[] | null> {
  const out = await git(
    cwd,
    ["worktree", "list", "--porcelain"],
    { stop, limitMs: GIT_HISTORY_TIMEOUT_MS, mustAnswer: true },
  );
  if (out === null) return null;
  return out.split("\n\n").flatMap((block) => {
    const value = (name: string): string | undefined =>
      block.split("\n").find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
    const folder = value("worktree");
    const head = value("HEAD");
    if (folder === undefined || head === undefined) return [];
    return [{ folder, head: /^0+$/.test(head) ? "" : head, branch: value("branch") ?? null }];
  });
}

/** The same without git, which looks into each of them and never ends when one is on a drive that
 *  hangs. `path` is where git keeps what they share. Where only git can say what HEAD is, as when
 *  it keeps the branches in a table, that is empty. */
export function worktreesOnDisk(path: string): Worktree[] {
  const read = (file: string): string | null => {
    try {
      return readFileSync(file, "utf8").trimEnd();
    } catch {
      return null;
    }
  };
  let names: string[] = [];
  try {
    names = readdirSync(join(path, "worktrees"));
  } catch {
    // it has none
  }
  const linked = names.map((name) => join(path, "worktrees", name));
  const packed = read(join(path, "packed-refs"))?.split("\n") ?? [];
  const tipOf = (ref: string): string | undefined =>
    read(join(path, ref)) ?? packed.find((line) => line.endsWith(` ${ref}`))?.split(" ")[0];
  return [path, ...linked].flatMap((own) => {
    const place = own === path ? path : read(join(own, "gitdir"));
    const at = read(join(own, "HEAD"));
    if (place === null || at === null) return [];
    const branch = /^ref: (.*)$/.exec(at)?.[1] ?? null;
    const tip = branch === null ? at : tipOf(branch);
    const head = tip !== undefined && /^[0-9a-f]{40,64}$/.test(tip) ? tip : "";
    return [{ folder: basename(place) === ".git" ? dirname(resolve(own, place)) : place, head, branch }];
  });
}

export interface Branch {
  /** As in "refs/heads/main". */
  ref: string;
  tip: string;
  /** COMMITTER time of the newest commit, epoch ms. */
  made: number;
}

/** Every local branch, or every one that was fetched. Null when git could not say. */
export async function listBranches(
  cwd: string,
  which: "refs/heads" | "refs/remotes",
  stop: AbortSignal,
): Promise<Branch[] | null> {
  let out = await git(cwd, [
    "for-each-ref",
    "--format=%(objectname) %(committerdate:unix) %(refname)",
    which,
  ], { stop, limitMs: GIT_HISTORY_TIMEOUT_MS, mustAnswer: true });
  if (out === null && which === "refs/heads") {
    // One that names a commit that is not there ends the whole list. This leaves it out.
    const root = await rootCommit(cwd, stop);
    if (root !== null) {
      out = await git(cwd, [
        "branch",
        "--contains",
        root,
        "--format=%(objectname) %(committerdate:unix) %(refname)",
      ], { stop, limitMs: GIT_HISTORY_TIMEOUT_MS, mustAnswer: true });
    }
  }
  if (out === null && which === "refs/remotes") {
    const root = await rootCommit(cwd, stop);
    if (root !== null) {
      out = await git(cwd, [
        "branch",
        "-a",
        "--contains",
        root,
        "--format=%(objectname) %(committerdate:unix) %(refname)",
      ], { stop, limitMs: GIT_HISTORY_TIMEOUT_MS, mustAnswer: true });
    }
  }
  if (out === null) return null;
  return out.split("\n").flatMap((line) => {
    const [tip = "", made, ref] = line.split(" ");
    return ref?.startsWith(which) ? [{ ref, tip, made: Number(made) * 1000 }] : [];
  });
}

/** Whether no local branch has `sha` any more. `tip` is a commit that is known to be there.
 *  Null when git could not say, and `NoAnswer` is thrown when it does not answer. */
export async function leftEveryBranch(
  cwd: string,
  sha: string,
  tip: string,
  stop: AbortSignal,
): Promise<boolean | null> {
  const out = await git(
    cwd,
    ["branch", "--contains", sha, "--format=%(refname)"],
    { stop, limitMs: GIT_HISTORY_TIMEOUT_MS, mustAnswer: true },
  );
  if (out === "") return true;
  let having = out?.split("\n");
  if (having === undefined) {
    // Git refuses to look for a commit that is no longer there, and that is a yes as long as
    // it still finds the others.
    const missing = await exitStatusOf((onExit) =>
      git(cwd, ["cat-file", "-e", `${sha}^{commit}`], { stop, onExit, limitMs: GIT_HISTORY_TIMEOUT_MS }),
    );
    if (missing === null) throw new NoAnswer("git did not answer");
    if (missing !== 0) {
      const found = await exitStatusOf((onExit) =>
        git(cwd, ["cat-file", "-e", `${tip}^{commit}`], { stop, onExit, limitMs: GIT_HISTORY_TIMEOUT_MS }),
      );
      return found === 0 ? true : null;
    }
    const branches = await listBranches(cwd, "refs/heads", stop);
    if (branches === null) return null;
    having = ["HEAD", ...new Set(branches.map((branch) => branch.tip))];
  }
  // A branch that is damaged ends that search, or is said to have what it has not, as git's
  // version is. It counts as one that has not: nobody can read the commit there.
  for (const ref of having) {
    // A HEAD that is on no branch is listed as well, by a name that is none.
    if (ref.startsWith("(")) return false;
    const status = await exitStatusOf((onExit) =>
      git(cwd, ["merge-base", "--is-ancestor", sha, ref], { stop, onExit, limitMs: GIT_HISTORY_TIMEOUT_MS }),
    );
    if (status === null) throw new NoAnswer("git did not answer");
    if (status === 0) return false;
  }
  return true;
}

/** The commit that the history of `head` began with, by which two clones are known to be one
 *  repository. Null when git refuses, and `NoAnswer` is thrown when it does not answer. */
export async function rootCommit(cwd: string, stop: AbortSignal, head = "HEAD"): Promise<string | null> {
  const out = await git(
    cwd,
    ["rev-list", "--max-parents=0", head],
    { stop, limitMs: GIT_HISTORY_TIMEOUT_MS, mustAnswer: true },
  );
  return out?.split("\n").sort()[0] || null;
}

/** Whether the repository in `cwd` has `object`, as a commit or a file of one. `NoAnswer` is
 *  thrown when git does not say. */
export async function hasObject(cwd: string, object: string, stop: AbortSignal): Promise<boolean> {
  let status: number | null = null;
  await git(cwd, ["cat-file", "-e", object], {
    stop,
    limitMs: GIT_HISTORY_TIMEOUT_MS,
    mustAnswer: true,
    onExit: (code) => {
      status = code;
    },
  });
  return status === 0;
}

/** Whether a repository has no commit yet. False when git cannot read it, and `NoAnswer` is thrown
 *  when it does not answer. */
export async function hasNoCommit(cwd: string, stop: AbortSignal): Promise<boolean> {
  const limits = { stop, limitMs: GIT_HISTORY_TIMEOUT_MS, mustAnswer: true };
  let status: number | null = null;
  await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], {
    ...limits,
    onExit: (code) => {
      status = code;
    },
  });
  if (status !== 1) return false;
  // HEAD can be on a new branch without one, or on a damaged one, beside others that have theirs.
  return (await git(cwd, ["for-each-ref", "--format=%(objectname)"], limits)) === "";
}

/** Where git keeps what belongs to the folder alone, and what its worktrees share. Null when
 *  there is no repository in it. */
export function gitFolders(folder: string): { own: string; shared: string } | null {
  try {
    const entry = join(folder, ".git");
    if (statSync(entry).isDirectory()) {
      const own = realpathSync(entry);
      return { own, shared: own };
    }
    const own = realpathSync(resolve(folder, readFileSync(entry, "utf8").replace(/^gitdir: |\n$/g, "")));
    try {
      const shared = readFileSync(join(own, "commondir"), "utf8").trimEnd();
      return { own, shared: realpathSync(resolve(own, shared)) };
    } catch {
      return { own, shared: own }; // a submodule shares nothing
    }
  } catch {
    return null;
  }
}

/** The commits at which the history of a shallow clone is cut off. Git shows them without the
 *  parents they have, as if they had added every file. */
export function cutOffAt(folder: string): Set<string> {
  const shared = gitFolders(folder)?.shared;
  const text = shared === undefined ? null : readTextIfExists(join(shared, "shallow"));
  return new Set(text?.split("\n"));
}

/** Whether the folder with this git folder is in the middle of a rebase, which has its
 *  commits half made and no branch on them. */
export function isRebasing(own: string): boolean {
  return ["rebase-merge", "rebase-apply"].some((name) => existsSync(join(own, name)));
}

/** How a commit became the HEAD of a folder. */
export interface HeadMove {
  /** HEAD before it. */
  from: string;
  /** Epoch ms. */
  at: number;
  /**
   * `made`: committed there, from the files as they were.
   * `amended`: the same, in place of the commit that was HEAD before.
   * `copied`: made there from a commit that was there before, by a cherry-pick or `am`.
   * `rebased`: the same by a rebase, whose copy stands in the place of the commit.
   * `moved`: made elsewhere, or earlier.
   * `unknown`: by a tool that does not say.
   */
  how: "made" | "amended" | "copied" | "rebased" | "moved" | "unknown";
  /** Whether git had stopped before it made a copy, as at a conflict that somebody settled. */
  stopped?: true;
}

export interface HeadLog {
  /** Where HEAD was last. It is elsewhere by now when a tool moves it that keeps no log. */
  head: string;
  /** Epoch ms from which on the log is complete. */
  since: number;
  /** Epoch ms of its first entry: with a log that is whole, when the folder was made. */
  began: number;
  /** Epoch ms of the last entry that put it at another commit, 0 when none did. */
  movedAt: number;
  /** The mail addresses of who moved it. Compared here and thrown away, never stored. */
  by: Set<string>;
  moves: Map<string, HeadMove>;
  /** Where a reset put HEAD, to where it was before. */
  resets: Map<string, string>;
}

/** How much of a HEAD log is read: its newest few thousand entries. */
const HEAD_LOG_BYTES = 1024 * 1024;

function howMoved(message: string): HeadMove["how"] {
  if (/^commit \(amend\)/.test(message)) return "amended";
  if (/^(?:commit \(cherry-pick\)|cherry-pick|am\b)/.test(message)) return "copied";
  if (/^(?:commit|revert)\b/.test(message)) return "made";
  if (/^(?:rebase|pull)\b.*\((?:pick|reword|edit|squash|fixup|continue)\)/.test(message)) return "rebased";
  if (/^(?:checkout|clone|reset|merge|pull|rebase|fetch|branch|Branch|initial pull)\b/.test(message)) return "moved";
  return "unknown";
}

/** The log of the HEAD of one folder, by its own git folder, or of a branch. Null when git keeps none. */
export function readHeadLog(own: string, ref = "HEAD"): HeadLog | null {
  let text: string;
  let whole: boolean;
  try {
    const file = openSync(join(own, "logs", ref), "r");
    try {
      const { size } = fstatSync(file);
      const buffer = Buffer.alloc(Math.min(size, HEAD_LOG_BYTES));
      const length = readSync(file, buffer, 0, buffer.length, size - buffer.length);
      text = buffer.toString("utf8", 0, length);
      whole = size === buffer.length;
    } finally {
      closeSync(file);
    }
  } catch {
    return null;
  }
  const moves = new Map<string, HeadMove>();
  const resets = new Map<string, string>();
  const people = new Set<string>();
  let began: number | null = null;
  let since = 0;
  let movedAt = 0;
  let head = "";
  for (const line of text.split("\n")) {
    const entry = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) .*<(.*)> (\d+) [-+]\d+(?:\t(.*))?$/s.exec(line);
    if (entry === null) continue;
    const [, from = "", sha = "", by = "", seconds, message = ""] = entry;
    people.add(by);
    if (began === null) {
      began = Number(seconds) * 1000;
      since = whole && /^0+$/.test(from) ? 0 : began;
    }
    head = sha;
    if (from !== sha) movedAt = Number(seconds) * 1000;
    if (from !== sha && message.startsWith("reset:")) resets.set(sha, from);
    // A worktree that is new begins with an entry that says nothing.
    const how = message === "" && /^0+$/.test(from) ? "moved" : howMoved(message);
    // It stays made here when HEAD comes back to it.
    if (moves.has(sha) && how === "moved") continue;
    const stopped = /^commit \(cherry-pick\)|^(?:rebase|pull)\b.*\(continue\)/.test(message);
    moves.set(sha, { from, at: Number(seconds) * 1000, how, ...(stopped ? { stopped } : {}) });
  }
  return began === null ? null : { head, since, began, movedAt, by: people, moves, resets };
}

/** The files that a commit changed: all it has when it is the first of its repository. Null when
 *  git refuses, and `NoAnswer` is thrown when it does not answer. LOCAL ONLY. */
export async function filesOfCommit(
  cwd: string,
  sha: string,
  stop: AbortSignal,
): Promise<Map<string, FileChange> | null> {
  const changed = await changedFiles(cwd, `${sha}^`, sha, stop);
  if (changed !== null) return changed;
  // The oldest of a shallow clone looks like the first too, and what it changed is not known.
  if ((await hasObject(cwd, `${sha}^^{commit}`, stop)) || cutOffAt(cwd).has(sha)) return null;
  return await changedFiles(cwd, sha.length === 64 ? EMPTY_TREE_SHA256 : EMPTY_TREE_SHA1, sha, stop);
}

/**
 * The lines that a commit added to one file, without those that have no letter and no digit:
 * a brace or an empty line is in every file. A file that the commit renamed would be all new to
 * git without its old name, which is looked for in `changes`, what the commit changed. Null when
 * git refuses, and `NoAnswer` is thrown when it does not answer. LOCAL ONLY.
 */
export async function addedLines(
  cwd: string,
  sha: string,
  path: string,
  stop: AbortSignal,
  changes = (): Promise<Map<string, FileChange> | null> => changedFiles(cwd, `${sha}^`, sha, stop),
): Promise<string[] | null> {
  const patch = (base: string, from: string): Promise<string | null> =>
    git(cwd, [
      "--literal-pathspecs",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "-U0",
      base,
      sha,
      "--",
      from,
      path,
    ], { stop, limitMs: GIT_HISTORY_TIMEOUT_MS, mustAnswer: true });
  let text = await patch(`${sha}^`, path);
  if (text !== null && /^new file mode /m.test(text.split("\n@@", 1)[0]!)) {
    const from = (await changes())?.get(path)?.from;
    if (from !== undefined) text = await patch(`${sha}^`, from);
  }
  if (text === null) {
    // The first commit of a repository has none before it.
    const parent = await exitStatusOf((onExit) =>
      git(cwd, ["cat-file", "-e", `${sha}^^{commit}`], { stop, onExit, limitMs: GIT_HISTORY_TIMEOUT_MS }),
    );
    if (parent === null) throw new NoAnswer("git did not answer");
    if (parent === 0 || cutOffAt(cwd).has(sha)) return null;
    text = await patch(sha.length === 64 ? EMPTY_TREE_SHA256 : EMPTY_TREE_SHA1, path);
  }
  if (text === null) return null;
  const lines = text.slice(text.indexOf("\n@@")).split("\n");
  return lines.filter((line) => line.startsWith("+") && /[\p{L}\p{N}]/u.test(line));
}
