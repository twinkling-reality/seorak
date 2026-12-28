/**
 * diff-hygiene.ts -- On-machine git unified diff hygiene scanner (ADR 010).
 *
 * PRIVACY INVARIANT: Runs git locally with bounded timeout and buffer, scans
 * unified diff hunks in memory, and immediately discards all file paths, code
 * lines, and test names. Only bounded non-negative integer counts and the
 * `diffInspected` boolean leave this module.
 */
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { SessionHygieneFacts } from "@seorak/types";
import { NoAnswer } from "../answer-limit.ts";
import { pastHangUps } from "../git/hang-up.ts";
import { programPath } from "../program-path.ts";
import {
  type AnyGuard,
  arePointers,
  awaitSteps,
  changedOnDisk,
  changeOfBranch,
  changesOf,
  contentGuard,
  contentGuardSteps,
  diffsAsText,
  filesInDiff,
  filteredPaths,
  finishSteps,
  type GitSteps,
  GIT_WAS_SILENT,
  hasUnseenChange,
  hiddenFiles,
  ifGitAnswers,
  isBinaryOnDisk,
  isLfsPointer,
  lacksDiffBase,
  NUL_BEFORE_RE,
  pathText,
  runCommits,
  sessionsIn,
  sizeOnDisk,
  stagedDiff,
  textDiffs,
  type BranchCommits,
  type RunCommits,
} from "../git.ts";
import { hasHygieneWarning } from "../receipt-facts.ts";
import { type FileDiff, type FileHygiene, hygieneOf, isTestFilePath, isTestOrGate, scanFiles, splitByFile } from "./diff-scan.ts";
import { countUnreadNewFiles, newFilesDiff, type RunScope, type WrittenFiles } from "./new-files.ts";
import { emptySessionHygieneFacts } from "./receipt.ts";
import { linesAlsoIn, notYetCounted, RunChanges, withoutMergedLines } from "./run-share.ts";

const GIT_DIFF_TIMEOUT_MS = 3_000;
/** What one awaited look may take in all: how many commands it needs depends on the files. */
const GIT_LOOK_TIMEOUT_MS = 6_000;
const GIT_DIFF_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

/** SHA-1 empty tree; reading attributes from it guarantees none are set. */
const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const HARDENED_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "none",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null/grafts",
  // The configuration of every call, by environment: `git diff` would end in a write of the
  // index, which takes the lock a live session needs and runs the `post-index-change` hook.
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "diff.autoRefreshIndex",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "core.hooksPath",
  GIT_CONFIG_VALUE_1: "/dev/null",
};

export interface InspectGitDiffHygieneOptions {
  /** Where the work began, HEAD when left out. Null: nobody knows, so nothing is inspected. */
  baseSha?: string | null;
  /** Whether the work made edits. An empty diff does not hold them, so it is not inspected. */
  edited?: boolean;
  editThrashFiles?: number;
  /** Whose diff it is. Without it, everything in the diff counts. */
  run?: RunScope;
}

function scrubbedGitEnv(guard?: AnyGuard): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) {
      delete env[key];
    }
  }
  return { ...env, PATH: programPath(), ...HARDENED_GIT_ENV, ...guard?.read.environment };
}

/** What a guarded git command that ended well printed. */
interface GitAnswer {
  stdout: string;
  stderr: string;
}

/** How many answers were longer than anybody reads: those git gave, and asking again changes nothing. */
let tooLong = 0;

/**
 * One guarded git command: its output, or null when it fails. A caller that hands over
 * `stop` gets a promise and keeps its thread free: that is for the daemon. Null is then only
 * what git refused or said at too great a length, and `NoAnswer` is thrown without one. Its limit is an
 * abort signal, because the `timeout` option answers only once the child is dead, and not
 * `AbortSignal.any`, because Node keeps what that builds from a signal as long as it lives.
 */
