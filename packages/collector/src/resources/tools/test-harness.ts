/**
 * The test-harness adapter (ADR 011 decisions 4, 5 and 10): top-level entries
 * of the user temp dir, read one level deep and never below. Each entry is a
 * member of a group: the seed pattern (catalog rule S1), a pattern leak
 * findings learned, or `<label>-*` for a registered repository that its name
 * matches first, or, with no match, the temp dir's other entries. System,
 * hidden, IPC, socket, link, other users', and other volumes' entries are
 * never members.
 *
 * A temp dir can hold a hundred thousand entries, so it is listed once a step
 * (names only, sorted) and its names are turned into members a slice at a
 * time, one lstat each; the scanner resumes by name across passes.
 */
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LEARNED_PATTERN_LITERAL_PREFIX, SEED_TEMP_PATTERNS, TEMP_NEVER, hasLiteralPrefix, segmentMatcher } from "../catalog.ts";
import type { DiscoveryContext, ToolFinder } from "./types.ts";

export const TEST_HARNESS: ToolFinder = { tool: "test-harness" };

const NEVER = TEMP_NEVER.map(segmentMatcher);

/**
 * The learned temp patterns a stored value holds: strings only, and only those
 * with enough literal characters before their first wildcard. One that fails
 * leaves its entries among the temp dir's other entries, for review.
 */
export function learnedTempPatternsFrom(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && hasLiteralPrefix(item, LEARNED_PATTERN_LITERAL_PREFIX));
}

/** The temp patterns in force: the seed list, learned patterns, then one per repository label. */
export function tempPatterns(context: { repos: ReadonlyArray<{ repoLabel: string }>; learnedTempPatterns?: readonly string[] }): string[] {
  const labels = context.repos
    .map((repo) => repo.repoLabel)
    .filter((label): label is string => typeof label === "string" && /^[A-Za-z0-9._-]+$/.test(label))
    .map((label) => `${label}-*`);
  return [...new Set([...SEED_TEMP_PATTERNS, ...(context.learnedTempPatterns ?? []), ...labels])];
}

export interface TempListing {
  /** The temp root. Local only. */
  root: string;
  /** Its device: a member on another one is not a member. */
  device: number;
  /** Every name in it, sorted. Nothing is stat-ed yet. */
  names: string[];
}

/** One listing of the temp root, or null when there is none, it is protected, or it cannot be read. */
export function listTemp(context: DiscoveryContext): TempListing | null {
  const root = context.tempDir;
  if (root === null || context.isProtected(root)) return null;
  try {
    const device = lstatSync(root).dev;
    return { root, device, names: readdirSync(root).sort() };
  } catch {
    return null;
  }
}

/** A top-level temp entry that is a member. */
export interface TempMemberFound {
  name: string;
  /** The pattern it matched; null for the temp dir's other entries. */
  pattern: string | null;
  inode: number;
  bornMs: number | null;
  /** When its top level last changed: its mtime, or its ctime when that is later, as the runner reads a member's change. */
  topMtimeMs: number;
}

/** The members among `names` (a slice of one listing), in order, one lstat each. */
export function tempMembers(context: DiscoveryContext, listing: TempListing, names: readonly string[]): TempMemberFound[] {
  const patterns = tempPatterns(context).map((pattern) => ({ pattern, matches: segmentMatcher(pattern) }));
  const found: TempMemberFound[] = [];
  for (const name of names) {
    if (NEVER.some((never) => never(name))) continue;
    const path = join(listing.root, name);
    if (context.isProtected(path)) continue;
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      continue; // Gone between the listing and the stat.
    }
    if (!stat.isDirectory() && !stat.isFile()) continue; // Sockets, links, pipes.
    if (context.uid !== null && stat.uid !== context.uid) continue;
    if (stat.dev !== listing.device) continue; // A mount point: outside the root.
    const born = stat.birthtimeMs;
    found.push({
      name,
      pattern: patterns.find((entry) => entry.matches(name))?.pattern ?? null,
      inode: stat.ino,
      bornMs: Number.isFinite(born) && born > 0 ? Math.floor(born) : null,
      topMtimeMs: Math.floor(Math.max(stat.mtimeMs, stat.ctimeMs)),
    });
  }
  return found;
}
