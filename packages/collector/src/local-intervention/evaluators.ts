import {
  DEFAULT_THRESHOLDS,
  MACHINE_COMMAND_DESCRIPTOR_PATTERN,
  NON_REPO_PROJECT_ID,
  VERIFICATION_CHECK_KINDS,
  alertTimeZone,
  buildSignalBody,
  coerceCalendarSettings,
  coerceNotificationSettings,
  coerceProjectMerges,
  getSignalMeta,
  partOfCost,
  partOfTokens,
  sessionHasActivity,
  settingsOfMergedProjects,
  type ActiveFileCollision,
  type Intervention,
  type InterventionThresholds,
  type NotificationSettings,
  type RunVerificationReceipt,
  type SessionSummary,
  type SettingsDocument,
  type SignalId,
  type VerificationCheckKind,
} from "@seorak/types";
import { computerZone } from "../computer-zone.ts";
import { zoneNamed } from "../day-calendar.ts";
import { hasEditsAfterCheck } from "../integrity/receipt.ts";

/** One run of back-to-back identical tool calls of one agent, or of the rounds of a tool
 *  cycle, e.g. "Edit -> Bash". The failed calls of one reply to the same tool count as one. */
export interface LocalToolRun {
  tool: string;
  count: number;
}

/**
 * The three retry-shaped readings one pass over a session's ordered tool calls
 * can make, plus whether the stream carries an error flag at all. Only what is
 * under `STUCK_LOOP_WINDOW_MS` old is in it.
 */
export interface LocalStuckLoopRuns {
  cadence: LocalToolRun | null;
  errored: LocalToolRun | null;
  erroredPresent: boolean;
  firstErrored: { tool: string } | null;
  cyclicErrored?: LocalToolRun | null;
}

/** The effective configuration for one watch, after every override. */
export interface EffectiveSignalConfig {
  enabled: boolean;
  thresholds: InterventionThresholds;
  alwaysNotify: boolean;
}

export interface LocalInterventionOptions {
  directory?: string;
  nowMs?: number;
}

function wholeMinutes(seconds: number): number {
  return Math.floor(seconds / 60);
}

/** The settings that alerts are judged by, merged projects folded. */
export function alertSettingsIn(settings: SettingsDocument): NotificationSettings {
  return settingsOfMergedProjects(
    coerceNotificationSettings(settings.notifications),
    coerceProjectMerges(settings.projectMerges),
  );
}

/** The zone whose "today" the daily alerts mean. */
export function alertZoneIn(settings: SettingsDocument): string {
  return alertTimeZone(
    zoneNamed(coerceCalendarSettings(settings.calendar).timeZone ?? ""),
    coerceNotificationSettings(settings.notifications).quietHours,
    computerZone().timeZone ?? "UTC",
  );
}

/**
 * Resolve one watch's effective configuration.
 */
export function resolveLocalSignalConfig(
  settings: NotificationSettings,
  repoId: string,
  signalId: SignalId,
): EffectiveSignalConfig {
  const meta = getSignalMeta(signalId);
  const project = settings.perProject[repoId];
  const override = project?.overrides?.[signalId];
  const global = settings.signals[signalId];

  const baseEnabled =
    override?.enabled ?? global?.enabled ?? meta.defaultEnabled;
  const thresholds: InterventionThresholds = { ...DEFAULT_THRESHOLDS };
  for (const threshold of meta.thresholds) {
    const stored =
      override?.thresholds?.[threshold.key] ?? global?.thresholds?.[threshold.key];
    if (typeof stored === "number") thresholds[threshold.key] = stored;
  }

  return {
    enabled: project?.muted ? false : baseEnabled,
    thresholds,
    alwaysNotify:
      override?.alwaysNotify ?? global?.alwaysNotify ?? meta.defaultAlwaysNotify,
  };
}

