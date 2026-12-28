/**
 * Event append, incremental session/hour/transition projection, and launcher
 * metadata writes into `history.sqlite`.
 */
import type { DatabaseSync, StatementResultingChanges } from "node:sqlite";
import {
  ACCOUNT_REF_PATTERN,
  isUsageUnread,
  priceModels,
  type AccountRef,
  type SessionEvent,
} from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { EVENT_TIME_SQL, storedTime } from "./event-time.ts";
import { LAUNCHER_LABEL_PATTERN } from "./launcher-label.ts";
import { openLocalHistory } from "./schema.ts";
import {
  addUpAnew,
  gainedBy,
  noUsage,
  standsForAnother,
  usageOfCall,
  type UsageSum,
} from "./stored-total.ts";
import {
  LOCAL_SESSION_SYNC_CADENCE_MS,
  keepingStatements,
  transaction,
  type LocalTransitionRow,
  type Preparing,
} from "./types.ts";


function hourBucket(at: string): string {
  return at.slice(0, 13);
}

function eventCounters(event: SessionEvent): {
  toolCalls: number;
  erroredCalls: number;
  prompts: number;
} & UsageSum {
  if (event.kind === "tool.call") {
    return {
      toolCalls: 1,
      erroredCalls: event.errored === true ? 1 : 0,
      prompts: 0,
      ...usageOfCall(event),
    };
  }
  return {
    toolCalls: 0,
    erroredCalls: 0,
    prompts: event.kind === "session.prompt" ? 1 : 0,
    ...noUsage(),
  };
}

/** What the session's rows say before an event is folded in, as far as the event may change it. */
interface PriorSession {
  awaitingInput: boolean;
  hasEnded: boolean;
  /** Whether the event is at least as late as everything the session reported so far. */
  isNewest: boolean;
  /** Whether the developer typed a prompt after the event. */
  wasAnswered: boolean;
  /** Whether the event is an end that arrives late: the session started again, finished a
   *  tool call or ended after it. */
  wentOn: boolean;
}

/**
 * The transition an event makes, if any. A permission prompt starts a wait for the
 * developer. Whatever shows that the session went on ends it: a finished tool call, the
 * end of a turn or a typed prompt here, a new start or the end in the row itself.
 * A tool call that finishes after the end resumes the session too (`goesOn`).
 */
function transitionOf(
  event: SessionEvent,
  prior: PriorSession,
): LocalTransitionRow["transition"] | null {
  if (event.kind === "session.start") return "started";
  if (event.kind === "session.end") return prior.wentOn ? null : "completed";
  if (!prior.isNewest) return null;
  if (
    event.kind === "session.notification" &&
    event.notificationType === "permission_prompt"
  ) {
    return prior.hasEnded || prior.wasAnswered ? null : "needs-you";
  }
  if (event.kind === "tool.call" && (prior.awaitingInput || prior.hasEnded)) return "resumed";
  if (
    prior.awaitingInput &&
    (event.kind === "session.turn" || event.kind === "session.prompt")
  ) {
    return "resumed";
  }
  return null;
}

/** Whether a list price covers every model that used tokens here. */
function everyModelPriced(
  models: Extract<SessionEvent, { kind: "session.tokens" }>["models"],
): boolean {
  return (
    priceModels(models).priced &&
    models.every(
      (model) =>
        model.inputTokens +
          model.outputTokens +
          model.cacheReadTokens +
          model.cacheWriteTokens ===
          0 || priceModels([model]).priced,
    )
  );
}

function eventCostKnown(event: SessionEvent): boolean {
  if (event.kind === "session.tokens") return everyModelPriced(event.models);
  if (event.kind !== "tool.call") return true;
  if (isUsageUnread(event.eventId)) return false;
  if (event.models) return everyModelPriced(event.models);
  const tokens =
    event.inputTokens +
    event.outputTokens +
    event.cacheReadTokens +
    event.cacheWriteTokens;
  return tokens === 0 || event.costUsd > 0;
}

