/**
 * A session resumed in another repository belongs to the project of its newest start by
 * time, whatever order the starts arrive in. The worker holds the same orders in its own
 * session-project-change.test.ts.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionEvent } from "@seorak/types";
import { afterEach, describe, expect, it } from "vitest";
import { captureSettingsPath, localHistoryDatabasePath } from "../src/paths.ts";
import type { LocalIntegrationPrincipal } from "../src/local-integration-store.ts";
import { buildLocalDeveloperModel, buildLocalOverview, buildLocalScoreboardFold } from "../src/local-projection.ts";
import { queryLocalPrivateProjects, queryLocalPrivateSessions } from "../src/local-private-queries.ts";
import { deriveSessionIntegrityEvent } from "../src/integrity/index.ts";
import { appendLocalEvents } from "../src/local-store.ts";

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

const [ATLAS, BIRCH, CEDAR] = ["a", "b", "c"].map((digit) => digit.repeat(64)) as [string, string, string];
const NOW = new Date("2026-12-09T12:00:00.000Z");
const at = (minute: number): string => new Date(NOW.getTime() - (60 - minute) * 60_000).toISOString();

let ids = 0;
const report = (minute: number) => ({ eventId: `event-${(ids += 1)}`, sessionId: "moved", at: at(minute) });
const startIn = (repoId: string, minute: number, name?: string): SessionEvent => ({
  kind: "session.start",
  ...report(minute),
  repoId,
  repoLabel: repoId.slice(0, 1),
  agent: "claude-code",
  agentVersion: "1.0.0",
  branchWorkType: "feature",
  ...(name === undefined ? {} : { githubRepository: name }),
});
const atlas = (minute: number) => startIn(ATLAS, minute, "acme/atlas");
const birch = (minute: number) => startIn(BIRCH, minute, "acme/birch");
const end = (minute: number): SessionEvent => ({ kind: "session.end", ...report(minute), reason: "other" });
const call = (minute: number): SessionEvent => ({
  kind: "tool.call",
  ...report(minute),
  toolName: "Read",
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
});

const landed = (repoId: string, minute: number): SessionEvent => ({
  kind: "session.delta",
  ...report(minute),
  repoId,
  repoLabel: repoId.slice(0, 1),
  gitContext: "clean",
  startGitContext: "clean",
  headMoved: true,
  commitsLanded: 1,
  filesTouchedUncommitted: 0,
  linesAddedUncommitted: 0,
  linesDeletedUncommitted: 0,
  generatedLinesExcludedUncommitted: 0,
});

const checked = (repoId: string, minute: number, rung: "3d" | "7d"): SessionEvent => ({
  kind: "session.linesurvival",
  ...report(minute),
  repoId,
  gitContext: "clean",
  rung,
  fate: "retained",
  commitsChecked: 1,
  linesAuthored: 10,
  linesSurviving: 9,
});

function stored(batches: SessionEvent[][]) {
  const directory = mkdtempSync(join(tmpdir(), "seorak-project-change-"));
  temporary.push(directory);
  for (const events of batches) appendLocalEvents(events, directory, NOW.getTime());
  writeFileSync(captureSettingsPath(directory), JSON.stringify({ githubRepository: true }), "utf8");
  const read = (repoId: string | null) => {
    const principal: LocalIntegrationPrincipal = {
      credentialId: `credential-${repoId ?? "all"}`,
      audience: "test",
      scopes: ["sessions:read", "repos:read"],
      expiresAt: "2027-01-01T00:00:00.000Z",
      authorizedAt: at(0),
      restrictions: { repoId, dataNotBefore: null, dataNotAfter: null },
    };
    const options = { directory, now: NOW };
    return {
      sessions: queryLocalPrivateSessions(principal, { limit: 10, cursor: null, ...options }).items.length,
      names: queryLocalPrivateProjects(principal, options).projects.map((row) => row.githubRepository),
    };
  };
  const readable: Record<string, unknown> = {};
  for (const [project, repoId] of Object.entries({ atlas: ATLAS, birch: BIRCH, cedar: CEDAR })) {
    const seen = read(repoId);
    if (seen.sessions > 0 || seen.names.length > 0) readable[project] = seen.names;
  }
  expect(read(null).sessions).toBe(1);
  return readable;
}

describe("a session with starts in more than one repository", () => {
  it.each([
    ["resumed elsewhere", [[atlas(0), call(1)], [birch(10), call(11)]], { birch: ["acme/birch"] }],
    ["resumed elsewhere after its end", [[atlas(0), end(5)], [birch(10)]], { birch: ["acme/birch"] }],
    ["the first start arrives after the resume", [[birch(10), call(11)], [atlas(0)]], { birch: ["acme/birch"] }],
    ["both starts are older than the newest call", [[atlas(0), call(20)], [birch(10)]], { birch: ["acme/birch"] }],
    ["a middle start arrives last", [[atlas(0), call(1)], [atlas(20)], [birch(10)]], { atlas: ["acme/atlas"] }],
    ["the middle of three arrives last", [[atlas(0)], [startIn(CEDAR, 20, "acme/cedar")], [birch(10)]], { cedar: ["acme/cedar"] }],
    ["a call came before both, the older start last", [[call(1)], [birch(10)], [atlas(5)]], { birch: ["acme/birch"] }],
    ["all of it is one batch", [[birch(10), atlas(0), call(11)]], { birch: ["acme/birch"] }],
    ["two starts of one instant, in arrival order", [[atlas(10)], [birch(10)]], { birch: ["acme/birch"] }],
    ["two starts of one instant, the second after a newer call", [[atlas(10), call(20)], [birch(10)]], { birch: ["acme/birch"] }],
    ["an older start has a GitHub name, the newest none", [[startIn(BIRCH, 10)], [atlas(0)]], { birch: [null] }],
    ["the new repository has no GitHub name", [[atlas(0)], [startIn(BIRCH, 10)]], { birch: [null] }],
    ["it moved back", [[atlas(0)], [birch(10)], [atlas(20)]], { atlas: ["acme/atlas"] }],
    ["the same repository resumed without a name", [[atlas(0)], [startIn(ATLAS, 10)]], { atlas: ["acme/atlas"] }],
    ["the same repository resumed with another name", [[atlas(0)], [startIn(ATLAS, 10, "acme/new")]], { atlas: ["acme/atlas"] }],
    ["the same repository resumed with its first name", [[startIn(ATLAS, 0)], [atlas(10)]], { atlas: ["acme/atlas"] }],
  ])("%s", (_order, batches, readable) => {
    expect(stored(batches)).toEqual(readable);
  });

  it.each([
    ["an older start arrives last", [birch(10), { ...atlas(0), agent: "codex" }]],
    ["the clock of the start before it ran an hour ahead", [{ ...atlas(120), agent: "codex" }, birch(10)]],
  ] as [string, SessionEvent[]][])("keeps the repository, label and agent of one start when %s", (_order, starts) => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-project-change-"));
    temporary.push(directory);
    for (const event of starts) appendLocalEvents([event], directory, NOW.getTime());
    const database = new DatabaseSync(localHistoryDatabasePath(directory));
    const row = database.prepare("SELECT repo_id, repo_label, agent FROM local_session").get();
    database.close();
    expect(row).toEqual({ repo_id: BIRCH, repo_label: "b", agent: "claude-code" });
  });

  it("changes nothing when a start is delivered again", () => {
    const [first, second] = [atlas(0), birch(10)];
    const again = { ...first, eventId: "event-again" };
    expect(stored([[first], [second], [first, again]])).toEqual({ birch: ["acme/birch"] });
  });
});

/** The orders in which the starts of one session that moved from Atlas to Birch can arrive. */
const MOVES: [string, SessionEvent[][]][] = [
  ["resumed elsewhere", [[atlas(0), call(1)], [birch(10), call(11), end(12)]]],
  ["resumed elsewhere after its end", [[atlas(0), call(1), end(5)], [birch(10), end(12)]]],
  ["the first start arrives after the end", [[birch(10), call(11), end(12)], [atlas(0)]]],
  ["two starts of one instant, in arrival order", [[atlas(10)], [birch(10), call(11), end(12)]]],
];

