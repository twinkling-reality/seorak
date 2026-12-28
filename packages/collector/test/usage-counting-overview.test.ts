import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentDailyPoint,
  AgentModelRollup,
  AgentRollup,
  DailyPoint,
  ProjectRollup,
  SessionEvent,
  SessionLineSurvivalEvent,
  UsagePartial,
} from "@seorak/types";
import { buildLocalOverviewProjectionOn } from "../src/local-projection.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import {
  FIXTURE_PRICED_MODEL,
  FIXTURE_UNPRICED_MODEL,
  landingFixture,
  recoveryFixture,
} from "./support/local-history-fixture.ts";
import {
  call,
  countedTwoWays,
  newId,
  oldHashedId,
  oldId,
  snapshot,
  start,
  unreadId,
} from "./support/usage-events.ts";

const NOW = Date.parse("2026-08-02T12:00:00.000Z");
const REPO = "a".repeat(64);
const OTHER_REPO = "b".repeat(64);
/** One million input tokens of the priced model. */
const MILLION = 1_000_000;
const MILLION_USD = 5;

const at = (daysAgo: number, minute = 0): string =>
  new Date(NOW - daysAgo * 86_400_000 - 3_600_000 + minute * 60_000).toISOString();

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function project(...events: SessionEvent[]) {
  const directory = mkdtempSync(join(tmpdir(), "seorak-usage-overview-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  const database = openLocalHistory(directory);
  try {
    return buildLocalOverviewProjectionOn(database, {
      nowMs: NOW,
      rangeDays: 7,
      neverRepoIds: new Set(),
    });
  } finally {
    database.close();
  }
}

/** The same history with ids that no rule has ever looked at. */
function withPlainIds(events: SessionEvent[]): SessionEvent[] {
  return events.map((event, index) => ({ ...event, eventId: `plain-${index}` }));
}

describe("a session with calls counted both ways", () => {
  const events = [
    start("s", at(1), REPO),
    call("s", oldId(1), at(1, 1), 4 * MILLION, { linesAdded: 3 }),
    call("s", newId(2), at(0), MILLION, { linesAdded: 5 }),
  ];

  it("adds only what counts, and says since when", () => {
    const { snapshot: overview, periodTokens } = project(...events);
    expect(overview.usage.cost).toEqual({
      totalUsd: MILLION_USD,
      sessionsWithCost: 1,
      costPartial: true,
      delta: { current: MILLION_USD, previous: null },
    });
    expect(periodTokens).toEqual({ inputTokens: MILLION, outputTokens: 0 });
    expect(overview.usageCountedSince).toEqual([
      { agent: "claude-code", since: at(1, 1), sessions: 1 },
    ]);
    expect(overview.tools.byAgent[0]).toMatchObject({ tokensTotal: MILLION, costUsd: MILLION_USD });
    expect(overview.tools.byModel).toMatchObject([{ calls: 1, tokensTotal: MILLION }]);
  });

  it("keeps the old call in everything that is not usage", () => {
    const { snapshot: overview } = project(...events);
    expect(overview.usage.totals.toolCalls).toBe(2);
    expect(overview.usage.lines).toMatchObject({ added: 8 });
    expect(overview.tools.byTool).toMatchObject([{ tool: "Edit", calls: 2 }]);
    expect(overview.usage.projects[0]).toMatchObject({ toolCalls: 2, sessions: 1 });
  });

  it("has no cost per edit, and no count of edits to divide a cost by", () => {
    const { snapshot: overview } = project(...events);
    expect(overview.usage.costPerEdit).toBeNull();
    expect(overview.usage.projects[0]).not.toHaveProperty("editCalls");
    const { snapshot: counted } = project(events[0]!, events[2]!);
    expect(counted.usage.costPerEdit).toBe(MILLION_USD);
    expect(counted.usage.projects[0]!.editCalls).toBe(1);
  });
});

describe("a session of the window whose old usage is from before it", () => {
  it("leaves nothing out of the window", () => {
    const { snapshot: overview } = project(
      start("s", at(20), REPO),
      call("s", oldId(1), at(20, 1), 4 * MILLION, { linesAdded: 3 }),
      call("s", newId(2), at(1), MILLION, { linesAdded: 5 }),
    );
    expect(overview).not.toHaveProperty("usageCountedSince");
    expect(overview.usage.costPerEdit).toBe(MILLION_USD);
    expect(overview.usage.projects[0]).toMatchObject({ editCalls: 1, tokensTotal: MILLION });
  });
});

describe("calls whose usage could not be read", () => {
  const none = { models: undefined };

  it("have no cost and no tokens, and none of it is called old", () => {
    const { snapshot: overview, periodTokens } = project(
      start("s", at(1), REPO),
      call("s", unreadId(1), at(1, 1), 0, none),
    );
    expect(overview.usage.cost).toEqual({
      totalUsd: null,
      sessionsWithCost: 0,
      costPartial: true,
      delta: null,
    });
    expect(periodTokens).toBeNull();
    expect(overview.usage.dailyTrends).toEqual([
      { day: at(1).slice(0, 10), sessions: 1, costUsd: null, partial: { unreadCalls: 1 } },
    ]);
    expect(overview.tools.agentDaily).toMatchObject([{ sessions: 1, tokensTotal: null }]);
    expect(overview.performance.fleet.soloCohort).toMatchObject({ sessions: 1, sessionsWithCost: 0 });
    expect(overview).not.toHaveProperty("usageCountedSince");
  });

  it("make a total partial that holds what the others used", () => {
    const { snapshot: overview } = project(
      start("s", at(1), REPO),
      call("s", unreadId(1), at(1, 1), 0, none),
      call("s", newId(2), at(1, 2), MILLION),
    );
    expect(overview.usage.cost).toMatchObject({
      totalUsd: MILLION_USD,
      sessionsWithCost: 1,
      costPartial: true,
    });
    expect(overview.usage.dailyTrends).toMatchObject([{ costUsd: MILLION_USD, tokensTotal: MILLION }]);
  });
});

describe("a window with old usage only", () => {
  const { snapshot: overview, periodTokens } = (() => {
    const result = project(
      start("s", at(1), REPO),
      call("s", oldId(1), at(1, 1), MILLION, { linesAdded: 3 }),
    );
    return result;
  })();

  it("has no cost and no tokens, but the work", () => {
    expect(overview.usage.cost).toEqual({
      totalUsd: null,
      sessionsWithCost: 0,
      costPartial: true,
      delta: null,
    });
    expect(periodTokens).toBeNull();
    expect(overview.usage.costPerEdit).toBeNull();
    expect(overview.usage.totals).toMatchObject({ sessions: 1, toolCalls: 1 });
    expect(overview.tools.byModel).toEqual([]);
  });

  it("keeps the shapes that the dashboard and the phone refuse to do without", () => {
    const [day] = overview.usage.dailyTrends;
    expect(day).toEqual({
      day: at(1).slice(0, 10),
      sessions: 1,
      costUsd: null,
      partial: { leftOutSince: at(1, 1) },
    });
    expect(overview.usage.projects[0]).toMatchObject({
      tokensTotal: 0,
      cacheReadTokens: 0,
      cacheInputTokens: 0,
      costUsd: null,
      dailyTrends: [{ costUsd: null }],
    });
    expect(overview.tools.byAgent[0]).toMatchObject({ tokensTotal: 0, costUsd: null });
    expect(overview.usage.projects[0]).toHaveProperty("usageCountedSince", [
      { agent: "claude-code", since: at(1, 1), sessions: 1 },
    ]);
  });
});

it("does not call it $0 when the only call that counts brought nothing new", () => {
  const { snapshot: overview, periodTokens } = project(
    start("s", at(0), REPO),
    call("s", oldId(1), at(0, 1), MILLION),
    call("s", newId(2), at(0, 2), 0),
  );
  expect(overview.usage.cost).toMatchObject({ totalUsd: null, sessionsWithCost: 0, delta: null });
  expect(periodTokens).toBeNull();
  expect(overview.usage.dailyTrends).toEqual([
    { day: at(0).slice(0, 10), sessions: 1, costUsd: null, partial: { leftOutSince: at(0, 1) } },
  ]);
  expect(overview.tools.byAgent[0]!.costUsd).toBeNull();
  expect(overview.usage.projects[0]!.costUsd).toBeNull();
});

it("has an agent row for the mark of a session whose left-out total was zero", () => {
  const { snapshot: overview } = project(
    start("s", at(0), REPO, "opencode"),
    snapshot("s", oldHashedId(1), at(0, 1), 0),
    { kind: "session.end", eventId: "end", sessionId: "s", at: at(0, 2), reason: "other" },
  );
  const partial = { leftOutSince: at(0, 1) };
  expect(overview.usage.partial).toEqual(partial);
  for (const { byAgent } of [overview.tools, overview.usage.projects[0]!]) {
    expect(byAgent).toMatchObject([{ agent: "opencode", costUsd: null, partial }]);
  }
});

it("shows no $0 for unpriced work beside a call that waits for its reply", () => {
  const { snapshot: overview } = project(
    start("s", at(1), REPO),
    call("s", newId(1), at(1, 1), 0, { models: undefined, linesAdded: 1 }),
    call("s", newId(2), at(1, 2), 0, {
      inputTokens: MILLION,
      models: [
        {
          model: FIXTURE_UNPRICED_MODEL,
          inputTokens: MILLION,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
        },
      ],
    }),
  );
  expect(overview.usage.cost).toMatchObject({ totalUsd: null, costPartial: true });
  expect(overview.usage.costPerEdit).toBeNull();
  expect(overview.usage.dailyTrends).toMatchObject([{ costUsd: null, tokensTotal: MILLION }]);
});

it("treats an old call without usage as left out, because a subagent's calls were stored so", () => {
  const { snapshot: overview } = project(
    start("s", at(0), REPO),
    call("s", oldId(1), at(0, 1), 0, { models: undefined }),
    call("s", newId(2), at(0, 2), MILLION),
  );
  expect(overview.usage.cost.costPartial).toBe(true);
  expect(overview.usageCountedSince).toEqual([
    { agent: "claude-code", since: at(0, 1), sessions: 1 },
  ]);
});

describe("a history that holds nothing old", () => {
  it("answers as it did before there was a rule", () => {
    const events = [
      start("before", at(20), REPO),
      call("before", newId(1), at(9, 1), MILLION, { linesAdded: 1 }),
      start("s", at(1), REPO),
      call("s", newId(2), at(1, 1), MILLION, { linesAdded: 2 }),
      call("s", newId(3), at(0), MILLION),
      start("g", at(0), OTHER_REPO, "gemini-cli"),
      snapshot("g", newId(4), at(0, 1), MILLION),
      snapshot("g", newId(5), at(0, 2), 2 * MILLION),
    ];
    const result = project(...events);
    expect(result).toEqual(project(...withPlainIds(events)));
    expect(JSON.stringify(result.snapshot)).not.toContain("usageCountedSince");
    expect(result.usageCountedSinceByRepo.size).toBe(0);
    expect(result.snapshot.usage.cost.delta!.previous).toBe(MILLION_USD);
  });

  it("leaves Codex and Antigravity alone, although their ids are bare UUIDs", () => {
    const events = ["codex", "antigravity"].flatMap((agent, index) => [
      start(agent, at(1), REPO, agent),
      snapshot(agent, oldHashedId(10 * index + 1), at(1, 1), MILLION),
      snapshot(agent, oldId(10 * index + 2), at(0), 3 * MILLION),
      call(agent, oldId(10 * index + 3), at(0, 1), 0, { models: undefined }),
    ]);
    const result = project(...events);
    expect(result).toEqual(project(...withPlainIds(events)));
    expect(result.snapshot.usage.cost.totalUsd).toBe(6 * MILLION_USD);
  });

  it("knows the tokens of a marked call that names no model yet, and not of an unread one", () => {
    const events = (eventId: string): SessionEvent[] => [
      start("s", at(0), REPO),
      call("s", newId(1), at(0, 1), MILLION),
      call("s", eventId, at(0, 2), 0, { models: undefined }),
    ];
    expect(project(...events(newId(2))).periodTokens).toEqual({
      inputTokens: MILLION,
      outputTokens: 0,
    });
    expect(project(...events(`u0-${oldId(2)}`)).periodTokens).toBeNull();
  });

  it("gives an agent's day and a private period the tokens of a call that names no model", () => {
    const { snapshot, periodTokens } = project(
      start("s", at(0), REPO, "my-agent"),
      call("s", "own-id", at(0, 1), MILLION, { models: undefined }),
    );
    expect(snapshot.tools.agentDaily).toMatchObject([{ agent: "my-agent", tokensTotal: MILLION }]);
    expect(periodTokens).toEqual({ inputTokens: MILLION, outputTokens: 0 });
  });
});

it("calls the total partial for usage of the window without a price, whatever was wrong before it", () => {
  const { snapshot: overview } = project(
    start("s", at(20), REPO),
    call("s", oldId(1), at(9), 4 * MILLION),
    call("s", newId(2), at(2), MILLION, { models: undefined }),
    start("t", at(2), REPO),
    call("t", newId(3), at(1), MILLION),
  );
  expect(overview.usage.cost).toMatchObject({ totalUsd: MILLION_USD, costPartial: true });
});

describe("a running total", () => {
  const session = (...snapshots: Array<[string, string, number]>) =>
    project(
      start("g", at(3), REPO, "gemini-cli"),
      ...snapshots.map(([id, time, tokens]) => snapshot("g", id, time, tokens)),
    ).snapshot;

  it("counts from the first right snapshot after an old one", () => {
    const overview = session(
      [oldId(1), at(2), 9 * MILLION],
      [newId(2), at(1), 3 * MILLION],
      [newId(3), at(0), 4 * MILLION],
    );
    expect(overview.usage.cost.totalUsd).toBe(MILLION_USD);
    expect(overview.usageCountedSince).toEqual([
      { agent: "gemini-cli", since: at(1), sessions: 1 },
    ]);
  });

  it("does not count a session's whole total again after an old snapshot in the middle", () => {
    const overview = session(
      [newId(1), at(2), MILLION],
      [oldId(2), at(1), 9 * MILLION],
      [newId(3), at(0), 4 * MILLION],
    );
    expect(overview.usage.cost.totalUsd).toBe(MILLION_USD);
    expect(overview.usageCountedSince).toEqual([
      { agent: "gemini-cli", since: at(0), sessions: 1 },
    ]);
  });

  it("starts at the first snapshot of the window when the last one before it was old", () => {
    const overview = session(
      [oldId(1), at(8), 2 * MILLION],
      [newId(2), at(1), 3 * MILLION],
      [newId(3), at(0), 4 * MILLION],
    );
    // What it grew by up to that first snapshot is of this window, and missing from it.
    expect(overview.usage.cost).toMatchObject({ totalUsd: MILLION_USD, costPartial: true });
    expect(overview.usageCountedSince![0]).toMatchObject({ since: at(1), sessions: 1 });
  });

  it("takes its start before the window from the snapshot that replaced an old one", () => {
    const overview = project(
      start("earlier", at(20), REPO),
      start("o", at(9), REPO, "opencode"),
      snapshot("o", `u2-${oldHashedId(1)}`, at(8), 2 * MILLION),
      snapshot("o", oldHashedId(1), at(8), 7 * MILLION),
      snapshot("o", newId(2), at(0), 3 * MILLION),
    ).snapshot;
    expect(overview.usage.cost.delta).toEqual({
      current: MILLION_USD,
      previous: 2 * MILLION_USD,
    });
    expect(overview).not.toHaveProperty("usageCountedSince");
  });

  it("knows the tokens of a window whose only old snapshot was replaced", () => {
    const { periodTokens } = project(
      start("o", at(2), REPO, "opencode"),
      snapshot("o", oldHashedId(1), at(1), 7 * MILLION),
      snapshot("o", `u2-${oldHashedId(1)}`, at(1), 2 * MILLION),
    );
    expect(periodTokens).toEqual({ inputTokens: 2 * MILLION, outputTokens: 0 });
  });

  it("proves that a session worked by the right snapshot where its total starts again too", () => {
    const { snapshot: overview } = project(
      start("g", at(9), REPO, "gemini-cli"),
      snapshot("g", oldId(1), at(8), MILLION),
      snapshot("g", newId(2), at(1), 3 * MILLION),
      { kind: "session.end", eventId: "end", sessionId: "g", at: at(0), reason: "other" },
    );
    expect(overview.usageCountedSince![0]).toMatchObject({ since: at(1), sessions: 1 });
    expect(overview.usage.totals.sessions).toBe(1);
  });

  it("has no tokens on a day of its agent when what it lacks may be all of them", () => {
    const cached = (id: string, minute: number, cacheReadTokens: number) => {
      const total = snapshot("o", id, at(1, minute), MILLION);
      return { ...total, models: [{ ...total.models[0]!, cacheReadTokens }] };
    };
    const { snapshot: overview } = project(
      start("o", at(3), REPO, "opencode"),
      snapshot("o", oldHashedId(1), at(2), MILLION),
      cached(newId(2), 0, 500_000),
      cached(newId(3), 1, 800_000),
    );
    const day = at(1).slice(0, 10);
    const of = <T extends { day: string }>(points: readonly T[]) =>
      points.find((point) => point.day === day);
    expect(of(overview.tools.agentDaily)).toMatchObject({ agent: "opencode", tokensTotal: null });
    expect(of(overview.usage.dailyTrends)).not.toHaveProperty("tokensTotal");
  });

  it("still proves that a session worked when its only snapshot is old", () => {
    const overview = session([oldId(1), at(1), MILLION]);
    expect(overview.usage.totals.sessions).toBe(1);
    expect(overview.usage.totals.sessionsDelta?.current).toBe(1);
    expect(overview.performance.fleet.soloCohort.sessions).toBe(1);
    expect(overview.tools.byAgent[0]!.lastEventAt).toBe(at(1));
    expect(overview.usage.cost.totalUsd).toBeNull();
    expect(overview.usageCountedSince![0]!.sessions).toBe(1);
  });
});

it("reports a session whose agent nobody knows only when it used something", () => {
  const known = [start("s", at(0), REPO), call("s", newId(1), at(0, 1), MILLION)];
  const idle = project(...known, call("x", oldId(2), at(0, 2), 0, { models: undefined }));
  expect(idle.snapshot).not.toHaveProperty("usageCountedSince");
  const used = project(...known, call("x", oldId(2), at(0, 2), MILLION));
  expect(used.snapshot.usageCountedSince).toEqual([
    { agent: "unknown", since: at(0, 2), sessions: 1 },
  ]);
  expect(used.snapshot.usage.cost.totalUsd).toBe(MILLION_USD);
});

describe("the window before", () => {
  it("is not compared with when its own usage is missing", () => {
    const { snapshot: overview } = project(
      start("before", at(20), REPO),
      call("before", oldId(1), at(9, 1), MILLION, { linesAdded: 4 }),
      call("before", newId(2), at(9, 2), MILLION),
      start("s", at(1), REPO),
      call("s", newId(3), at(1, 1), MILLION, { linesAdded: 2 }),
    );
    expect(overview.usage.cost.delta).toEqual({ current: MILLION_USD, previous: null });
    expect(overview.usage.cost).not.toHaveProperty("costPartial");
    expect(overview.usage.lines!.delta).toEqual({ current: 2, previous: 4 });
    expect(overview.usageCountedSince).toEqual([
      { agent: "claude-code", since: at(9, 1), sessions: 0 },
    ]);
  });

  it("is not compared with when a running total only started again in it", () => {
    const { snapshot: overview } = project(
      start("g", at(16), REPO, "gemini-cli"),
      snapshot("g", oldId(1), at(15), 2 * MILLION),
      snapshot("g", newId(2), at(9), 3 * MILLION),
      snapshot("g", newId(3), at(8), 4 * MILLION),
      snapshot("g", newId(4), at(1), 5 * MILLION),
    );
    expect(overview.usage.cost.delta).toEqual({ current: MILLION_USD, previous: null });
  });

  it("leaves the cost of this one whole when its session used nothing more", () => {
    const { snapshot: overview } = project(
      start("before", at(9), REPO),
      call("before", oldId(1), at(9, 1), MILLION),
      { kind: "session.end", eventId: "end", sessionId: "before", at: at(1), reason: "other" },
      start("s", at(1), REPO),
      call("s", newId(2), at(1, 1), MILLION),
    );
    expect(overview.usage.cost).toMatchObject({ totalUsd: MILLION_USD, sessionsWithCost: 1 });
    expect(overview.usage.cost).not.toHaveProperty("costPartial");
  });

  it("does not take away the cost of a session that went on into this one", () => {
    const { snapshot: overview } = project(
      start("s", at(8), REPO),
      call("s", oldId(1), at(8, 1), MILLION),
      call("s", newId(2), at(1), MILLION),
    );
    expect(overview.usage.cost).toMatchObject({ totalUsd: MILLION_USD, sessionsWithCost: 1 });
    expect(overview.usage.cost).not.toHaveProperty("costPartial");
    expect(overview.tools.byAgent[0]!.tokensTotal).toBe(MILLION);
    // Only the period before misses something.
    expect(overview.usageCountedSince![0]).toMatchObject({ since: at(8, 1), sessions: 0 });
  });
});

describe("a repository", () => {
  const { snapshot: overview, usageCountedSinceByRepo } = project(
    start("clean", at(1), REPO),
    call("clean", newId(1), at(1, 1), MILLION),
    start("old", at(1), OTHER_REPO),
    call("old", oldId(2), at(1, 2), MILLION),
    start("silent", at(9), "c".repeat(64)),
    call("silent", oldId(3), at(9, 1), MILLION),
  );
  const rollup = (repoId: string) =>
    overview.usage.projects.find((candidate) => candidate.repoId === repoId)!;

  it("says nothing about usage that another one lost", () => {
    expect(rollup(REPO)).not.toHaveProperty("usageCountedSince");
    expect(rollup(REPO).costUsd).toBe(MILLION_USD);
    expect(usageCountedSinceByRepo.has(REPO)).toBe(false);
  });

  it("has its own entry, also when only the window before holds it", () => {
    expect(usageCountedSinceByRepo.get(OTHER_REPO)).toEqual([
      { agent: "claude-code", since: at(1, 2), sessions: 1 },
    ]);
    expect(usageCountedSinceByRepo.get("c".repeat(64))).toEqual([
      { agent: "claude-code", since: at(9, 1), sessions: 0 },
    ]);
  });
});

describe("what rests on whole sessions", () => {
  /** A call whose tokens belong partly to a model without a list price. */
  const partly = (sessionId: string, eventId: string, when: string) => {
    const event = call(sessionId, eventId, when, MILLION);
    return { ...event, models: [...event.models!, { ...event.models![0]!, model: "no-list-price" }] };
  };

  it("gives a tree no cost share when a model of one of its sessions has no price", () => {
    const { fleet } = project(
      start("root", at(0), REPO),
      call("root", newId(1), at(0, 1), MILLION),
      start("child", at(0, 2), REPO, "claude-code", {
        parentSessionId: "root",
        rootSessionId: "root",
        depth: 1,
      }),
      partly("child", newId(2), at(0, 3)),
    ).snapshot.performance;
    expect(fleet).toMatchObject({
      childTokenShare: 0.5,
      childCostShare: null,
      childCostUsd: null,
      treeCostUsd: null,
      treeCohort: { costUsd: 2 * MILLION_USD },
    });
  });

  const tree = (childId: string) =>
    project(
      start("root", at(0), REPO),
      call("root", newId(1), at(0, 1), MILLION),
      start("child", at(0, 2), REPO, "claude-code", {
        parentSessionId: "root",
        rootSessionId: "root",
        depth: 1,
      }),
      call("child", childId, at(0, 3), MILLION),
      call("child", newId(3), at(0, 4), MILLION),
    ).snapshot;

  it("gives a tree no cost and no shares when one session of it has usage left out", () => {
    const whole = tree(newId(2));
    expect(whole.integrity.contention.subagentTrees[0]!.totalCostUsd).toBe(3 * MILLION_USD);
    expect(whole.performance.fleet.childTokenShare).toBeCloseTo(2 / 3);
    const broken = tree(oldId(2));
    expect(broken.integrity.contention.subagentTrees[0]).toMatchObject({
      totalCostUsd: null,
      usageCountedSince: [{ agent: "claude-code", since: at(0, 3), sessions: 1 }],
    });
    expect(whole.integrity.contention.subagentTrees[0]).not.toHaveProperty("usageCountedSince");
    expect(broken.performance.fleet).toMatchObject({
      childTokenShare: null,
      childCostShare: null,
      childSessions: 1,
      treeCohort: { sessionsWithCost: 1, costUsd: MILLION_USD, tokensTotal: MILLION },
    });
  });

  it("gives runs of calls that could not be read no tokens, and their tree no share of them", () => {
    const childOf = (root: string) =>
      start("child", at(0), REPO, "claude-code", { parentSessionId: root, rootSessionId: root, depth: 1 });
    const unread = (sessionId: string, n: number) =>
      call(sessionId, unreadId(n), at(0, n), 0, { models: undefined });
    const fleetOf = (...events: SessionEvent[]) => project(...events).snapshot.performance.fleet;
    const alone = fleetOf(
      start("solo", at(0), REPO),
      unread("solo", 1),
      start("root", at(0), REPO),
      unread("root", 2),
      childOf("root"),
      unread("child", 3),
    );
    expect([alone.soloCohort.tokensTotal, alone.treeCohort.tokensTotal]).toEqual([null, null]);

    const root = [start("root", at(0), REPO), call("root", newId(1), at(0, 1), MILLION), childOf("root")];
    const counted = call("child", newId(2), at(0, 2), MILLION);
    expect(fleetOf(...root, counted)).toMatchObject({ childTokenShare: 0.5 });
    for (const rest of [[], [counted]]) {
      const fleet = fleetOf(...root, unread("child", 3), ...rest);
      expect(fleet).toMatchObject({ childTokens: 0, treeTokens: 0, childTokenShare: null, childCostShare: null });
      expect(fleet.treeCohort.tokensTotal).toBe(MILLION * (1 + rest.length));
    }
  });

  it("says of a tree since when its usage counts by the newest call that was left out", () => {
    const { subagentTrees } = project(
      start("root", at(0), REPO),
      call("root", oldId(1), at(0, 1), MILLION),
      call("root", oldId(2), at(0, 5), MILLION),
      start("child", at(0, 2), REPO, "claude-code", {
        parentSessionId: "root",
        rootSessionId: "root",
        depth: 1,
      }),
      call("child", newId(3), at(0, 3), MILLION),
    ).snapshot.integrity.contention;
    expect(subagentTrees[0]).toHaveProperty("usageCountedSince", [
      { agent: "claude-code", since: at(0, 5), sessions: 1 },
    ]);
  });

  const survival = (sessionId: string): SessionLineSurvivalEvent => ({
    kind: "session.linesurvival",
    eventId: `${sessionId}-survival`,
    sessionId,
    at: at(0, 30),
    repoId: REPO,
    gitContext: "clean",
    rung: "3d",
    fate: "retained",
    linesAuthored: 10,
    linesSurviving: 10,
    commitsChecked: 1,
    commits: [
      { id: sessionId === "a" ? "1".repeat(64) : "2".repeat(64), added: 10, authored: 10, contested: 0 },
    ],
  });

  it("does not say what a surviving line cost when a model of a rated session has no price", () => {
    const [outcome] = project(
      start("a", at(0), REPO),
      call("a", newId(1), at(0, 1), MILLION),
      start("b", at(0), REPO),
      partly("b", newId(2), at(0, 2)),
      survival("a"),
      survival("b"),
    ).snapshot.tools.agentOutcomes;
    expect(outcome).toMatchObject({
      linesSurviving: 20,
      ratedCostUsd: 2 * MILLION_USD,
      costPerSurvivingLine: null,
    });
  });

  it("does not say what an edit or a surviving line cost beside a call that could not be read", () => {
    const ratios = (...unread: SessionEvent[]) => {
      const edit = call("a", newId(1), at(0, 1), MILLION, { linesAdded: 3 });
      const { usage, tools } = project(start("a", at(0), REPO), edit, ...unread, survival("a")).snapshot;
      const [card] = usage.projects[0]!.agentOutcomes!;
      return [usage.costPerEdit, tools.agentOutcomes[0]!.costPerSurvivingLine, card!.costPerSurvivingLine];
    };
    const perLine = MILLION_USD / 10;
    expect(ratios()).toEqual([MILLION_USD, perLine, perLine]);
    const unread = call("a", unreadId(2), at(0, 2), 0, { models: undefined });
    expect(ratios(unread)).toEqual([null, null, null]);
  });

  it("does not say what a surviving line cost when one rated session has usage left out", () => {
    const outcome = (secondId: string) =>
      project(
        start("a", at(0), REPO),
        call("a", newId(1), at(0, 1), MILLION),
        start("b", at(0), REPO),
        call("b", secondId, at(0, 2), MILLION),
        call("b", newId(3), at(0, 3), MILLION),
        survival("a"),
        survival("b"),
      ).snapshot.tools.agentOutcomes[0]!;
    expect(outcome(newId(2))).toMatchObject({ ratedCostUsd: 3 * MILLION_USD });
    expect(outcome(newId(2)).costPerSurvivingLine).toBeCloseTo((3 * MILLION_USD) / 20);
    expect(outcome(oldId(2))).toMatchObject({
      linesSurviving: 20,
      ratedCostUsd: null,
      costPerSurvivingLine: null,
    });
  });

  it("says in the project that a rated session has left what its lines go without", () => {
    const cardOf = (firstId: string) => {
      const { snapshot, usageCountedSinceByRepo } = project(
        start("a", at(0), REPO),
        call("a", firstId, at(0, 1), MILLION),
        { ...start("a", at(0, 2), OTHER_REPO), eventId: "a-moves" },
        call("a", newId(2), at(0, 3), MILLION),
        start("b", at(0), REPO),
        call("b", newId(3), at(0, 1), MILLION),
        survival("a"),
        survival("b"),
      );
      const card = snapshot.usage.projects.find(({ repoId }) => repoId === REPO)!;
      return { card, readByCredential: usageCountedSinceByRepo.get(REPO) };
    };
    const { card, readByCredential } = cardOf(oldId(1));
    expect(card.agentOutcomes![0]).toMatchObject({ linesSurviving: 20, costPerSurvivingLine: null });
    expect(card).toMatchObject({
      usageCountedSince: [{ agent: "claude-code", since: at(0, 1), sessions: 1 }],
      costUsd: MILLION_USD,
    });
    // The run is of the other project now, and so is what it used.
    expect(readByCredential).toBeUndefined();

    const whole = cardOf(newId(1));
    expect(whole.card.agentOutcomes![0]!.costPerSurvivingLine).toBeCloseTo((3 * MILLION_USD) / 20);
    expect(whole.card).not.toHaveProperty("usageCountedSince");
  });

  it("lists no agent in a project where all it has of the window is a total sent again unchanged", () => {
    const { snapshot: overview } = project(
      start("g", at(9), REPO, "gemini-cli"),
      call("g", newId(1), at(9, 1), 0, { models: undefined }),
      snapshot("g", newId(3), at(9, 2), MILLION),
      snapshot("g", newId(2), at(6), MILLION),
      survival("g"),
    );
    expect(overview.usage.projects).toMatchObject([{ repoId: REPO, sessions: 0, byAgent: [] }]);
  });

  it("opens no turn of context depth for an old call", () => {
    const turns = (eventId: string) =>
      project(
        start("s", at(0), REPO),
        call("s", eventId, at(0, 1), MILLION),
        call("s", newId(2), at(0, 2), MILLION),
      ).snapshot.performance;
    expect(turns(newId(1)).contextDepth.totalTurns).toBe(2);
    expect(turns(oldId(1)).contextDepth.totalTurns).toBe(1);
  });

  it("tells the context depth about an old call from before the window too", () => {
    const tokens = (eventId: string) =>
      project(
        start("s", at(8), REPO),
        call("s", eventId, at(8, 1), MILLION, { toolName: "Read" }),
        call("s", newId(2), at(0), MILLION, { toolName: "Edit" }),
      ).snapshot.performance.exploration.sessionsWithTokensToFirstEdit;
    expect(tokens(newId(1))).toBe(1);
    expect(tokens(oldId(1))).toBe(0);
  });
});

describe("the median cost of a run and of a failed check", () => {
  const measured = [...landingFixture(), ...recoveryFixture()];

  it("covers what each of them used", () => {
    const { landing, verificationLoops } = project(...countedTwoWays(measured, "none")).snapshot.performance;
    expect(landing!.landed).toMatchObject({ runs: 5, pricedRuns: 5 });
    expect(landing!.landed.medianCostUsd).toBeGreaterThan(0);
    expect(verificationLoops.recovery!.pricedLoops).toBe(verificationLoops.recovery!.loops);
    expect(verificationLoops.recovery!.medianCostUsd).toBeGreaterThan(0);
  });

  it("does not exist when some usage of each was left out", () => {
    const { landing, verificationLoops } = project(...countedTwoWays(measured, "some")).snapshot.performance;
    expect(landing).toMatchObject({
      landed: { runs: 5, pricedRuns: 0, costUsd: null, medianCostUsd: null },
      notLanded: { runs: 5, pricedRuns: 0, costUsd: null, medianCostUsd: null },
      costPerLandedRun: null,
    });
    const { loops, medianActiveMsToGreen, pricedLoops, medianCostUsd } = verificationLoops.recovery!;
    expect(loops).toBeGreaterThanOrEqual(5);
    expect(medianActiveMsToGreen).not.toBeNull();
    expect({ pricedLoops, medianCostUsd }).toEqual({ pricedLoops: 0, medianCostUsd: null });
  });
});

it("rates no outcome of an agent that nothing is known about", () => {
  const flagged = (session: string, minute: number, errored: boolean) =>
    call(session, newId(minute), at(1, minute), 0, { errored });
  const { snapshot: overview } = project(
    start("known", at(1), REPO),
    flagged("known", 1, false),
    flagged("known", 2, true),
    // No start names its agent, so whether it reports both outcomes is not known.
    flagged("nameless", 3, true),
  );
  expect(overview.usage.totals.toolCalls).toBe(2);
  expect(overview.tools.byTool).toMatchObject([{ calls: 3 }]);
  expect(overview.tools.callStats.errorRate).toBe(0.5);
});

it.each(["gemini-cli", "codex"])("counts 0 tokens of %s in a period without any growth", (agent) => {
  const { snapshot: overview } = project(
    start("s", at(20), REPO, agent),
    call("s", newId(1), at(20, 1), 0, { models: undefined }),
    snapshot("s", newId(2), at(20, 2), 4 * MILLION),
    { kind: "session.end", eventId: "end", sessionId: "s", at: at(1), reason: "other" },
  );
  expect(overview.usage.projects[0]).toMatchObject({ sessions: 1, tokensTotal: 0, costUsd: null });
  expect(overview.tools.byAgent[0]).toMatchObject({ tokensTotal: 0 });
});

it.each([["right", newId], ["left out", oldId]])(
  "counts for a tree and a solo run what they used in the window, with %s usage before it",
  (_name, before) => {
    const { performance } = project(
      start("root", at(11), REPO),
      call("root", before(1), at(10), 5 * MILLION),
      call("root", newId(2), at(2), MILLION),
      start("child", at(11), REPO, "claude-code", { parentSessionId: "root", rootSessionId: "root", depth: 1 }),
      call("child", before(3), at(9), 7 * MILLION),
      call("child", newId(4), at(1), MILLION),
      start("solo", at(11), REPO),
      call("solo", before(5), at(10), 5 * MILLION),
      call("solo", newId(6), at(1), MILLION),
    ).snapshot;
    expect(performance.fleet).toMatchObject({
      treeTokens: 2 * MILLION,
      childTokens: MILLION,
      childTokenShare: 0.5,
      childCostShare: 0.5,
    });
    expect(performance.fleet.soloCohort.tokensTotal).toBe(MILLION);
  },
);

describe("the marks of a period", () => {
  const legs = { outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const events: SessionEvent[] = [
    start("s", at(4), REPO),
    call("s", oldId(1), at(2, 1), MILLION),
    call("s", unreadId(2), at(2, 2), 0, { models: undefined }),
    call("s", newId(3), at(1), MILLION),
    start("c", at(1), OTHER_REPO, "codex"),
    call("c", newId(4), at(1, 1), 0),
    {
      kind: "session.tokens",
      eventId: newId(5),
      sessionId: "c",
      at: at(1, 2),
      models: [
        { model: FIXTURE_PRICED_MODEL, inputTokens: 10, ...legs },
        { model: "mystery-9", inputTokens: 30, ...legs, cacheReadTokens: 10 },
      ],
    },
  ];

  it("marks each row that lacks something, and no other", () => {
    const { usage, tools } = project(...events).snapshot;
    const marks = (rows: readonly object[], key: (row: never) => string) =>
      Object.fromEntries(rows.map((row) => [key(row as never), (row as { partial?: UsagePartial }).partial]));
    const old = { leftOutSince: at(2, 1) };
    const unread = { unreadCalls: 1 };
    const unpriced = { unpricedTokens: 40 };
    const [day2, day1] = [at(2).slice(0, 10), at(1).slice(0, 10)];

    expect(usage.partial).toEqual({ ...old, ...unread, ...unpriced });
    expect(marks(usage.dailyTrends, (row: DailyPoint) => row.day)).toEqual({
      [day2]: { ...old, ...unread },
      [day1]: unpriced,
    });
    expect(marks(usage.projects, (row: ProjectRollup) => row.repoId[0]!)).toEqual({
      a: { ...old, ...unread },
      b: unpriced,
    });
    const agents = { "claude-code": { ...old, ...unread }, codex: unpriced };
    expect(marks(tools.byAgent, (row: AgentRollup) => row.agent)).toEqual(agents);
    const models = { [`claude-code ${FIXTURE_PRICED_MODEL}`]: undefined, [`codex ${FIXTURE_PRICED_MODEL}`]: undefined, "codex mystery-9": unpriced };
    expect(marks(tools.agentModels, (row: AgentModelRollup) => `${row.agent} ${row.model}`)).toEqual(models);
    const agentDays = {
      [`claude-code ${day2}`]: { ...old, ...unread },
      [`claude-code ${day1}`]: undefined,
      [`codex ${day1}`]: unpriced,
    };
    expect(marks(tools.agentDaily, (row: AgentDailyPoint) => `${row.agent} ${row.day}`)).toEqual(agentDays);
    const [a, b] = ["a", "b"].map((id) => usage.projects.find(({ repoId }) => repoId.startsWith(id))!);
    expect([a!, b!].map((project) => marks(project.byAgent, (row: AgentRollup) => row.agent))).toEqual([
      { "claude-code": agents["claude-code"] },
      { codex: unpriced },
    ]);
    expect(marks(b!.agentModels, (row: AgentModelRollup) => row.model)).toEqual({
      [FIXTURE_PRICED_MODEL]: undefined,
      "mystery-9": unpriced,
    });
  });

  it("keeps a row for the day on which nothing of an agent could be read", () => {
    const { tools, usage } = project(
      start("s", at(3), REPO),
      call("s", newId(1), at(3, 1), MILLION),
      call("s", unreadId(2), at(2), 0, { models: undefined }),
      call("s", newId(3), at(1), MILLION),
    ).snapshot;
    const day = { agent: "claude-code", day: at(2).slice(0, 10), sessions: 0, lines: null, tokensTotal: null };
    const kept = { ...day, partial: { unreadCalls: 1 } };
    expect(tools.agentDaily).toMatchObject([{ sessions: 1 }, kept, { tokensTotal: MILLION }]);
    expect(usage.projects[0]!.agentDaily).toEqual(tools.agentDaily);
  });
});
