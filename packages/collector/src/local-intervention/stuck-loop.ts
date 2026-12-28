/**
 * stuck-loop.ts: the retry loops of one session, for the stuck_loop and first_error
 * watches.
 *
 * Mirrors `packages/worker/src/eventlog/stuckLoop.ts` rule for rule. The worker folds
 * a call when it arrives and keeps the state, this plane folds the whole session for
 * every check, and `scripts/check-watch-parity.test.mjs` holds the two together.
 */
import {
  ABANDONED_THRESHOLD_MS,
  isFurtherCallOfReply,
  subagentKeyOf,
  type ToolCallEvent,
} from "@seorak/types";
import type { LocalStuckLoopRuns, LocalToolRun } from "./evaluators.ts";

/**
 * How long a loop counts after its last call ended. The alert says that the agent
 * is stuck now, so a loop that is over drops out when the same silence would end a
 * live session. Until then it counts with all of its repeats, however long ago it
 * began and however many calls followed it.
 */
export const STUCK_LOOP_WINDOW_MS = ABANDONED_THRESHOLD_MS;

/** The most tools that may take turns in one failing cycle. */
const MAX_PERIOD = 3;

/**
 * How many loops of one kind are kept at once. Each one after the first is newer and
 * shorter than the one before it, so a ninth takes at least 45 calls. The limit is
 * there for the worker, which stores them.
 */
const MAX_LOOPS = 8;

/** How many subagents are followed at once: those that failed last. */
const MAX_AGENTS = 16;

/** One tool, or two or three tools in turn, called over and over. */
interface RetryLoop {
  /** The tools of one round, starting with the one the loop started with. */
  tools: string[];
  /** How many complete rounds followed each other. */
  count: number;
  /** When the last of its calls was over, in epoch milliseconds. */
  at: number;
}

/** Tries that follow each other: the tools and the ends of the last three, how many in a
 *  row repeated the tool of the one, two and three before them, and when the last try of
 *  each of those stretches was over. */
interface OpenLoop {
  tools: string[];
  ends: number[];
  same: number[];
  at: number[];
}

/** What the watch needs of a session's tool calls, whenever it is asked. */
export interface StuckLoopState {
  /** One call has said whether it failed. Until then every call may be a retry. */
  flagged: boolean;
  /** The first call since the last end of the session that failed. */
  first: { tool: string; at: number } | null;
  /** The tries of the main agent since its last call that was no retry. Calls that name no
   *  agent are among them. */
  open: OpenLoop | null;
  /** The same for each subagent that has some, by its key, the one that failed last at the
   *  end. A list, because an object would not keep keys of digits alone in that order. */
  agents?: [key: string, open: OpenLoop][];
  /** The loops that can still be the longest one that counts, longest first. */
  runs: RetryLoop[];
  cycles: RetryLoop[];
}

export function emptyStuckLoopState(): StuckLoopState {
  return { flagged: false, first: null, open: null, runs: [], cycles: [] };
}

/**
 * Add a loop and drop every loop that can no longer be the one to tell: it has
 * stopped counting, or another one is at least as long and ended no earlier. Over
 * the limit the second longest goes: the longest is the one to tell now, and the
 * newest will count for the longest time.
 */
function keepLoop(loops: readonly RetryLoop[], loop: RetryLoop): RetryLoop[] {
  const others = loops.filter(
    (other) =>
      other.at > loop.at - STUCK_LOOP_WINDOW_MS &&
      (other.count > loop.count || other.at > loop.at),
  );
  if (others.some((other) => other.count >= loop.count && other.at >= loop.at)) return others;
  const kept = [...others, loop].sort((a, b) => b.count - a.count);
  if (kept.length > MAX_LOOPS) kept.splice(1, 1);
  return kept;
}

/**
 * An open loop with one more retry. A further call of a reply is no try of its own when it
 * repeats the tool before it: the agent has not seen yet that this one failed. The try goes
 * on until the call is over.
 */
