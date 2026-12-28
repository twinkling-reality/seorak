/**
 * Publish-safe multi-account profile and local quota status contracts.
 *
 * Strict credential privacy: these shapes never carry OAuth tokens, refresh
 * tokens, API keys, or raw provider emails. Only opaque salted `accountRef`
 * identifiers may cross event/private-API boundaries; local labels and local
 * profile paths stay strictly on the loopback plane.
 */
import type { IsoTimestamp } from "./primitives.ts";

/**
 * Opaque machine-salted account reference (`acct_` + 32 lowercase hex chars).
 * Non-reversible and never derived from or containing credentials or emails.
 */
export const ACCOUNT_REF_PATTERN = /^acct_[0-9a-f]{32}$/;
export type AccountRef = string;

export const ACCOUNT_PROFILE_AGENTS = [
  "claude-code",
  "codex",
  "gemini-cli",
  "cursor",
  "antigravity",
  "opencode",
] as const;
export type AccountProfileAgent = (typeof ACCOUNT_PROFILE_AGENTS)[number];

/**
 * Per-agent multi-account observation and quota capability matrix.
 * Single source of truth consumed by collector and Dashboard so honest-empty
 * rows never fabricate percentages or token counts for agents without them.
 */
export interface AccountQuotaCapability {
  usageWindow: "count" | "ratio" | "both" | "none";
  supportsOptInQuotaPolling: boolean;
  supportsPassiveQuota: boolean;
  supportsHooks: boolean;
  hasTokens: boolean;
  supportsMultiProfileLaunch: boolean;
}

export const ACCOUNT_QUOTA_CAPABILITIES: Readonly<
  Record<AccountProfileAgent, AccountQuotaCapability>
> = {
  "claude-code": {
    usageWindow: "both",
    supportsOptInQuotaPolling: true,
    supportsPassiveQuota: false,
    supportsHooks: true,
    hasTokens: true,
    supportsMultiProfileLaunch: true,
  },
  codex: {
    usageWindow: "ratio",
    supportsOptInQuotaPolling: false,
    supportsPassiveQuota: true,
    supportsHooks: false,
    hasTokens: true,
    supportsMultiProfileLaunch: true,
  },
  antigravity: {
    usageWindow: "count",
    supportsOptInQuotaPolling: false,
    supportsPassiveQuota: false,
    supportsHooks: false,
    hasTokens: true,
    supportsMultiProfileLaunch: false,
  },
  "gemini-cli": {
    usageWindow: "count",
    supportsOptInQuotaPolling: false,
    supportsPassiveQuota: false,
    supportsHooks: true,
    hasTokens: true,
    supportsMultiProfileLaunch: true,
  },
  cursor: {
    usageWindow: "none",
    supportsOptInQuotaPolling: false,
    supportsPassiveQuota: false,
    supportsHooks: true,
    hasTokens: false,
    supportsMultiProfileLaunch: false,
  },
  opencode: {
    usageWindow: "count",
    supportsOptInQuotaPolling: false,
    supportsPassiveQuota: false,
    supportsHooks: false,
    hasTokens: true,
    supportsMultiProfileLaunch: false,
  },
};

export const ACCOUNT_QUOTA_ERROR_CODES = [
  "polling_disabled",
  "keychain_denied",
  "no_credentials",
  "token_expired",
  "http_401",
  "http_403",
  "rate_limited",
  "network_error",
  "parse_error",
  "http_error",
] as const;
export type AccountQuotaErrorCode = (typeof ACCOUNT_QUOTA_ERROR_CODES)[number];

export const ACCOUNT_HOOK_STATUSES = [
  "bound",
  "partial",
  "missing",
  "not-applicable",
] as const;
export type AccountHookStatus = (typeof ACCOUNT_HOOK_STATUSES)[number];

export const ACCOUNT_QUOTA_POLL_STATUSES = [
  "disabled",
  "ok",
  "unavailable",
  "rate-limited",
  "reauth-required",
  "error",
] as const;
export type AccountQuotaPollStatus = (typeof ACCOUNT_QUOTA_POLL_STATUSES)[number];

export const ACCOUNT_QUOTA_WINDOWS = ["rolling-5h", "weekly"] as const;
export type AccountQuotaWindowKind = (typeof ACCOUNT_QUOTA_WINDOWS)[number];

export const ACCOUNT_DISCOVERY_SOURCES = [
  "default-dir",
  "sibling-dir",
  "shell-rc",
  "codex-extra-dir",
] as const;
export type AccountDiscoverySource = (typeof ACCOUNT_DISCOVERY_SOURCES)[number];

export const ACCOUNT_LABEL_MAX_LENGTH = 64;

