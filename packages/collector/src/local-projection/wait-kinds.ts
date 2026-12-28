/**
 * local-projection/wait-kinds.ts - splits the wall clock of a session between the agent, the person
 * it waits for, and nobody.
 *
 * A wait begins at a completed turn or at a notification that asks for the person,
 * and nothing is counted until it ends. Every stretch of time is counted at most once.
 *
 * Mirrors `packages/worker/src/eventlog/waitKinds.ts` rule for rule.
 */
import {
  SESSION_ACTIVE_GAP_MS,
  SESSION_MAX_CONTINUOUS_GAP_MS,
  WAITS_REPORTED_BY,
  type AgentId,
  type HumanWaitKind,
  type HumanWaitPerformance,
  type HumanWaitStat,
  type SessionEvent,
  type ToolCallEvent,
} from "@seorak/types";
import { medianAboveFloor } from "./performance-math.ts";

/** Single waits of one kind that a session keeps for the median. */
const MAX_WAITS_PER_KIND = 200;

const NO_WAITS = { dropped: 0, droppedMs: 0, overLimit: 0 };

interface SessionWaitsOfKind {
  ms: number[];
  /** Waits beyond MAX_WAITS_PER_KIND, and how long they were in total. */
  dropped: number;
  droppedMs: number;
  overLimit: number;
}

/** A kind is here as soon as the session reported one, whether or not anybody waited. */
export type SessionWaits = Partial<Record<HumanWaitKind, SessionWaitsOfKind>>;

export interface SessionTimeState {
  lastEventMs: number | null;
  agentWorkingMs: number;
  waitingOnHumanMs: number;
  waitTransitions: number;
  idleMs: number;
  /** The end of a turn on its own is only a guess: the agent can go on by itself. A
   *  notification confirms it. */
  pendingWaitKind: "none" | HumanWaitKind;
  pendingWaitAtMs: number | null;
  /** Present from the first turn or notification on, because only then a wait can be
   *  seen. A stored state of a version that did not keep single waits has none. */
  waits?: SessionWaits;
}

type NotificationWaitKind = Exclude<HumanWaitKind, "turnEnd">;

function notificationWaitKind(event: SessionEvent): NotificationWaitKind | null {
  if (event.kind !== "session.notification") return null;
  if (event.notificationType === "permission_prompt") return "approval";
  if (event.notificationType === "idle_prompt") return "idlePrompt";
  return null;
}

function addGap(state: SessionTimeState, gapMs: number): void {
  if (gapMs < 0) return;
  if (gapMs <= SESSION_ACTIVE_GAP_MS) state.agentWorkingMs += gapMs;
  else if (gapMs <= SESSION_MAX_CONTINUOUS_GAP_MS) state.idleMs += gapMs;
}

function openWait(state: SessionTimeState, kind: HumanWaitKind, atMs: number): void {
  state.pendingWaitKind = kind;
  state.pendingWaitAtMs = atMs;
}

function dropWait(state: SessionTimeState): void {
  state.pendingWaitKind = "none";
  state.pendingWaitAtMs = null;
}

/** A wait over the limit adds no time: nobody was there to answer. */
function countWait(state: SessionTimeState, kind: HumanWaitKind, waitedMs: number): void {
  if (waitedMs < 0) return;
  const overLimit = waitedMs > SESSION_MAX_CONTINUOUS_GAP_MS;
  if (!overLimit) {
    state.waitingOnHumanMs += waitedMs;
    state.waitTransitions += 1;
  }
  const ofKind = state.waits?.[kind];
  if (ofKind === undefined) return;
  if (overLimit) {
    ofKind.overLimit += 1;
  } else if (ofKind.ms.length < MAX_WAITS_PER_KIND) {
    ofKind.ms.push(waitedMs);
  } else {
    ofKind.dropped += 1;
    ofKind.droppedMs += waitedMs;
  }
}

/**
 * The event of a call is written when it has ended. Its duration leaves out the time
 * in which the call waited for permission, unless the agent did not send one and the
 * collector measured from the moment the agent asked for the call. Such a duration
 * reaches back before the notification and does not say when the call began, so the
 * wait then ends with the call.
 */
