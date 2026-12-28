/**
 * What `clean` on a path row needs beyond the file system (ADR 011 decision
 * 8c, U5b1): which kinds and catalog entries are built, where an item is set
 * aside, and the kind's own evidence, gathered again at the moment of action.
 *
 * Built: a dependency folder, a build folder, and a catalog cache whose entry
 * asks only for checks the runner makes itself (the lifecycle window, no
 * socket, no process inside, git's ignore and tracked answers, a sibling that
 * proves what made the item), or a catalog cache whose entry reclaims through
 * its tool's own prune (A2), which the plan carries. An entry that needs an
 * app's processes, a version, a restart, or a per-file age is not built, and
 * neither is any other kind.
 *
 * `trash` (U5b2) is built for every path kind the classifier offers it on:
 * a standalone repository (`worktree`), agent data, a dependency folder, a
 * build folder, and a catalog cache. Nothing of the kind's own evidence is
 * asked again: that evidence is what made the row `needs_review`, and the
 * developer acknowledged it. The kind's quiet window is still asked; an
 * acknowledged `recently_active` shortens it to `ACKNOWLEDGED_QUIET_MS`
 * (30 s), never to zero. Agent data is served only for an agent whose
 * sessions the runner can ask about (offers.ts `trashSessions`).
 *
 * What each fix is built for (kinds, catalog preconditions, served agents) is
 * `resources/offers.ts`'s, the one source the classifier reads too; the plans
 * here take their refusals from it and add how the item is checked.
 *
 * Git is asked fresh, with no kept answers, through the classifier's own
 * read-only reader, and every question about one item shares one deadline.
 * The sibling is asked fresh too, through the app evidence's `siblingExists`.
 * Anything that cannot answer leaves the item `unverified`.
 */
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { IDLE_THRESHOLD_MS } from "@seorak/types";
import { siblingExists } from "../resources/app-evidence.ts";
import { SEED_CATALOG, enabledRules, expandBraces, isGlob, type CatalogEntry, type CatalogPlatform, type CatalogPrune } from "../resources/catalog.ts";
import { MANIFEST_RESTORE_TOOLS } from "../resources/classifier.ts";
import { createGitEvidenceSources, gatherBuildEvidence, gatherRestoreEvidence, gitCaller, type GitEvidenceSources } from "../resources/git-evidence.ts";
import { GIT_KINDS, LIFECYCLE_QUIET_MS, cleanRefusal, prunesThroughTool, removeWorktreeRefusal, trashRefusal } from "../resources/offers.ts";
import type { PrivacyGuard } from "../resources/privacy.ts";
import type { ResourceRecord } from "../resources/store.ts";
import { TOOL_ADAPTERS } from "../resources/tools/index.ts";
import type { MemberSkipReason } from "./audit.ts";
import { SET_ASIDE_PREFIX } from "./remove.ts";
import { TRASH_STAGE_PREFIX } from "./trash.ts";

export { agentDataSessions, type AgentDataSessions } from "../resources/offers.ts";

/** The classifier's quiet window for a kind without its own lifecycle window. */
const DEFAULT_QUIET_MS = 24 * 60 * 60_000;

/**
 * The quiet window `trash` keeps when the developer acknowledged an item as
 * `recently_active`: the session idle threshold, never zero. The
 * acknowledgement covers the activity the scan saw; a change this new at the
 * moment of action means something is writing there now, and the item is
 * refused `recently_active` whatever was acknowledged.
 */
export const ACKNOWLEDGED_QUIET_MS = IDLE_THRESHOLD_MS;

export type PathPlan =
  | { ok: false; reason: "not_built" | "not_offered" }
  | {
      ok: true;
      /** The kind's quiet window; null when it has none. */
      quietMs: number | null;
      /** A dependency folder's own credential-named files go with it; every other kind's stay. */
      credentialNames: "skip" | "allow";
      /** How the tool's own prune reclaims it, for a cache whose entry prunes through its tool; absent otherwise. */
      prune?: CatalogPrune;
    };

