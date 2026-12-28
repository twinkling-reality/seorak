/**
 * Stat and text helpers, durable directory sync, and the copy that is kept of a damaged file,
 * shared across collector modules.
 */
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";

/** Return lstat metadata for `path`, or null on any filesystem error. */
export function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** Return lstat metadata for `path`, or null when ENOENT; rethrow other errors. */
export function lstatIfExists(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Whether there is nothing at `path`. False too when it cannot be known. */
export function isMissing(path: string): boolean {
  try {
    return lstatIfExists(path) === null;
  } catch {
    return false;
  }
}

/** Whether a program can be started in `path`. A link to a folder is one. */
export function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The text of the file at `path`, or null when there is no such file. Throws when the
 *  file is there and cannot be read, which says nothing about what it holds. */
export function readTextIfExists(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Thrown for a file that a newer version of Seorak wrote. It stays where it is. */
export class NewerFile extends Error {
  constructor(path: string) {
    super(`${path} is from a newer Seorak`);
  }
}

/** How many copies of a damaged file with the same time are told apart. */
const DAMAGED_COPIES = 10;

/** Keep what a damaged file of Seorak holds in a file beside it, and say so. The file itself
 *  stays until the next save replaces it, and is kept once however often it is found. Throws when
 *  it cannot be kept: nothing may be saved over it then. */
export function keepDamaged(path: string): void {
  const bytes = readFileSync(path);
  const stamp = statSync(path).mtime.toISOString().replace(/[:.]/g, "-");
  for (let copy = 0; copy < DAMAGED_COPIES; copy += 1) {
    const kept = `${path}.unusable-${stamp}${copy === 0 ? "" : `-${copy}`}`;
    try {
      writeFileSync(kept, bytes, { flag: "wx", mode: 0o600, flush: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (readFileSync(kept).equals(bytes)) return;
      continue; // a copy that was cut off, or of another file
    }
    console.error(`[seorak/collector] ${path} was damaged and is kept as ${kept}`);
    return;
  }
  throw new Error(`${path} is damaged and cannot be kept`);
}

/**
 * What to write over a config file of `size` bytes so that it reads as `text` and is never
 * cut: cutting it first loses it when the process is killed before the write. Blanks stand
 * for the rest, where JSON and TOML allow them, and those of an earlier time are dropped.
 */
export function textOver(text: string, size: number): string {
  const newline = text.endsWith("\r\n") ? "\r\n" : text.endsWith("\n") ? "\n" : "";
  let end = text.length - newline.length;
  while (end > 0 && text[end - 1] === " ") end--;
  const body = text.slice(0, end);
  return body + " ".repeat(Math.max(0, size - Buffer.byteLength(body + newline, "utf8"))) + newline;
}

/** Fsync a directory entry when the host filesystem permits syncing directories. */
export function syncDirectorySync(path: string): void {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, "r");
    fsyncSync(descriptor);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EBADF") {
      throw error;
    }
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Ignore descriptor close errors after syncing.
      }
    }
  }
}
