/**
 * The resource ledger's git reader (ADR 011 decision 4). Read-only by
 * construction: only the calls in LEDGER_CALLS run, each exactly as written
 * there, with operands only where an object id, a ref or a path after `--`
 * goes, and one
 * more, fixed and with no operand: GUARD_CALL, the `rev-parse` guardedContent
 * runs before `status`. Each runs with `GIT_OPTIONAL_LOCKS=0` (so `status` never takes the index lock a live
 * session needs) and `core.fsmonitor=false` (so no filesystem monitor daemon
 * starts on a repository the developer never asked to watch). The daemon's own
 * git variables are never passed on. `git worktree prune` never runs: pruning
 * while a session's worktree folder is missing drops metadata that session
 * still uses, so a prunable worktree is reported, never repaired. Git never
 * runs in a privacy-protected folder (../privacy.ts), nor through a symlink
 * into one: the folder is resolved by the guard first and git gets the real
 * one.
 *
 * No command a repository configures ever runs. No option a caller does not
 * use is accepted, so none that runs one can be: `--alternate-refs` runs
 * `core.alternateRefsCommand`; a `%G` or `%(signature` atom runs
 * `gpg.program`; and a pretty format's name can be one the repository defines
 * to hold such an atom, so no `--pretty` or `--format` runs but the one fixed
 * refs format, whose atoms run nothing. A clean, smudge or process
 * filter runs only on a path whose attributes name it, so every call reads
 * attributes from the empty tree (`--attr-source`), with no global or system
 * attributes file. Two things that option does not cover are checked before
 * `status`, the one call that reads a work tree file's content and so may
 * convert it, in guardedContent:
 * - Git still reads `info/attributes` from the repository itself, so the call
 *   runs only when neither git dir holds one.
 * - The empty tree is named as a SHA-1 repository names it. In a repository
 *   of another object format those forty characters are no object's name, so
 *   git reads them as a ref's: a ref of that name, made any way a ref can be,
 *   gives its own tree's attributes, and a filter they name would run. So
 *   outside a SHA-1 repository no such call runs at all: no answer.
 * A git too old for `--attr-source` (before 2.41) fails every call. The
 * scanner then skips each repository whole: its worktrees, dependencies and
 * build outputs are not found, and skipped.ts says so beside what was.
 * Rows a newer git found stay, and nothing git would vouch for is safe. An
 * answer from `status` rests on git's own comparison of sizes and times, as
 * in any repository: a file rewritten to the same size, its modification time
 * set back within the second its change time was recorded, reads clean. No
 * call here ever fetches: in a partial clone, an object that was never
 * fetched makes the call fail, which is no answer.
 *
 * Every answer describes the repository's own objects: no replace ref stands
 * in for one (`GIT_NO_REPLACE_OBJECTS`, which `core.useReplaceRefs` does not
 * override), and no grafts file gives a commit other parents (`GIT_GRAFT_FILE`
 * names a path that cannot exist). Either could make an unpushed HEAD read
 * pushed and merged, and a replaced HEAD makes `status` compare the index with
 * another commit's tree. A shallow file only takes parents away, so it can
 * make HEAD read unmerged, or count fewer unpushed commits, but never read
 * pushed or merged when it is not: HEAD itself is still counted. Taking
 * parents away can also make a pushed, merged HEAD read unpushed and
 * unmerged: a shallow boundary at the remote tip cuts the tip off from a HEAD
 * below it. That fails closed (re-check of b7316c93, finding 3).
 */
import { existsSync, lstatSync } from "node:fs";
import { join, normalize } from "node:path";
import { runCapture, type CaptureResult } from "./platform/exec.ts";
import { defaultPrivacyGuard, type PrivacyGuard } from "./privacy.ts";

export const GIT_ENVIRONMENT: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  // No system-wide attributes file: it could name a filter.
  GIT_ATTR_NOSYSTEM: "1",
  // A partial clone's missing object is never fetched: fetching runs the remote's configured upload-pack and writes a pack.
  GIT_NO_LAZY_FETCH: "1",
  // No transport at all, whatever the repository's protocol settings say, for a git that ignores the line above.
  GIT_ALLOW_PROTOCOL: "none",
  // The repository's own objects: no replace ref stands in for one.
  GIT_NO_REPLACE_OBJECTS: "1",
  // No grafts file: /dev/null is no folder, so this path never exists, git reads none and says nothing (an existing empty file prints a deprecation hint on every call).
  GIT_GRAFT_FILE: "/dev/null/grafts",
};