/** Whether `clean` is built for this row and catalog entry, and how its item is checked. */
export function pathPlan(record: Pick<ResourceRecord, "kind" | "location">, entry: CatalogEntry | null): PathPlan {
  const refused = cleanRefusal(record, entry);
  if (refused !== null) return { ok: false, reason: refused };
  const plan = { ok: true as const, quietMs: LIFECYCLE_QUIET_MS[record.kind] ?? null, credentialNames: record.kind === "dependencies" ? ("allow" as const) : ("skip" as const) };
  // cleanRefusal builds a pruning entry only when it declares how.
  return prunesThroughTool(entry) && entry?.prune !== undefined ? { ...plan, prune: entry.prune } : plan;
}

/**
 * Whether `trash` is built for this row and catalog entry (never under one
 * that prunes only through its tool), and how its item is checked: the
 * kind's quiet window (the classifier's one-day default for a kind without
 * its own), and a dependency folder's own credential-named files go with it.
 * When the developer acknowledged `recently_active`, the runner shortens the
 * window to `ACKNOWLEDGED_QUIET_MS`, never to zero.
 */
export function trashPlan(record: Pick<ResourceRecord, "kind" | "location">, entry: CatalogEntry | null): PathPlan {
  const refused = trashRefusal(record, entry);
  if (refused !== null) return { ok: false, reason: refused };
  return {
    ok: true,
    quietMs: LIFECYCLE_QUIET_MS[record.kind] ?? DEFAULT_QUIET_MS,
    credentialNames: record.kind === "dependencies" ? "allow" : "skip",
  };
}

/**
 * Whether `remove_worktree` is built for this row, and how its item is
 * checked (worktree.ts): a `worktree` row only, walked whole with the kind's
 * quiet window (three days), shortened as for `trash` when the developer
 * acknowledged it as recently active. Its own credential names go with it:
 * git removes only what its commits keep, what it ignores, and nothing
 * else, and every ignored entry is checked by name and walked first.
 */
export function worktreePlan(record: Pick<ResourceRecord, "kind" | "location">): PathPlan {
  const refused = removeWorktreeRefusal(record);
  if (refused !== null) return { ok: false, reason: refused };
  return { ok: true, quietMs: LIFECYCLE_QUIET_MS.worktree ?? DEFAULT_QUIET_MS, credentialNames: "allow" };
}

/** A catalog root spelled from home with no wildcard, as a path; null otherwise. */
function literalHomePath(root: string, home: string): string | null {
  if (!root.startsWith("~/") || root.split("/").some(isGlob)) return null;
  return join(home, root.slice(2));
}

/**
 * The folders a catalog cache may be set aside in: the parent of every
 * enabled cache entry's literal home root. The remainder journal accepts
 * set-aside locations directly in these.
 */
export function cacheParents(platform: CatalogPlatform, home: string): string[] {
  const parents = new Set<string>();
  for (const rule of enabledRules(platform, SEED_CATALOG)) {
    if (rule.kind !== "cache") continue;
    for (const entry of rule.entries) {
      for (const root of entry.roots.flatMap(expandBraces)) {
        const path = literalHomePath(root, home);
        if (path !== null) parents.add(dirname(path));
      }
    }
  }
  return [...parents].sort();
}

/**
 * The root patterns agent data is found under: each adapter's agent data
 * machine roots. A per-project folder's row carries its parent with `/*`,
 * which is also its adapter's machine root.
 */
export function agentDataPatterns(platform: CatalogPlatform): string[] {
  const patterns = new Set<string>();
  for (const adapter of TOOL_ADAPTERS) {
    for (const root of adapter.machineRoots ?? []) {
      if (root.kind === "agent_data" && root.platforms.includes(platform)) patterns.add(root.pattern);
    }
  }
  return [...patterns].sort();
}

