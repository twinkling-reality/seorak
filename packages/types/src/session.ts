import type {
  AgentId,
  IsoTimestamp,
  SessionId,
  SessionEndEvent,
  SessionTurnOutcome,
} from "./events.ts";
import type { SessionCapabilities } from "./capabilities.ts";
import type { ModelTokenUsage } from "./pricing.ts";
import type { WorkspaceMember } from "./workspace.ts";

export interface SessionState {
  sessionId: SessionId;
  startedAt: IsoTimestamp;
  lastEventAt: IsoTimestamp;
  endedAt?: IsoTimestamp;
  /** Carried verbatim from session.start — salted per-repo id, never the absolute
   *  path (which stays on the developer's machine). The keying id. */
  repoId: string;
  /** Carried verbatim from session.start — basename only, the repo display label. */
  repoLabel: string;
  /** The outcome of the last turn the agent reported ending (session.turn), and
   *  when. Absent until one is reported; an interrupted turn reports nothing, and
   *  Codex reports none. Read only by the private live read, never by an aggregate. */
  lastTurnOutcome?: SessionTurnOutcome;
  lastTurnEndedAt?: IsoTimestamp;
  /** When the newest prompt the session reported was submitted (session.prompt). A
   *  time only: the event is an envelope and Seorak never reads the prompt. Absent
   *  until one is reported. Not liveness: lastEventAt and status do not move with it.
   *  Read only by the private live read, never by an aggregate. */
  lastPromptAt?: IsoTimestamp;
  /** Carried verbatim from session.start: the GitHub `owner/name`, present only
   *  under the default-OFF githubRepository opt-in. Absent is unknown, not "no
   *  remote". Read only by the private projects read, never by an aggregate. */
  githubRepository?: string;
  /** Carried verbatim from session.start: whether local machine load was already
   *  at or past 1x logical CPU cores when this session started. Absent means
   *  unobserved at start (mapped to honest null on private v1 session DTOs).
   *  Read only by the private sessions and resolve reads, never by an aggregate. */
  startedIntoFullMachine?: boolean;
  /** Optional parent session id carried from session.start in a multi-agent DAG. */
  parentSessionId?: SessionId;
  /** Optional root orchestrator session id carried from session.start in a DAG. */
  rootSessionId?: SessionId;
  /** Non-negative DAG depth carried from session.start (0 for root, >= 1 for subagents). */
  depth?: number;
  /** Carried verbatim from the session.start event; never recomputed. Open union
   *  so a second tool's agent flows through as data. */
  agent: AgentId;
  /** Carried verbatim from session.start, never recomputed. OPTIONAL so KV rows
   *  written before capabilities shipped (and the delta-first `!current` reducer
   *  fallback) stay honest-absent rather than fabricating all-true; the worker
   *  treats absent capabilities as unknown and falls back to its per-field null
   *  gates (claude-code is treated as capable). */
  capabilities?: SessionCapabilities;
  /** Server-derived from the authenticated workspace credential. It is absent
   *  on personal cells and is never accepted from an event payload. */
  member?: WorkspaceMember;

  toolCallCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalCostUsd: number;

  /** Per-model CUMULATIVE token totals, accumulated by the reducer from each
   *  tool.call's `models[]` (worker-side pricing authority, option C). Carries
   *  tokens ONLY — no baked-in cost — so `sessionToSummary` RE-PRICES the
   *  per-session/live/byAgent/projects cost from the shared `pricing.ts` table on
   *  demand, the same one source the worker's headline + byModel reprice from. A
   *  price change is then a `pricing.ts` edit + worker deploy with NO collector
   *  fan-out, for EVERY cost surface. Optional so KV rows written before this field
   *  shipped (and tool.calls carrying no `models[]`) stay valid — `sessionToSummary`
   *  falls back to the collector-priced `totalCostUsd` when it is absent/empty. */
  modelTokens?: Record<string, ModelTokenUsage>;

  currentTool?: string;
  currentToolStartedAt?: IsoTimestamp;

