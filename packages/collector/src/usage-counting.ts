/**
 * How a reader of the local history takes the usage of what it read.
 *
 * `usageCounts` in `@seorak/types` says which stored usage may be shown. This module
 * applies it to events and to session rows, so that no reader has to remember the
 * rule: whoever parses an event or maps a session row says which reading it wants.
 */
import { statSync } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import {
  countedOnceEventId,
  isUsageUnread,
  partialField,
  priceModelUsage,
  unreadUsageEventId,
  uncountedShapes,
  usageCounts,
  type SessionEvent,
  type SessionTokensEvent,
  type ToolCallEvent,
  type UncountedShape,
  type UsageCountedSince,
  type UsagePartial,
} from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { EVENT_TIME_SQL } from "./local-store/event-time.ts";
import { newestEventSeq } from "./local-store/events.ts";
import { advanceTotals, type TokenCounts } from "./local-store/total-growth.ts";
import type { LocalSessionRow } from "./local-store/types.ts";

export interface UsageReading {
  /** The event with only the usage that may be shown. Everything else about it stays. */
  read<T extends SessionEvent>(event: T): T;
  /** Whether usage is missing from what `read` gave back, so that a sum over it is short. */
  leftOut(event: SessionEvent): boolean;
  /** Whether the event as stored brought usage. It proves that the session worked,
   *  also where the amount is wrong. */
  carriedUsage(event: SessionEvent): boolean;
  /** Whether a later event stands for this one, so that nobody should read it at all. */
  replaced(event: SessionEvent): boolean;
  /** The row with its totals, or without them when any usage of the session was left out,
   *  and with the mark of what they lack. One whose calls could not be read has no cost. */
  session(row: LocalSessionRow): LocalSessionRow;
}

/**
 * One stored row with the full validation of the ingest, for a reader that has to tell a
 * row it cannot read from one that is only unusual. `parseStoredEvent` is the fast way
 * for a whole period.
 */
export function parseStoredEventStrictly(
  rawPayload: unknown,
  usage: UsageReading,
): SessionEvent | null {
  let event: SessionEvent | null;
  try {
    event = parseSessionEvent(JSON.parse(String(rawPayload)));
  } catch {
    return null;
  }
  return event === null ? null : usage.read(event);
}

/* -------------------------------------------------------------------------- */
/* The two readings that ask nothing                                           */
/* -------------------------------------------------------------------------- */

/** For whoever hands the stored record on. Its digests and its replays elsewhere rest
 *  on the bytes, and the event ids that carry the rule travel with it. */
export const AS_STORED: UsageReading = {
  read: (event) => event,
  leftOut: () => false,
  carriedUsage: carriesUsage,
  replaced: () => false,
  session: (row) => row,
};

/** For a reader that shows no tokens and no dollars. It gets none, so that one which
 *  starts to show them has to ask for a reading first. */
export const NO_USAGE_SHOWN: UsageReading = {
  read: withoutUsage,
  leftOut: () => false,
  carriedUsage: carriesUsage,
  replaced: () => false,
  session: withoutTotals,
};

/* -------------------------------------------------------------------------- */
/* The reading that asks the rule                                              */
/* -------------------------------------------------------------------------- */

/** What was true of an event before its usage was taken out. */
interface TakenOut {
  carried: boolean;
  leftOut: boolean;
  replaced: boolean;
}

