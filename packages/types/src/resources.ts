/**
 * Machine footprint contracts (ADR 011): the resources agent work leaves on a
 * machine, who made each one, how each classifies, the footprint its project
 * layers and machine-wide group draw, leak findings, the capacity reading,
 * and the developer's action request.
 *
 * A resource's location (path, pid, port) is local only. It never appears in
 * any shape here: reads carry an opaque ref and a display label instead, and a
 * label is repo-relative, tool-relative, or a temp prefix, never a path.
 *
 * Sizes are private bytes, what removing the item would free. An unmeasured
 * size is null, never 0, and no total substitutes apparent size.
 *
 * Publish-safe: wire shapes, closed lists, structural bounds, and closed-set
 * membership guards only. Lifecycle windows, catalog rules, and leak thresholds
 * are collector policy and live there.
 */
import type { ResourceMemberSkipReason, ResourceRequestOutcome, ResourceRequestReason } from "./resource-outcomes.ts";

// ---------------------------------------------------------------------------
// Resource identity
// ---------------------------------------------------------------------------

/** What a resource is. `source` (tracked files and `.git`) is never a resource. */
export const RESOURCE_KINDS = [
  "worktree",
  "agent_data",
  "dependencies",
  "build_output",
  "temp_dir",
  "cache",
  "process",
  "port",
  "mcp_server",
] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/** Tool families with an adapter. The union is open, like `AgentId`. */
export const KNOWN_RESOURCE_TOOLS = [
  "claude-code",
  "codex",
  "cursor",
  "antigravity",
  "gemini-cli",
  "opencode",
  "pnpm",
  "npm",
  "cargo",
  "uv",
  "xcode",
  "playwright",
  "chrome",
  "test-harness",
  "unknown",
] as const;
export type KnownResourceTool = (typeof KNOWN_RESOURCE_TOOLS)[number];
export type ResourceTool = KnownResourceTool | (string & {});

/** `project` resources carry a project ref; `machine` resources belong to no project. */
export const RESOURCE_SCOPES = ["project", "machine"] as const;
export type ResourceScope = (typeof RESOURCE_SCOPES)[number];

/** How Seorak knows a resource's owner, strongest first. A read always carries it. */
export const RESOURCE_ATTRIBUTIONS = [
  "recorded",
  "declared",
  "lineage",
  "correlated",
  "pattern",
  "none",
] as const;
export type ResourceAttribution = (typeof RESOURCE_ATTRIBUTIONS)[number];

/** The owning session's state. `archived` only where an adapter has evidence of it. */
export const RESOURCE_OWNER_STATES = ["live", "ended", "archived", "unknown"] as const;
export type ResourceOwnerState = (typeof RESOURCE_OWNER_STATES)[number];

/** The layer a row is drawn in. Processes, ports, and MCP servers have none. */
export const RESOURCE_LAYERS = ["sediment", "surface", "water", "machine"] as const;
export type ResourceLayer = (typeof RESOURCE_LAYERS)[number];

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/** A resource is in exactly one state. */
export const RESOURCE_STATES = ["safe", "needs_review", "protected"] as const;
export type ResourceState = (typeof RESOURCE_STATES)[number];

/** The one positive proof a `safe` resource carries. */
export const RESOURCE_SAFE_REASONS = [
  "restores_from_lockfile",
  "rebuilds_from_source",
  "refetches_from_registry",
  "superseded_version",
  "unreferenced_temp",
  "recreatable_worktree",
] as const;
export type ResourceSafeReason = (typeof RESOURCE_SAFE_REASONS)[number];

/** Why removing a resource could lose something. A row carries every one that applies. */
export const RESOURCE_NEEDS_REVIEW_REASONS = [
  "unmerged",
  "unpushed",
  "dirty",
  "in_use",
  "holds_credentials",
  "only_copy",
  "broken",
  "not_reproducible",
  "stale_lock",
  "synced",
  "owner_unknown",
  "recently_active",
  "unverified",
] as const;
export type ResourceNeedsReviewReason = (typeof RESOURCE_NEEDS_REVIEW_REASONS)[number];

/** Why a resource is shown and never offered. */
export const RESOURCE_PROTECTED_REASONS = [
  "source",
  "seorak_store",
  "credential_home",
  "app_managed",
  "needs_root",
  "outside_roots",
  "keep_list",
] as const;
export type ResourceProtectedReason = (typeof RESOURCE_PROTECTED_REASONS)[number];

