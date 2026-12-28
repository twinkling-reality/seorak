import type { DatabaseSync } from "node:sqlite";
import {
  NON_REPO_PROJECT_ID,
  resolveCapabilities,
  unreadUsageEventId,
  type AgentId,
  type Intervention,
  type NotificationAgentEvidence,
  type NotificationSettings,
  type ProjectMerges,
  type SessionIntegrityEvent,
  type ToolCallEvent,
  type VerificationCheckKind,
} from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { openFailuresBehind } from "../integrity/receipt.ts";
import { LOCAL_INTERVENTION_WINDOW_MS } from "../local-intervention-store.ts";
import { localSessionCapabilities } from "../local-projection.ts";
import { sessionUsageReader, sumOfSteps } from "../local-readings/session-usage.ts";
import { EVENT_TIME_SQL, storedTime } from "../local-store/event-time.ts";
import { mapLocalSessionRow } from "../local-store/types.ts";
import { projectFoldOn } from "../project-fold.ts";
import { LeftOutUsage, countedSum, usageReading } from "../usage-counting.ts";
import {
  STALE_VERIFICATION_FIRE_HORIZON_MS,
  type LocalStuckLoopRuns,
} from "./evaluators.ts";
import { emptyStuckLoopState, foldStuckLoopCall, stuckLoopRunsAt } from "./stuck-loop.ts";

const SESSION_CALLS_SQL = `
  SELECT payload_json, captured_at, local_seq FROM local_event
   WHERE session_id = ? AND kind = 'tool.call'
   ORDER BY ${EVENT_TIME_SQL}, local_seq
`;

// The list repeats the condition of idx_local_event_session_kind_at, as in resumed.ts.
const LAST_END_SQL = `
  SELECT ${EVENT_TIME_SQL} AS ended_at, local_seq FROM local_event
   WHERE session_id = ? AND kind = 'session.end'
     AND kind IN ('session.delta', 'session.end', 'session.integrity', 'session.linesurvival')
   ORDER BY ended_at DESC, local_seq DESC
   LIMIT 1
`;

const RECENT_INTEGRITY_SQL = `
  SELECT payload_json FROM local_event
   WHERE kind = 'session.integrity'
     AND at > ?
     AND at <= ?
   ORDER BY at, local_seq
`;

// The ledger is the outer row: a sweep asks every time, and only once a day is it told.
const UNTOLD_CHECKS_SQL = `
  SELECT payload_json FROM (
    SELECT 1 WHERE NOT EXISTS (
      SELECT 1 FROM local_intervention_fire
       WHERE dedupe_key = ? AND triggered_at > ? AND triggered_at <= ?)
   ) CROSS JOIN local_event
   WHERE session_id = ? AND kind = 'tool.call'
     AND json_extract(payload_json, '$.verificationKind') IS NOT NULL
   ORDER BY ${EVENT_TIME_SQL}, local_seq
`;

/** One fire of a kind for each session and day. */
export const sessionFireKey = (kind: Intervention["kind"], sessionId: string): string =>
  `session:${kind}:${sessionId}`;

/** A tool call, with the time its row was stored and its place in that order. */
export interface StoredToolCall extends ToolCallEvent {
  capturedAt: string;
  localSeq: number;
}

export function readOrderedSessionCalls(
  database: DatabaseSync,
  sessionId: string,
): StoredToolCall[] {
  const calls: StoredToolCall[] = [];
  const statement = database.prepare(SESSION_CALLS_SQL) as unknown as {
    iterate(...values: string[]): Iterable<unknown>;
  };
  for (const row of statement.iterate(sessionId)) {
    const { payload_json, captured_at, local_seq } = row as {
      payload_json?: unknown;
      captured_at?: unknown;
      local_seq?: unknown;
    };
    let event = null;
    try {
      event = parseSessionEvent(JSON.parse(String(payload_json)));
    } catch {
      event = null;
    }
    if (event !== null && event.kind === "tool.call") {
      calls.push({ ...event, capturedAt: String(captured_at), localSeq: Number(local_seq) });
    }
  }
  return calls;
}

/**
 * The calls after the last end a session reported, by the times of both. A retry loop
 * does not go on across an end, and a report that arrived late changes nothing about
 * which calls came after it.
 */
export function callsSinceEnd(
  database: DatabaseSync,
  sessionId: string,
  calls: readonly StoredToolCall[],
): readonly StoredToolCall[] {
  const end = database.prepare(LAST_END_SQL).get(sessionId) as
    | { ended_at: string; local_seq: number }
    | undefined;
  if (end === undefined) return calls;
  return calls.filter((call) => {
    const at = storedTime(call.at);
    if (at > end.ended_at) return true;
    // An end the clock had not reached yet was written before it was set back.
    return (
      call.localSeq > end.local_seq && (at === end.ended_at || end.ended_at > call.capturedAt)
    );
  });
}

