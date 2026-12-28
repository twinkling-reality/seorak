/**
 * private-credential-dates.test.ts: what a credential limited to dates may learn of a
 * run that is not wholly inside them (ADR 002). The owner cell answers the same in
 * packages/worker/test/private-credential-dates.test.ts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unreadUsageEventId, type ExternalCursor, type SessionEvent } from "@seorak/types";
import { afterEach, describe, expect, it } from "vitest";
import {
  authorizeLocalIntegrationCredential,
  createLocalIntegrationCredential,
  LocalIntegrationPageChangedError,
  type LocalIntegrationPrincipal,
} from "../src/local-integration-store.ts";
import {
  queryLocalPrivateLive,
  queryLocalPrivateOutcome,
  queryLocalPrivatePeriod,
  queryLocalPrivatePreflight,
  queryLocalPrivateReplayLens,
  queryLocalPrivateRepoScoreboard,
  queryLocalPrivateResolveSession,
  queryLocalPrivateSessions,
  queryLocalPrivateVerifyRun,
} from "../src/local-private-queries.ts";
import { appendLocalEvent, openLocalHistory } from "../src/local-store.ts";

const now = new Date("2026-08-09T12:00:00.000Z");
const REPO = "a".repeat(64);
const FIRST_DAY = "2026-08-09T10:00:00.000Z";
const LAST_DAY = "2026-08-09T11:00:00.000Z";
const BEFORE = "2026-08-09T09:59:59.999Z";
const AFTER = "2026-08-09T11:00:00.001Z";
const temporary: string[] = [];

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function directory(events: readonly SessionEvent[]): string {
  const path = mkdtempSync(join(tmpdir(), "seorak-credential-dates-"));
  temporary.push(path);
  for (const event of events) appendLocalEvent(event, path, now.getTime());
  return path;
}

function reader(
  dir: string,
  restrictions: { dataNotBefore?: string; dataNotAfter?: string; repoId?: string } = {},
): LocalIntegrationPrincipal {
  const audience = "http://127.0.0.1:4318/api/v1";
  const { token } = createLocalIntegrationCredential({
    directory: dir,
    audience,
    scopes: ["period:read", "sessions:read", "replay:read", "live:read"],
    expiresAt: "2026-08-10T12:00:00.000Z",
    nowMs: now.getTime(),
    ...restrictions,
  });
  const authorized = authorizeLocalIntegrationCredential(`Bearer ${token}`, {
    directory: dir,
    audience,
    scope: "sessions:read",
    routeClass: "read",
    nowMs: now.getTime(),
  });
  if (!authorized.ok) throw new Error(`authorization failed: ${authorized.reason}`);
  return authorized.principal;
}

const DURING = { dataNotBefore: FIRST_DAY, dataNotAfter: LAST_DAY };

const start = (sessionId: string, at: string, over: Partial<SessionEvent> = {}): SessionEvent =>
  ({
    kind: "session.start", eventId: `${sessionId}-start-${at}`, sessionId, at,
    repoId: REPO, repoLabel: "project", agent: "claude-code", agentVersion: "1.0.0", ...over,
  }) as SessionEvent;
const call = (sessionId: string, at: string, over: Partial<SessionEvent> = {}): SessionEvent =>
  ({
    kind: "tool.call", eventId: `u2-${sessionId}-call-${at}`, sessionId, at, toolName: "Edit",
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, errored: false, ...over,
  }) as SessionEvent;
const end = (sessionId: string, at: string): SessionEvent =>
  ({ kind: "session.end", eventId: `${sessionId}-end-${at}`, sessionId, at, reason: "clear" });

/** A run that began on the first instant of the dates and ended on the last. */
const inside = (sessionId = "run"): SessionEvent[] => [
  start(sessionId, FIRST_DAY),
  call(sessionId, "2026-08-09T10:30:00.000Z"),
  end(sessionId, LAST_DAY),
];