function withRetry(before: OpenLoop | null, call: ToolCallEvent, endedAt: number): OpenLoop {
  if (before !== null && before.tools.at(-1) === call.toolName && isFurtherCallOfReply(call)) {
    const later = (at: number): number => Math.max(at, endedAt);
    return {
      ...before,
      ends: [...before.ends.slice(0, -1), later(before.ends.at(-1)!)],
      at: before.at.map(later),
    };
  }
  const none = new Array<number>(MAX_PERIOD).fill(0);
  const { tools, ends: earlier, same, at } = before ?? { tools: [], ends: [], same: none, at: none };
  const repeats = (i: number): boolean => tools.at(-1 - i) === call.toolName;
  const ends = [...earlier, endedAt].slice(-MAX_PERIOD);
  return {
    tools: [...tools, call.toolName].slice(-MAX_PERIOD),
    ends,
    same: same.map((calls, i) => (repeats(i) ? calls + 1 : 0)),
    at: at.map((ended, i) =>
      repeats(i) ? Math.max(ended, endedAt) : Math.max(...ends.slice(-1 - i)),
    ),
  };
}

/** The open loop of one agent, `undefined` for the main one. */
function openLoopOf(state: StuckLoopState, agent: string | undefined): OpenLoop | null {
  if (agent === undefined) return state.open;
  return state.agents?.find(([key]) => key === agent)?.[1] ?? null;
}

/** Parallel agents do not retry each other's calls, so each one has an open loop of its own. */
function setOpenLoop(state: StuckLoopState, agent: string | undefined, open: OpenLoop | null): void {
  if (agent === undefined) {
    state.open = open;
    return;
  }
  const agents = (state.agents ?? []).filter(([key]) => key !== agent);
  if (open !== null) agents.push([agent, open]);
  if (agents.length === 0) delete state.agents;
  else state.agents = agents.slice(-MAX_AGENTS);
}

/**
 * Take in one tool call, in the order `at`, `local_seq`. Only a failure is a retry, and
 * any other call ends the open loop of its agent. A session whose calls carry no error
 * flag has no failure to go by, so there every call counts, until the first flag.
 */
export function foldStuckLoopCall(
  state: StuckLoopState,
  call: ToolCallEvent,
  storedAt: string,
): void {
  if (typeof call.errored === "boolean" && !state.flagged) {
    state.flagged = true;
    state.open = null;
    delete state.agents;
    state.runs = [];
  }
  const agent = subagentKeyOf(call.eventId);
  if (state.flagged && call.errored !== true) {
    setOpenLoop(state, agent, null);
    return;
  }

  // Some agents stamp a call when it starts and some when it ends, and both kinds
  // may send its duration. No call was stored before it was over, and the clock that
  // stored it is the one a check goes by, so an agent's fast clock ends there too.
  const endedAt = Math.min(Date.parse(call.at) + (call.durationMs ?? 0), Date.parse(storedAt));
  if (call.errored === true) state.first ??= { tool: call.toolName, at: endedAt };

  const open = withRetry(openLoopOf(state, agent), call, endedAt);
  setOpenLoop(state, agent, open);

  for (let period = 1; period <= (state.flagged ? MAX_PERIOD : 1); period += 1) {
    const calls = open.same[period - 1]! + period;
    const count = Math.floor(calls / period);
    const lastTools = open.tools.slice(-period);
    // Two rounds make a cycle, and one tool in every place is a run.
    if (period > 1 && (count < 2 || lastTools.every((tool) => tool === lastTools[0]))) {
      continue;
    }
    // The loop may be in the middle of a round, so its first tool is not always
    // the first of its last ones.
    const start = (period - (calls % period)) % period;
    const loop = {
      tools: [...lastTools.slice(start), ...lastTools.slice(0, start)],
      count,
      at: open.at[period - 1]!,
    };
    if (period === 1) state.runs = keepLoop(state.runs, loop);
    else state.cycles = keepLoop(state.cycles, loop);
  }
}

/** The loops and the first failure that count at `now`. */
export function stuckLoopRunsAt(state: StuckLoopState, now: number): LocalStuckLoopRuns {
  const counts = ({ at }: { at: number }): boolean => at > now - STUCK_LOOP_WINDOW_MS;
  const longest = (loops: readonly RetryLoop[]): LocalToolRun | null => {
    const loop = loops.find(counts);
    return loop === undefined ? null : { tool: loop.tools.join(" -> "), count: loop.count };
  };
  const run = longest(state.runs);
  return {
    cadence: state.flagged ? null : run,
    errored: state.flagged ? run : null,
    erroredPresent: state.flagged,
    firstErrored: state.first !== null && counts(state.first) ? { tool: state.first.tool } : null,
    cyclicErrored: longest(state.cycles),
  };
}