/** Every reason, safe then needs_review then protected. The three sets are disjoint. */
export const RESOURCE_REASONS = [
  ...RESOURCE_SAFE_REASONS,
  ...RESOURCE_NEEDS_REVIEW_REASONS,
  ...RESOURCE_PROTECTED_REASONS,
] as const;
export type ResourceReason =
  | ResourceSafeReason
  | ResourceNeedsReviewReason
  | ResourceProtectedReason;

// ---------------------------------------------------------------------------
// Fix and prevent
// ---------------------------------------------------------------------------

/** What the on-demand runner may do to one item, on the developer's click. */
export const RESOURCE_FIX_ACTIONS = [
  "clean",
  "trash",
  "remove_worktree",
  "stop",
  "clear_lock",
] as const;
export type ResourceFixAction = (typeof RESOURCE_FIX_ACTIONS)[number];

/**
 * How a fix is carried out where it is not by removing the item (ADR 011
 * A2): `tool_prune` is a `clean` the tool's own prune carries out, which
 * removes only what the tool no longer uses. Null on every other row.
 */
export const RESOURCE_FIX_VIAS = ["tool_prune"] as const;
export type ResourceFixVia = (typeof RESOURCE_FIX_VIAS)[number];

/** What keeps an item from coming back. */
export const RESOURCE_PREVENT_ACTIONS = [
  "auto",
  "fix_at_source",
  "disable_supervisor",
  "config_change",
] as const;
export type ResourcePreventAction = (typeof RESOURCE_PREVENT_ACTIONS)[number];

/** Every action an action request may name: fix actions, then prevent actions. */
export const RESOURCE_ACTIONS = [
  ...RESOURCE_FIX_ACTIONS,
  ...RESOURCE_PREVENT_ACTIONS,
] as const;
export type ResourceAction = ResourceFixAction | ResourcePreventAction;

// ---------------------------------------------------------------------------
// Opaque refs and structural bounds
// ---------------------------------------------------------------------------

/** A resource, minted again as an opaque external ref at the API boundary. */
export const RESOURCE_REF_PATTERN = /^rsc_[0-9a-f]{32}$/;
/** A leak finding. */
export const LEAK_REF_PATTERN = /^leak_[0-9a-f]{32}$/;
/** A queued action request. */
export const REQUEST_REF_PATTERN = /^req_[0-9a-f]{32}$/;
/** A hash of what a classification rested on. A changed fingerprint voids an approval. */
export const RESOURCE_FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;

/** Result-size caps and accepted inputs on the resource reads. */
export const RESOURCE_READ_LIMITS = {
  /** `list_resources` rows per page. */
  listPageMax: 100,
  /** Projects in one `FootprintReading`, largest first. */
  footprintProjectsMax: 64,
  /** Joined sessions named on one leak finding. */
  leakSessionRefsMax: 5,
  /** The windows `leak_report` accepts. */
  leakRangeDays: [7, 30],
  /** A row's display label. */
  labelCharacters: 160,
  /** A leak finding's pattern. */
  patternCharacters: 160,
} as const;
export type LeakRangeDays = (typeof RESOURCE_READ_LIMITS.leakRangeDays)[number];

/** Sessions a capacity check may ask about. */
export const CAPACITY_REQUEST_LIMITS = { min: 1, max: 32, default: 1 } as const;

/**
 * Limits on making an action request: the click and the inbox it lands in.
 * The runner's own bound on what one run may act on (decision 8c, item 8) is a
 * different quantity and is not one of these.
 */
export const RESOURCE_ACTION_LIMITS = {
  /** A request lapses if the runner has not taken it within this time (decision 8a: 10 minutes). */
  requestLifetimeMs: 10 * 60_000,
  /** The largest `POST /actions` body the plane reads; a request is a few hundred bytes. */
  requestBodyMaxBytes: 4_096,
  /**
   * Request files the inbox may hold at once, counted as files: lapsed ones
   * too, until the runner retires them. It bounds the disk and the scan a new
   * request makes for one already pending, not how much any run removes.
   */
  inboxRequestFilesMax: 256,
} as const;

// ---------------------------------------------------------------------------
// The resource row (decision 7)
// ---------------------------------------------------------------------------

