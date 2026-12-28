/**
 * notification-catalog.ts — the canonical intervention signal catalog.
 *
 * Today the intervention engine's kinds were hardcoded as inline `if` checks.
 * This catalog makes them a DATA registry so that adding a watch is "add one
 * catalog entry + one evaluator", not a re-architecture. It is the single source
 * for:
 *   - the per-signal LABEL ("Cost spike") shown in the settings UI + as the
 *     notification subtitle + the history row label,
 *   - the plain-English WHY rendered in the "what we're watching & why" panel,
 *   - the editable THRESHOLD keys + their defaults (keyed to InterventionThresholds
 *     so a stored override maps straight back onto the numeric bound),
 *   - the per-signal DEFAULTS the coerce + the worker resolve fall back to
 *     (`defaultEnabled`, `interruptionLevel`, `defaultAlwaysNotify`),
 *   - the BODY copy (`buildSignalBody`) — the warm, direct one sentence, voice in
 *     ONE place (CLAUDE.md: "Stuck retrying — failed Bash 3 times in a row" beats
 *     "Hmm, looks stuck!").
 *
 * Pure data + pure functions, no `@mobile-surfaces` / worker imports — publish-safe,
 * travels with `@seorak/types`.
 */
import {
  DEFAULT_THRESHOLDS,
  type InterruptionLevel,
  type InterventionThresholds,
  type SignalId,
} from "./intervention.ts";
import type { VerificationCheckKind } from "./integrity.ts";
import { MACHINE_HEAVY_FLOOR } from "./machine.ts";
import type { SessionSummary } from "./summary.ts";
import { partialOf } from "./usage-partial.ts";

/** One editable threshold of a signal. `key` indexes `InterventionThresholds`
 *  so a stored `SignalConfig.thresholds[key]` override maps onto the bound the
 *  evaluator reads, and the web number input is labeled + unit-suffixed. */
export interface SignalThresholdMeta {
  key: keyof InterventionThresholds;
  label: string;
  unit: string;
  default: number;
  /** Smallest value the watch can honour; a stored value below it is ignored. */
  min?: number;
  /** Largest value the watch can honour (e.g. 100 for percentages); a stored value above it is ignored. */
  max?: number;
  /** Whole-number bound (e.g. call counts, token k-budgets, share percentages). */
  integer?: boolean;
  /** Preferred UI step size when editing this bound. */
  step?: number;
}

/** The minimum evidence path an installed agent must expose before a watch can
 *  fire honestly. Catalog entries list every requirement they need; the
 *  availability reducer applies AND semantics. */
export type SignalEvidenceRequirement =
  | "session-timing"
  | "session-end"
  | "per-call-cost"
  | "daily-cost"
  | "token-usage"
  | "retry-evidence"
  | "tool-failure"
  | "machine-load"
  | "file-contention"
  | "verification";

/** The catalog metadata for one signal — everything the UI, the coerce, and the
 *  worker resolve read; the body copy is `buildSignalBody`, kept separate so the
 *  meta stays a plain data record. */
export interface SignalMeta {
  id: SignalId;
  /** Human signal name — UI + notification subtitle + history row. */
  label: string;
  /** One-line plain-English explainer for the "what we watch" panel. */
  why: string;
  /** Editable thresholds; `[]` for the event-driven signals. */
  thresholds: SignalThresholdMeta[];
  /** Evidence an agent must be able to report for this watch to fire. */
  evidenceRequirements: readonly SignalEvidenceRequirement[];
  /** Default toggle state — the chatty signals default OFF (§8.4). */
  defaultEnabled: boolean;
  /** Per-signal push interruption level — read verbatim by the projection. */
  interruptionLevel: InterruptionLevel;
  /** Default "break through quiet hours" — true for the two cost alarms (§D). */
  defaultAlwaysNotify: boolean;
}

/**
 * The catalog. Order is the display order in the settings + "what we watch"
 * panels (default-on watches first, then the opt-in ones). Threshold defaults
 * are sourced from `DEFAULT_THRESHOLDS` so there is ONE numeric source of truth
 * (a default change is one edit there).
 */
