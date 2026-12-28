/**
 * Versioned contracts for third-party private reads and deliberately published
 * public projections.
 *
 * This boundary is intentionally separate from the first-party worker DTOs.
 * Every reference here is minted for the integration API; none is an owner-cell
 * database key, collector identifier, or salted capture identifier. Likewise,
 * these contracts carry projections and aggregate evidence only — never events,
 * prompts, commands, paths, diffs, or tool output.
 */

import type { LeakFindings, ResourcesPage } from "./api.ts";
import type { LineSurvivalRung } from "./events.ts";
import type {
  RunVerificationReceipt,
  VerificationCheckKind,
} from "./integrity.ts";
import type {
  CheckRecoveryPerformance,
  HumanWaitPerformance,
  LandingPerformance,
} from "./performance.ts";
import {
  CAPACITY_REQUEST_LIMITS,
  RESOURCE_KINDS,
  RESOURCE_READ_LIMITS,
  RESOURCE_STATES,
  type CapacityReading,
  type FootprintReading,
  type LeakRangeDays,
  type ResourceKind,
  type ResourceRow,
  type ResourceState,
} from "./resources.ts";
import type { UsagePartial } from "./usage-partial.ts";

export const INTEGRATION_API_VERSION = "v1" as const;
export type IntegrationApiVersion = typeof INTEGRATION_API_VERSION;

export const INTEGRATION_SCOPES = [
  "period:read",
  "sessions:read",
  "replay:read",
  /** Provider-reported usage limits only. HTTP only: no MCP tool requires it. */
  "limits:read",
  /** The live session read only. HTTP only: no MCP tool requires it. */
  "live:read",
  /** Each project's GitHub repository name, under the owner's opt-in. HTTP only. */
  "repos:read",
] as const;
export type IntegrationScope = (typeof INTEGRATION_SCOPES)[number];

/**
 * Scopes only the local collector issues (ADR 011). They stay out of
 * `INTEGRATION_SCOPES`, the list the owner cell validates issuance against, so
 * no hosted credential can carry one. Both are reads: an action request is a
 * first-party owner write on the loopback plane, never an integration grant.
 */
export const LOCAL_ONLY_INTEGRATION_SCOPES = [
  /** The machine footprint Map. */
  "footprint:read",
  /** Capacity, the resource List, one session's footprint, and leak findings. */
  "resources:read",
] as const;
export type LocalOnlyIntegrationScope = (typeof LOCAL_ONLY_INTEGRATION_SCOPES)[number];

/** Every scope a local credential may carry, in canonical order. */
export const LOCAL_INTEGRATION_SCOPES = [
  ...INTEGRATION_SCOPES,
  ...LOCAL_ONLY_INTEGRATION_SCOPES,
] as const;
export type LocalIntegrationScope = (typeof LOCAL_INTEGRATION_SCOPES)[number];

/** Opaque references minted at this external boundary. Their values are not storage keys. */
export type ExternalProjectRef = string;
export type ExternalSessionRef = string;
export type ExternalAccountRef = string;
export type ExternalCursor = string;
export type ExternalCredentialRef = string;
export type ExternalResultRef = string;

/** A URL the issuer must validate as HTTPS before persistence or rendering. */
export type HttpsUrl = `https://${string}`;
export type IntegrationIsoTimestamp = string;
/** Calendar date (`YYYY-MM-DD`), interpreted as UTC by v1. */
export type IntegrationDate = string;

export interface IntegrationDateRange {
  from: IntegrationDate;
  through: IntegrationDate;
}

export interface IntegrationRateLimit {
  /** Sustained per-credential budget. Must be a positive integer. */
  requestsPerMinute: number;
  /** Short burst allowance within the sustained budget. Must be a positive integer. */
  burst: number;
}

export interface IntegrationCredentialRestrictions {
  /** External project references only; an omitted list permits every visible project. */
  projectRefs?: readonly ExternalProjectRef[];
  /** Inclusive UTC date restriction; omitted means no additional date restriction. */
  dateRange?: IntegrationDateRange;
}

/**
 * The credential shapes take the scope vocabulary as a parameter: the owner
 * cell's is `IntegrationScope`, the local collector's `LocalIntegrationScope`.
 */
export interface IntegrationCredentialIssueRequest<S extends string = IntegrationScope> {
  apiVersion: IntegrationApiVersion;
  /** Logical resource-server audience; checked on every use. */
  audience: string;
  scopes: readonly S[];
  /** Required: v1 does not issue permanent integration credentials. */
  expiresAt: IntegrationIsoTimestamp;
  restrictions?: IntegrationCredentialRestrictions;
  rateLimit: IntegrationRateLimit;
}

export interface IntegrationCredentialIssueResult<S extends string = IntegrationScope> {
  apiVersion: IntegrationApiVersion;
  credentialRef: ExternalCredentialRef;
  /** Returned once. Persistence layers store only its verifier/hash. */
  secret: string;
  audience: string;
  scopes: readonly S[];
  issuedAt: IntegrationIsoTimestamp;
  expiresAt: IntegrationIsoTimestamp;
  restrictions?: IntegrationCredentialRestrictions;
  rateLimit: IntegrationRateLimit;
}

/** Secret-free lifecycle metadata shown only to the authenticated owner. */
export interface IntegrationCredentialSummary<S extends string = IntegrationScope> {
  apiVersion: IntegrationApiVersion;
  credentialRef: ExternalCredentialRef;
  audience: string;
  scopes: readonly S[];
  issuedAt: IntegrationIsoTimestamp;
  expiresAt: IntegrationIsoTimestamp;
  lastUsedAt: IntegrationIsoTimestamp | null;
  revokedAt: IntegrationIsoTimestamp | null;
  restrictions?: IntegrationCredentialRestrictions;
  rateLimit: IntegrationRateLimit;
}

export interface IntegrationCredentialList<S extends string = IntegrationScope> {
  apiVersion: IntegrationApiVersion;
  credentials: readonly IntegrationCredentialSummary<S>[];
}

/** Authenticated-owner catalog used to choose an opaque project restriction. */
export interface IntegrationProjectOption {
  projectRef: ExternalProjectRef;
  label: string;
}

export interface IntegrationProjectList {
  apiVersion: IntegrationApiVersion;
  projects: readonly IntegrationProjectOption[];
}

export type IntegrationAvailabilityState =
  | "available"
  | "partial"
  | "unavailable";

export type IntegrationAvailabilityReason =
  | "not-captured"
  | "not-retained"
  | "not-yet-computed"
  | "outside-credential-restriction"
  | "temporarily-unavailable"
  | "result-limit";

export interface IntegrationAvailability {
  state: IntegrationAvailabilityState;
  /** Null when fully available; otherwise a stable machine-readable explanation. */
  reason: IntegrationAvailabilityReason | null;
}

