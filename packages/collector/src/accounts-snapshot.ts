/**
 * Builds the loopback-only `LocalAccountsSnapshot` combining:
 *   - connected profiles from `~/.seorak/accounts.json`
 *   - opt-in poll timing/status cache from `~/.seorak/account-quota-cache.json`
 *   - live per-account `agent.quota` windows + passive 5h/7d session/token counts
 *     from `history.sqlite`
 *
 * Also computes the tell-only `mostHeadroom` hint (ADR 008): Seorak tells the
 * developer which connected account currently has the most remaining capacity
 * and offers a copyable launch command, without ever switching or killing a session.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import {
  ACCOUNT_PROFILE_AGENTS,
  ACCOUNT_QUOTA_CAPABILITIES,
  ACCOUNT_REF_PATTERN,
  hasProviderUsageRatio,
  resolveCapabilities,
  type AccountProfileAgent,
  type AccountQuotaPollStatus,
  type AccountQuotaWindowKind,
  type AccountQuotaWindowReading,
  type AccountRef,
  type LocalAccountHeadroomHint,
  type LocalAccountProfileStatus,
  type LocalAccountsEfficiencySummary,
  type LocalAccountsSnapshot,
  type WithUsageCounting,
} from "@seorak/types";
import {
  formatAccountQuotaDiagnostic,
  readAccountQuotaCache,
  type AccountQuotaCacheEntry,
} from "./account-quota-probe.ts";
import {
  buildLaunchCommand,
  canonicalizeConfigDir,
  defaultConfigDirForAgent,
  readAccountProfiles,
  readTransientLocalAccountIdentity,
  type StoredAccountProfile,
} from "./accounts-registry.ts";
import { inspectProfileHooks, rememberedClaudeCodeVersion } from "./install.ts";
import { resetInstant } from "./json-guards.ts";
import {
  readLocalAccountActivityIn,
  type LocalAccountActivity,
} from "./local-readings/account-activity.ts";
import {
  quotaWindowsOf,
  readQuotaRowsOn,
  readUsageLimitsOn,
  usageLimitsOf,
  type QuotaRows,
  type UsageLimitReading,
} from "./local-readings/quota.ts";
import { FRESHNESS_MS } from "./local-readings/time.ts";
import { openLocalHistory } from "./local-store.ts";
import { collectorDir, localHistoryDatabasePath } from "./paths.ts";

const DAY_MS = 24 * 60 * 60 * 1_000;
const CAP_HIT_THRESHOLD_PCT = 95;
const HIGH_PRESSURE_SWITCH_PCT = 90;
const MID_TASK_SWITCH_GAP_MS = 15 * 60_000;
const UNDERUTILIZED_WEEKLY_PEAK_PCT = 30;

interface QuotaTelemetry7d {
  weeklyPeakByRef: Map<AccountRef, number>;
  capHitsByRef: Map<AccountRef, number>;
  totalCapHits: number;
  highPressureByRef: Map<AccountRef, Array<{ observedAtMs: number; resetsAtMs: number }>>;
}

function reduceQuotaTelemetry7d(
  rows: QuotaRows["read"],
  connectedRefs: ReadonlySet<AccountRef>,
): QuotaTelemetry7d {
  const weeklyPeakByRef = new Map<AccountRef, number>();
  const capHitKeysByRef = new Map<AccountRef, Set<string>>();
  const allCapHitKeys = new Set<string>();
  const highPressureByRef = new Map<
    AccountRef,
    Array<{ observedAtMs: number; resetsAtMs: number }>
  >();

  for (const row of rows) {
    const observedAtMs = Date.parse(row.at);
    if (!Number.isFinite(observedAtMs)) continue;
    const parsed = quotaWindowsOf(row.payload_json);
    if (!parsed) continue;
    if (!hasProviderUsageRatio(resolveCapabilities(parsed.tool))) continue;
    const ref = parsed.accountRef;

    for (const quota of parsed.windows) {
      const window: AccountQuotaWindowKind | null =
        quota.windowMinutes === 300
          ? "rolling-5h"
          : quota.windowMinutes === 10080
            ? "weekly"
            : null;
      if (!window) continue;
      const resetsAtMs = Date.parse(quota.resetsAt);
      if (!Number.isFinite(resetsAtMs)) continue;

      if (ref && connectedRefs.has(ref)) {
        if (window === "weekly") {
          const prevPeak = weeklyPeakByRef.get(ref);
          if (prevPeak === undefined || quota.usedPercent > prevPeak) {
            weeklyPeakByRef.set(ref, Math.round(quota.usedPercent * 10) / 10);
          }
        }
        if (quota.usedPercent >= HIGH_PRESSURE_SWITCH_PCT) {
          const list = highPressureByRef.get(ref) ?? [];
          list.push({ observedAtMs, resetsAtMs });
          highPressureByRef.set(ref, list);
        }
      }

      if (quota.usedPercent >= CAP_HIT_THRESHOLD_PCT) {
        // An older version stored the seconds of a reset, so by the text one window would be two.
        const resetsAt = resetInstant(resetsAtMs) ?? quota.resetsAt;
        const capKey = `${parsed.tool}\0${ref ?? ""}\0${window}\0${resetsAt}`;
        allCapHitKeys.add(capKey);
        if (ref && connectedRefs.has(ref)) {
          const perRef = capHitKeysByRef.get(ref) ?? new Set<string>();
          perRef.add(`${window}\0${resetsAt}`);
          capHitKeysByRef.set(ref, perRef);
        }
      }
    }
  }

  const capHitsByRef = new Map<AccountRef, number>();
  for (const [ref, keys] of capHitKeysByRef.entries()) {
    capHitsByRef.set(ref, keys.size);
  }

  return {
    weeklyPeakByRef,
    capHitsByRef,
    totalCapHits: allCapHitKeys.size,
    highPressureByRef,
  };
}

function accountWasHighPressureAt(
  intervals: ReadonlyArray<{ observedAtMs: number; resetsAtMs: number }> | undefined,
  atMs: number,
): boolean {
  if (!intervals || intervals.length === 0) return false;
  for (const span of intervals) {
    if (span.observedAtMs <= atMs && span.resetsAtMs > atMs) return true;
  }
  return false;
}

/**
 * Count passive mid-task account switches over the trailing 7 days: a new session
 * opening in the same repo on a different account within 15 minutes while the
 * prior account was at >= 90% utilization on a live window.
 */
