/**
 * work-folders.ts: every folder on this machine in which one repository is worked on.
 *
 * An edit is known by the full path of its file. So whoever asks which session wrote a commit
 * has to ask for the folder the commit was made in: the main checkout, one of its worktrees,
 * or a clone. The registry has room for one folder a repository, the last that a session
 * started in. The others are in the identity ledger, which keeps all it has seen, and in git,
 * which knows its worktrees.
 *
 * PRIVACY: folders are LOCAL ONLY.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  gitFolders,
  hasNoCommit,
  hasObject,
  type HeadLog,
  isRebasing,
  listWorktrees,
  readHeadLog,
  rootCommit,
  type Worktree,
  worktreesOnDisk,
} from "./git.ts";
import { folderAnswers, sortOutHanging } from "./folder-answer.ts";
import { lstatOrNull } from "./fs-utils.ts";
import type { GitAnswers } from "./git-answers.ts";
import { loadRepoIdentityLedger } from "./repo-identity.ts";

export interface WorkFolder extends Worktree {
  /** Null when git keeps no log of its HEAD, or some other tool moves it. */
  log: HeadLog | null;
  rebasing: boolean;
}

/** The folders that share one object store and one set of branches. */
export interface Store {
  /** Where git keeps both. */
  path: string;
  /** The folder to ask git in: the main checkout, which outlasts the worktrees made of it. */
  cwd: string;
  /** Those that are there, the one it was found by first. */
  folders: WorkFolder[];
}

export interface WorkFolders {
  /** The one with the registered folder first. */
  stores: Store[];
  /** Folders that are gone, the newest first. What was edited there can still be committed,
   *  or was and has not been looked at. */
  gone: string[];
  /** Whether git refused to read another clone, which can have what no other folder explains. */
  refused: boolean;
  /** Folders that do not answer. What is there is not known now, and can be again. */
  away: string[];
}

/** How many folders that are gone are remembered. Agents make worktrees by the hundred. */
const GONE_CAP = 20;

/** The folders the identity ledger has for a repository, the newest first. */
export function knownFolders(repoId: string): string[] {
  const { entries } = loadRepoIdentityLedger().ledger;
  return entries.filter((entry) => entry.repoId === repoId).flatMap((e) => e.toplevels).reverse();
}

/** A text that is another one when a HEAD of the repository has moved, or a worktree came or
 *  went. No git command is needed for it. */
export async function headLogs(repoId: string): Promise<string> {
  const { there } = await sortOutHanging(knownFolders(repoId));
  const stores = new Set(there.flatMap((folder) => gitFolders(folder)?.shared ?? []));
  const logs: string[] = [];
  for (const store of stores) {
    let worktrees: string[] = [];
    try {
      worktrees = readdirSync(join(store, "worktrees")).map((name) => join("worktrees", name));
    } catch {
      // it has none
    }
    for (const own of ["", ...worktrees]) {
      const path = join(store, own, "logs", "HEAD");
      const stats = lstatOrNull(path);
      if (stats !== null) logs.push(`${path} ${stats.size} ${stats.mtimeMs}`);
    }
  }
  return logs.sort().join("\n");
}

function real(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}

/** What HEAD is in the folder with this git folder: a branch by its name, or a commit. */
function headOf(own: string): string {
  try {
    return readFileSync(join(own, "HEAD"), "utf8");
  } catch {
    return "";
  }
}

/** Object store to the commit it began with, for which git walks its whole history. */
const roots = new Map<string, { place: string; root: string }>();

/** What tells the store at `path` from another repository that is put in its place. */
function placeOf(path: string): string {
  const stats = lstatOrNull(path);
  return `${stats?.dev} ${stats?.ino} ${stats?.birthtimeMs}`;
}

/** The commit that the store at `path` began with, asked in `cwd`, one of its folders, whose own
 *  git folder is `own`. */
async function rootOf(
  path: string,
  cwd: string,
  own: string,
  answers: GitAnswers,
): Promise<string | null> {
  // A branch can have a first commit of its own, as the pages of a project do.
  const place = `${placeOf(path)} ${headOf(own)}`;
  const known = roots.get(path);
  if (known?.place === place) return known.root;
  let root = await answers.ask((stop) => rootCommit(cwd, stop));
  if (root === null) {
    // A new branch has no commit yet, and the one that HEAD was on before has.
    const last = readHeadLog(own)?.head;
    if (last !== undefined) root = await answers.ask((stop) => rootCommit(cwd, stop, last));
  }
  // What is fetched later can be older than the first commit of a shallow clone.
  if (root !== null && !existsSync(join(path, "shallow"))) roots.set(path, { place, root });
  return root;
}