export type IntegrationCoverageOmission =
  | "outside-retention"
  | "capture-unavailable"
  | "projection-pending"
  | "credential-restriction"
  | "result-limit";

/** What rows and time the returned claim actually covers. */
export interface IntegrationCoverage {
  requested: IntegrationDateRange;
  observed: IntegrationDateRange | null;
  matchedSessionCount: number;
  includedSessionCount: number;
  complete: boolean;
  omissions: readonly IntegrationCoverageOmission[];
}

export type IntegrationFreshnessState = "fresh" | "stale" | "revalidating";

export interface IntegrationFreshness {
  state: IntegrationFreshnessState;
  generatedAt: IntegrationIsoTimestamp;
  /** Latest source observation included, or null for an honest-empty result. */
  dataThrough: IntegrationIsoTimestamp | null;
  /** Boundary after which a caller must describe the projection as stale. */
  staleAt: IntegrationIsoTimestamp;
}

/** Mandatory metadata on every private read, including honest-empty responses. */
export interface IntegrationReadMetadata {
  apiVersion: IntegrationApiVersion;
  availability: IntegrationAvailability;
  coverage: IntegrationCoverage;
  freshness: IntegrationFreshness;
}

export interface PrivatePeriodMetrics {
  sessionCount: number;
  completedSessionCount: number;
  toolCallCount: number;
  /** Null until a complete prompt-count carrier covers the requested window. */
  promptCount: number | null;
  /** Null until a complete token carrier covers the requested window. */
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  /** What the tokens and the cost go without. Absent when nothing is known to be missing. */
  partial?: UsagePartial;
  shippedChangeRate: number | null;
}

/** Overall numbers of the period over all projects. `landing` counts the cost of the
 *  period, `waits` and `recovery` whole sessions that were active in it. */
export interface PrivatePeriodPerformance {
  /** What runs cost by whether a commit landed while they ran. */
  landing: LandingPerformance;
  /** Waits for the person by kind. */
  waits: HumanWaitPerformance;
  /** The way from a failed check back to a pass of the same kind. Null when no
   *  session of an agent that reports passes and failures ran a check, or only ones
   *  that a hosted plane stored before it measured this. */
  recovery: Omit<CheckRecoveryPerformance, "byKind"> | null;
}

export interface PrivatePeriodDto extends IntegrationReadMetadata {
  period: IntegrationDateRange;
  /** Null is the credential-visible portfolio; otherwise an external project ref. */
  projectRef: ExternalProjectRef | null;
  metrics: PrivatePeriodMetrics | null;
  /** Null for every credential that is limited to a project or to dates: these
   *  numbers exist only for all projects and for a whole period. Absent only from a
   *  server of an earlier version. */
  performance?: PrivatePeriodPerformance | null;
}

/**
 * The most `agent.quota` rows one usage-limit read examines, newest first, on
 * either plane. Only the newest reading per agent and window can matter, so a
 * bounded scan is exact whenever it reaches each window's winner or runs past
 * the window's length (a reading older than its window has reset). When neither
 * holds, the read answers `result-limit` rather than guess. At the heaviest rate
 * measured, about 550 readings an hour, 5,000 rows reach past five hours.
 */
export const PRIVATE_USAGE_LIMIT_ROW_BUDGET = 5_000;

/** A limit window's length. A reading observed longer ago than this has reset. */
export const USAGE_LIMIT_WINDOW_MINUTES = {
  "rolling-5h": 300,
  weekly: 10_080,
} as const;

/**
 * Whose provider account a usage-limit reading belongs to. When the collector
 * attributed the reading to a registered profile, `state` is `"identified"` and
 * `ref` is an opaque salted identifier (`acct_<32 hex>`), never an email, path,
 * label, or token. Legacy and unattributed rows stay `"unidentified"`.
 */
export type PrivateUsageLimitAccount =
  | { state: "unidentified"; ref: null }
  | { state: "identified"; ref: ExternalAccountRef };

/**
 * One provider-reported limit window, exactly as the provider stated it.
 *
 * Seorak never derives, projects, sums, or averages this figure. `100 - usedPercent`
 * is an upper bound on what was left at `observedAt` ("at most X% left"), never a
 * current value: until `resetsAt`, any use since then, from this machine, another
 * machine, or the web on the same account, can only have added to it. A newer
 * reading from one session can also trail a concurrent session's figure, which
 * understates use and so still keeps the bound an upper one. Both are measured
 * provider behavior, not a documented guarantee; the integration spec records the
 * evidence and its one exception.
 */
export interface PrivateUsageLimitReadingDto {
  /** The agent whose provider reported the limit, for example `codex`. Open set. */
  agent: string;
  /** The provider's window, bucketed by the length it stated. */
  window: "rolling-5h" | "weekly";
  /** Share of the window already used, 0..100, as the provider reported it. */
  usedPercent: number;
  /**
   * When the provider said the window resets. A reading past it is never returned,
   * nor one observed longer ago than its window, which only a lagging capture clock
   * can make look live.
   */
  resetsAt: IntegrationIsoTimestamp;
  /** When Seorak captured the figure. Show it with every reading. */
  observedAt: IntegrationIsoTimestamp;
  /**
   * `fresh` when `observedAt` is within five minutes of `generatedAt`, else `stale`.
   * A convenience flag only: a stale reading is still the provider's figure as of
   * `observedAt`, never projected forward, and a fresh one is still not current.
   */
  freshness: "fresh" | "stale";
  source: "provider-reported";
  account: PrivateUsageLimitAccount;
}

/**
 * Account-wide provider usage limits. A missing reading never means zero use.
 *
 * There is no session coverage envelope: a session count cannot describe the
 * coverage of a provider account's quota. Latest-wins per agent and window means a
 * person who switches accounts gets the newer account's figure, and two windows in
 * one response can come from two accounts.
 *
 * `availability` is `partial` or `unavailable` with `result-limit` when the row
 * budget ran out before some window could be settled: the readings returned are
 * exact, and the missing ones are unknown, not absent.
 *
 * Every `observedAt` is also when that agent last reported a limit, which is close
 * to when the owner last used it. A grant with this scope reveals that.
 */
export interface PrivateUsageLimitsDto {
  apiVersion: IntegrationApiVersion;
  availability: IntegrationAvailability;
  /**
   * `state` is `stale` when any returned reading is stale. `staleAt` is the earliest
   * of five minutes after generation, the moment a fresh reading turns stale, and
   * any returned reading's `resetsAt`.
   */
  freshness: IntegrationFreshness;
  /** Sorted by agent, then account ref (unidentified first), then window. */
  readings: readonly PrivateUsageLimitReadingDto[];
}

export type PrivateSessionStatus = "active" | "ended";

