/**
 * The audit's read side (ADR 011 decision 8c): every audit file, the current
 * `audit.jsonl` and each rotated `audit-<UTC stamp>.jsonl` beside it
 * (audit.ts `rotateAuditIfDue`, paths.ts `rotatedAuditName`), read through
 * one set of checks. The footprint's `drained` (drained.ts), which the daemon
 * reaches, takes its tails from here; a reader of whole files, such as
 * restore or `log`, streams them with `forEachAuditLine`. This module only
 * reads: it writes, removes, renames and spawns nothing, and it does not
 * import audit.ts, which reaches the runner's removals.
 *
 * THE CHECKS. Nothing is read unless the actions folder is a real folder,
 * not a link (as the inbox reader asks). Each file is read through one
 * descriptor opened without following a link and without blocking, so a FIFO
 * cannot hold the read, and only when `fstat` shows a regular file this user
 * owns that neither group nor others may write. A name that is a link, a
 * FIFO or a folder, or fails a check, gives nothing, and the other files are
 * still read.
 *
 * THE ORDER. The current file is opened first, then the rotated names are
 * listed, and a file whose device and inode this read already took is
 * skipped. A rotation between the two shows the file already opened under
 * its new name, with the same inode, so nothing is missed and nothing is
 * read twice; and a crash between rotation's link and unlink, which leaves
 * one file under two names, is read once. Lines are given oldest file first:
 * rotated files by stamp then suffix, then the current one. Each line carries
 * its own `at`, for a clock that moved back.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { actionAuditPath, actionsDirectory, ROTATED_AUDIT_NAME } from "../paths.ts";

/**
 * The size at which a run renames the audit aside before its first line. It
 * is the footprint's whole read budget (drained.ts `AUDIT_TAIL_BYTES`), so a
 * current file a run started small fits one read unless that run alone
 * wrote more.
 */
export const AUDIT_ROTATE_BYTES = 4 * 1024 * 1024;

/** The longest line any reader takes; a longer one is dropped, never an error. */
const LINE_MAX_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

/** A rotated audit in the actions folder. */
export interface RotatedAudit {
  name: string;
  path: string;
  /** Its stamp: when it was renamed aside, which is after its last line. */
  endMs: number;
}

interface OpenAudit {
  descriptor: number;
  /** Its size when opened; a reader stops there, so lines appended since are left for the next read. */
  size: number;
  /** Device and inode, so one file under two names is read once. */
  identity: string;
}

/**
 * The rotated audits in `folder`, oldest first by stamp, then by suffix; only
 * names whose stamp is a real instant. Null when the folder cannot be listed,
 * so a reader that must not miss a rotated file can say it could not look.
 */