export const SIGNAL_CATALOG: Record<SignalId, SignalMeta> = {
  cost_spike: {
    id: "cost_spike",
    label: "Cost spike",
    why: "A single session's spend crossed your cap.",
    thresholds: [
      { key: "costSpikeUsd", label: "Spend", unit: "$", default: DEFAULT_THRESHOLDS.costSpikeUsd },
    ],
    evidenceRequirements: ["per-call-cost"],
    defaultEnabled: true,
    interruptionLevel: "timeSensitive",
    defaultAlwaysNotify: true,
  },
  high_burn_rate: {
    id: "high_burn_rate",
    label: "High burn rate",
    why: "A session is spending unusually fast right now.",
    thresholds: [
      {
        key: "highBurnRateUsdPerMinute",
        label: "Burn rate",
        unit: "$/min",
        default: DEFAULT_THRESHOLDS.highBurnRateUsdPerMinute,
      },
    ],
    evidenceRequirements: ["per-call-cost"],
    defaultEnabled: true,
    interruptionLevel: "active",
    defaultAlwaysNotify: false,
  },
  long_session: {
    id: "long_session",
    label: "Long session",
    why: "A session has been running a long time.",
    thresholds: [
      {
        key: "longSessionMinutes",
        label: "Duration",
        unit: "min",
        default: DEFAULT_THRESHOLDS.longSessionMinutes,
      },
    ],
    evidenceRequirements: ["session-timing"],
    defaultEnabled: true,
    interruptionLevel: "active",
    defaultAlwaysNotify: false,
  },
  stuck_loop: {
    id: "stuck_loop",
    label: "Stuck loop",
    why: "The agent keeps retrying the same failing step.",
    thresholds: [
      {
        key: "stuckLoopErroredToolCalls",
        label: "Failed retries",
        unit: "calls",
        default: DEFAULT_THRESHOLDS.stuckLoopErroredToolCalls,
        min: 1,
        integer: true,
        step: 1,
      },
      {
        key: "stuckLoopRepeatedToolCalls",
        label: "Repeats (no reported error)",
        unit: "calls",
        default: DEFAULT_THRESHOLDS.stuckLoopRepeatedToolCalls,
        min: 1,
        integer: true,
        step: 1,
      },
    ],
    evidenceRequirements: ["retry-evidence"],
    defaultEnabled: true,
    interruptionLevel: "active",
    defaultAlwaysNotify: false,
  },
  went_cold: {
    id: "went_cold",
    label: "Went cold",
    why: "A live session went quiet, stalled or you stepped away.",
    thresholds: [
      {
        key: "wentColdMinutes",
        label: "Silence",
        unit: "min",
        default: DEFAULT_THRESHOLDS.wentColdMinutes,
      },
    ],
    evidenceRequirements: ["session-timing"],
    defaultEnabled: true,
    interruptionLevel: "active",
    defaultAlwaysNotify: false,
  },
  full_machine: {
    id: "full_machine",
    label: "Machine already full",
    why: "A heavy command started while the machine's load was already at or past the limit you set against its cores.",
    thresholds: [
      {
        key: "fullMachineLoadMultiplier",
        label: "Load multiple",
        unit: "x cores",
        default: DEFAULT_THRESHOLDS.fullMachineLoadMultiplier,
      },
      {
        key: "heavyCommandMinCores",
        label: "Heavy command",
        unit: "cores",
        default: DEFAULT_THRESHOLDS.heavyCommandMinCores,
        // Commands below the heavy floor are never recorded, so a lower limit
        // would promise nudges neither plane can send.
        min: MACHINE_HEAVY_FLOOR.cores,
      },
    ],
    evidenceRequirements: ["machine-load"],
    defaultEnabled: true,
    interruptionLevel: "active",
    defaultAlwaysNotify: false,
  },
  machine_memory: {
    id: "machine_memory",
    label: "Memory pressure",
    why: "macOS memory pressure hit critical, available memory dropped below reserve, or swap started climbing fast.",
    thresholds: [
      {
        key: "machineMemoryReserveGiB",
        label: "Memory reserve",
        unit: "GiB",
        default: DEFAULT_THRESHOLDS.machineMemoryReserveGiB,
        min: 1,
      },
      {
        key: "machineSwapGrowthMiBPerMin",
        label: "Swap growth",
        unit: "MiB/min",
        default: DEFAULT_THRESHOLDS.machineSwapGrowthMiBPerMin,
        min: 32,
      },
    ],
    evidenceRequirements: ["machine-load"],
    defaultEnabled: true,
    interruptionLevel: "active",
    defaultAlwaysNotify: false,
  },
  file_collision: {
    id: "file_collision",
    label: "File collision",
    why: "Two independent active sessions are editing the same file in one checkout.",
    thresholds: [],
    evidenceRequirements: ["file-contention"],
    defaultEnabled: true,
    interruptionLevel: "active",
    defaultAlwaysNotify: false,
  },
  stale_verification: {
    id: "stale_verification",
    label: "Stale verification",
    why: "A session made edits that its strongest passing check did not see, and that check has not passed since.",
    thresholds: [
      {
        key: "staleVerificationEdits",
        label: "Unverified edits",
        unit: "edits",
        default: DEFAULT_THRESHOLDS.staleVerificationEdits,
        min: 1,
        integer: true,
        step: 1,
      },
    ],
    evidenceRequirements: ["verification"],
    defaultEnabled: true,
    interruptionLevel: "active",
    defaultAlwaysNotify: false,
  },
  session_ended: {
    id: "session_ended",
    label: "Session ended",
    why: "A short summary when a session wraps up.",
    thresholds: [],
    evidenceRequirements: ["session-end"],
    defaultEnabled: false,
    interruptionLevel: "passive",
    defaultAlwaysNotify: false,
  },
  daily_cost_cap: {
    id: "daily_cost_cap",
    label: "Daily cost cap",
    why: "Your total spend across all projects today crossed a cap.",
    thresholds: [
      {
        key: "dailyCostCapUsd",
        label: "Daily spend",
        unit: "$",
        default: DEFAULT_THRESHOLDS.dailyCostCapUsd,
      },
    ],
    evidenceRequirements: ["daily-cost"],
    defaultEnabled: false,
    interruptionLevel: "timeSensitive",
    defaultAlwaysNotify: true,
  },
  first_error: {
    id: "first_error",
    label: "First error",
    why: "The first tool failure in a session, caught early.",
    thresholds: [],
    evidenceRequirements: ["tool-failure"],
    defaultEnabled: false,
    interruptionLevel: "active",
    defaultAlwaysNotify: false,
  },
  project_spend_share: {
    id: "project_spend_share",
    label: "Project spend share",
    why: "One project accounted for an unusually large share of today's measured spend across active repos.",
    thresholds: [
      {
        key: "projectSpendSharePercent",
        label: "Project share",
        unit: "%",
        default: DEFAULT_THRESHOLDS.projectSpendSharePercent,
        min: 10,
        max: 100,
        integer: true,
        step: 5,
      },
    ],
    evidenceRequirements: ["daily-cost"],
    defaultEnabled: false,
    interruptionLevel: "active",
    defaultAlwaysNotify: false,
  },
  token_budget: {
    id: "token_budget",
    label: "Token budget",
    why: "A single session's measured token volume crossed your budget.",
    thresholds: [
      {
        key: "sessionTokenBudgetK",
        label: "Token budget",
        unit: "k tokens",
        default: DEFAULT_THRESHOLDS.sessionTokenBudgetK,
        min: 10,
        integer: true,
        step: 50,
      },
    ],
    evidenceRequirements: ["token-usage"],
    defaultEnabled: false,
    interruptionLevel: "active",
    defaultAlwaysNotify: false,
  },
  account_quota_high: {
    id: "account_quota_high",
    label: "Account quota high",
    why: "A connected account's 5h or 7d utilization crossed your alert threshold.",
    thresholds: [
      {
        key: "accountQuotaWarningPercent",
        label: "Warning",
        unit: "%",
        default: DEFAULT_THRESHOLDS.accountQuotaWarningPercent,
        min: 50,
        max: 100,
        integer: true,
        step: 5,
      },
      {
        key: "accountQuotaCriticalPercent",
        label: "Critical",
        unit: "%",
        default: DEFAULT_THRESHOLDS.accountQuotaCriticalPercent,
        min: 60,
        max: 100,
        integer: true,
        step: 5,
      },
    ],
    evidenceRequirements: ["session-timing"],
    defaultEnabled: false,
    interruptionLevel: "active",
    defaultAlwaysNotify: false,
  },
  account_quota_reset: {
    id: "account_quota_reset",
    label: "Account quota reset",
    why: "A previously high-utilization account window reset and has headroom again.",
    thresholds: [],
    evidenceRequirements: ["session-timing"],
    defaultEnabled: false,
    interruptionLevel: "passive",
    defaultAlwaysNotify: false,
  },
};

