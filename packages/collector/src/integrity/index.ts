/**
 * integrity/index.ts -- Deterministic run verification, local diff hygiene,
 * live cross-session contention, subagent DAGs, and cross-agent rescue engine
 * (ADR 010).
 */
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  NON_REPO_PROJECT_ID,
  NON_REPO_PROJECT_LABEL,
  type AgentId,
  type SessionDeltaEvent,
  type SessionEvent,
  type SessionHygieneFacts,
  type SessionIntegrityEvent,
  type SessionStartEvent,
} from "@seorak/types";
import { assertEmitSafe } from "../emit.ts";
import { repoIdentity, repoIdentityOrCwd } from "../git.ts";
import { commitsLandedIn } from "../landed-commits.ts";
import { eventTimeMs } from "../local-store/event-time.ts";
import { isDisplayableLocalSession } from "../local-store/types.ts";
import {
  buildLineageResolver,
  detectActiveContention,
  type ActiveContentionResult,
  type DetectActiveContentionOptions,
} from "./contention.ts";
import {
  inspectGitDiffHygiene,
  newFilesNotRead,
  whyDiffUnread,
  whyDiffUnreadAtEnd,
  type DiffUnread,
  type InspectGitDiffHygieneOptions,
} from "./diff-hygiene.ts";
import { scanUnifiedDiffHygiene } from "./diff-scan.ts";
import { runScope, runsThatWroteIn, writtenFilesOf } from "./new-files.ts";
import {
  classifyEditToolName,
  computeRunVerificationReceipt,
  editThrashFilesOf,
  emptySessionHygieneFacts,
  foldRunReceipt,
  hasPassingCheck,
  receiptFromState,
  resolveVerificationCallOutcome,
} from "./receipt.ts";
import {
  RESCUE_LOOKBACK_WINDOW_MS,
  detectCrossAgentRescue,
  type CrossAgentRescueMatch,
  type DetectCrossAgentRescueParams,
} from "./rescue.ts";

export {
  RESCUE_LOOKBACK_WINDOW_MS,
  buildLineageResolver,
  classifyEditToolName,
  computeRunVerificationReceipt,
  detectActiveContention,
  detectCrossAgentRescue,
  emptySessionHygieneFacts,
  inspectGitDiffHygiene,
  newFilesNotRead,
  runScope,
  runsThatWroteIn,
  writtenFilesOf,
  resolveVerificationCallOutcome,
  scanUnifiedDiffHygiene,
  whyDiffUnread,
  whyDiffUnreadAtEnd,
  type ActiveContentionResult,
  type DiffUnread,
  type CrossAgentRescueMatch,
  type DetectActiveContentionOptions,
  type DetectCrossAgentRescueParams,
  type InspectGitDiffHygieneOptions,
};

export interface DeriveSessionIntegrityEventParams {
  sessionId: string;
  agent: AgentId;
  repoId: string | null;
  repoLabel?: string | null;
  /** The run's own events, read once; any other session's are left out. */
  events: Iterable<SessionEvent>;
  cwd?: string;
  baseSha?: string | null;
  /** Whether the diff has edits to hold. Without it, whether the run has any. */
  edited?: boolean | undefined;
  /** When the work in the diff began. Without it, everything in the diff counts. */
  since?: string | null | undefined;
  /** What is known of the diff already. It is not read again then. */
  hygiene?: SessionHygieneFacts | undefined;
  db?: DatabaseSync;
  preserveSameTimestampOrder?: boolean;
  at?: string;
  eventId?: string;
}

function sanitizeBoundedLabel(raw: string): string {
  const cleaned = raw.replace(/\\/g, "/");
  const segments = cleaned.split("/").filter((part) => part.length > 0);
  const last = segments.length > 0 ? segments[segments.length - 1]! : "";
  return last.slice(0, 255);
}