describe("the figures of a session with starts in more than one repository", () => {
  function received(batches: SessionEvent[][]) {
    const directory = mkdtempSync(join(tmpdir(), "seorak-project-change-"));
    temporary.push(directory);
    for (const events of batches) appendLocalEvents(events, directory, NOW.getTime());
    return { directory, rangeDays: 7, nowMs: NOW.getTime() };
  }

  it.each(MOVES)("counts its one-shot verdict in the project of the newest start: %s", (_order, batches) => {
    const { projects } = buildLocalOverview(received(batches)).usage;
    expect(projects.map((row) => [row.repoId, row.oneShots, row.oneShotDeterminable])).toEqual([[BIRCH, 1, 1]]);
  });

  it("marks the hour of the first start alone, also of a session resumed and compacted hours later", () => {
    const { activity, usage } = buildLocalOverview(received([[atlas(-300), call(-299), atlas(-298), atlas(0), call(1)]]));
    const began = new Date(at(-300));
    const first = [{ dow: began.getUTCDay(), hour: began.getUTCHours(), sessions: 1 }];
    expect([activity.hourlyDistribution, usage.projects[0]!.hourlyDistribution]).toEqual([first, first]);
  });

  it.each(MOVES)("draws its portrait in the project of the newest start: %s", (_order, batches) => {
    const options = received(batches);
    const portrait = (repoId: string) => {
      const { focus, activity, identity, tools } = buildLocalDeveloperModel({ ...options, repoId });
      return {
        focus: focus.projectFocus.map((row) => [row.repoId, row.project, row.sessions]),
        starts: activity.hourlyDistribution.reduce((sum, bucket) => sum + bucket.sessions, 0),
        workTypes: identity?.branchWorkTypeMix ?? [],
        calls: tools.byTool.reduce((sum, row) => sum + row.calls, 0),
      };
    };
    expect(portrait(BIRCH)).toEqual({
      focus: [[BIRCH, "b", 1]],
      starts: 1,
      workTypes: [{ workType: "feature", sessions: 1 }],
      calls: batches.flat().filter((event) => event.kind === "tool.call").length,
    });
    expect(portrait(ATLAS)).toEqual({ focus: [], starts: 0, workTypes: [], calls: 0 });
  });

  it.each(MOVES)("names the project of the newest start on its receipt: %s", (_order, batches) => {
    const events = batches.flat();
    const receipt = deriveSessionIntegrityEvent({ sessionId: "moved", agent: "claude-code", repoId: null, events, at: at(13) });
    expect([receipt.repoId, receipt.repoLabel]).toEqual([BIRCH, "b"]);
  });

  it.each([
    ["before it moved", [atlas(0), landed(ATLAS, 5), birch(10)], [1, 0]],
    ["after it moved", [atlas(0), birch(10), landed(BIRCH, 11)], [0, 1]],
  ])("counts what it shipped where the commit was made: %s", (_when, events, expected) => {
    const options = received([[...events, call(12)]]);
    const shipped = (repoId: string) =>
      (buildLocalDeveloperModel({ ...options, repoId }).conditional?.shipByStartHour ?? [])
        .reduce((sum, bucket) => sum + bucket.shipped, 0);
    expect([shipped(ATLAS), shipped(BIRCH)]).toEqual(expected);
  });

  it("counts a check on the card and in the portrait of the repository its lines are in", () => {
    const options = received([[atlas(0), call(1), checked(BIRCH, 2, "3d"), checked(ATLAS, 5, "7d"), birch(10)]]);
    const { projects } = buildLocalOverview(options).usage;
    const portraits = [ATLAS, BIRCH].map((repoId) => buildLocalDeveloperModel({ ...options, repoId }));
    expect(portraits.map((model) => model.outcomes.lineSurvival.sessionsRated)).toEqual([1, 0]);
    expect(Object.fromEntries(projects.map((row) => [row.project, row.lineSurvival?.sessionsRated]))).toEqual({ a: 1, b: undefined });
  });

  it("gives an agent an error rate over the calls that could tell one, and none without", () => {
    const failing = (minute: number, sessionId: string) =>
      ({ ...call(minute), eventId: `${sessionId}-${minute}`, sessionId, errored: true }) as SessionEvent;
    const says = (sessionId: string, agent: string, toolResult: "both" | "failures-only") =>
      ({
        ...atlas(0),
        eventId: `${sessionId}-start`,
        sessionId,
        agent,
        capabilities: { hasTokens: false, hasCacheTokens: false, cost: "none", toolResult },
      }) as SessionEvent;
    const options = received([
      [says("one", "house", "both"), failing(1, "one")],
      [says("two", "house", "failures-only"), failing(2, "two")],
      [says("three", "yard", "failures-only"), failing(3, "three")],
    ]);
    const rows = buildLocalOverview(options).tools.byAgent;
    expect(Object.fromEntries(rows.map((row) => [row.agent, row.errorRate]))).toEqual({
      house: { rate: 1, errored: 1, returned: 1, calls: 1 },
      yard: undefined,
    });
  });

  it("calls the total partial for a call without a price in the window, not for one before it", () => {
    const using = (minute: number, model: string) =>
      ({
        ...call(minute),
        inputTokens: 1_000_000,
        models: [
          { model, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
        ],
      }) as SessionEvent;
    const week = 8 * 24 * 60;
    const before = [atlas(-week), using(1 - week, "house-model"), using(2 - week, "claude-sonnet-4-5"), atlas(0)];
    const partial = (events: SessionEvent[]) => buildLocalOverview(received([events])).usage.cost.costPartial;
    expect(partial(before)).toBeUndefined();
    expect(partial([...before, using(1, "house-model")])).toBe(true);
    expect(partial([...before, { ...call(1), inputTokens: 3_000 } as SessionEvent])).toBe(true);
    const named = (minute: number, eventId: string) => ({ ...call(minute), eventId }) as SessionEvent;
    const nothingPriced = [atlas(-week), using(1 - week, "house-model"), atlas(0), named(1, "u2-waits-1")];
    expect(partial(nothingPriced)).toBeUndefined();
    expect(partial([...nothingPriced, using(2, "house-model")])).toBe(true);
    const nothingRead = [atlas(-week), named(1 - week, "u0-before"), atlas(0), named(1, "u2-waits-2")];
    expect(partial(nothingRead)).toBeUndefined();
    expect(partial([...nothingRead, named(2, "u0-inside")])).toBe(true);
  });

  it("counts the calls and tokens of the window, not of the whole life of a session in it", () => {
    const used = (minute: number) => ({ ...call(minute), inputTokens: 1_000 }) as SessionEvent;
    const week = 8 * 24 * 60;
    const { usage, tools } = buildLocalOverview(
      received([[atlas(-week), used(1 - week), used(2 - week), used(3 - week), atlas(0), used(1)]]),
    );
    expect(usage.projects[0]).toMatchObject({ sessions: 1, toolCalls: 1, tokensTotal: 1_000, cacheInputTokens: 1_000 });
    expect(tools.byAgent[0]).toMatchObject({ sessions: 1, toolCalls: 1, tokensTotal: 1_000 });
    expect([usage.totals.toolCalls, tools.callStats.totalCalls]).toEqual([1, 1]);
  });

  it("orders projects and ended runs of the same moment by their ids, as the hosted plane does", () => {
    // Neither the order they arrive in nor that of their ids is the order of the projects.
    const lives = ([["3", BIRCH], ["1", CEDAR], ["2", ATLAS]] as const).flatMap(([sessionId, repoId]) =>
      [startIn(repoId, 5), call(6), end(10)].map((event) => ({ ...event, eventId: `${sessionId}-${event.kind}`, sessionId }) as SessionEvent),
    );
    const options = received([lives]);
    const { usage, outcomes } = buildLocalOverview(options);
    expect(usage.projects.map((row) => row.repoId)).toEqual([ATLAS, BIRCH, CEDAR]);
    expect(outcomes.bySession.map((row) => row.sessionId)).toEqual(["1", "2", "3"]);
    const { focus } = buildLocalDeveloperModel({ ...options, repoId: null });
    expect(focus.projectFocus.map((row) => row.repoId)).toEqual([ATLAS, BIRCH, CEDAR]);
  });

  it("compares with no period that began before the record did", () => {
    const day = 24 * 60;
    const usage = { inputTokens: 1_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
    const used = (minute: number) =>
      ({
        ...call(minute),
        ...usage,
        toolName: "Edit",
        linesAdded: 3,
        linesRemoved: 0,
        models: [{ model: "claude-sonnet-4-5", ...usage }],
      }) as SessionEvent;
    const lived = [atlas(-13 * day), used(1 - 13 * day), used(1)];
    const previous = (events: SessionEvent[]) => {
      const { usage, performance } = buildLocalOverview(received([events]));
      const { cost, lines, totals, projects } = usage;
      return [
        cost.delta?.previous,
        lines?.delta?.previous,
        totals.sessionsDelta?.previous,
        performance.exploration.readsPerEditDelta?.previous,
        ...projects.flatMap((p) => [p.costDelta?.previous, p.sessionsDelta?.previous, p.lines?.priorAdded]),
      ];
    };
    expect(previous(lived)).toEqual([null, null, null, null, null, null, null]);
    const older = { ...atlas(-15 * day), sessionId: "older" } as SessionEvent;
    expect(previous([older, ...lived])).toEqual([0.003, 3, 1, 0, 0.003, 1, 3]);
  });

  it("names a card by its check when the session never started there", () => {
    const options = received([[atlas(0), call(1), { ...checked(CEDAR, 2, "3d"), repoLabel: "cedar" } as SessionEvent]]);
    expect(buildLocalOverview(options).usage.projects.map((row) => row.project).sort()).toEqual(["a", "cedar"]);
  });

  it("counts on a scoreboard what was made in its repository, and the session where it is now", () => {
    const options = received([[atlas(0), call(1), landed(ATLAS, 2), checked(ATLAS, 3, "3d"), birch(10), call(11)]]);
    const board = (repoId: string | null) => {
      const boundary = { repoId, requestedSince: at(-10_000), requestedUntil: at(60), confidentialSince: null, confidentialUntil: null };
      return buildLocalScoreboardFold({ ...options, boundary }).scoreboard.byAgent
        .map((row) => [row.sessions, row.toolCalls, row.shippedSessions, row.linesAuthored]);
    };
    expect(board(null)).toEqual([[1, 2, 1, 10]]);
    expect(board(ATLAS)).toEqual([[0, 0, 1, 10]]);
    expect(board(BIRCH)).toEqual([[1, 2, null, 0]]);
  });

  it("counts in the focus of the window before what was worked on then, also when it went on", () => {
    const day = 24 * 60;
    const older = { ...atlas(-15 * day), sessionId: "older", eventId: "older" } as SessionEvent;
    // Three that went on into this window, one that ended before it.
    const lives = ["1", "2", "3", "4"].flatMap((sessionId, index) =>
      (index < 3
        ? [atlas(-9 * day), call(1 - 9 * day), call(1)]
        : [birch(-9 * day), call(1 - 9 * day)]
      ).map((event) => ({ ...event, eventId: `${sessionId}-${event.at}`, sessionId }) as SessionEvent),
    );
    const { focus, accrual } = buildLocalDeveloperModel({ ...received([[older, ...lives]]), repoId: null });
    const counts = (rows: typeof focus.projectFocus) => rows.map((row) => [row.repoId, row.sessions]);
    expect(accrual?.sessions).toBe(4);
    expect(counts(accrual!.projectFocus)).toEqual([[ATLAS, 3], [BIRCH, 1]]);
    expect(counts(focus.projectFocus)).toEqual([[ATLAS, 3]]);
  });

  it("counts a session that worked long ago on each day it started again", () => {
    const day = 24 * 60;
    const again = (minute: number) => ({ ...atlas(minute), eventId: `again-${minute}` }) as SessionEvent;
    const lived = [atlas(-20 * day), call(1 - 20 * day), again(-9 * day), again(-2 * day)];
    const { usage } = buildLocalOverview(received([lived]));
    expect(usage.totals).toMatchObject({ sessions: 1, sessionsDelta: { current: 1, previous: 1 } });
    for (const { dailyTrends } of [usage, usage.projects[0]!]) {
      expect(dailyTrends.map((row) => [row.day, row.sessions, row.costUsd])).toEqual([
        [at(-2 * day).slice(0, 10), 1, null],
      ]);
    }
  });

  it("counts how a session ended when it ended in the window and did not go on", () => {
    const day = 24 * 60;
    const life = (sessionId: string, ...events: SessionEvent[]) =>
      events.map((event, index) => ({ ...event, eventId: `${sessionId}-${index}`, sessionId }) as SessionEvent);
    const lives = [
      ...life("1", atlas(-9 * day), call(1 - 9 * day), end(2 - 9 * day), atlas(-2 * day), call(1 - 2 * day)),
      ...life("2", atlas(-4 * day), call(1 - 4 * day), end(2 - 4 * day), atlas(-2 * day), call(1 - 2 * day)),
      ...life("3", atlas(-9 * day), call(1 - 9 * day), end(-2 * day)),
    ];
    const options = received([lives]);
    const { usage, outcomes } = buildLocalOverview(options);
    const model = buildLocalDeveloperModel({ ...options, repoId: null });
    for (const { endReasons } of [outcomes, usage.projects[0]!, model.outcomes]) {
      expect(endReasons.map((row) => row.count)).toEqual([1]);
    }
  });

  it("has no portrait of a window before that began before the record did", () => {
    const day = 24 * 60;
    const lived = [atlas(-13 * day), call(1 - 13 * day), birch(0), call(1)];
    const older = { ...atlas(-15 * day), sessionId: "older", eventId: "older" } as SessionEvent;
    const before = (events: SessionEvent[]) =>
      buildLocalDeveloperModel({ ...received([events]), repoId: null }).accrual?.sessions;
    expect([before(lived), before([older, ...lived])]).toEqual([undefined, 1]);
  });

  it("compares it with the window before in the project of the newest start", () => {
    const week = 8 * 24 * 60;
    const older = { ...atlas(-week - 7 * 24 * 60), sessionId: "older", eventId: "older" } as SessionEvent;
    const options = received([[older, atlas(-week), call(1 - week), birch(10 - week), call(11 - week)]]);
    const before = (repoId: string) => buildLocalDeveloperModel({ ...options, repoId }).accrual?.sessions;
    expect([before(ATLAS), before(BIRCH)]).toEqual([undefined, 1]);
  });
});
