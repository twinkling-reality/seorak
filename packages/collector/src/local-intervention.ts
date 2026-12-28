/**
 * local-intervention.ts: the intervention engine, run on the machine that owns
 * the history.
 *
 * Evaluates live sessions, integrity receipts, file collisions, account quota
 * windows, and daily spend caps, recording newly triggered fires into
 * `local_intervention_fire` without delivering them directly.
 */
import {
  INTEGRITY_EVENT_LIMITS,
  NON_REPO_PROJECT_ID,
  agentCanFireSignal,
  coerceProjectMerges,
  type Intervention,
  type NotificationAgentEvidence,
  type SettingsDocument,
  type SignalId,
  type VerificationCheckKind,
} from "@seorak/types";
import { readAccountProfiles } from "./accounts-registry.ts";
import { readLiveAccountQuotaWindowsIn } from "./accounts-snapshot.ts";
import { localDay, type LocalDay } from "./day-calendar.ts";
import { detectActiveContention } from "./integrity/contention.ts";
import { computeRunVerificationReceipt, openFailuresBehind } from "./integrity/receipt.ts";
import {
  LOCAL_QUOTA_INTERVENTION_RETENTION_MS,
  listLocalInterventionFires,
  recordLocalInterventionFire,
} from "./local-intervention-store.ts";
import {
  alertSettingsIn,
  alertZoneIn,
  STALE_VERIFICATION_FIRE_HORIZON_MS,
  accountQuotaDedupeIdentity,
  evaluateLocalAccountQuotaHigh,
  evaluateLocalAccountQuotaReset,
  evaluateLocalDailyCostCap,
  evaluateLocalFileCollision,
  evaluateLocalFirstError,
  evaluateLocalFullMachine,
  evaluateLocalProjectSpendShare,
  evaluateLocalScalars,
  evaluateLocalStaleVerification,
  evaluateLocalStuckLoop,
  evaluateLocalTokenBudget,
  evaluateLocalWentCold,
  parseHighQuotaDedupeKey,
  resolveLocalSignalConfig,
  withinLocalQuietHours,
  type EffectiveSignalConfig,
  type FullMachineStartInput,
  type LocalAccountQuotaInput,
  type LocalInterventionOptions,
  type LocalProjectSpendShareInput,
  type LocalStaleVerificationInput,
  type LocalStuckLoopRuns,
  type LocalToolRun,
} from "./local-intervention/evaluators.ts";
import {
  DEFAULT_MACHINE_MEMORY_HYSTERESIS,
  MachineMemoryHysteresisTracker,
  capacitySettingsFromThresholds,
  evaluateLocalMachineMemory,
  isMachineMemoryBreach,
  isMachineMemoryRecovered,
  recordLocalFullMachineStarts,
  recordLocalMachineMemoryReading,
  type LocalMachineMemoryEvaluation,
  type MachineMemoryHysteresisConfig,
} from "./local-intervention/memory.ts";
import {
  callsSinceEnd,
  isIntervention,
  isLocalProjectSpendShareActive,
  localSessionTurnEndedAt,
  localSpendToday,
  localSpendTodayByProject,
  localStuckLoopRuns,
  readOrderedSessionCalls,
  readRecentIntegrityWinners,
  resolveStoredSessionContext,
  sessionFireKey,
  stuckLoopRunsFromCalls,
  untoldOpenFailures,
  type LocalProjectSpendRow,
  type StoredSessionContext,
} from "./local-intervention/store-reads.ts";
import {
  resumedOn,
  showsNewWork,
  sinceResumed,
} from "./local-intervention/resumed.ts";
import { liveSessionsOn, localSessionCapabilities } from "./local-projection.ts";
import { readLocalSettings } from "./local-plane/settings.ts";
import { openLocalHistory } from "./local-store.ts";

