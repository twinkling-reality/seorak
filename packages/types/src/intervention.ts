import type { IsoTimestamp, SessionId } from "./events.ts";

/**
 * SignalId is the canonical id of every watch the intervention engine can fire.
 * It is the key of the signal
 * CATALOG (`notification-catalog.ts`), the key of `NotificationSettings.signals`,
 * and the discriminator of a fired `Intervention`. The four original kinds plus
 * the four new opt-in/idle signals.
 *
 */
export type SignalId =
  | "cost_spike"
  | "high_burn_rate"
  | "long_session"
  | "stuck_loop"
  | "went_cold"
  | "full_machine"
  | "machine_memory"
  | "file_collision"
  | "stale_verification"
  | "session_ended"
  | "daily_cost_cap"
  | "first_error"
  | "project_spend_share"
  | "token_budget"
  | "account_quota_high"
  | "account_quota_reset";

/** The notification interruption level a fired signal carries onto its push
 *  (the subset of the `@mobile-surfaces` notification slice enum Seorak uses).
 *  Per-signal, resolved from the catalog at construction so the projection never
 *  hardcodes `cost_spike ? timeSensitive : active` again. */
export type InterruptionLevel = "passive" | "active" | "timeSensitive";

/**
 * A fired intervention is constructed only when a real measured value crossed
 * a real threshold. Nothing is fabricated.
 *
 * The notification format is PROJECT-AS-TITLE (§2/§4A): the repo is the
 * notification title, the signal name + the warm sentence live in the
 * subtitle/body. So the constructed intervention carries the project label and
 * its salted repo id (for per-project gating + the title), the human signal
 * `signalLabel` (the subtitle), the per-signal `interruptionLevel`, and the
 * `held` flag — true when quiet hours suppressed the PUSH but the fire is still
 * RECORDED for the history view (§D/§E). The collector-supplied repoLabel ships
 * by default, so project-as-title needs no new capture (§F).
 */
export interface Intervention {
  /** The signal that fired — the discriminator, identical to its `SignalId`. */
  kind: SignalId;
  /** Joined `SessionId` when session-attributed, or `""` for cross-session
   *  (`daily_cost_cap`), whole-machine (`machine_memory`), and unlogged
   *  (`full_machine`) fires. */
  sessionId: SessionId;
  /** Repo display label (basename), the notification TITLE. "All projects" for
   *  the cross-project `daily_cost_cap`, or "This machine" for `machine_memory`
   *  and outside-repository `full_machine` fires. */
  project: string;
  /** Salted per-repo id, the per-project mute/override keying id (never a path).
   *  Empty for `daily_cost_cap`, `machine_memory`, or an outside-repository
   *  `full_machine` fire. */
  repoId: string;
  triggeredAt: IsoTimestamp;
  /** Human signal name ("Cost spike") — the catalog `label`, rendered as the
   *  notification SUBTITLE (and the row label in the web/mobile history). */
  signalLabel: string;
  /** The warm, direct one-sentence body (catalog `buildSignalBody`) — the
   *  notification BODY. Project is the title, so this is a single sentence. */
  body: string;
  deepLink: string;
  /** Per-signal interruption level (catalog), carried so the projection reads it
   *  verbatim instead of branching on `kind`. */
  interruptionLevel: InterruptionLevel;
  /** True when quiet hours held the PUSH but the fire was still recorded to the
   *  history index (§D) — the web/mobile history shows it as "held (quiet hours)".
   *  Absent/false on a delivered fire. */
  held?: boolean;
}

/**
 * The numeric thresholds the engine watches, the flat shape surfaced on
 * `/overview` (the web "watching for" cards) and seeded from the per-deploy
 * `SEORAK_*` env vars. The four original bounds plus the two new tunable ones
 * (`wentColdMinutes`, `dailyCostCapUsd`); the two event-driven signals
 * (`session_ended`, `first_error`) carry no threshold.
 *
 * Per-signal STORED overrides (NotificationSettings) now WIN over these at
 * evaluation time (the precedence flip, §C); these stay the default seed + the
 * value the web cards display when nothing is stored.
 */
export interface InterventionThresholds {
  costSpikeUsd: number;
  longSessionMinutes: number;
  highBurnRateUsdPerMinute: number;
  /** Cadence fallback: consecutive identical tool calls that trip `stuck_loop`
   *  when the stream carries NO per-call error signal (legacy/KV-only). A repeat
   *  is a weaker signal than a failure, so this stays higher. @grounding cadence */
  stuckLoopRepeatedToolCalls: number;
  /** Failure-based: consecutive ERRORED calls of the same tool that trip
   *  `stuck_loop` once the collector's `errored` flag is present. A real failure
   *  loop is higher-precision than mere repetition, so this fires sooner (lower).
   *  @grounding outcome */
  stuckLoopErroredToolCalls: number;
  /** Silence (minutes since the last event) past which a still-live session is
   *  "went cold". Below the abandoned-reaper horizon (30 min) so a cold session
   *  is still in the live set to fire on. @grounding cadence */
  wentColdMinutes: number;
  /** Total measured spend across ALL projects today past which `daily_cost_cap`
   *  fires once per calendar day. An aggregate bound, never per-session. */
  dailyCostCapUsd: number;
  /** Load-average multiple of logical CPU cores (`load1m >= multiplier * cpuCores`)
   *  at or past which the machine counts as already full when a heavy command starts. */
  fullMachineLoadMultiplier: number;
  /** Sustained CPU core consumption at or above which a command counts as heavy
   *  for `full_machine` evaluation. */
  heavyCommandMinCores: number;
  /** Minimum available-memory reserve floor in GiB used by `machine_memory`
   *  (matches `DEFAULT_CAPACITY_SETTINGS.memoryReserveMinBytes`). */
  machineMemoryReserveGiB: number;
  /** 10-minute swap growth rate in MiB/min past which `machine_memory` fires
   *  (matches `DEFAULT_CAPACITY_SETTINGS.swapGrowthBytesPerMinute`). */
  machineSwapGrowthMiBPerMin: number;
  /** A receipt's `unverifiedEditsAfterCheck` at or above which `stale_verification` fires. */
  staleVerificationEdits: number;
  /** Warning utilization percent (5h or 7d) at or past which `account_quota_high` fires. */
  accountQuotaWarningPercent: number;
  /** Critical utilization percent (5h or 7d) at or past which `account_quota_high` escalates. */
  accountQuotaCriticalPercent: number;
  /** Share (%) of today's measured spend across 2+ projects at or past which `project_spend_share` fires. */
  projectSpendSharePercent: number;
  /** Single-session token budget (thousands of tokens) at or past which `token_budget` fires. */
  sessionTokenBudgetK: number;
}

export const DEFAULT_THRESHOLDS: InterventionThresholds = {
  costSpikeUsd: 5,
  longSessionMinutes: 60,
  highBurnRateUsdPerMinute: 0.5,
  stuckLoopRepeatedToolCalls: 5,
  stuckLoopErroredToolCalls: 3,
  wentColdMinutes: 10,
  dailyCostCapUsd: 20,
  fullMachineLoadMultiplier: 1,
  heavyCommandMinCores: 2,
  machineMemoryReserveGiB: 4,
  machineSwapGrowthMiBPerMin: 256,
  staleVerificationEdits: 1,
  accountQuotaWarningPercent: 85,
  accountQuotaCriticalPercent: 95,
  projectSpendSharePercent: 70,
  sessionTokenBudgetK: 500,
};