export interface PrivateSessionSummaryDto {
  sessionRef: ExternalSessionRef;
  projectRef: ExternalProjectRef;
  agent: string;
  status: PrivateSessionStatus;
  startedAt: IntegrationIsoTimestamp;
  endedAt: IntegrationIsoTimestamp | null;
  elapsedSeconds: number;
  toolCallCount: number;
  /** Session pages do not scan raw event rows merely to manufacture this leg. */
  promptCount: number | null;
  costUsd: number | null;
  /** What `costUsd` goes without. Absent when nothing is known to be missing. */
  partial?: UsagePartial;
  /**
   * The label a launching program declared when it started this session (ADR 007),
   * or null when none was recorded. Null is unknown, not "interactive": a program
   * that declares nothing is indistinguishable from a person. An authority that does
   * not receive labels (the owner cell, until the event protocol carries them)
   * answers null for every session.
   */
  launcher: string | null;
  /**
   * Grounded machine-state fact at session start (ADR 009): true when local
   * 1-minute load was already at or past 1x logical CPU cores when this session
   * started ("this run started while the machine was already full"), false when
   * measured below 1x cores, and null when machine load was unobserved at start.
   * External session-story callers read only this single grounded fact under
   * `sessions:read` and never own or reconstruct Seorak's machine state.
   */
  startedIntoFullMachine: boolean | null;
}

export interface PrivateSessionPageDto extends IntegrationReadMetadata {
  items: readonly PrivateSessionSummaryDto[];
  /** Opaque external keyset cursor. Null means this page is terminal. */
  nextCursor: ExternalCursor | null;
}

export interface PrivateSessionDto extends IntegrationReadMetadata {
  /** Null when `availability.state` is `unavailable`. */
  session: PrivateSessionSummaryDto | null;
}

/** How far back a live read looks, by each session's last event. */
export const PRIVATE_LIVE_WINDOW_HOURS = 24;

/** The most sessions one live read returns, newest first. */
export const PRIVATE_LIVE_MAX_SESSIONS = 100;

/**
 * How long a live answer stays current: the idle threshold, the soonest any
 * status it reports can change.
 */
export const PRIVATE_LIVE_STALE_AFTER_SECONDS = 30;

/**
 * A session's status at the read, derived from the silence since its last event
 * with the live board's thresholds: active under 30 seconds, idle under 5 minutes,
 * stuck under 30 minutes, and ended once it has an end event or 30 minutes of
 * silence. Silence does not end a session that waits for the developer: it stays
 * stuck. Both planes derive it at `generatedAt`; neither reports a stored value.
 */
export type PrivateLiveSessionStatus = "active" | "idle" | "stuck" | "ended";

/**
 * One session on the live board: what it is doing and since when, never what it
 * did. No cost, tokens, counts, labels, end reason, or the agent's own session id.
 */
export interface PrivateLiveSessionDto {
  /** The same opaque reference a session page returns for this session. */
  sessionRef: ExternalSessionRef;
  projectRef: ExternalProjectRef;
  agent: string;
  status: PrivateLiveSessionStatus;
  /**
   * True while the session waits for the developer: it reported a prompt to answer,
   * and nothing later shows that it went on, which a finished tool call, the end of a
   * turn, a typed prompt, a new start, or the end event would. Of the agents
   * Seorak captures itself, Claude Code reports its prompts and Gemini CLI those for
   * a permission. A session sent through the open ingest path reads true when its
   * sender reports one.
   */
  awaitingInput: boolean;
  startedAt: IntegrationIsoTimestamp;
  lastEventAt: IntegrationIsoTimestamp;
  /**
   * Set only by an end event, and null again once the session goes on after it: an
   * ended session with null here was closed by silence.
   */
  endedAt: IntegrationIsoTimestamp | null;
  /**
   * How the last turn the agent reported ending ended: `failed` when an API error
   * ended it (Claude Code's StopFailure), `completed` otherwise, null when no turn
   * end has been reported. A later completed turn replaces a failure. An interrupted
   * turn reports nothing, and Codex reports no outcome, so its sessions read null.
   */
  lastTurnOutcome: "completed" | "failed" | null;
  /** When that turn ended; null with it. */
  lastTurnEndedAt: IntegrationIsoTimestamp | null;
  /**
   * When the newest prompt the session reported was submitted (Claude Code's
   * UserPromptSubmit, a Codex user message), or null when none was. A time only: the
   * prompt event is an envelope, so neither the prompt nor anything derived from it
   * exists to return. Not liveness: `lastEventAt` and `status` move with it only when
   * it answers a wait, so a prompt later than `lastTurnEndedAt` says a turn started
   * that has not ended.
   */
  lastPromptAt: IntegrationIsoTimestamp | null;
}

/**
 * The live session read: every displayable session whose last event falls in the
 * last `PRIVATE_LIVE_WINDOW_HOURS`, newest first, at most `PRIVATE_LIVE_MAX_SESSIONS`.
 * A larger board answers `partial` with `result-limit` and its true matched count.
 *
 * Every `lastEventAt` is close to when the owner last worked in that session, every
 * `lastPromptAt` is when the owner last wrote a prompt in it, and a holder may ask as
 * often as its budget allows. A grant with this scope reveals that.
 */
export interface PrivateLiveDto extends IntegrationReadMetadata {
  sessions: readonly PrivateLiveSessionDto[];
}

/** The most projects one projects read returns, newest activity first. */
export const PRIVATE_PROJECTS_MAX = 100;

/** One project and the GitHub repository it is, when its sessions said so. */
export interface PrivateProjectRepositoryDto {
  /** The same opaque reference session and live rows carry for this project. */
  projectRef: ExternalProjectRef;
  /**
   * `owner/name` on github.com, lowercase, from the newest session of this project
   * that carried one, or null when none did: a project with no GitHub remote, or
   * one whose sessions all started before the owner opted in.
   */
  githubRepository: string | null;
}

/**
 * Which GitHub repository each project is. Every project with a session inside the
 * credential's window, newest activity first, at most `PRIVATE_PROJECTS_MAX`;
 * `partial` with `result-limit` past that.
 *
 * Names cross only while the owner's `githubRepository` capture setting is on, and
 * the read checks that setting itself: with it off the answer is `unavailable`,
 * `not-captured`, with no projects at all, so turning it off withdraws names the
 * cell already holds.
 *
 * There is no session coverage envelope: the answer is about projects, and a
 * session count cannot describe it.
 */
export interface PrivateProjectRepositoriesDto {
  apiVersion: IntegrationApiVersion;
  availability: IntegrationAvailability;
  freshness: IntegrationFreshness;
  projects: readonly PrivateProjectRepositoryDto[];
}

/**
 * The agents whose native session identity a caller may resolve. These are the
 * `agent` values a session summary reports, so a caller resolves with the same
 * spelling it reads back.
 */