/** Every signal id in catalog (display) order. The iteration order the settings
 *  UI, the coerce defaults, and the "what we watch" panel walk. */
export const SIGNAL_IDS = Object.keys(SIGNAL_CATALOG) as SignalId[];

/**
 * Signals the engine evaluates for the ACCOUNT, not for a repo.
 *
 * This is engine fact, not UI taste. `daily_cost_cap` sums spend across every
 * project and the sweep reads `settings.signals.daily_cost_cap.enabled`
 * directly rather than through the per-(repo, signal) resolution, so a
 * per-project override of it is accepted by the coerce and then never read by
 * anything. Offering one would be a control that does nothing.
 *
 * It lives here, beside the catalog it is a property of, because it was
 * previously a bare `id !== "daily_cost_cap"` inside a filter in one surface's
 * UI code — invisible to the other surface, and to anyone adding the next
 * account-scoped watch.
 *
 * The fuller form of this is a `scope` field on every `SignalMeta`. That is a
 * required field on eight entries and on every consumer's type, and this list
 * closes the drift it exists to close; the field is the better shape if a
 * second account-scoped signal ever arrives.
 */
export const ACCOUNT_SCOPED_SIGNAL_IDS: readonly SignalId[] = [
  "daily_cost_cap",
  "machine_memory",
  "account_quota_high",
  "account_quota_reset",
];

/**
 * Signals worth offering a PER-PROJECT override for: repo-scoped, and carrying
 * at least one threshold to tune. `session_ended` and `first_error` carry none,
 * so a per-project row for them would hold a toggle and nothing else.
 */
export const PROJECT_TUNABLE_SIGNAL_IDS: readonly SignalId[] = SIGNAL_IDS.filter(
  (id) =>
    SIGNAL_CATALOG[id].thresholds.length > 0 &&
    !ACCOUNT_SCOPED_SIGNAL_IDS.includes(id),
);

/** Whether `id` is a known signal — guards a stored/stale key before it indexes
 *  the catalog (a removed signal in an old stored row must not crash a consumer). */
export function isSignalId(id: unknown): id is SignalId {
  return typeof id === "string" && id in SIGNAL_CATALOG;
}

/** The catalog entry for a signal (total over the known set). */
export function getSignalMeta(id: SignalId): SignalMeta {
  return SIGNAL_CATALOG[id];
}

// ---------------------------------------------------------------------------
// Body copy — the warm, direct one sentence per signal (CLAUDE.md voice). The
// evaluator measures the values and hands them in as a discriminated context;
// the copy lives HERE so voice is edited in one place and never drifts between
// the worker fire-path and any future surface.
// ---------------------------------------------------------------------------

/** Two-decimal USD, no rounding surprises in the copy (e.g. 0.62). */
const usd = (n: number): string => n.toFixed(2);
/** What stands before the dollars of a run: an estimate, or all that is known of one. */
const dollarsOf = ({ isPartial }: PartOfCost): string => (isPartial ? "at least an estimated " : "about ");
/** The same read back out of a sentence. */
const partIn = (words: string | undefined): PartOfCost => (words === undefined ? {} : { isPartial: true });
/** Pluralize a whole-count noun ("1 commit" / "2 commits"). */
const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;
/** "a 12-core" or "an 18-core": the article the spoken number takes. */
const coreMachine = (cores: number): string => {
  const digits = String(cores);
  const vowel =
    digits.startsWith("8") ||
    (digits.length % 3 === 2 && (digits.startsWith("11") || digits.startsWith("18")));
  return `${vowel ? "an" : "a"} ${digits}-core machine`;
};

/**
 * The PROMPT half of a body — the call to action a lock screen needs and a
 * narrative surface must not repeat. A push is read AT fire time, so "Stalled,
 * or did you step away?" is the right sentence there. Home reads the same frozen
 * fire minutes later, next to its own account of what needs you: spliced whole,
 * the push CTA argues with the surface around it.
 *
 * So the two halves are separate strings that `buildSignalBody` joins (the push
 * copy is byte-identical to before) and `stripSignalPrompt` splits back apart.
 * A prompt carries NO measured value, which is what makes the split reversible
 * from the frozen body alone, with no new field on the Intervention record.
 *
 * A signal with no entry here is claim-only; its body needs no stripping.
 */
export const SIGNAL_PROMPTS: Partial<Record<SignalId, string>> = {
  long_session: "Might be a moment to step in.",
  went_cold: "Stalled, or did you step away?",
  first_error: "Watching to see if it recovers.",
};

/** Join a measured claim to its signal's static prompt (the push body). */
const withPrompt = (id: SignalId, claim: string): string => {
  const prompt = SIGNAL_PROMPTS[id];
  return prompt ? `${claim} ${prompt}` : claim;
};

/**
 * The measured claim of a frozen body, with its push CTA removed — what a
 * narrative surface quotes. The claim itself is never altered, only unjoined:
 * an unrecognized or already-stripped body comes back trimmed and whole, so a
 * copy edit that lands before a stored fire drains degrades to today's text
 * rather than mangling it.
 */