function baseFields(
  summary: SessionSummary,
  kind: SignalId,
  triggeredAt: string,
): Omit<Intervention, "body"> {
  const meta = getSignalMeta(kind);
  return {
    kind,
    sessionId: summary.sessionId,
    project: summary.project.trim() || summary.repoId.slice(0, 12),
    repoId: summary.repoId,
    triggeredAt,
    signalLabel: meta.label,
    deepLink: `seorak://session/${summary.sessionId}`,
    interruptionLevel: meta.interruptionLevel,
  };
}

export function evaluateLocalScalars(
  summary: SessionSummary,
  thresholds: InterventionThresholds,
  nowMs: number,
): Intervention[] {
  if (summary.status === "ended") return [];
  const triggeredAt = new Date(nowMs).toISOString();
  const elapsedMinutes = wholeMinutes(summary.elapsedSeconds);
  const fires: Intervention[] = [];

  if (summary.costUsd !== null && summary.costUsd >= thresholds.costSpikeUsd) {
    fires.push({
      ...baseFields(summary, "cost_spike", triggeredAt),
      body: buildSignalBody({
        signalId: "cost_spike",
        costUsd: summary.costUsd,
        capUsd: thresholds.costSpikeUsd,
        ...partOfCost(summary),
      }),
    });
  }
  if (elapsedMinutes >= thresholds.longSessionMinutes) {
    fires.push({
      ...baseFields(summary, "long_session", triggeredAt),
      body: buildSignalBody({ signalId: "long_session", elapsedMinutes }),
    });
  }
  if (
    summary.burnRateUsdPerMin !== null &&
    summary.burnRateUsdPerMin >= thresholds.highBurnRateUsdPerMinute
  ) {
    fires.push({
      ...baseFields(summary, "high_burn_rate", triggeredAt),
      body: buildSignalBody({
        signalId: "high_burn_rate",
        burnRateUsdPerMin: summary.burnRateUsdPerMin,
        elapsedMinutes,
        ...partOfCost(summary),
      }),
    });
  }
  return fires;
}

export function evaluateLocalTokenBudget(
  summary: SessionSummary,
  sessionTokenBudgetK: number,
  nowMs: number,
): Intervention | null {
  if (summary.status === "ended") return null;
  if (!Number.isFinite(sessionTokenBudgetK) || sessionTokenBudgetK <= 0) return null;
  const totalTokens = summary.tokens.total;
  if (!Number.isFinite(totalTokens) || totalTokens <= 0) return null;
  const budgetKTokens = Math.round(sessionTokenBudgetK);
  if (totalTokens < budgetKTokens * 1000) return null;
  const totalKTokens = Math.floor(totalTokens / 1000);
  return {
    ...baseFields(summary, "token_budget", new Date(nowMs).toISOString()),
    body: buildSignalBody({
      signalId: "token_budget",
      totalKTokens,
      budgetKTokens,
      ...partOfTokens(summary),
    }),
  };
}

export interface LocalProjectSpendShareInput {
  repoId: string;
  project: string;
  projectUsd: number;
  totalUsd: number;
  distinctPricedProjects: number;
}

export function evaluateLocalProjectSpendShare(
  input: LocalProjectSpendShareInput,
  thresholdPercent: number,
  nowMs: number,
): Intervention | null {
  if (!input.repoId || input.repoId === NON_REPO_PROJECT_ID) return null;
  if (!Number.isFinite(thresholdPercent) || thresholdPercent <= 0 || thresholdPercent > 100) {
    return null;
  }
  if (!Number.isFinite(input.distinctPricedProjects) || input.distinctPricedProjects < 2) {
    return null;
  }
  if (
    !Number.isFinite(input.projectUsd) ||
    !Number.isFinite(input.totalUsd) ||
    input.projectUsd <= 0 ||
    input.totalUsd <= 0
  ) {
    return null;
  }
  const sharePercent = Math.round((input.projectUsd / input.totalUsd) * 100);
  const roundedThreshold = Math.round(thresholdPercent);
  if (sharePercent < roundedThreshold) return null;
  const meta = getSignalMeta("project_spend_share");
  const project = input.project.trim() || input.repoId.slice(0, 12);
  return {
    kind: "project_spend_share",
    sessionId: "",
    project,
    repoId: input.repoId,
    triggeredAt: new Date(nowMs).toISOString(),
    signalLabel: meta.label,
    body: buildSignalBody({
      signalId: "project_spend_share",
      sharePercent,
      projectUsd: input.projectUsd,
      totalUsd: input.totalUsd,
      thresholdPercent: roundedThreshold,
    }),
    deepLink: "seorak://home",
    interruptionLevel: meta.interruptionLevel,
  };
}