export function readRotatedAudits(folder: string): RotatedAudit[] | null {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return null;
  }
  const found: Array<RotatedAudit & { suffix: number }> = [];
  for (const name of names) {
    const match = ROTATED_AUDIT_NAME.exec(name);
    if (match === null) continue;
    const stamp = match[1]!;
    const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}.000Z`;
    const endMs = Date.parse(iso);
    // A day the month does not have parses as another day: only a stamp that spells its own instant is one.
    if (!Number.isFinite(endMs) || new Date(endMs).toISOString() !== iso) continue;
    found.push({ name, path: join(folder, name), endMs, suffix: Number(match[2] ?? 0) });
  }
  return found
    .sort((a, b) => a.endMs - b.endMs || a.suffix - b.suffix)
    .map(({ name, path, endMs }) => ({ name, path, endMs }));
}

/** `readRotatedAudits`, where a folder that cannot be listed gives none: for rotation. */
export function listRotatedAudits(folder: string): RotatedAudit[] {
  return readRotatedAudits(folder) ?? [];
}

function isRealFolder(folder: string): boolean {
  try {
    const stats = lstatSync(folder);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Whether `folder` is a real directory owned by `uid` that neither group nor others may write. */
function isOwnedFolder(folder: string, uid: number): boolean {
  try {
    const stats = lstatSync(folder, { bigint: true });
    return stats.isDirectory() && !stats.isSymbolicLink() && stats.uid === BigInt(uid) && (stats.mode & 0o022n) === 0n;
  } catch {
    return false;
  }
}

type OpenAttempt =
  | { kind: "open"; file: OpenAudit }
  | { kind: "absent" }
  | { kind: "unreadable" };

/** `path` opened to read, distinguishing an absent file from one that failed the checks. */
function openAudit(path: string, uid: number): OpenAttempt {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unreadable" };
  }
  try {
    const stats = fstatSync(descriptor, { bigint: true });
    if (stats.isFile() && stats.uid === BigInt(uid) && (stats.mode & 0o022n) === 0n) {
      return { kind: "open", file: { descriptor, size: Number(stats.size), identity: `${stats.dev}:${stats.ino}` } };
    }
  } catch {
    // Not a file to read.
  }
  closeSync(descriptor);
  return { kind: "unreadable" };
}

/** `path` opened to read, when it is a regular file `uid` owns that group and others cannot write; null otherwise. */
function openChecked(path: string, uid: number): OpenAudit | null {
  const attempt = openAudit(path, uid);
  return attempt.kind === "open" ? attempt.file : null;
}

/** The whole lines in the last `budget` bytes of `file`, and how much of the budget they took. */
function tailOf(file: OpenAudit, budget: number): { lines: string[]; spent: number } {
  const spent = Math.min(file.size, Math.max(0, budget));
  if (spent === 0) return { lines: [], spent: 0 };
  // One byte before the tail too, so a tail that starts exactly at a line's
  // start keeps that line: the part before the first newline is then empty.
  const start = Math.max(0, file.size - spent - 1);
  const length = file.size - start;
  const buffer = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const read = readSync(file.descriptor, buffer, got, length - got, start + got);
    if (read === 0) break;
    got += read;
  }
  const parts = buffer.subarray(0, got).toString("utf8").split("\n");
  // After the last newline: nothing, or a line still being written.
  parts.pop();
  // The line the tail starts in, unless the tail is the whole file.
  if (start > 0) parts.shift();
  return { lines: parts, spent };
}

/**
 * The whole lines in the last `tailBytes` of the one audit file at `path`,
 * through the checks in the module comment, its folder included; null when
 * the folder or the file is not one to read, or the read fails. The line the
 * tail starts in and a trailing line still being written are dropped. No
 * other file is read.
 */
export function readAuditFileTail(path: string, uid: number, tailBytes: number): string[] | null {
  if (!isRealFolder(dirname(path))) return null;
  const file = openChecked(path, uid);
  if (file === null) return null;
  try {
    return tailOf(file, tailBytes).lines;
  } catch {
    return null;
  } finally {
    closeSync(file.descriptor);
  }
}

export interface ReadAuditTailsOptions {
  /**
   * Fail closed in one pass for a reader that serves the last of something:
   * requires the actions folder to be owned by `uid`, not group- or
   * other-writable, and listable, and returns null if the current file (when
   * present) or any rotated file with `endMs > sinceMs` fails the checks or
   * read, even after the byte budget is spent. Never throws.
   */
  strict?: boolean;
}

/**
 * The whole lines of the audit's newest `budget` bytes, across the current
 * file and every rotated file that ended after `sinceMs`, oldest file first;
 * null when the actions folder is not one to read or cannot be listed (or,
 * with `strict: true`, when the folder or any present file in the window
 * fails checks or reads). The current file is opened before rotated files are
 * listed (THE ORDER) and takes its tail first, then each rotated file, newest
 * first, takes the tail the budget has left, so a budget the current file
 * spends reads no rotated file (though `strict: true` still verifies every
 * remaining in-window rotated file passes checks). In each tail, the line it
 * starts in and a trailing line still being written are dropped. Never throws.
 */
export function readAuditTails(
  directory: string | undefined,
  uid: number,
  budget: number,
  sinceMs: number,
  options: ReadAuditTailsOptions = {},
): string[] | null {
  const strict = options.strict === true;
  try {
    const folder = actionsDirectory(directory);
    if (strict ? !isOwnedFolder(folder, uid) : !isRealFolder(folder)) return null;
    const seen = new Set<string>();
    const newestFirst: string[][] = [];
    let left = budget;

    if (!strict) {
      // Open the current file before listing rotated names (THE ORDER); if the
      // folder cannot be listed, close it and return null rather than silently
      // under-reporting only the current file while rotated files are hidden.
      const current = openChecked(actionAuditPath(directory), uid);
      try {
        const rotatedFiles = readRotatedAudits(folder);
        if (rotatedFiles === null) return null;
        const take = (file: OpenAudit | null, close: boolean): void => {
          if (file === null) return;
          try {
            if (seen.has(file.identity)) return;
            seen.add(file.identity);
            const { lines, spent } = tailOf(file, left);
            newestFirst.push(lines);
            left -= spent;
          } catch {
            // A file that cannot be read gives nothing; the others still count.
          } finally {
            if (close) closeSync(file.descriptor);
          }
        };
        take(current, false);
        for (const rotated of rotatedFiles.reverse()) {
          if (left <= 0 || rotated.endMs <= sinceMs) break;
          take(openChecked(rotated.path, uid), true);
        }
        return newestFirst.reverse().flat();
      } finally {
        if (current !== null) closeSync(current.descriptor);
      }
    }

    // Open the current file before listing rotated names (THE ORDER), and read
    // each validated descriptor once so no second pass can fall back to stale files.
    const currentAttempt = openAudit(actionAuditPath(directory), uid);
    if (currentAttempt.kind === "unreadable") return null;
    const current = currentAttempt.kind === "open" ? currentAttempt.file : null;
    try {
      const rotatedFiles = readRotatedAudits(folder);
      if (rotatedFiles === null) return null;
      if (current !== null) {
        seen.add(current.identity);
        const { lines, spent } = tailOf(current, left);
        newestFirst.push(lines);
        left -= spent;
      }
      for (const rotated of rotatedFiles.reverse()) {
        if (rotated.endMs <= sinceMs) break;
        const file = openChecked(rotated.path, uid);
        if (file === null) return null;
        try {
          if (seen.has(file.identity)) continue;
          seen.add(file.identity);
          if (left > 0) {
            const { lines, spent } = tailOf(file, left);
            newestFirst.push(lines);
            left -= spent;
          }
        } finally {
          closeSync(file.descriptor);
        }
      }
      return newestFirst.reverse().flat();
    } finally {
      if (current !== null) closeSync(current.descriptor);
    }
  } catch {
    return null;
  }
}

/** Give `visit` each whole line of `file` up to its size when opened, in 64 KiB reads; an overlong line and a last line with no newline are dropped. */
function streamLines(file: OpenAudit, visit: (line: string) => void): void {
  const chunk = Buffer.alloc(READ_CHUNK_BYTES);
  let parts: Buffer[] = [];
  let lineBytes = 0;
  for (let position = 0; position < file.size; ) {
    let read: number;
    try {
      read = readSync(file.descriptor, chunk, 0, Math.min(chunk.length, file.size - position), position);
    } catch {
      return;
    }
    if (read === 0) return;
    position += read;
    const view = chunk.subarray(0, read);
    for (let from = 0; ; ) {
      const end = view.indexOf(10, from);
      const part = view.subarray(from, end === -1 ? read : end);
      lineBytes += part.length;
      // An overlong line is dropped as it is read, and only its length is kept.
      if (lineBytes > LINE_MAX_BYTES) parts = [];
      else parts.push(Buffer.from(part));
      if (end === -1) break;
      if (lineBytes > 0 && lineBytes <= LINE_MAX_BYTES) visit(Buffer.concat(parts).toString("utf8"));
      parts = [];
      lineBytes = 0;
      from = end + 1;
    }
  }
  // A last line with no newline was cut off mid-write, or is still being written, and is not given.
}

/**
 * Give `visit` every whole line of every audit file, rotated files oldest
 * first, then the current one, each through the checks in the module
 * comment; false when the actions folder is not one to read, or cannot be
 * listed, so no rotated file's lines are ever missing without a word: then
 * nothing is given, not even the current file's. A line over 64 KiB, an
 * empty line, and a file's last line with no newline are not given.
 */
export function forEachAuditLine(directory: string | undefined, uid: number, visit: (line: string) => void): boolean {
  const folder = actionsDirectory(directory);
  if (!isRealFolder(folder)) return false;
  // Opened before the rotated names are listed: see THE ORDER.
  const current = openChecked(actionAuditPath(directory), uid);
  try {
    const rotatedFiles = readRotatedAudits(folder);
    if (rotatedFiles === null) return false;
    const seen = new Set<string>(current === null ? [] : [current.identity]);
    for (const rotated of rotatedFiles) {
      const file = openChecked(rotated.path, uid);
      if (file === null) continue;
      try {
        if (seen.has(file.identity)) continue;
        seen.add(file.identity);
        streamLines(file, visit);
      } finally {
        closeSync(file.descriptor);
      }
    }
    if (current !== null) streamLines(current, visit);
  } finally {
    if (current !== null) closeSync(current.descriptor);
  }
  return true;
}