export function stripSignalPrompt(body: string, id: SignalId): string {
  const claim = body.trim();
  const prompt = SIGNAL_PROMPTS[id];
  if (!prompt || !claim.endsWith(prompt)) return claim;
  return claim.slice(0, -prompt.length).trim();
}

/** Format an optional idle-session memory suffix for `machine_memory` bodies. */
const idleMemoryBodySuffix = (idleSessions?: number, idleHeldGiB?: number): string =>
  typeof idleSessions === "number" && typeof idleHeldGiB === "number"
    ? ` ${plural(idleSessions, "idle session")} holding ${idleHeldGiB} GiB.`
    : "";

/** Format an optional idle-session memory clause for `machine_memory` narratives. */
const idleMemoryNarrativeSuffix = (idleSessions?: number, idleHeldGiB?: number): string =>
  typeof idleSessions === "number" && typeof idleHeldGiB === "number"
    ? `, with ${plural(idleSessions, "idle session")} holding ${idleHeldGiB} GiB`
    : "";

/** "and left a failed test and lint open", or "a failed check" when nothing says which. */
const openFailuresClause = (kinds: readonly VerificationCheckKind[] = []): string => {
  const named =
    kinds.length > 1
      ? `${kinds.slice(0, -1).join(", ")} and ${kinds.slice(-1)[0]}`
      : (kinds[0] ?? "check");
  return `and left a failed ${named} open`;
};

/** The primary capacity trigger behind a `machine_memory` fire. */
export type MachineMemoryTrigger =
  | "memory_pressure_critical"
  | "memory_below_reserve"
  | "swap_growing"
  | "swap_high";

/** Set while the cost of the run lacks something (`UsagePartial`), so that it is told as "at least". */
interface PartOfCost {
  isPartial?: true;
}

export function partOfCost({ partial }: Pick<SessionSummary, "partial">): PartOfCost {
  return partialOf(partial).cost ? { isPartial: true } : {};
}

/** The same for the tokens of the run, which hold those without a price. */
export function partOfTokens({ partial }: Pick<SessionSummary, "partial">): { isPartial?: true } {
  return partialOf(partial).tokens ? { isPartial: true } : {};
}

/** The measured context each signal's body is built from, discriminated on the
 *  signal id so each variant carries exactly the values its sentence needs. */
export type SignalBodyContext =
  | ({ signalId: "cost_spike"; costUsd: number; capUsd: number } & PartOfCost)
  | ({ signalId: "high_burn_rate"; burnRateUsdPerMin: number; elapsedMinutes: number } & PartOfCost)
  | { signalId: "long_session"; elapsedMinutes: number }
  | { signalId: "stuck_loop"; tool: string; count: number; failing: boolean }
  | { signalId: "went_cold"; silentMinutes: number }
  | {
      signalId: "full_machine";
      command: string;
      commandCores: number;
      load1m: number;
      cpuCores: number;
    }
  | {
      signalId: "machine_memory";
      trigger: "memory_pressure_critical";
      availableGiB: number;
      idleSessions?: number;
      idleHeldGiB?: number;
    }
  | {
      signalId: "machine_memory";
      trigger: "memory_below_reserve";
      availableGiB: number;
      reserveGiB: number;
      belowReserve: boolean;
      idleSessions?: number;
      idleHeldGiB?: number;
    }
  | {
      signalId: "machine_memory";
      trigger: "swap_growing";
      swapGrowthMiBPerMin: number;
      availableGiB: number;
      idleSessions?: number;
      idleHeldGiB?: number;
    }
  | {
      signalId: "machine_memory";
      trigger: "swap_high";
      swapUsedPercent: number;
      availableGiB: number;
      idleSessions?: number;
      idleHeldGiB?: number;
    }
  | {
      signalId: "file_collision";
      sessionCount: number;
      fileLabel?: string;
    }
  | {
      signalId: "stale_verification";
      unverifiedEdits: number;
      /** The check that has not seen those edits, when the receipt can tell. */
      checkKind?: VerificationCheckKind;
      /** A failed check has not passed since, which says more than which one last did. */
      failureOpen?: true;
      /** The checks that failed and have not passed since, when the calls tell which. */
      openFailures?: readonly VerificationCheckKind[];
    }
  | ({
      signalId: "session_ended";
      durationMinutes: number;
      /** `null` when the host tool cannot price its work — the cost clause is then
       *  omitted, not fabricated as $0 (same rule as linesAdded/commits below). */
      costUsd: number | null;
      /** Best-effort (git momentum may lag) — omitted, not fabricated, when absent. */
      linesAdded?: number;
      commits?: number;
    } & PartOfCost)
  | { signalId: "daily_cost_cap"; totalUsd: number; capUsd: number }
  | { signalId: "first_error"; tool: string }
  | {
      signalId: "project_spend_share";
      sharePercent: number;
      projectUsd: number;
      totalUsd: number;
      thresholdPercent: number;
    }
  | {
      signalId: "token_budget";
      totalKTokens: number;
      budgetKTokens: number;
      /** Some of the usage is not known, so the tokens are told as "at least". */
      isPartial?: true;
    }
  | {
      signalId: "account_quota_high";
      accountLabel: string;
      window: "5h" | "7d";
      usedPercent: number;
      thresholdPercent: number;
      /** Same-agent sibling with the highest remaining headroom right now (tell-only, ADR 008). */
      siblingLabel?: string;
      siblingRemainingPercent?: number;
      siblingWindow?: "5h" | "7d";
    }
  | {
      signalId: "account_quota_reset";
      accountLabel: string;
      window: "5h" | "7d";
      /** Absent when nothing has been read since the reset. */
      usedPercent?: number;
      /** Optional same-agent sibling currently at high usage (tell-only, ADR 008). */
      highSiblingLabel?: string;
      highSiblingUsedPercent?: number;
      highSiblingWindow?: "5h" | "7d";
    };

/** How often a loop went round. A limit of 1 tells a single call. */
function timesInARow(count: number): string {
  return count === 1 ? "once" : `${count} times in a row`;
}

