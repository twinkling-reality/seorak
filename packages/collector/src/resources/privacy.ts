/**
 * The one privacy guard (ADR 011 decision 5). Every place the ledger reads
 * the filesystem or runs git asks it first: the darwin adapter before a walk
 * and for every directory a walk reaches, the git reader before it runs, and
 * discovery before it lists a folder.
 *
 * Folders macOS guards behind a privacy prompt (Desktop, Documents,
 * Downloads, iCloud Drive, app containers, the Trash, mounted volumes, and
 * the like) are never read, not even when a registered repo lives inside one,
 * and not when a symlink or another spelling leads there. Paths are compared
 * after Unicode NFC and case folding on every platform (protection.ts
 * `folded`): APFS is case-insensitive by default and keeps either Unicode
 * form, and refusing a case twin on a volume that keeps case only leaves it
 * unread. Symlinks are resolved one component
 * at a time, never with realpath: each prefix is checked before it is
 * touched, so nothing inside a protected folder, nor the folder itself, is
 * ever stat'ed. A loop, or a folder that may not be stat'ed, is answered
 * protected: unreadable means do not read.
 */
import { lstatSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { folded } from "./protection.ts";

/**
 * Folders whose reading could raise a privacy prompt or reach another app's
 * private data, relative to home. Plus /Volumes. Never read.
 */
export const PRIVACY_PROTECTED_HOME: readonly string[] = [
  "Desktop",
  "Documents",
  "Downloads",
  "Pictures",
  "Movies",
  "Music",
  ".Trash",
  "Library/Mobile Documents",
  "Library/CloudStorage",
  "Library/Containers",
  "Library/Group Containers",
  "Library/Mail",
  "Library/Messages",
  "Library/Safari",
  "Library/Calendars",
  "Library/Keychains",
  "Library/Accounts",
  "Library/Cookies",
  "Library/IdentityServices",
  "Library/Reminders",
  "Library/HomeKit",
  "Library/Suggestions",
  "Library/Biome",
  "Library/Metadata/CoreSpotlight",
  "Library/Application Support/AddressBook",
  "Library/Application Support/MobileSync",
  "Library/Application Support/CallHistoryDB",
  "Library/Application Support/Knowledge",
  "Library/Application Support/com.apple.TCC",
];

/** Protected wherever home is. */
export const PRIVACY_PROTECTED_ABSOLUTE: readonly string[] = ["/Volumes"];

/** More symlinks than this on one path is a loop. */
const MAX_LINK_HOPS = 40;

export interface PrivacyGuardOptions {
  platform: NodeJS.Platform;
  home: string;
  /** Injectable for tests. */
  lstat?: (path: string) => { isSymbolicLink(): boolean };
  readlink?: (path: string) => string;
  /** How long a resolved parent folder is reused, so a large folder's entries cost one stat each. */
  cacheMs?: number;
  now?: () => number;
}

export interface PrivacyGuard {
  /** True when reading `path` could reach a protected folder, or the path cannot be resolved. */
  isProtected(path: string): boolean;
  /** `path` with every symlink resolved; null when it is protected, unresolvable, or not absolute. */
  resolve(path: string): string | null;
  /** The folded protected roots, in both the written and the real spelling of home, for a walk's own check. */
  readonly roots: readonly string[];
  /** Fold a path for comparison: protection.ts `folded`, on every platform. */
  fold(path: string): string;
}

function within(path: string, root: string): boolean {
  if (root === sep) return path.startsWith(sep);
  return path === root || path.startsWith(root + sep);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

export function createPrivacyGuard(options: PrivacyGuardOptions): PrivacyGuard {
  const darwin = options.platform === "darwin";
  const lstat = options.lstat ?? lstatSync;
  const readlink = options.readlink ?? ((path: string) => readlinkSync(path));
  const cacheMs = options.cacheMs ?? 2_000;
  const now = options.now ?? Date.now;
  const fold = folded;

  let roots: string[] = [];
  const lexicallyProtected = (path: string) => {
    const folded = fold(path);
    return roots.some((root) => within(folded, root));
  };

  /** Resolve `parts` physically from the real folder `start`; null when protected or unresolvable. */
  const walk = (start: string, parts: string[]): string | null => {
    let resolved = start;
    let hops = 0;
    while (parts.length > 0) {
      const part = parts.shift()!;
      if (part === "" || part === ".") continue;
      if (part === "..") {
        resolved = dirname(resolved);
        continue;
      }
      const next = join(resolved, part);
      if (lexicallyProtected(next)) return null;
      let link: boolean;
      try {
        link = lstat(next).isSymbolicLink();
      } catch (error) {
        const code = errorCode(error);
        if (code !== "ENOENT" && code !== "ENOTDIR") return null;
        // Missing: nothing further to resolve, the rest stands as written.
        const rest = normalize(join(next, ...parts));
        return lexicallyProtected(rest) ? null : rest;
      }
      if (!link) {
        resolved = next;
        continue;
      }
      hops += 1;
      if (hops > MAX_LINK_HOPS) return null;
      let target: string;
      try {
        target = readlink(next);
      } catch {
        return null;
      }
      if (isAbsolute(target)) resolved = sep;
      parts.unshift(...target.split(sep));
    }
    return lexicallyProtected(resolved) ? null : resolved;
  };

  const cache = new Map<string, { at: number; real: string | null }>();
  const resolveParent = (parent: string): string | null => {
    if (cacheMs <= 0) return walk(sep, parent.split(sep));
    const at = now();
    const hit = cache.get(parent);
    if (hit !== undefined && at - hit.at < cacheMs) return hit.real;
    if (cache.size >= 4_096) cache.clear();
    const real = walk(sep, parent.split(sep));
    cache.set(parent, { at, real });
    return real;
  };

  const resolve = (path: string): string | null => {
    if (!isAbsolute(path)) return null;
    // Before anything is touched.
    if (lexicallyProtected(normalize(path))) return null;
    const parts = path.split(sep).filter((part) => part !== "");
    const last = parts.at(-1);
    if (last === undefined) return sep;
    if (last === "." || last === "..") return walk(sep, parts);
    const parent = resolveParent(sep + parts.slice(0, -1).join(sep));
    return parent === null ? null : walk(parent, [last]);
  };

  if (darwin) {
    const home = normalize(options.home);
    const writtenRoots = [...PRIVACY_PROTECTED_ABSOLUTE, ...PRIVACY_PROTECTED_HOME.map((folder) => join(home, folder))];
    roots = writtenRoots.map(fold);
    // Home's own real location, resolved against the written roots only.
    const realHome = isAbsolute(home) ? walk(sep, home.split(sep)) : null;
    if (realHome !== null && fold(realHome) !== fold(home)) {
      roots = [...roots, ...PRIVACY_PROTECTED_HOME.map((folder) => fold(join(realHome, folder)))];
    }
    roots = [...new Set(roots)];
  }

  return {
    isProtected: (path) => resolve(path) === null,
    resolve,
    get roots() {
      return roots;
    },
    fold,
  };
}

let processGuard: PrivacyGuard | null = null;

/** The guard for this machine's platform and home, made once. */
export function defaultPrivacyGuard(): PrivacyGuard {
  processGuard ??= createPrivacyGuard({ platform: process.platform, home: homedir() });
  return processGuard;
}