export const INTEGRATION_RESOLVABLE_AGENTS = [
  "claude-code",
  "codex",
  "gemini-cli",
  "antigravity",
  "cursor",
  "opencode",
  "salidium",
  "custom",
] as const;
export type PrivateResolvableAgent = (typeof INTEGRATION_RESOLVABLE_AGENTS)[number];

/**
 * The shape an agent's own session identifier must have to be resolved: a Claude
 * Code `session_id` or a Codex thread id (both UUIDs today), with room for the
 * other identifiers either agent has used. It is a request selector only. No
 * response, cursor, log, or audit row ever carries it back (ADR 007).
 */
export const NATIVE_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

/** Resolve a session the caller already knows by the agent's own identity. */
export interface PrivateSessionResolveInput {
  agent: PrivateResolvableAgent;
  /** The agent's own session identifier, which the caller already holds. */
  nativeSessionId: string;
}

/** Largest resolve request body either authority reads. */
export const PRIVATE_SESSION_RESOLVE_MAX_BODY_BYTES = 1024;

/**
 * Strictly parse a resolve request. Any other key, a missing key, an unknown agent,
 * or an identifier outside `NATIVE_SESSION_ID_PATTERN` is null, never a guess.
 */
export function parsePrivateSessionResolveInput(
  value: unknown,
): PrivateSessionResolveInput | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes("agent") || !keys.includes("nativeSessionId")) {
    return null;
  }
  const { agent, nativeSessionId } = value as Record<string, unknown>;
  if (
    typeof agent !== "string" ||
    !(INTEGRATION_RESOLVABLE_AGENTS as readonly string[]).includes(agent)
  ) {
    return null;
  }
  if (typeof nativeSessionId !== "string" || !NATIVE_SESSION_ID_PATTERN.test(nativeSessionId)) {
    return null;
  }
  return { agent: agent as PrivateResolvableAgent, nativeSessionId };
}

export type PrivateSessionEndReason =
  | "clear"
  | "resume"
  | "logout"
  | "prompt_input_exit"
  | "bypass_permissions_disabled"
  | "other";

export interface PrivateOutcomeMeasure {
  commitsLanded: number | null;
  uncommitted: {
    filesTouched: number;
    linesAdded: number;
    linesRemoved: number;
    generatedLinesExcluded: number;
  } | null;
  lineSurvival: {
    rung: LineSurvivalRung;
    fate: "retained" | "overwritten" | "unreachable" | "unknown";
    rate: number | null;
    linesAuthored: number;
    linesSurviving: number;
    commitsChecked: number;
  } | null;
  errorCount: number | null;
  firstErrorAt: IntegrationIsoTimestamp | null;
  endReason: PrivateSessionEndReason | null;
}

export interface PrivateOutcomeDto extends IntegrationReadMetadata {
  sessionRef: ExternalSessionRef;
  /** Null means the outcome is unavailable or has not matured, never zero. */
  outcome: PrivateOutcomeMeasure | null;
}

export const INTEGRATION_REPLAY_LENSES = [
  "tool-mix",
  "verification",
  "cadence",
  "session-detail",
] as const;
export type PrivateReplayLensName = (typeof INTEGRATION_REPLAY_LENSES)[number];

/** Closed private MCP catalog shared by every resource-server implementation. */
export const PRIVATE_MCP_TOOL_NAMES = [
  "period_summary",
  "list_sessions",
  "get_session_outcome",
  "replay_lens",
  "resolve_session",
  "preflight",
  "verify_run",
  "repo_scoreboard",
] as const;
export type PrivateMcpToolName = (typeof PRIVATE_MCP_TOOL_NAMES)[number];

export const PREFLIGHT_STATUSES = ["clear", "caution", "congested"] as const;
export type PreflightStatus = (typeof PREFLIGHT_STATUSES)[number];

export const PREFLIGHT_VERDICTS = ["proceed", "caution", "hold"] as const;
export type PreflightVerdict = (typeof PREFLIGHT_VERDICTS)[number];

export const PREFLIGHT_BLOCKING_REASONS = [
  "machine_saturated",
  "independent_file_collision",
  "quota_exhausted",
  "disk_low",
  "repo_stale_git_lock",
] as const;
export type PreflightBlockingReason = (typeof PREFLIGHT_BLOCKING_REASONS)[number];

export const PREFLIGHT_CAUTION_REASONS = [
  "same_tree_file_collision",
  "concurrent_active_sessions",
  "quota_low",
  "recent_stale_verification",
  "recent_hygiene_warning",
  "disk_caution",
  "open_resource_leaks",
  "stale_git_lock",
] as const;
export type PreflightCautionReason = (typeof PREFLIGHT_CAUTION_REASONS)[number];

export const DISK_PRESSURE_BANDS = ["ok", "caution", "low"] as const;
export type DiskPressureBand = (typeof DISK_PRESSURE_BANDS)[number];

/**
 * Content-free disk posture derived locally from `resources.sqlite` volume and
 * safe-reclaimable totals. Honest-empty (`observed: false`, all nulls) when the
 * ledger is absent, unreadable, stale, project-restricted, or queried on the worker.
 */
export interface PrivateDiskReadiness {
  observed: boolean;
  volumeFreeBytes: number | null;
  volumeTotalBytes: number | null;
  reclaimableSafeBytes: number | null;
  pressure: DiskPressureBand | null;
}

/**
 * Content-free open resource leak summary from `resources.sqlite`. Never carries
 * paths, patterns, labels, or commands. Honest-empty nulls when unobserved.
 */
export interface PrivateLeakReadiness {
  openCount: number | null;
  repoOpenCount: number | null;
  bytesPerDay: number | null;
  kinds: readonly ResourceKind[];
}

/**
 * Content-free stale git lock counts from `resources.sqlite`. Never carries
 * paths or worktree labels. Honest-empty nulls when unobserved.
 */
export interface PrivateLockReadiness {
  staleCount: number | null;
  repoStaleCount: number | null;
}

/**
 * Strictly read-only, content-free local resource readiness summary carried on
 * `preflight` and `verify_run`. Honest-empty (`observed: false`) whenever the
 * local resource ledger is absent, unreadable, stale, or queried via the worker.
 */
export interface PrivateResourceReadiness {
  observed: boolean;
  observedAt: IntegrationIsoTimestamp | null;
  stale: boolean;
  disk: PrivateDiskReadiness;
  leaks: PrivateLeakReadiness;
  locks: PrivateLockReadiness;
}

export interface PrivatePreflightSessionItem {
  sessionRef: ExternalSessionRef;
  projectRef: ExternalProjectRef;
  agent: string;
  status: PrivateLiveSessionStatus;
  parentSessionRef: ExternalSessionRef | null;
  depth: number;
}

export interface PrivatePreflightCollisionItem {
  projectRef: ExternalProjectRef;
  overlappingFileCount: number;
  sessionRefs: readonly ExternalSessionRef[];
  agents: readonly string[];
  sameRootTree: boolean;
}