export interface ResourceRow {
  /** `rsc_` + 32 hex, opaque. */
  resourceRef: string;
  kind: ResourceKind;
  tool: ResourceTool;
  scope: ResourceScope;
  projectRef: string | null;
  /** Display label, never a path. */
  project: string | null;
  layer: ResourceLayer | null;
  /** Repo-relative ("node_modules", ".claude/worktrees/x"), tool-relative
   *  ("pnpm store"), or a temp prefix ("seorak-compact-sync-*"). Never a path. */
  label: string;
  owner: {
    sessionRef: string | null;
    agent: string | null;
    attribution: ResourceAttribution;
    state: ResourceOwnerState;
  };
  bytes: {
    /** What removing it would free; null when unmeasured. */
    private: number | null;
    apparent: number | null;
    measuredAt: string | null;
  };
  state: ResourceState;
  /** The safe reason, or every needs_review reason, or the protected reason. */
  reasons: ResourceReason[];
  /** What an action request must quote. */
  fingerprint: string;
  lastActivityAt: string | null;
  /** Null: nothing Seorak may do. */
  fix: ResourceFixAction | null;
  /** How `fix` is carried out, where not by removing the item; null otherwise. */
  fixVia: ResourceFixVia | null;
  prevent: ResourcePreventAction | null;
  pending: {
    requestRef: string;
    queuedAt: string;
  } | null;
  /**
   * How the last fix request for it ended, from the audit of the last day;
   * null when none is recorded there, or the audit cannot say what happened
   * last. Null never means that nothing went wrong.
   */
  lastOutcome: ResourceLastOutcome | null;
  /**
   * A temp group (decision 4, group rows): how many top-level entries it
   * holds, and how many of those are measured. Null for every other row.
   * All four keys are always present, and
   * `0 <= eligible <= measuredMembers <= members`.
   */
  group: {
    members: number;
    measuredMembers: number;
    /**
     * How many members were eligible when the row was last checked; null
     * when that could not be established (the row is then `needs_review`
     * with `unverified`, or is the other temp entries).
     */
    eligible: number | null;
    /**
     * The private bytes the eligible members hold: what a reclaimable total
     * counts for this row, never the group's size. Null exactly when
     * `eligible` is.
     */
    eligibleBytes: number | null;
  } | null;
}

/**
 * How the last fix request for a row ended, from the recent audit: codes from
 * the closed catalogs in resource-outcomes.ts and the time the run recorded,
 * nothing else. What the request named, how many items it held and what it
 * freed stay in the local audit (`seorak reclaim log`).
 */
export interface ResourceLastOutcome {
  /** When the run recorded how the request ended. */
  at: string;
  outcome: ResourceRequestOutcome;
  /** Why it ended so; null when it ran to its end. */
  reason: ResourceRequestReason | null;
  /** Each reason an item of the request was left as it was, in catalog order, each once; codes only. */
  left: ResourceMemberSkipReason[];
}

export type ResourceOwner = ResourceRow["owner"];
export type ResourceBytes = ResourceRow["bytes"];

// ---------------------------------------------------------------------------
// The footprint (decision 9)
// ---------------------------------------------------------------------------

/** A project's layers. `bedrock` is source and `.git`, never reclaimable. */
export const FOOTPRINT_LAYERS = ["bedrock", "sediment", "surface", "water"] as const;
export type FootprintLayer = (typeof FOOTPRINT_LAYERS)[number];

/** Layers a drain can report: a project layer, or a machine-wide kind. */
export const FOOTPRINT_DRAINED_LAYERS = [
  "sediment",
  "surface",
  "water",
  "cache",
  "agent_data",
  "temp_dir",
] as const;
export type FootprintDrainedLayer = (typeof FOOTPRINT_DRAINED_LAYERS)[number];

/** Kinds the machine group holds: every cache, and the agent data and temp groups no project owns. */
export const FOOTPRINT_MACHINE_KINDS = ["cache", "agent_data", "temp_dir"] as const;
export type FootprintMachineKind = (typeof FOOTPRINT_MACHINE_KINDS)[number];

export interface LayerTotals {
  /**
   * A floor: the sum of measured private bytes. Null only when the layer has
   * items and none is measured; never 0 for unmeasured.
   */
  privateBytes: number | null;
  safeBytes: number | null;
  needsReviewBytes: number | null;
  items: number;
  /** Items whose private size is unmeasured, so left out of every total. */
  unmeasuredItems: number;
  approvedItems: number;
}

