/**
 * The preflight an agent reads before it starts work, for `seorak preflight` and
 * the loopback plane. Apart from `preflight-parts.ts` because it also reads the
 * repository it runs in and the machine it runs on, which the private query never does.
 */
import type { DatabaseSync } from "node:sqlite";
import type {
  PreflightBlockingReason,
  PreflightCautionReason,
  PreflightStatus,
  PreflightVerdict,
  PrivateResourceReadiness,
  ProjectMerges,
} from "@seorak/types";
import type { MachinePosture } from "../capacity-sampling.ts";
import { repoIdentityForReading } from "../git.ts";
import { localSessionRowToSummary } from "../local-projection.ts";
import {
  evaluatePreflightReadiness,
  readLocalResourceReadiness,
  type LocalResourceReadinessReader,
} from "../local-resource-readiness.ts";
import { DISPLAYABLE_SESSION_SQL, mapLocalSessionRow } from "../local-store.ts";
import {
  getMachineHardwareProfile,
  machineEnabled,
  sampleMachineLoadAndSwap,
} from "../machine-hardware.ts";
import { projectFoldOn } from "../project-fold.ts";
import { withExistingHistory, withReadSnapshot } from "./history.ts";
import {
  readFileOverlapsOn,
  readIntegrityCountsOn,
  readNewestMachineLoadOn,
  readSessionLineageOn,
  unobservedMachine,
} from "./preflight-parts.ts";
import { readQuotaHeadroomOn } from "./quota.ts";
import { DAY_MS } from "./time.ts";
import { NO_USAGE_SHOWN } from "../usage-counting.ts";

export type PreflightRecommendation =
  | "proceed"
  | "caution_contention"
  | "caution_machine_full"
  | "reverify_recent_stale";

export interface CliPreflightResult {
  status: PreflightStatus;
  verdict: PreflightVerdict;
  blockingReasons: PreflightBlockingReason[];
  cautionReasons: PreflightCautionReason[];
  recommendation: PreflightRecommendation;
  repoLabel: string | null;
  machine: {
    observed: boolean;
    latestLoad1m: number | null;
    logicalCores: number | null;
    saturated: boolean | null;
    swapUsedBytes: number | null;
  };
  resources: PrivateResourceReadiness;
  activeSessions: Array<{
    sessionId: string;
    agent: string;
    repoLabel: string;
    status: string;
    parentSessionId: string | null;
    depth: number;
  }>;
  activeSubagents: number;
  /** The sessions that wait for the developer. They are not in `activeSessions`. */
  awaitingInputCount: number;
  activeFileCollisions: number;
  collidingAgents: string[];
  collisions: Array<{
    repoLabel: string;
    overlappingFileCount: number;
    sessionIds: string[];
    agents: string[];
    sameRootTree: boolean;
  }>;
  quotaHeadroom: Array<{
    agent: string;
    window: "rolling-5h" | "weekly";
    usedPercent: number;
    remainingUpperBoundPercent: number;
    resetsAt: string;
    observedAt: string;
    freshness: "fresh" | "stale";
  }>;
  recentVerification: {
    checkedSessionCount: number;
    cleanCount: number;
    staleVerificationCount: number;
    hygieneWarningCount: number;
    unverifiedCount: number;
  };
}

/**
 * A stored reading wins. Without one the machine is sampled: by this command, or by a
 * caller that did not want to stop its thread for it (`sampleForPreflight`).
 */
function readMachinePosture(
  database: DatabaseSync | null,
  nowMs: number,
  sampled: MachinePosture | undefined,
): CliPreflightResult["machine"] {
  const stored = database === null ? null : readNewestMachineLoadOn(database, nowMs);
  if (stored !== null) return stored;

  if (machineEnabled()) {
    const { hardware: hw, loadAndSwap: sample } = sampled ?? {
      hardware: getMachineHardwareProfile(),
      loadAndSwap: sampleMachineLoadAndSwap(),
    };
    if (hw !== null && sample !== null) {
      return {
        observed: true,
        latestLoad1m: Number(sample.load1m.toFixed(2)),
        logicalCores: hw.logicalCores,
        saturated: sample.load1m >= hw.logicalCores,
        swapUsedBytes: sample.swapUsedBytes,
      };
    }
  }

  return unobservedMachine();
}