/**
 * Build the one-sentence notification body for a fired signal from its measured
 * values. Project is the notification title and `signalLabel` is the subtitle,
 * so this is purely the warm sentence — nothing fabricated, every number is a
 * real measured value the evaluator passed in.
 */
export function buildSignalBody(ctx: SignalBodyContext): string {
  switch (ctx.signalId) {
    // Cost is DERIVED (tokens x list price), never reported by the agent, so every
    // dollar here is an estimate. A lock screen has no tooltip: the hedge rides the
    // sentence or it does not reach the reader (pricing.ts COST_ESTIMATE_NOTE).
    case "cost_spike":
      return `Estimated cost is adding up. ${ctx.isPartial ? "At least " : ""}$${usd(ctx.costUsd)} so far, past the $${usd(ctx.capUsd)} mark.`;
    case "high_burn_rate":
      return ctx.elapsedMinutes > 0
        ? `Burning fast, ${ctx.isPartial ? "at least " : ""}an estimated $${usd(ctx.burnRateUsdPerMin)}/min for the last ${ctx.elapsedMinutes} minutes.`
        : `Burning fast, ${ctx.isPartial ? "at least " : ""}an estimated $${usd(ctx.burnRateUsdPerMin)}/min.`;
    case "long_session":
      return withPrompt(ctx.signalId, `Running long, ${ctx.elapsedMinutes} minutes in.`);
    case "stuck_loop":
      return ctx.failing
        ? `Stuck retrying, failed ${ctx.tool} ${timesInARow(ctx.count)}.`
        : `Looks like a loop, ran ${ctx.tool} ${timesInARow(ctx.count)}.`;
    case "went_cold":
      return withPrompt(ctx.signalId, `Went quiet, no activity for ${ctx.silentMinutes} minutes.`);
    case "full_machine":
      return `Started ${ctx.command} at ${ctx.commandCores} cores while about ${ctx.load1m} threads were running or waiting on ${coreMachine(ctx.cpuCores)}.`;
    case "machine_memory": {
      const idleSuffix = idleMemoryBodySuffix(ctx.idleSessions, ctx.idleHeldGiB);
      switch (ctx.trigger) {
        case "memory_pressure_critical":
          return `macOS memory pressure hit critical with ${ctx.availableGiB} GiB available.${idleSuffix}`;
        case "memory_below_reserve":
          return ctx.belowReserve
            ? `Available memory dropped to ${ctx.availableGiB} GiB, below the ${ctx.reserveGiB} GiB reserve.${idleSuffix}`
            : `Available memory is ${ctx.availableGiB} GiB, leaving no room above the ${ctx.reserveGiB} GiB reserve.${idleSuffix}`;
        case "swap_growing":
          return `Swap grew by ${ctx.swapGrowthMiBPerMin} MiB/min over the last 10 minutes with ${ctx.availableGiB} GiB available.${idleSuffix}`;
        case "swap_high":
          return `Swap reached ${ctx.swapUsedPercent}% of capacity with ${ctx.availableGiB} GiB available.${idleSuffix}`;
      }
    }
    case "file_collision":
      return ctx.fileLabel
        ? `${ctx.sessionCount} active sessions are editing ${ctx.fileLabel} in the same checkout.`
        : `${ctx.sessionCount} active sessions are editing the same file in this checkout.`;
    case "stale_verification":
      return ctx.failureOpen
        ? `Made ${plural(ctx.unverifiedEdits, "unverified edit")} ${openFailuresClause(ctx.openFailures)}.`
        : `Made ${plural(ctx.unverifiedEdits, "edit")} that the last passing ${ctx.checkKind ?? "check"} did not see.`;
    case "session_ended": {
      // Duration + cost are always known at session.end; lines/commits ride git
      // momentum and may lag, so they are appended only when measured (§4 note 2).
      let body = `Wrapped: ${ctx.durationMinutes} min`;
      if (ctx.costUsd != null) body += `, ${dollarsOf(ctx)}$${usd(ctx.costUsd)}`;
      if (typeof ctx.linesAdded === "number") body += `, +${ctx.linesAdded} lines`;
      if (typeof ctx.commits === "number") body += `, ${plural(ctx.commits, "commit")}`;
      return `${body}.`;
    }
    case "daily_cost_cap":
      return `Today's estimated spend hit $${usd(ctx.totalUsd)} across all projects, past your $${usd(ctx.capUsd)} cap.`;
    case "first_error":
      return withPrompt(ctx.signalId, `First snag: ${ctx.tool} just failed.`);
    case "project_spend_share":
      return `Reached ${ctx.sharePercent}% of today's estimated spend ($${usd(ctx.projectUsd)} of $${usd(ctx.totalUsd)}), past your ${ctx.thresholdPercent}% share alert.`;
    case "token_budget":
      return `Used ${ctx.isPartial ? "at least " : ""}${ctx.totalKTokens}k tokens so far, past your ${ctx.budgetKTokens}k token budget.`;
    case "account_quota_high": {
      const base = `${ctx.accountLabel} ${ctx.window} usage reached ${ctx.usedPercent}%, past your ${ctx.thresholdPercent}% alert.`;
      if (
        ctx.siblingLabel &&
        typeof ctx.siblingRemainingPercent === "number" &&
        ctx.siblingWindow
      ) {
        return `${base} Most headroom: ${ctx.siblingLabel} (${ctx.siblingRemainingPercent}% left on ${ctx.siblingWindow}).`;
      }
      return base;
    }
    case "account_quota_reset": {
      const figure = ctx.usedPercent === undefined ? "" : ` and is back at ${ctx.usedPercent}% used`;
      const base = `${ctx.accountLabel} ${ctx.window} window reset${figure}.`;
      if (
        ctx.highSiblingLabel &&
        typeof ctx.highSiblingUsedPercent === "number" &&
        ctx.highSiblingWindow
      ) {
        return `${base} ${ctx.highSiblingLabel} is at ${ctx.highSiblingUsedPercent}% on ${ctx.highSiblingWindow}.`;
      }
      return base;
    }
  }
}