export {
  DEFAULT_MACHINE_MEMORY_HYSTERESIS,
  MachineMemoryHysteresisTracker,
  STALE_VERIFICATION_FIRE_HORIZON_MS,
  capacitySettingsFromThresholds,
  evaluateLocalAccountQuotaHigh,
  evaluateLocalAccountQuotaReset,
  evaluateLocalDailyCostCap,
  evaluateLocalFileCollision,
  evaluateLocalFirstError,
  evaluateLocalFullMachine,
  evaluateLocalMachineMemory,
  evaluateLocalProjectSpendShare,
  evaluateLocalScalars,
  evaluateLocalStaleVerification,
  evaluateLocalStuckLoop,
  evaluateLocalTokenBudget,
  evaluateLocalWentCold,
  isMachineMemoryBreach,
  isMachineMemoryRecovered,
  localSpendToday,
  localSpendTodayByProject,
  localStuckLoopRuns,
  recordLocalFullMachineStarts,
  recordLocalMachineMemoryReading,
  resolveLocalSignalConfig,
  withinLocalQuietHours,
  type EffectiveSignalConfig,
  type FullMachineStartInput,
  type LocalAccountQuotaInput,
  type LocalInterventionOptions,
  type LocalMachineMemoryEvaluation,
  type LocalProjectSpendRow,
  type LocalProjectSpendShareInput,
  type LocalStaleVerificationInput,
  type LocalStuckLoopRuns,
  type LocalToolRun,
  type MachineMemoryHysteresisConfig,
};

/**
 * Evaluate every live session and record what crossed.
 *
 * Returns the fires that were newly recorded AND not held, which is exactly the
 * set a delivery path would send.
 */
