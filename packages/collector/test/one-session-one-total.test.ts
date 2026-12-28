/**
 * one-session-one-total.test.ts: a session has one number, whoever is asked. Its running
 * total falls in between, and what it used before the fall was used all the same.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEvent, UsagePartial } from "@seorak/types";
import { localSpendToday } from "../src/local-intervention/store-reads.ts";
import {
  buildLocalLive,
  buildLocalOverview,
  buildLocalReplay,
  buildLocalSessionPage,
  buildLocalSessionSummary,
} from "../src/local-projection.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { call, newId, snapshot, start, unreadId } from "./support/usage-events.ts";

const at = (minute: number): string => new Date(Date.UTC(2026, 7, 2, 10, minute)).toISOString();
const NOW = Date.parse(at(9));
/** 100,000 tokens cost half a dollar. */
const TENTH = 100_000;

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

/** With `ofCalls`, a call that brings that much stands before each total. */
function answers(agent: string, totals: readonly number[], ofCalls: readonly number[] = []) {
  const directory = mkdtempSync(join(tmpdir(), "seorak-one-total-"));
  directories.push(directory);
  const events: SessionEvent[] = [
    start("s", at(0), "a".repeat(64), agent),
    call("s", newId(1), at(1), 0, { models: undefined }),
    ...totals.flatMap((tokens, index) => [
      ...(ofCalls[index] === undefined ? [] : [call("s", newId(20 + index), at(2 + index), ofCalls[index])]),
      snapshot("s", newId(10 + index), at(2 + index), tokens),
    ]),
  ];
  for (const event of events) appendLocalEvents([event], directory);
  const read = { directory, nowMs: NOW };
  const overview = buildLocalOverview({ ...read, rangeDays: 7 });
  const replay = buildLocalReplay("s", { directory })!;
  const database = openLocalHistory(directory);
  try {
    const row = ({ tokens, costUsd }: { tokens: { total: number }; costUsd: number | null }) => [tokens.total, costUsd];
    return {
      list: row(buildLocalSessionPage({ ...read, limit: 5 }).sessions[0]!),
      page: row(buildLocalSessionSummary("s", read)!),
      live: row(buildLocalLive(read).live[0]!),
      replay: [replay.totals.tokensTotal, replay.totals.costUsd],
      project: [overview.usage.projects[0]!.tokensTotal, overview.usage.projects[0]!.costUsd],
      spendToday: localSpendToday(database, at(0), at(9)),
    };
  } finally {
    database.close();
  }
}

describe.each(["codex", "gemini-cli", "opencode", "antigravity"])("a session of %s", (agent) => {
  it.each([
    ["rises", [TENTH, 2 * TENTH, 5 * TENTH]],
    ["falls and rises again", [2 * TENTH, 3 * TENTH, TENTH, 3 * TENTH]],
    ["falls at its end", [2 * TENTH, 5 * TENTH, TENTH]],
  ])("has one total in every answer when it %s", (_name, totals) => {
    const row = [5 * TENTH, 2.5];
    expect(answers(agent, totals)).toEqual({
      list: row,
      page: row,
      live: row,
      replay: row,
      project: row,
      spendToday: 2.5,
    });
  });

  // Only an own ingest sends it so. The calls hold what the total holds, not more of it.
  it.each([
    ["once", [5 * TENTH], [5 * TENTH]],
    ["each time", [TENTH, 3 * TENTH, 5 * TENTH], [TENTH, 2 * TENTH, 2 * TENTH]],
  ])("counts what its calls and its total both hold %s once", (_name, totals, ofCalls) => {
    const row = [5 * TENTH, 2.5];
    expect(answers(agent, totals, ofCalls)).toEqual({
      list: row,
      page: row,
      live: row,
      replay: row,
      project: row,
      spendToday: 2.5,
    });
  });
});

