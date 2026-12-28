/**
 * grown-total.test.ts: a session belongs to a period in which its running total grew.
 * packages/worker/test/grown-total.test.ts asks the hosted plane the same.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { buildLocalOverview } from "../src/local-projection.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { call, newId, snapshot, start } from "./support/usage-events.ts";

const NOW = Date.parse("2026-08-20T12:00:00.000Z");
const at = (day: number): string => new Date(Date.UTC(2026, 7, day, 10)).toISOString();
const MILLION = 1_000_000;
const REPO = "a".repeat(64);
const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

let ids = 100;
const nextId = (): string => newId((ids += 1));
const begin = (session: string, day: number): SessionEvent => start(session, at(day), REPO, "codex");
const called = (session: string, day: number): SessionEvent =>
  call(session, nextId(), at(day), 0, { models: undefined });
const ended = (sessionId: string, day: number): SessionEvent => ({
  kind: "session.end", eventId: `${sessionId}-end`, sessionId, at: at(day), reason: "other",
});
const prompt = (sessionId: string, day: number): SessionEvent => ({
  kind: "session.prompt", eventId: nextId(), sessionId, at: at(day),
});
function period(...events: SessionEvent[]) {
  const directory = mkdtempSync(join(tmpdir(), "seorak-grown-"));
  directories.push(directory);
  for (const event of events) appendLocalEvents([event], directory);
  return buildLocalOverview({ directory, nowMs: NOW, rangeDays: 7 });
}

const total = (session: string, day: number, tokens: number, model?: string): SessionEvent =>
  snapshot(session, nextId(), at(day), tokens, model);
/** A thread of long ago with a call and a total of its own, and what came after it. */
const thread = (...later: SessionEvent[]): SessionEvent[] =>
  [begin("thread", 2), called("thread", 2), total("thread", 2, MILLION), ended("thread", 2), ...later];

it("counts a session of long ago whose running total grew, in every sum alike", () => {
  const { usage, outcomes, live } = period(...thread(total("thread", 18, 3 * MILLION)));
  const [project] = usage.projects;
  expect(usage.totals).toMatchObject({ sessions: 1, toolCalls: 0 });
  expect([usage.cost.totalUsd, usage.cost.sessionsWithCost, usage.cost.delta?.current]).toEqual([10, 1, 10]);
  expect(usage.dailyTrends.map((day) => day.costUsd).filter(Boolean)).toEqual([10]);
  expect(project).toMatchObject({ sessions: 1, costUsd: 10, tokensTotal: 2 * MILLION, costDelta: { current: 10 } });
  expect(project!.byAgent).toMatchObject([{ agent: "codex", sessions: 1, costUsd: 10 }]);
  // It did no work since: not live, and no outcome of this period.
  expect([live, outcomes.bySession, outcomes.activeCount, outcomes.endedCount]).toEqual([[], [], 0, 1]);
});

it("takes one that never ended for over, as its silence says", () => {
  const { usage, tools, outcomes } = period(begin("thread", 2), called("thread", 2), total("thread", 18, MILLION));
  expect([outcomes.activeCount, outcomes.endedCount, outcomes.stuckness?.inFlight]).toEqual([0, 1, 0]);
  expect([usage.projects[0]!.activeSessions, tools.byAgent[0]!.activeSessions]).toEqual([0, 0]);
});

it("leaves a renamed project the name of its newest session", () => {
  const renamed = begin("next", 5);
  const other = { ...renamed, repoLabel: "new-name" } as SessionEvent;
  const once = [...thread(), other, called("next", 5)];
  for (const later of [[total("thread", 18, 3 * MILLION)], [total("next", 17, MILLION), total("thread", 18, 3 * MILLION)]]) {
    expect((period(...once, called("next", 16), ...later)).usage.projects[0]!.project).toBe("new-name");
  }
  const onlyGrown = [...once, total("next", 17, MILLION), total("thread", 18, 3 * MILLION)];
  expect((period(...onlyGrown)).usage.projects[0]!.project).toBe("new-name");
});

it("has no cost of the period before for a total that was only sent again there", () => {
  const { usage } = period(...thread(total("thread", 9, MILLION), total("thread", 18, 3 * MILLION)));
  expect([usage.cost.delta, usage.projects[0]!.costDelta]).toEqual(Array(2).fill({ current: 10, previous: null }));
});

it("marks what such a session used of a model without a price", () => {
  const { usage } = period(...thread(total("thread", 18, MILLION, "house-model")));
  expect([usage.totals.sessions, usage.cost.totalUsd]).toEqual([1, null]);
  expect([usage.partial, usage.projects[0]!.partial]).toEqual(Array(2).fill({ unpricedTokens: MILLION }));
});

it.each([
  ["a total that is sent again unchanged", total("thread", 18, MILLION)],
  ["a question alone", prompt("thread", 18)],
])("does not bring it back by %s", (_name, event) => {
  const { usage } = period(...thread(event));
  expect([usage.totals.sessions, usage.cost.totalUsd, usage.projects]).toEqual([0, null, []]);
});
