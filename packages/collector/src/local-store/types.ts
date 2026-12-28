/**
 * Shared constants, row types, transaction helper, and session-row mappers
 * for local SQLite history storage.
 */
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { UsageCountedSince, UsagePartial } from "@seorak/types";
import type { UsageReading } from "../usage-counting.ts";


export const LOCAL_HISTORY_SCHEMA_VERSION = 19;
export const LOCAL_SESSION_SYNC_CADENCE_MS = 5 * 60 * 1000;
export const SQLITE_BUSY_TIMEOUT_MS = 5_000;

export interface LocalHistoryCounts {
  events: number;
  sessions: number;
  completedSessions: number;
  pendingSessions: number;
  pendingTransitions: number;
  pendingHours: number;
}

export interface LocalSessionRow {
  sessionId: string;
  revision: number;
  startedAt: string;
  lastEventAt: string;
  endedAt: string | null;
  repoId: string;
  repoLabel: string;
  agent: string;
  status: "active" | "needs-you" | "ended";
  eventCount: number;
  toolCallCount: number;
  erroredToolCallCount: number;
  promptCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The priced part of the session's cost; null when nothing in it priced. */
  costUsd: number | null;
  /** True when `costUsd` leaves out usage of a model without a list price. A reader that
   *  cannot say so shows no cost; `partial` says it. */
  costPartial?: true;
  parentSessionId?: string | null;
  rootSessionId?: string | null;
  depth?: number;
  /** Set when usage of this session was left out. It has no total then: its tokens
   *  read 0 and its cost null, whatever is stored. */
  usageCountedSince?: UsageCountedSince[];
  /** What its tokens and its cost lack, as far as the reading of this row knows. */
  partial?: UsagePartial;
}

export interface LocalHourRow {
  bucket: string;
  sessionId: string;
  revision: number;
  agent: string;
  eventCount: number;
  toolCallCount: number;
  erroredToolCallCount: number;
  promptCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
}

export interface LocalTransitionRow {
  eventId: string;
  sessionId: string;
  at: string;
  transition: "started" | "needs-you" | "resumed" | "completed";
}

export function transaction<T>(database: DatabaseSync, operation: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the operation failure. Closing the connection releases locks.
    }
    throw error;
  }
}

/** An open history as far as a function asks it that only prepares statements. */
export type Preparing = Pick<DatabaseSync, "prepare">;

/**
 * `database` with a `prepare` that compiles each text once. For the statements that run for
 * every event, which cost more to compile than to run. Only for `get`, `run` and `all`: two
 * callers would share one `iterate`.
 *
 * Whoever opened the history makes one for that opening and drops it with the history. A
 * statement keeps its database in memory, so nothing that lives longer may hold this.
 */
export function keepingStatements(database: DatabaseSync): Preparing {
  const known = new Map<string, StatementSync>();
  return {
    prepare(sql) {
      let statement = known.get(sql);
      if (statement === undefined) known.set(sql, (statement = database.prepare(sql)));
      return statement;
    },
  };
}

/**
 * The SQL form of "this row is a real session a person had".
 *
 * `projectEvent` opens a `local_session` row for ANY event whose session it has
 * not seen, filling `repo_id`/`repo_label` with empty strings - because a
 * non-`session.start` event carries no repo identity. The daemon's momentum
 * sweep emits `git.momentum` under the synthetic id `daemon-momentum`
 * (repo-sweep.ts), so that sweep manufactures a session row nobody ever ran, and
 * it renders as "Unlabelled project" with a zero-filled everything.
 *
 * The worker refuses exactly these rows: `isDisplayableSession` tests the
 * repoId against a 64-hex salted id (worker/src/sessions.ts). Local reads
 * carried no such test, so `seorak local report` and the local session list
 * over-counted sessions against the hosted answer - the two halves of one
 * product disagreeing about how many sessions the user ran, with the local half
 * wrong.
 *
 * Applied in the READ path, deliberately: the raw rows stay in the database
 * because history.sqlite is the permanent authority and pruning it to fix a
 * presentation rule would be the wrong direction of loss.
 */
