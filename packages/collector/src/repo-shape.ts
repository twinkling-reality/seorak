/**
 * repo-shape.ts — derive the coarse SHAPE of a repo ON-MACHINE (CAPTURE-FOUNDATION
 * ADR-CF7): is it a monorepo, its size band, its age band. BANDS ONLY — never a raw
 * file count or commit date, so it conditions outcomes (outcome | repo-shape)
 * without pinning an exact repo. git/momentum.ts asks git and hands the answers in.
 * Every fs read is size-capped; an underivable facet omits the whole shape
 * (honest-empty, never a guessed band). Runs on the momentum path only, at
 * session start and in the daemon's hourly sweep, never on the tool.call hot path.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RepoAgeBand, RepoShape, RepoSizeBand } from "@seorak/types";

const MARKER_MAX_BYTES = 512 * 1024;

/** Read a small marker file (size-capped, fault-soft), or null. */
function readMarker(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    if (statSync(path).size > MARKER_MAX_BYTES) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Monorepo iff a workspace marker is present (existsSync) or a manifest declares
 *  workspaces. Content read only to match a closed shape, then discarded. */
function detectMonorepo(cwd: string): boolean {
  for (const f of ["pnpm-workspace.yaml", "lerna.json", "turbo.json", "nx.json", "go.work"]) {
    try {
      if (existsSync(join(cwd, f))) return true;
    } catch {
      // fs error → treat as absent
    }
  }
  const pkg = readMarker(join(cwd, "package.json"));
  if (pkg) {
    try {
      if ((JSON.parse(pkg) as { workspaces?: unknown }).workspaces !== undefined) return true;
    } catch {
      // malformed → not a workspace by this signal
    }
  }
  const cargo = readMarker(join(cwd, "Cargo.toml"));
  if (cargo && /^\s*\[workspace\]/m.test(cargo)) return true;
  return false;
}

/** Distinct tracked-file count → size band, or null when `ls-files` is unavailable. */
function sizeBandOf(out: string | null): RepoSizeBand | null {
  if (out === null) return null;
  const count = out.length === 0 ? 0 : out.split("\n").length;
  if (count < 50) return "xs";
  if (count < 200) return "s";
  if (count < 1_000) return "m";
  if (count < 5_000) return "l";
  return "xl";
}

/** Root-commit age → age band, or null when there is no root commit / not a repo. */
function ageBandOf(out: string | null): RepoAgeBand | null {
  if (out === null || out.length === 0) return null;
  // A repo can have multiple roots (merged histories); the EARLIEST is its age.
  let earliest = Number.POSITIVE_INFINITY;
  for (const line of out.split("\n")) {
    const ts = Number.parseInt(line.trim(), 10);
    if (Number.isFinite(ts) && ts < earliest) earliest = ts;
  }
  if (!Number.isFinite(earliest)) return null;
  const ageDays = (Date.now() / 1000 - earliest) / 86_400;
  if (ageDays < 30) return "new";
  if (ageDays < 180) return "recent";
  if (ageDays < 730) return "established";
  return "mature";
}

/**
 * The coarse shape of the repository at `toplevel` by what git answered to
 * `ls-files` and `log --max-parents=0` there, or undefined when it cannot be fully derived (no commits, git
 * unavailable). All three facets are required so a partial shape is never emitted.
 */
export function repoShapeOf(
  toplevel: string,
  trackedFiles: string | null,
  rootTimes: string | null,
): RepoShape | undefined {
  const sizeBand = sizeBandOf(trackedFiles);
  const ageBand = ageBandOf(rootTimes);
  if (sizeBand === null || ageBand === null) return undefined;
  return { monorepo: detectMonorepo(toplevel), sizeBand, ageBand };
}