/** The usage one answer over this history may show. Make one for each answer. */
export function usageReading(database: DatabaseSync): UsageReading {
  const agents = new Map<string, string>();
  const agentRow = database.prepare("SELECT agent FROM local_session WHERE session_id = ?");
  // A fold can go on behind the snapshot its rows came from, which has nothing stored since.
  const newest = newestEventSeq(database);
  let eventRow: StatementSync | undefined;
  const takenOut = new WeakMap<SessionEvent, TakenOut>();
  let sessions: SessionLacks | null = null;

  const agentOf = (sessionId: string): string => {
    const known = agents.get(sessionId);
    if (known !== undefined) return known;
    const row = agentRow.get(sessionId) as { agent?: unknown } | undefined;
    const agent = typeof row?.agent === "string" ? row.agent : "unknown";
    agents.set(sessionId, agent);
    return agent;
  };
  // The OpenCode reader makes its ids from the rows it read. One that reads an old
  // session again stores the same snapshot a second time, marked.
  const isReplaced = (event: SessionEvent): boolean => {
    if (event.kind !== "session.tokens") return false;
    eventRow ??= database.prepare(
      "SELECT 1 FROM local_event WHERE event_id = ? AND local_seq <= ? LIMIT 1",
    );
    return eventRow.get(countedOnceEventId(event.eventId), newest) !== undefined;
  };

  return {
    read(event) {
      if (event.kind !== "tool.call" && event.kind !== "session.tokens") return event;
      // `unknown` has every shape there is, so an id outside it is right for every agent
      // and the session need not be looked up.
      if (usageCounts("unknown", event.kind, event.eventId)) return event;
      const agent = agentOf(event.sessionId);
      if (usageCounts(agent, event.kind, event.eventId)) return event;
      const carried = carriesUsage(event);
      const replaced = isReplaced(event);
      const stripped = withoutUsage(event);
      takenOut.set(stripped, {
        carried,
        replaced,
        // An old hook stored 0 for every call of a subagent, so for an agent with a known
        // fault a 0 is as wrong as any other number.
        leftOut: !replaced && (carried || agent !== "unknown"),
      });
      return stripped;
    },
    leftOut: (event) => takenOut.get(event)?.leftOut ?? false,
    carriedUsage: (event) => takenOut.get(event)?.carried ?? carriesUsage(event),
    replaced: (event) => takenOut.get(event)?.replaced ?? false,
    session(row) {
      agents.set(row.sessionId, row.agent);
      const isWhole = row.costUsd !== null && row.costPartial !== true;
      const { costPartial: _, ...whole } = row;
      sessions ??= new SessionLacks(database);
      const { since, unreadCalls } = sessions.leftOut(row.sessionId, row.agent);
      const unread: UsagePartial = unreadCalls > 0 ? { unreadCalls } : {};
      if (since !== null) {
        return {
          ...withoutTotals(row),
          usageCountedSince: [{ agent: row.agent, since, sessions: 1 }],
          partial: { ...unread, leftOutSince: since },
        };
      }
      const used = row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
      // A model without a price when the row was stored can have one today.
      const { unpricedTokens, costUsd: today } =
        isWhole || used === 0 ? { unpricedTokens: 0, costUsd: null } : sessions.pricedToday(row.sessionId, row.agent);
      // An event that cannot be read again takes nothing from what the row has.
      const costUsd = row.costUsd === null || today === null ? (row.costUsd ?? today) : Math.max(row.costUsd, today);
      const partial: UsagePartial = { ...(unpricedTokens > 0 ? { unpricedTokens } : {}), ...unread };
      return {
        ...(Object.keys(partial).length === 0 ? whole : row),
        costUsd,
        // A row without any usage says $0 also when none of its calls could be read.
        ...(unreadCalls > 0 && used === 0 && row.costUsd === 0 ? { costUsd: null } : {}),
        ...partialField(Object.keys(partial).length === 0 ? undefined : partial),
      };
    },
  };
}

function carriesUsage(event: SessionEvent): boolean {
  if (event.kind !== "tool.call" && event.kind !== "session.tokens") return false;
  if (event.kind === "tool.call" && (event.costUsd > 0 || hasTokens(event))) return true;
  return (event.models ?? []).some(hasTokens);
}

type Usage = Record<"inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens", number>;

const tokensOf = (usage: Usage): number =>
  usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;

const hasTokens = (usage: Usage): boolean => tokensOf(usage) > 0;

const NO_TOKENS = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
} as const;

function withoutUsage<T extends SessionEvent>(event: T): T {
  if (event.kind === "session.tokens") return { ...event, models: [] };
  if (event.kind !== "tool.call") return event;
  const { models: _models, ...rest } = event as ToolCallEvent;
  return { ...rest, ...NO_TOKENS, costUsd: 0 } as T;
}

function withoutTotals(row: LocalSessionRow): LocalSessionRow {
  const { costPartial: _, ...rest } = row;
  return { ...rest, ...NO_TOKENS, costUsd: null };
}

/* -------------------------------------------------------------------------- */
/* Sessions without a total                                                    */
/* -------------------------------------------------------------------------- */

interface SeenSession {
  agent: string;
  /** The history's newest row when this session was last looked at. */
  highWater: number;
  gap: string | null;
  /** What its usage costs today, once somebody asked. */
  priced?: PricedSums;
}

