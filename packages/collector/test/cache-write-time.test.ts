/**
 * cache-write-time.test.ts: a write to the prompt cache costs what the time it is kept
 * costs, in every local answer, and against a price made by hand.
 * packages/worker/test/cache-write-time.test.ts asks the hosted plane the same.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { buildCliScoreboard } from "../src/cli-agent-tools.ts";
import { buildLocalOverview, buildLocalReplay, buildLocalSessionSummary } from "../src/local-projection.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { localHistoryDatabasePath } from "../src/paths.ts";
import { call, newId, start } from "./support/usage-events.ts";

const NOW = Date.parse("2026-08-20T12:30:00.000Z");
const at = (day: number, hour = 10, minute = 0) =>
  new Date(Date.UTC(2026, 7, day, hour, minute)).toISOString();
const REPO = "a".repeat(64);

/** Claude Opus 4.8, per token: input, and a write for five minutes and for one hour. */
const INPUT = 5 / 1e6;
const FIVE_MINUTES = 6.25 / 1e6;
const ONE_HOUR = 10 / 1e6;

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

interface Writes {
  oneHour?: number;
  fiveMinutes?: number;
  unsaid?: number;
}

let ids = 0;
/** One call of a reply that read 1,000 tokens of input and wrote these to the cache. */
function writes(sessionId: string, when: string, { oneHour, fiveMinutes, unsaid = 0 }: Writes, model = "claude-opus-4-8"): SessionEvent {
  const said = oneHour !== undefined || fiveMinutes !== undefined;
  const cacheWriteTokens = (oneHour ?? 0) + (fiveMinutes ?? 0) + unsaid;
  const used = { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens, costUsd: 0 };
  return call(sessionId, newId((ids += 1)), when, 1000, {
    cacheWriteTokens,
    models: [
      { model, ...used, ...(said ? { cacheWrite1hTokens: oneHour ?? 0 } : {}) },
    ],
  });
}

function history(...events: SessionEvent[]): string {
  const directory = mkdtempSync(join(tmpdir(), "seorak-cache-write-time-"));
  directories.push(directory);
  appendLocalEvents(events, directory, NOW);
  return directory;
}

describe("the price of a cache write on the local plane", () => {
  it("follows the time it is kept", () => {
    const directory = history(
      start("a", at(19, 9), REPO),
      writes("a", at(19), { oneHour: 40_000 }),
      writes("a", at(19, 10, 5), { fiveMinutes: 20_000 }),
      writes("a", at(20), { oneHour: 30_000, fiveMinutes: 10_000 }),
    );
    const firstDay = 2000 * INPUT + 40_000 * ONE_HOUR + 20_000 * FIVE_MINUTES;
    const secondDay = 1000 * INPUT + 30_000 * ONE_HOUR + 10_000 * FIVE_MINUTES;
    const total = expect.closeTo(firstDay + secondDay, 9);
    const { usage, tools } = buildLocalOverview({ directory, nowMs: NOW, rangeDays: 7 });
    expect(usage.cost.totalUsd).toEqual(total);
    expect(usage.dailyTrends.map((d) => d.costUsd)).toEqual([
      expect.closeTo(firstDay, 9),
      expect.closeTo(secondDay, 9),
    ]);
    const byModel = { model: "claude-opus-4-8", calls: 3, costUsd: total };
    expect(tools.byModel).toEqual([expect.objectContaining(byModel)]);
    expect(tools.agentModels).toEqual([expect.objectContaining(byModel)]);
    expect(usage.projects[0]!.costUsd).toEqual(total);
    expect(buildLocalSessionSummary("a", { directory, nowMs: NOW })!.costUsd).toEqual(total);
    expect(buildLocalReplay("a", { directory, nowMs: NOW })!.totals.costUsd).toEqual(total);
    const scoreboard = buildCliScoreboard({ directory, nowMs: NOW, rangeDays: 7, all: true });
    expect(scoreboard.byModel).toEqual([expect.objectContaining({ costUsd: total })]);

    const database = new DatabaseSync(localHistoryDatabasePath(directory));
    try {
      const stored = database.prepare("SELECT SUM(cost_usd) AS usd FROM local_hour").get() as { usd: number };
      expect(stored.usd).toEqual(total);
    } finally {
      database.close();
    }
  });

  it("keeps five minutes for a call that does not say, also in the hour of the update", () => {
    const directory = history(
      start("a", at(20, 9), REPO),
      writes("a", at(20), { unsaid: 50_000 }),
      writes("a", at(20, 10, 30), { oneHour: 40_000 }),
    );
    expect(buildLocalOverview({ directory, nowMs: NOW, rangeDays: 7 }).usage.cost.totalUsd).toBeCloseTo(
      2000 * INPUT + 50_000 * FIVE_MINUTES + 40_000 * ONE_HOUR,
      9,
    );
  });
});

/** A change is a cost of this period beside one of the period before. */
const KNOWN = { oneHour: 40_000 };
const FIVE = { fiveMinutes: 40_000 };
const UNSAID = { unsaid: 40_000 };
const CHANGES: [what: string, before: Writes, now: Writes, compares: boolean][] = [
  ["both name one hour", KNOWN, KNOWN, true],
  ["neither says", UNSAID, UNSAID, true],
  ["only five minutes are named", UNSAID, FIVE, true],
  ["one hour stands beside five minutes that are named", FIVE, KNOWN, true],
  ["only this period names one hour", UNSAID, KNOWN, false],
  ["only the period before names one hour", KNOWN, UNSAID, false],
  ["this period holds both", KNOWN, { oneHour: 40_000, unsaid: 40_000 }, false],
];