export function evaluateLocalWentCold(
  summary: SessionSummary,
  wentColdMinutes: number,
  nowMs: number,
): Intervention | null {
  if (summary.status === "ended") return null;
  if (!sessionHasActivity(summary)) return null;
  const silentMinutes = Math.floor(
    (nowMs - Date.parse(summary.lastEventAt)) / 60_000,
  );
  if (!Number.isFinite(silentMinutes) || silentMinutes < wentColdMinutes) {
    return null;
  }
  return {
    ...baseFields(summary, "went_cold", new Date(nowMs).toISOString()),
    body: buildSignalBody({ signalId: "went_cold", silentMinutes }),
  };
}

export function evaluateLocalStuckLoop(
  summary: SessionSummary,
  runs: LocalStuckLoopRuns,
  thresholds: InterventionThresholds,
  nowMs: number,
): Intervention | null {
  if (summary.status === "ended") return null;
  const triggeredAt = new Date(nowMs).toISOString();

  if (runs.erroredPresent) {
    const run = runs.errored;
    if (run !== null && run.count >= thresholds.stuckLoopErroredToolCalls) {
      return {
        ...baseFields(summary, "stuck_loop", triggeredAt),
        body: buildSignalBody({
          signalId: "stuck_loop",
          tool: run.tool,
          count: run.count,
          failing: true,
        }),
      };
    }
    const cyclic = runs.cyclicErrored ?? null;
    if (cyclic !== null && cyclic.count >= thresholds.stuckLoopErroredToolCalls) {
      return {
        ...baseFields(summary, "stuck_loop", triggeredAt),
        body: buildSignalBody({
          signalId: "stuck_loop",
          tool: cyclic.tool,
          count: cyclic.count,
          failing: true,
        }),
      };
    }
    return null;
  }

  if (summary.agent !== "claude-code") return null;
  const run = runs.cadence;
  if (run === null || run.count < thresholds.stuckLoopRepeatedToolCalls) return null;
  return {
    ...baseFields(summary, "stuck_loop", triggeredAt),
    body: buildSignalBody({
      signalId: "stuck_loop",
      tool: run.tool,
      count: run.count,
      failing: false,
    }),
  };
}

export function evaluateLocalFirstError(
  summary: SessionSummary,
  runs: LocalStuckLoopRuns,
  nowMs: number,
): Intervention | null {
  if (summary.status === "ended") return null;
  if (runs.firstErrored === null) return null;
  return {
    ...baseFields(summary, "first_error", new Date(nowMs).toISOString()),
    body: buildSignalBody({
      signalId: "first_error",
      tool: runs.firstErrored.tool,
    }),
  };
}

export function evaluateLocalDailyCostCap(
  totalUsd: number,
  dailyCostCapUsd: number,
  nowMs: number,
): Intervention | null {
  // A sum of floats can end just below a cap that it meets, depending on the order.
  if (Math.round(totalUsd * 1e9) / 1e9 < dailyCostCapUsd) return null;
  const meta = getSignalMeta("daily_cost_cap");
  return {
    kind: "daily_cost_cap",
    sessionId: "",
    project: "All projects",
    repoId: "",
    triggeredAt: new Date(nowMs).toISOString(),
    signalLabel: meta.label,
    body: buildSignalBody({
      signalId: "daily_cost_cap",
      totalUsd,
      capUsd: dailyCostCapUsd,
    }),
    deepLink: "seorak://home",
    interruptionLevel: meta.interruptionLevel,
  };
}