interface SeenHistory {
  highWater: number;
  sessions: Map<string, SeenSession>;
  /** The calls of each session whose usage could not be read, up to the row `readTo`. */
  unread: { readTo: number; calls: Map<string, number> };
  askedAlone: number;
  /** The sessions with an event of an old writer's shape up to the row `readTo`, once
   *  many sessions were asked on their own. */
  old: { readTo: number; sessions: Set<string> } | null;
}

/**
 * What this process has learned about the sessions of each history file. A stored
 * event is never changed or removed, so only rows that are new since the last look can
 * change an answer. Without this, a long session with nothing to find is read to its
 * end each time the live board is polled.
 */
const seenHistories = new Map<string, SeenHistory>();
const HISTORIES_KEPT = 4;

/** After so many sessions that were asked on their own the whole history is asked once, which
 *  costs about as much as they did. */
const ASKED_ALONE = 1_000;
/** Starts, prompts and turns have a bare UUID too, and each such row has to be looked up. When
 *  more than one of so many rows has one, each session is asked on its own. */
const ONE_BARE_ID_IN = 5;

/** What the totals of a session go without. */
class SessionLacks {
  readonly #database: DatabaseSync;
  readonly #highWater: number;
  readonly #history: SeenHistory;
  readonly #statements = new Map<string, StatementSync>();

  constructor(database: DatabaseSync) {
    this.#database = database;
    this.#highWater = newestEventSeq(database);
    this.#history = seenHistory(database, this.#highWater);
  }