/**
 * The folder an agent data item named by `pattern` is staged in, or null
 * when `path` is not where the pattern names. `~/a/*` names a folder's
 * direct child, staged in `~/a`; a literal `~/a/b` names itself, staged in
 * `~/a`. Any other wildcard names nothing.
 */
function agentDataFolder(pattern: string, home: string, path: string): string | null {
  if (pattern.endsWith("/*")) {
    const parent = literalHomePath(pattern.slice(0, -2), home);
    return parent !== null && dirname(path) === parent ? parent : null;
  }
  const literal = literalHomePath(pattern, home);
  return literal !== null && literal === path ? dirname(literal) : null;
}

/** The folders agent data is staged in; the remainder journal accepts stage folders directly in these. */
export function agentDataParents(platform: CatalogPlatform, home: string): string[] {
  const parents = new Set<string>();
  for (const pattern of agentDataPatterns(platform)) {
    const root = literalHomePath(pattern.endsWith("/*") ? pattern.slice(0, -2) : pattern, home);
    if (root !== null) parents.add(pattern.endsWith("/*") ? root : dirname(root));
  }
  return [...parents].sort();
}

/** Why a folder is one the runner sets items aside in. */
export type SetAsideRole = "configured" | "checkout" | "cache" | "agent_data";

/**
 * The root a run sets aside in when it is given none: the temp root, TMPDIR's
 * real path or the system temp folder's. The runner and `seorak reclaim
 * doctor` both read it here, so they name the same folder.
 */
export function defaultTempRoot(env: Readonly<Record<string, string | undefined>>): string {
  return realpathSync.native(env.TMPDIR ?? tmpdir());
}

/** Each registry entry's top-level folder, the absolute ones only. */
export function registeredCheckoutTops(registry: Readonly<Record<string, { toplevel?: unknown } | undefined>>): string[] {
  return Object.values(registry)
    .map((entry) => entry?.toplevel)
    .filter((toplevel): toplevel is string => typeof toplevel === "string" && toplevel.startsWith("/"));
}

/**
 * Every folder the runner sets an item aside in, each once, with the first
 * role it was named for: the configured roots, then the registered checkouts'
 * tops, the cache parents and the agent data parents. The remainder journal
 * accepts set-aside locations directly in these and in no other, and
 * `seorak reclaim doctor` reads exactly these.
 */
export function setAsideRoots(input: {
  configuredRoots: readonly string[];
  registeredCheckouts: readonly string[];
  platform: CatalogPlatform;
  home: string;
}): Array<{ path: string; role: SetAsideRole }> {
  const roots = new Map<string, SetAsideRole>();
  const add = (paths: readonly string[], role: SetAsideRole) => {
    for (const path of paths) if (!roots.has(path)) roots.set(path, role);
  };
  add(input.configuredRoots, "configured");
  add(input.registeredCheckouts, "checkout");
  add(cacheParents(input.platform, input.home), "cache");
  add(agentDataParents(input.platform, input.home), "agent_data");
  return [...roots].map(([path, role]) => ({ path, role }));
}

export interface PlacementFacts {
  home: string;
  /** Toplevels of every registered repository's main checkout. */
  registeredCheckouts: readonly string[];
  /** From `cacheParents`. */
  cacheParents: readonly string[];
  /** From `agentDataPatterns`. */
  agentDataPatterns: readonly string[];
}

const strictlyInside = (path: string, folder: string) => path.startsWith(`${folder}/`);

/**
 * The folder a path row's item is set aside in (or, for `trash`, staged
 * in), or null when the row is not where its kind may be acted on. A
 * dependency or build folder, or a standalone repository: its row's root,
 * which must be a registered main checkout's top, with the item inside it. A
 * row under a linked worktree has the worktree as its root and is refused. A
 * catalog cache: its own parent, the item exactly where its entry's literal
 * root names it. Agent data: the folder its row's pattern names, the item
 * exactly where the pattern names it (`agentDataFolder`). Null for any item
 * below a set-aside or stage folder, whatever its kind.
 */
