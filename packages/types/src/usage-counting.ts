/**
 * Which way the usage of a stored event was counted, and whether it counts.
 *
 * A model reply can reach a transcript as several rows that all carry the usage of
 * the whole reply. Seorak used to add up every row, and it never opened the
 * transcripts of subagents, so the tokens and dollars it stored for Claude Code are
 * wrong in both directions. Gemini CLI and OpenCode had faults of the same kind. A
 * stored event is never changed. What tells a right number from an old one is the
 * event's own id: it starts with `u2-` when each reply was counted once, and it is a
 * bare UUID when an older Seorak wrote it.
 *
 * The rule asks the event and nothing else, so it holds for a hook of an older
 * version that goes on after an update, for a restored backup, for a clock that is
 * wrong, and for the events of a second computer.
 */
import type { IsoTimestamp, ToolCallEvent } from "./events.ts";
import { toolWords } from "./resource-words.ts";

const COUNTED_ONCE = "u2-";
const UNREAD = "u0-";
const SUBAGENT_KEY = /^u2-s([0-9a-f]{8})-/;

/**
 * Every writer that stored wrong usage, and the only place that lists them: the
 * agent, the kind of event that carries its usage, and the version of the bare UUID
 * that writer gave its events (4 is random, 5 is made from a hash). A producer that
 * brings its own ids can avoid that one shape; `ext-<uuid>` is what the ingest SDKs do.
 */
const OLD_WRITERS = [
  { agent: "claude-code", kind: "tool.call", uuidVersion: 4 },
  { agent: "gemini-cli", kind: "session.tokens", uuidVersion: 4 },
  { agent: "opencode", kind: "session.tokens", uuidVersion: 5 },
] as const;

export interface UncountedShape {
  kind: string;
  /** A SQL `LIKE` pattern for the event id. D1 refuses patterns above 50 bytes. */
  idLike: string;
}

const NONE: readonly UncountedShape[] = [];
const SHAPES = new Map<string, readonly UncountedShape[]>();
for (const { agent, kind, uuidVersion } of OLD_WRITERS) {
  const shape = { kind, idLike: `________-____-${uuidVersion}___-____-____________` };
  SHAPES.set(agent, [...(SHAPES.get(agent) ?? NONE), shape]);
  // A session whose start was never captured can belong to any of them.
  SHAPES.set("unknown", [...(SHAPES.get("unknown") ?? NONE), shape]);
}

/** What the uncounted usage events of this agent look like; none for most agents. */
export function uncountedShapes(agent: string | null | undefined): readonly UncountedShape[] {
  return SHAPES.get(agent ?? "unknown") ?? NONE;
}

/** The id of an event whose usage counts each model reply once. `subagentKey` is
 *  eight hex digits that stand for the subagent that made the call, if one did. */
export function countedOnceEventId(uuid: string, subagentKey?: string): string {
  return subagentKey === undefined
    ? `${COUNTED_ONCE}${uuid}`
    : `${COUNTED_ONCE}s${subagentKey}-${uuid}`;
}

/** The id of a call whose usage could not be read. The call is recorded, and the tokens
 *  of a period that holds it are not complete. */
export function unreadUsageEventId(uuid: string): string {
  return `${UNREAD}${uuid}`;
}

/** Whether each model reply was counted once. A call that then brings no usage is
 *  measured all the same: an earlier call already brought its reply, or, when it names
 *  no model, the reply is still being written and a later call brings it. */
export function isCountedOnce(eventId: string): boolean {
  return eventId.startsWith(COUNTED_ONCE);
}

/** Whether the usage of this call could not be read, so that its zeros measure nothing. */
export function isUsageUnread(eventId: string): boolean {
  return eventId.startsWith(UNREAD);
}

/** Whether an earlier call already brought the tokens of this call's reply. All four counts
 *  are asked: a gateway may report the output alone, and then every call brings a reply. */
export function isFurtherCallOfReply(
  call: Pick<
    ToolCallEvent,
    "eventId" | "models" | "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens"
  >,
): boolean {
  return (
    isCountedOnce(call.eventId) &&
    call.models !== undefined &&
    call.inputTokens + call.outputTokens + call.cacheReadTokens + call.cacheWriteTokens === 0
  );
}

export function subagentKeyOf(eventId: string): string | undefined {
  return SUBAGENT_KEY.exec(eventId)?.[1];
}

/** Whether the tokens and dollars of a stored event may be shown. Everything else
 *  about the event always may. */
export function usageCounts(
  agent: string | null | undefined,
  kind: string,
  eventId: string,
): boolean {
  return !uncountedShapes(agent).some(
    (shape) => shape.kind === kind && matchesLike(eventId, shape.idLike),
  );
}

/** `LIKE` for a pattern whose only wildcard is `_`. */
function matchesLike(value: string, pattern: string): boolean {
  if (value.length !== pattern.length) return false;
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] !== "_" && pattern[i] !== value[i]) return false;
  }
  return true;
}

/** Usage of one agent that an answer leaves out, because an older Seorak counted it. */
export interface UsageCountedSince {
  /** `unknown` for sessions whose start was never captured. */
  agent: string;
  /** The newest usage left out, in the period or in the one it is compared with.
   *  No later usage of this agent is left out for this reason. */
  since: IsoTimestamp;
  /** Sessions of the period itself with usage left out. 0 when only the comparison misses some. */
  sessions: number;
}

/**
 * An answer that shows usage and may have left some out. The field is absent when
 * nothing was left out. It stands beside the answer's own type, not in it, because
 * strict wires and complete fixtures are built from those types.
 */
export type WithUsageCounting<T> = T & { usageCountedSince?: UsageCountedSince[] };

/** The sentence every surface shows for one entry; `formatTime` is the surface's own clock. */
export function usageCountedSinceText(
  { agent, since, sessions }: UsageCountedSince,
  formatTime: (at: IsoTimestamp) => string,
): string {
  const usage =
    agent === "unknown" ? "usage of sessions without a known agent" : `${toolWords(agent)} usage`;
  const counted = `Some ${usage} up to ${formatTime(since)} was counted by an older version`;
  if (sessions === 0) {
    return `${counted} and is left out of the comparison. None of it is in this period.`;
  }
  return `${counted} and is left out (${sessions} ${sessions === 1 ? "session" : "sessions"}). No later ${usage} is left out for this reason.`;
}
