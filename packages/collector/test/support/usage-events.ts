/**
 * Events of a history that holds usage counted both ways: a bare UUID is what an older
 * Seorak gave its events, `u2-` marks one whose usage counts each reply once.
 */
import {
  countedOnceEventId,
  unreadUsageEventId,
  type SessionEvent,
  type SessionStartEvent,
  type SessionTokensEvent,
  type ToolCallEvent,
} from "@seorak/types";
import { FIXTURE_PRICED_MODEL } from "./local-history-fixture.ts";

const uuid = (n: number, version: 4 | 5): string =>
  `${n.toString(16).padStart(8, "0")}-7a44-${version}d0b-9c1f-5e6a7b8c9d0e`;

/** What the old hooks gave an event: a random UUID. */
export const oldId = (n: number): string => uuid(n, 4);
/** What the old OpenCode reader made from a hash. */
export const oldHashedId = (n: number): string => uuid(n, 5);
/** What a hook gives a call whose usage it could not read. */
export const unreadId = (n: number): string => unreadUsageEventId(uuid(n, 4));
export const newId = (n: number): string => countedOnceEventId(uuid(n, 4));

export function start(
  sessionId: string,
  at: string,
  repoId: string,
  agent = "claude-code",
  extra: Partial<SessionStartEvent> = {},
): SessionEvent {
  return {
    kind: "session.start",
    eventId: `${sessionId}-start`,
    sessionId,
    at,
    repoId,
    repoLabel: `repo-${repoId.slice(0, 4)}`,
    agent,
    agentVersion: "1.0.0",
    ...extra,
  };
}