function runLocalGit(cwd: string, args: readonly string[], guard?: AnyGuard): string | null;
function runLocalGit(
  cwd: string,
  args: readonly string[],
  guard: AnyGuard | undefined,
  stop: AbortSignal,
): Promise<GitAnswer | null>;
function runLocalGit(
  cwd: string,
  args: readonly string[],
  guard?: AnyGuard,
  stop?: AbortSignal,
): string | null | Promise<GitAnswer | null> {
  const command = [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    ...(guard?.read.attributes === "configured" ? [] : ["-c", "core.attributesFile=/dev/null"]),
    ...(guard?.read.attributes === "hidden" ? [`--attr-source=${EMPTY_TREE_SHA1}`] : []),
    ...args,
  ];
  const env = scrubbedGitEnv(guard);
  if (stop !== undefined) {
    const limit = new AbortController();
    const end = () => limit.abort();
    const timer = setTimeout(end, GIT_DIFF_TIMEOUT_MS);
    stop.addEventListener("abort", end);
    return new Promise<GitAnswer>((resolve, reject) => {
      if (stop.aborted) throw stop.reason;
      const child = execFile(
        "git",
        command,
        {
          cwd,
          env,
          signal: limit.signal,
          maxBuffer: GIT_DIFF_MAX_BUFFER_BYTES,
          encoding: "utf8",
          windowsHide: true,
        },
        (error, stdout, stderr) => (error === null ? resolve({ stdout, stderr }) : reject(error)),
      );
      // Not left to the callback, which waits for whoever else holds git's output open.
      limit.signal.addEventListener("abort", () => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        reject(limit.signal.reason);
      });
    })
      .catch((error: { code?: unknown } | undefined) => {
        if (typeof error?.code === "number" || error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return null;
        throw new NoAnswer("git did not answer"); // Also for a folder that is none: there `execFile` itself throws.
      })
      .finally(() => {
        clearTimeout(timer);
        stop.removeEventListener("abort", end);
      });
  }
  return pastHangUps(() => {
    try {
      const stdout = execFileSync("git", command, {
        cwd,
        env,
        timeout: GIT_DIFF_TIMEOUT_MS,
        maxBuffer: GIT_DIFF_MAX_BUFFER_BYTES,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      return { stdout, signal: null };
    } catch (error) {
      if ((error as { code?: string }).code === "ENOBUFS") tooLong += 1;
      return { stdout: null, signal: (error as { signal?: string | null }).signal ?? null };
    }
  }).stdout;
}

/** The diff that `scanUnifiedDiffHygiene` reads, up to the commit it starts at. */
const UNIFIED_DIFF = [
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=all",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "-U0",
] as const;

const IS_DELETED_RE = /^[^\n]*\ndeleted file mode /;

/** The changed lines of this file on one side of it, without their sign. */
function linesOf(text: string, side: "-" | "+"): string {
  const lines = text.slice(text.indexOf("\n@@ ") + 1).split(/(?<=\n)/);
  return lines
    .flatMap((line, at) => (line.startsWith(side) ? line.slice(1, lines[at + 1]?.startsWith("\\") ? -1 : undefined) : []))
    .join("");
}

/**
 * The pointer of Git LFS that is one side of this file, "-" or "+", and null when that side is
 * anything else. A hunk does not show that more of the file follows it, but the name git gives
 * the content does.
 */
function lfsPointerOf(text: string, side: "-" | "+"): string | null {
  const names = /\nindex ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(text.slice(0, text.indexOf("\n@@ ")));
  const content = linesOf(text, side);
  if (names === null || !isLfsPointer(content)) return null;
  const name = createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex");
  return name.startsWith(names[side === "-" ? 1 : 2]!) ? content : null;
}

/**
 * This diff as it can be read for evidence. Null, for no answer, when git cannot name the
 * attributes, when another filter's file changed, or when a hidden file cannot be read.
 *
 * With the filters off, git compares what is on the disk with the filtered content it stored,
 * so hunks between the two are nobody's edit. A Git LFS file is therefore left out when one
 * side of it is a pointer or it is no text. One that LFS did not convert, because it was
 * committed before or is not stored yet, is read like any other. A text file that an attribute
 * hides, which git answers "Binary files differ" for, is asked about again by `diffsAsText`, and
 * a diff that was read in parts may not grow by it beyond what the whole one may be.
 */
function* readableDiff(
  guard: AnyGuard,
  base: string,
  { text: diffText, isInParts }: ShownDiff,
): GitSteps<string | null> {
  const files = splitByFile(diffText);
  const binary = files.filter(isBinary);
  if (files.length === 0 || (guard.filters.size === 0 && binary.length === 0)) return diffText;
  const filtered = yield* filteredPaths(guard, [...new Set(files.flatMap((file) => file.paths))]);
  const hidden = yield* hiddenFiles(guard, binary.flatMap((file) => file.paths.slice(-1)));
  if (filtered === null || hidden === null) return null;
  const isOfOtherFilter = (path: string) => filtered.get(path)?.kind === "other";
  const asked = binary.filter(({ paths }) => hidden.has(paths.at(-1)!) && !paths.some(isOfOtherFilter));
  const left = isInParts ? GIT_DIFF_MAX_BUFFER_BYTES - Buffer.byteLength(diffText) : undefined;
  const texts = yield* diffsAsText(guard, base, asked.map(({ paths }) => ({ from: paths[0]!, path: paths.at(-1)! })), left);
  if (texts === null) return null;
  const kept: string[] = [];
  for (const file of files) {
    const { text, paths } = file;
    const asText = asked.includes(file) ? texts.get(paths.at(-1)!)! : undefined;
    // A NUL is what makes git itself call a file binary.
    const hasNoLines = asText === undefined ? binary.includes(file) : NUL_BEFORE_RE.test(asText);
    const shown = asText === undefined || hasNoLines ? text : pathText(asText);
    const isFiltered = paths.some((path) => filtered.has(path));
    // A deleted file has only its stored side.
    if (isFiltered && !IS_DELETED_RE.test(text)) {
      if (paths.some(isOfOtherFilter)) return null;
      // Nothing else would say that a test moved to where none is looked for.
      if (!filtered.has(paths[0]!) && isTestFilePath(paths[0]!) && !isTestFilePath(paths.at(-1)!)) return null;
      if (hasNoLines || isSameContent(file) || lfsPointerOf(shown, "-") !== null || lfsPointerOf(shown, "+") !== null) continue;
    }
    // Taken out of LFS as it is: its text was there before, in the place that the pointer names.
    const digest = /sha256:(\S+)/.exec(lfsPointerOf(shown, "-") ?? "")?.[1];
    if (digest !== undefined && digest === createHash("sha256").update(linesOf(shown, "+")).digest("hex")) continue;
    kept.push(shown);
  }
  return kept.join("");
}

/** The most files that `diffInParts` asks about one by one. */
const MAX_FILES_ASKED = 100;

const headerOf = ({ text }: FileDiff): string => text.split("\n@@ ", 1)[0]!;
const isMoved = (part: FileDiff): boolean => /\n(?:rename|copy) from /.test(headerOf(part));
const losesFile = (part: FileDiff): boolean => /\n(?:deleted file mode|rename from) /.test(headerOf(part));
const bringsFile = (part: FileDiff): boolean => /\n(?:new file mode|rename to|copy to) /.test(headerOf(part));
/** Whether git names no content, because it is the same on both sides: a file that got another name or mode. */
const isSameContent = (part: FileDiff): boolean => !/\nindex /.test(headerOf(part));

/** `parts` by the path that each has now, or null when two have one, as a file and the link in its place. */
function byPath(parts: readonly FileDiff[]): Map<string, FileDiff> | null {
  const found = new Map(parts.map((part) => [part.paths.at(-1)!, part]));
  return found.size === parts.length ? found : null;
}

/**
 * Whether git pairs no other files than `all` shows when it is asked at once about each of `apart`
 * that is gone or new and about what it could be paired with. Null when git does not say, or when
 * it would be asked too much.
 */
function* arePairedAsShown(
  guard: AnyGuard,
  base: string,
  apart: readonly FileDiff[],
  all: readonly FileDiff[],
): GitSteps<boolean | null> {
  const gone = all.filter(losesFile);
  const brought = all.filter(bringsFile);
  const pairs = apart.flatMap((part) => [
    ...(bringsFile(part) ? gone : []).map(({ paths }) => ({ from: paths[0]!, path: part.paths.at(-1)! })),
    ...(losesFile(part) ? brought : []).map(({ paths }) => ({ from: part.paths[0]!, path: paths.at(-1)! })),
  ]);
  if (pairs.length > MAX_FILES_ASKED) return null;
  const answers = yield* textDiffs(guard, base, pairs, GIT_DIFF_MAX_BUFFER_BYTES);
  if (answers === null) return null;
  const nameOf = ({ paths }: FileDiff): string => paths.join("\0");
  const shown = new Set(all.filter(isMoved).map(nameOf));
  return splitByFile(pathText(answers.join(""))).every((part) => !isMoved(part) || shown.has(nameOf(part)));
}

/**
 * The diff against `base` in parts, for a repository with LFS where all of it at once was too
 * much. With the filters off git prints the whole content of an LFS file against its pointer,
 * also of one that nobody touched when it is as new as the index. What is staged is read from
 * git's own objects, which hold the pointer. Only a file changed on the disk since, or an LFS
 * file that is no pointer at `base`, is asked about by itself.
 *
 * It leaves out the content of LFS files and nothing else. So it is null, for no answer, wherever
 * the whole diff could say more: when the parts are longer together than the whole one may be, when
 * one of them is missing, is no text or stands for two files, and when git takes a file that is
 * gone in one for the new one in another.
 */
function* diffInParts(guard: AnyGuard, base: string): GitSteps<string | null> {
  if (![...guard.filters.values()].includes("lfs")) return null;
  const staged = yield* stagedDiff(guard, base, GIT_DIFF_MAX_BUFFER_BYTES);
  const parts = staged === null ? null : byPath(splitByFile(pathText(staged)));
  if (parts === null) return null;
  const onDisk = yield* changedOnDisk(guard);
  if (onDisk === null) return null;
  const names = [...new Set([...parts.keys(), ...onDisk.keys()])];
  const filtered = yield* filteredPaths(guard, names);
  if (filtered === null) return null;
  const ofLfs = names.filter((path) => filtered.get(path)?.kind === "lfs");
  // A file that is not in the staged diff is at `base` what it is in the index.
  const ids = ofLfs.map((path) => (parts.has(path) ? /\nindex ([0-9a-f]+)/.exec(parts.get(path)!.text)?.[1] : onDisk.get(path)!.indexId) ?? "0");
  const pointers = yield* arePointers(guard, ids);
  if (pointers === null) return null;
  const wasPointer = new Set(ofLfs.filter((_, index) => pointers[index]));
  const asked: { path: string; from?: string }[] = [];
  const passedOver: FileDiff[] = [];
  // A git that cannot hide the attributes takes them from elsewhere for what is staged, so nobody
  // else would find the text that they hide there.
  const mayHide = guard.read.attributes !== "hidden";
  const hiddenInParts: string[] = [];
  let hasPicture = false;
  for (const path of names) {
    const part = parts.get(path);
    if (filtered.get(path)?.kind === "lfs") {
      // What is gone from both has only its stored side, which the part shows.
      const isAllShown = part !== undefined && (isSameContent(part) || (losesFile(part) && !isMoved(part)));
      if (isAllShown && !onDisk.has(path)) continue;
      // Of a new binary file the whole diff says no more than its name, and no text is its old one.
      const isStored = part !== undefined && !isMoved(part) && lfsPointerOf(part.text, "+") !== null;
      if (isStored && bringsFile(part) && !guard.pairsCopies && isBinaryOnDisk(guard, path)) {
        hasPicture = true;
        continue;
      }
      const isNew = part !== undefined && bringsFile(part) && sizeOnDisk(guard, path) > GIT_DIFF_MAX_BUFFER_BYTES;
      if (isNew && isTestFilePath(path)) return null;
      if (isNew || (wasPointer.has(path) && onDisk.get(path)?.gone !== true)) {
        passedOver.push(part ?? { text: "", paths: [path] });
        continue;
      }
    } else if (!onDisk.has(path)) {
      if (mayHide && part !== undefined && isBinary(part) && !isBinaryOnDisk(guard, path)) hiddenInParts.push(path);
      continue;
    }
    asked.push(part !== undefined && isMoved(part) ? { path, from: part.paths[0]! } : { path });
    parts.delete(path);
  }
  if (asked.length + hiddenInParts.length > MAX_FILES_ASKED) return null;
  let left = GIT_DIFF_MAX_BUFFER_BYTES - [...parts.values()].reduce((sum, { text }) => sum + Buffer.byteLength(text), 0);
  for (const path of hiddenInParts) {
    const part = parts.get(path)!;
    if (isMoved(part)) return null;
    const answer = yield* textDiffs(guard, base, [{ path }], left);
    const [asText, ...others] = answer === null ? [] : splitByFile(pathText(answer.join("")));
    if (asText === undefined || others.length > 0) return null;
    left -= Buffer.byteLength(asText.text);
    if (!asText.text.includes("\0")) parts.set(path, asText);
  }
  const kept = [...parts.values()];
  const texts = yield* textDiffs(guard, base, asked, left);
  if (texts === null || texts.some((text) => text.includes("\0"))) return null;
  const shown = splitByFile(pathText(texts.join("")));
  const answered = byPath(shown);
  if (answered === null || !asked.every(({ path }) => answered.has(path))) return null;
  // Git pairs a file that is gone with a new one, and only among what it is asked about at once.
  const all = [...kept, ...shown];
  if (hasPicture && all.some((part) => losesFile(part) && isBinary(part))) return null;
  if (guard.pairsCopies && all.some(bringsFile) && shown.length + passedOver.length > 0) return null;
  if (guard.pairsRenames && all.some(bringsFile) && all.some(losesFile)) {
    if (passedOver.some((part) => bringsFile(part) || losesFile(part))) return null;
    if ((yield* arePairedAsShown(guard, base, shown, all)) !== true) return null;
  }
  // An empty diff would say that it does not hold the edits of the run.
  return all.map(({ text }) => text).join("") || (passedOver.length > 0 ? "\n" : "");
}

/** A diff as git shows it, or what `diffInParts` puts together in its place. */
interface ShownDiff {
  text: string;
  isInParts: boolean;
}

function* shownDiff(guard: AnyGuard, base: string): GitSteps<ShownDiff | null> {
  const whole = yield unifiedDiff(guard, base);
  if (whole !== null) return { text: whole, isInParts: false };
  const text = yield* diffInParts(guard, base);
  return text === null ? null : { text, isInParts: true };
}

/** The run's part of a diff, file by file, or why nobody can say. */
type ShareOfRun = { files: FileHygiene[]; isBinary?: boolean } | { unread: DiffUnread };

/** What a run did, or why nobody can say. */
type RunDiff = { facts: SessionHygieneFacts } | { unread: DiffUnread };

/**
 * The diff of a run that began at `base`. It holds the work of others too once that was pulled,
 * merged or stepped to, and then only the run's share counts (docs/specs/run-diff-scope.md). So
 * does what the run left on another branch.
 */
function* readRunDiff(guard: AnyGuard, base: string, edited: boolean, run: RunScope | undefined): GitSteps<RunDiff> {
  try {
    let commits: RunCommits | undefined;
    if (run?.since !== undefined) {
      const { since, sessionId } = run;
      const made = yield* runCommits(guard, base, since, (folder) =>
        sessionsIn(folder).some((other) => other !== sessionId && run.isActive(other)),
      );
      if (made === null) return { unread: "not_read" };
      commits = made;
    }
    const read = yield* readShownDiff(guard, base, edited, run, commits);
    if ("unread" in read && (read.unread === "not_read" || read.unread === "refused")) return read;
    const shares = [read];
    for (const branch of commits?.branches ?? []) shares.push(yield* readBranch(guard, base, branch));
    if (commits?.hasMoreBranches) shares.push({ unread: "commits_unknown" });

    const found = shares.filter((share) => "files" in share);
    const facts = factsOf(found.map(({ files }) => files));
    if (hasHygieneWarning(facts)) return { facts };
    const unread = shares.find((share) => "unread" in share && share.unread !== "empty");
    if (unread !== undefined && "unread" in unread) return unread;
    const isHidden = found.some(({ isBinary }) => isBinary) || (yield* hasUnseenChange(guard, isTestOrGate));
    if (isHidden) return { unread: "hidden" };
    return found.length === 0 ? { unread: "empty" } : { facts };
  } catch (error) {
    // Who awaits git asks again, and whoever cannot wait may not call this a whole reading.
    if (guard.read.mustAnswer || !(error instanceof NoAnswer)) throw error;
    return { unread: "not_read" };
  }
}

/** The sum of what was read in several places. What two of them have in one file counts once, and
 *  what the run took out in one does not make up for what it added in another. */
function factsOf(places: readonly FileHygiene[][]): SessionHygieneFacts {
  const facts = hygieneOf([]);
  const counted: FileHygiene[] = [];
  for (const files of places) {
    const rest = notYetCounted(files, counted);
    const [alone, more] = [hygieneOf(files), hygieneOf(rest.map(({ file }) => file))];
    more.gateFilesModified = hygieneOf(rest.filter(({ isThere }) => !isThere).map(({ file }) => file)).gateFilesModified;
    for (const count of Object.keys(facts) as (keyof SessionHygieneFacts)[]) {
      // A move there and a new one here can look like the same, so no place counts for less than it has.
      if (count !== "diffInspected") facts[count] = Math.max(facts[count] + more[count], alone[count]);
    }
    counted.push(...files);
  }
  return facts;
}

/** What of a branch that HEAD does not hold is the run's. Nothing of it is on the disk, so its
 *  stored text is read, and nobody can tell where git does not show that. */
function* readBranch(guard: AnyGuard, base: string, { tip, own, atMost, isAll }: BranchCommits): GitSteps<ShareOfRun> {
  const sure = { ...guard, read: { ...guard.read, mustAnswer: true } };
  const whole = yield* changeOfBranch(sure, base, tip);
  const made = isAll ? "" : yield* changesOf(sure, own);
  const perhaps = atMost.length === 0 ? made : yield* changesOf(sure, atMost);
  if (whole === null || made === null || perhaps === null) return { unread: "commits_unknown" };
  const parts = splitByFile(whole);
  const net = parts.map(({ paths }) => ({ path: paths.at(-1)!, from: paths[0]! }));
  const [surely, possibly] = [made, perhaps].map((diff) => new RunChanges(withoutMergedLines(diff), net));
  const touched = isAll ? parts : parts.filter(({ paths }) => possibly!.has(paths.at(-1)!) || surely!.has(paths.at(-1)!));
  const diff = touched.map(({ text }) => text).join("");
  const isBinary = holdsBinaryTest(diff) || touched.some(isPointerOfTest);
  const files = scanFiles(diff);
  if (isAll) return { files, isBinary };
  const share = surely!.shareOf(files);
  const most = possibly!.hasMoreThan(net.map(({ path }) => path)) ? scanFiles(whole) : possibly!.shareOf(files);
  return holdsMore(most, share) ? { unread: "commits_unknown" } : { files: share, isBinary };
}

/** Whether `most` has more of any kind than `share`. */
function holdsMore(most: readonly FileHygiene[], share: readonly FileHygiene[]): boolean {
  const sure = Object.values(hygieneOf(share)).map(Number);
  return Object.values(hygieneOf(most)).some((count, index) => Number(count) > sure[index]!);
}

function* readShownDiff(
  guard: AnyGuard,
  base: string,
  edited: boolean,
  run: RunScope | undefined,
  commits: RunCommits | undefined,
): GitSteps<ShareOfRun> {
  if (run !== undefined && commits?.isAll === false) return yield* readShare(guard, base, edited, run, commits);
  const diff = yield* shownDiff(guard, base);
  if (diff === null) return { unread: "not_read" };
  const newFiles = yield* newFilesOf(guard, run);
  if (edited && diff.text + newFiles === "") return { unread: "empty" };
  const readable = yield* readableDiff(guard, base, diff);
  if (readable === null) return { unread: yield* whyNotReadable(guard, diff.text) };
  return { files: scanFiles(readable + newFiles), isBinary: holdsBinaryTest(readable + newFiles) };
}

const isBinary = ({ text }: FileDiff): boolean => /\nBinary files [^\n]* differ\n/.test(text);

/** Whether git shows no line of a test or a gate file that is still there, because it calls it binary. */
const holdsBinaryTest = (diff: string): boolean =>
  splitByFile(diff).some((file) => isBinary(file) && !IS_DELETED_RE.test(file.text) && isTestOrGate(file.paths.at(-1)!));

/** Whether git shows no more of a test or a gate file than the pointer that Git LFS keeps for it. */
const isPointerOfTest = (file: FileDiff): boolean =>
  isTestOrGate(file.paths.at(-1)!) && (["-", "+"] as const).some((side) => lfsPointerOf(file.text, side) !== null);

function unifiedDiff(guard: AnyGuard, base: string): string | null | Promise<string | null> {
  const command = [...UNIFIED_DIFF, base, "--"];
  const { stop } = guard.read;
  if (stop === undefined) return runLocalGit(guard.toplevel, command, guard);
  return runLocalGit(guard.toplevel, command, guard, stop).then((answer) => answer?.stdout ?? null);
}

/** Why `readableDiff` gave none: a file under another filter changed, or git was silent. */
function* whyNotReadable(guard: AnyGuard, diff: string): GitSteps<DiffUnread> {
  const files = splitByFile(diff).filter(({ text }) => !IS_DELETED_RE.test(text));
  const filtered = yield* filteredPaths(guard, [...new Set(files.flatMap(({ paths }) => paths))]);
  return [...(filtered?.values() ?? [])].some(({ kind }) => kind === "other") ? "refused" : "not_read";
}

function* newFilesOf(guard: AnyGuard, run: RunScope | undefined): GitSteps<string> {
  return run === undefined ? "" : yield* newFilesDiff(guard, run.written, GIT_DIFF_MAX_BUFFER_BYTES);
}

/** The share of a run in a diff that holds the work of others too. */
function* readShare(
  guard: AnyGuard,
  base: string,
  edited: boolean,
  run: RunScope,
  { own, left, atMost, isMerging }: RunCommits,
): GitSteps<ShareOfRun> {
  const sinceHead = yield* shownDiff(guard, "HEAD");
  if (sinceHead === null) return { unread: "not_read" };
  const uncommitted = yield* readableDiff(guard, "HEAD", sinceHead);
  if (uncommitted === null) return { unread: yield* whyNotReadable(guard, sinceHead.text) };
  const newFiles = yield* newFilesOf(guard, run);
  if (edited && own.length + left.length + atMost.length === 0 && uncommitted + newFiles === "") return { unread: "empty" };
  const added = scanFiles(newFiles);

  const made = yield* changesOf(guard, own);
  const elsewhere = yield* changesOf(guard, left);
  const perhaps = atMost.length === 0 ? "" : yield* changesOf(guard, atMost);
  const net = yield* filesInDiff(guard, base);
  if (made === null || elsewhere === null || perhaps === null || net === null) return { unread: "not_read" };
  const touched = new RunChanges(uncommitted + withoutMergedLines(made + elsewhere + perhaps), net);
  const shared = net.filter(({ path }) => touched.has(path));
  const diff = yield* diffOf(guard, base, shared);
  if (diff === null) return { unread: "not_read" };
  const readable = yield* readableDiff(guard, base, diff);
  if (readable === null) return { unread: yield* whyNotReadable(guard, diff.text) };
  const files = scanFiles(readable);
  const certain = withoutMergedLines(made) + linesAlsoIn(readable, withoutMergedLines(elsewhere));
  // A merge or a rebase that is under way brings changes of others as uncommitted ones.
  const surely = new RunChanges((isMerging ? "" : uncommitted) + certain, net);
  const possibly = new RunChanges(uncommitted + (atMost.length === 0 ? certain : withoutMergedLines(perhaps)), net);
  const share = [...surely.shareOf(files), ...added];
  // Somebody else gave a file of the run another name on the way, or took it out.
  let most = possibly.shareOf(files);
  if (possibly.hasMoreThan(net.map(({ path }) => path))) {
    const whole = yield* shownDiff(guard, base);
    const all = whole === null ? null : yield* readableDiff(guard, base, whole);
    if (all === null) return { unread: "commits_unknown" };
    most = scanFiles(all);
  }
  return holdsMore([...most, ...added], share)
    ? { unread: "commits_unknown" }
    : { files: share, isBinary: holdsBinaryTest(readable + newFiles) };
}

/** More files than this are read in one diff with all the others. */
const MAX_FILES_ONE_BY_ONE = 40;

function* diffOf(
  guard: AnyGuard,
  base: string,
  files: readonly { path: string; from?: string }[],
): GitSteps<ShownDiff | null> {
  if (files.length === 0) return { text: "", isInParts: false };
  const texts =
    files.length > MAX_FILES_ONE_BY_ONE ? null : yield* diffsAsText(guard, base, files, GIT_DIFF_MAX_BUFFER_BYTES);
  if (texts !== null) return { text: files.map(({ path }) => pathText(texts.get(path) ?? "")).join(""), isInParts: true };
  const whole = yield* shownDiff(guard, base);
  if (whole === null) return null;
  const wanted = new Set(files.map(({ path }) => path));
  const text = splitByFile(whole.text).filter(({ paths }) => wanted.has(paths.at(-1)!)).map((file) => file.text).join("");
  return { text, isInParts: whole.isInParts };
}

/**
 * Inspect the local git diff in `cwd` from `baseSha`, or from `HEAD` when none is given,
 * and return content-free `SessionHygieneFacts`.
 */
export function inspectGitDiffHygiene(
  cwd: string,
  options: InspectGitDiffHygieneOptions = {},
): SessionHygieneFacts {
  const uninspected = emptySessionHygieneFacts(Math.max(0, Math.trunc(options.editThrashFiles ?? 0)));
  const insideWorkTree = runLocalGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (insideWorkTree === null || insideWorkTree.trim() !== "true") return uninspected;
  const guard = contentGuard(cwd);
  if (guard === null) return uninspected;

  if (options.baseSha !== undefined) {
    // From another commit it would be another diff, so there is none to fall back to.
    const base = options.baseSha?.trim() ?? "";
    if (!COMMIT_SHA_RE.test(base)) return uninspected;
    if (runLocalGit(cwd, ["cat-file", "-e", `${base}^{tree}`]) === null) return uninspected;
  }
  const base = options.baseSha?.trim() ?? "HEAD";
  const read = finishSteps(readRunDiff(guard, base, options.edited === true, options.run));
  return "facts" in read ? { ...read.facts, editThrashFiles: uninspected.editThrashFiles } : uninspected;
}

/** How many new files no reading of the run's diff holds, because nobody can tell whose they are. */
export function newFilesNotRead(cwd: string, written: () => WrittenFiles): number | null {
  return countUnreadNewFiles(cwd, written, GIT_DIFF_MAX_BUFFER_BYTES);
}

/**
 * Why a diff that begins at `baseSha` was not inspected. `base_unknown`: nobody can tell where it
 * begins. `empty`: git read it, and it holds none of the edits, as with files that git
 * ignores. `commits_unknown`: it holds a shortcut in a commit that the run or somebody else can
 * have made. `refused`: it is not read on purpose, because the repository can run a filter of
 * its own (`contentGuard`) or a file under one changed. `hidden`: git shows no line of a changed
 * test or gate file, because of a flag in the index or because it calls it binary. `not_read`: it
 * could have been read and was not, because git was too slow, it was too big or git capture is
 * off. `unread_at_end`: the end of the run was inferred and nobody read it then. `elsewhere`:
 * it was asked for in another folder than the run is recorded in.
 */
export type DiffUnread = "base_unknown" | "empty" | "commits_unknown" | "refused" | "hidden" | "not_read" | "unread_at_end" | "elsewhere";

/** The answer for a diff as it is now. */
export function whyDiffUnread(cwd: string, baseSha: string | null, run: RunScope): DiffUnread {
  if (baseSha === null || !COMMIT_SHA_RE.test(baseSha) || lacksDiffBase(cwd, baseSha)) {
    return "base_unknown";
  }
  const read = ifGitAnswers(() => ({ guard: contentGuard(cwd) }));
  if (read === null) return "not_read";
  if (read.guard === null) return "refused";
  const diff = finishSteps(readRunDiff(read.guard, baseSha, true, run));
  return "unread" in diff ? diff.unread : "not_read";
}

/**
 * What an end keeps on record of a diff that it did not inspect. Where git was silent, who
 * reads the record looks at the diff once more (`isReceiptOfElsewhere`).
 */
export type WordOfAnEnd = DiffUnread | typeof GIT_WAS_SILENT;

export function whyDiffUnreadAtEnd(...of: Parameters<typeof whyDiffUnread>): WordOfAnEnd {
  const before = tooLong;
  const why = whyDiffUnread(...of);
  return why === "not_read" && tooLong === before ? GIT_WAS_SILENT : why;
}

/**
 * The same reading for work done since `since`, without holding the thread. It compares
 * with where HEAD was at that time and has no other commit to fall back to: a diff that
 * begins elsewhere is not the diff of this work. An empty one of a run that made edits
 * since then does not hold them, so that is not inspected either. `onUnread` is told why.
 */
export async function readGitDiffHygiene(
  cwd: string,
  since: string,
  edited: boolean,
  stop: AbortSignal = new AbortController().signal,
  run?: RunScope,
  onUnread: (why: WordOfAnEnd) => void = () => {},
): Promise<SessionHygieneFacts> {
  const look = new AbortController();
  const end = () => look.abort();
  const timer = setTimeout(end, GIT_LOOK_TIMEOUT_MS);
  stop.addEventListener("abort", end);
  try {
    if (stop.aborted) throw new NoAnswer("nobody waits for git");
    const read = await readDiffSince(cwd, since, edited, look.signal, run);
    if ("facts" in read) return read.facts;
    onUnread(read.unread);
  } catch (error) {
    if (!(error instanceof NoAnswer)) throw error;
    onUnread(GIT_WAS_SILENT);
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", end);
  }
  return emptySessionHygieneFacts(0);
}

async function readDiffSince(
  cwd: string,
  since: string,
  edited: boolean,
  stop: AbortSignal,
  run: RunScope | undefined,
): Promise<RunDiff> {
  const headThen = `HEAD@{${Math.floor(Date.parse(since) / 1000)}}`;
  const found = await runLocalGit(cwd, ["rev-parse", headThen], undefined, stop);
  // Git answers with another commit and a warning when its log of HEAD cannot tell.
  if (found === null || found.stderr !== "") return { unread: "base_unknown" };
  const start = found.stdout.trim();
  if (!COMMIT_SHA_RE.test(start)) return { unread: "base_unknown" };
  const guard = await awaitSteps(contentGuardSteps(cwd, stop, true));
  if (guard === null) return { unread: "refused" };
  return awaitSteps(readRunDiff(guard, start, edited, run));
}
