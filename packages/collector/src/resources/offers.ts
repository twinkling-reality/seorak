/**
 * What a row or a leak finding may be offered (ADR 011 decision 8, U7w and
 * U7w2): only a fix or a Prevent the runner and the plane carry out. An offer
 * that can never succeed is a click that queues and is always skipped, so the
 * classifier does not make one; the row keeps its state and reasons, with
 * nothing offered.
 *
 * One source. The classifier reads this module to decide what it offers;
 * `actions/kinds.ts` (its plans), `actions/runner.ts` (its platform and
 * reason refusals) and `actions/request.ts` (its Prevent refusal) read it to
 * decide what they carry out. What is built:
 * - `clean` on a dependency folder, a build folder, or a catalog cache, under
 *   an entry whose every precondition the runner checks itself, on either
 *   platform; for a cache whose entry prunes through its tool (A2), only
 *   while a binary Seorak trusts is at one of the entry's places, which the
 *   classifier is told and never looks up here;
 * - `trash` on those, a worktree row (the classifier sends only a standalone
 *   repository there), and agent data, on darwin only, never over an item
 *   that is synced or holds credentials, never under an entry that prunes
 *   only through its tool, and for agent data only an agent whose sessions
 *   can be asked about;
 * - `clear_lock` on a worktree row, on darwin only (the flag and ACL read is
 *   macOS's `find`, locks.ts);
 * - `remove_worktree` on a worktree row, on darwin only (the same read,
 *   worktree.ts), never over a synced one;
 * - no fix at all on a row whose stored owner is live (`ownerHoldsFixes`,
 *   U7w3), ADR 011's lifecycle rule: the runner refuses every request on such
 *   a row, `owner_live`, reading the same stored owner;
 * - no Prevent: the plane refuses every one, a leak finding's included.
 *
 * `test/resources-offers.test.ts` writes these answers out, and
 * `test/action-offers-parity.test.ts` holds the runner's own order of checks
 * to them.
 *
 * Pure: no IO. The daemons reach it through the classifier, so it imports
 * nothing from `actions/`.
 */
import type {
  LeakStatus,
  ResourceKind,
  ResourceNeedsReviewReason,
  ResourceOwnerState,
  ResourcePreventAction,
  ResourceReason,
  ResourceTool,
} from "@seorak/types";
import type { CatalogEntry, CatalogPrecondition } from "./catalog.ts";
import type { ResourceLocation } from "./model.ts";
import { TOOL_ADAPTERS } from "./tools/index.ts";

const DAY_MS = 24 * 60 * 60_000;

/** How long nothing inside an unowned item must have changed. The classifier re-exports it. */
export const LIFECYCLE_QUIET_MS: Readonly<Partial<Record<ResourceKind, number>>> = {
  temp_dir: 2 * DAY_MS,
  build_output: DAY_MS,
  worktree: 3 * DAY_MS,
  dependencies: 3 * DAY_MS,
  agent_data: 7 * DAY_MS,
};

/** The path-row kinds `clean` is built for. */
const PATH_CLEAN_KINDS: ReadonlySet<ResourceKind> = new Set(["dependencies", "build_output", "cache"]);

/** Preconditions the runner checks itself at action time; an entry with any other is not built. */
const BUILT_PRECONDITIONS: ReadonlySet<CatalogPrecondition["check"]> = new Set([
  "lifecycle",
  "not_socket",
  "no_process_inside",
  "ignored_by_git",
  "sibling_exists",
]);

/** What a cache that prunes through its tool may also ask: the runner checks processes inside before the tool runs. */
const PRUNE_PRECONDITIONS: ReadonlySet<CatalogPrecondition["check"]> = new Set(["no_process_inside", "tool_prune_only"]);

/** Kinds git is asked about: a folder inside a checkout. */
export const GIT_KINDS: ReadonlySet<ResourceKind> = new Set(["dependencies", "build_output"]);

/** The path-row kinds `trash` is built for. */
export const TRASH_KINDS: ReadonlySet<ResourceKind> = new Set(["worktree", "agent_data", "dependencies", "build_output", "cache"]);

/** The platforms a fix is offered and carried out on. */
export type OfferPlatform = "darwin" | "linux";

/** The fixes the runner carries out on a row. */
export type BuiltFix = "clean" | "trash" | "clear_lock" | "remove_worktree";

/**
 * Where each fix is built. `trash` uses macOS's own tool; `clear_lock` and
 * `remove_worktree` read flags and ACLs with macOS's `find`.
 */
export const FIX_PLATFORMS: { readonly [F in BuiltFix]: ReadonlySet<OfferPlatform> } = {
  clean: new Set(["darwin", "linux"]),
  trash: new Set(["darwin"]),
  clear_lock: new Set(["darwin"]),
  remove_worktree: new Set(["darwin"]),
};