function approvedCallBeganAt(event: ToolCallEvent, waitedFrom: number, atMs: number): number {
  const beganAtMs = atMs - (event.durationMs ?? 0);
  return beganAtMs < waitedFrom ? atMs : beganAtMs;
}

/** Fold the time up to one ordered event of the session's timeline. */
export function foldSessionTime(
  state: SessionTimeState,
  event: SessionEvent,
  atMs: number,
): void {
  const { pendingWaitKind: waitKind, pendingWaitAtMs: waitedFrom, lastEventMs } = state;
  state.lastEventMs = lastEventMs === null ? atMs : Math.max(lastEventMs, atMs);
  const asksFor = notificationWaitKind(event);
  if (event.kind === "session.turn" || event.kind === "session.notification") {
    state.waits ??= {};
    const reported = event.kind === "session.turn" ? "turnEnd" : asksFor;
    if (reported !== null) state.waits[reported] ??= { ms: [], ...NO_WAITS };
  }

  if (waitKind === "none" || waitedFrom === null) {
    if (lastEventMs !== null) addGap(state, atMs - lastEventMs);
    if (asksFor !== null) openWait(state, asksFor, atMs);
  } else {
    switch (event.kind) {
      case "session.prompt":
        dropWait(state);
        countWait(state, waitKind, atMs - waitedFrom);
        break;
      case "session.notification":
        // The wait goes on from where it began. Only a guess learns its kind.
        if (waitKind === "turnEnd" && asksFor !== null) state.pendingWaitKind = asksFor;
        break;
      case "tool.call": {
        dropWait(state);
        if (waitKind === "turnEnd") {
          addGap(state, atMs - waitedFrom);
          break;
        }
        const beganAtMs = approvedCallBeganAt(event, waitedFrom, atMs);
        countWait(state, waitKind, beganAtMs - waitedFrom);
        addGap(state, atMs - beganAtMs);
        break;
      }
      case "session.turn":
        dropWait(state);
        if (waitKind === "turnEnd") addGap(state, atMs - waitedFrom);
        else countWait(state, waitKind, atMs - waitedFrom);
        break;
      case "session.end":
        // The agent had stopped and nobody answered: neither worked nor waited for.
        dropWait(state);
        break;
      default:
        // A compaction or a resumed session is no answer.
        break;
    }
  }

  if (event.kind === "session.turn" && event.outcome === "completed") {
    openWait(state, "turnEnd", atMs);
  }
}

function waitStat(sessions: readonly SessionWaits[], kind: HumanWaitKind): HumanWaitStat {
  const kept: number[] = [];
  let totalMs = 0;
  let overLimit = 0;
  let droppedCount = 0;
  for (const waits of sessions) {
    const ofKind = waits[kind];
    if (ofKind === undefined) continue;
    for (const ms of ofKind.ms) {
      kept.push(ms);
      totalMs += ms;
    }
    totalMs += ofKind.droppedMs;
    droppedCount += ofKind.dropped;
    overLimit += ofKind.overLimit;
  }
  return {
    count: kept.length + droppedCount,
    totalMs,
    medianMs: medianAboveFloor(kept),
    overLimit,
    droppedCount,
  };
}

/**
 * Reduce the waits of the sessions in a window. No waits of a kind are zero only if a
 * session could have reported one: its agent is known to, or it has reported one that
 * did not count.
 */
export function buildHumanWaits(
  sessions: ReadonlyArray<{
    agent: AgentId;
    stats?: Pick<SessionTimeState, "waits"> | undefined;
  }>,
): HumanWaitPerformance {
  const observed: SessionWaits[] = [];
  const known = new Set<HumanWaitKind>();
  for (const { agent, stats } of sessions) {
    if (stats?.waits === undefined) continue;
    observed.push(stats.waits);
    for (const kind of WAITS_REPORTED_BY.get(agent) ?? []) known.add(kind);
    for (const kind of Object.keys(stats.waits)) known.add(kind as HumanWaitKind);
  }
  const stat = (kind: HumanWaitKind): HumanWaitStat | null =>
    known.has(kind) ? waitStat(observed, kind) : null;
  return {
    sessionsObserved: observed.length,
    approval: stat("approval"),
    idlePrompt: stat("idlePrompt"),
    turnEnd: stat("turnEnd"),
  };
}