export const DISPLAYABLE_SESSION_SQL =
  "length(repo_id) = 64 AND repo_id NOT GLOB '*[^0-9a-f]*'";

/** The predicate above, for rows already in memory. */
export function isDisplayableLocalSession(repoId: string): boolean {
  return /^[0-9a-f]{64}$/.test(repoId);
}

/**
 * The SQL form of "this session MEASURED something".
 *
 * Deliberately NOT folded into `DISPLAYABLE_SESSION_SQL`. That constant is the
 * refusal of a row nobody ever ran, and it governs the reaper and the
 * intervention engine as well as the read models: a session that measured
 * nothing is still a real row to reap and a real session to intervene on, and
 * `localHistoryCounts` must keep reporting the true row count because it
 * describes the database rather than the work. This one governs COUNTS only.
 *
 * What it refuses is a session that opened and did nothing. Claude Desktop
 * spawns short-lived Claude Code processes, so a `session.start` with no
 * `tool.call` between it and its `session.end` is an ordinary, frequent shape:
 * on one machine 93% of a day's sessions had it, and `usage.totals.sessions`
 * read 2930 over a week where 1202 sessions had measured anything.
 *
 * ONE LEG, because no column on this table holds the other. Codex reports money
 * at SESSION scope, so a carrier-priced session with zero tool calls is real
 * spend and must still count  -  the CALLER unions those ids in from the carrier
 * it already holds. `sessionMeasuredWork` (@seorak/types) states the whole rule,
 * both legs, and is what the worker applies to the same question.
 */
export const MEASURED_SESSION_SQL = "tool_call_count > 0";

/** The ONE place a `local_session` row becomes a typed row. Exported so the
 *  local read models project from the same mapping the store's own queries do,
 *  rather than each re-deriving column names and the cost-known rule. The usage
 *  reading is required, so that no caller shows stored totals without choosing to. */
export function mapLocalSessionRow(
  row: Record<string, unknown>,
  usage: UsageReading,
): LocalSessionRow {
  return mapSession(row, usage);
}

/**
 * The cost of a session by the rule `sessionToSummary` prices a hosted one with:
 * count what a list price covers. `cost_usd` has only ever summed that part, and
 * `cost_known` is 0 once any usage had no price. A row of an older build can still say
 * 1 where one call or snapshot mixed priced models with unpriced ones.
 */
function sessionCost(
  row: Record<string, unknown>,
): Pick<LocalSessionRow, "costUsd" | "costPartial"> {
  const costUsd = Number(row.cost_usd);
  if (Number(row.cost_known) === 1) return { costUsd };
  return costUsd > 0 ? { costUsd, costPartial: true } : { costUsd: null };
}

export function mapSession(
  row: Record<string, unknown>,
  usage: UsageReading,
): LocalSessionRow {
  return usage.session({
    sessionId: String(row.session_id),
    revision: Number(row.revision),
    startedAt: String(row.started_at),
    lastEventAt: String(row.last_event_at),
    endedAt: row.ended_at === null ? null : String(row.ended_at),
    repoId: String(row.repo_id),
    repoLabel: String(row.repo_label),
    agent: String(row.agent),
    status:
      row.ended_at !== null
        ? "ended"
        : Number(row.awaiting_input) === 1
          ? "needs-you"
          : "active",
    eventCount: Number(row.event_count),
    toolCallCount: Number(row.tool_call_count),
    erroredToolCallCount: Number(row.errored_tool_call_count),
    promptCount: Number(row.prompt_count),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    cacheReadTokens: Number(row.cache_read_tokens),
    cacheWriteTokens: Number(row.cache_write_tokens),
    ...sessionCost(row),
    ...(row.parent_session_id !== null && row.parent_session_id !== undefined
      ? { parentSessionId: String(row.parent_session_id) }
      : {}),
    ...(row.root_session_id !== null && row.root_session_id !== undefined
      ? { rootSessionId: String(row.root_session_id) }
      : {}),
    ...(typeof row.depth === "number" && row.depth > 0
      ? { depth: Number(row.depth) }
      : {}),
  });
}

