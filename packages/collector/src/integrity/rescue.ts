/**
 * rescue.ts -- Cross-agent and cross-session rescue attribution detector over
 * collector SQLite (ADR 010).
 *
 * Identifies when a session modifies and verifies/ships files that were touched within
 * the preceding 24 hours by an errored, reverted, abandoned, or unverified session in the
 * same git repository outside the current subagent DAG. A session that leaves a failed
 * check of its own open rescues nothing.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  ABANDONED_THRESHOLD_MS,
  NON_REPO_PROJECT_ID,
  type AgentId,
  type SessionDeltaEvent,
  type SessionEvent,
  type SessionIntegrityEvent,
  type SessionTurnEvent,
  type ToolCallEvent,
} from "@seorak/types";
import { commitsLandedIn } from "../landed-commits.ts";
import { eventTimeMs } from "../local-store/event-time.ts";
import {
  DISPLAYABLE_SESSION_SQL,
  isDisplayableLocalSession,
  mapLocalSessionRow,
  type LocalSessionRow,
} from "../local-store/types.ts";
import { loadRepoIdentityLedger, neverRepoIdsIn } from "../repo-identity.ts";
import { buildLineageResolver } from "./contention.ts";
import {
  classifyEditToolName,
  foldRunReceipt,
  openFailuresOf,
  type RunReceiptState,
} from "./receipt.ts";
import { runPayloadsIn, storedEventOf } from "./run-rows.ts";
import { NO_USAGE_SHOWN } from "../usage-counting.ts";

export const RESCUE_LOOKBACK_WINDOW_MS = 24 * 60 * 60 * 1000;

const BOUNDED_AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The events that tell trouble, next to the run's own calls. */
const CANDIDATE_KINDS = [
  "session.integrity",
  "session.delta",
  "session.turn",
  "session.end",
] as const;
const TROUBLED_RAW_END_REASONS: ReadonlySet<string> = new Set([
  "error",
  "abandoned",
  "interrupted",
]);

export interface DetectCrossAgentRescueParams {
  sessionId: string;
  agent: AgentId;
  repoId: string | null;
  editedFileIds: ReadonlySet<string>;
  verificationPassed: boolean;
  /** A check of this session failed and has not passed since, so it rescued nothing. */
  failureOpen?: boolean;
  committedCount?: number;
  startedAtMs: number;
}