export interface PrivatePreflightQuotaItem {
  agent: string;
  window: "rolling-5h" | "weekly";
  usedPercent: number;
  remainingUpperBoundPercent: number;
  resetsAt: IntegrationIsoTimestamp;
  observedAt: IntegrationIsoTimestamp;
  freshness: "fresh" | "stale";
}

export interface PrivatePreflightReading {
  status: PreflightStatus;
  verdict: PreflightVerdict;
  blockingReasons: readonly PreflightBlockingReason[];
  cautionReasons: readonly PreflightCautionReason[];
  machine: {
    observed: boolean;
    latestLoad1m: number | null;
    logicalCores: number | null;
    saturated: boolean | null;
    swapUsedBytes: number | null;
  };
  resources: PrivateResourceReadiness;
  /** The sessions at work now. One that waits for the developer is not among them, and a
   *  collision can still name it, because its edits are in the tree. */
  activeSessions: readonly PrivatePreflightSessionItem[];
  collisions: readonly PrivatePreflightCollisionItem[];
  quotaHeadroom: readonly PrivatePreflightQuotaItem[];
  recentVerification: {
    checkedSessionCount: number;
    cleanCount: number;
    staleVerificationCount: number;
    hygieneWarningCount: number;
    unverifiedCount: number;
  };
}

export interface PrivatePreflightDto extends IntegrationReadMetadata {
  projectRef: ExternalProjectRef | null;
  preflight: PrivatePreflightReading | null;
}

export const VERIFY_HANDOFF_VERDICTS = ["ready", "caution", "blocked"] as const;
export type VerifyHandoffVerdict = (typeof VERIFY_HANDOFF_VERDICTS)[number];

export const VERIFY_BLOCKING_REASONS = [
  "unverified_edits",
  "last_verification_failed",
  "stale_verification_after_edit",
  "test_files_deleted",
  "test_cases_deleted",
  "skips_added",
  "suppressions_added",
  "assertions_weakened",
  "gate_files_modified",
  "empty_catches_added",
  "repo_stale_git_lock",
  "disk_low",
] as const;
export type VerifyBlockingReason = (typeof VERIFY_BLOCKING_REASONS)[number];

export const VERIFY_ADVISORY_REASONS = [
  "check_result_unknown",
  "edit_thrash",
  "diff_not_inspected",
  "disk_caution",
  "open_resource_leaks",
  "stale_git_lock",
] as const;
export type VerifyAdvisoryReason = (typeof VERIFY_ADVISORY_REASONS)[number];

export interface PrivateVerifyHandoffReadiness {
  verdict: VerifyHandoffVerdict;
  blockingReasons: readonly VerifyBlockingReason[];
  advisoryReasons: readonly VerifyAdvisoryReason[];
}

export interface PrivateVerifyRunDto extends IntegrationReadMetadata {
  sessionRef: ExternalSessionRef;
  receipt: RunVerificationReceipt | null;
  handoff: PrivateVerifyHandoffReadiness | null;
  resources: PrivateResourceReadiness | null;
  /**
   * False when the run's agent reports no passing check and none is on record, absent
   * otherwise. The run then cannot be verified: `unverified_edits` proves no missing
   * check, and a "clean" receipt no passed one.
   */
  passingChecksObservable?: false;
  /**
   * The checks whose last known result in the calls this answer rests on is a failure,
   * strongest first. Absent unless the receipt says that one is open, and when those calls
   * hold fewer checks than the receipt counts: `last_verification_failed` without it is a
   * failure nobody can name. Only the numbers are compared, so a check recorded late can
   * stand in for a hidden one.
   */
  openFailures?: readonly VerificationCheckKind[];
  /**
   * How to get those checks a pass on record (`openFailuresAdvice`). Absent beside
   * `passingChecksObservable: false`, because no way to run them would record one.
   */
  openFailuresAdvice?: string;
  /**
   * The checks whose last run ended without a known result, or that may be what failed in a
   * longer line, strongest first, as the tests of `npm run lint && npm test | tail`. Absent where
   * there is none. Such a run is never `ready` (`check_result_unknown`), but a check that no
   * command line held is not named. One that failed before is in `openFailures` instead.
   */
  unknownChecks?: readonly VerificationCheckKind[];
}

/**
 * What to do about checks that failed with no pass recorded since. `npm run lint; npm test`
 * proves only the tests and `npm run lint | tail` nothing, so a check can have passed and
 * still be open.
 */
export function openFailuresAdvice(kinds: readonly VerificationCheckKind[]): string {
  const rerun = kinds.length === 1 ? kinds[0] : "each";
  return `to record a pass, run ${rerun} in a command of its own, without a pipe`;
}

export interface PrivateScoreboardAgentRow {
  agent: string;
  /** Sessions last active in the period, or whose running total grew in it, whenever they started. */
  sessions: number;
  /** Calls those sessions made in the period, as far as the events of it are still
   *  stored. A session that straddles its start can have made more in its life, or none
   *  in the period. */
  toolCalls: number;
  costUsd: number | null;
  /** What `costUsd` goes without. Absent when nothing is known to be missing. */
  partial?: UsagePartial;
  shippedSessions: number | null;
  shipDeterminableSessions: number | null;
  shipRate: number | null;
  linesAuthored: number;
  linesSurviving: number;
  survivalRate: number | null;
  cleanRunCount: number;
  /** Runs that could be verified (ADR 010 section 3). 0 means there is no clean rate. */
  evaluatedRunCount: number;
  rescuesPerformed: number;
  rescuesNeeded: number;
}

export interface PrivateScoreboardModelRow {
  agent: string;
  model: string;
  calls: number;
  tokensTotal: number;
  costUsd: number | null;
  /** Only `unpricedTokens`: a call that could not be read names no model. */
  partial?: UsagePartial;
}

export interface PrivateScoreboardVerificationRow {
  kind: VerificationCheckKind;
  runs: number;
  passed: number;
  passRate: number | null;
}

export interface PrivateRepoScoreboard {
  verificationKindsObserved: readonly PrivateScoreboardVerificationRow[];
  reworkHotspotCount: number;
  integrity: {
    sessionsEvaluated: number;
    cleanCount: number;
    staleVerificationCount: number;
    hygieneWarningCount: number;
    unverifiedCount: number;
    rescueCount: number;
  };
  byAgent: readonly PrivateScoreboardAgentRow[];
  byModel: readonly PrivateScoreboardModelRow[];
}

export interface PrivateRepoScoreboardDto extends IntegrationReadMetadata {
  period: IntegrationDateRange;
  projectRef: ExternalProjectRef | null;
  scoreboard: PrivateRepoScoreboard | null;
}

export interface PrivateMcpPeriodSummaryInput {
  rangeDays: 7 | 30 | 90;
}