function readMidTaskSwitchCount7dIn(
  database: DatabaseSync,
  nowMs: number,
  highPressureByRef: ReadonlyMap<
    AccountRef,
    Array<{ observedAtMs: number; resetsAtMs: number }>
  >,
): number {
  if (highPressureByRef.size === 0) return 0;
  const sinceIso = new Date(nowMs - 7 * DAY_MS).toISOString();
  const rows = database
    .prepare(
      `SELECT s.repo_id, s.started_at, s.last_event_at, s.ended_at, a.account_ref
         FROM local_session s
         JOIN local_session_account a ON a.session_id = s.session_id
        WHERE s.started_at >= ?
          AND s.repo_id != ''
          AND a.account_ref IS NOT NULL
        ORDER BY s.repo_id ASC, s.started_at ASC
        LIMIT 2000`,
    )
    .all(sinceIso) as Array<{
    repo_id?: unknown;
    started_at?: unknown;
    last_event_at?: unknown;
    ended_at?: unknown;
    account_ref?: unknown;
  }>;

  let switches = 0;
  let prevRepo = "";
  let prevRef: AccountRef | null = null;
  let prevStartedMs = 0;
  let prevActiveMs = 0;

  for (const row of rows) {
    if (
      typeof row.repo_id !== "string" ||
      typeof row.started_at !== "string" ||
      typeof row.account_ref !== "string" ||
      !ACCOUNT_REF_PATTERN.test(row.account_ref)
    ) {
      continue;
    }
    const startedMs = Date.parse(row.started_at);
    if (!Number.isFinite(startedMs)) continue;
    const endOrLastStr =
      typeof row.ended_at === "string"
        ? row.ended_at
        : typeof row.last_event_at === "string"
          ? row.last_event_at
          : row.started_at;
    const activeMs = Date.parse(endOrLastStr);
    const ref = row.account_ref as AccountRef;

    if (
      row.repo_id === prevRepo &&
      prevRef !== null &&
      prevRef !== ref &&
      startedMs >= prevStartedMs &&
      startedMs - prevActiveMs <= MID_TASK_SWITCH_GAP_MS &&
      accountWasHighPressureAt(highPressureByRef.get(prevRef), startedMs)
    ) {
      switches += 1;
    }

    prevRepo = row.repo_id;
    prevRef = ref;
    prevStartedMs = startedMs;
    prevActiveMs = Number.isFinite(activeMs) ? activeMs : startedMs;
  }

  return switches;
}