  #prepared(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.#database.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  /** When the newest usage was used that was left out, and the calls that could not be read. */
  leftOut(sessionId: string, agent: string): { since: string | null; unreadCalls: number } {
    const { gap } = this.#look(sessionId, agent);
    return { since: gap, unreadCalls: this.#unreadCalls().get(sessionId) ?? 0 };
  }

  #look(sessionId: string, agent: string): SeenSession {
    const seen = this.#history.sessions.get(sessionId);
    const known = seen?.agent === agent ? seen : undefined;
    if (known?.highWater === this.#highWater) return known;
    const now: SeenSession = {
      ...known,
      agent,
      highWater: this.#highWater,
      gap:
        uncountedShapes(agent).length === 0
          ? null
          : this.#read(sessionId, agent, known ?? this.#withoutOldEvents(sessionId, agent)),
    };
    this.#history.sessions.set(sessionId, now);
    return now;
  }

  /** What is known of a session that nobody looked at yet, when the whole history was asked. */
  #withoutOldEvents(sessionId: string, agent: string): SeenSession | undefined {
    this.#history.askedAlone += 1;
    if (this.#history.askedAlone === ASKED_ALONE + 1) this.#history.old = this.#sessionsWithOldEvents();
    const { old } = this.#history;
    if (old === null || old.sessions.has(sessionId)) return undefined;
    return { agent, highWater: old.readTo, gap: null };
  }

  /** The ids alone say which rows can matter, and they lie in an index of their own. */
  #sessionsWithOldEvents(): SeenHistory["old"] {
    const shapes = uncountedShapes("unknown");
    const isBare = `length(event_id) = ${shapes[0]!.idLike.length} AND ${idIsLike(shapes)}`;
    const patterns = shapes.map(({ idLike }) => idLike);
    const most = Math.floor(this.#highWater / ONE_BARE_ID_IN);
    const { bare } = this.#database
      .prepare(`SELECT COUNT(*) AS bare FROM (SELECT 1 FROM local_event WHERE ${isBare} LIMIT ?)`)
      .get(...patterns, most + 1) as { bare: number };
    if (bare > most) return null;
    const kinds = [...new Set(shapes.map(({ kind }) => kind))];
    const rows = this.#database
      .prepare(
        `SELECT DISTINCT session_id FROM local_event
          WHERE local_seq IN (SELECT local_seq FROM local_event WHERE ${isBare})
            AND local_seq <= ? AND kind IN (${kinds.map(() => "?").join(", ")})`,
      )
      .all(...patterns, this.#highWater, ...kinds) as Array<{ session_id: string }>;
    return { readTo: this.#highWater, sessions: new Set(rows.map((row) => row.session_id)) };
  }

  /** Asked once for every session: few calls are unread, and their ids lie side by side. A
   *  history that was read before has few new rows, so then the rows are asked and not the ids. */
  #unreadCalls(): ReadonlyMap<string, number> {
    const { unread } = this.#history;
    if (unread.readTo < this.#highWater) {
      const [seq, id] = unread.readTo === 0 ? ["+local_seq", "event_id"] : ["local_seq", "+event_id"];
      const rows = this.#database
        .prepare(
          `SELECT session_id, COUNT(*) AS calls FROM local_event
            WHERE ${id} >= ? AND ${id} < ? AND ${seq} > ? AND ${seq} <= ? AND kind = 'tool.call'
            GROUP BY session_id`,
        )
        .all(unreadUsageEventId(""), unreadUsageEventId("\u{10FFFF}"), unread.readTo, this.#highWater) as Array<{
        session_id: string;
        calls: number;
      }>;
      for (const { session_id: sessionId, calls } of rows) {
        unread.calls.set(sessionId, (unread.calls.get(sessionId) ?? 0) + calls);
      }
      unread.readTo = this.#highWater;
    }
    return unread.calls;
  }

  /**
   * The cost of a session and the tokens for which no price is known. Its row says only that
   * there were some, so its usage is read again. The live board asks every few seconds, so a
   * session that went on adds only its new events to what was read before.
   */
  pricedToday(sessionId: string, agent: string): PricedToday {
    const session = this.#look(sessionId, agent);
    const { priced } = session;
    // Kept only once it is whole: a read that fails halfway would be added a second time.
    delete session.priced;
    session.priced =
      (priced && this.#withNewUsage(sessionId, agent, priced)) ?? this.#withNewUsage(sessionId, agent, noSums())!;
    return pricedToday(session.priced);
  }

  /** Null when a running total among the new events is from before one that was read: what a
   *  total grew by can only be told in the order of time. */
  #withNewUsage(sessionId: string, agent: string, sums: PricedSums): PricedSums | null {
    if (sums.highWater >= this.#highWater) return sums;
    // The few new rows of a session lie side by side in the index of its rows.
    const kind = sums.highWater === 0 ? "kind" : "+kind";
    const statement = this.#prepared(
      `SELECT ${EVENT_TIME_SQL} AS event_time, payload_json FROM local_event
        WHERE session_id = ? AND ${kind} IN ('session.tokens', 'tool.call')
          AND local_seq > ? AND local_seq <= ?
        ORDER BY event_time, local_seq`,
    ) as unknown as {
      iterate(sessionId: string, after: number, newest: number): Iterable<{ event_time: string; payload_json: string }>;
    };
    for (const row of statement.iterate(sessionId, sums.highWater, this.#highWater)) {
      const event = usageEventIn(row.payload_json);
      if (event === null || !usageCounts(agent, event.kind, event.eventId) || isUsageUnread(event.eventId)) continue;
      if (event.kind === "session.tokens") {
        if (row.event_time < sums.newestTotalAt) return null;
        sums.newestTotalAt = row.event_time;
      }
      addUsage(sums, event);
    }
    sums.highWater = this.#highWater;
    return sums;
  }

  #read(sessionId: string, agent: string, known: SeenSession | undefined): string | null {
    const after = known?.highWater ?? 0;
    if (after === this.#highWater) return known?.gap ?? null;
    const shapes = uncountedShapes(agent);
    if (agent !== "unknown" && shapes.every(({ kind }) => kind === "tool.call")) {
      const found = this.#newestCall(sessionId, after, shapes);
      return later(known?.gap ?? null, found);
    }
    // A new snapshot can stand for one that was left out, so a gap that was found is
    // looked for again from the start.
    if (known !== undefined && !this.#hasRowsAfter(sessionId, after)) return known.gap;
    const from = known?.gap === null ? after : 0;
    return [...new Set(shapes.map(({ kind }) => kind))]
      .map((kind) =>
        this.#newestOfKind(sessionId, agent, from, kind, shapes.filter((shape) => shape.kind === kind)),
      )
      .reduce(later, null);
  }

  /** Every such call is a gap whatever it carried, so no payload is read. */
  #newestCall(sessionId: string, after: number, shapes: readonly UncountedShape[]): string | null {
    const row = this.#prepared(
      `SELECT MAX(${EVENT_TIME_SQL}) AS at FROM local_event
        WHERE session_id = ? AND local_seq > ? AND kind = 'tool.call' AND ${idIsLike(shapes)}`,
    ).get(sessionId, after, ...shapes.map(({ idLike }) => idLike)) as { at: string | null };
    return row.at;
  }

  #hasRowsAfter(sessionId: string, after: number): boolean {
    return (
      this.#prepared(
        "SELECT 1 FROM local_event WHERE session_id = ? AND local_seq > ? LIMIT 1",
      ).get(sessionId, after) !== undefined
    );
  }