export const ACCOUNT_QUOTA_POLL_DEFAULTS = {
  /** Minimum interval between active-profile usage polls (5 minutes). */
  activeIntervalMs: 5 * 60_000,
  /** Minimum interval between idle-profile usage polls (15 minutes). */
  idleIntervalMs: 15 * 60_000,
  /** Absolute floor enforced even on manual refresh (2 minutes). */
  minRefreshFloorMs: 2 * 60_000,
  /** Stagger gap between consecutive profile probes to avoid bursts (1.5 seconds). */
  staggerMs: 1_500,
  /** Backoff steps in ms after HTTP 429 or 5xx responses (5m, 15m, 30m, 60m). */
  backoffStepsMs: [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as readonly number[],
} as const;

export interface AccountQuotaWindowReading {
  window: AccountQuotaWindowKind;
  usedPercent: number;
  remainingUpperBoundPercent: number;
  resetsAt: IsoTimestamp;
  observedAt: IsoTimestamp;
  freshness: "fresh" | "stale";
  source: "provider-reported";
}

export interface LocalAccountProfileStatus {
  accountRef: AccountRef;
  agent: AccountProfileAgent;
  label: string;
  /** Local-only profile directory path; never synced or returned on /api/v1. */
  configDir: string;
  /**
   * Transient loopback-only human identity hint (e.g. local displayName and/or
   * masked handle like "Alex (al***x@example.com)"). Computed in memory only,
   * never persisted, logged, emitted, returned over /api/v1, or synced.
   */
  accountHint?: string | null;
  /** Tell-only copyable launch command prefix (ADR 008), or null when not applicable. */
  launchCommand: string | null;
  isDefault: boolean;
  hookStatus: AccountHookStatus;
  hooksBound: number;
  hooksExpected: number;
  quotaPollingEnabled: boolean;
  quotaPollStatus: AccountQuotaPollStatus;
  quotaPollError: string | null;
  /** Local-only actionable diagnostic message (never contains tokens, keys, or emails). */
  quotaPollDiagnostic?: string | null;
  lastPolledAt: IsoTimestamp | null;
  nextPollAfter: IsoTimestamp | null;
  activeSessionCount: number;
  /** Passive trailing captured counts for this profile (lower bound when ratio is absent). */
  captured5hTokens: number;
  captured7dTokens: number;
  captured5hCostUsd: number | null;
  captured7dCostUsd: number | null;
  windows: {
    rolling5h: AccountQuotaWindowReading | null;
    weekly: AccountQuotaWindowReading | null;
  };
  /** Optional local-only monthly plan price in USD (never synced or returned on /api/v1). */
  monthlyCostUsd?: number | null;
  /** Highest observed weekly usedPercent over the trailing 7 days, or null if unobserved. */
  weeklyPeakUsedPercent?: number | null;
  /** Count of distinct (window, resetsAt) quota windows hitting >= 95% in the trailing 7 days. */
  capHitCount7d?: number;
  lastActivityAt: IsoTimestamp | null;
  addedAt: IsoTimestamp;
}

/** Trailing 7-day multi-account subscription utilization and limit-switch summary (local only). */
export interface LocalAccountsEfficiencySummary {
  /** Sum of local user-entered monthly plan costs across connected profiles, or null when unset. */
  totalMonthlyPlanUsd: number | null;
  /** Number of connected profiles with a local monthly plan cost entered. */
  pricedProfileCount: number;
  /** Connected profiles with observed weekly quota readings peaking below 30% in the last 7d. */
  underutilizedProfileCount: number;
  /** Distinct (account, window, resetsAt) windows crossing >= 95% in the last 7d. */
  capHitCount7d: number;
  /** Same-repo switches to a different account within 15m while the prior account was >= 90% used. */
  midTaskSwitchCount7d: number;
}

/** Tell-only headroom hint per ADR 008: suggests where capacity is highest without switching sessions. */
export interface LocalAccountHeadroomHint {
  accountRef: AccountRef;
  agent: AccountProfileAgent;
  label: string;
  launchCommand: string | null;
  limitingWindow: AccountQuotaWindowKind;
  remainingUpperBoundPercent: number;
  usedPercent: number;
  resetsAt: IsoTimestamp;
  observedAt: IsoTimestamp;
}

export interface DiscoveredAccountCandidate {
  accountRef: AccountRef;
  agent: AccountProfileAgent;
  suggestedLabel: string;
  configDir: string;
  /** Transient loopback-only displayName / masked handle hint, never persisted or synced. */
  accountHint?: string | null;
  launchCommand: string | null;
  source: AccountDiscoverySource;
  alreadyConnected: boolean;
  hookStatus: AccountHookStatus;
  hasCredentialsFile: boolean;
}

export interface LocalAccountsSnapshot {
  generatedAt: IsoTimestamp;
  quotaPollingAvailable: boolean;
  accounts: LocalAccountProfileStatus[];
  mostHeadroom: LocalAccountHeadroomHint | null;
  /** Per-agent tell-only headroom hints (ADR 008), never blending quotas across providers. */
  mostHeadroomByAgent?: LocalAccountHeadroomHint[];
  efficiency7d?: LocalAccountsEfficiencySummary;
  unidentifiedWindows: Array<{
    agent: string;
    reading: AccountQuotaWindowReading;
  }>;
}

export interface LocalAccountDiscoveryResult {
  discoveredAt: IsoTimestamp;
  candidates: DiscoveredAccountCandidate[];
}