export interface LiveAccountQuotaRow {
  agent: string;
  accountRef: AccountRef | null;
  window: AccountQuotaWindowKind;
  usedPercent: number;
  remainingUpperBoundPercent: number;
  resetsAt: string;
  observedAt: string;
  freshness: "fresh" | "stale";
}

/** A live limit as the accounts page and the notifications show it, to a tenth. */
function toLiveAccountQuotaRow(reading: UsageLimitReading, nowMs: number): LiveAccountQuotaRow {
  const usedPercent = Math.round(reading.quota.usedPercent * 10) / 10;
  return {
    agent: reading.agent,
    accountRef: reading.accountRef,
    window: reading.window,
    usedPercent,
    remainingUpperBoundPercent: Math.max(0, Math.round((100 - usedPercent) * 10) / 10),
    resetsAt: reading.quota.resetsAt,
    observedAt: reading.at,
    freshness: Date.parse(reading.at) + FRESHNESS_MS > nowMs ? "fresh" : "stale",
  };
}

function toWindowReading(row: LiveAccountQuotaRow): AccountQuotaWindowReading {
  return {
    window: row.window,
    usedPercent: row.usedPercent,
    remainingUpperBoundPercent: row.remainingUpperBoundPercent,
    resetsAt: row.resetsAt,
    observedAt: row.observedAt,
    freshness: row.freshness,
    source: "provider-reported",
  };
}

function resolvePollStatus(
  profile: StoredAccountProfile,
  cacheEntry: AccountQuotaCacheEntry | undefined,
  hasLiveWindow: boolean,
): { status: AccountQuotaPollStatus; error: string | null } {
  if (!ACCOUNT_QUOTA_CAPABILITIES[profile.agent].supportsOptInQuotaPolling) {
    return {
      status: hasLiveWindow ? "ok" : "unavailable",
      error: null,
    };
  }
  if (!profile.quotaPollingEnabled) {
    return {
      status: hasLiveWindow ? "ok" : "disabled",
      error: hasLiveWindow ? null : "polling_disabled",
    };
  }
  if (!cacheEntry) {
    return {
      status: hasLiveWindow ? "ok" : "unavailable",
      error: null,
    };
  }
  return {
    status: cacheEntry.lastStatus,
    error: cacheEntry.lastErrorCode,
  };
}

/**
 * Compute the tell-only `mostHeadroom` hint (ADR 008).
 * Ranks connected accounts that carry at least one live provider-reported window
 * by their limiting window's remaining upper bound (highest remaining wins).
 */
export function selectMostHeadroomAccount(
  accounts: readonly LocalAccountProfileStatus[],
): LocalAccountHeadroomHint | null {
  interface Candidate {
    account: LocalAccountProfileStatus;
    limiting: AccountQuotaWindowReading;
    fiveHourUsed: number;
  }
  const ranked: Candidate[] = [];
  for (const account of accounts) {
    const liveWindows = [account.windows.rolling5h, account.windows.weekly].filter(
      (win): win is AccountQuotaWindowReading => win !== null,
    );
    if (liveWindows.length === 0) continue;
    // Limiting window is the tightest ceiling (highest usedPercent / lowest remaining).
    liveWindows.sort((a, b) => b.usedPercent - a.usedPercent);
    const limiting = liveWindows[0];
    if (!limiting) continue;
    ranked.push({
      account,
      limiting,
      fiveHourUsed: account.windows.rolling5h?.usedPercent ?? limiting.usedPercent,
    });
  }
  if (ranked.length === 0) return null;

  ranked.sort((a, b) => {
    if (b.limiting.remainingUpperBoundPercent !== a.limiting.remainingUpperBoundPercent) {
      return b.limiting.remainingUpperBoundPercent - a.limiting.remainingUpperBoundPercent;
    }
    if (a.fiveHourUsed !== b.fiveHourUsed) {
      return a.fiveHourUsed - b.fiveHourUsed;
    }
    if (a.account.activeSessionCount !== b.account.activeSessionCount) {
      return a.account.activeSessionCount - b.account.activeSessionCount;
    }
    return a.account.label.localeCompare(b.account.label);
  });

  const best = ranked[0];
  if (!best) return null;
  return {
    accountRef: best.account.accountRef,
    agent: best.account.agent,
    label: best.account.label,
    launchCommand: best.account.launchCommand,
    limitingWindow: best.limiting.window,
    remainingUpperBoundPercent: best.limiting.remainingUpperBoundPercent,
    usedPercent: best.limiting.usedPercent,
    resetsAt: best.limiting.resetsAt,
    observedAt: best.limiting.observedAt,
  };
}