/** When the run began: its start, or its first stored event of any kind, or `events`. */
function inferStartedAtMs(
  sessionId: string,
  earliest: { startMs: number; anyMs: number },
  db: DatabaseSync,
  fallbackAtIso: string,
): number {
  if (Number.isFinite(earliest.startMs)) return earliest.startMs;
  const row = db
    .prepare("SELECT started_at FROM local_session WHERE session_id = ?")
    .get(sessionId) as { started_at?: unknown } | undefined;
  const storedMs = typeof row?.started_at === "string" ? Date.parse(row.started_at) : Number.NaN;
  if (Number.isFinite(storedMs)) return Math.min(storedMs, earliest.anyMs);
  if (Number.isFinite(earliest.anyMs)) return earliest.anyMs;
  const fallbackMs = Date.parse(fallbackAtIso);
  return Number.isFinite(fallbackMs) ? fallbackMs : Date.now();
}

/**
 * Derive, assemble, and emit-validate a `SessionIntegrityEvent` combining the
 * deterministic Run Verification Receipt, optional local git diff hygiene
 * inspection, and optional cross-agent rescue attribution.
 */
export function deriveSessionIntegrityEvent(
  params: DeriveSessionIntegrityEventParams,
): SessionIntegrityEvent {
  // The newest start: a run resumed in another repository belongs to that project.
  let startEvent: SessionStartEvent | undefined;
  let latestDelta: SessionDeltaEvent | undefined;
  const deltas: SessionDeltaEvent[] = [];
  const editedFileIds = new Set<string>();
  const earliest = {
    startMs: Number.POSITIVE_INFINITY,
    anyMs: Number.POSITIVE_INFINITY,
  };

  // The run is read once and no event is kept: it can hold hundreds of thousands. Its
  // events come in the order they were stored, so what is first or last goes by time.
  function* noted(): Generator<SessionEvent> {
    for (const event of params.events) {
      if (event.sessionId !== params.sessionId) continue;
      const ms = eventTimeMs(event.at);
      if (ms < earliest.anyMs) earliest.anyMs = ms;
      if (event.kind === "session.start") {
        if (startEvent === undefined || ms >= eventTimeMs(startEvent.at)) startEvent = event;
        if (ms < earliest.startMs) earliest.startMs = ms;
      } else if (event.kind === "session.delta") {
        if (latestDelta === undefined || ms >= eventTimeMs(latestDelta.at)) latestDelta = event;
        deltas.push(event);
      } else if (
        event.kind === "tool.call" &&
        classifyEditToolName(event.toolName) &&
        event.errored !== true &&
        event.fileId !== undefined &&
        event.fileId.length > 0
      ) {
        editedFileIds.add(event.fileId);
      }
      yield event;
    }
  }

  const receiptState = foldRunReceipt(noted(), {
    preserveSameTimestampOrder: params.preserveSameTimestampOrder === true,
    agent: params.agent,
  });
  const hygiene =
    params.hygiene ??
    (params.cwd !== undefined
      ? inspectGitDiffHygiene(params.cwd, {
          baseSha: params.baseSha ?? null,
          edited: params.edited ?? receiptState.editCalls > 0,
          editThrashFiles: editThrashFilesOf(receiptState),
          ...(params.db === undefined
            ? {}
            : { run: runScope(params.sessionId, params.since, params.db) }),
        })
      : undefined);

  const receipt = receiptFromState(receiptState, hygiene);

  const gitRepoFromCwd =
    params.cwd !== undefined ? repoIdentity(params.cwd) : null;
  const cwdFallbackIdentity =
    params.cwd !== undefined && gitRepoFromCwd === null
      ? repoIdentityOrCwd(params.cwd)
      : gitRepoFromCwd;

  let resolvedRepoId: string;
  if (
    typeof params.repoId === "string" &&
    isDisplayableLocalSession(params.repoId)
  ) {
    resolvedRepoId = params.repoId;
  } else if (
    startEvent !== undefined &&
    isDisplayableLocalSession(startEvent.repoId)
  ) {
    resolvedRepoId = startEvent.repoId;
  } else if (
    latestDelta !== undefined &&
    isDisplayableLocalSession(latestDelta.repoId)
  ) {
    resolvedRepoId = latestDelta.repoId;
  } else if (
    cwdFallbackIdentity !== null &&
    isDisplayableLocalSession(cwdFallbackIdentity.repoId)
  ) {
    resolvedRepoId = cwdFallbackIdentity.repoId;
  } else {
    resolvedRepoId = NON_REPO_PROJECT_ID;
  }

  let dbRepoLabel: string | undefined;
  if (params.db !== undefined) {
    const row = params.db
      .prepare("SELECT repo_label FROM local_session WHERE session_id = ?")
      .get(params.sessionId) as { repo_label?: unknown } | undefined;
    if (typeof row?.repo_label === "string" && row.repo_label.length > 0) {
      dbRepoLabel = row.repo_label;
    }
  }

  let resolvedRepoLabel: string;
  if (typeof params.repoLabel === "string") {
    resolvedRepoLabel = sanitizeBoundedLabel(params.repoLabel);
  } else if (startEvent !== undefined && startEvent.repoLabel.length > 0) {
    resolvedRepoLabel = sanitizeBoundedLabel(startEvent.repoLabel);
  } else if (latestDelta !== undefined && latestDelta.repoLabel.length > 0) {
    resolvedRepoLabel = sanitizeBoundedLabel(latestDelta.repoLabel);
  } else if (dbRepoLabel !== undefined) {
    resolvedRepoLabel = sanitizeBoundedLabel(dbRepoLabel);
  } else if (cwdFallbackIdentity !== null) {
    resolvedRepoLabel = sanitizeBoundedLabel(cwdFallbackIdentity.repoLabel);
  } else if (params.cwd !== undefined) {
    resolvedRepoLabel = sanitizeBoundedLabel(basename(params.cwd));
  } else if (resolvedRepoId === NON_REPO_PROJECT_ID) {
    resolvedRepoLabel = NON_REPO_PROJECT_LABEL;
  } else {
    resolvedRepoLabel = "";
  }

  const at = params.at ?? new Date().toISOString();
  const eventId =
    params.eventId !== undefined && params.eventId.length > 0
      ? params.eventId
      : randomUUID();

  let rescue: CrossAgentRescueMatch | null = null;
  if (params.db !== undefined) {
    const committedCount = commitsLandedIn(deltas) ?? 0;
    const verificationPassed =
      hasPassingCheck(receipt) &&
      receipt.lastVerificationPassed === true &&
      receipt.unverifiedEditsAfterCheck === 0;
    const startedAtMs = inferStartedAtMs(
      params.sessionId,
      earliest,
      params.db,
      at,
    );

    let rescueRepoId: string | null;
    if (params.repoId === "__non_repo__" || params.repoId === NON_REPO_PROJECT_ID) {
      rescueRepoId = params.repoId;
    } else if (
      typeof params.repoId === "string" &&
      isDisplayableLocalSession(params.repoId)
    ) {
      rescueRepoId = params.repoId;
    } else if (gitRepoFromCwd !== null) {
      rescueRepoId = gitRepoFromCwd.repoId;
    } else if (
      params.repoId === null &&
      params.cwd === undefined &&
      startEvent === undefined
    ) {
      rescueRepoId = null;
    } else if (params.cwd !== undefined && gitRepoFromCwd === null) {
      rescueRepoId = null;
    } else {
      rescueRepoId = resolvedRepoId;
    }

    rescue = detectCrossAgentRescue(params.db, {
      sessionId: params.sessionId,
      agent: params.agent,
      repoId: rescueRepoId,
      editedFileIds,
      verificationPassed,
      failureOpen: receipt.lastVerificationPassed === false,
      committedCount,
      startedAtMs,
    });
  }

  const event: SessionIntegrityEvent = {
    kind: "session.integrity",
    eventId,
    sessionId: params.sessionId,
    at,
    repoId: resolvedRepoId,
    repoLabel: resolvedRepoLabel,
    receipt,
    ...(rescue !== null
      ? {
          rescuedFromSessionId: rescue.rescuedFromSessionId,
          rescuedFromAgent: rescue.rescuedFromAgent,
          rescuedFilesCount: rescue.rescuedFilesCount,
        }
      : {}),
  };

  assertEmitSafe(event);
  return event;
}