/** Everything in one store, or null when git could not say. `cwd` comes first in it. */
export async function readStore(
  path: string,
  cwd: string,
  known: Iterable<string>,
  answers: GitAnswers,
  isFirst = true,
): Promise<Store | null> {
  const isElsewhere = ({ head, log }: WorkFolder) => log !== null && log.head !== head;
  let folders = await readFolders(path, cwd, known, answers, isFirst);
  // A commit can have been made since git was asked, or some other tool moves HEAD.
  if (folders?.some(isElsewhere)) folders = await readFolders(path, cwd, known, answers, isFirst);
  if (folders === null) return null;
  for (const folder of folders) if (isElsewhere(folder)) folder.log = null;
  const asked = real(cwd);
  const main = folders[0]?.folder ?? cwd;
  folders.sort((a, b) => Number(b.folder === asked) - Number(a.folder === asked));
  return { path, cwd: main, folders };
}

/** The folders of a store, the main one first, each with the log it has. */
async function readFolders(
  path: string,
  cwd: string,
  known: Iterable<string>,
  answers: GitAnswers,
  isFirst: boolean,
): Promise<WorkFolder[] | null> {
  // `cwd` can be removed while this is at work, and its store knows the others.
  const onDisk = worktreesOnDisk(path);
  const { away } = await sortOutHanging(onDisk.map(({ folder }) => folder));
  const { missed } = answers;
  let worktrees: Worktree[] | null = onDisk;
  if (away.length === 0) {
    worktrees = await answers.ask((stop) => listWorktrees(existsSync(cwd) ? cwd : path, stop));
    // Of another clone nothing more is asked then, as it would be silent about all of it.
    if (answers.missed > missed && isFirst) worktrees = onDisk;
  }
  if (worktrees === null) return null;
  const folders: WorkFolder[] = [];
  for (const [index, worktree] of worktrees.entries()) {
    if (worktree.head === "" && worktrees === onDisk && existsSync(join(path, "reftable"))) return null; // only git knows
    if (!(await folderAnswers(worktree.folder))) continue;
    // For a submodule, and wherever else the files are not beside their `.git`, git names the
    // folder of the latter as the main one.
    if (index === 0 && gitFolders(worktree.folder) === null) {
      const main = [cwd, ...known].find((folder) => gitFolders(folder)?.own === path);
      worktree.folder = main ?? worktree.folder;
    }
    const own = gitFolders(worktree.folder)?.own;
    if (own === undefined) continue;
    await nextTurn();
    const log = readHeadLog(own);
    if (worktree.head === "") {
      // On a new branch, which has no commit yet. What was made here before is in the log.
      const last = log?.head;
      if (last === undefined) continue;
      if ((await answers.ask((stop) => hasObject(existsSync(cwd) ? cwd : path, `${last}^{commit}`, stop))) !== true) continue;
      worktree.head = last;
      worktree.branch = null;
    }
    folders.push({
      ...worktree,
      folder: real(worktree.folder),
      log,
      rebasing: isRebasing(own),
    });
  }
  return folders;
}

/**
 * Find the folders of a repository, beginning with `toplevel`, which has to be there, and
 * going on with `known`, some of which can be gone or hold something else by now. Null when git could not say what is in the first.
 */
export async function workFolders(
  toplevel: string,
  all: Iterable<string>,
  answers: GitAnswers,
): Promise<WorkFolders | null> {
  const { there: known, away } = await sortOutHanging(all);
  const here = gitFolders(toplevel);
  if (here === null) return null;
  const path = here.shared;
  const first = await readStore(path, toplevel, known, answers);
  if (first === null) return null;
  const stores = [first];
  const seen = new Set([path]);
  const gone: string[] = [];
  let refused = false;
  let root: string | null | undefined;
  // The first can be removed while this is at work.
  for (const folder of new Set([toplevel, ...known])) {
    const there = gitFolders(folder); // once: it can be on a drive that takes its time
    if (there === null) {
      if (gone.length < GONE_CAP) gone.push(folder);
      continue;
    }
    if (seen.has(there.shared)) continue;
    seen.add(there.shared);
    root ??= await rootOf(path, toplevel, here.own, answers);
    const other = root === null ? null : await rootOf(there.shared, folder, there.own, answers);
    if (root === null || other === null) {
      // One without a commit has nothing to be known by, and nothing was made there.
      const unknown = root === null ? toplevel : folder;
      refused ||= (await answers.ask((stop) => hasNoCommit(unknown, stop))) !== true;
      continue;
    }
    // A shallow clone begins later, and a merge can bring one of the two an older beginning.
    const has = (cwd: string, sha: string) =>
      answers.ask((stop) => hasObject(cwd, `${sha}^{commit}`, stop));
    if (other !== root && !(await has(toplevel, other)) && !(await has(folder, root))) continue;
    const store = await readStore(there.shared, folder, known, answers, false);
    if (store !== null) stores.push(store);
    else refused = true;
  }
  return { stores, gone, refused, away: away.slice(0, GONE_CAP) };
}