export function readLiveAccountQuotaWindowsIn(
  database: DatabaseSync,
  nowMs: number = Date.now(),
): LiveAccountQuotaRow[] {
  return readUsageLimitsOn(database, nowMs).live.map((reading) => toLiveAccountQuotaRow(reading, nowMs));
}

/**
 * Compute per-agent tell-only headroom hints (ADR 008) so quotas from
 * different providers (e.g. Claude Code vs Codex) are never blended into one
 * cross-provider comparison.
 */
export function selectMostHeadroomByAgent(
  accounts: readonly LocalAccountProfileStatus[],
): LocalAccountHeadroomHint[] {
  const byAgent = new Map<AccountProfileAgent, LocalAccountProfileStatus[]>();
  for (const account of accounts) {
    const list = byAgent.get(account.agent) ?? [];
    list.push(account);
    byAgent.set(account.agent, list);
  }
  const hints: LocalAccountHeadroomHint[] = [];
  for (const agent of ACCOUNT_PROFILE_AGENTS) {
    const group = byAgent.get(agent);
    if (!group || group.length === 0) continue;
    const best = selectMostHeadroomAccount(group);
    if (best) hints.push(best);
  }
  return hints;
}

/** The snapshot, where each account says what was left out of its captured usage. */
export type AccountsSnapshot = LocalAccountsSnapshot & {
  accounts: Array<WithUsageCounting<LocalAccountProfileStatus>>;
};