export function setAsideFolderFor(record: Pick<ResourceRecord, "kind" | "location" | "root" | "pattern">, facts: PlacementFacts): string | null {
  if (record.location.type !== "path") return null;
  const path = record.location.path;
  if (belowSetAside(path)) return null;
  if (GIT_KINDS.has(record.kind) || record.kind === "worktree") {
    const root = record.root;
    return root !== null && facts.registeredCheckouts.includes(root) && strictlyInside(path, root) ? root : null;
  }
  if (record.kind === "cache") {
    if (record.pattern === null || record.root !== path) return null;
    const named = expandBraces(record.pattern).some((root) => literalHomePath(root, facts.home) === path);
    return named && facts.cacheParents.includes(dirname(path)) ? dirname(path) : null;
  }
  if (record.kind === "agent_data") {
    if (record.pattern === null || !facts.agentDataPatterns.includes(record.pattern)) return null;
    return agentDataFolder(record.pattern, facts.home, path);
  }
  return null;
}

/**
 * Whether a folder above `path` is a set-aside (`.seorak-reclaim-`) or stage
 * (`.seorak-trash-`) folder. A later scan may list what sits in one stranded
 * there as a row of its own; no run acts on it. The item's own name is
 * judged where it is staged or set aside.
 */
function belowSetAside(path: string): boolean {
  return dirname(path)
    .split(sep)
    .some((part) => part.startsWith(SET_ASIDE_PREFIX) || part.startsWith(TRASH_STAGE_PREFIX));
}

export interface KindEvidenceFacts {
  /** The item's checkout top, for git: the folder `setAsideFolderFor` gave. */
  root: string;
  registeredCheckouts: readonly string[];
  guard: PrivacyGuard;
  nowMs: number;
  /** How git is asked. The runner leaves it out; a test hands in a slow or recording git. */
  sources?: GitEvidenceSources;
}

/**
 * The kind's own evidence, asked now: why the item is left, or null when it
 * holds. A dependency folder: git ignores it, tracks nothing inside it, and
 * tracks the lockfile it restores from (or, for a tool that restores from
 * its manifest, the manifest). A build folder: git ignores it and tracks
 * nothing inside it. Then the catalog entry's sibling, if it names one.
 */
export async function kindEvidence(
  record: Pick<ResourceRecord, "kind" | "location" | "tool">,
  entry: CatalogEntry | null,
  facts: KindEvidenceFacts,
): Promise<MemberSkipReason | null> {
  if (record.location.type !== "path") return "unverified";
  const path = record.location.path;
  if (GIT_KINDS.has(record.kind)) {
    // No kept answers: the action path asks git everything fresh.
    const sources = facts.sources ?? createGitEvidenceSources({ registeredCheckouts: facts.registeredCheckouts, guard: facts.guard, cache: null });
    // One deadline for all of this item's questions, so git costs a run one timeout per item at most.
    const call = gitCaller(sources);
    const build = await gatherBuildEvidence(path, facts.root, sources, facts.nowMs, call);
    if (build === null) return "unverified";
    if (build.trackedInside) return "tracked_inside";
    if (!build.ignored) return record.kind === "dependencies" ? "not_reproducible" : "dirty";
    if (record.kind === "dependencies") {
      const restore = await gatherRestoreEvidence(path, record.tool, facts.root, sources, facts.nowMs, call);
      if (restore === null) return "unverified";
      const usable = restore.source === "lockfile" || (restore.source === "manifest" && MANIFEST_RESTORE_TOOLS.has(record.tool));
      if (!usable || !restore.tracked) return "not_reproducible";
    }
  }
  for (const precondition of entry?.preconditions ?? []) {
    if (precondition.check !== "sibling_exists") continue;
    const exists = siblingExists(path, precondition.names, (candidate) => facts.guard.isProtected(candidate));
    if (exists === null) return "unverified";
    if (!exists) return "not_reproducible";
  }
  return null;
}