describe("the change against the period before on the local plane", () => {
  const OTHER = "b".repeat(64);
  const parts = (session: string, when: string, w: Writes): SessionEvent[] => {
    const { unsaid, ...said } = w;
    return [
      ...(unsaid === undefined ? [] : [writes(session, when, { unsaid })]),
      ...(Object.keys(said).length === 0 ? [] : [writes(session, when, said)]),
    ];
  };

  it.each(CHANGES)("stands or falls as the writes do where %s", (_what, before, now, compares) => {
    const directory = history(
      start("old", at(2, 9), REPO),
      ...parts("old", at(2), { fiveMinutes: 1 }),
      start("then", at(9), REPO),
      ...parts("then", at(9), before),
      start("now", at(19), REPO),
      ...parts("now", at(19), now),
      // Another project of the same days that named five minutes throughout.
      start("then-b", at(9), OTHER),
      ...parts("then-b", at(9), FIVE),
      start("now-b", at(19), OTHER),
      ...parts("now-b", at(19), FIVE),
    );
    const { usage } = buildLocalOverview({ directory, nowMs: NOW, rangeDays: 7 });
    const previous = compares ? expect.any(Number) : null;
    expect(usage.cost.delta).toEqual({ current: expect.any(Number), previous });
    const byRepo = new Map(usage.projects.map((p) => [p.repoId, p.costDelta]));
    expect(byRepo.get(REPO)).toEqual({ current: expect.any(Number), previous });
    expect(byRepo.get(OTHER)).toEqual({ current: expect.any(Number), previous: expect.any(Number) });
  });

  // An agent of one's own can begin to name the hour too. Its silence is its own.
  it.each([
    ["begins to name it", UNSAID, KNOWN, {}, false],
    ["names it throughout beside a silent one", KNOWN, KNOWN, UNSAID, true],
  ])("asks each agent for itself: one %s", (_what, before, now, other, compares) => {
    const capabilities = { hasTokens: true, hasCacheTokens: true, cost: "estimated", toolResult: "both", costScope: "call" } as const;
    const events = [
      start("old", at(2, 9), REPO),
      start("then", at(9), REPO, "my-agent", { capabilities }),
      writes("then", at(9), before),
      start("now", at(19), REPO, "my-agent", { capabilities }),
      writes("now", at(19), now),
      start("cc", at(9), REPO),
      writes("cc", at(9, 11), other),
    ];
    const { usage } = buildLocalOverview({ directory: history(...events), nowMs: NOW, rangeDays: 7 });
    expect(usage.cost.delta?.previous).toEqual(compares ? expect.any(Number) : null);
  });

  it("asks no model whose hour has no price of its own", () => {
    const elsewhere = (session: string, when: string) => writes(session, when, UNSAID, "gpt-5.6-sol");
    const events = [
      start("old", at(2, 9), REPO),
      start("then", at(9), REPO),
      writes("then", at(9), KNOWN),
      elsewhere("then", at(9)),
      start("now", at(19), REPO),
      writes("now", at(19), KNOWN),
      elsewhere("now", at(19)),
    ];
    const { usage } = buildLocalOverview({ directory: history(...events), nowMs: NOW, rangeDays: 7 });
    expect(usage.cost.delta?.previous).toEqual(expect.any(Number));
  });
});

describe("the hour of the update", () => {
  // At 12:40 on the 13th the calls begin to say it. A week later that hour begins the period.
  const EVENTS = (): SessionEvent[] => [
    start("old", at(5), REPO),
    writes("old", at(6), UNSAID),
    writes("old", at(13, 12, 35), UNSAID),
    writes("old", at(13, 12, 45), KNOWN),
    writes("old", at(20, 12, 10), KNOWN),
  ];
  const overview = (nowMs: number, more: SessionEvent[] = []) =>
    buildLocalOverview({ directory: history(...EVENTS(), ...more), nowMs, rangeDays: 7 });
  const HOUR = 2 * 1000 * INPUT + 40_000 * (FIVE_MINUTES + ONE_HOUR);
  const LATER = 1000 * INPUT + 40_000 * ONE_HOUR;

  it("is priced call by call, in its day and in a period that begins in it", () => {
    const { usage } = overview(NOW);
    expect(usage.dailyTrends.map((d) => [d.day, d.costUsd])).toEqual([
      ["2026-08-13", expect.closeTo(HOUR, 9)],
      ["2026-08-20", expect.closeTo(LATER, 9)],
    ]);
    expect(usage.cost.delta).toEqual({ current: expect.closeTo(HOUR + LATER, 9), previous: null });
  });

  it("keeps two periods apart until both lie behind it", () => {
    const after = (hours: number) => (overview(NOW + hours * 3_600_000, [writes("old", at(27, 13), KNOWN)])).usage.cost.delta;
    // The period before holds the hour now.
    expect(after(1)).toEqual({ current: expect.closeTo(LATER, 9), previous: null });
    // And here none does.
    expect(after(7 * 24 + 1)).toEqual({ current: expect.closeTo(LATER, 9), previous: expect.closeTo(LATER, 9) });
  });
});