/** One event of each kind about a run, stored after the run and dated `at`. */
function late(kind: SessionEvent["kind"], at: string, sessionId = "run"): SessionEvent {
  const envelope = { kind, eventId: `late-${kind}-${sessionId}`, sessionId, at };
  const repo = { repoId: REPO, repoLabel: "project" };
  switch (kind) {
    case "session.start":
      return start(sessionId, at);
    case "tool.call":
      return call(sessionId, at);
    case "session.notification":
      return { ...envelope, notificationType: "idle_prompt" } as SessionEvent;
    case "session.turn":
      return { ...envelope, outcome: "failed" } as SessionEvent;
    case "session.end":
      return { ...envelope, reason: "logout" } as SessionEvent;
    case "session.tokens":
      return {
        ...envelope,
        models: [{ model: "gpt-5-codex", inputTokens: 90, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0 }],
      } as SessionEvent;
    case "session.delta":
      return {
        ...envelope, ...repo, gitContext: "clean", startGitContext: "clean", headMoved: true, commitsLanded: 3,
        filesTouchedUncommitted: 0, linesAddedUncommitted: 0, linesDeletedUncommitted: 0, generatedLinesExcludedUncommitted: 0,
      } as SessionEvent;
    case "session.linesurvival":
      return {
        ...envelope, repoId: REPO, gitContext: "clean", rung: "3d", fate: "retained",
        commitsChecked: 3, linesAuthored: 30, linesSurviving: 20,
      } as SessionEvent;
    case "session.integrity":
      return {
        ...envelope, ...repo,
        receipt: {
          status: "unverified", editCalls: 9, verifiedKinds: [], verificationRunsTotal: 0, verificationRunsPassed: 0,
          lastVerificationPassed: null, unverifiedEditsAfterCheck: 0,
          hygiene: {
            diffInspected: true, testFilesDeleted: 0, testCasesDeleted: 0, skipsAdded: 0, suppressionsAdded: 0, editThrashFiles: 0,
          },
        },
      } as SessionEvent;
    default:
      return envelope as SessionEvent;
  }
}

const WORK = [
  "session.start", "session.prompt", "tool.call", "session.notification",
  "session.turn", "session.compact", "session.tokens", "session.end",
] as const;
const FINDINGS = ["session.delta", "session.integrity", "session.linesurvival"] as const;

/** Whether each read shows `run` to a credential limited to the dates. */
async function shown(dir: string) {
  const { sessionRef } = queryLocalPrivateSessions(reader(dir), { directory: dir, now, limit: 1, cursor: null })
    .items[0]!;
  const dated = reader(dir, DURING);
  const at = { directory: dir, now };
  const page = queryLocalPrivateSessions(dated, { ...at, limit: 10, cursor: null });
  return {
    page: page.items.length,
    matched: page.coverage.matchedSessionCount,
    live: queryLocalPrivateLive(dated, at).sessions.length,
    resolve: queryLocalPrivateResolveSession(dated, { agent: "claude-code", nativeSessionId: "run" }, at).session !== null,
    outcome: (await queryLocalPrivateOutcome(dated, sessionRef, at)).outcome !== null,
    verify: (await queryLocalPrivateVerifyRun(dated, sessionRef, at)).receipt !== null,
    lens: (await queryLocalPrivateReplayLens(dated, sessionRef, "tool-mix", at)).result !== null,
  };
}

const ALL = { page: 1, matched: 1, live: 1, resolve: true, outcome: true, verify: true, lens: true };
const NONE = { page: 0, matched: 0, live: 0, resolve: false, outcome: false, verify: false, lens: false };