  #newestOfKind(
    sessionId: string,
    agent: string,
    after: number,
    kind: string,
    shapes: readonly UncountedShape[],
  ): string | null {
    const patterns = shapes.map(({ idLike }) => idLike);
    const candidates = this.#prepared(
      `SELECT ${EVENT_TIME_SQL} AS event_time, local_seq, payload_json FROM local_event AS old
        WHERE session_id = ? AND local_seq > ? AND kind = ? AND ${idIsLike(shapes)}
          AND NOT EXISTS (
            SELECT 1 FROM local_event
             WHERE old.kind = 'session.tokens' AND event_id = ? || old.event_id LIMIT 1
          )
        ORDER BY event_time DESC, local_seq DESC`,
    ).all(sessionId, after, kind, ...patterns, countedOnceEventId("")) as Array<{
      event_time: string;
      local_seq: number;
      payload_json: string;
    }>;
    const gap = candidates.find(
      (row) => agent !== "unknown" || storedPayloadCarriesUsage(row.payload_json),
    );
    if (gap === undefined) return null;
    if (kind !== "session.tokens") return gap.event_time;
    // The first right snapshot after a wrong one holds usage that nothing can tell
    // apart, so usage is known only from there on.
    const start = this.#prepared(
      `SELECT MIN(event_time) AS at FROM (
         SELECT ${EVENT_TIME_SQL} AS event_time, local_seq AS seq FROM local_event
          WHERE session_id = ? AND kind = ? AND NOT ${idIsLike(shapes)}
       ) WHERE event_time > ? OR (event_time = ? AND seq > ?)`,
    ).get(sessionId, kind, ...patterns, gap.event_time, gap.event_time, gap.local_seq) as {
      at: string | null;
    };
    return start.at ?? gap.event_time;
  }
}

interface PricedToday {
  unpricedTokens: number;
  /** Null when nothing in it cost a dollar. */
  costUsd: number | null;
}

interface PricedSum {
  used: number;
  unpriced: number;
  costUsd: number;
}

/** What the usage of a session up to the row `highWater` adds up to. */
interface PricedSums {
  highWater: number;
  ofCalls: PricedSum;
  ofTotal: PricedSum;
  lastTotals: Map<string, TokenCounts>;
  newestTotalAt: string;
}

const noSum = (): PricedSum => ({ used: 0, unpriced: 0, costUsd: 0 });

const noSums = (): PricedSums => ({
  highWater: 0,
  ofCalls: noSum(),
  ofTotal: noSum(),
  lastTotals: new Map(),
  newestTotalAt: "",
});

function addUsage({ ofCalls, ofTotal, lastTotals }: PricedSums, event: ToolCallEvent | SessionTokensEvent): void {
  const add = (sum: PricedSum, usage: Usage, model?: string): void => {
    const price = model === undefined ? undefined : priceModelUsage(model, usage);
    sum.used += tokensOf(usage);
    if (price?.priced === true) sum.costUsd += price.costUsd;
    else sum.unpriced += tokensOf(usage);
  };
  if (event.kind === "session.tokens") {
    for (const { model, tokens } of advanceTotals(lastTotals, event.models)) {
      const { input, output, cacheRead, cacheWrite } = tokens;
      add(
        ofTotal,
        { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite },
        model,
      );
    }
    return;
  }
  if (event.models !== undefined) for (const usage of event.models) add(ofCalls, usage, usage.model);
  else if (event.costUsd === 0) add(ofCalls, event);
  else {
    ofCalls.used += tokensOf(event);
    ofCalls.costUsd += event.costUsd;
  }
}