export interface PrivateMcpListSessionsInput {
  cursor?: string;
  limit?: number;
}

export interface PrivateMcpSessionOutcomeInput {
  sessionRef: ExternalSessionRef;
}

export interface PrivateMcpReplayLensInput {
  sessionRef: ExternalSessionRef;
  lens: PrivateReplayLensName;
}

export type PrivateMcpResolveSessionInput = PrivateSessionResolveInput;

export interface PrivateMcpPreflightInput {
  projectRef?: ExternalProjectRef;
}

export interface PrivateMcpVerifyRunInput {
  sessionRef: ExternalSessionRef;
}

export interface PrivateMcpRepoScoreboardInput {
  rangeDays: 7 | 30 | 90;
  projectRef?: ExternalProjectRef;
}

export const PRIVATE_MCP_TOOL_SCOPES = {
  period_summary: "period:read",
  list_sessions: "sessions:read",
  get_session_outcome: "sessions:read",
  replay_lens: "replay:read",
  resolve_session: "sessions:read",
  preflight: "sessions:read",
  verify_run: "sessions:read",
  repo_scoreboard: "period:read",
} as const satisfies Record<PrivateMcpToolName, IntegrationScope>;

export const PRIVATE_MCP_JSON_OBJECT_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: true,
  description: "Versioned Seorak private-query result envelope.",
} as const;

const PRIVATE_MCP_READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
} as const;

/**
 * Publish-safe protocol data only. SDK adapters, authorization, and query
 * execution remain owned by the plane packages that consume this catalog.
 */
export const PRIVATE_MCP_TOOL_CATALOG = [
  {
    name: "period_summary",
    description:
      "Return a grounded Seorak summary for one supported period without raw captured content.",
    inputSchema: {
      type: "object",
      properties: {
        rangeDays: {
          type: "integer",
          enum: [7, 30, 90],
          description: "Supported period length in whole days.",
        },
      },
      required: ["rangeDays"],
      additionalProperties: false,
    },
    annotations: PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  },
  {
    name: "list_sessions",
    description:
      "List bounded, content-free session summaries using opaque pagination.",
    inputSchema: {
      type: "object",
      properties: {
        cursor: {
          type: "string",
          pattern: "^cur_[0-9a-f]{32}_[0-9a-f]{64}$",
          description: "Opaque cursor returned by a previous list_sessions call.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of sessions to return.",
        },
      },
      additionalProperties: false,
    },
    annotations: PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  },
  {
    name: "get_session_outcome",
    description:
      "Return a grounded outcome for an opaque external session reference.",
    inputSchema: {
      type: "object",
      properties: {
        sessionRef: {
          type: "string",
          pattern: "^ses_[0-9a-f]{32}$",
          description:
            "Opaque external session reference returned by list_sessions.",
        },
      },
      required: ["sessionRef"],
      additionalProperties: false,
    },
    annotations: PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  },
  {
    name: "replay_lens",
    description:
      "Return one allowlisted Replay lens result for an opaque external session reference.",
    inputSchema: {
      type: "object",
      properties: {
        sessionRef: {
          type: "string",
          pattern: "^ses_[0-9a-f]{32}$",
          description:
            "Opaque external session reference returned by list_sessions.",
        },
        lens: {
          type: "string",
          enum: INTEGRATION_REPLAY_LENSES,
          description: "Allowlisted Replay lens identifier.",
        },
      },
      required: ["sessionRef", "lens"],
      additionalProperties: false,
    },
    annotations: PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  },
  {
    name: "resolve_session",
    description:
      "Resolve a session the caller already knows by its agent and the agent's own session id to a content-free session summary with its opaque sessionRef. Never lists or returns native ids.",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          enum: INTEGRATION_RESOLVABLE_AGENTS,
          description: "The agent that owns the native session id.",
        },
        nativeSessionId: {
          type: "string",
          pattern: NATIVE_SESSION_ID_PATTERN.source,
          description:
            "The agent's own session id that the caller already holds.",
        },
      },
      required: ["agent", "nativeSessionId"],
      additionalProperties: false,
    },
    annotations: PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  },
  {
    name: "preflight",
    description:
      "Check live machine load and swap, read-only local disk/leak/stale-lock readiness, active sibling sessions, overlapping file collisions, quota headroom, recent run verification state, and an actionable proceed/caution/hold verdict before starting heavy work or spawning subagents.",
    inputSchema: {
      type: "object",
      properties: {
        projectRef: {
          type: "string",
          pattern: "^prj_[0-9a-f]{32}$",
          description:
            "Optional opaque project reference to scope active sibling runs, collisions, and recent verification.",
        },
      },
      additionalProperties: false,
    },
    annotations: PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  },
  {
    name: "verify_run",
    description:
      "Audit an opaque session reference and return its deterministic Run Verification Receipt, read-only local disk/leak/stale-lock posture when available, and structured handoff-readiness verdict (ready, caution, or blocked). The diff of a session that is still open is not read (diff_not_inspected): before claiming completion, run seorak verify --session ID --json in the checkout, which reads it. When checks failed with no pass recorded since, openFailures names them and openFailuresAdvice says how to record one: run each in a command of its own, without a pipe. unknownChecks names checks whose last run has no known result, or that may be what failed in a longer line: run them the same way, without a filter.",
    inputSchema: {
      type: "object",
      properties: {
        sessionRef: {
          type: "string",
          pattern: "^ses_[0-9a-f]{32}$",
          description:
            "Opaque external session reference returned by list_sessions or resolve_session.",
        },
      },
      required: ["sessionRef"],
      additionalProperties: false,
    },
    annotations: PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  },
  {
    name: "repo_scoreboard",
    description:
      "Return empirical repository and portfolio verification norms, rework hotspot counts, integrity distribution, and per-agent / per-model yield over a supported period.",
    inputSchema: {
      type: "object",
      properties: {
        rangeDays: {
          type: "integer",
          enum: [7, 30, 90],
          description: "Supported period length in whole days.",
        },
        projectRef: {
          type: "string",
          pattern: "^prj_[0-9a-f]{32}$",
          description:
            "Optional opaque project reference to scope the scoreboard to one repository.",
        },
      },
      required: ["rangeDays"],
      additionalProperties: false,
    },
    annotations: PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  },
] as const satisfies readonly {
  name: PrivateMcpToolName;
  description: string;
  inputSchema: Readonly<Record<string, unknown>>;
  annotations: {
    readonly readOnlyHint: true;
    readonly destructiveHint: false;
    readonly idempotentHint: true;
  };
}[];

// ---------------------------------------------------------------------------
// Local-only resource reads (ADR 011 decision 7)
// ---------------------------------------------------------------------------

/**
 * The resource reads only the collector's loopback plane serves, over
 * `/mcp/private` and `/api/v1`. Their data never leaves the machine, so the
 * owner cell and the self-hosted binding never list them, and the parity gate
 * declares them local-only. Every one is read-only: no tool and no scope can
 * queue an action.
 */