/** One call of a priced model that used `tokens` input tokens. `models: undefined` leaves the models out. */
export function call(
  sessionId: string,
  eventId: string,
  at: string,
  tokens: number,
  extra: Partial<Omit<ToolCallEvent, "models">> & { models?: ToolCallEvent["models"] | undefined } = {},
): ToolCallEvent {
  const usage = { inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
  const { models, ...rest } = { models: [{ model: FIXTURE_PRICED_MODEL, ...usage }], ...extra };
  return {
    kind: "tool.call",
    eventId,
    sessionId,
    at,
    toolName: "Edit",
    ...usage,
    ...(models && { models }),
    ...rest,
  };
}

/** A snapshot of a session that has used `tokens` input tokens so far. */
export function snapshot(
  sessionId: string,
  eventId: string,
  at: string,
  tokens: number,
  model = FIXTURE_PRICED_MODEL,
): SessionTokensEvent {
  return {
    kind: "session.tokens",
    eventId,
    sessionId,
    at,
    models: [
      { model, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ],
  };
}

/**
 * A history whose calls carry right ids, or old ones. With `some`, every call has an old
 * one and a right one directly after it, so that each run and each stretch of work holds both.
 */
export function countedTwoWays(
  events: readonly SessionEvent[],
  old: "none" | "some" | "all",
): SessionEvent[] {
  return events.flatMap((event, index): SessionEvent[] => {
    if (event.kind !== "tool.call") return [event];
    const n = 1_000 + index;
    if (old === "none") return [{ ...event, eventId: newId(n) }];
    const stored = { ...event, eventId: oldId(n) };
    if (old === "all") return [stored];
    const { verificationKind: _kind, verificationPassed: _passed, ...work } = event;
    return [stored, { ...work, eventId: newId(n), toolName: "Read", errored: false }];
  });
}

/** Each writer that once stored wrong usage, with the bare id it gave the event. */
const OLD_WRITERS = [
  { agent: "claude-code", kind: "call", oldId },
  { agent: "gemini-cli", kind: "snapshot", oldId },
  { agent: "opencode", kind: "snapshot", oldId: oldHashedId },
  // The session's start was never captured.
  { agent: null, kind: "call", oldId },
] as const;

/** The project of a writer above. A session without a start has none. */
export const oldWriterRepo = (agent: string): string =>
  (["claude-code", "gemini-cli", "opencode"].indexOf(agent) + 5).toString().repeat(64);

/**
 * For each writer three sessions `daysAgo` days before `nowMs`: one with usage of an older
 * version, one with usage that counts, and one that went on after an update and has both.
 */
export function oldUsageFixture(nowMs: number, daysAgo: number): SessionEvent[] {
  return OLD_WRITERS.flatMap(({ agent, kind, oldId: writersOldId }, writer) =>
    (["old", "new", "both"] as const).flatMap((usage, index): SessionEvent[] => {
      const sessionId = `${agent ?? "no-start"}-${usage}-${daysAgo}`;
      const n = 10_000 * daysAgo + 1_000 * writer + 100 * index;
      const at = (minute: number): string =>
        new Date(nowMs - daysAgo * 86_400_000 + (90 * writer + 20 * index + minute - 400) * 60_000).toISOString();
      const used = (id: string, minute: number, tokens: number): SessionEvent[] => {
        if (kind === "call") return [call(sessionId, id, at(minute), tokens, { errored: false })];
        // The hook of these agents stores each call, and no usage with it.
        const { models: _, ...bare } = call(sessionId, oldId(n + minute + 50), at(minute), 0, { errored: false });
        return [bare, snapshot(sessionId, id, at(minute + 1), tokens)];
      };
      return [
        ...(agent === null ? [] : [start(sessionId, at(0), oldWriterRepo(agent), agent)]),
        ...(usage === "new" ? [] : used(writersOldId(n + 1), 1, 700_000 + n)),
        ...(usage === "old" ? [] : used(newId(n + 5), 5, 900_000 + n)),
      ];
    }),
  );
}

/** For each writer above a session with old usage nine days ago that was opened again a day
 *  ago: one that used something since, which counts, and one that only ended. */
export function reopenedFixture(nowMs: number): SessionEvent[] {
  return OLD_WRITERS.flatMap(({ agent, kind, oldId: writersOldId }, writer) =>
    (["used", "ended"] as const).flatMap((since, index): SessionEvent[] => {
      const sessionId = `${agent ?? "no-start"}-${since}-again`;
      const n = 200_000 + 1_000 * writer + 100 * index;
      const at = (daysAgo: number, minute: number): string =>
        new Date(nowMs - daysAgo * 86_400_000 + (90 * writer + 20 * index + minute - 400) * 60_000).toISOString();
      const used = (id: string, time: string, tokens: number): SessionEvent[] => {
        if (kind === "call") return [call(sessionId, id, time, tokens, { errored: false })];
        const { models: _, ...bare } = call(sessionId, `${id}-call`, time, 0, { errored: false });
        return [bare, snapshot(sessionId, id, time, tokens)];
      };
      return [
        ...(agent === null ? [] : [start(sessionId, at(9, 0), oldWriterRepo(agent), agent)]),
        ...used(writersOldId(n + 1), at(9, 1), 700_000),
        // A right total before the period, so that its growth in the period is known.
        ...(kind === "call" ? [] : used(newId(n + 2), at(9, 2), 800_000)),
        ...(since === "used" ? used(newId(n + 3), at(1, 3), 900_000) : []),
        { kind: "session.end", eventId: `${sessionId}-end`, sessionId, at: at(1, 4), reason: "other" },
      ];
    }),
  );
}

/** Two sessions on two days: one with calls whose usage could not be read, and one with such
 *  a call beside one that counts. The second started a third, whose usage counts. */
export function unreadFixture(nowMs: number, daysAgo: number): SessionEvent[] {
  return ["alone", "beside"].flatMap((usage, index): SessionEvent[] => {
    const sessionId = `unread-${usage}-${daysAgo}`;
    const n = 300_000 + 1_000 * daysAgo + 100 * index;
    const at = (minute: number): string =>
      new Date(nowMs - daysAgo * 86_400_000 + (1_440 * index + minute - 400) * 60_000).toISOString();
    return [
      start(sessionId, at(0), oldWriterRepo("claude-code")),
      call(sessionId, unreadId(n), at(1), 0, { models: undefined, errored: false }),
      ...(usage === "alone"
        ? []
        : [
            call(sessionId, newId(n + 1), at(2), 200_000, { errored: false }),
            start(`${sessionId}-child`, at(3), oldWriterRepo("claude-code"), "claude-code", {
              parentSessionId: sessionId,
              rootSessionId: sessionId,
              depth: 1,
            }),
            call(`${sessionId}-child`, newId(n + 2), at(4), 100_000, { errored: false }),
          ]),
    ];
  });
}

/** Two sessions on two days: one whose only tokens name no model and bring no dollars, and
 *  one that has such a call beside one with a model. */
export function unnamedModelFixture(nowMs: number, daysAgo: number): SessionEvent[] {
  return ["alone", "beside"].flatMap((usage, index): SessionEvent[] => {
    const sessionId = `unnamed-${usage}-${daysAgo}`;
    const at = (minute: number): string =>
      new Date(nowMs - daysAgo * 86_400_000 + (1_440 * index + minute - 400) * 60_000).toISOString();
    const { models: _, ...unnamed } = call(sessionId, `${sessionId}-call`, at(1), 300_000, { errored: false });
    return [
      start(sessionId, at(0), oldWriterRepo("claude-code")),
      unnamed,
      ...(usage === "alone" ? [] : [call(sessionId, `${sessionId}-named`, at(2), 200_000, { errored: false })]),
    ];
  });
}

/**
 * Running totals that are easily read wrong: a session that was silent for three periods, a
 * model that the first right snapshot does not name, and sessions of one old snapshot alone,
 * with tokens in it and without. The last one has calls, and nothing wrong with it.
 */
export function runningTotalFixture(nowMs: number): SessionEvent[] {
  const day = 1_440;
  const at = (minutes: number): string => new Date(nowMs - minutes * 60_000).toISOString();
  const other = "claude-sonnet-4-5";
  const total = (sessionId: string, id: string, minutes: number, tokens: number, ofOther = 0) => {
    const event = snapshot(sessionId, id, at(minutes), tokens);
    if (ofOther > 0) event.models.push(...snapshot(sessionId, id, at(minutes), ofOther, other).models);
    return event;
  };
  const session = (sessionId: string, agent: string, minutes: number, ...events: SessionEvent[]) => [
    start(sessionId, at(minutes), oldWriterRepo(agent), agent),
    ...events,
  ];
  const { models: _, ...bare } = call("silent", oldId(90_001), at(2 * day - 1), 0, { errored: false });
  return [
    ...session(
      "silent",
      "gemini-cli",
      25 * day,
      total("silent", newId(90_002), 24 * day, 4_000_000),
      total("silent", newId(90_003), 2 * day, 5_000_000),
      bare,
    ),
    ...session(
      "renamed",
      "opencode",
      3_000,
      total("renamed", oldHashedId(90_004), 2_990, 9_000_000, 5_000_000),
      total("renamed", newId(90_005), 2_980, 1_000_000),
      total("renamed", newId(90_006), 2_970, 2_000_000, 3_000_000),
    ),
    ...session("alone", "gemini-cli", 2_800, total("alone", oldId(90_007), 2_790, 800_000)),
    ...session("zeros", "gemini-cli", 2_700, total("zeros", oldId(90_008), 2_690, 0)),
    ...session("calls", "claude-code", 2_600, call("calls", newId(90_009), at(2_590), 100_000, { errored: false })),
  ];
}