// ---------------------------------------------------------------------------
// Narrative copy — the SAME measured facts, said the way a person says them
// ---------------------------------------------------------------------------

/**
 * A push body and a narrative sentence are not the same sentence.
 *
 * A push is read on a lock screen, at the moment it fires, in a glance. It is
 * rightly telegraphic: "Burning fast, an estimated $0.64/min for the last 24
 * minutes." Splice that into a paragraph and it does not read like English,
 * because it was never prose — it is a headline. That is what "A watch caught
 * seorak 8 minutes ago: burning fast, an estimated $0.64/min" was: two voices
 * jammed together, wrapped in our own internal noun for the machinery.
 *
 * So the catalog carries BOTH voices, off the same measured values. This one is
 * a past-tense clause with the SUBJECT left off, so a surface puts whatever it
 * is talking about in front: "seorak was burning about $0.64 a minute."
 *
 * Past tense on purpose. A narrative is read minutes after the fire, and the
 * claim was true THEN. The present tense a push can honestly use has expired by
 * the time anyone reads this.
 *
 * Nothing is fabricated: every number is the one the evaluator measured and the
 * push body already reported.
 */
export function buildSignalNarrative(ctx: SignalBodyContext): string {
  switch (ctx.signalId) {
    case "cost_spike":
      return `had run up ${dollarsOf(ctx)}$${usd(ctx.costUsd)}, past the $${usd(ctx.capUsd)} cap you set`;
    case "high_burn_rate":
      return ctx.elapsedMinutes > 0
        ? `was burning ${dollarsOf(ctx)}$${usd(ctx.burnRateUsdPerMin)} a minute, and had been for ${ctx.elapsedMinutes} minutes`
        : `was burning ${dollarsOf(ctx)}$${usd(ctx.burnRateUsdPerMin)} a minute`;
    case "long_session":
      return `had been going for ${ctx.elapsedMinutes} minutes`;
    case "stuck_loop":
      return ctx.failing
        ? `looked stuck, with ${ctx.tool} failing ${timesInARow(ctx.count)}`
        : `looked like it was looping, running ${ctx.tool} ${timesInARow(ctx.count)}`;
    case "went_cold":
      return `went quiet, with nothing happening for ${ctx.silentMinutes} minutes`;
    case "full_machine":
      return `started ${ctx.command} at ${ctx.commandCores} cores while about ${ctx.load1m} threads were already running or waiting on ${coreMachine(ctx.cpuCores)}`;
    case "machine_memory": {
      const idleSuffix = idleMemoryNarrativeSuffix(ctx.idleSessions, ctx.idleHeldGiB);
      switch (ctx.trigger) {
        case "memory_pressure_critical":
          return `hit critical macOS memory pressure with ${ctx.availableGiB} GiB available${idleSuffix}`;
        case "memory_below_reserve":
          return ctx.belowReserve
            ? `dropped to ${ctx.availableGiB} GiB available memory, below the ${ctx.reserveGiB} GiB reserve${idleSuffix}`
            : `had ${ctx.availableGiB} GiB available memory, leaving no room above the ${ctx.reserveGiB} GiB reserve${idleSuffix}`;
        case "swap_growing":
          return `grew swap by ${ctx.swapGrowthMiBPerMin} MiB a minute over 10 minutes with ${ctx.availableGiB} GiB available${idleSuffix}`;
        case "swap_high":
          return `reached ${ctx.swapUsedPercent}% swap capacity with ${ctx.availableGiB} GiB available${idleSuffix}`;
      }
    }
    case "file_collision":
      return ctx.fileLabel
        ? `collided on ${ctx.fileLabel}, with ${ctx.sessionCount} active sessions editing it in the same checkout`
        : `collided on a file, with ${ctx.sessionCount} active sessions editing it in this checkout`;
    case "stale_verification":
      return ctx.failureOpen
        ? `made ${plural(ctx.unverifiedEdits, "unverified edit")} ${openFailuresClause(ctx.openFailures)}`
        : `made ${plural(ctx.unverifiedEdits, "edit")} that its last passing ${ctx.checkKind ?? "check"} did not see`;
    case "session_ended": {
      let clause = `wrapped up after ${ctx.durationMinutes} minutes`;
      if (ctx.costUsd != null) clause += `, at ${ctx.isPartial ? "no less than an estimated " : "about "}$${usd(ctx.costUsd)}`;
      if (typeof ctx.linesAdded === "number") clause += `, ${ctx.linesAdded} lines added`;
      if (typeof ctx.commits === "number") clause += `, and ${plural(ctx.commits, "commit")}`;
      return clause;
    }
    case "daily_cost_cap":
      return `crossed the $${usd(ctx.capUsd)} cap you set, at about $${usd(ctx.totalUsd)} so far`;
    case "first_error":
      return `hit its first snag, with ${ctx.tool} failing`;
    case "project_spend_share":
      return `accounted for ${ctx.sharePercent}% of today's estimated spend ($${usd(ctx.projectUsd)} of $${usd(ctx.totalUsd)}), past your ${ctx.thresholdPercent}% share alert`;
    case "token_budget":
      return `used ${ctx.isPartial ? "at least " : ""}${ctx.totalKTokens}k tokens, past your ${ctx.budgetKTokens}k token budget`;
    case "account_quota_high": {
      const base = `reached ${ctx.usedPercent}% on the ${ctx.window} window for ${ctx.accountLabel}, past your ${ctx.thresholdPercent}% alert`;
      if (
        ctx.siblingLabel &&
        typeof ctx.siblingRemainingPercent === "number" &&
        ctx.siblingWindow
      ) {
        return `${base}; ${ctx.siblingLabel} had ${ctx.siblingRemainingPercent}% left on ${ctx.siblingWindow}`;
      }
      return base;
    }
    case "account_quota_reset": {
      const figure = ctx.usedPercent === undefined ? "" : ` back to ${ctx.usedPercent}% used`;
      const base = `reset the ${ctx.window} window for ${ctx.accountLabel}${figure}`;
      if (
        ctx.highSiblingLabel &&
        typeof ctx.highSiblingUsedPercent === "number" &&
        ctx.highSiblingWindow
      ) {
        return `${base} while ${ctx.highSiblingLabel} was at ${ctx.highSiblingUsedPercent}% on ${ctx.highSiblingWindow}`;
      }
      return base;
    }
  }
}