/** The empty tree's name in a SHA-1 repository; attributes are read from it, so none are set. */
export const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** The one object format in which EMPTY_TREE_SHA1 names the empty tree, as `rev-parse --show-object-format` spells it. */
export const GUARDED_OBJECT_FORMAT = "sha1";

/** Options before the subcommand on every call. */
export const GIT_GLOBAL_ARGS: readonly string[] = [`--attr-source=${EMPTY_TREE_SHA1}`];
export const GIT_CONFIG_ARGS: readonly string[] = ["-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null"];

/** Where an accepted call takes an operand: an object id, a ref, or a path after `--`. */
const OID = Symbol("oid");
const REF = Symbol("ref");
const PATH = Symbol("path");
type Slot = string | typeof OID | typeof REF | typeof PATH;

/** The refs format the worktree evidence reads; its three atoms run nothing. */
export const REFS_FORMAT = "--format=%(refname)%00%(symref)%00%(upstream:remotename)";

/**
 * Every call a caller may ask runGit for, and the only ones it runs but
 * GUARD_CALL, the one fixed call guardedContent makes itself. `ls-files`
 * reads the index and folder listings, `check-ignore` ignore rules, `status`
 * work tree content (through guardedContent), the rest the repository. A
 * call matches when it has exactly these words in this order, an operand
 * standing in for each slot. `rev-list` and `merge-base` are asked about the
 * commit `status` reported (its branch.oid), never HEAD, which may have moved
 * since (re-check of b7316c93, finding 1). The second `rev-list` is
 * `remove_worktree`'s question about a commit only the worktree's HEAD reflog
 * names (actions/worktree.ts `reflogOnly`): counted against the branches,
 * tags and remote branches a worktree's removal leaves in place, never
 * against `--all`, which holds the worktree's own HEAD and refs too.
 */
export const LEDGER_CALLS: ReadonlyArray<readonly Slot[]> = [
  ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"],
  ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"],
  ["ls-files", "-v", "-s", "-z"],
  ["ls-files", "-z", "--", PATH],
  ["ls-files", "--error-unmatch", "--", PATH],
  ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
  ["check-ignore", "-q", "--", PATH],
  ["for-each-ref", REFS_FORMAT, "refs/remotes"],
  ["for-each-ref", REFS_FORMAT, "refs/remotes", REF],
  ["rev-list", "--count", OID, "--not", "--remotes"],
  ["rev-list", "--count", OID, "--not", "--branches", "--tags", "--remotes"],
  ["merge-base", "--is-ancestor", OID, REF],
  ["worktree", "list", "--porcelain", "-z"],
  ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--ignore-submodules=all"],
];

/**
 * A full ref name, as git's own rules allow one, so never an option and never
 * revision syntax: no control character, space, `~ ^ : ? * [ \`, `..` or
 * `@{`.
 */