/** Calls and running totals state the same usage, so the larger of the two is asked. */
function pricedToday({ ofCalls, ofTotal }: PricedSums): PricedToday {
  const { unpriced } = ofTotal.used === 0 || ofCalls.used > ofTotal.used ? ofCalls : ofTotal;
  // As in the row, the dollars are the larger of the two for themselves.
  const costUsd = Math.max(ofCalls.costUsd, ofTotal.costUsd);
  return { unpricedTokens: unpriced, costUsd: costUsd > 0 ? costUsd : null };
}

/** A damaged row states no usage, as for every other reader. */
function usageEventIn(payload: string): ToolCallEvent | SessionTokensEvent | null {
  try {
    const event = parseSessionEvent(JSON.parse(payload));
    return event?.kind === "tool.call" || event?.kind === "session.tokens" ? event : null;
  } catch {
    return null;
  }
}

function idIsLike(shapes: readonly UncountedShape[]): string {
  return `(${shapes.map(() => "event_id LIKE ?").join(" OR ")})`;
}

function later(a: string | null, b: string | null): string | null {
  return a === null || (b !== null && b > a) ? b : a;
}

function storedPayloadCarriesUsage(payload: string): boolean {
  try {
    return carriesUsage(JSON.parse(payload) as SessionEvent);
  } catch {
    return false;
  }
}

function seenHistory(database: DatabaseSync, highWater: number): SeenHistory {
  const file = (
    database.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>
  ).find(({ name }) => name === "main")?.file;
  const unseen = (): SeenHistory => ({
    highWater,
    sessions: new Map(),
    unread: { readTo: 0, calls: new Map() },
    askedAlone: 0,
    old: null,
  });
  if (!file) return unseen();
  // A file put in place of another one is another history, whatever its newest row is.
  const key = `${file}\0${statSync(file, { throwIfNoEntry: false })?.ino ?? ""}`;
  let seen = seenHistories.get(key);
  if (seen === undefined || highWater < seen.highWater) {
    seen = unseen();
    seenHistories.delete(key);
    seenHistories.set(key, seen);
    const oldest = seenHistories.keys().next().value;
    if (seenHistories.size > HISTORIES_KEPT && oldest !== undefined) seenHistories.delete(oldest);
  }
  seen.highWater = highWater;
  return seen;
}

/* -------------------------------------------------------------------------- */
/* What an answer left out                                                     */
/* -------------------------------------------------------------------------- */

/** What was left out of one scope of an answer: one period, of everything or of one repository. */
export class LeftOutUsage {
  readonly #byAgent = new Map<string, { since: string; sessions: Set<string> }>();

  note(agent: string, sessionId: string, at: string): void {
    const entry = this.#byAgent.get(agent);
    if (entry === undefined) {
      this.#byAgent.set(agent, { since: at, sessions: new Set([sessionId]) });
      return;
    }
    entry.sessions.add(sessionId);
    if (at > entry.since) entry.since = at;
  }

  /** The gap of a session whose totals the answer shows or adds up. */
  noteSession(row: Pick<LocalSessionRow, "sessionId" | "usageCountedSince">): void {
    for (const { agent, since } of row.usageCountedSince ?? []) this.note(agent, row.sessionId, since);
  }

  /** Whether anything was left out of this scope at all. */
  get any(): boolean {
    return this.#byAgent.size > 0;
  }

  has(agent: string): boolean {
    return this.#byAgent.has(agent);
  }

  /** The field for the answer, to be spread into it: no field when nothing was left out.
   *  `compared` is what was left out of the period this one is compared with. */
  field(compared?: LeftOutUsage): { usageCountedSince?: UsageCountedSince[] } {
    const byAgent = new Map(this.#byAgent);
    for (const [agent, { since }] of compared === undefined ? [] : compared.#byAgent) {
      const own = byAgent.get(agent);
      byAgent.set(agent, {
        since: own !== undefined && own.since > since ? own.since : since,
        sessions: own?.sessions ?? new Set(),
      });
    }
    if (byAgent.size === 0) return {};
    return {
      usageCountedSince: [...byAgent.entries()]
        .map(([agent, { since, sessions }]) => ({ agent, since, sessions: sessions.size }))
        .sort((a, b) => (a.agent < b.agent ? -1 : 1)),
    };
  }
}

/** A sum of what counted. A 0 is a measurement only where nothing was left out of it. */
export function countedSum(sum: number, usageLeftOut: boolean): number | null {
  return usageLeftOut && sum === 0 ? null : sum;
}