/**
 * What `buildCliPreflight` needs of the machine, awaited: `read` runs only when the
 * preflight would sample, and the clock moves on by the wait, so that a session heard
 * from meanwhile is not in the future.
 */
export async function sampleForPreflight(
  options: { directory?: string; nowMs?: number },
  read: () => Promise<MachinePosture>,
): Promise<{ nowMs: number; machinePosture: MachinePosture }> {
  const nowMs = options.nowMs ?? Date.now();
  const stored = withExistingHistory(
    options.directory,
    (database) => readNewestMachineLoadOn(database, nowMs),
    () => null,
  );
  if (stored !== null || !machineEnabled()) {
    return { nowMs, machinePosture: { hardware: null, loadAndSwap: null } };
  }
  const askedAtMs = Date.now();
  const machinePosture = await read();
  return { nowMs: nowMs + Math.max(0, Date.now() - askedAtMs), machinePosture };
}

export function buildCliPreflight(options: {
  cwd?: string;
  /** Explicit repo scope (pass `null` for machine-wide without reading cwd). */
  repoId?: string | null;
  /** The merges of the owner, so that `repoId` means all that counts in its project. */
  merges?: ProjectMerges;
  directory?: string;
  nowMs?: number;
  readResources?: LocalResourceReadinessReader;
  /** The machine as already sampled, where no stored reading is recent. Sampled here when absent. */
  machinePosture?: MachinePosture;
} = {}): CliPreflightResult {
  const nowMs = options.nowMs ?? Date.now();
  const nowDate = new Date(nowMs);
  const nowIso = nowDate.toISOString();
  const sinceIso = new Date(nowMs - DAY_MS).toISOString();
  const repo = options.repoId !== undefined ? null : repoIdentityForReading(options.cwd ?? process.cwd());
  const scopeRepoId = options.repoId !== undefined ? options.repoId : (repo?.repoId ?? null);
  const repoLabel = repo?.repoLabel ?? null;
  const resources = (options.readResources ?? readLocalResourceReadiness)({
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    now: nowDate,
    repoId: scopeRepoId,
    includeMachineWide: true,
  });

  return withExistingHistory(
    options.directory,
    (database) => {
      const machine = readMachinePosture(database, nowMs, options.machinePosture);
      const projects = projectFoldOn(database, options.merges);
      const repoIds = scopeRepoId === null ? null : projects.membersOf(scopeRepoId);
      const conditions = [
        DISPLAYABLE_SESSION_SQL,
        "last_event_at >= ?",
        "last_event_at <= ?",
      ];
      const values: Array<string | number> = [sinceIso, nowIso];
      if (repoIds !== null) {
        conditions.push(`repo_id IN (${repoIds.map(() => "?").join(", ")})`);
        values.push(...repoIds);
      }
      // One snapshot, or a session that names its parent and edits as this reads counts
      // as an agent of another tree. The machine is read before it, as it may be sampled.
      const { activeEntries, overlaps, quotaHeadroom, integrity } = withReadSnapshot(database, (snapshot) => {
        const sessions = (
          snapshot
            .prepare(
              `SELECT * FROM local_session
                WHERE ${conditions.join(" AND ")}
                ORDER BY last_event_at DESC, session_id ASC
                LIMIT 100`,
            )
            .all(...values) as Array<Record<string, unknown>>
        ).map((row) => projects.labelled(mapLocalSessionRow(row, NO_USAGE_SHOWN)));

        const activeEntries = sessions
          .map((row) => ({
            row,
            status: localSessionRowToSummary(row, nowMs, null).status,
          }))
          .filter((entry) => entry.status !== "ended");

        const active = activeEntries.map((entry) => entry.row);
        return {
          activeEntries,
          overlaps: readFileOverlapsOn(snapshot, {
            active,
            lineage: readSessionLineageOn(snapshot, sessions, active),
            until: nowIso,
          }),
          quotaHeadroom: readQuotaHeadroomOn(snapshot, nowMs),
          integrity: readIntegrityCountsOn(snapshot, {
            since: sinceIso,
            until: nowIso,
            repoIds,
          }),
        };
      });
      const { recentVerification, recentUncheckedEdits, recentHygieneWarning } = integrity;

      // A session that waits for the developer does no work, so it is not listed as active.
      // The overlaps above still have it: its edits are in the tree.
      const atWork = activeEntries.filter(({ row }) => row.status !== "needs-you");
      const activeSessions = atWork.map(({ row, status }) => ({
        sessionId: row.sessionId,
        agent: row.agent,
        repoLabel: row.repoLabel,
        status,
        parentSessionId: row.parentSessionId ?? null,
        depth: row.depth ?? 0,
      }));
      const activeSubagents = activeSessions.filter(
        (s) => s.parentSessionId !== null,
      ).length;

      const activeFileCollisions = overlaps.reduce(
        (total, group) => total + group.overlappingFileCount,
        0,
      );
      const collisions = overlaps.map((group) => ({
        repoLabel: group.sessions[0]!.repoLabel,
        overlappingFileCount: group.overlappingFileCount,
        sessionIds: group.sessions.map((row) => row.sessionId),
        agents: group.agents,
        sameRootTree: group.sameRootTree,
      }));

      const readiness = evaluatePreflightReadiness({
        machine,
        collisions,
        activeSessionCount: activeSessions.length,
        quotaHeadroom,
        recentVerification,
        recentUncheckedEdits,
        recentHygieneWarning,
        resources,
      });

      const recommendation: PreflightRecommendation =
        machine.saturated === true
          ? "caution_machine_full"
          : activeFileCollisions > 0
            ? "caution_contention"
            : recentUncheckedEdits
              ? "reverify_recent_stale"
              : "proceed";

      return {
        status: readiness.status,
        verdict: readiness.verdict,
        blockingReasons: readiness.blockingReasons,
        cautionReasons: readiness.cautionReasons,
        recommendation,
        repoLabel,
        machine,
        resources,
        activeSessions,
        activeSubagents,
        awaitingInputCount: activeEntries.length - atWork.length,
        activeFileCollisions,
        collidingAgents: [...new Set(overlaps.flatMap((group) => group.agents))].sort(),
        collisions,
        quotaHeadroom,
        recentVerification,
      };
    },
    () => {
      const machine = readMachinePosture(null, nowMs, options.machinePosture);
      const recentVerification = {
        checkedSessionCount: 0,
        cleanCount: 0,
        staleVerificationCount: 0,
        hygieneWarningCount: 0,
        unverifiedCount: 0,
      };
      const readiness = evaluatePreflightReadiness({
        machine,
        collisions: [],
        activeSessionCount: 0,
        quotaHeadroom: [],
        recentVerification,
        recentUncheckedEdits: false,
        recentHygieneWarning: false,
        resources,
      });
      return {
        status: readiness.status,
        verdict: readiness.verdict,
        blockingReasons: readiness.blockingReasons,
        cautionReasons: readiness.cautionReasons,
        recommendation:
          machine.saturated === true ? "caution_machine_full" : "proceed",
        repoLabel,
        machine,
        resources,
        activeSessions: [],
        activeSubagents: 0,
        awaitingInputCount: 0,
        activeFileCollisions: 0,
        collidingAgents: [],
        collisions: [],
        quotaHeadroom: [],
        recentVerification,
      };
    },
  );
}