describe("a run with work stored late, for a credential limited to dates", () => {
  it("is shown while nothing of it is dated outside, the first and the last instant included", async () => {
    expect(await shown(directory(inside()))).toEqual(ALL);
  });

  it.each([...WORK, ...FINDINGS])("is refused by every read when a %s of it is dated before the first day", async (kind) => {
    expect(await shown(directory([...inside(), late(kind, BEFORE)]))).toEqual(NONE);
    expect(await shown(directory([...inside(), late(kind, "2026-06-01T00:00:00.000Z")]))).toEqual(NONE);
  });

  it.each(WORK)("is refused by every read when a %s of it is dated after the last day", async (kind) => {
    expect(await shown(directory([...inside(), late(kind, AFTER)]))).toEqual(NONE);
  });

  it.each(FINDINGS)("stays when a %s about it was written after the last day", async (kind) => {
    expect(await shown(directory([...inside(), late(kind, AFTER)]))).toEqual(ALL);
  });

  it("is judged by the instant of an event, however an older build spelled its time", async () => {
    const respell = (at: string) => {
      const dir = directory([...inside(), late("tool.call", "2026-08-09T10:15:00.000Z")]);
      const database = openLocalHistory(dir);
      try {
        const { changes } = database.prepare("UPDATE local_event SET at = ? WHERE event_id = ?")
          .run(at, late("tool.call", "2026-08-09T10:15:00.000Z").eventId) as { changes: number };
        expect(Number(changes)).toBe(1);
        database.prepare("INSERT OR IGNORE INTO local_hour SELECT ?, session_id, revision, agent, event_count, tool_call_count, errored_tool_call_count, prompt_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, cost_known, dirty, synced_revision FROM local_hour WHERE session_id = 'run' LIMIT 1")
          .run(at.slice(0, 13));
      } finally {
        database.close();
      }
      return dir;
    };
    // 09:30 and 10:30 in UTC; each sorts on the other side of the first day as text.
    expect(await shown(respell("2026-08-09T23:30:00+14:00"))).toEqual(NONE);
    expect(await shown(respell("2026-08-08T20:30:00-14:00"))).toEqual(ALL);
  });
});

