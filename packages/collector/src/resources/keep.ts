/**
 * The developer's keep list (ADR 011 decision 4, `keep_list`): `keep.json` in
 * the Seorak folder, `{"version":1,"paths":[...]}`. Seorak reads it and never
 * writes it. Each absolute path keeps itself, everything under it, and any row
 * that holds it, since removing the holder would remove it too.
 *
 * A missing file keeps nothing. Anything else that is not exactly that shape
 * (unreadable, too large, not a regular file, a symlink, not JSON, another
 * version, another key, a path that is not absolute) is unknown: the list is
 * null, and every row it could have kept is `unverified`, never `safe`. The
 * file is opened without following a link and without waiting on a pipe, and
 * checked to be a regular file on the open descriptor, so what is read is what
 * was checked.
 *
 * A path written through a symlink keeps its real place too: each entry is
 * kept as written and, when it resolves, as the folder it names. Paths compare
 * folded (protection.ts `matchKey`) on every platform and volume: keeping a
 * case twin too only leaves it alone. The `platform` arguments decide nothing
 * now and stay so callers keep their shape.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { matchKey, type ProtectionContext } from "./protection.ts";

export const KEEP_FILE = "keep.json";

/** Larger than any list a person writes by hand; past it the file is not read. */
export const KEEP_MAX_BYTES = 256 * 1024;

export interface KeepList {
  /** Kept paths folded (`matchKey`), without a trailing slash. */
  paths: readonly string[];
}

/** The file's text, read from one descriptor opened without following a link or blocking; "missing" or null as readKeepList says. */
function readKeepFile(file: string): string | "missing" | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > KEEP_MAX_BYTES) return null;
    const text = readFileSync(fd, "utf8");
    return Buffer.byteLength(text, "utf8") > KEEP_MAX_BYTES ? null : text;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Read `keep.json` from `seorakDir`. An empty list when it is missing; null
 * when it cannot be trusted. `resolve` gives an entry's real path through the
 * privacy guard, or null; each entry that resolves is kept there as well.
 */
export function readKeepList(
  seorakDir: string,
  _platform: ProtectionContext["platform"],
  resolve: (path: string) => string | null = () => null,
): KeepList | null {
  const text = readKeepFile(join(seorakDir, KEEP_FILE));
  if (text === "missing") return { paths: [] };
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "paths" || keys[1] !== "version" || value.version !== 1) return null;
  if (!Array.isArray(value.paths)) return null;
  const paths: string[] = [];
  for (const entry of value.paths) {
    if (typeof entry !== "string" || entry.length === 0 || !isAbsolute(entry) || entry.includes("\u0000")) return null;
    paths.push(trimmed(matchKey(entry)));
    let real: string | null = null;
    try {
      real = resolve(entry);
    } catch {
      real = null;
    }
    if (real !== null && isAbsolute(real)) paths.push(trimmed(matchKey(real)));
  }
  return { paths: [...new Set(paths)] };
}

/** Whether any spelling of a row's path is kept, inside a kept path, or holds one. */
export function isKept(list: KeepList, spellings: readonly (string | null)[], _platform: ProtectionContext["platform"]): boolean {
  for (const spelling of spellings) {
    if (spelling === null) continue;
    const key = trimmed(matchKey(spelling));
    for (const kept of list.paths) {
      if (within(key, kept) || within(kept, key)) return true;
    }
  }
  return false;
}

function trimmed(key: string): string {
  return key.length > 1 && key.endsWith("/") ? key.replace(/\/+$/, "") || "/" : key;
}

function within(path: string, root: string): boolean {
  if (root === "/") return path.startsWith("/");
  return path === root || path.startsWith(root + "/");
}