/**
 * The fixes refused over some of a row's reasons, where both the classifier
 * and the runner read `refusedOver`. `clean` and `clear_lock` are refused over
 * none: `clean` is offered only on a safe row, which owes no reason, and
 * `clear_lock`'s own checks are made on the locks themselves.
 */
export type ReasonRefusedFix = "trash" | "remove_worktree";

/**
 * The reasons each fix is not built to act over: what the trash tool does to
 * a synced item or to the credentials an item holds, and what git's delete
 * does to a synced folder.
 */
export const FIX_REFUSED_REASONS: { readonly [F in ReasonRefusedFix]: readonly ResourceNeedsReviewReason[] } = {
  trash: ["synced", "holds_credentials"],
  remove_worktree: ["synced"],
};

/** Whether `reasons` hold one `fix` is not built to act over. */
export function refusedOver(fix: ReasonRefusedFix, reasons: readonly ResourceReason[]): boolean {
  const refused: readonly string[] = FIX_REFUSED_REASONS[fix];
  return reasons.some((reason) => refused.includes(reason));
}

/** The Prevent actions anything carries out. None yet: the plane refuses every one. */
export const BUILT_PREVENT_ACTIONS: ReadonlySet<ResourcePreventAction> = new Set();

/** How the runner finds the sessions that may hold one agent's data, for `trash`. */
export type AgentDataSessions =
  /** Claude Code's project folder names its sessions: the transcripts it holds (owner.ts). */
  | { by: "transcripts" }
  /** The data names none of its sessions: every live session of `agent`, the history's name for it, counts. */
  | { by: "agent"; agent: string };

/**
 * The agents whose data `trash` serves. Cursor and Gemini CLI are not served
 * yet (lead decision, 2026-12-09), and Antigravity's data is app-managed and
 * never offered.
 */
const AGENT_DATA_SESSIONS: Partial<Record<ResourceTool, AgentDataSessions>> = {
  "claude-code": { by: "transcripts" },
  codex: { by: "agent", agent: "codex" },
  opencode: { by: "agent", agent: "opencode" },
};

/** How the sessions that may hold an agent data item named by `pattern` are found; null when trash does not serve it. */
export function agentDataSessions(pattern: string | null): AgentDataSessions | null {
  if (pattern === null) return null;
  const adapter = TOOL_ADAPTERS.find((candidate) => (candidate.machineRoots ?? []).some((root) => root.kind === "agent_data" && root.pattern === pattern));
  return adapter === undefined ? null : (AGENT_DATA_SESSIONS[adapter.tool] ?? null);
}

interface Row {
  kind: ResourceKind;
  location: ResourceLocation;
}

/** A row as an offer reads it: what it is, and who holds it. The refusals read what it is only. */
interface OfferedRow extends Row {
  owner: { state: ResourceOwnerState };
}

/** Exhaustive map so a new `ResourceOwnerState` fails typecheck here; unknown runtime values fail closed (`true`). */
const OWNER_HOLDS_FIXES: Readonly<Record<ResourceOwnerState, boolean>> = {
  live: true,
  ended: false,
  archived: false,
  unknown: false,
};

/**
 * Whether the row's stored owner holds back every fix: only a `live` owner,
 * the one state the runner refuses a request over (`owner_live`), read from
 * the same stored row. `ended`, `archived` and `unknown` hold nothing here;
 * the classifier's lifecycle rule decides what they wait for.
 */
export function ownerHoldsFixes(owner: { state: ResourceOwnerState }): boolean {
  return Object.hasOwn(OWNER_HOLDS_FIXES, owner.state) ? OWNER_HOLDS_FIXES[owner.state] : true;
}

/**
 * The sessions `trash` asks about for this row: none for a row that is not
 * agent data, an agent's for agent data it serves, and `not_built` for agent
 * data it does not serve. `trashOffered` and the runner both read it.
 */
export function trashSessions(record: { kind: ResourceKind; pattern: string | null }): { ok: true; sessions: AgentDataSessions | null } | { ok: false; reason: "not_built" } {
  if (record.kind !== "agent_data") return { ok: true, sessions: null };
  const sessions = agentDataSessions(record.pattern);
  return sessions === null ? { ok: false, reason: "not_built" } : { ok: true, sessions };
}

/** Whether `clean` under this entry is carried out by its tool's own prune rather than by removing the item. */
export function prunesThroughTool(entry: CatalogEntry | null): boolean {
  return entry?.preconditions.some((precondition) => precondition.check === "tool_prune_only") ?? false;
}

