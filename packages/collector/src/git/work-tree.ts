/**
 * git/work-tree.ts: the reads of a work tree's CONTENT (`git status`, `git diff`),
 * without running a command the repository configures, on every git since 2.31.
 *
 * To say whether a file changed, git may convert it first, and a conversion can be a
 * command: `.gitattributes` names a filter and the configuration holds what it runs.
 *
 * Since 2.41, `--attr-source=<empty tree>` hides the attributes, and no filter is ever
 * reached. An older git has no such option, so there this module lists the configured
 * filters (`contentGuard`) and empties every one of them for the read: an attribute alone
 * runs nothing. `info/attributes` is never hidden, so a repository that has one gets no
 * read of content, and neither does a SHA-256 one (`workTreeTop`).
 *
 * With a filter off, git compares the file as it is on the disk with the filtered
 * content it stored, and calls it changed whenever it has to look. `trackedChanges`
 * corrects that: a Git LFS file is compared by the pointer LFS would write, which
 * this module can compute itself, and any other filter's file has NO answer.
 *
 * Where the attributes count, `-diff`, `binary` or a diff driver makes git answer "binary"
 * for a text file, and a session can write that line itself. Such files are asked about
 * once more with `--text` (`hiddenFiles`).
 *
 * Where they are hidden, git no longer knows that a filter converts a file, and to compare
 * what is STAGED it may read the file on the disk in place of the staged content. So staged
 * files with a filter are compared where git finds no such file (`stagedChanges`). That is
 * what a commit would record, also where `git mv` took a file out of its filter and a plain
 * diff would read the disk.
 *
 * WHAT IS LEFT OPEN: a filter that is written into the configuration between the listing and
 * the read does run, on a git since 2.41 when `info/attributes` is written with it. Whoever
 * writes there can also make the user's next `git status` run it, but a writer in a sandbox
 * that the collector is not in gets out of it this way.
 *
 * Paths here are BYTES, one character for each: git's names need not be UTF-8, and two that
 * are not would become one. `pathText` and `pathBytes` convert.
 *
 * What the daemon's awaited reading of a diff needs too is written as steps (`GitSteps`): a
 * guard with a `stop` makes every call of its reads awaited.
 *
 * PRIVACY: configuration values, paths and file content are read in memory only.
 * Nothing but counts leaves the callers.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { awaitSteps, EMPTY_TREE_SHA1, finishSteps, git, workTreeTop, type GitAnswer, type GitCallOptions, type GitSteps } from "./runner.ts";

export {
  awaitSteps,
  finishSteps,
  ifGitAnswers,
  ifStepsAnswered,
  type GitSteps,
  watchSteps,
} from "./runner.ts";

/** What a configured filter does to a file git stores. */
type FilterKind = "lfs" | "other";

export const pathText = (path: string): string => Buffer.from(path, "latin1").toString("utf8");
export const pathBytes = (text: string): string => Buffer.from(text, "utf8").toString("latin1");

export interface GuardOf<Read extends GitCallOptions> {
  /** How to ask git about content: nothing configured runs, and `git diff` does not write the index. */
  readonly read: Read;
  /** The top of the work tree. */
  readonly toplevel: string;
  /** Names the repository to a call that runs there, where git itself can find another one (`core.worktree`). */
  readonly repository: Readonly<Record<string, string>>;
  /** The filters that would convert a file, by the name an attribute gives them. */
  readonly filters: ReadonlyMap<string, FilterKind>;
  /** The name and the address that a commit made here gets. */
  readonly user: readonly string[];
  /** False when the user told git to call a renamed file two files. */
  readonly pairsRenames: boolean;
  /** True when the user told git to show a new file as a copy of a changed one. */
  readonly pairsCopies: boolean;
  /** What was read under this guard, so that two questions about one moment cost one read. */
  readonly seen: {
    status?: Map<string, StatusRecord> | null;
    readonly pointers: Map<string, string>;
    readonly contents: Map<string, string | null>;
    hashBudget: number;
  };
}

/** A guard whose reads are waited for. */
export type ContentGuard = GuardOf<GitCallOptions & { stop?: undefined }>;
/** One whose reads may be awaited. */
export type AnyGuard = GuardOf<GitCallOptions>;

const READ_SETTINGS: ReadonlyArray<readonly [string, string]> = [
  // Never write the index after a diff: that takes the lock a live session needs, and runs `post-index-change`.
  ["diff.autoRefreshIndex", "false"],
  ["core.hooksPath", "/dev/null"],
  // Paths from the top of the work tree, whatever the user prefers to see.
  ["diff.relative", "false"],
  // No quotes around a name in a diff's header because it has letters beyond ASCII.
  ["core.quotePath", "false"],
  // One hunk for each change, with no unchanged line in it.
  ["diff.interHunkContext", "0"],
  // Git calls every file above this size binary. A repository can set it to 1; this is git's own default.
  ["core.bigFileThreshold", "512m"],
];

/** Every attributes file, the system's too. For a call that only names attributes, or whose guard empties every filter. */
const CONFIGURED = { attributes: "configured", environment: { GIT_ATTR_NOSYSTEM: "0" } } as const;

/** Each filter costs git time to override, and nobody has this many. */
const MAX_FILTERS = 200;