export function stuckLoopRunsFromCalls(
  calls: readonly StoredToolCall[],
  nowMs: number,
): LocalStuckLoopRuns {
  const state = emptyStuckLoopState();
  // A call stored before the device clock was set back carries a time still to come.
  const now = new Date(nowMs).toISOString();
  for (const call of calls) {
    foldStuckLoopCall(state, call, Date.parse(call.capturedAt) > nowMs ? now : call.capturedAt);
  }
  return stuckLoopRunsAt(state, nowMs);
}

/**
 * One ordered pass over a session's tool calls, reading all three retry shapes
 * at once.
 */
export function localStuckLoopRuns(
  database: DatabaseSync,
  sessionId: string,
  nowMs: number,
): LocalStuckLoopRuns {
  const calls = readOrderedSessionCalls(database, sessionId);
  return stuckLoopRunsFromCalls(callsSinceEnd(database, sessionId, calls), nowMs);
}

/**
 * The checks that a stored receipt leaves open, by the calls of its run, for an alert that
 * has not fired yet. None when it has, or when no stored call shows the failure.
 */
export function untoldOpenFailures(
  database: DatabaseSync,
  { sessionId, receipt }: SessionIntegrityEvent,
  nowMs: number,
): VerificationCheckKind[] {
  if (receipt.lastVerificationPassed !== false) return [];
  const since = new Date(nowMs - LOCAL_INTERVENTION_WINDOW_MS).toISOString();
  const rows = database
    .prepare(UNTOLD_CHECKS_SQL)
    .all(
      sessionFireKey("stale_verification", sessionId),
      since,
      new Date(nowMs).toISOString(),
      sessionId,
    ) as Array<{ payload_json: string }>;
  const checks = rows.flatMap(({ payload_json }) => {
    try {
      return parseSessionEvent(JSON.parse(payload_json)) ?? [];
    } catch {
      return [];
    }
  });
  return openFailuresBehind(receipt, checks);
}

export function localSessionTurnEndedAt(
  database: DatabaseSync,
  sessionId: string,
): string | null {
  const row = database
    .prepare("SELECT ended_at FROM local_session_turn WHERE session_id = ?")
    .get(sessionId) as { ended_at?: unknown } | undefined;
  return typeof row?.ended_at === "string" ? row.ended_at : null;
}

export function readRecentIntegrityWinners(
  database: DatabaseSync,
  nowMs: number,
): Map<string, SessionIntegrityEvent> {
  const sinceIso = new Date(nowMs - STALE_VERIFICATION_FIRE_HORIZON_MS).toISOString();
  const untilIso = new Date(nowMs).toISOString();
  const winners = new Map<string, SessionIntegrityEvent>();
  const statement = database.prepare(RECENT_INTEGRITY_SQL) as unknown as {
    iterate(...values: string[]): Iterable<unknown>;
  };
  for (const row of statement.iterate(sinceIso, untilIso)) {
    let event = null;
    try {
      event = parseSessionEvent(
        JSON.parse(String((row as { payload_json?: unknown }).payload_json)),
      );
    } catch {
      event = null;
    }
    if (event !== null && event.kind === "session.integrity") {
      winners.set(event.sessionId, { ...event, at: storedTime(event.at) });
    }
  }
  return winners;
}

export interface StoredSessionContext {
  evidence: NotificationAgentEvidence;
  project: string;
}

export function resolveStoredSessionContext(
  database: DatabaseSync,
  sessionId: string,
  cache: Map<string, StoredSessionContext>,
): StoredSessionContext {
  const hit = cache.get(sessionId);
  if (hit !== undefined) return hit;
  const row = database
    .prepare("SELECT agent, repo_label FROM local_session WHERE session_id = ?")
    .get(sessionId) as { agent?: unknown; repo_label?: unknown } | undefined;
  const agent: AgentId = typeof row?.agent === "string" ? row.agent : "unknown";
  const project = typeof row?.repo_label === "string" ? row.repo_label : "";
  const capabilities =
    agent === "unknown"
      ? resolveCapabilities("unknown", undefined)
      : localSessionCapabilities(database, sessionId);
  const context: StoredSessionContext = {
    evidence: { agent, capabilities },
    project,
  };
  cache.set(sessionId, context);
  return context;
}

interface SessionSpend {
  repoId: string;
  repoLabel: string;
  costUsd: number;
}

/**
 * What each session of today used today. A session row holds the cost of a whole life,
 * so it answers only for a session that began today and has a total. The others are read
 * from their events.
 */