/** Why `clean` is not built for this row and catalog entry; null when it is. `pathPlan` refuses with it. */
export function cleanRefusal(record: Row, entry: CatalogEntry | null): "not_built" | "not_offered" | null {
  if (record.location.type !== "path" || !PATH_CLEAN_KINDS.has(record.kind)) return "not_built";
  // A cache is offered only through its catalog entry.
  if (record.kind === "cache" && entry === null) return "not_offered";
  // A tool's own prune walks nothing and asks no git: built for a catalog cache whose entry says how, and asks only what the runner checks first.
  if (prunesThroughTool(entry)) {
    const built = record.kind === "cache" && entry?.prune !== undefined && entry.preconditions.every((precondition) => PRUNE_PRECONDITIONS.has(precondition.check));
    return built ? null : "not_built";
  }
  const quietMs = LIFECYCLE_QUIET_MS[record.kind] ?? null;
  for (const precondition of entry?.preconditions ?? []) {
    if (!BUILT_PRECONDITIONS.has(precondition.check)) return "not_built";
    if (precondition.check === "lifecycle" && quietMs === null) return "not_built";
    if (precondition.check === "ignored_by_git" && !GIT_KINDS.has(record.kind)) return "not_built";
  }
  return null;
}

/**
 * Why `trash` is not built for this row and catalog entry; null when it is.
 * Never under an entry that prunes only through its tool: what it holds is
 * reclaimed by that prune or not at all. `trashPlan` refuses with it.
 */
export function trashRefusal(record: Row, entry: CatalogEntry | null): "not_built" | null {
  if (prunesThroughTool(entry)) return "not_built";
  return record.location.type === "path" && TRASH_KINDS.has(record.kind) ? null : "not_built";
}

/** Why `remove_worktree` is not built for this row: a worktree path row only. `worktreePlan` refuses with it. */
export function removeWorktreeRefusal(record: Row): "not_built" | null {
  return record.location.type === "path" && record.kind === "worktree" ? null : "not_built";
}

/** Why `clear_lock` is not built for this row: a worktree path row only, the one place its locks are read from. */
export function clearLockRefusal(record: Row): "not_built" | null {
  return record.location.type === "path" && record.kind === "worktree" ? null : "not_built";
}

/**
 * Whether `clean` may be offered: no owner holds the row, built for the row
 * and entry, on this platform, and for an entry that prunes through its tool
 * only when `pruneTrusted` says a binary Seorak trusts was found for it.
 */
export function cleanOffered(record: OfferedRow, entry: CatalogEntry | null, platform: OfferPlatform, pruneTrusted = false): boolean {
  if (ownerHoldsFixes(record.owner) || !FIX_PLATFORMS.clean.has(platform) || cleanRefusal(record, entry) !== null) return false;
  return !prunesThroughTool(entry) || pruneTrusted;
}

/** Whether `trash` may be offered: no owner holds the row, built for it, on this platform, over none of `reasons` it refuses, and for agent data an agent it serves. */
export function trashOffered(record: OfferedRow & { pattern: string | null }, reasons: readonly ResourceReason[], platform: OfferPlatform, entry: CatalogEntry | null): boolean {
  if (ownerHoldsFixes(record.owner) || !FIX_PLATFORMS.trash.has(platform) || trashRefusal(record, entry) !== null || refusedOver("trash", reasons)) return false;
  return trashSessions(record).ok;
}

/** Whether `remove_worktree` may be offered: no owner holds the row, built for it, on this platform, over none of `reasons` it refuses. */
export function removeWorktreeOffered(record: OfferedRow, reasons: readonly ResourceReason[], platform: OfferPlatform): boolean {
  return !ownerHoldsFixes(record.owner) && FIX_PLATFORMS.remove_worktree.has(platform) && removeWorktreeRefusal(record) === null && !refusedOver("remove_worktree", reasons);
}

/** Whether `clear_lock` may be offered: no owner holds the row, built for it, on this platform. */
export function clearLockOffered(record: OfferedRow, platform: OfferPlatform): boolean {
  return !ownerHoldsFixes(record.owner) && FIX_PLATFORMS.clear_lock.has(platform) && clearLockRefusal(record) === null;
}

/**
 * The Prevent a leak finding offers: `fix_at_source` on an open finding once
 * it is built, and nothing on a finding a fix is under way for or done.
 * `built` is the set of built Prevent actions, `BUILT_PREVENT_ACTIONS` unless
 * a test names another.
 */
export function leakPrevent(status: LeakStatus, built: ReadonlySet<ResourcePreventAction> = BUILT_PREVENT_ACTIONS): "fix_at_source" | null {
  return status === "open" && built.has("fix_at_source") ? "fix_at_source" : null;
}