export interface CrossAgentRescueMatch {
  rescuedFromSessionId: string;
  rescuedFromAgent: AgentId;
  rescuedFilesCount: number;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface CandidateEvaluation {
  sessionId: string;
  agent: AgentId;
  rescuedFilesCount: number;
  isCrossAgent: boolean;
  lastEventAt: string;
  lastEventMs: number;
}

interface CandidateRun {
  overlappingFiles: ReadonlySet<string>;
  editLinesChanged: number;
  sawUndo: boolean;
  troubledEndReason: boolean;
  checks: RunReceiptState;
  integrity?: SessionIntegrityEvent;
  /** One for each time it ended. */
  deltas: SessionDeltaEvent[];
  turn?: SessionTurnEvent;
}

/** The later of two events. The second was stored later, so it wins a tie. */
function laterOf<Event extends SessionEvent>(held: Event | undefined, event: Event): Event {
  return held !== undefined && eventTimeMs(event.at) < eventTimeMs(held.at) ? held : event;
}

/**
 * What an earlier run says about its own trouble. It is read once and none of it is
 * kept, like the ending run itself, because it can be as long.
 */
function readCandidateRun(
  db: DatabaseSync,
  sessionId: string,
  editedFileIds: ReadonlySet<string>,
): CandidateRun {
  const overlappingFiles = new Set<string>();
  const run: Omit<CandidateRun, "checks" | "overlappingFiles"> = {
    editLinesChanged: 0,
    sawUndo: false,
    troubledEndReason: false,
    deltas: [],
  };

  function* calls(): Generator<ToolCallEvent> {
    for (const payload of runPayloadsIn(db, sessionId, CANDIDATE_KINDS)) {
      // An end reason that the event schema does not know still says that the run broke off.
      const raw = payload as { kind?: unknown; reason?: unknown } | null;
      if (
        raw?.kind === "session.end" &&
        typeof raw.reason === "string" &&
        TROUBLED_RAW_END_REASONS.has(raw.reason)
      ) {
        run.troubledEndReason = true;
      }
      const event = storedEventOf(payload);
      if (event?.kind === "session.integrity") run.integrity = laterOf(run.integrity, event);
      else if (event?.kind === "session.delta") run.deltas.push(event);
      else if (event?.kind === "session.turn") run.turn = laterOf(run.turn, event);
      if (event?.kind !== "tool.call") continue;
      if (event.undoKind !== undefined) run.sawUndo = true;
      if (classifyEditToolName(event.toolName) && event.errored !== true) {
        if (event.fileId !== undefined && editedFileIds.has(event.fileId)) {
          overlappingFiles.add(event.fileId);
        }
        run.editLinesChanged += (event.linesAdded ?? 0) + (event.linesRemoved ?? 0);
      }
      yield event;
    }
  }

  const checks = foldRunReceipt(calls(), { preserveSameTimestampOrder: true });
  return { ...run, overlappingFiles, checks };
}

/**
 * Detect whether `sessionId` rescued troubled or unverified prior work in the
 * same repository within the 24h lookback window.
 */
export function detectCrossAgentRescue(
  db: DatabaseSync,
  params: DetectCrossAgentRescueParams,
): CrossAgentRescueMatch | null {
  if (params.editedFileIds.size === 0 || params.failureOpen === true) return null;
  if (!params.verificationPassed && (params.committedCount ?? 0) <= 0) {
    return null;
  }
  if (
    params.repoId === null ||
    params.repoId === "" ||
    params.repoId === "__non_repo__" ||
    params.repoId === NON_REPO_PROJECT_ID ||
    !isDisplayableLocalSession(params.repoId)
  ) {
    return null;
  }
  if (!Number.isFinite(params.startedAtMs)) return null;

  const neverRepo = neverRepoIdsIn(loadRepoIdentityLedger().ledger);
  if (neverRepo.has(params.repoId)) return null;

  const lookbackStartMs = params.startedAtMs - RESCUE_LOOKBACK_WINDOW_MS;
  const lookbackStartIso = new Date(lookbackStartMs).toISOString();

  const rawSessions = db
    .prepare(
      `SELECT * FROM local_session
        WHERE repo_id = ?
          AND ${DISPLAYABLE_SESSION_SQL}
          AND (
            last_event_at >= ?
            OR session_id = ?
            OR parent_session_id IS NOT NULL
            OR root_session_id IS NOT NULL
            OR session_id IN (
              SELECT DISTINCT parent_session_id FROM local_session
               WHERE repo_id = ? AND parent_session_id IS NOT NULL
              UNION
              SELECT DISTINCT root_session_id FROM local_session
               WHERE repo_id = ? AND root_session_id IS NOT NULL
            )
          )`,
    )
    .all(
      params.repoId,
      lookbackStartIso,
      params.sessionId,
      params.repoId,
      params.repoId,
    ) as Array<Record<string, unknown>>;

  if (rawSessions.length === 0) return null;

  const sessionsById = new Map<string, LocalSessionRow>();
  for (const raw of rawSessions) {
    const row = mapLocalSessionRow(raw, NO_USAGE_SHOWN);
    sessionsById.set(row.sessionId, row);
  }

  const resolveLineage = buildLineageResolver(sessionsById);
  const currentRootId = resolveLineage(params.sessionId).rootId;

  const eligible: CandidateEvaluation[] = [];

  for (const candidate of sessionsById.values()) {
    if (candidate.sessionId === params.sessionId) continue;
    if (resolveLineage(candidate.sessionId).rootId === currentRootId) continue;
    if (!BOUNDED_AGENT_RE.test(candidate.agent)) continue;

    const startedMs = Date.parse(candidate.startedAt);
    const lastEventMs = Date.parse(candidate.lastEventAt);
    if (!Number.isFinite(startedMs) || !Number.isFinite(lastEventMs)) continue;
    if (lastEventMs < lookbackStartMs || startedMs > params.startedAtMs) {
      continue;
    }

    const { overlappingFiles, editLinesChanged, sawUndo, troubledEndReason, checks, ...latest } =
      readCandidateRun(db, candidate.sessionId, params.editedFileIds);
    if (overlappingFiles.size === 0) continue;
    const latestDelta = latest.deltas.reduce<SessionDeltaEvent | undefined>(laterOf, undefined);
    const commitsLanded = commitsLandedIn(latest.deltas);

    const integrityTroubled =
      latest.integrity?.receipt.status === "unverified" ||
      latest.integrity?.receipt.status === "stale_verification";

    const deltaUnshippedChurn =
      latestDelta !== undefined &&
      commitsLanded === 0 &&
      (latestDelta.linesAddedUncommitted +
        latestDelta.linesDeletedUncommitted >
        0 ||
        latestDelta.filesTouchedUncommitted > 0 ||
        editLinesChanged > 0);

    const verificationFailed = openFailuresOf(checks).length > 0;

    const abandonedUnverified =
      candidate.endedAt === null &&
      params.startedAtMs - lastEventMs >= ABANDONED_THRESHOLD_MS &&
      Object.keys(checks.editsSincePass).length === 0 &&
      // A run that never ended has reported nothing. One that ended without a count may
      // have shipped.
      (latest.deltas.length === 0 || commitsLanded === 0);

    const exhibitedTrouble =
      integrityTroubled ||
      sawUndo ||
      deltaUnshippedChurn ||
      verificationFailed ||
      troubledEndReason ||
      latest.turn?.outcome === "failed" ||
      abandonedUnverified;

    if (!exhibitedTrouble) continue;

    eligible.push({
      sessionId: candidate.sessionId,
      agent: candidate.agent,
      rescuedFilesCount: overlappingFiles.size,
      isCrossAgent: candidate.agent !== params.agent,
      lastEventAt: candidate.lastEventAt,
      lastEventMs,
    });
  }

  if (eligible.length === 0) return null;

  eligible.sort(
    (a, b) =>
      (b.isCrossAgent ? 1 : 0) - (a.isCrossAgent ? 1 : 0) ||
      b.rescuedFilesCount - a.rescuedFilesCount ||
      b.lastEventMs - a.lastEventMs ||
      cmp(b.lastEventAt, a.lastEventAt) ||
      cmp(a.sessionId, b.sessionId),
  );

  const winner = eligible[0]!;
  return {
    rescuedFromSessionId: winner.sessionId,
    rescuedFromAgent: winner.agent,
    rescuedFilesCount: winner.rescuedFilesCount,
  };
}