describe.each(["codex", "gemini-cli"])("a run of %s whose call names a model without a price", (agent) => {
  const landing = (carried: string | null) => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-one-total-"));
    directories.push(directory);
    const own = call("s", newId(1), at(1), TENTH);
    const events: SessionEvent[] = [
      start("s", at(0), "a".repeat(64), agent),
      { ...own, models: [{ ...own.models![0]!, model: "house-model" }] },
      ...(carried === null
        ? []
        : [snapshot("s", newId(10), at(2), 2 * TENTH), snapshot("s", newId(11), at(3), TENTH, carried)]),
    ];
    appendLocalEvents(events, directory);
    const { performance, usage } = buildLocalOverview({ directory, nowMs: NOW, rangeDays: 7 });
    const { runs, pricedRuns, costUsd } = performance.landing!.undetermined;
    return { runs, pricedRuns, costUsd, total: [usage.cost.totalUsd, usage.cost.costPartial ?? false] };
  };

  it("costs what its running total says, and is a part only where that has no price", () => {
    expect(landing("claude-sonnet-4-5")).toEqual({ runs: 1, pricedRuns: 1, costUsd: 1.3, total: [1.3, false] });
    expect(landing("house-model")).toEqual({ runs: 1, pricedRuns: 0, costUsd: null, total: [1, false] });
    expect(landing(null)).toEqual({ runs: 1, pricedRuns: 0, costUsd: null, total: [null, true] });
  });
});