/** Content-free: no paths and no item labels. */
export interface FootprintReading {
  observedAt: string | null;
  volume: {
    totalBytes: number;
    freeBytes: number;
  } | null;
  /** At most `RESOURCE_READ_LIMITS.footprintProjectsMax`, largest first. */
  projects: Array<{
    projectRef: string;
    /** Display label. */
    project: string;
    layers: Record<FootprintLayer, LayerTotals>;
    sessions: {
      live: number;
      ended: number;
    };
  }>;
  machine: {
    layers: Array<{
      tool: ResourceTool;
      kind: FootprintMachineKind;
      totals: LayerTotals;
    }>;
  };
  /** The last 24 hours, from the reclaim audit. */
  drained: Array<{
    at: string;
    /** Null: the machine group. */
    projectRef: string | null;
    layer: FootprintDrainedLayer;
    bytesFreed: number;
  }>;
  capacity: Pick<CapacityReading, "verdict" | "binding" | "reasons"> | null;
}

export type FootprintProject = FootprintReading["projects"][number];
export type FootprintMachineLayer = FootprintReading["machine"]["layers"][number];
export type FootprintDrained = FootprintReading["drained"][number];

// ---------------------------------------------------------------------------
// Leak findings (decision 10)
// ---------------------------------------------------------------------------

/** `fixed`: no surviving births for 3 days. */
export const LEAK_STATUSES = ["open", "fix_pending", "fixed"] as const;
export type LeakStatus = (typeof LEAK_STATUSES)[number];

/** How a finding was traced: to joined sessions, a correlated command, or a path rule. */
export const LEAK_CONFIDENCES = ["joined", "correlated", "pattern"] as const;
export type LeakConfidence = (typeof LEAK_CONFIDENCES)[number];

export interface LeakFinding {
  /** `leak_` + 32 hex, opaque. */
  leakRef: string;
  /** Hash of pattern, kind, tool, project, command, and status: what a
   *  `fix_at_source` request must quote. */
  fingerprint: string;
  /** A temp prefix or a tool-relative pattern, never a path. */
  pattern: string;
  kind: ResourceKind;
  tool: ResourceTool;
  tracedTo: {
    projectRef: string | null;
    project: string | null;
    /** A `MACHINE_COMMAND_DESCRIPTOR_PATTERN` descriptor, for example "node:vitest". */
    command: string | null;
    /** Up to `RESOURCE_READ_LIMITS.leakSessionRefsMax` joined sessions. */
    sessionRefs: string[];
    confidence: LeakConfidence;
  };
  bornPerDay: number;
  bytesPerDay: number | null;
  survivalRate: number;
  firstSeenAt: string;
  lastBornAt: string;
  status: LeakStatus;
  /** The Prevent this finding offers: `fix_at_source` on an open finding, once
   *  something carries it out; null otherwise, and for every finding while no
   *  Prevent is built (ADR 011 decision 8b). */
  prevent: "fix_at_source" | null;
  fix: {
    pullRequestUrl: string | null;
    startedAt: string;
  } | null;
}

export type LeakTrace = LeakFinding["tracedTo"];

// ---------------------------------------------------------------------------
// Capacity (decision 6)
// ---------------------------------------------------------------------------

export const CAPACITY_VERDICTS = ["go", "go_reduced", "wait", "unknown"] as const;
export type CapacityVerdict = (typeof CAPACITY_VERDICTS)[number];

/** The first limit hit, in this order. */
export const CAPACITY_BINDINGS = ["memory", "swap", "cpu", "disk"] as const;
export type CapacityBinding = (typeof CAPACITY_BINDINGS)[number];

export const MEMORY_PRESSURE_LEVELS = ["normal", "warn", "critical"] as const;
export type MemoryPressureLevel = (typeof MEMORY_PRESSURE_LEVELS)[number];

export const CAPACITY_REASONS = [
  "memory_pressure_warn",
  "memory_pressure_critical",
  "memory_below_reserve",
  "swap_growing",
  "swap_high",
  "load_past_cores",
  "sustained_saturation",
  "disk_below_floor",
  "idle_sessions_holding_memory",
  "mcp_servers_per_session",
  "unobserved",
] as const;
export type CapacityReason = (typeof CAPACITY_REASONS)[number];

