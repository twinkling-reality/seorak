/**
 * undone-edits.ts: which edits are not in the files any more, because they were taken back with
 * `git checkout` or a dropped stash, or the new file was deleted. A later commit of the file
 * does not have them, whoever made it.
 *
 * Nothing says when an edit is undone. So a sweep asks git which files differ from HEAD. One
 * that did in the look before and does not now, with HEAD in its place all the time, has
 * nothing in it that was not committed. Only that counts: a file that never differed can be
 * ignored, and after a commit it is the commit that has the edits. What is undone before any
 * look is not seen, and changes kept in a patch file count as undone.
 *
 * PRIVACY: folders and paths are LOCAL ONLY.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentId } from "@seorak/types";
import { lstatOrNull } from "./fs-utils.ts";
import { type ChangedPaths, changedPaths, gitFolders, isRebasing, readHeadLog } from "./git.ts";
import { LEDGER_RETENTION_DAYS } from "./ledger.ts";

/** What the looks at a folder saw. */
export interface FolderLook {
  /** Epoch ms from just before the last one. */
  at: number;
  /** Where HEAD was then. */
  head: string;
  /** What was not as in HEAD then. */
  tracked: string[];
  untracked: string[];
  /** File, or folder with a slash at its end, to when nothing was left of the edits in it. */
  undone: Record<string, number>;
}

/** The most changed files that are remembered of one folder. */
const CHANGED_CAP = 5_000;

/** How long a sweep goes on to another folder of a repository. Its credit is saved after that,
 *  and the folders that are left go first in the next one. */
const LOOKS_BUDGET_MS = 500;

/** How long git may look for changed files in one folder. */
const LOOK_LIMIT_MS = 5_000;

/** The agents whose edits are logged once they are in the file. The time of another's can be
 *  that of its request, which may have waited for a yes while the file was still unchanged. */
const LOGGED_ONCE_WRITTEN: ReadonlySet<AgentId> = new Set([
  "claude-code",
  "codex",
  "cursor",
  "gemini-cli",
]);

const isTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

/** What was saved of a look, or nothing when a part of it cannot be used. PURE. */
export function readLook(saved: Record<string, unknown>): FolderLook | undefined {
  const { at, head, tracked, untracked, undone } = saved;
  if (!Number.isFinite(at) || typeof head !== "string" || !isTexts(tracked) || !isTexts(untracked)) return undefined;
  if (typeof undone !== "object" || undone === null || !Object.values(undone).every(Number.isFinite)) return undefined;
  return { at: at as number, head, tracked, untracked, undone: undone as Record<string, number> };
}

/** Whether an edit of `path` at `at` was undone before a commit that was made at `until`. */
export function wasUndone(
  look: FolderLook | undefined,
  path: string,
  { agent, at }: { agent: AgentId; at: number },
  until: number,
): boolean {
  if (look === undefined || !LOGGED_ONCE_WRITTEN.has(agent)) return false;
  for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 2) + 1) {
    const known = path.slice(0, end);
    const undone = Object.hasOwn(look.undone, known) ? look.undone[known]! : 0;
    if (at <= undone && undone < until) return true;
  }
  return false;
}

/**
 * Look at the folders of a repository. `last` is what the looks before saw, and `newestEdit`
 * when a session last edited a file, epoch ms: a folder is looked at when that is later, or
 * when it had a change that can be gone. The one that waits longest goes first.
 */
export async function lookAtFolders(
  folders: string[],
  last: Record<string, FolderLook>,
  newestEdit: number,
  signal: AbortSignal,
): Promise<Record<string, FolderLook>> {
  const looks: Record<string, FolderLook> = {};
  const deadline = performance.now() + LOOKS_BUDGET_MS;
  const lastAt = (folder: string): number => last[folder]?.at ?? 0;
  // Also after the clock was ahead, or what was seen then would count when that time comes.
  for (const folder of [...folders].sort((a, b) => lastAt(a) - lastAt(b))) {
    const before = last[folder];
    const isDue =
      newestEdit > lastAt(folder) ||
      Date.now() < lastAt(folder) ||
      (before !== undefined && before.tracked.length + before.untracked.length > 0);
    const hasTime = performance.now() < deadline && !signal.aborted;
    const look = isDue && hasTime ? await lookAtFolder(folder, before, newestEdit, signal) : before;
    if (look !== undefined) looks[folder] = look;
  }
  return looks;
}

/** One look. It is `last` when git gives no answer, or when what is gone can come back. */
async function lookAtFolder(
  folder: string,
  last: FolderLook | undefined,
  newestEdit: number,
  signal: AbortSignal,
): Promise<FolderLook | undefined> {
  const at = Date.now();
  const git = gitFolders(folder);
  if (git === null || isKeptElsewhere(git)) return last;
  const now = await changedPaths(folder, LOOK_LIMIT_MS, signal);
  // While a commit's hooks run, what it leaves out can be in a file of theirs.
  if (now === null || now.isStaged || isKeptElsewhere(git)) return last;
  const log = readHeadLog(git.own);
  if (log === null) return last;

  const floor = at - LEDGER_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const undone = Object.entries(last?.undone ?? {}).filter(([, when]) => when >= floor && when <= at);
  // The log has whole seconds.
  if (last !== undefined && log.head === last.head && log.movedAt < last.at - 1000) {
    undone.push(...goneSince(folder, last, now).map((path): [string, number] => [path, at]));
  }
  const { tracked, untracked } = now.tracked.length + now.untracked.length > CHANGED_CAP ? NONE : now;
  const isSame = isDeepStrictEqual(
    [last?.head, last?.tracked, last?.untracked, Object.entries(last?.undone ?? {})],
    [log.head, tracked, untracked, undone],
  );
  // So that a turn in which nobody edited anything has nothing to save.
  if (isSame && last!.at >= newestEdit && last!.at <= at) return last;
  return { at, head: log.head, tracked, untracked, undone: Object.fromEntries(undone.slice(-CHANGED_CAP)) };
}

const NONE = { tracked: [], untracked: [] };

/** What differed from HEAD in `last` and does not now. A new file must be deleted for that: it
 *  can also be ignored from now on. */
function goneSince(folder: string, last: FolderLook, now: ChangedPaths): string[] {
  const left = new Set([...now.tracked, ...now.untracked]);
  return [
    ...last.tracked.filter((path) => !left.has(path)),
    ...last.untracked.filter((path) => !left.has(path) && lstatOrNull(join(folder, path)) === null),
  ];
}

/** Whether git, or a tool that it runs, can have edits of a folder that are not in its files. */
function isKeptElsewhere({ own, shared }: { own: string; shared: string }): boolean {
  return (
    isRebasing(own) ||
    existsSync(join(own, "index.lock")) ||
    existsSync(join(own, "MERGE_AUTOSTASH")) ||
    existsSync(join(shared, "logs", "refs", "stash"))
  );
}