describe("a session whose usage is known in part", () => {
  const used = (minute: number, tokens: number, model?: string): SessionEvent => {
    const event = call("s", newId(minute), at(minute), tokens);
    return model === undefined ? event : { ...event, models: [{ ...event.models![0]!, model }] };
  };
  const unread = call("s", unreadId(4), at(4), 0, { models: undefined });

  it.each<[string, string, SessionEvent[], [number, number | null], UsagePartial | undefined]>([
    ["every model has a price", "claude-code", [used(2, TENTH), used(3, TENTH)], [2 * TENTH, 1], undefined],
    ["one model of its calls has no price", "claude-code", [used(2, TENTH), used(3, 7, "house-model")], [TENTH + 7, 0.5], { unpricedTokens: 7 }],
    ["no model has one", "claude-code", [used(2, 7, "house-model")], [7, null], { unpricedTokens: 7 }],
    ["one model of its total has no price", "codex", [snapshot("s", newId(2), at(2), 7, "house-model"), snapshot("s", newId(3), at(3), TENTH)], [TENTH + 7, 0.5], { unpricedTokens: 7 }],
    ["a call could not be read", "claude-code", [used(2, TENTH), unread], [TENTH, 0.5], { unreadCalls: 1 }],
  ])("shows what is known, with the same mark in every answer, when %s", (_name, agent, events, expected, partial) => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-one-total-"));
    directories.push(directory);
    appendLocalEvents([start("s", at(0), "a".repeat(64), agent), ...events], directory);
    const read = { directory, nowMs: NOW };
    const { usage, tools, live } = buildLocalOverview({ ...read, rangeDays: 7 });
    const rows = {
      list: buildLocalSessionPage({ ...read, limit: 5 }).sessions[0]!,
      page: buildLocalSessionSummary("s", read)!,
      live: buildLocalLive(read).live[0]!,
      overviewLive: live[0]!,
    };
    for (const [name, { tokens, costUsd, partial: mark }] of Object.entries(rows)) {
      expect([name, tokens.total, costUsd, mark]).toEqual([name, ...expected, partial]);
    }
    expect([usage.cost.totalUsd, usage.partial]).toEqual([expected[1], partial]);
    for (const { costUsd, partial: mark } of [usage.projects[0]!, tools.byAgent[0]!, usage.dailyTrends[0]!]) {
      expect([costUsd, mark]).toEqual([expected[1], partial]);
    }
  });

  it("keeps the cost it was stored with where a call cannot be read again", () => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-one-total-"));
    directories.push(directory);
    appendLocalEvents([start("s", at(0), "a".repeat(64)), used(2, TENTH), used(3, 7, "house-model")], directory);
    const database = openLocalHistory(directory);
    // A field of a newer version, which the strict reader of today refuses.
    database.prepare("UPDATE local_event SET payload_json = json_set(payload_json, '$.newer', 7) WHERE event_id = ?").run(newId(2));
    database.close();
    const { costUsd, partial } = buildLocalSessionSummary("s", { directory, nowMs: NOW })!;
    expect([costUsd, partial]).toEqual([0.5, { unpricedTokens: 7 }]);
  });

  it("says the same while the session goes on, also when a running total comes late", () => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-one-total-"));
    directories.push(directory);
    const total = (id: number, minute: number, tokens: number, model?: string) => snapshot("s", newId(id), at(minute), tokens, model);
    const costs = [
      start("s", at(0), "a".repeat(64), "codex"),
      total(1, 1, 7, "house-model"),
      total(2, 2, TENTH),
      total(3, 4, 3 * TENTH),
      total(4, 3, 2 * TENTH),
      total(5, 5, 4 * TENTH),
      total(6, 6, TENTH),
      total(7, 7, 2 * TENTH),
      total(8, 8, 9, "house-model"),
    ].map((event) => {
      appendLocalEvents([event], directory);
      const { costUsd, partial } = buildLocalSessionSummary("s", { directory, nowMs: NOW })!;
      return [costUsd, partial?.unpricedTokens];
    });
    expect(costs.slice(1)).toEqual([[null, 7], [0.5, 7], [1.5, 7], [1.5, 7], [2, 7], [2, 7], [2.5, 7], [2.5, 9]]);
  });

  it("reads only what is new of a long session without a price, for the live board asks every few seconds", () => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-one-total-"));
    directories.push(directory);
    const calls = Array.from({ length: 300 }, (_, n) => call("s", newId(100 + n), at(1), 1, { models: [{ ...call("s", "", "", 1).models![0]!, model: "house-model" }] }));
    appendLocalEvents([start("s", at(0), "a".repeat(64)), ...calls.slice(1)], directory);
    const read = () => buildLocalLive({ directory, nowMs: NOW }).live[0]!.partial;
    expect(read()).toEqual({ unpricedTokens: 299 });
    appendLocalEvents(calls.slice(0, 1), directory);
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(read()).toEqual({ unpricedTokens: 300 });
      expect(parse.mock.calls.length).toBeLessThan(30);
    } finally {
      parse.mockRestore();
    }
  });

  it.each<[string, string, SessionEvent[], number, number]>([
    ["some of its calls", "claude-code", [used(2, TENTH), used(3, TENTH)], 0.5, 1],
    ["all of its calls", "claude-code", [used(2, TENTH), used(3, TENTH)], 0, 1],
    ["its running total", "codex", [snapshot("s", newId(2), at(2), 2 * TENTH)], 0, 1],
  ])("has the price of today where the row was stored before the model of %s had one", (_name, agent, events, stored, costUsd) => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-one-total-"));
    directories.push(directory);
    appendLocalEvents([start("s", at(0), "a".repeat(64), agent), ...events], directory);
    const database = openLocalHistory(directory);
    database.prepare("UPDATE local_session SET cost_usd = ?, cost_known = 0").run(stored);
    database.close();
    const read = { directory, nowMs: NOW };
    const { usage, live } = buildLocalOverview({ ...read, rangeDays: 7 });
    expect(usage.cost.totalUsd).toBe(costUsd);
    for (const row of [
      buildLocalSessionPage({ ...read, limit: 5 }).sessions[0]!,
      buildLocalSessionSummary("s", read)!,
      buildLocalLive(read).live[0]!,
      live[0]!,
    ]) {
      expect([row.costUsd, row.partial]).toEqual([costUsd, undefined]);
    }
  });
});