export interface CapacityReading {
  verdict: CapacityVerdict;
  /** Sessions asked about, `CAPACITY_REQUEST_LIMITS.min`..`max`. */
  requested: number;
  /** Null when unknown. */
  allowedNow: number | null;
  binding: CapacityBinding | null;
  reasons: CapacityReason[];
  memory: {
    totalBytes: number;
    availableBytes: number | null;
    compressedBytes: number | null;
    pressure: MemoryPressureLevel | null;
  };
  swap: {
    usedBytes: number | null;
    totalBytes: number | null;
    /** Over the last 10 minutes. */
    growthBytesPerMinute: number | null;
  };
  cpu: {
    load1m: number | null;
    logicalCores: number;
    saturatedSecondsLast15m: number | null;
  };
  disk: {
    volumeFreeBytes: number | null;
    volumeTotalBytes: number | null;
    /** What approving `safe` items would free. */
    reclaimableSafeBytes: number | null;
  };
  sessions: {
    live: number;
    /** Live but quiet for 2 hours or more. */
    idle: number;
    /** Stdio MCP server processes. */
    mcpServers: number;
    /** Median measured tree RSS; null until measured. */
    perSessionMemoryBytes: number | null;
    /** What closing idle sessions would free. */
    idleHeldMemoryBytes: number | null;
  };
  observedAt: string | null;
  /** Newest sample older than two observer intervals. */
  stale: boolean;
}

// ---------------------------------------------------------------------------
// The developer's action request (decisions 8a and 9, `POST /actions`)
// ---------------------------------------------------------------------------

/**
 * One click, used once. It names the exact item, the fingerprint the row or
 * leak finding was read with, and every needs_review reason the developer
 * ticked. A `safe` item acknowledges nothing.
 */
export type ResourceActionRequest =
  | {
      action: ResourceAction;
      resourceRef: string;
      fingerprint: string;
      acknowledged: ResourceNeedsReviewReason[];
    }
  | {
      action: ResourcePreventAction;
      leakRef: string;
      fingerprint: string;
      acknowledged: ResourceNeedsReviewReason[];
    };

/** The collector's answer: the request is queued for the runner, nothing more. */
export interface ResourceActionQueued {
  /** `req_` + 32 hex, opaque. */
  requestRef: string;
  queuedAt: string;
  /** `queuedAt` plus `RESOURCE_ACTION_LIMITS.requestLifetimeMs`. */
  expiresAt: string;
}

/** Why a request was not queued. Each names something the developer or the UI can act on. */
export const RESOURCE_ACTION_REFUSAL_REASONS = [
  /** The body is not a request this contract describes. */
  "invalid_request",
  /** No present item has this ref. */
  "unknown_ref",
  /** The item changed since it was read: read it again. */
  "stale_fingerprint",
  /** The item does not offer this action, or nothing can act on it yet. */
  "not_offered",
  /** The acknowledged reasons are not exactly the item's needs_review reasons. */
  "unacknowledged",
  /** A request for this item is already queued and has not lapsed. */
  "already_pending",
  /** The inbox holds `RESOURCE_ACTION_LIMITS.inboxRequestFilesMax` request files. */
  "inbox_full",
  /** The inbox cannot be written safely. */
  "inbox_unavailable",
  /** There is no resource ledger to check the request against. */
  "ledger_unavailable",
  /** Actions are turned off in this collector's environment (`SEORAK_ACTIONS=0`). */
  "actions_disabled",
] as const;
export type ResourceActionRefusalReason = (typeof RESOURCE_ACTION_REFUSAL_REASONS)[number];

/** The collector's answer when it does not queue a request. */
export interface ResourceActionRefusal {
  error: string;
  reason: ResourceActionRefusalReason;
  /** With `already_pending` only: the request already queued for this item. */
  requestRef?: string;
}

// ---------------------------------------------------------------------------
// Closed-set guards
// ---------------------------------------------------------------------------

function memberOf(list: readonly string[], value: unknown): boolean {
  return typeof value === "string" && list.includes(value);
}

export function isResourceKind(value: unknown): value is ResourceKind {
  return memberOf(RESOURCE_KINDS, value);
}

export function isResourceState(value: unknown): value is ResourceState {
  return memberOf(RESOURCE_STATES, value);
}

export function isResourceAction(value: unknown): value is ResourceAction {
  return memberOf(RESOURCE_ACTIONS, value);
}

export function isResourceReason(value: unknown): value is ResourceReason {
  return memberOf(RESOURCE_REASONS, value);
}

export function isResourceNeedsReviewReason(
  value: unknown,
): value is ResourceNeedsReviewReason {
  return memberOf(RESOURCE_NEEDS_REVIEW_REASONS, value);
}