export const LOCAL_PRIVATE_MCP_TOOL_NAMES = [
  "capacity_check",
  "machine_footprint",
  "list_resources",
  "session_footprint",
  "leak_report",
] as const;
export type LocalPrivateMcpToolName = (typeof LOCAL_PRIVATE_MCP_TOOL_NAMES)[number];

export const LOCAL_PRIVATE_MCP_TOOL_SCOPES = {
  capacity_check: "resources:read",
  machine_footprint: "footprint:read",
  list_resources: "resources:read",
  session_footprint: "resources:read",
  leak_report: "resources:read",
} as const satisfies Record<LocalPrivateMcpToolName, LocalOnlyIntegrationScope>;

/**
 * A `list_resources` keyset cursor. Sealed by the collector and bound to the
 * credential and filter that read it, so it names nothing on the machine.
 */
export const LOCAL_RESOURCE_CURSOR_PATTERN = /^rcur_[A-Za-z0-9_-]{16,512}$/;

export interface LocalMcpCapacityCheckInput {
  /** Sessions the caller is about to start, `CAPACITY_REQUEST_LIMITS.min`..`max`. */
  sessions?: number;
}

export interface LocalMcpMachineFootprintInput {
  projectRef?: ExternalProjectRef;
}

export interface LocalMcpListResourcesInput {
  projectRef?: ExternalProjectRef;
  kinds?: ResourceKind[];
  states?: ResourceState[];
  sessionRef?: ExternalSessionRef;
  cursor?: ExternalCursor;
  limit?: number;
}

export interface LocalMcpSessionFootprintInput {
  sessionRef: ExternalSessionRef;
}

export interface LocalMcpLeakReportInput {
  rangeDays: LeakRangeDays;
}

/**
 * Mandatory metadata on every local resource read. A reading of the machine as
 * it is now has no session coverage or date range to report, so this is the
 * availability and the time it was generated, nothing more.
 */
export interface LocalResourceReadMetadata {
  apiVersion: IntegrationApiVersion;
  availability: IntegrationAvailability;
  generatedAt: IntegrationIsoTimestamp;
}

export interface LocalCapacityDto extends LocalResourceReadMetadata {
  /** Null when `availability.state` is `unavailable`. */
  reading: CapacityReading | null;
}

export interface LocalFootprintDto extends LocalResourceReadMetadata {
  /** Null when `availability.state` is `unavailable`. */
  footprint: FootprintReading | null;
}

/** The first-party `ResourcesPage`, with the read metadata around it. */
export interface LocalResourcePageDto extends LocalResourceReadMetadata, ResourcesPage {
  nextCursor: ExternalCursor | null;
}

export interface LocalSessionFootprintDto extends LocalResourceReadMetadata {
  sessionRef: ExternalSessionRef;
  resources: ResourceRow[];
}

/** The first-party `LeakFindings`, with the read metadata and its range around it. */
export interface LocalLeakReportDto extends LocalResourceReadMetadata, LeakFindings {
  rangeDays: LeakRangeDays;
}

const LOCAL_PRIVATE_MCP_READ_ONLY_ANNOTATIONS = {
  ...PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  openWorldHint: false,
} as const;

/** Publish-safe protocol data only, like `PRIVATE_MCP_TOOL_CATALOG`. */
export const LOCAL_PRIVATE_MCP_TOOL_CATALOG = [
  {
    name: "capacity_check",
    description:
      "Before spawning sessions or subagents, check this machine's memory, memory pressure, swap growth, CPU saturation, and disk now, and how many more sessions fit. Advice only: it blocks nothing.",
    inputSchema: {
      type: "object",
      properties: {
        sessions: {
          type: "integer",
          minimum: CAPACITY_REQUEST_LIMITS.min,
          maximum: CAPACITY_REQUEST_LIMITS.max,
          description: "Sessions you are about to start. Default 1.",
        },
      },
      additionalProperties: false,
    },
    annotations: LOCAL_PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  },
  {
    name: "machine_footprint",
    description:
      "Return what agent work occupies on this machine, per project and machine-wide, as private-byte totals that are floors. Content-free: no paths and no item labels.",
    inputSchema: {
      type: "object",
      properties: {
        projectRef: {
          type: "string",
          pattern: "^prj_[0-9a-f]{32}$",
          description: "Optional opaque project reference to scope the footprint to one project.",
        },
      },
      additionalProperties: false,
    },
    annotations: LOCAL_PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  },
  {
    name: "list_resources",
    description:
      "List the worktrees, dependencies, build output, temp dirs, caches, agent data, processes, ports, and MCP servers agent work left on this machine, largest first, each with how it classifies and what fixing it would free. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        projectRef: {
          type: "string",
          pattern: "^prj_[0-9a-f]{32}$",
          description: "Optional opaque project reference.",
        },
        kinds: {
          type: "array",
          items: { type: "string", enum: RESOURCE_KINDS },
          maxItems: RESOURCE_KINDS.length,
          description: "Optional kinds to include.",
        },
        states: {
          type: "array",
          items: { type: "string", enum: RESOURCE_STATES },
          maxItems: RESOURCE_STATES.length,
          description: "Optional classification states to include.",
        },
        sessionRef: {
          type: "string",
          pattern: "^ses_[0-9a-f]{32}$",
          description: "Optional opaque session reference: only what that session made.",
        },
        cursor: {
          type: "string",
          pattern: LOCAL_RESOURCE_CURSOR_PATTERN.source,
          description: "Opaque cursor returned by a previous list_resources call with the same filter.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: RESOURCE_READ_LIMITS.listPageMax,
          description: "Maximum number of rows to return. Default 50.",
        },
      },
      additionalProperties: false,
    },
    annotations: LOCAL_PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  },
  {
    name: "session_footprint",
    description:
      "Before ending a session, return what that session made that is still on this machine and how each item classifies.",
    inputSchema: {
      type: "object",
      properties: {
        sessionRef: {
          type: "string",
          pattern: "^ses_[0-9a-f]{32}$",
          description: "Opaque external session reference, for example from resolve_session.",
        },
      },
      required: ["sessionRef"],
      additionalProperties: false,
    },
    annotations: LOCAL_PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  },
  {
    name: "leak_report",
    description:
      "Return recurring leaks: what keeps leaving temp dirs, worktrees, or processes behind on this machine, how fast, and what it traces to, so the source can be fixed.",
    inputSchema: {
      type: "object",
      properties: {
        rangeDays: {
          type: "integer",
          enum: RESOURCE_READ_LIMITS.leakRangeDays,
          description: "Window in whole days.",
        },
      },
      required: ["rangeDays"],
      additionalProperties: false,
    },
    annotations: LOCAL_PRIVATE_MCP_READ_ONLY_ANNOTATIONS,
  },
] as const satisfies readonly {
  name: LocalPrivateMcpToolName;
  description: string;
  inputSchema: Readonly<Record<string, unknown>>;
  annotations: {
    readonly readOnlyHint: true;
    readonly destructiveHint: false;
    readonly idempotentHint: true;
    readonly openWorldHint: false;
  };
}[];