const LFS_COMMAND = /\bgit[- ]lfs(?:\.exe)?["']?\s+(?:filter-process|clean)\b/;

function configEnvironment(entries: ReadonlyArray<readonly [string, string]>): Record<string, string> {
  const environment: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], index) => {
    environment[`GIT_CONFIG_KEY_${index}`] = key;
    environment[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return environment;
}

/**
 * The guard for reads of file content in `cwd`, or null when no safe read is possible:
 * git cannot list its configuration, `info/attributes` may name a filter, or, on a git
 * that cannot hide the attributes, the configuration cannot be overridden (before 2.31)
 * or a filter's name cannot be spelled back to it.
 */
export function contentGuard(cwd: string): ContentGuard | null {
  return finishSteps(contentGuardSteps(cwd)) as ContentGuard | null;
}

/** `contentGuard`, and with `stop` for reads that are awaited. With `mustAnswer` it and every read under it
 *  throw `NoAnswer` where git is silent. */
export function* contentGuardSteps(cwd: string, stop?: AbortSignal, mustAnswer = false): GitSteps<AnyGuard | null> {
  const found = yield git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel", "--show-object-format"], { stop, mustAnswer });
  const toplevel = workTreeTop(found);
  if (toplevel === null) return null;
  const repository = { GIT_DIR: found!.split(/\r?\n/)[0]!, GIT_WORK_TREE: toplevel };
  const probe = randomUUID();
  const environment = configEnvironment([["seorak.guard", probe]]);
  let attributes: "configured" | "hidden" = "hidden";
  let refused = false;
  const onExit = (status: number | null): void => {
    // Only git's own "unknown option" means an old git, not a call that failed.
    refused = status === 129;
  };
  let listing = yield git(cwd, ["config", "--list", "-z"], { attributes, environment, bytes: true, onExit, stop, mustAnswer });
  if (refused) {
    attributes = "configured";
    listing = yield git(cwd, ["config", "--list", "-z"], { environment, bytes: true, stop, mustAnswer });
  }
  if (listing === null) return null;

  const commands = new Map<string, { clean?: string; process?: string }>();
  let honoured = false;
  let lfsExtended = false;
  let pairsRenames = true;
  let pairsCopies = false;
  const user: string[] = [];
  for (const entry of pathText(listing).split("\0")) {
    const newline = entry.indexOf("\n");
    const key = newline < 0 ? entry : entry.slice(0, newline);
    const value = newline < 0 ? "" : entry.slice(newline + 1);
    if (key === "seorak.guard" && value === probe) honoured = true;
    if (key.startsWith("lfs.extension.")) lfsExtended = true;
    if (key === "user.name" || key === "user.email") user.push(value);
    if (key === "diff.renames") pairsRenames = !/^(?:false|no|off|0)$/i.test(value) && !(newline >= 0 && value === "");
    if (key === "diff.renames") pairsCopies = /^cop(?:y|ies)$/i.test(value);
    if (!key.startsWith("filter.")) continue;
    const end = key.lastIndexOf(".");
    // `[filter] clean = x` names no filter, so no attribute can reach it.
    if (end < "filter.".length) continue;
    const name = key.slice("filter.".length, end);
    // Bytes that are no UTF-8 cannot be passed back, so this filter would stay on.
    if (name.includes("\uFFFD")) return null;
    const command = commands.get(name) ?? {};
    const variable = key.slice(end + 1);
    if (variable === "clean" || variable === "process") command[variable] = value;
    commands.set(name, command);
  }
  if (!honoured || commands.size > MAX_FILTERS) return null;

  const entries = [...READ_SETTINGS];
  const filters = new Map<string, FilterKind>();
  for (const [name, { clean, process }] of commands) {
    for (const variable of ["process", "clean", "smudge"]) entries.push([`filter.${name}.${variable}`, ""]);
    entries.push([`filter.${name}.required`, "false"]);
    const command = process ?? clean ?? "";
    if (command !== "") filters.set(name, LFS_COMMAND.test(command) && !lfsExtended ? "lfs" : "other");
  }
  return {
    read: {
      attributes,
      bytes: true,
      environment: { ...configEnvironment(entries), ...repository, ...(attributes === "configured" ? CONFIGURED.environment : {}) },
      stop,
      mustAnswer,
    },
    toplevel,
    repository,
    filters,
    user,
    pairsRenames,
    pairsCopies,
    seen: { pointers: new Map(), contents: new Map(), hashBudget: HASH_BUDGET_BYTES },
  };
}

/** The values of the attributes `filter` and `diff` for each of `paths`, or null when git cannot say. */
function* attributesOf(
  guard: AnyGuard,
  paths: readonly string[],
): GitSteps<{ path: string; filter: string; diff: string }[] | null> {
  const answer = yield git(guard.toplevel, ["check-attr", "-z", "--stdin", "filter", "diff"], {
    ...CONFIGURED,
    environment: { ...CONFIGURED.environment, ...guard.repository },
    stop: guard.read.stop,
    mustAnswer: guard.read.mustAnswer,
    input: paths.map((path) => `${path}\0`).join(""),
    bytes: true,
  });
  // Three fields for each attribute of each path: the path, the attribute, its value.
  const fields = answer?.split("\0");
  if (fields?.length !== paths.length * 6 + 1) return null;
  return paths.map((path, index) => ({ path, filter: pathText(fields[index * 6 + 2]!), diff: fields[index * 6 + 5]! }));
}

export interface Filtered {
  kind: FilterKind;
  /** False when `-diff` or `binary` says that git shows no lines of it. */
  lines: boolean;
}

/**
 * Which of `paths` (from the top of the work tree) a configured filter converts, or
 * null when git cannot say.
 */
export function* filteredPaths(
  guard: AnyGuard,
  paths: readonly string[],
): GitSteps<Map<string, Filtered> | null> {
  const filtered = new Map<string, Filtered>();
  if (guard.filters.size === 0 || paths.length === 0) return filtered;
  const attributes = yield* attributesOf(guard, paths);
  if (attributes === null) return null;
  for (const { path, filter, diff } of attributes) {
    const kind = guard.filters.get(filter);
    if (kind !== undefined) filtered.set(path, { kind, lines: diff !== "unset" });
  }
  return filtered;
}

/** How much of a file git reads to call it binary, by a NUL byte in it. */
const BINARY_PROBE_BYTES = 8000;

/**
 * Which of `paths`, files git called binary, hold text all the same: "text" where they do, and
 * "gone" where an attribute hides one that is no longer there to tell. The attribute can also be
 * of the name that a file had before, or be none: `diff.default.binary` hides every other file.
 * Null when git cannot say.
 */
export function* hiddenFiles(
  guard: AnyGuard,
  paths: readonly string[],
): GitSteps<Map<string, "text" | "gone"> | null> {
  const hidden = new Map<string, "text" | "gone">();
  if (paths.length === 0) return hidden;
  const attributes = yield* attributesOf(guard, paths);
  if (attributes === null) return null;
  for (const { path, diff } of attributes) {
    const head = headOf(guard, path);
    if (head === null && diff !== "unspecified" && diff !== "set") hidden.set(path, "gone");
    else if (head?.includes(0) === false) hidden.set(path, "text");
  }
  return hidden;
}

/**
 * Whether a file that a flag in the index takes out of every diff, `assume-unchanged` or
 * `skip-worktree`, is another one on the disk than in the index. Only those that `isAsked`
 * takes are read. False too when they are too many to list, and `NoAnswer` is thrown where git is silent.
 */
export function* hasUnseenChange(guard: AnyGuard, isAsked: (path: string) => boolean): GitSteps<boolean> {
  const listed = yield git(guard.toplevel, ["ls-files", "-v", "-s", "-z"], {
    environment: guard.repository,
    stop: guard.read.stop,
    mustAnswer: true,
    bytes: true,
  });
  // The flag, the mode, the id of the content and the stage stand before the path.
  const flagged = /(?:^|\0)([a-zS]) 100\d{3} ([0-9a-f]+) 0\t([^\0]+)/g;
  for (const [, flag, id, path] of (listed ?? "").matchAll(flagged)) {
    if (!isAsked(path!)) continue;
    const content = readRegularFile(guard.toplevel, path!, (descriptor) => readFileSync(descriptor));
    // A sparse checkout leaves files out on purpose.
    if (content === null ? flag !== "S" && flag !== "s" : !isContentOf(id!, content)) return true;
  }
  return false;
}

/** Whether git stores `content` under `id`, as it is or with the line ends of Windows taken out. */
function isContentOf(id: string, content: Buffer): boolean {
  const idOf = (bytes: Buffer): string =>
    createHash(id.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  return idOf(content) === id || idOf(Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1")) === id;
}

/** The paths that git tracks. Null when git does not say. */
export function* trackedFiles(guard: AnyGuard): GitSteps<string[] | null> {
  const listed = yield git(guard.toplevel, ["ls-files", "-z"], {
    environment: guard.repository,
    stop: guard.read.stop,
    mustAnswer: guard.read.mustAnswer,
    bytes: true,
  });
  return listed?.split("\0").filter((path) => path !== "") ?? null;
}

/** The paths in the work tree that git neither tracks nor ignores. Null when git does not say. */
export function* untrackedFiles(guard: AnyGuard): GitSteps<string[] | null> {
  const listed = yield git(guard.toplevel, ["ls-files", "--others", "--exclude-standard", "-z"], {
    environment: guard.repository,
    stop: guard.read.stop,
    limitMs: guard.read.limitMs,
    mustAnswer: guard.read.mustAnswer,
    bytes: true,
  });
  return listed?.split("\0").filter((path) => path !== "") ?? null;
}

/** As much of the file at `path` as git looks at to call it binary, or null when there is none. */
const headOf = (guard: AnyGuard, path: string): Buffer | null =>
  readRegularFile(guard.toplevel, path, (descriptor) => {
    const chunk = Buffer.alloc(BINARY_PROBE_BYTES);
    return chunk.subarray(0, readSync(descriptor, chunk, 0, chunk.length, 0));
  });

/** Whether the file at `path` is one that git calls binary by what it holds. */
export const isBinaryOnDisk = (guard: AnyGuard, path: string): boolean => headOf(guard, path)?.includes(0) === true;

/** What `read` makes of the regular file at `path`, or null when there is none that can be read. */
export function readRegularFile<T>(toplevel: string, path: string, read: (descriptor: number, size: number) => T): T | null {
  const absolute = (part: string): Buffer => Buffer.concat([Buffer.from(`${toplevel}/`), Buffer.from(part, "latin1")]);
  let descriptor: number | null = null;
  try {
    // A folder that became a link leads to another file than the one git tracks.
    for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", slash + 1)) {
      if (lstatSync(absolute(path.slice(0, slash))).isSymbolicLink()) return null;
    }
    descriptor = openSync(absolute(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(descriptor);
    return stat.isFile() ? read(descriptor, stat.size) : null;
  } catch {
    return null;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

export interface TrackedChange {
  path: string;
  /** 0 for a binary file, as `git diff --numstat` marks one with "-". */
  added: number;
  deleted: number;
}

interface NumstatEntry extends TrackedChange {
  /** The path a renamed file had in HEAD. */
  from?: string;
  binary: boolean;
}

function parseNumstat(output: string): NumstatEntry[] | null {
  const entries: NumstatEntry[] = [];
  const fields = output.split("\0");
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!;
    if (field === "") continue;
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field);
    if (match === null) return null;
    const count = (raw: string): number => (raw === "-" ? 0 : Number(raw));
    const entry = { added: count(match[1]!), deleted: count(match[2]!), binary: match[1] === "-" };
    if (match[3] !== "") {
      entries.push({ path: match[3]!, ...entry });
      continue;
    }
    // A rename leaves the path empty and names both paths in the next two fields.
    const from = fields[index + 1];
    const path = fields[index + 2];
    if (!from || !path) return null;
    entries.push({ path, from, ...entry });
    index += 2;
  }
  return entries;
}

/** One `git status --porcelain=v2` record of a tracked file. */
interface StatusRecord {
  index: string;
  workTree: string;
  workTreeMode: string;
  headMode: string;
  headId: string;
  indexId: string;
  /** The path in HEAD of a file the index renames or copies. */
  from?: string;
}

function parseStatus(output: string): Map<string, StatusRecord> {
  const records = new Map<string, StatusRecord>();
  const fields = output.split("\0");
  for (let at = 0; at < fields.length; at += 1) {
    const field = fields[at]!;
    const renamed = field.startsWith("2 ");
    // The old path of a renamed file is a field of its own.
    if (renamed) at += 1;
    const unmerged = /^u (.)(.) \S+ \d+ (\d+) \d+ (\d+) [0-9a-f]+ ([0-9a-f]+) [0-9a-f]+ ([\s\S]+)$/.exec(field);
    if (unmerged !== null) {
      // The index holds three versions. HEAD's is the second, and nothing is read from the others.
      const [, , , headMode, workTreeMode, headId, path] = unmerged as unknown as string[];
      const record = { index: "U", headMode: headMode!, workTreeMode: workTreeMode!, headId: headId!, indexId: headId! };
      records.set(path!, { ...record, workTree: workTreeMode === "000000" ? "D" : "U" });
      continue;
    }
    const match = /^[12] (.)(.) \S+ (\d+) \d+ (\d+) ([0-9a-f]+) ([0-9a-f]+) ([\s\S]+)$/.exec(field);
    if (match === null) continue;
    const [, index, workTree, headMode, workTreeMode, headId, indexId, rest] = match as unknown as string[];
    const record = {
      index: index!,
      workTree: workTree!,
      headMode: headMode!,
      workTreeMode: workTreeMode!,
      headId: headId!,
      indexId: indexId!,
    };
    // Its new path follows a score, such as "R100 ".
    if (renamed) records.set(rest!.slice(rest!.indexOf(" ") + 1), { ...record, from: fields[at]! });
    else records.set(rest!, record);
  }
  return records;
}

/** A pointer as LFS reads one: it also accepts older version lines and blanks at the end, and leaves such a file as it is. */
const POINTER = /^version https?:\/\/[^\n]+\noid sha256:([0-9a-f]{64})\nsize (\d+)\s*$/;
export const isLfsPointer = (text: string): boolean => POINTER.test(text);
/** No LFS pointer is longer, and a work tree file up to this size may be a pointer itself. */
const POINTER_MAX_BYTES = 1024;
/** The most file content one call hashes, so a hook stays inside its time. */
const HASH_BUDGET_BYTES = 64 * 1024 * 1024;

/**
 * What LFS would store for the work tree's file at `path`: the pointer, or the file
 * itself when it is empty or a pointer already. When no pointer HEAD holds has its size
 * (`sizes`), it is none of those files, and the digest is left out. Null when it cannot be read, or
 * is more than what is left of the guard's hash budget, or grows meanwhile.
 */
function lfsContent(guard: AnyGuard, path: string, sizes: ReadonlySet<string>): string | null {
  return readRegularFile(guard.toplevel, path, (descriptor, size) => {
    if (size === 0) return "";
    const chunk = Buffer.alloc(Math.min(size, 1024 * 1024));
    if (size <= POINTER_MAX_BYTES) {
      const text = chunk.toString("utf8", 0, readSync(descriptor, chunk, 0, chunk.length, 0));
      if (POINTER.test(text)) return text;
    }
    const pointer = (digest: string): string =>
      `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${size}\n`;
    if (!sizes.has(String(size))) return pointer("");
    if (size > guard.seen.hashBudget) return null;
    guard.seen.hashBudget -= size;
    const hash = createHash("sha256");
    let total = 0;
    // No further than the size: something may be writing to the file.
    while (total <= size) {
      const read = readSync(descriptor, chunk, 0, chunk.length, total);
      if (read === 0) break;
      hash.update(chunk.subarray(0, read));
      total += read;
    }
    return total === size ? pointer(hash.digest("hex")) : null;
  });
}

/** Reads the stored LFS pointers `ids` name. False when one of them is anything but a pointer. */
function* readPointers(cwd: string, guard: AnyGuard, ids: ReadonlySet<string>): GitSteps<boolean> {
  const { pointers } = guard.seen;
  const wanted = [...ids].filter((id) => !pointers.has(id));
  if (wanted.length === 0) return true;
  const answer = yield git(cwd, ["cat-file", "--batch"], {
    environment: guard.repository,
    stop: guard.read.stop,
    input: wanted.map((id) => `${id}\n`).join(""),
    bytes: true,
  });
  if (answer === null) return false;
  let rest = answer;
  for (const id of wanted) {
    const header = /^([0-9a-f]+) blob (\d+)\n/.exec(rest);
    if (header === null || header[1] !== id) return false;
    const end = header[0].length + Number(header[2]);
    const content = rest.slice(header[0].length, end);
    if (content !== "" && !POINTER.test(content)) return false;
    pointers.set(id, content);
    // Each blob is followed by a newline of git's own.
    rest = rest.slice(end + 1);
  }
  return true;
}

/** A changed Git LFS file: what HEAD holds under its path, and whether anything is left there. */
interface LfsFile {
  path: string;
  /** Null when HEAD has no such file. */
  headId: string | null;
  gone: boolean;
  /** What is staged, which must be a pointer too: git may be left with a file LFS never saw. */
  indexId?: string;
  /** Whether that, and not the file on the disk, is what counts. */
  staged?: boolean;
  /** Whether its mode changed too. */
  remoded?: boolean;
}

/** The two sides of each file as LFS pointers ("" for none), or null when one has no answer. */
function* lfsSides(
  cwd: string,
  guard: AnyGuard,
  files: readonly LfsFile[],
): GitSteps<{ before: string; after: string }[] | null> {
  const ids = files.flatMap(({ headId, indexId }) => [headId ?? [], indexId ?? []].flat());
  if (!(yield* readPointers(cwd, guard, new Set(ids.filter((id) => !/^0+$/.test(id)))))) return null;
  const { pointers, contents } = guard.seen;
  const stored = files.map(({ headId }) => (headId === null ? "" : pointers.get(headId)!));
  const sizes = new Set(stored.flatMap((pointer) => POINTER.exec(pointer)?.[2] ?? []));
  const sides: { before: string; after: string }[] = [];
  for (const [index, { path, gone, indexId, staged }] of files.entries()) {
    const before = stored[index]!;
    let after = gone ? "" : staged ? pointers.get(indexId!) : contents.get(path);
    if (after === undefined) contents.set(path, (after = lfsContent(guard, path, sizes)));
    if (after === null) return null;
    sides.push({ before, after });
  }
  return sides;
}

/** What uncommitted work is measured against: HEAD, or the empty tree before the first commit. */
function* diffBase(cwd: string, { repository: environment, read: { stop } }: AnyGuard): GitSteps<string | null> {
  let head: number | null = null;
  const onExit = (status: number | null): void => void (head = status);
  if ((yield git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], { environment, onExit, stop })) !== null) return "HEAD";
  // A branch git cannot read answers 1 too, and then everything would count as new.
  if (head !== 1) return null;
  return (yield git(cwd, ["symbolic-ref", "-q", "HEAD"], { environment, stop })) === null ? null : EMPTY_TREE_SHA1;
}

/** The tracked files `git status` reports, read once under one guard. Null when git cannot say. */
function* trackedStatus(cwd: string, guard: AnyGuard): GitSteps<Map<string, StatusRecord> | null> {
  if (guard.seen.status === undefined) {
    const status = yield git(
      cwd,
      ["status", "--porcelain=v2", "-z", "--untracked-files=no", "--ignore-submodules=all"],
      guard.read,
    );
    guard.seen.status = status === null ? null : parseStatus(status);
  }
  return guard.seen.status;
}

/**
 * What is staged against `base`, read from git's own objects alone: with its folder as the
 * work tree, git finds none of the files there that it would read in their place.
 */
function* stagedChanges(guard: AnyGuard, base: string): GitSteps<NumstatEntry[] | null> {
  const gitDir = guard.repository.GIT_DIR!;
  // Its folder is named outright, so that git asks for no second permission (`safe.directory`,
  // `safe.bareRepository`) to read the repository it has just answered for.
  const environment = { ...guard.read.environment, GIT_WORK_TREE: gitDir };
  const numstat = yield git(
    gitDir,
    ["diff", "--cached", "--numstat", "-z", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", base, "--"],
    { ...guard.read, environment },
  );
  return numstat === null ? null : parseNumstat(numstat);
}

/** The unified diff of what is staged against `base`, from the same objects, if it is no longer than `maxBytes`. */
export function* stagedDiff(guard: AnyGuard, base: string, maxBytes: number): GitSteps<string | null> {
  const gitDir = guard.repository.GIT_DIR!;
  const environment = { ...guard.read.environment, GIT_WORK_TREE: gitDir };
  return yield git(
    gitDir,
    ["diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--src-prefix=a/", "--dst-prefix=b/", "-U0", base, "--"],
    { ...guard.read, environment, maxBytes },
  );
}

/** The files that git calls changed on the disk since they were staged, each with what is staged of it.
 *  Null too when git calls one renamed or copied since then, or a link that was none: these are two
 *  files of a diff, and who asks about one path alone would not see both. And of a file in conflict
 *  nothing is staged. */
export function* changedOnDisk(guard: AnyGuard): GitSteps<Map<string, { gone: boolean; indexId: string }> | null> {
  const status = yield git(
    guard.toplevel,
    ["status", "--porcelain=v2", "-z", "--untracked-files=no", "--ignore-submodules=all"],
    guard.read,
  );
  if (status === null) return null;
  const changed = [...parseStatus(status)].filter(([, { workTree }]) => workTree !== ".");
  if (changed.some(([, { workTree }]) => !["M", "A", "D"].includes(workTree))) return null;
  return new Map(changed.map(([path, { workTree, indexId }]) => [path, { gone: workTree === "D", indexId }]));
}

/** For each of the blobs `ids`, whether it is a pointer of LFS. */
export function* arePointers(guard: AnyGuard, ids: readonly string[]): GitSteps<boolean[] | null> {
  if (ids.length === 0) return [];
  const answer = yield git(guard.toplevel, ["cat-file", "--batch"], {
    environment: guard.repository,
    stop: guard.read.stop,
    input: ids.map((id) => `${id}\n`).join(""),
    bytes: true,
  });
  if (answer === null) return null;
  let at = 0;
  return ids.map(() => {
    const start = answer.indexOf("\n", at) + 1;
    const size = / blob (\d+)$/.exec(answer.slice(at, start - 1))?.[1];
    at = start + (size === undefined ? 0 : Number(size) + 1);
    return size !== undefined && POINTER.test(answer.slice(start, start + Number(size)));
  });
}

/** The size of the regular file at `path`, and 0 when there is none. */
export const sizeOnDisk = (guard: AnyGuard, path: string): number =>
  readRegularFile(guard.toplevel, path, (_, size) => size) ?? 0;

/**
 * `entries`, a plain diff's answer, with the files a filter converts put right. Null when
 * one of them has no answer.
 *
 * When nothing was changed after it was staged, git's own objects hold the whole answer. Else
 * the diff looked at unfiltered content, so what it says of a filtered file is not used:
 * an LFS file is judged by `changedLfsFiles`, and another filter's by what is staged of it.
 * A file renamed into a filter or out of one has no answer then.
 */
function* withFilteredFiles(
  cwd: string,
  guard: AnyGuard,
  base: string,
  entries: NumstatEntry[],
): GitSteps<NumstatEntry[] | null> {
  const records = yield* trackedStatus(cwd, guard);
  if (records === null) return null;
  const names = [...records].flatMap(([path, { from }]) => (from === undefined ? [path] : [path, from]));
  for (const { path, from } of entries) names.push(path, from ?? path);
  const filtered = yield* filteredPaths(guard, [...new Set(names)]);
  if (filtered === null) return null;
  if (filtered.size === 0) return entries;
  const shown = (entry: NumstatEntry): NumstatEntry =>
    filtered.get(entry.path)?.lines === false ? { ...entry, added: 0, deleted: 0 } : entry;

  const hidden = guard.read.attributes === "hidden";
  const kindOf = (path: string): FilterKind | undefined => filtered.get(path)?.kind;
  const allStaged = [...records.values()].every(({ workTree }) => workTree === ".");
  const staged = hidden && (allStaged || [...records].some(([path, { index }]) => kindOf(path) === "other" && index !== "D"))
    ? yield* stagedChanges(guard, base)
    : entries;
  if (staged === null) return null;
  if (allStaged) return staged.map(shown);

  const renamedFrom = new Set([...records.values()].flatMap(({ index, from }) => (index === "R" && from !== undefined ? [from] : [])));
  const isGone = (path: string): boolean => {
    const record = records.get(path);
    return record === undefined ? renamedFrom.has(path) : record.index === "D" || record.workTree === "D";
  };
  // Paired by content that is not what git stores, or taken from the file it belongs to.
  const crosses = ({ path, from }: NumstatEntry): boolean => from !== undefined && kindOf(from) !== kindOf(path);
  if (entries.some(crosses)) return null;
  const answers = new Map(staged.map((entry) => [entry.path, entry]));
  const compared = new Map(entries.map((entry) => [entry.path, entry]));
  const judged: NumstatEntry[] = [];
  /** The old names git's staged answer already has. */
  const taken = new Set<string>();
  for (const [path, record] of records) {
    if (kindOf(path) !== "other" || isGone(path)) continue;
    // Git filters nothing but regular files, and what is staged is filtered already.
    if (record.workTree !== "." && record.workTreeMode.startsWith("100")) return null;
    const answer = (record.workTree === "." ? answers : compared).get(path);
    if (answer === undefined || crosses(answer)) return null;
    if (answer.from !== undefined) taken.add(answer.from);
    judged.push(answer);
  }
  // Git may pair a new file with one that is gone from the disk alone, which no staged answer knows.
  const isNew = ({ from, headMode }: StatusRecord): boolean => from !== undefined || headMode === "000000";
  if (
    hidden &&
    guard.pairsRenames &&
    judged.some(({ path, from }) => from === undefined && isNew(records.get(path)!)) &&
    [...records].some(([path, { workTree }]) => kindOf(path) === "other" && workTree === "D")
  ) {
    return null;
  }

  for (const entry of entries) {
    const kind = kindOf(entry.path);
    if (kind === undefined || (kind === "other" && isGone(entry.path) && !taken.has(entry.path))) judged.push(entry);
  }
  const files: LfsFile[] = [];
  for (const [path, record] of records) {
    const { from, headId } = record;
    if (from !== undefined && kindOf(from) === "lfs" && record.index === "R") {
      // Something new under the old name: too rare to take apart.
      if (records.has(from)) return null;
      files.push({ path: from, headId, gone: true });
    }
    if (kindOf(path) !== "lfs") continue;
    const added = isNew(record);
    if (isGone(path)) {
      if (!added) files.push({ path, headId, gone: true });
    } else if (!record.workTreeMode.startsWith("100")) {
      const link = compared.get(path);
      if (link === undefined) return null;
      judged.push(link);
    } else {
      files.push({
        path,
        headId: added ? null : headId,
        gone: false,
        indexId: record.indexId,
        staged: record.workTree === ".",
        remoded: !added && record.headMode !== record.workTreeMode,
      });
    }
  }
  const changed = yield* changedLfsFiles(cwd, guard, files);
  return changed === null ? null : [...judged, ...changed].map(shown);
}

/**
 * The tracked files that differ from HEAD, with their line counts: what a plain
 * `git diff --numstat HEAD` answers, without running anything the repository names, and
 * with the lines of a text file an attribute calls binary. Where the attributes are hidden,
 * so are the ones about line endings and encodings: a file they convert counts as changed
 * once it was written again.
 * Null when there is no answer: a git that fails or runs out of time, or a changed file
 * only a filter that must not run could judge.
 */
export function* trackedChanges(cwd: string, guard: AnyGuard): GitSteps<TrackedChange[] | null> {
  const base = yield* diffBase(cwd, guard);
  if (base === null) return null;
  const numstat = yield git(
    cwd,
    ["diff", "--numstat", "-z", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", base, "--"],
    guard.read,
  );
  let entries = numstat === null ? null : parseNumstat(numstat);
  if (entries === null) return null;
  if (guard.filters.size === 0 && !entries.some((entry) => entry.binary)) return entries;

  if (guard.filters.size > 0) entries = yield* withFilteredFiles(cwd, guard, base, entries);
  if (entries === null) return null;
  const filtered = yield* filteredPaths(guard, entries.map(({ path }) => path));
  if (filtered === null) return null;

  let plain = entries.filter(({ path }) => !filtered.has(path));
  if (plain.some((entry) => entry.binary)) {
    // With its index as it is, git lists a binary file that was only written again.
    const records = yield* trackedStatus(cwd, guard);
    if (records === null) return null;
    const renamed = new Set([...records.values()].map((record) => record.from));
    plain = plain.filter(({ path, binary }) => !binary || records.has(path) || renamed.has(path));
  }
  const counted = yield* countHiddenLines(guard, base, plain);
  return counted === null ? null : [...counted, ...entries.filter(({ path }) => filtered.has(path))];
}

/** `entries` with the lines of each text file that only an attribute calls binary. */
function* countHiddenLines(
  guard: AnyGuard,
  base: string,
  entries: NumstatEntry[],
): GitSteps<NumstatEntry[] | null> {
  const hidden = yield* hiddenFiles(guard, entries.filter((entry) => entry.binary).map((entry) => entry.path));
  if (hidden === null) return null;
  // A file that is gone keeps git's own answer: nothing here can tell whether it held text.
  const asked = entries.filter((entry) => hidden.get(entry.path) === "text");
  const diffs = yield* diffsAsText(guard, base, asked);
  if (diffs === null) return null;
  return entries.map((entry) => {
    const diff = diffs.get(entry.path);
    // A NUL is what makes git itself call a file binary, on either side.
    if (diff === undefined || NUL_BEFORE_RE.test(diff)) return entry;
    const counted = { ...entry, added: 0, deleted: 0 };
    for (const line of diff.split("\n")) {
      // Only a hunk's header starts so: every line in it has a sign.
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (hunk === null) continue;
      counted.deleted += Number(hunk[1] ?? 1);
      counted.added += Number(hunk[2] ?? 1);
    }
    return counted;
  });
}

/** A NUL in a line that is gone. New text has none where git looks for one (`hiddenFiles`). */
export const NUL_BEFORE_RE = /(?:^|\n)-[^\n]*\0/;

/** The files one call of `diffsAsText` asks about: the actions gate reads every argument, so their number is fixed. */
const FILES_PER_DIFF = 4;
/** With more files than this, one call reads the whole diff as text, also of the real binary files. */
const MAX_FILES_ONE_BY_ONE = 100;

interface AskedFile {
  path: string;
  from?: string;
}

const filesPerDiffOf = ({ length }: readonly AskedFile[]): number => (length > MAX_FILES_ONE_BY_ONE ? length : FILES_PER_DIFF);

/**
 * The unified diffs of `files` against `base`, a few in each, and as text whatever their
 * attributes say. `from` is the old name of a renamed file, and paths are from the top of
 * the work tree. Null when one of them has no answer, or all together are longer than `maxBytes`.
 */
export function* textDiffs(
  guard: AnyGuard,
  base: string,
  files: readonly AskedFile[],
  maxBytes = Infinity,
): GitSteps<string[] | null> {
  const answers: string[] = [];
  let left = maxBytes;
  // An argument is text, so a name that is no UTF-8 cannot be asked about. Of the others, git
  // puts in quotes what has a control character, a quote or a backslash.
  const askable = (name: string): boolean => !/["\\\x00-\x1f\x7f]/.test(name) && !pathText(name).includes("\uFFFD");
  if (!files.every(({ path, from }) => askable(path) && askable(from ?? path))) return null;
  const filesPerDiff = filesPerDiffOf(files);
  for (let at = 0; at < files.length; at += filesPerDiff) {
    const some = files.slice(at, at + filesPerDiff);
    const names = some.flatMap(({ path, from }) => [pathText(from ?? path), pathText(path)]);
    // The first name again where there are fewer.
    const name = (index: number): string => (some.length > FILES_PER_DIFF ? "." : names[index] ?? names[0]!);
    const answer = yield git(
      guard.toplevel,
      [
        "--literal-pathspecs",
        "diff",
        "--text",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=all",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "-U0",
        base,
        "--",
        name(0),
        name(1),
        name(2),
        name(3),
        name(4),
        name(5),
        name(6),
        name(7),
      ],
      left === Infinity ? guard.read : { ...guard.read, maxBytes: Math.max(1, left) },
    );
    if (answer === null || answer.length > left) return null;
    left -= answer.length;
    answers.push(answer);
  }
  return answers;
}

/** What `textDiffs` says of each of `files`, by its path. */
export function* diffsAsText(
  guard: AnyGuard,
  base: string,
  files: readonly AskedFile[],
  maxBytes?: number,
): GitSteps<Map<string, string> | null> {
  const diffs = new Map<string, string>();
  const answers = yield* textDiffs(guard, base, files, maxBytes);
  if (answers === null) return null;
  const filesPerDiff = filesPerDiffOf(files);
  for (const [index, answer] of answers.entries()) {
    const byHeader = new Map<string, string>();
    for (const diff of answer.split(/(?<=^|\n)(?=diff --git )/)) {
      const header = diff.slice(0, diff.indexOf("\n"));
      // A link that became a file has two parts under one header.
      byHeader.set(header, (byHeader.get(header) ?? "") + diff);
    }
    for (const { path, from } of files.slice(index * filesPerDiff, (index + 1) * filesPerDiff)) {
      const diff = byHeader.get(`diff --git a/${from ?? path} b/${path}`);
      if (diff === undefined) return null;
      diffs.set(path, diff);
    }
  }
  return diffs;
}

/** Those of `files` whose pointer really differs from HEAD's. Null when one has no answer. */
function* changedLfsFiles(cwd: string, guard: AnyGuard, files: readonly LfsFile[]): GitSteps<NumstatEntry[] | null> {
  const sides = yield* lfsSides(cwd, guard, files);
  if (sides === null) return null;
  // A pointer gone from one path and new at another is a renamed file, as git would pair it.
  const count = (pointers: readonly string[]): Map<string, number> => {
    const counted = new Map<string, number>();
    for (const pointer of pointers) counted.set(pointer, (counted.get(pointer) ?? 0) + 1);
    return counted;
  };
  const gone = count(sides.flatMap(({ before }, index) => (files[index]!.gone ? [before] : [])));
  const added = count(sides.flatMap(({ after }, index) => (files[index]!.headId === null ? [after] : [])));
  const pairs = new Map([...gone].map(([pointer, times]) => [pointer, guard.pairsRenames ? Math.min(times, added.get(pointer) ?? 0) : 0]));
  const oldNames = new Map(pairs);
  const newNames = new Map(pairs);
  const isPaired = (left: Map<string, number>, pointer: string): boolean => {
    const times = left.get(pointer) ?? 0;
    left.set(pointer, times - 1);
    return times > 0;
  };
  const changed: NumstatEntry[] = [];
  for (const [index, { before, after }] of sides.entries()) {
    const file = files[index]!;
    if (file.gone && isPaired(oldNames, before)) continue;
    const renamed = file.headId === null && isPaired(newNames, after);
    if (!file.gone && file.headId !== null && before === after && !file.remoded) continue;
    const old = renamed ? [] : before.split(/(?<=\n)/);
    const now = renamed ? [] : after.split(/(?<=\n)/);
    changed.push({
      path: file.path,
      added: now.filter((line) => line !== "" && !old.includes(line)).length,
      deleted: old.filter((line) => line !== "" && !now.includes(line)).length,
      binary: false,
    });
  }
  return changed;
}

const wholeStatus = (cwd: string, read: GitCallOptions): GitAnswer =>
  git(cwd, ["status", "--porcelain=v2", "-z", "--ignore-submodules=all"], read);

/** Every path in a work tree that is not as in HEAD. */
export interface ChangedPaths {
  /** The old name of a renamed file too, and a file that nothing here can judge. */
  tracked: string[];
  /** A new folder has a slash at its end, and stands for all that is in it. */
  untracked: string[];
  /** Whether the index has something that HEAD has not. */
  isStaged: boolean;
}

/**
 * What differs from HEAD in the work tree. Null when git gave no answer in `limitMs`, or must
 * not look. The event loop goes on meanwhile.
 */
export async function changedPaths(
  cwd: string,
  limitMs: number,
  stop: AbortSignal,
): Promise<ChangedPaths | null> {
  const guard = await awaitSteps(contentGuardSteps(cwd, stop));
  if (guard === null) return null;
  // Also for a user who told git not to show new files.
  const { environment } = guard.read;
  const count = Number(environment?.GIT_CONFIG_COUNT ?? 0);
  const status = await wholeStatus(cwd, {
    ...guard.read,
    environment: {
      ...environment,
      GIT_CONFIG_COUNT: String(count + 1),
      [`GIT_CONFIG_KEY_${count}`]: "status.showUntrackedFiles",
      [`GIT_CONFIG_VALUE_${count}`]: "normal",
    },
    limitMs,
  });
  if (status === null) return null;
  const records = [...parseStatus(status)];
  return {
    tracked: records.flatMap(([path, { from }]) => (from === undefined ? [path] : [path, from])).map(pathText),
    // The old name of a renamed file is a field of its own, and can begin like an untracked one.
    untracked: status.split("\0").flatMap((field) => (field.startsWith("? ") ? [pathText(field.slice(2))] : [])),
    isStaged: records.some(([, { index }]) => index !== "."),
  };
}

/**
 * Whether anything in the work tree is uncommitted, untracked files included. Null when
 * git cannot say. A file nothing here can judge counts as uncommitted: git had to look at
 * it because it was written, and `GitContext` has no value for "maybe". An awaited git has
 * `limitMs` for it.
 */
export function* workTreeDirty(
  cwd: string,
  guard: AnyGuard | null,
  limitMs?: number,
): GitSteps<boolean | null> {
  if (guard === null) return null;
  const status = yield wholeStatus(cwd, { ...guard.read, limitMs: limitMs ?? guard.read.limitMs });
  guard.seen.status = status === null ? null : parseStatus(status);
  if (status === null || guard.seen.status === null) return null;
  // A line that starts with "#" is about the repository (`status.showStash`), not a file.
  const entries = status.split("\0").filter((entry) => entry !== "" && !entry.startsWith("# "));
  if (entries.length === 0) return false;
  // Only a file changed in the work tree alone can look changed because its filter is off.
  if (guard.filters.size === 0 || entries.some((entry) => !entry.startsWith("1 .M "))) return true;

  const filtered = yield* filteredPaths(guard, [...guard.seen.status.keys()]);
  if (filtered === null) return true;
  const records = [...guard.seen.status];
  if (records.some(([path, record]) => filtered.get(path)?.kind !== "lfs" || record.headMode !== record.workTreeMode)) return true;
  const sides = yield* lfsSides(cwd, guard, records.map(([path, { headId }]) => ({ path, headId, gone: false })));
  return sides === null || sides.some(({ before, after }) => before !== after);
}