  /** Live-ambient "needs you" flag: set true by a
   *  session.notification(permission_prompt) reduce (the agent is blocked awaiting
   *  the human) and cleared by whatever shows that the session went on: a finished
   *  tool call, the end of a turn, a typed prompt, a new start under the same id, or
   *  session.end. A live reading only, so it never enters any aggregate. Optional so
   *  legacy rows stay valid (absent ⇒ not waiting). */
  awaitingInput?: boolean;

  /** Terminal reason persisted from the session.end event by the reducer's
   *  session.end branch: the blocking prerequisite for a non-empty
   *  OverviewSnapshot.outcomes.endReasons distribution. Undefined until the session
   *  reports its first end; a session that goes on after an end keeps that end's
   *  reason until it reports the next one. */
  reason?: SessionEndEvent["reason"];

  /** The time of the newest start, once a session has reported more than one (a resume, a
   *  compaction), also when one arrived late. An end older than it closes nothing.
   *  Internal reducer state, never on a read surface. */
  restartedAt?: IsoTimestamp;

  /** The time of the earliest start, once one arrived that is dated before `startedAt`.
   *  A wrong clock can date one a year early, so `startedAt` stays where it was. Internal
   *  reducer state; the private reads answer by it, because a run that began before a
   *  credential's first day is not for that credential. */
  earliestStartAt?: IsoTimestamp;

  /** When the session went on after the last end it reported (a new start under the
   *  same id, or a tool call). `long_session` and the Live Activity count from there.
   *  Internal reducer state, never on a read surface. Absent until a session goes on. */
  resumed?: { at: IsoTimestamp };

  /** When a session went on after its end, or got a new start or prompt after a silence
   *  that closed it, and its first report of work at least half a minute later, which is
   *  when its Live Activity may start without waiting for a sweep. Internal reducer state,
   *  never on a read surface. */
  returned?: { at: IsoTimestamp; workedAt?: IsoTimestamp };

  /** A bounded FIFO of the most-recent eventIds this session has already reduced,
   *  the worker's idempotency key. The collector ships AT-LEAST-ONCE (its offset
   *  only advances after a 2xx, so a crash between the worker accepting a batch
   *  and the daemon persisting the offset re-ships that batch). KV scalars are
   *  cumulative sums, so without dedup a re-ship double-counts tokens/cost/calls;
   *  the reducer skips any event whose id is already here. Internal dedup state —
   *  NOT part of SessionSummary (the presenter selects fields explicitly), so it
   *  never reaches the web. Bounded so KV growth stays trivial; see the cap in
   *  sessions.ts. Optional so legacy rows written before this field stay valid. */
  recentEventIds?: string[];

  status: SessionStatus;
}

export type SessionStatus =
  | "active"
  | "idle"
  | "stuck"
  | "ended";

export const IDLE_THRESHOLD_MS = 30_000;
export const STUCK_THRESHOLD_MS = 5 * 60_000;
/** Silence past which a non-ended session is treated as ABANDONED (collector
 *  crashed, machine slept, or the dev walked away without a clean session.end)
 *  and reaped to "ended" by the cron, so the live board and the stuck/active
 *  counts stop showing a dead session as in-flight forever. Set well beyond
 *  STUCK (and beyond any plausible single long-running tool call that emits no
 *  events while it runs) so a slow-but-alive session is never falsely reaped;
 *  it is the live-board horizon too (a session silent longer is not "live"),
 *  except for a session that waits for the developer. */
export const ABANDONED_THRESHOLD_MS = 30 * 60_000;
/** Silence past which a session that waits for the developer (`awaitingInput`)
 *  leaves the live board. Its silence is not the agent's: it needs the person who
 *  stepped away, so the board keeps it, as "stuck", until it is answered, it ends,
 *  or this has passed. It does no work meanwhile, so whatever counts running
 *  sessions closes it after ABANDONED_THRESHOLD_MS like any other. */
export const WAITING_ABANDONED_THRESHOLD_MS = 24 * 60 * 60_000;