/**
 * Recover the measured values from a FROZEN body.
 *
 * The narrative voice needs the numbers, but a stored fire only kept the push
 * sentence. Re-running the evaluator is not an option: the session has moved on
 * since, so it would report a DIFFERENT claim than the one that actually fired.
 * The only honest source for what a fire claimed is the fire itself.
 *
 * So the numbers are read back out of the sentence that reported them. That is
 * safe only because build and parse sit side by side in this file and are pinned
 * by a round-trip test over every signal: parse(build(ctx)) deep-equals ctx.
 * Edit a body string and the round trip fails until you edit its pattern too.
 *
 * Null when a body does not match its signal's shape — an older fire stored
 * before a copy edit. The caller then quotes the body verbatim, which is honest.
 * Never a guessed number.
 */
export function parseSignalBody(body: string, id: SignalId): SignalBodyContext | null {
  const claim = stripSignalPrompt(body, id);
  const num = (raw: string | undefined): number => Number(String(raw).replace(/,/g, ""));

  switch (id) {
    case "cost_spike": {
      const m = claim.match(
        /^Estimated cost is adding up\. (At least )?\$([\d.]+) so far, past the \$([\d.]+) mark\.$/,
      );
      return m ? { signalId: id, costUsd: num(m[2]), capUsd: num(m[3]), ...partIn(m[1]) } : null;
    }
    case "high_burn_rate": {
      const withElapsed = claim.match(
        /^Burning fast, (at least )?an estimated \$([\d.]+)\/min for the last (\d+) minutes\.$/,
      );
      if (withElapsed) {
        return {
          signalId: id,
          burnRateUsdPerMin: num(withElapsed[2]),
          elapsedMinutes: num(withElapsed[3]),
          ...partIn(withElapsed[1]),
        };
      }
      const bare = claim.match(/^Burning fast, (at least )?an estimated \$([\d.]+)\/min\.$/);
      return bare ? { signalId: id, burnRateUsdPerMin: num(bare[2]), elapsedMinutes: 0, ...partIn(bare[1]) } : null;
    }
    case "long_session": {
      const m = claim.match(/^Running long, (\d+) minutes in\.$/);
      return m ? { signalId: id, elapsedMinutes: num(m[1]) } : null;
    }
    case "stuck_loop": {
      const failing = claim.match(/^Stuck retrying, failed (.+) (?:once|(\d+) times in a row)\.$/);
      if (failing) {
        return { signalId: id, tool: failing[1]!, count: num(failing[2] ?? "1"), failing: true };
      }
      const looping = claim.match(/^Looks like a loop, ran (.+) (?:once|(\d+) times in a row)\.$/);
      return looping
        ? { signalId: id, tool: looping[1]!, count: num(looping[2] ?? "1"), failing: false }
        : null;
    }
    case "went_cold": {
      const m = claim.match(/^Went quiet, no activity for (\d+) minutes\.$/);
      return m ? { signalId: id, silentMinutes: num(m[1]) } : null;
    }
    case "full_machine": {
      const m = claim.match(
        /^Started ([a-z0-9][a-z0-9._:-]{0,47}) at ([\d.]+) cores while about ([\d.]+) threads were running or waiting on an? (\d+)-core machine\.$/,
      );
      return m
        ? {
            signalId: id,
            command: m[1]!,
            commandCores: num(m[2]),
            load1m: num(m[3]),
            cpuCores: num(m[4]),
          }
        : null;
    }
    case "machine_memory": {
      const withIdle = <T extends Extract<SignalBodyContext, { signalId: "machine_memory" }>>(
        base: T,
        sessionsRaw: string | undefined,
        heldRaw: string | undefined,
      ): T => {
        if (sessionsRaw !== undefined && heldRaw !== undefined) {
          return {
            ...base,
            idleSessions: num(sessionsRaw),
            idleHeldGiB: num(heldRaw),
          };
        }
        return base;
      };
      const critical = claim.match(
        /^macOS memory pressure hit critical with ([\d.]+) GiB available\.(?: (\d+) idle sessions? holding ([\d.]+) GiB\.)?$/,
      );
      if (critical) {
        return withIdle(
          {
            signalId: id,
            trigger: "memory_pressure_critical",
            availableGiB: num(critical[1]),
          },
          critical[2],
          critical[3],
        );
      }
      const belowReserve = claim.match(
        /^Available memory dropped to ([\d.]+) GiB, below the ([\d.]+) GiB reserve\.(?: (\d+) idle sessions? holding ([\d.]+) GiB\.)?$/,
      );
      if (belowReserve) {
        return withIdle(
          {
            signalId: id,
            trigger: "memory_below_reserve",
            availableGiB: num(belowReserve[1]),
            reserveGiB: num(belowReserve[2]),
            belowReserve: true,
          },
          belowReserve[3],
          belowReserve[4],
        );
      }
      const noRoomAboveReserve = claim.match(
        /^Available memory is ([\d.]+) GiB, leaving no room above the ([\d.]+) GiB reserve\.(?: (\d+) idle sessions? holding ([\d.]+) GiB\.)?$/,
      );
      if (noRoomAboveReserve) {
        return withIdle(
          {
            signalId: id,
            trigger: "memory_below_reserve",
            availableGiB: num(noRoomAboveReserve[1]),
            reserveGiB: num(noRoomAboveReserve[2]),
            belowReserve: false,
          },
          noRoomAboveReserve[3],
          noRoomAboveReserve[4],
        );
      }
      const swapGrowing = claim.match(
        /^Swap grew by ([\d.]+) MiB\/min over the last 10 minutes with ([\d.]+) GiB available\.(?: (\d+) idle sessions? holding ([\d.]+) GiB\.)?$/,
      );
      if (swapGrowing) {
        return withIdle(
          {
            signalId: id,
            trigger: "swap_growing",
            swapGrowthMiBPerMin: num(swapGrowing[1]),
            availableGiB: num(swapGrowing[2]),
          },
          swapGrowing[3],
          swapGrowing[4],
        );
      }
      const swapHigh = claim.match(
        /^Swap reached ([\d.]+)% of capacity with ([\d.]+) GiB available\.(?: (\d+) idle sessions? holding ([\d.]+) GiB\.)?$/,
      );
      if (swapHigh) {
        return withIdle(
          {
            signalId: id,
            trigger: "swap_high",
            swapUsedPercent: num(swapHigh[1]),
            availableGiB: num(swapHigh[2]),
          },
          swapHigh[3],
          swapHigh[4],
        );
      }
      return null;
    }
    case "file_collision": {
      const unlabeled = claim.match(
        /^(\d+) active sessions are editing the same file in this checkout\.$/,
      );
      if (unlabeled) {
        return { signalId: id, sessionCount: num(unlabeled[1]) };
      }
      const labeled = claim.match(
        /^(\d+) active sessions are editing ([^\s/\\].*?) in the same checkout\.$/,
      );
      return labeled
        ? {
            signalId: id,
            sessionCount: num(labeled[1]),
            fileLabel: labeled[2]!,
          }
        : null;
    }
    case "stale_verification": {
      const unseen = claim.match(
        /^Made (\d+) edits? that the last passing (check|test|build|typecheck|lint) did not see\.$/,
      );
      // An older worker told the same edits as "after the last passing test".
      const m = claim.match(
        /^Made (\d+) unverified edits? (?:and left a failed (check|(?:(?:test|build|typecheck|lint)(?:, | and ))*(?:test|build|typecheck|lint)) open|after the last passing (check|test|build|typecheck|lint))\.$/,
      );
      const found = unseen ?? m;
      if (!found) return null;
      const ctx = { signalId: id, unverifiedEdits: num(found[1]) };
      if (m?.[2] === "check") return { ...ctx, failureOpen: true };
      if (m?.[2] !== undefined) {
        const openFailures = m[2].split(/, | and /) as VerificationCheckKind[];
        return { ...ctx, failureOpen: true, openFailures };
      }
      const checkKind = unseen ? unseen[2] : m?.[3];
      return checkKind === "check" ? ctx : { ...ctx, checkKind: checkKind as VerificationCheckKind };
    }
    case "session_ended": {
      const m = claim.match(
        /^Wrapped: (\d+) min(?:, (?:about|(at least an estimated)) \$([\d.]+))?(?:, \+(\d+) lines)?(?:, (\d+) commits?)?\.$/,
      );
      if (!m) return null;
      const ctx: SignalBodyContext = {
        signalId: id,
        durationMinutes: num(m[1]),
        costUsd: m[3] === undefined ? null : num(m[3]),
        ...partIn(m[2]),
      };
      if (m[4] !== undefined) ctx.linesAdded = num(m[4]);
      if (m[5] !== undefined) ctx.commits = num(m[5]);
      return ctx;
    }
    case "daily_cost_cap": {
      const m = claim.match(
        /^Today's estimated spend hit \$([\d.]+) across all projects, past your \$([\d.]+) cap\.$/,
      );
      return m ? { signalId: id, totalUsd: num(m[1]), capUsd: num(m[2]) } : null;
    }
    case "first_error": {
      const m = claim.match(/^First snag: (.+) just failed\.$/);
      return m ? { signalId: id, tool: m[1]! } : null;
    }
    case "project_spend_share": {
      const m = claim.match(
        /^Reached (\d+)% of today's estimated spend \(\$([\d.]+) of \$([\d.]+)\), past your (\d+)% share alert\.$/,
      );
      return m
        ? {
            signalId: id,
            sharePercent: num(m[1]),
            projectUsd: num(m[2]),
            totalUsd: num(m[3]),
            thresholdPercent: num(m[4]),
          }
        : null;
    }
    case "token_budget": {
      const m = claim.match(
        /^Used (at least )?(\d+)k tokens so far, past your (\d+)k token budget\.$/,
      );
      return m
        ? {
            signalId: id,
            totalKTokens: num(m[2]),
            budgetKTokens: num(m[3]),
            ...partIn(m[1]),
          }
        : null;
    }
    case "account_quota_high": {
      const m = claim.match(
        /^(.+) (5h|7d) usage reached ([\d.]+)%, past your ([\d.]+)% alert\.(?: Most headroom: (.+) \(([\d.]+)% left on (5h|7d)\)\.)?$/,
      );
      if (!m) return null;
      const ctx: SignalBodyContext = {
        signalId: id,
        accountLabel: m[1]!,
        window: m[2] as "5h" | "7d",
        usedPercent: num(m[3]),
        thresholdPercent: num(m[4]),
      };
      if (m[5] !== undefined && m[6] !== undefined && m[7] !== undefined) {
        ctx.siblingLabel = m[5];
        ctx.siblingRemainingPercent = num(m[6]);
        ctx.siblingWindow = m[7] as "5h" | "7d";
      }
      return ctx;
    }
    case "account_quota_reset": {
      const m = claim.match(
        /^(.+) (5h|7d) window reset(?: and is back at ([\d.]+)% used)?\.(?: (.+) is at ([\d.]+)% on (5h|7d)\.)?$/,
      );
      if (!m) return null;
      const ctx: SignalBodyContext = {
        signalId: id,
        accountLabel: m[1]!,
        window: m[2] as "5h" | "7d",
        ...(m[3] === undefined ? {} : { usedPercent: num(m[3]) }),
      };
      if (m[4] !== undefined && m[5] !== undefined && m[6] !== undefined) {
        ctx.highSiblingLabel = m[4];
        ctx.highSiblingUsedPercent = num(m[5]);
        ctx.highSiblingWindow = m[6] as "5h" | "7d";
      }
      return ctx;
    }
  }
}