export interface FullMachineStartInput {
  command: string;
  commandCores: number;
  load1m: number | null;
  cpuCores: number;
  repoId: string | null;
  project: string | null;
  sessionId: string | null;
  triggeredAt: string;
}

function roundPositiveMetric(value: number): number {
  const tenths = Math.round(value * 10) / 10;
  return tenths > 0 ? tenths : Number(value.toFixed(2));
}

export function evaluateLocalFullMachine(
  input: FullMachineStartInput,
  thresholds: InterventionThresholds,
): Intervention | null {
  if (!MACHINE_COMMAND_DESCRIPTOR_PATTERN.test(input.command)) return null;
  if (!Number.isFinite(input.cpuCores) || input.cpuCores < 1) return null;
  if (input.load1m === null || !Number.isFinite(input.load1m)) return null;
  if (
    !Number.isFinite(input.commandCores) ||
    input.commandCores < thresholds.heavyCommandMinCores
  ) {
    return null;
  }
  const cpuCores = Math.round(input.cpuCores);
  if (input.load1m < thresholds.fullMachineLoadMultiplier * cpuCores) {
    return null;
  }
  const commandCores = roundPositiveMetric(input.commandCores);
  const load1m = roundPositiveMetric(input.load1m);
  const meta = getSignalMeta("full_machine");
  const repoId = input.repoId ?? "";
  const sessionId = input.sessionId ?? "";
  const repoLabel = input.project?.trim() ?? "";
  const project = repoId
    ? repoLabel || repoId.slice(0, 12)
    : "This machine";
  return {
    kind: "full_machine",
    sessionId,
    project,
    repoId,
    triggeredAt: input.triggeredAt,
    signalLabel: meta.label,
    body: buildSignalBody({
      signalId: "full_machine",
      command: input.command,
      commandCores,
      load1m,
      cpuCores,
    }),
    deepLink: sessionId ? `seorak://session/${sessionId}` : "seorak://home",
    interruptionLevel: meta.interruptionLevel,
  };
}

export function fullMachineDedupeKey(repoId: string, command: string): string {
  return `machine:full_machine:${repoId}:${command}`;
}

function sanitizeCollisionFileLabel(label: string | null | undefined): string | undefined {
  if (typeof label !== "string") return undefined;
  const trimmed = label.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 255 ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  ) {
    return undefined;
  }
  return trimmed;
}

export function evaluateLocalFileCollision(
  collision: ActiveFileCollision,
  nowMs: number,
): Intervention | null {
  if (collision.sameRootTree) return null;
  if (!collision.repoId || collision.repoId === NON_REPO_PROJECT_ID) return null;
  if (!collision.fileId) return null;
  const sortedIds = [
    ...new Set(
      collision.sessionIds.filter((id) => typeof id === "string" && id.length > 0),
    ),
  ].sort();
  if (sortedIds.length < 2) return null;
  const sessionId = sortedIds[0]!;
  const project = collision.project.trim() || collision.repoId.slice(0, 12);
  const fileLabel = sanitizeCollisionFileLabel(collision.label);
  const meta = getSignalMeta("file_collision");
  return {
    kind: "file_collision",
    sessionId,
    project,
    repoId: collision.repoId,
    triggeredAt: new Date(nowMs).toISOString(),
    signalLabel: meta.label,
    body: buildSignalBody({
      signalId: "file_collision",
      sessionCount: sortedIds.length,
      ...(fileLabel !== undefined ? { fileLabel } : {}),
    }),
    deepLink: `seorak://session/${sessionId}`,
    interruptionLevel: meta.interruptionLevel,
  };
}

/** How long after a `session.integrity` receipt is recorded its nudge stays news. */
export const STALE_VERIFICATION_FIRE_HORIZON_MS = 30 * 60_000;

export interface LocalStaleVerificationInput {
  sessionId: string;
  repoId: string;
  repoLabel: string;
  at: string;
  receipt: RunVerificationReceipt;
}

