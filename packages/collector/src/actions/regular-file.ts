/**
 * Reading one of the runner's small state files (the lock, the daemon's
 * lease, a taken request, an inbox request) or the repo salt. Opened without
 * blocking and without making a terminal this process's controlling one, then
 * checked to be a regular file on the open descriptor itself, so nothing put
 * in the file's place between a look and the read can make the read wait (a
 * FIFO with no writer) or read something else.
 *
 * A link is never opened, unless the caller asks to follow one this user
 * owns. Then what it names must be a regular file before anything is opened,
 * so a device behind it is never opened, and the file it opens must be this
 * user's, as fstat on the open descriptor answers, so a link swapped in after
 * the look is caught. With that option a path that is neither a link nor a
 * regular file is not opened either. The caller may also ask for the file to
 * be narrowed to owner-only, which is done through that same descriptor, never
 * by path, whether or not a link led to it.
 */
import { closeSync, constants, fchmodSync, fstatSync, openSync, readSync, statSync, type Stats } from "node:fs";
import { lstatOrNull } from "../fs-utils.ts";

/** Why a file at the path was not read. */
export type NotReadReason = "too_large" | "not_regular" | "not_ours" | "unreadable";

export type RegularFileRead =
  | { kind: "absent" }
  /** Something is there, but not a regular file within the bound; its stats when they could be read. */
  | { kind: "other"; stats: Stats | null; reason: NotReadReason }
  | { kind: "file"; text: string; stats: Stats };

export interface RegularFileOptions {
  /** Follow a link this user owns to a file this user owns. Off: a link is never opened. */
  followOwnLink?: boolean;
  /** Narrow a regular file this user owns to owner-only through its descriptor. */
  ownerOnly?: boolean;
  /** Read the last `maxBytes` of a longer file, where it is else refused; its first line is then cut. */
  tail?: boolean;
  /** Told once the file has been narrowed. */
  onNarrow?: () => void;
}

/** Read `path` as UTF-8 when it is a regular file of at most `maxBytes`. Never throws. */
export function readRegularFile(path: string, maxBytes: number, options: RegularFileOptions = {}): RegularFileRead {
  const uid = process.getuid?.() ?? -1;
  let throughLink = false;
  if (options.followOwnLink === true) {
    const seen = lstatOrNull(path);
    if (seen?.isSymbolicLink()) {
      if (seen.uid !== uid) return { kind: "other", stats: seen, reason: "not_ours" };
      // What the link names, looked at before anything is opened. The fstat after the open still decides.
      let named: Stats;
      try {
        named = statSync(path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return { kind: "absent" };
        return { kind: "other", stats: seen, reason: code === "ELOOP" ? "not_regular" : "unreadable" };
      }
      if (!named.isFile()) return { kind: "other", stats: named, reason: "not_regular" };
      throughLink = true;
    } else if (seen !== null && !seen.isFile()) {
      return { kind: "other", stats: seen, reason: "not_regular" };
    }
  }
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY | (throughLink ? 0 : constants.O_NOFOLLOW));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "absent" };
    // A link refused by O_NOFOLLOW, or a file this user cannot open.
    return { kind: "other", stats: lstatOrNull(path), reason: code === "ELOOP" ? "not_regular" : "unreadable" };
  }
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) return { kind: "other", stats, reason: "not_regular" };
    if (throughLink && stats.uid !== uid) return { kind: "other", stats, reason: "not_ours" };
    if (options.ownerOnly === true && stats.uid === uid && (stats.mode & 0o077) !== 0) {
      let narrowed = false;
      try {
        fchmodSync(descriptor, 0o600);
        narrowed = true;
      } catch {
        // Left as it is: reading goes on either way.
      }
      if (narrowed) {
        try {
          options.onNarrow?.();
        } catch {
          // The caller's hook never changes the read.
        }
      }
    }
    // One byte past the bound says it is too long without reading the rest. A short read only cuts the
    // text, which then parses as nothing: every caller fails closed on that. Only the bytes read are
    // used, so the buffer need not be zeroed first.
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    const from = options.tail === true && stats.size > maxBytes ? stats.size - maxBytes : null;
    const read = readSync(descriptor, buffer, 0, from === null ? buffer.length : maxBytes, from);
    if (read > maxBytes) return { kind: "other", stats, reason: "too_large" };
    return { kind: "file", text: buffer.subarray(0, read).toString("utf8"), stats };
  } catch {
    return { kind: "other", stats: lstatOrNull(path), reason: "unreadable" };
  } finally {
    try {
      closeSync(descriptor);
    } catch {
      // Nothing more is read from it; a close that fails leaves nothing to report.
    }
  }
}