/**
 * Store one event. The row's `at` is the stored spelling of its time; the payload is
 * the event as sent, its own time included, because it is what sync and export ship.
 */
export function insertEvent(
  database: Preparing,
  event: SessionEvent,
  payload: string,
): boolean {
  const result = database
    .prepare(
      `
      INSERT OR IGNORE INTO local_event (
        event_id, session_id, kind, at, payload_json, captured_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      event.eventId,
      event.sessionId,
      event.kind,
      storedTime(event.at),
      payload,
      new Date().toISOString(),
    ) as StatementResultingChanges;
  return Number(result.changes) === 1;
}

/**
 * SQL: whether the time `next`, in the stored spelling, should replace the stored
 * time `kept`, which an older build may have written in another, compared as
 * instants with `op` (`>` for later, `<` for earlier, `>=` for at least as
 * late). A time SQLite cannot read replaces nothing, and a stored one it cannot
 * read is replaced by any it can.
 */
function replacesStoredTime(next: string, op: ">" | "<" | ">=", kept: string): string {
  return `(julianday(${next}) IS NOT NULL AND (julianday(${kept}) IS NULL OR julianday(${next}) ${op} julianday(${kept})))`;
}

/**
 * Whether an event moves a session's LIVENESS, or only carries data about it.
 *
 * The worker's `applyBatch` skips every non-lifecycle kind before the reducer
 * runs, and says why: `git.momentum` "carries a session's originating id but is
 * a cumulative per-repo snapshot", and reducing it "would bump liveness off a
 * repo metric". `session.tokens`, `session.delta` and `session.linesurvival`
 * ride the same skip  -  a cumulative snapshot, a git rollup and a survival check
 * are all facts ABOUT a session, none of them the session doing anything.
 *
 * This plane advanced `last_event_at` on all of them, and `last_event_at` is
 * what decides both windows the read model asks about: which sessions the
 * period HOLDS (`usage.totals.sessions` and every resident sum under it) and
 * how long a session has been silent (`statusFromSilence`, the live board). A
 * Codex session that stopped a week ago whose cumulative carrier was re-shipped
 * yesterday therefore counted as a session of THIS period and read as still
 * active  -  the "dead session shown as in flight" hole the reaper exists to
 * close, reopened one row lower down.
 */
function advancesLiveness(event: SessionEvent): boolean {
  return (
    event.kind === "session.start" ||
    event.kind === "tool.call" ||
    event.kind === "session.end" ||
    event.kind === "session.notification" ||
    // A turn ending is the agent reporting, exactly like a notification.
    event.kind === "session.turn"
  );
}

/**
 * Fold one event into the projection tables.
 *
 * `nowMs` is the CAPTURE instant, and it is the only clock this function reads.
 * It is not decoration: every `next_sync_at_ms` this writes is derived from it,
 * and `next_sync_at_ms` is what `readLocalManagedBacklog`/the compact-sync drain
 * compare their own "now" against to decide a row is due. Capture and drain
 * therefore have to be on ONE clock  -  a projection stamped from the wall clock
 * and a drain run at an injected instant will disagree, and a row stamped after
 * the drain's now is never due, so the backlog cannot empty. Defaulting to
 * `Date.now()` keeps the shipped path (one `appendEvent` per hook fire, drained
 * later by the daemon on the same wall clock) exactly as it was.
 */
export function projectEvent(
  database: Preparing,
  event: SessionEvent,
  nowMs: number = Date.now(),
): void {
  // Machine-wide rollups, episodic heavy commands, and provider-wide account quota
  // readings live in `local_event` (and machine state tables); they are non-lifecycle
  // and never open or mutate `local_session` rows (nor bump `local_integration_projection_epoch`).
  if (
    event.kind === "machine.load" ||
    event.kind === "machine.command" ||
    event.kind === "agent.quota"
  ) {
    return;
  }
  const counters = eventCounters(event);
  const costKnown = eventCostKnown(event);
  const now = nowMs;
  // Every time this keeps from the event is this one spelling (`storedTime`).
  const at = storedTime(event.at);
  // Events can arrive late. A late one still adds its counts, but a newer one already
  // told what the session is doing now, so it starts and ends no wait. Two events of one
  // instant count in arrival order. A kept time this computer's clock has not reached yet
  // was written before the clock was set back, and says nothing about the order.
  const row = database
    .prepare(
      `SELECT session.awaiting_input, session.ended_at IS NOT NULL AS has_ended,
              substr(session.started_at, 1, 13) AS start_hour,
              substr(session.ended_at, 1, 13) AS end_hour,
              (${replacesStoredTime(":at", ">=", "session.last_event_at")}
                OR julianday(session.last_event_at) > julianday(:clock)) AS is_newest,
              (julianday(prompt.prompted_at) > julianday(:at)
                AND julianday(prompt.prompted_at) <= julianday(:clock)) AS was_answered
         FROM local_session AS session
         LEFT JOIN local_session_prompt AS prompt ON prompt.session_id = session.session_id
        WHERE session.session_id = :session`,
    )
    .get({ at, clock: new Date(now).toISOString(), session: event.sessionId }) as
    | { awaiting_input: unknown; has_ended: unknown; start_hour: string; end_hour: string | null; is_newest: unknown; was_answered: unknown }
    | undefined;
  const isNewest = row === undefined || Number(row.is_newest) === 1;
  const prior: PriorSession = {
    awaitingInput: Number(row?.awaiting_input) === 1,
    hasEnded: Number(row?.has_ended) === 1,
    isNewest,
    wasAnswered: Number(row?.was_answered) === 1,
    wentOn:
      event.kind === "session.end" &&
      !isNewest &&
      database
        .prepare(
          `SELECT 1 FROM local_event AS later JOIN local_session AS session USING (session_id)
            WHERE session_id = ? AND later.kind IN ('session.start', 'tool.call', 'session.end')
              AND julianday(later.at) > julianday(?)
              AND (later.kind <> 'session.start'
                OR julianday(later.at) > julianday(session.started_at))
            LIMIT 1`,
        )
        .get(event.sessionId, at) !== undefined,
  };
  const transition = transitionOf(event, prior);
  const immediate = transition !== null;
  // A session goes on after its end event when it starts again under the same id (a
  // resume) or finishes a tool call later. A turn end or a notification can trail the
  // end of the process, so neither opens it.
  const goesOn = prior.isNewest && (event.kind === "session.start" || event.kind === "tool.call");
  if (event.kind === "session.start") {
    // The project is the one of the newest start by time, as the owner cell keeps it: an
    // older start that arrives late changes nothing about it.
    const names =
      database
        .prepare(
          `SELECT 1 FROM local_event
            WHERE kind = 'session.start' AND session_id = :session
              AND julianday(at) > julianday(:at) AND julianday(at) <= julianday(:clock)
            LIMIT 1`,
        )
        .get({ session: event.sessionId, at, clock: new Date(now).toISOString() }) === undefined;
    if (names) {
      // A session that moved to another repository leaves the old GitHub name behind.
      database
        .prepare(
          `DELETE FROM local_session_github_repository
            WHERE session_id = :session
              AND EXISTS (SELECT 1 FROM local_session AS session
                           WHERE session.session_id = :session AND session.repo_id <> :repo)`,
        )
        .run({ session: event.sessionId, repo: event.repoId });
    }
    database
      .prepare(
        `
        INSERT INTO local_session (
          session_id, revision, started_at, last_event_at, ended_at,
          repo_id, repo_label, agent, awaiting_input, event_count,
          tool_call_count, errored_tool_call_count, prompt_count,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          cost_usd, cost_known, dirty, next_sync_at_ms,
          parent_session_id, root_session_id, depth
        ) VALUES (?, 1, ?, ?, NULL, ?, ?, ?, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, ?, ?, ?, ?)
        ON CONFLICT (session_id) DO UPDATE SET
          revision = local_session.revision + 1,
          started_at = CASE
            WHEN ${replacesStoredTime("excluded.started_at", "<", "local_session.started_at")} THEN excluded.started_at
            ELSE local_session.started_at
          END,
          last_event_at = CASE
            WHEN ${replacesStoredTime("excluded.last_event_at", ">", "local_session.last_event_at")} THEN excluded.last_event_at
            ELSE local_session.last_event_at
          END,
          repo_id = CASE WHEN ? = 1 THEN excluded.repo_id ELSE local_session.repo_id END,
          repo_label = CASE WHEN ? = 1 THEN excluded.repo_label ELSE local_session.repo_label END,
          agent = CASE WHEN ? = 1 THEN excluded.agent ELSE local_session.agent END,
          ended_at = CASE WHEN ? = 1 THEN NULL ELSE local_session.ended_at END,
          awaiting_input = CASE WHEN ? = 1 THEN 0 ELSE local_session.awaiting_input END,
          event_count = local_session.event_count + 1,
          dirty = 1,
          archive_synced = 0,
          next_sync_at_ms = MIN(local_session.next_sync_at_ms, excluded.next_sync_at_ms),
          parent_session_id = COALESCE(excluded.parent_session_id, local_session.parent_session_id),
          root_session_id = COALESCE(excluded.root_session_id, local_session.root_session_id),
          depth = MAX(local_session.depth, excluded.depth)
      `,
      )
      .run(
        event.sessionId,
        at,
        at,
        event.repoId,
        event.repoLabel,
        event.agent,
        now,
        event.parentSessionId ?? null,
        event.rootSessionId ?? null,
        event.depth ?? 0,
        names ? 1 : 0,
        names ? 1 : 0,
        names ? 1 : 0,
        goesOn ? 1 : 0,
        goesOn ? 1 : 0,
      );
    // The first opt-in GitHub name the session carried in this repository, as the owner
    // cell keeps it: a re-ship or a resume in the same one changes nothing.
    if (names && event.githubRepository !== undefined) {
      database
        .prepare(
          `INSERT OR IGNORE INTO local_session_github_repository (
             session_id, github_repository, recorded_at
           ) VALUES (?, ?, ?)`,
        )
        .run(event.sessionId, event.githubRepository, at);
    }
    if (typeof event.startedIntoFullMachine === "boolean") {
      database
        .prepare(
          `INSERT OR IGNORE INTO local_session_machine_start (
             session_id, started_into_full_machine, recorded_at
           ) VALUES (?, ?, ?)`,
        )
        .run(event.sessionId, event.startedIntoFullMachine ? 1 : 0, at);
    }
    if (
      typeof event.accountRef === "string" &&
      ACCOUNT_REF_PATTERN.test(event.accountRef)
    ) {
      database
        .prepare(
          `INSERT OR IGNORE INTO local_session_account (
             session_id, account_ref, recorded_at
           ) VALUES (?, ?, ?)`,
        )
        .run(event.sessionId, event.accountRef, at);
    }
  } else {
    database
      .prepare(
        `
        INSERT INTO local_session (
          session_id, revision, started_at, last_event_at, ended_at,
          repo_id, repo_label, agent, awaiting_input, event_count,
          tool_call_count, errored_tool_call_count, prompt_count,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          cost_usd, cost_known, dirty, next_sync_at_ms
        ) VALUES (?, 1, ?, ?, ?, '', '', 'unknown', ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT (session_id) DO UPDATE SET
          revision = local_session.revision + 1,
          last_event_at = CASE
            WHEN ? = 1 AND ${replacesStoredTime("excluded.last_event_at", ">", "local_session.last_event_at")} THEN excluded.last_event_at
            ELSE local_session.last_event_at
          END,
          ended_at = CASE
            WHEN ? = 1 THEN NULL
            WHEN excluded.ended_at IS NULL THEN local_session.ended_at
            WHEN julianday(excluded.ended_at) IS NULL AND julianday(local_session.ended_at) IS NOT NULL THEN local_session.ended_at
            ELSE excluded.ended_at
          END,
          awaiting_input = CASE
            WHEN excluded.ended_at IS NOT NULL THEN 0
            WHEN ? = 'needs-you' THEN 1
            WHEN ? = 'resumed' THEN 0
            ELSE local_session.awaiting_input
          END,
          event_count = local_session.event_count + 1,
          tool_call_count = local_session.tool_call_count + excluded.tool_call_count,
          errored_tool_call_count = local_session.errored_tool_call_count + excluded.errored_tool_call_count,
          prompt_count = local_session.prompt_count + excluded.prompt_count,
          input_tokens = local_session.input_tokens + excluded.input_tokens,
          output_tokens = local_session.output_tokens + excluded.output_tokens,
          cache_read_tokens = local_session.cache_read_tokens + excluded.cache_read_tokens,
          cache_write_tokens = local_session.cache_write_tokens + excluded.cache_write_tokens,
          cost_usd = local_session.cost_usd + excluded.cost_usd,
          cost_known = local_session.cost_known * excluded.cost_known,
          dirty = 1,
          archive_synced = 0,
          next_sync_at_ms = CASE
            WHEN ? = 1 THEN ?
            WHEN local_session.dirty = 0 THEN ?
            ELSE MIN(local_session.next_sync_at_ms, ?)
          END
      `,
      )
      .run(
        event.sessionId,
        at,
        at,
        // An end that arrives late says nothing about a session that went on after it.
        event.kind === "session.end" && !prior.wentOn ? at : null,
        transition === "needs-you" ? 1 : 0,
        counters.toolCalls,
        counters.erroredCalls,
        counters.prompts,
        counters.input,
        counters.output,
        counters.cacheRead,
        counters.cacheWrite,
        counters.cost,
        costKnown ? 1 : 0,
        immediate ? now : now + LOCAL_SESSION_SYNC_CADENCE_MS,
        // The `last_event_at` guard above  -  first bind of the ON CONFLICT clause. A typed
        // prompt is not liveness, unless it answers a wait: the agent works again from then on.
        advancesLiveness(event) || transition === "resumed" ? 1 : 0,
        goesOn ? 1 : 0,
        transition ?? "",
        transition ?? "",
        immediate ? 1 : 0,
        now,
        now + LOCAL_SESSION_SYNC_CADENCE_MS,
        now + LOCAL_SESSION_SYNC_CADENCE_MS,
      );
  }

  // The newest turn end the session reported (Stop or StopFailure): its outcome and
  // time. Newest by instant, so an out-of-order or re-shipped event cannot roll it back;
  // one at the same instant still sets the outcome, as it always has.
  if (event.kind === "session.turn") {
    database
      .prepare(
        `INSERT INTO local_session_turn (session_id, outcome, ended_at)
         VALUES (?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET
           outcome = excluded.outcome,
           ended_at = excluded.ended_at
         WHERE ${replacesStoredTime("excluded.ended_at", ">=", "local_session_turn.ended_at")}`,
      )
      .run(event.sessionId, event.outcome, at);
  }

  // The newest prompt's time: the event is an envelope, so the time is all it holds.
  // Newest by instant, as the turn above. Not liveness: the session upsert above moves
  // last_event_at for a prompt only when it answers a wait.
  if (event.kind === "session.prompt") {
    database
      .prepare(
        `INSERT INTO local_session_prompt (session_id, prompted_at)
         VALUES (?, ?)
         ON CONFLICT (session_id) DO UPDATE SET
           prompted_at = excluded.prompted_at
         WHERE ${replacesStoredTime("excluded.prompted_at", ">", "local_session_prompt.prompted_at")}`,
      )
      .run(event.sessionId, at);
  }

  const session = database
    .prepare(
      `SELECT agent, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd
         FROM local_session WHERE session_id = ?`,
    )
    .get(event.sessionId) as Record<string, unknown> | undefined;
  const agent = typeof session?.agent === "string" ? session.agent : "unknown";

  // A call brings what it used, a running total what it grew by.
  let used: UsageSum | null = counters;
  if (event.kind === "session.tokens") {
    const stored = {
      input: Number(session?.input_tokens),
      output: Number(session?.output_tokens),
      cacheRead: Number(session?.cache_read_tokens),
      cacheWrite: Number(session?.cache_write_tokens),
      cost: Number(session?.cost_usd),
    };
    used = standsForAnother(database, event) ? null : gainedBy(database, event, { agent, stored });
    if (used !== null) {
      database
        .prepare(
          `UPDATE local_session
              SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
                  cache_read_tokens = cache_read_tokens + ?,
                  cache_write_tokens = cache_write_tokens + ?, cost_usd = cost_usd + ?
            WHERE session_id = ?`,
        )
        .run(used.input, used.output, used.cacheRead, used.cacheWrite, used.cost, event.sessionId);
    }
  }
  const { input, output, cacheRead, cacheWrite, cost } = used ?? noUsage();
  database
    .prepare(
      `
      INSERT INTO local_hour (
        bucket, session_id, revision, agent, event_count, tool_call_count,
        errored_tool_call_count, prompt_count, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, cost_usd, cost_known, dirty
      ) VALUES (?, ?, 1, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT (bucket, session_id) DO UPDATE SET
        revision = local_hour.revision + 1,
        agent = CASE WHEN local_hour.agent = 'unknown' THEN excluded.agent ELSE local_hour.agent END,
        event_count = local_hour.event_count + 1,
        tool_call_count = local_hour.tool_call_count + excluded.tool_call_count,
        errored_tool_call_count = local_hour.errored_tool_call_count + excluded.errored_tool_call_count,
        prompt_count = local_hour.prompt_count + excluded.prompt_count,
        input_tokens = local_hour.input_tokens + excluded.input_tokens,
        output_tokens = local_hour.output_tokens + excluded.output_tokens,
        cache_read_tokens = local_hour.cache_read_tokens + excluded.cache_read_tokens,
        cache_write_tokens = local_hour.cache_write_tokens + excluded.cache_write_tokens,
        cost_usd = local_hour.cost_usd + excluded.cost_usd,
        cost_known = local_hour.cost_known * excluded.cost_known,
        dirty = 1
    `,
    )
    .run(
      hourBucket(at),
      event.sessionId,
      agent,
      counters.toolCalls,
      counters.erroredCalls,
      counters.prompts,
      input,
      output,
      cacheRead,
      cacheWrite,
      cost,
      costKnown ? 1 : 0,
    );
  if (used === null) addUpAnew(database, event.sessionId, agent);

  // The hours a session started and ended in count that start and that end. When a late
  // event moves the start to an earlier hour, or the session goes on or ends again later,
  // the hour it left has changed as well.
  if (row !== undefined && (event.kind === "session.start" || row.end_hour !== null)) {
    database
      .prepare(
        `UPDATE local_hour SET revision = revision + 1, dirty = 1
          WHERE session_id = :session AND bucket IN (:start, :end)
            AND EXISTS (SELECT 1 FROM local_session AS session
                         WHERE session.session_id = :session
                           AND ((bucket = :start AND substr(session.started_at, 1, 13) <> :start)
                             OR (bucket = :end AND substr(session.ended_at, 1, 13) IS NOT :end)))`,
      )
      .run({ start: row.start_hour, end: row.end_hour, session: event.sessionId });
  }

  if (transition !== null) {
    database
      .prepare(
        `
        INSERT OR IGNORE INTO local_transition (
          event_id, session_id, at, transition, synced
        ) VALUES (?, ?, ?, ?, 0)
      `,
      )
      .run(event.eventId, event.sessionId, at, transition);
  }
}

/**
 * Append one event to the permanent local record and project it.
 *
 * `nowMs` is the instant the event is being CAPTURED at, defaulting to the wall
 * clock  -  which is what the hook path wants and what it already did. A caller
 * that runs the whole capture→drain cycle against a pinned instant (the managed
 * lifecycle harnesses) passes that instant in, so the rows it writes are due on
 * the same clock the drain reads. Without it, capture stamps the real clock and
 * a pinned drain can never see a row as due.
 */
export function appendLocalEvent(
  event: SessionEvent,
  directory?: string,
  nowMs: number = Date.now(),
  fallbackAccountRef?: AccountRef,
): boolean {
  return appendLocalEvents([event], directory, nowMs, fallbackAccountRef) === 1;
}

/**
 * Append several events to the permanent record in ONE transaction, in order,
 * and return how many were new. A duplicate id, inside the batch or already
 * stored, is ignored exactly as a one-at-a-time append ignores it, and each
 * event is projected against what its predecessors left, so the stored result
 * is the one that appending them one by one would have produced. All or
 * nothing: on a throw the transaction rolls back and none of them is stored.
 *
 * Every event must pass the shared schema, as on every other way into the
 * history (`appendEvents` and the legacy log import). One that does not fails
 * the whole call before the history is even opened. That is how a time with no
 * zone, or with `+0500` or `+05`, is kept out: SQLite and `Date.parse` read
 * those as different instants or not at all, and a zone guessed here would be a
 * made-up time.
 *
 * `beforeInsert` sees the history inside the same transaction, as it was before
 * the first of these events. `busyMs` is how long to wait for another writer.
 */
export function appendLocalEvents(
  events: readonly SessionEvent[],
  directory?: string,
  nowMs: number = Date.now(),
  fallbackAccountRef?: AccountRef,
  beforeInsert?: (database: DatabaseSync) => void,
  busyMs?: number,
): number {
  for (const event of events) {
    if (parseSessionEvent(event) === null) throw new Error("event failed shared protocol validation");
  }
  const validFallbackRef =
    typeof fallbackAccountRef === "string" && ACCOUNT_REF_PATTERN.test(fallbackAccountRef)
      ? fallbackAccountRef
      : undefined;
  const database = openLocalHistory(directory, busyMs);
  const kept = keepingStatements(database);
  try {
    return transaction(database, () => {
      beforeInsert?.(database);
      let inserted = 0;
      const attributedSessions = new Set<string>();
      for (const event of events) {
        if (!insertEvent(kept, event, JSON.stringify(event))) continue;
        projectEvent(kept, event, nowMs);
        inserted += 1;
        if (
          validFallbackRef !== undefined &&
          event.kind !== "machine.load" &&
          event.kind !== "machine.command" &&
          event.kind !== "agent.quota" &&
          event.sessionId.length > 0 &&
          event.sessionId.length <= 256 &&
          !attributedSessions.has(event.sessionId)
        ) {
          attributedSessions.add(event.sessionId);
          database
            .prepare(
              `INSERT OR IGNORE INTO local_session_account (
                 session_id, account_ref, recorded_at
               ) VALUES (?, ?, ?)`,
            )
            .run(event.sessionId, validFallbackRef, storedTime(event.at));
        }
      }
      return inserted;
    });
  } finally {
    database.close();
  }
}

/** A stored event as text, and when it was stored. */
export interface StoredEventText {
  eventId: string;
  payload: string;
  capturedAt: string;
}

/** The newest stored events, newest first, read only as far as the caller goes. */
export function newestStoredEvents(
  database: DatabaseSync,
  limit: number,
): Iterable<StoredEventText> {
  // The declared types of `node:sqlite` lack `iterate`, as in local-projection/shared.ts.
  const statement = database.prepare(
    `SELECT event_id AS eventId, payload_json AS payload, captured_at AS capturedAt
       FROM local_event ORDER BY local_seq DESC LIMIT ?`,
  ) as unknown as { iterate(limit: number): Iterable<StoredEventText> };
  return statement.iterate(limit);
}

/** The number of the newest stored event, 0 when there is none. */
export function newestEventSeq(database: DatabaseSync): number {
  const row = database
    .prepare("SELECT local_seq AS seq FROM local_event ORDER BY local_seq DESC LIMIT 1")
    .get() as { seq: number } | undefined;
  return row?.seq ?? 0;
}

/** How many of the newest events `newestMomentum` looks through. An hourly sweep of ten
 *  repositories adds as many in a week. */
const MOMENTUM_ROWS = 1_680;

/** When each repository was last measured by `sessionId`, as far as the newest events say. */
export function newestMomentum(
  database: DatabaseSync,
  sessionId: string,
): { repoId: string; at: string }[] {
  return database
    .prepare(
      `SELECT json_extract(payload_json, '$.repoId') AS repoId, MAX(at) AS at
         FROM (SELECT payload_json, at FROM local_event
                WHERE session_id = ? AND kind = 'git.momentum'
                ORDER BY local_seq DESC LIMIT ?)
        GROUP BY repoId`,
    )
    .all(sessionId, MOMENTUM_ROWS) as { repoId: string; at: string }[];
}

/** The repositories of the sessions that did something after the event numbered `after`, and
 *  whether one of them ended there, or a turn of it, and whether it was more than a turn. An agent
 *  whose transcript is read has no end, only a delta, and that names the repository the session
 *  was in at the end. */
export function reposOfSessions(
  database: DatabaseSync,
  after: number,
): { repoId: string; hasEnded: boolean; isOver: boolean }[] {
  const rows = database
    .prepare(
      `SELECT COALESCE(json_extract(event.payload_json, '$.repoId'), session.repo_id) AS repoId,
              MAX(event.kind NOT IN ('tool.call', 'session.start', 'session.prompt')) AS hasEnded,
              MAX(event.kind IN ('session.end', 'session.delta')) AS isOver
         FROM local_event AS event NOT INDEXED
         JOIN local_session AS session ON session.session_id = event.session_id
        WHERE event.local_seq > ?
          AND event.kind IN ('session.start', 'session.prompt', 'tool.call', 'session.turn',
                             'session.end', 'session.delta')
        GROUP BY 1`,
    )
    .all(after) as { repoId: string; hasEnded: number; isOver: number }[];
  return rows.map(({ repoId, hasEnded, isOver }) => ({
    repoId,
    hasEnded: hasEnded === 1,
    isOver: isOver === 1,
  }));
}

/**
 * Record the label a launching program declared for one session. The first label
 * wins: a resume inside another program's environment does not relabel a session,
 * because the label names what started the work. Returns whether a row was written.
 */
export function recordLocalSessionLauncher(
  sessionId: string,
  launcher: string,
  directory?: string,
  nowMs: number = Date.now(),
): boolean {
  if (sessionId.length < 1 || sessionId.length > 256) return false;
  if (!LAUNCHER_LABEL_PATTERN.test(launcher)) return false;
  const database = openLocalHistory(directory);
  try {
    const result = database
      .prepare(
        `INSERT OR IGNORE INTO local_session_launcher (session_id, launcher, recorded_at)
         VALUES (?, ?, ?)`,
      )
      .run(sessionId, launcher, new Date(nowMs).toISOString());
    return Number(result.changes) > 0;
  } finally {
    database.close();
  }
}

/** The recorded launcher label for each of `sessionIds` that has one. */
export function readLocalSessionLaunchersIn(
  database: DatabaseSync,
  sessionIds: readonly string[],
): Map<string, string> {
  const launchers = new Map<string, string>();
  if (sessionIds.length === 0) return launchers;
  const placeholders = sessionIds.map(() => "?").join(", ");
  const rows = database
    .prepare(
      `SELECT session_id, launcher FROM local_session_launcher
        WHERE session_id IN (${placeholders})`,
    )
    .all(...sessionIds) as Array<{ session_id?: unknown; launcher?: unknown }>;
  for (const row of rows) launchers.set(String(row.session_id), String(row.launcher));
  return launchers;
}