export function evaluateLocalStaleVerification(
  input: LocalStaleVerificationInput,
  thresholds: InterventionThresholds,
  nowMs: number,
  projectFallback?: string,
  openFailures: readonly VerificationCheckKind[] = [],
): Intervention | null {
  if (!input.sessionId || !input.repoId || input.repoId === NON_REPO_PROJECT_ID) {
    return null;
  }
  const eventAtMs = Date.parse(input.at);
  if (!Number.isFinite(eventAtMs) || nowMs - eventAtMs > STALE_VERIFICATION_FIRE_HORIZON_MS) {
    return null;
  }
  const { receipt } = input;
  // The count decides, not the label: a run whose check failed after those edits is
  // "unverified", and its edits are as unchecked as before.
  const minEdits = Math.max(1, thresholds.staleVerificationEdits);
  if (
    !Number.isFinite(receipt.unverifiedEditsAfterCheck) ||
    receipt.unverifiedEditsAfterCheck < minEdits ||
    !hasEditsAfterCheck(receipt)
  ) {
    return null;
  }
  const checkKind = VERIFICATION_CHECK_KINDS.find((kind) => receipt.verifiedKinds.includes(kind));
  const meta = getSignalMeta("stale_verification");
  const label = input.repoLabel.trim() || projectFallback?.trim() || "";
  const project = label || input.repoId.slice(0, 12);
  return {
    kind: "stale_verification",
    sessionId: input.sessionId,
    project,
    repoId: input.repoId,
    triggeredAt: new Date(nowMs).toISOString(),
    signalLabel: meta.label,
    body: buildSignalBody({
      signalId: "stale_verification",
      unverifiedEdits: Math.trunc(receipt.unverifiedEditsAfterCheck),
      ...(receipt.lastVerificationPassed === false
        ? { failureOpen: true, ...(openFailures.length > 0 ? { openFailures } : {}) }
        : checkKind !== undefined
          ? { checkKind }
          : {}),
    }),
    deepLink: `seorak://session/${input.sessionId}`,
    interruptionLevel: meta.interruptionLevel,
  };
}

export interface LocalAccountQuotaInput {
  accountRef: string | null;
  accountLabel: string;
  agent: string;
  window: "rolling-5h" | "weekly";
  usedPercent: number;
  resetsAt: string;
  siblingHeadroom?: {
    label: string;
    remainingPercent: number;
    window: "rolling-5h" | "weekly";
  } | null;
}

export function evaluateLocalAccountQuotaHigh(
  input: LocalAccountQuotaInput,
  thresholds: InterventionThresholds,
  nowMs: number,
): { fire: Intervention; tier: "warning" | "critical" } | null {
  if (!Number.isFinite(input.usedPercent) || input.usedPercent < 0 || input.usedPercent > 100) {
    return null;
  }
  const warningPct = Math.max(1, Math.min(100, thresholds.accountQuotaWarningPercent));
  const criticalPct = Math.max(
    warningPct,
    Math.min(100, thresholds.accountQuotaCriticalPercent),
  );
  if (input.usedPercent < warningPct) return null;
  const isCritical = input.usedPercent >= criticalPct;
  const thresholdPercent = isCritical ? criticalPct : warningPct;
  const windowShort: "5h" | "7d" = input.window === "rolling-5h" ? "5h" : "7d";
  const meta = getSignalMeta("account_quota_high");
  const label = input.accountLabel.trim() || input.agent;
  const sibling = input.siblingHeadroom;
  return {
    tier: isCritical ? "critical" : "warning",
    fire: {
      kind: "account_quota_high",
      sessionId: "",
      project: label,
      repoId: "",
      triggeredAt: new Date(nowMs).toISOString(),
      signalLabel: meta.label,
      body: buildSignalBody({
        signalId: "account_quota_high",
        accountLabel: label,
        window: windowShort,
        usedPercent: Math.round(input.usedPercent),
        thresholdPercent: Math.round(thresholdPercent),
        ...(sibling && sibling.label.trim().length > 0
          ? {
              siblingLabel: sibling.label.trim(),
              siblingRemainingPercent: Math.max(
                0,
                Math.min(100, Math.round(sibling.remainingPercent)),
              ),
              siblingWindow: sibling.window === "rolling-5h" ? "5h" : "7d",
            }
          : {}),
      }),
      deepLink: "/overview",
      interruptionLevel: isCritical ? "timeSensitive" : meta.interruptionLevel,
    },
  };
}