export type PrivateReplayLensLevel = "period" | "project" | "session";
export type PrivateReplayLensTone = "neutral" | "positive" | "warning" | "negative";
export type PrivateReplayLensUnit =
  | "count"
  | "percent"
  | "usd"
  | "seconds"
  | "milliseconds"
  | "tokens"
  | "none";

export type PrivateReplayLensTarget =
  | { kind: "period"; period: IntegrationDateRange }
  | { kind: "project"; projectRef: ExternalProjectRef }
  | { kind: "session"; sessionRef: ExternalSessionRef };

export interface PrivateReplayLensMetric {
  key: string;
  label: string;
  value: number | boolean | null;
  unit: PrivateReplayLensUnit;
  tone?: PrivateReplayLensTone;
}

export interface PrivateReplayLensRow {
  /** Optional opaque result reference for paging or selection; never a source-row key. */
  resultRef?: ExternalResultRef;
  label: string;
  metrics: readonly PrivateReplayLensMetric[];
  share?: number;
  elapsedMs?: number;
  target?: Exclude<PrivateReplayLensTarget, { kind: "period" }>;
}

export interface PrivateReplayLensResult {
  lens: PrivateReplayLensName;
  level: PrivateReplayLensLevel;
  target: PrivateReplayLensTarget;
  headline: string | null;
  rows: readonly PrivateReplayLensRow[];
  emptyReason: string | null;
  loadedSessionCount: number;
  momentCount: number;
  nextCursor: ExternalCursor | null;
}

export interface PrivateReplayLensDto extends IntegrationReadMetadata {
  /** Null when `availability.state` is `unavailable`. */
  result: PrivateReplayLensResult | null;
}

export const PUBLICATION_SURFACES = ["web", "search", "api", "mcp"] as const;
export type PublicationSurface = (typeof PUBLICATION_SURFACES)[number];

export const PUBLIC_PROFILE_FIELDS = [
  "displayName",
  "headline",
  "bio",
  "location",
  "avatarUrl",
  "contactUrl",
] as const;
export type PublicProfileField = (typeof PUBLIC_PROFILE_FIELDS)[number];

export const PUBLIC_PROJECT_FIELDS = [
  "name",
  "summary",
  "role",
  "startedOn",
  "endedOn",
  "projectUrl",
  "sourceUrl",
  "technologies",
] as const;
export type PublicProjectField = (typeof PUBLIC_PROJECT_FIELDS)[number];

export const PUBLIC_PROJECT_EVIDENCE_FIELDS = [
  "sessionCount",
  "toolCallCount",
  "shippedChangeRate",
  "lineSurvivalRate",
] as const;
export type PublicProjectEvidenceField =
  (typeof PUBLIC_PROJECT_EVIDENCE_FIELDS)[number];

export type PublicProfileSurfaceGrant =
  | { enabled: false; fields: readonly [] }
  | { enabled: true; fields: readonly PublicProfileField[] };

export type PublicProjectSurfaceGrant =
  | { enabled: false; fields: readonly []; evidence: readonly [] }
  | {
      enabled: true;
      fields: readonly PublicProjectField[];
      evidence: readonly PublicProjectEvidenceField[];
    };

/** Each surface has an independent decision and independent field allowlist. */
export type PublicProfilePublicationGrants = {
  [Surface in PublicationSurface]: PublicProfileSurfaceGrant;
};

/** Search can therefore expose less than web, and API/MCP remain separate opt-ins. */
export type PublicProjectPublicationGrants = {
  [Surface in PublicationSurface]: PublicProjectSurfaceGrant;
};

export interface PublicProfileValues {
  displayName?: string;
  headline?: string;
  bio?: string;
  location?: string;
  avatarUrl?: HttpsUrl;
  contactUrl?: HttpsUrl;
}

export interface PublicProjectValues {
  name?: string;
  summary?: string;
  role?: string;
  startedOn?: IntegrationDate;
  endedOn?: IntegrationDate | null;
  projectUrl?: HttpsUrl;
  sourceUrl?: HttpsUrl;
  technologies?: readonly string[];
}

export type PublicEvidenceUnit = "count" | "percent";

export interface PublicProjectEvidenceMeasure {
  value: number | null;
  unit: PublicEvidenceUnit;
  /** Whether the source could support this claim, including a stable capability-gap reason. */
  availability: IntegrationAvailability;
  /** Denominator behind a rate, or the counted population behind a count. */
  sampleSize: number;
  coverage: {
    period: IntegrationDateRange;
    complete: boolean;
  };
  generatedAt: IntegrationIsoTimestamp;
  /** Evidence freshness travels with the frozen claim instead of being inferred by a reader. */
  freshness: IntegrationFreshness;
}

export type PublicProjectEvidence = Partial<
  Record<PublicProjectEvidenceField, PublicProjectEvidenceMeasure>
>;

export interface PublicPublicationStamp {
  apiVersion: IntegrationApiVersion;
  /** Monotonic optimistic-concurrency version of this publication. */
  publicationVersion: number;
  publishedAt: IntegrationIsoTimestamp;
  updatedAt: IntegrationIsoTimestamp;
  /** Set only on a tombstone/audit representation; revoked items are not public reads. */
  revokedAt: IntegrationIsoTimestamp | null;
}

/**
 * Owner-managed publication manifest. A public surface must emit the corresponding
 * projection below, never this candidate-value manifest directly.
 */
export interface PublicProfilePublicationDto extends PublicPublicationStamp {
  profileSlug: string;
  grants: PublicProfilePublicationGrants;
  profile: PublicProfileValues;
}

/** Owner-managed project publication manifest, joined to a profile by public slug only. */
export interface PublicProjectPublicationDto extends PublicPublicationStamp {
  profileSlug: string;
  projectSlug: string;
  grants: PublicProjectPublicationGrants;
  project: PublicProjectValues;
  evidence: PublicProjectEvidence;
}

/** Surface-specific output after the target surface's field allowlist is applied. */
export interface PublicProfileProjectionDto extends PublicPublicationStamp {
  surface: PublicationSurface;
  profileSlug: string;
  fields: Partial<PublicProfileValues>;
}

/** Surface-specific output after both field and evidence allowlists are applied. */
export interface PublicProjectProjectionDto extends PublicPublicationStamp {
  surface: PublicationSurface;
  profileSlug: string;
  projectSlug: string;
  fields: Partial<PublicProjectValues>;
  evidence: PublicProjectEvidence;
}