function spendTodayBySession(
  database: DatabaseSync,
  sinceIso: string,
  nowIso: string,
): { sessions: SessionSpend[]; leftOut: LeftOutUsage } {
  const usage = usageReading(database);
  const leftOut = new LeftOutUsage();
  const stepsOf = sessionUsageReader(database, usage);
  // A turn without a tool call sends its running total alone, which moves no `last_event_at`.
  const rows = database
    .prepare(
      `SELECT * FROM local_session
        WHERE (last_event_at >= ?1 AND last_event_at <= ?2)
           OR session_id IN (
             SELECT session_id FROM local_event
              WHERE kind = 'session.tokens' AND at >= ?1 AND at <= ?2)`,
    )
    .all(sinceIso, nowIso) as Array<Record<string, unknown>>;
  const sessions: SessionSpend[] = [];
  for (const raw of rows) {
    const row = mapLocalSessionRow(raw, usage);
    // A gap that ends before today took nothing out of what today adds up.
    for (const { agent, since } of row.usageCountedSince ?? []) {
      if (since >= sinceIso) leftOut.note(agent, row.sessionId, since);
    }
    // Left-out usage can be why a row has no known cost, so such a session is not
    // passed over for it.
    const hasTotal = row.usageCountedSince === undefined;
    if (hasTotal && row.costUsd === null) continue;
    sessions.push({
      repoId: row.repoId,
      repoLabel: row.repoLabel,
      costUsd:
        row.costUsd !== null && row.startedAt >= sinceIso
          ? row.costUsd
          : sumOfSteps(stepsOf(row.sessionId, sinceIso, nowIso)).costUsd,
    });
  }
  return { sessions, leftOut };
}

/** Measured spend since the local day began, at both cost grains. A session that
 *  also used an unpriced model counts with its priced part. */
export function localSpendToday(
  database: DatabaseSync,
  sinceIso: string,
  nowIso: string,
): number | null {
  return localSpendTodayByProject(database, sinceIso, nowIso).totalUsd;
}

export interface LocalProjectSpendRow {
  repoId: string;
  project: string;
  costUsd: number;
}

/**
 * Per-project measured spend since the local day began, alongside total measured spend
 * today, a project with those that `merges` fold into it. The total is what counted, so a
 * cap it crosses is crossed. A share of it would be a share of an unknown whole, so no
 * project is listed while a session of today has usage left out, or a call of today has
 * usage that could not be read.
 */
export function localSpendTodayByProject(
  database: DatabaseSync,
  sinceIso: string,
  nowIso: string,
  merges?: ProjectMerges,
): { totalUsd: number | null; projects: LocalProjectSpendRow[] } {
  const { sessions, leftOut } = spendTodayBySession(database, sinceIso, nowIso);
  if (sessions.length === 0) return { totalUsd: null, projects: [] };
  let totalUsd = 0;
  const fold = projectFoldOn(database, merges);
  const byRepo = new Map<string, LocalProjectSpendRow>();
  for (const session of sessions) {
    const { repoId, repoLabel, costUsd } = fold.labelled(session);
    totalUsd += costUsd;
    if (!repoId || repoId === NON_REPO_PROJECT_ID || costUsd <= 0) continue;
    const row = byRepo.get(repoId) ?? { repoId, project: "", costUsd: 0 };
    row.costUsd += costUsd;
    // One repository can have had two names. The last in the alphabet stands for it.
    if (repoLabel.trim() > row.project) row.project = repoLabel.trim();
    byRepo.set(repoId, row);
  }
  const projects = [...byRepo.values()]
    .map((row) => ({ ...row, project: row.project || row.repoId.slice(0, 12) }))
    .sort((a, b) => (a.repoId < b.repoId ? -1 : 1));
  return {
    totalUsd: countedSum(totalUsd, leftOut.any),
    projects: leftOut.any || isAnyUnread(database, sinceIso, nowIso) ? [] : projects,
  };
}

/** Asks the index of the event ids, where such calls stand side by side and are few. */
function isAnyUnread(database: DatabaseSync, sinceIso: string, nowIso: string): boolean {
  const row = database
    .prepare(
      `SELECT 1 FROM local_event
        WHERE event_id >= ? AND event_id < ? AND ${EVENT_TIME_SQL} BETWEEN ? AND ? LIMIT 1`,
    )
    .get(unreadUsageEventId(""), unreadUsageEventId("~"), sinceIso, nowIso);
  return row !== undefined;
}

export function isLocalProjectSpendShareActive(settings: NotificationSettings): boolean {
  if (settings.signals.project_spend_share?.enabled === true) return true;
  for (const project of Object.values(settings.perProject)) {
    if (!project.muted && project.overrides?.project_spend_share?.enabled === true) {
      return true;
    }
  }
  return false;
}

const INTERVENTION_KEYS = new Set([
  "kind",
  "sessionId",
  "project",
  "repoId",
  "triggeredAt",
  "signalLabel",
  "body",
  "deepLink",
  "interruptionLevel",
  "held",
]);

/** Strict enough that a row written by a future version cannot be half-read. */
export function isIntervention(value: unknown): value is Intervention {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!INTERVENTION_KEYS.has(key)) return false;
  }
  return (
    typeof record.kind === "string" &&
    typeof record.sessionId === "string" &&
    typeof record.project === "string" &&
    typeof record.repoId === "string" &&
    typeof record.triggeredAt === "string" &&
    typeof record.signalLabel === "string" &&
    typeof record.body === "string" &&
    typeof record.deepLink === "string" &&
    (record.interruptionLevel === "passive" ||
      record.interruptionLevel === "active" ||
      record.interruptionLevel === "timeSensitive") &&
    (record.held === undefined || typeof record.held === "boolean")
  );
}