function isRefName(arg: string): boolean {
  return /^refs\/[^\u0000-\u0020\u007f~^:?*[\\]+$/.test(arg) && !arg.includes("..") && !arg.includes("@{");
}

/** A whole object id as a SHA-1 or SHA-256 repository spells it: never an option, a ref, an abbreviation or revision syntax. */
function isObjectId(arg: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(arg);
}

function isLedgerCall(args: readonly string[]): boolean {
  return LEDGER_CALLS.some(
    (call) =>
      call.length === args.length &&
      call.every((slot, index) => {
        const arg = args[index]!;
        if (slot === OID) return isObjectId(arg);
        if (slot === REF) return isRefName(arg);
        // A path slot always follows `--`, so nothing in it is read as an option.
        if (slot === PATH) return arg.length > 0 && !arg.includes("\0");
        return arg === slot;
      }),
  );
}

/**
 * The one call outside LEDGER_CALLS: guardedContent's own, before `status`,
 * fixed, with no operand, reading no work tree file. A caller cannot ask for it.
 */
export const GUARD_CALL: readonly string[] = ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-object-format"];

/** The one call that reads work tree content, and so may convert it; it runs only through guardedContent. */
const CONTENT_SUBCOMMAND = "status";

export interface GitOptions {
  timeoutMs: number;
  maxBytes?: number;
  /** The git binary; tests point it at a fake. */
  git?: string;
  /** The privacy guard; this machine's by default. */
  guard?: Pick<PrivacyGuard, "resolve">;
  /** A folder git must not look for a repository in or above (GIT_CEILING_DIRECTORIES); none by default. */
  ceiling?: string;
  /** Ends the git that runs, and starts none once it has aborted. */
  signal?: AbortSignal | undefined;
}

function spawnGit(real: string, args: readonly string[], options: GitOptions, timeoutMs: number): Promise<CaptureResult | null> {
  return runCapture(options.git ?? "git", [...GIT_GLOBAL_ARGS, "-C", real, ...GIT_CONFIG_ARGS, ...args], {
    timeoutMs,
    maxBytes: options.maxBytes ?? 8 * 1024 * 1024,
    signal: options.signal,
    env: options.ceiling === undefined ? GIT_ENVIRONMENT : { ...GIT_ENVIRONMENT, GIT_CEILING_DIRECTORIES: options.ceiling },
  });
}

const answered = (result: CaptureResult | null): result is CaptureResult => result !== null && result.status !== null && result.status < 128;

/**
 * The lines of an answer to a `rev-parse` asked for `count` values, or null.
 * Git prints a path as it is, newlines and all, so a path holding one would
 * shift every value after it. An answer is read only when it is exactly
 * `count` lines, each ended by a newline, none of them empty, and nothing
 * after the last: then no value held a newline.
 */
export function revParseLines(stdout: string, count: number): string[] | null {
  if (!stdout.endsWith("\n")) return null;
  const lines = stdout.slice(0, -1).split("\n");
  return lines.length === count && lines.every((line) => line.length > 0) ? lines : null;
}

/** Whether `dir` has no `info/attributes`, read through the guard; false when that cannot be checked. */
function noInfoAttributes(dir: string, guard: Pick<PrivacyGuard, "resolve">): boolean {
  const real = guard.resolve(dir);
  if (real === null) return false;
  try {
    lstatSync(join(real, "info", "attributes"));
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

/**
 * Whether a git call that reads work tree content may run in `real`, a folder
 * the privacy guard has already resolved: only in a SHA-1 repository, where
 * `--attr-source` names the empty tree and nothing else, and only when
 * neither its git dir nor its common dir holds `info/attributes`, the one
 * attributes file that option does not replace. One `rev-parse` (GUARD_CALL),
 * which reads no file's content, answers all three within `timeoutMs`. False
 * when git cannot name the format or the dirs, names a dir as a relative
 * path, names another format, either dir holds the file, or it cannot be
 * checked; so a repository whose path holds a newline is refused
 * (revParseLines). guardedContent runs status only when this is true, and the
 * action runner asks it before the one git call it makes that reads content.
 */
export async function guardedContentAllowed(
  real: string,
  options: GitOptions,
  guard: Pick<PrivacyGuard, "resolve"> = options.guard ?? defaultPrivacyGuard(),
): Promise<boolean> {
  const facts = await spawnGit(real, GUARD_CALL, { ...options, maxBytes: 64 * 1024 }, options.timeoutMs);
  if (!answered(facts) || facts.status !== 0) return false;
  const lines = revParseLines(facts.stdout, 3);
  if (lines === null) return false;
  const [gitDir, commonDir, format] = lines as [string, string, string];
  if (format !== GUARDED_OBJECT_FORMAT) return false;
  if (!gitDir.startsWith("/") || !commonDir.startsWith("/")) return false;
  return noInfoAttributes(gitDir, guard) && noInfoAttributes(commonDir, guard);
}

/**
 * A call that reads work tree content, in `real`, run only where
 * guardedContentAllowed says it may, both calls sharing `timeoutMs`. Null
 * wherever that refuses it.
 */
async function guardedContent(
  real: string,
  args: readonly string[],
  options: GitOptions,
  guard: Pick<PrivacyGuard, "resolve">,
): Promise<CaptureResult | null> {
  const deadline = Date.now() + options.timeoutMs;
  if (!(await guardedContentAllowed(real, options, guard))) return null;
  const left = deadline - Date.now();
  if (left <= 0) return null;
  return spawnGit(real, args, options, left);
}

/**
 * Run one of the ledger's git calls in `dir`. Null when the call is not one
 * of LEDGER_CALLS (nothing runs), the folder is missing, git fails fatally
 * (exit 128 or more), times out, or overflows. Other exit codes are answers
 * (`merge-base --is-ancestor` exits 1 for "no") and come back with the output.
 * A call that reads work tree content runs only through guardedContent,
 * within the same `timeoutMs`, and is null wherever that refuses it.
 */
export async function runGit(
  dir: string,
  args: readonly string[],
  options: GitOptions,
): Promise<CaptureResult | null> {
  if (!isLedgerCall(args)) return null;
  const guard = options.guard ?? defaultPrivacyGuard();
  // Resolved before anything touches it; protected or unresolvable runs nothing.
  const real = guard.resolve(dir);
  if (real === null || !existsSync(real)) return null;
  const result = args[0] === CONTENT_SUBCOMMAND ? await guardedContent(real, args, options, guard) : await spawnGit(real, args, options, options.timeoutMs);
  return answered(result) ? result : null;
}

export interface WorktreeEntry {
  path: string;
  head: string | null;
  /** Branch name without `refs/heads/`, or null when detached. */
  branch: string | null;
  /** The repository's main checkout (git lists it first). */
  main: boolean;
  bare: boolean;
  locked: boolean;
  /** Its folder or gitdir is gone. Reported, never pruned. */
  prunable: boolean;
}

/**
 * Parse `git worktree list --porcelain -z`. Each field ends in a NUL and each
 * worktree in an empty field, so a path, or a lock reason, is read whole,
 * newlines and all. Without `-z` git prints a path holding a newline as it
 * is, and the lines after it read as fields or as another worktree. Null for
 * a listing not in that shape: one that does not end in a NUL, a worktree left
 * open at the end, or a block that does not start with its path.
 */
export function parseWorktreeList(stdout: string): WorktreeEntry[] | null {
  const fields = stdout.split("\0");
  if (fields.pop() !== "") return null;
  const out: WorktreeEntry[] = [];
  let entry: WorktreeEntry | null = null;
  for (const field of fields) {
    if (field === "") {
      if (entry === null) return null;
      out.push(entry);
      entry = null;
    } else if (entry === null) {
      if (!field.startsWith("worktree ")) return null;
      entry = { path: normalize(field.slice("worktree ".length)), head: null, branch: null, main: out.length === 0, bare: false, locked: false, prunable: false };
    } else if (field.startsWith("HEAD ")) entry.head = field.slice(5).trim() || null;
    else if (field.startsWith("branch ")) entry.branch = field.slice(7).replace(/^refs\/heads\//, "");
    else if (field === "bare") entry.bare = true;
    else if (field === "locked" || field.startsWith("locked ")) entry.locked = true;
    else if (field === "prunable" || field.startsWith("prunable ")) entry.prunable = true;
  }
  return entry === null ? out : null;
}

/**
 * Whether git refuses `--attr-source` (before 2.41), so that every call here fails. Only an
 * option git does not know ends it with 129. False when the folder or git cannot be read.
 */
export async function refusesAttrSource(toplevel: string, options: GitOptions): Promise<boolean> {
  const real = (options.guard ?? defaultPrivacyGuard()).resolve(toplevel);
  if (real === null || !existsSync(real)) return false;
  return (await spawnGit(real, GUARD_CALL, { ...options, maxBytes: 64 * 1024 }, options.timeoutMs))?.status === 129;
}

/**
 * Every worktree of the repository at `toplevel`, main checkout first. Null
 * when git cannot say, a git older than 2.36 (no `-z`) included.
 */
export async function listWorktrees(toplevel: string, options: GitOptions): Promise<WorktreeEntry[] | null> {
  const result = await runGit(toplevel, ["worktree", "list", "--porcelain", "-z"], options);
  if (result === null || result.status !== 0) return null;
  return parseWorktreeList(result.stdout);
}

/**
 * The directories git ignores in one worktree, relative to it and sorted. Git
 * does not descend into them, so this costs one listing of what is tracked or
 * untracked, not a walk of what is ignored. Git also names an untracked parent
 * that holds nothing but ignored content (`packages/` above
 * `packages/web/node_modules/`); those parents are dropped. Null when git
 * cannot say.
 */
export async function ignoredDirectories(worktree: string, options: GitOptions): Promise<string[] | null> {
  const result = await runGit(
    worktree,
    ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    options,
  );
  if (result === null || result.status !== 0) return null;
  const dirs = result.stdout
    .split("\0")
    .filter((entry) => entry.endsWith("/") && entry.length > 1)
    .sort();
  // Sorted, a parent comes right before the first of its children.
  return dirs
    .filter((entry, index) => !(dirs[index + 1]?.startsWith(entry) ?? false))
    .map((entry) => entry.slice(0, -1));
}