describe("the aggregates for a credential limited to dates", () => {
  const DATES = { dataNotBefore: "2026-08-01T12:00:00.000Z", dataNotAfter: "2026-08-10T00:00:00.000Z" };
  const FILE = "f".repeat(64);

  /** What everybody may know who sees these dates: one finished run, and two at work. */
  const known: SessionEvent[] = [
    start("done", "2026-08-05T10:00:00.000Z"),
    call("done", "2026-08-05T10:10:00.000Z", usage(1_000)),
    late("session.delta", "2026-08-05T10:20:00.000Z", "done"),
    end("done", "2026-08-05T10:30:00.000Z"),
    start("rescuer", "2026-08-09T11:30:00.000Z", {
      agent: "codex", parentSessionId: "crossing", depth: 1,
    } as Partial<SessionEvent>),
    call("rescuer", "2026-08-09T11:55:00.000Z", { fileId: FILE }),
    {
      ...late("session.integrity", "2026-08-09T11:56:00.000Z", "rescuer"),
      rescuedFromSessionId: "crossing", rescuedFromAgent: "claude-code", rescuedFilesCount: 1,
    } as SessionEvent,
  ];

  /** A run like those above that began before the first day and is still at work. */
  const crossing: SessionEvent[] = [
    start("crossing", "2026-07-31T10:00:00.000Z"),
    call("crossing", "2026-07-31T10:10:00.000Z", usage(10_000)),
    call("crossing", "2026-08-08T10:10:00.000Z", { ...usage(20_000), verificationKind: "test", verificationPassed: false, errored: true }),
    call("crossing", "2026-08-09T11:50:00.000Z", { fileId: FILE, ...usage(30_000) }),
    // It landed nothing, which would halve the rate of the runs above.
    { ...late("session.delta", "2026-08-08T10:20:00.000Z", "crossing"), headMoved: false, commitsLanded: 0 } as SessionEvent,
    late("session.linesurvival", "2026-08-08T10:30:00.000Z", "crossing"),
    late("session.integrity", "2026-08-09T11:51:00.000Z", "crossing"),
  ];
  /** The same, seen only by a prompt that was stored late. */
  const storedLate: SessionEvent[] = [
    start("late", "2026-08-07T10:00:00.000Z", { agent: "gemini-cli" } as Partial<SessionEvent>),
    call("late", "2026-08-09T11:52:00.000Z", { fileId: FILE, ...usage(40_000) }),
    late("session.tokens", "2026-08-09T11:53:00.000Z", "late"),
    late("session.integrity", "2026-08-09T11:54:00.000Z", "late"),
    late("session.prompt", "2026-08-01T11:59:59.999Z", "late"),
  ];

  function usage(inputTokens: number): Partial<SessionEvent> {
    const counts = { inputTokens, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
    return { ...counts, models: [{ model: "claude-opus-4-5", ...counts }] } as Partial<SessionEvent>;
  }

  /** Every read of more than one run. References are random, so they are left out. */
  async function answers(events: readonly SessionEvent[], dates = DATES) {
    const dir = directory(events);
    const principal = reader(dir, dates);
    const at = { directory: dir, now };
    const told = {
      period: await queryLocalPrivatePeriod(principal, 7, at),
      scoreboard: await queryLocalPrivateRepoScoreboard(principal, { rangeDays: 7 }, at),
      preflight: queryLocalPrivatePreflight(principal, {}, at),
      live: queryLocalPrivateLive(principal, at),
      page: queryLocalPrivateSessions(principal, { ...at, limit: 10, cursor: null }),
    };
    return JSON.parse(JSON.stringify(told).replaceAll(/"(ses|prj)_[^"]+"/g, '"$1"')) as typeof told;
  }

  it.each([
    ["began before the first day", crossing],
    ["has a prompt from before the first day", storedLate],
    ["began before it and has a call whose usage could not be read", [
      ...crossing,
      call("crossing", "2026-08-08T10:40:00.000Z", { eventId: unreadUsageEventId("crossing") }),
    ]],
  ])("say nothing of a run that %s", async (_, outside) => {
    const without = await answers(known);
    expect(without.period.metrics).toMatchObject({ sessionCount: 2, toolCallCount: 2, inputTokens: 1_000, shippedChangeRate: 1 });
    expect(without.scoreboard.scoreboard?.integrity).toMatchObject({ rescueCount: 0 });
    expect(without.preflight.preflight).toMatchObject({
      activeSessions: [{ parentSessionRef: null }], recentVerification: { checkedSessionCount: 1 },
    });
    expect(await answers([...known, ...outside])).toEqual(without);
  });

  it("hold no limit of the account, also not one that was read on the days they reach", () => {
    // A share of a week says how much was used on all of its days.
    const limit = {
      kind: "agent.quota", eventId: "limit", sessionId: "limit", at: "2026-08-09T11:00:00.000Z", tool: "codex",
      windows: [{ windowMinutes: 10_080, usedPercent: 97, resetsAt: "2026-08-12T00:00:00.000Z" }],
    } as SessionEvent;
    const dir = directory([...known, limit]);
    const at = { directory: dir, now };
    const headroom = (dates: Partial<typeof DATES>) =>
      queryLocalPrivatePreflight(reader(dir, dates), {}, at).preflight?.quotaHeadroom;
    expect(headroom({})).toHaveLength(1);
    expect(headroom(DATES)).toEqual([]);
  });

  it("count every run for a credential without dates", async () => {
    const all = await answers([...known, ...crossing, ...storedLate], {} as typeof DATES);
    expect(all.period.metrics).toMatchObject({ sessionCount: 4, toolCallCount: 5, shippedChangeRate: 0.5 });
    expect(all.scoreboard.scoreboard?.integrity).toMatchObject({ sessionsEvaluated: 2, rescueCount: 1 });
    expect(all.preflight.preflight).toMatchObject({
      collisions: [{ overlappingFileCount: 1 }], recentVerification: { checkedSessionCount: 3 },
    });
  });
});

/** What work that a credential may not see can still move, from beside its own answers. */
describe("work that a limited credential may not see", () => {
  const DAYS = { dataNotBefore: "2026-08-08T00:00:00.000Z", dataNotAfter: "2026-08-10T00:00:00.000Z" };
  const OTHER = "b".repeat(64);
  const day = (id: string, hour: string): SessionEvent[] => [
    start(id, `2026-08-08T${hour}:00:00.000Z`),
    late("session.end", `2026-08-08T${hour}:30:00.000Z`, id),
  ];

  it.each([
    ["dates", DAYS, start("unseen", "2026-08-07T10:00:00.000Z")],
    ["a project", { repoId: REPO }, start("unseen", "2026-08-09T11:00:00.000Z", { repoId: OTHER })],
  ])("leaves the cursor of one limited to %s good, and its own work does not", (_, limits, unseen) => {
    const dir = directory([...day("one", "10"), ...day("two", "11"), ...day("three", "12")]);
    const principal = reader(dir, limits);
    const page = (cursor: ExternalCursor | null) => queryLocalPrivateSessions(principal, { directory: dir, now, limit: 1, cursor });
    const { nextCursor } = page(null);
    const next = page(nextCursor);
    appendLocalEvent(unseen, dir, now.getTime());
    expect(page(nextCursor)).toMatchObject({ items: next.items, coverage: { matchedSessionCount: 3 } });
    appendLocalEvent(start("four", "2026-08-08T13:00:00.000Z"), dir, now.getTime());
    expect(() => page(nextCursor)).toThrow(LocalIntegrationPageChangedError);
  });

  it.each([
    ["dates", DAYS, start("unseen", "2026-08-07T10:00:00.000Z"), {}],
    ["a project", { repoId: REPO }, start("unseen", "2026-08-09T00:30:00.000Z", { repoId: OTHER }), { repoId: OTHER }],
  ])("crowds no receipt out of the preflight of one limited to %s", (_, limits, unseen, over) => {
    const receipt = late("session.integrity", "2026-08-09T01:00:00.000Z", "unseen");
    const dir = directory([
      ...day("known", "13"), late("session.integrity", "2026-08-08T14:00:00.000Z", "known"), unseen, { ...receipt, ...over } as SessionEvent,
    ]);
    // More than the read takes at once, each newer than the one that may be told.
    const database = openLocalHistory(dir);
    database.prepare(
      `WITH RECURSIVE copy(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM copy WHERE n < 5000)
       INSERT INTO local_event (event_id, session_id, kind, at, captured_at, payload_json)
       SELECT event_id || n, session_id, kind, at, captured_at, json_set(payload_json, '$.eventId', event_id || n)
         FROM local_event, copy WHERE event_id = ?`,
    ).run(receipt.eventId);
    database.close();
    const { preflight } = queryLocalPrivatePreflight(reader(dir, limits), {}, { directory: dir, now });
    expect(preflight?.recentVerification).toMatchObject({ checkedSessionCount: 1, unverifiedCount: 1 });
  });

  it("counts a receipt where its run is shown, not where the run was before, and none of a run that is not shown", () => {
    const receipt = late("session.integrity", "2026-08-09T01:00:00.000Z", "moved");
    const events = [
      start("moved", "2026-08-09T00:30:00.000Z", { repoId: OTHER }), { ...receipt, repoId: OTHER } as SessionEvent,
      start("moved", "2026-08-09T02:00:00.000Z"), late("session.integrity", "2026-08-09T03:00:00.000Z", "unknown"),
    ];
    const dir = directory(events);
    const checked = (limits: { repoId?: string }) =>
      queryLocalPrivatePreflight(reader(dir, limits), {}, { directory: dir, now }).preflight?.recentVerification.checkedSessionCount;
    expect([checked({ repoId: OTHER }), checked({ repoId: REPO }), checked({})]).toEqual([0, 1, 1]);
  });
});