/** Build the complete local accounts status snapshot for loopback Dashboard & CLI. */
export function buildLocalAccountsSnapshot(options: {
  directory?: string;
  homeDir?: string;
  now?: Date;
} = {}): AccountsSnapshot {
  const dir = options.directory ?? collectorDir();
  const home = options.homeDir ?? homedir();
  const now = options.now ?? new Date();
  const nowMs = now.getTime();

  const profiles = readAccountProfiles(dir);
  const pollCache = readAccountQuotaCache(dir);
  const connectedRefs = new Set(profiles.map((profile) => profile.accountRef));

  let activityMap = new Map<AccountRef, LocalAccountActivity>();
  let liveQuotaRows: LiveAccountQuotaRow[] = [];
  let telemetry7d: QuotaTelemetry7d = {
    weeklyPeakByRef: new Map(),
    capHitsByRef: new Map(),
    totalCapHits: 0,
    highPressureByRef: new Map(),
  };
  let midTaskSwitchCount7d = 0;

  if (existsSync(localHistoryDatabasePath(dir))) {
    const db = openLocalHistory(dir);
    try {
      db.exec("BEGIN DEFERRED");
      try {
        activityMap = readLocalAccountActivityIn(db, nowMs);
        const quotaRows7d = readQuotaRowsOn(db, nowMs);
        liveQuotaRows = usageLimitsOf(quotaRows7d, nowMs).live.map((reading) =>
          toLiveAccountQuotaRow(reading, nowMs),
        );
        telemetry7d = reduceQuotaTelemetry7d(quotaRows7d.read, connectedRefs);
        midTaskSwitchCount7d = readMidTaskSwitchCount7dIn(
          db,
          nowMs,
          telemetry7d.highPressureByRef,
        );
      } finally {
        db.exec("COMMIT");
      }
    } finally {
      db.close();
    }
  }

  const windowsByRef = new Map<
    AccountRef,
    { rolling5h: AccountQuotaWindowReading | null; weekly: AccountQuotaWindowReading | null }
  >();
  const unidentifiedWindows: LocalAccountsSnapshot["unidentifiedWindows"] = [];

  for (const row of liveQuotaRows) {
    const reading = toWindowReading(row);
    if (row.accountRef && connectedRefs.has(row.accountRef)) {
      const bucket = windowsByRef.get(row.accountRef) ?? {
        rolling5h: null,
        weekly: null,
      };
      if (row.window === "rolling-5h") bucket.rolling5h = reading;
      else bucket.weekly = reading;
      windowsByRef.set(row.accountRef, bucket);
    } else {
      unidentifiedWindows.push({
        agent: row.agent,
        reading,
      });
    }
  }

  const accounts = profiles.map((profile): WithUsageCounting<LocalAccountProfileStatus> => {
    const activity = activityMap.get(profile.accountRef);
    const windows = windowsByRef.get(profile.accountRef) ?? {
      rolling5h: null,
      weekly: null,
    };
    const hookHealth = inspectProfileHooks(profile.agent, profile.configDir, (settingsPath) =>
      rememberedClaudeCodeVersion(settingsPath, nowMs),
    );
    const cacheEntry = pollCache[profile.accountRef];
    const hasLiveWindow = windows.rolling5h !== null || windows.weekly !== null;
    const poll = resolvePollStatus(profile, cacheEntry, hasLiveWindow);
    let isDefault = false;
    try {
      const canonicalDefault = canonicalizeConfigDir(
        defaultConfigDirForAgent(profile.agent, home),
        home,
      );
      isDefault = profile.configDir === canonicalDefault;
    } catch {
      isDefault = false;
    }

    const launchCommand = buildLaunchCommand(profile.agent, profile.configDir, home);
    const transientIdentity = readTransientLocalAccountIdentity(
      profile.agent,
      profile.configDir,
      home,
    );
    const quotaPollDiagnostic = formatAccountQuotaDiagnostic({
      agent: profile.agent,
      quotaPollingEnabled: profile.quotaPollingEnabled,
      quotaPollStatus: poll.status,
      quotaPollError: poll.error,
      launchCommand,
    });

    return {
      accountRef: profile.accountRef,
      agent: profile.agent,
      label: profile.label,
      configDir: profile.configDir,
      ...(transientIdentity.accountHint !== null
        ? { accountHint: transientIdentity.accountHint }
        : {}),
      launchCommand,
      isDefault,
      hookStatus: hookHealth.hookStatus,
      hooksBound: hookHealth.hooksBound,
      hooksExpected: hookHealth.hooksExpected,
      quotaPollingEnabled: profile.quotaPollingEnabled,
      quotaPollStatus: poll.status,
      quotaPollError: poll.error,
      quotaPollDiagnostic,
      lastPolledAt: cacheEntry?.lastPolledAt ?? null,
      nextPollAfter: cacheEntry?.nextAllowedPollAt ?? null,
      activeSessionCount: activity?.activeSessionCount ?? 0,
      captured5hTokens: activity?.tokens5h ?? 0,
      captured7dTokens: activity?.tokens7d ?? 0,
      captured5hCostUsd:
        activity && activity.tokens5h > 0
          ? Math.round(activity.estimatedCostUsd5h * 100) / 100
          : null,
      captured7dCostUsd:
        activity && activity.tokens7d > 0
          ? Math.round(activity.estimatedCostUsd7d * 100) / 100
          : null,
      windows,
      monthlyCostUsd: profile.monthlyCostUsd ?? null,
      weeklyPeakUsedPercent:
        telemetry7d.weeklyPeakByRef.get(profile.accountRef) ??
        windows.weekly?.usedPercent ??
        null,
      capHitCount7d: telemetry7d.capHitsByRef.get(profile.accountRef) ?? 0,
      lastActivityAt: activity?.lastActivityAt ?? null,
      addedAt: profile.addedAt,
      ...activity?.leftOut.field(),
    };
  });

  let pricedProfileCount = 0;
  let totalMonthlyPlan = 0;
  let underutilizedProfileCount = 0;
  for (const account of accounts) {
    if (typeof account.monthlyCostUsd === "number" && Number.isFinite(account.monthlyCostUsd)) {
      pricedProfileCount += 1;
      totalMonthlyPlan += account.monthlyCostUsd;
    }
    if (
      typeof account.weeklyPeakUsedPercent === "number" &&
      account.weeklyPeakUsedPercent < UNDERUTILIZED_WEEKLY_PEAK_PCT
    ) {
      underutilizedProfileCount += 1;
    }
  }

  const efficiency7d: LocalAccountsEfficiencySummary = {
    totalMonthlyPlanUsd:
      pricedProfileCount > 0 ? Math.round(totalMonthlyPlan * 100) / 100 : null,
    pricedProfileCount,
    underutilizedProfileCount,
    capHitCount7d: telemetry7d.totalCapHits,
    midTaskSwitchCount7d,
  };

  const mostHeadroomByAgent = selectMostHeadroomByAgent(accounts);

  return {
    generatedAt: now.toISOString(),
    quotaPollingAvailable: true,
    accounts,
    mostHeadroom: selectMostHeadroomAccount(accounts),
    mostHeadroomByAgent,
    efficiency7d,
    unidentifiedWindows,
  };
}