export function sweepLocalInterventions(
  settings: SettingsDocument,
  options: LocalInterventionOptions = {},
): Intervention[] {
  const nowMs = options.nowMs ?? Date.now();
  const notifications = alertSettingsIn(settings);
  const candidates: Array<{ fire: Intervention; alwaysNotify: boolean }> = [];
  const keyedCandidates: Array<{
    fire: Intervention;
    alwaysNotify: boolean;
    key: string;
    day?: LocalDay;
  }> = [];
  const database = openLocalHistory(options.directory);
  try {
    const contextCache = new Map<string, StoredSessionContext>();
    const liveCountByRepo = new Map<string, number>();
    const integrityWinners = readRecentIntegrityWinners(database, nowMs);
    const supersededIntegritySessions = new Set<string>();

    for (const summary of liveSessionsOn(database, nowMs)) {
      if (summary.repoId && summary.repoId !== NON_REPO_PROJECT_ID) {
        liveCountByRepo.set(
          summary.repoId,
          (liveCountByRepo.get(summary.repoId) ?? 0) + 1,
        );
      }
      const evidence: NotificationAgentEvidence = {
        agent: summary.agent,
        capabilities: localSessionCapabilities(database, summary.sessionId),
      };
      contextCache.set(summary.sessionId, {
        evidence,
        project: summary.project,
      });
      const resumed = resumedOn(database, summary.sessionId);
      if (!showsNewWork(database, summary, resumed, nowMs)) continue;
      const config = (signal: SignalId) =>
        resolveLocalSignalConfig(notifications, summary.repoId, signal);
      const gate = (
        fire: Intervention | null,
        signal: SignalId,
        resolved: EffectiveSignalConfig,
      ): void => {
        if (fire === null || !resolved.enabled) return;
        if (!agentCanFireSignal(evidence, signal)) return;
        candidates.push({ fire, alwaysNotify: resolved.alwaysNotify });
      };

      for (const signal of ["cost_spike", "high_burn_rate", "long_session"] as const) {
        const resolved = config(signal);
        const fire =
          evaluateLocalScalars(
            signal === "long_session" ? sinceResumed(summary, resumed) : summary,
            resolved.thresholds,
            nowMs,
          ).find((candidate) => candidate.kind === signal) ?? null;
        gate(fire, signal, resolved);
      }

      const cold = config("went_cold");
      gate(
        evaluateLocalWentCold(summary, cold.thresholds.wentColdMinutes, nowMs),
        "went_cold",
        cold,
      );

      const tokenBudget = config("token_budget");
      gate(
        evaluateLocalTokenBudget(
          summary,
          tokenBudget.thresholds.sessionTokenBudgetK,
          nowMs,
        ),
        "token_budget",
        tokenBudget,
      );

      const stuck = config("stuck_loop");
      const error = config("first_error");
      const stale = config("stale_verification");
      const stuckUsable = stuck.enabled && agentCanFireSignal(evidence, "stuck_loop");
      const errorUsable = error.enabled && agentCanFireSignal(evidence, "first_error");
      const existingIntegrity = integrityWinners.get(summary.sessionId);
      const hasNewerActivityThanIntegrity =
        existingIntegrity === undefined || summary.lastEventAt > existingIntegrity.at;
      const staleEligibleOnLive =
        stale.enabled &&
        summary.repoId !== "" &&
        summary.repoId !== NON_REPO_PROJECT_ID &&
        agentCanFireSignal(evidence, "stale_verification") &&
        hasNewerActivityThanIntegrity &&
        (summary.awaitingInput === true ||
          summary.status === "idle" ||
          summary.status === "stuck" ||
          (() => {
            const turnEndedAt = localSessionTurnEndedAt(database, summary.sessionId);
            return turnEndedAt !== null && turnEndedAt >= summary.lastEventAt;
          })());

      if (stuckUsable || errorUsable || staleEligibleOnLive) {
        const calls = readOrderedSessionCalls(database, summary.sessionId);
        if (stuckUsable || errorUsable) {
          const runs = stuckLoopRunsFromCalls(
            callsSinceEnd(database, summary.sessionId, calls),
            nowMs,
          );
          gate(
            evaluateLocalStuckLoop(summary, runs, stuck.thresholds, nowMs),
            "stuck_loop",
            stuck,
          );
          gate(evaluateLocalFirstError(summary, runs, nowMs), "first_error", error);
        }
        if (staleEligibleOnLive) {
          supersededIntegritySessions.add(summary.sessionId);
          const receipt = computeRunVerificationReceipt(calls, undefined, {
            preserveSameTimestampOrder: true,
            agent: summary.agent,
          });
          gate(
            evaluateLocalStaleVerification(
              {
                sessionId: summary.sessionId,
                repoId: summary.repoId,
                repoLabel: summary.project,
                at: summary.lastEventAt,
                receipt,
              },
              stale.thresholds,
              nowMs,
              summary.project,
              openFailuresBehind(receipt, calls),
            ),
            "stale_verification",
            stale,
          );
        }
      }
    }

    for (const integrityEvent of integrityWinners.values()) {
      if (supersededIntegritySessions.has(integrityEvent.sessionId)) continue;
      if (!integrityEvent.repoId || integrityEvent.repoId === NON_REPO_PROJECT_ID) {
        continue;
      }
      const stale = resolveLocalSignalConfig(
        notifications,
        integrityEvent.repoId,
        "stale_verification",
      );
      if (!stale.enabled) continue;
      const ctx = resolveStoredSessionContext(
        database,
        integrityEvent.sessionId,
        contextCache,
      );
      if (!agentCanFireSignal(ctx.evidence, "stale_verification")) continue;
      const evaluate = (openFailures?: readonly VerificationCheckKind[]) =>
        evaluateLocalStaleVerification(
          integrityEvent,
          stale.thresholds,
          nowMs,
          ctx.project,
          openFailures,
        );
      // The calls are read only for an alert that is due.
      const fire = evaluate() && evaluate(untoldOpenFailures(database, integrityEvent, nowMs));
      if (fire !== null) {
        candidates.push({ fire, alwaysNotify: stale.alwaysNotify });
      }
    }

    const shouldCheckContention = [...liveCountByRepo.entries()].some(
      ([repoId, count]) =>
        count >= 2 &&
        resolveLocalSignalConfig(notifications, repoId, "file_collision").enabled,
    );
    if (shouldCheckContention) {
      const contention = detectActiveContention(database, {
        nowMs,
        collisionLimit: INTEGRITY_EVENT_LIMITS.activeCollisionsInOverview,
      });
      for (const collision of contention.activeFileCollisions) {
        if (collision.sameRootTree) continue;
        const resolved = resolveLocalSignalConfig(
          notifications,
          collision.repoId,
          "file_collision",
        );
        if (!resolved.enabled) continue;
        const anyCapable = collision.sessionIds.some((sid) =>
          agentCanFireSignal(
            resolveStoredSessionContext(database, sid, contextCache).evidence,
            "file_collision",
          ),
        );
        if (!anyCapable) continue;
        const fire = evaluateLocalFileCollision(collision, nowMs);
        if (fire !== null) {
          keyedCandidates.push({
            fire,
            alwaysNotify: resolved.alwaysNotify,
            key: `collision:file_collision:${collision.repoId}:${collision.fileId}`,
          });
        }
      }
    }

    const quotaHighCfg = resolveLocalSignalConfig(notifications, "", "account_quota_high");
    const quotaResetCfg = resolveLocalSignalConfig(notifications, "", "account_quota_reset");
    if (quotaHighCfg.enabled || quotaResetCfg.enabled) {
      const profiles = readAccountProfiles(options.directory);
      const labelByRef = new Map(profiles.map((p) => [p.accountRef, p.label]));
      const agentByRef = new Map(profiles.map((p) => [p.accountRef, p.agent]));
      const liveQuota = readLiveAccountQuotaWindowsIn(database, nowMs);
      const liveByKey = new Map(
        liveQuota.map((row) => [
          `${accountQuotaDedupeIdentity(row.agent, row.accountRef)}\0${row.window}`,
          row,
        ]),
      );

      const limitingByAccount = new Map<
        string,
        {
          agent: string;
          accountRef: string;
          label: string;
          remainingPercent: number;
          usedPercent: number;
          window: "rolling-5h" | "weekly";
        }
      >();
      for (const row of liveQuota) {
        if (!row.accountRef) continue;
        const label = labelByRef.get(row.accountRef);
        if (!label) continue;
        const prev = limitingByAccount.get(row.accountRef);
        if (!prev || row.usedPercent > prev.usedPercent) {
          limitingByAccount.set(row.accountRef, {
            agent: row.agent,
            accountRef: row.accountRef,
            label,
            remainingPercent: row.remainingUpperBoundPercent,
            usedPercent: row.usedPercent,
            window: row.window,
          });
        }
      }

      const bestSameAgentSibling = (
        agent: string,
        excludeRef: string | null,
        currentRemainingPercent: number,
      ): { label: string; remainingPercent: number; window: "rolling-5h" | "weekly" } | null => {
        let best: {
          label: string;
          remainingPercent: number;
          window: "rolling-5h" | "weekly";
        } | null = null;
        for (const candidate of limitingByAccount.values()) {
          if (candidate.agent !== agent) continue;
          if (excludeRef !== null && candidate.accountRef === excludeRef) continue;
          if (candidate.remainingPercent <= currentRemainingPercent) continue;
          if (
            !best ||
            candidate.remainingPercent > best.remainingPercent ||
            (candidate.remainingPercent === best.remainingPercent &&
              candidate.label.localeCompare(best.label) < 0)
          ) {
            best = {
              label: candidate.label,
              remainingPercent: candidate.remainingPercent,
              window: candidate.window,
            };
          }
        }
        return best;
      };

      const highestPressuredSameAgentSibling = (
        agent: string,
        excludeRef: string | null,
        minUsedPercent: number,
      ): { label: string; usedPercent: number; window: "rolling-5h" | "weekly" } | null => {
        let highest: {
          label: string;
          usedPercent: number;
          window: "rolling-5h" | "weekly";
        } | null = null;
        for (const candidate of limitingByAccount.values()) {
          if (candidate.agent !== agent) continue;
          if (excludeRef !== null && candidate.accountRef === excludeRef) continue;
          if (candidate.usedPercent < minUsedPercent) continue;
          if (
            !highest ||
            candidate.usedPercent > highest.usedPercent ||
            (candidate.usedPercent === highest.usedPercent &&
              candidate.label.localeCompare(highest.label) < 0)
          ) {
            highest = {
              label: candidate.label,
              usedPercent: candidate.usedPercent,
              window: candidate.window,
            };
          }
        }
        return highest;
      };

      if (quotaHighCfg.enabled) {
        for (const row of liveQuota) {
          const accountLabel =
            (row.accountRef ? labelByRef.get(row.accountRef) : undefined) ?? row.agent;
          const siblingHeadroom = bestSameAgentSibling(
            row.agent,
            row.accountRef,
            row.remainingUpperBoundPercent,
          );
          const result = evaluateLocalAccountQuotaHigh(
            {
              accountRef: row.accountRef,
              accountLabel,
              agent: row.agent,
              window: row.window,
              usedPercent: row.usedPercent,
              resetsAt: row.resetsAt,
              siblingHeadroom,
            },
            quotaHighCfg.thresholds,
            nowMs,
          );
          if (result !== null) {
            const accountKey = accountQuotaDedupeIdentity(row.agent, row.accountRef);
            keyedCandidates.push({
              fire: result.fire,
              alwaysNotify: quotaHighCfg.alwaysNotify,
              key: `account:account_quota_high:${accountKey}:${row.window}:${row.resetsAt}:${result.tier}`,
            });
          }
        }
      }

      if (quotaResetCfg.enabled) {
        const sevenDaysAgoIso = new Date(nowMs - LOCAL_QUOTA_INTERVENTION_RETENTION_MS).toISOString();
        const priorHighRows = database
          .prepare(
            `SELECT dedupe_key, intervention_json FROM local_intervention_fire
              WHERE kind = 'account_quota_high' AND triggered_at >= ?`,
          )
          .all(sevenDaysAgoIso) as Array<{ dedupe_key?: unknown; intervention_json?: unknown }>;

        // A window resets once, so a reset told since the oldest warning read here is
        // not told again. Read before this sweep records anything: recording deletes the
        // rows of the days before.
        const seenResets = new Set<unknown>(
          (
            database
              .prepare(
                `SELECT dedupe_key FROM local_intervention_fire
                  WHERE kind = 'account_quota_reset' AND triggered_at >= ?`,
              )
              .all(sevenDaysAgoIso) as Array<{ dedupe_key?: unknown }>
          ).map((row) => row.dedupe_key),
        );
        const parsedKeys = priorHighRows.map(({ dedupe_key: key }) =>
          typeof key === "string" ? parseHighQuotaDedupeKey(key) : null,
        );
        for (const [index, prior] of priorHighRows.entries()) {
          const parsedKey = parsedKeys[index];
          if (!parsedKey) continue;
          const resetDedupe = `account:account_quota_reset:${parsedKey.accountKey}:${parsedKey.window}:${parsedKey.resetsAt}`;
          if (seenResets.has(resetDedupe)) continue;

          const live = liveByKey.get(`${parsedKey.accountKey}\0${parsedKey.window}`);
          const priorResetMs = Date.parse(parsedKey.resetsAt);
          const warningPct = quotaHighCfg.thresholds.accountQuotaWarningPercent;
          // A window after it that was over the warning too brought no headroom, and its own
          // reset is the one to tell.
          const isFollowedByWarning = parsedKeys.some(
            (other) =>
              other?.accountKey === parsedKey.accountKey &&
              other.window === parsedKey.window &&
              Date.parse(other.resetsAt) > priorResetMs,
          );
          const windowRolledOver =
            live === undefined
              ? priorResetMs <= nowMs
              : Date.parse(live.resetsAt) > priorResetMs && live.usedPercent < warningPct;
          if (!windowRolledOver || isFollowedByWarning) continue;

          seenResets.add(resetDedupe);
          let fallbackLabel = parsedKey.accountKey;
          if (typeof prior.intervention_json === "string") {
            try {
              const parsedFire = JSON.parse(prior.intervention_json) as { project?: unknown };
              if (typeof parsedFire.project === "string" && parsedFire.project.trim()) {
                fallbackLabel = parsedFire.project.trim();
              }
            } catch {
              // Keep fallback label.
            }
          }
          const isUnidentified = parsedKey.accountKey.startsWith("unidentified:");
          const accountLabel = isUnidentified
            ? fallbackLabel
            : (labelByRef.get(parsedKey.accountKey) ?? fallbackLabel);
          const agent =
            live?.agent ??
            (isUnidentified
              ? parsedKey.accountKey.slice("unidentified:".length)
              : (agentByRef.get(parsedKey.accountKey) ?? "claude-code"));

          const highSibling = highestPressuredSameAgentSibling(
            agent,
            isUnidentified ? null : parsedKey.accountKey,
            warningPct,
          );

          const fire = evaluateLocalAccountQuotaReset(
            {
              accountLabel,
              agent,
              window: parsedKey.window,
              usedPercent: live?.usedPercent,
              highSibling,
            },
            nowMs,
          );
          keyedCandidates.push({
            fire,
            alwaysNotify: quotaResetCfg.alwaysNotify,
            key: resetDedupe,
          });
        }
      }
    }

    const cap = resolveLocalSignalConfig(notifications, "", "daily_cost_cap");
    const shareActive = isLocalProjectSpendShareActive(notifications);
    let capFire: {
      fire: Intervention;
      alwaysNotify: boolean;
      key: string;
      day: LocalDay;
    } | null = null;
    if (cap.enabled || shareActive) {
      const today = localDay(nowMs, alertZoneIn(settings));
      const sinceIso = today.start;
      const nowIso = new Date(nowMs).toISOString();
      if (shareActive) {
        const spend = localSpendTodayByProject(
          database,
          sinceIso,
          nowIso,
          coerceProjectMerges(settings.projectMerges),
        );
        if (cap.enabled && spend.totalUsd !== null) {
          const fire = evaluateLocalDailyCostCap(
            spend.totalUsd,
            cap.thresholds.dailyCostCapUsd,
            nowMs,
          );
          if (fire !== null) {
            capFire = {
              fire,
              alwaysNotify: cap.alwaysNotify,
              key: `daily:${today.date}:daily_cost_cap`,
              day: today,
            };
          }
        }
        if (spend.totalUsd !== null && spend.totalUsd > 0 && spend.projects.length >= 2) {
          for (const projectRow of spend.projects) {
            const shareCfg = resolveLocalSignalConfig(
              notifications,
              projectRow.repoId,
              "project_spend_share",
            );
            if (!shareCfg.enabled) continue;
            const fire = evaluateLocalProjectSpendShare(
              {
                repoId: projectRow.repoId,
                project: projectRow.project,
                projectUsd: projectRow.costUsd,
                totalUsd: spend.totalUsd,
                distinctPricedProjects: spend.projects.length,
              },
              shareCfg.thresholds.projectSpendSharePercent,
              nowMs,
            );
            if (fire !== null) {
              keyedCandidates.push({
                fire,
                alwaysNotify: shareCfg.alwaysNotify,
                key: `daily:${today.date}:project_spend_share:${projectRow.repoId}`,
                day: today,
              });
            }
          }
        }
      } else if (cap.enabled) {
        const total = localSpendToday(database, sinceIso, nowIso);
        const fire =
          total === null
            ? null
            : evaluateLocalDailyCostCap(total, cap.thresholds.dailyCostCapUsd, nowMs);
        if (fire !== null) {
          capFire = {
            fire,
            alwaysNotify: cap.alwaysNotify,
            key: `daily:${today.date}:daily_cost_cap`,
            day: today,
          };
        }
      }
    }

    const quiet = withinLocalQuietHours(notifications.quietHours, nowMs);
    const delivered: Intervention[] = [];
    const record = (
      fire: Intervention,
      alwaysNotify: boolean,
      key: string,
      day?: LocalDay,
    ): void => {
      const held = quiet && !alwaysNotify;
      const stored = held ? { ...fire, held: true } : fire;
      const inserted = recordLocalInterventionFire(
        stored,
        JSON.stringify(stored),
        key,
        held,
        {
          ...(options.directory === undefined ? {} : { directory: options.directory }),
          nowMs,
          ...(day === undefined ? {} : { day }),
        },
      );
      if (inserted && !held) delivered.push(stored);
    };
    for (const candidate of candidates) {
      record(
        candidate.fire,
        candidate.alwaysNotify,
        sessionFireKey(candidate.fire.kind, candidate.fire.sessionId),
      );
    }
    for (const candidate of keyedCandidates) {
      record(candidate.fire, candidate.alwaysNotify, candidate.key, candidate.day);
    }
    if (capFire !== null) {
      record(capFire.fire, capFire.alwaysNotify, capFire.key, capFire.day);
    }

    return delivered;
  } finally {
    database.close();
  }
}

/**
 * The rolling day of fires, newest first (what `GET /interventions` answers), or the ones
 * it leaves out because they rested on `miscounted` usage.
 */
export function listLocalInterventions(
  options: LocalInterventionOptions & { miscounted?: boolean } = {},
): Intervention[] {
  const timeZone = alertZoneIn(readLocalSettings(options.directory));
  const dayStartOf = (firedAtMs: number) => localDay(firedAtMs, timeZone).start;
  const fires: Intervention[] = [];
  for (const stored of listLocalInterventionFires({ ...options, dayStartOf })) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stored);
    } catch {
      continue;
    }
    if (isIntervention(parsed)) fires.push(parsed);
  }
  return fires;
}