export function evaluateLocalAccountQuotaReset(
  input: {
    accountLabel: string;
    agent: string;
    window: "rolling-5h" | "weekly";
    /** Undefined when nothing has been read since the reset. */
    usedPercent: number | undefined;
    highSibling?: {
      label: string;
      usedPercent: number;
      window: "rolling-5h" | "weekly";
    } | null;
  },
  nowMs: number,
): Intervention {
  const windowShort: "5h" | "7d" = input.window === "rolling-5h" ? "5h" : "7d";
  const meta = getSignalMeta("account_quota_reset");
  const label = input.accountLabel.trim() || input.agent;
  const highSibling = input.highSibling;
  return {
    kind: "account_quota_reset",
    sessionId: "",
    project: label,
    repoId: "",
    triggeredAt: new Date(nowMs).toISOString(),
    signalLabel: meta.label,
    body: buildSignalBody({
      signalId: "account_quota_reset",
      accountLabel: label,
      window: windowShort,
      ...(input.usedPercent === undefined
        ? {}
        : { usedPercent: Math.max(0, Math.min(100, Math.round(input.usedPercent))) }),
      ...(highSibling && highSibling.label.trim().length > 0
        ? {
            highSiblingLabel: highSibling.label.trim(),
            highSiblingUsedPercent: Math.max(
              0,
              Math.min(100, Math.round(highSibling.usedPercent)),
            ),
            highSiblingWindow: highSibling.window === "rolling-5h" ? "5h" : "7d",
          }
        : {}),
    }),
    deepLink: "/overview",
    interruptionLevel: meta.interruptionLevel,
  };
}

export function accountQuotaDedupeIdentity(agent: string, accountRef: string | null): string {
  return accountRef ?? `unidentified:${agent}`;
}

export function parseHighQuotaDedupeKey(
  key: string,
): { accountKey: string; window: "rolling-5h" | "weekly"; resetsAt: string } | null {
  const prefix = "account:account_quota_high:";
  if (!key.startsWith(prefix)) return null;
  const body = key.slice(prefix.length);
  const lastColon = body.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const withoutTier = body.slice(0, lastColon);
  const windowToken = withoutTier.includes(":rolling-5h:")
    ? ":rolling-5h:"
    : withoutTier.includes(":weekly:")
      ? ":weekly:"
      : null;
  if (!windowToken) return null;
  const splitIdx = withoutTier.indexOf(windowToken);
  const accountKey = withoutTier.slice(0, splitIdx);
  const resetsAt = withoutTier.slice(splitIdx + windowToken.length);
  if (!accountKey || !Number.isFinite(Date.parse(resetsAt))) return null;
  return {
    accountKey,
    window: windowToken === ":rolling-5h:" ? "rolling-5h" : "weekly",
    resetsAt,
  };
}

function minuteOf(clock: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(clock);
  if (match === null) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function localMinuteOfDay(nowMs: number, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(nowMs));
    const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
    const minute = Number(parts.find((part) => part.type === "minute")?.value ?? "0");
    return hour * 60 + minute;
  } catch {
    const date = new Date(nowMs);
    return date.getUTCHours() * 60 + date.getUTCMinutes();
  }
}

/** Whether the moment falls inside the configured quiet window. */
export function withinLocalQuietHours(
  quietHours: NotificationSettings["quietHours"],
  nowMs: number,
): boolean {
  if (!quietHours.enabled) return false;
  const minute = localMinuteOfDay(nowMs, quietHours.tz);
  const start = minuteOf(quietHours.start);
  const end = minuteOf(quietHours.end);
  if (start === null || end === null) return false;
  return start <= end
    ? minute >= start && minute < end
    : minute >= start || minute < end;
}
