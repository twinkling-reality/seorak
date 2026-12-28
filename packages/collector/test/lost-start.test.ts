/**
 * lost-start.test.ts: usage of a session whose start never arrived. Nobody knows its agent,
 * so its tokens stand in the period and in their day without a price, and only its models
 * have one. packages/worker/test/lost-start.test.ts asks the hosted plane the same.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { buildLocalOverview } from "../src/local-projection.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { FIXTURE_PRICED_MODEL as OPUS } from "./support/local-history-fixture.ts";
import { call, newId, snapshot, start } from "./support/usage-events.ts";

const at = (day: number, minute = 0): string => new Date(Date.UTC(2026, 7, day, 10, minute)).toISOString();
const NOW = Date.parse("2026-08-12T12:00:00.000Z");
/** It costs $5. */
const MILLION = 1_000_000;
const REPO = "a".repeat(64);
const MARK = { unpricedTokens: 2 * MILLION };

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

let ids = 100;
const paid = (session: string, day: number, model = OPUS): SessionEvent => {
  const event = call(session, newId((ids += 1)), at(day), MILLION);
  return { ...event, models: [{ ...event.models![0]!, model }] };
};
const total = (session: string, day: number, tokens: number, model = OPUS): SessionEvent =>
  snapshot(session, newId((ids += 1)), at(day, 1), tokens, model);

function read(...events: SessionEvent[]) {
  const directory = mkdtempSync(join(tmpdir(), "seorak-lost-start-"));
  directories.push(directory);
  for (const event of [start("known", at(10), REPO), paid("known", 10), ...events]) appendLocalEvents([event], directory);
  const { usage, tools } = buildLocalOverview({ directory, nowMs: NOW, rangeDays: 7 });
  return {
    period: [usage.cost.totalUsd, usage.cost.delta, usage.partial],
    days: usage.dailyTrends.map(({ day, tokensTotal, costUsd, partial }) => [day.slice(8), tokensTotal, costUsd, partial]),
    projects: usage.projects.map(({ costUsd, partial }) => [costUsd, partial]),
    agents: tools.byAgent.map(({ agent, costUsd, partial }) => [agent, costUsd, partial]),
    models: tools.byModel.map(({ model, costUsd }) => [model, costUsd]),
    // The activity of nobody has no tokens and no price.
    agentLists: [
      ...tools.agentModels.map(({ agent, model, costUsd }) => [agent, model, costUsd]),
      ...tools.agentDaily.filter(({ tokensTotal }) => tokensTotal !== null).map(({ agent, day }) => [agent, day.slice(8)]),
    ],
  };
}

const expected = {
  period: [5, { current: 5, previous: null }, MARK],
  days: [
    ["10", MILLION, 5, undefined],
    ["11", 2 * MILLION, null, MARK],
  ],
  projects: [[5, undefined]],
  agents: [["claude-code", 5, undefined]],
  models: [[OPUS, 15]],
  agentLists: [["claude-code", OPUS, 5], ["claude-code", "10"]],
};

it.each<[string, SessionEvent[]]>([
  ["calls", [paid("lost", 11), paid("lost", 11)]],
  ["running totals", [total("lost", 11, MILLION), total("lost", 11, 2 * MILLION)]],
  [
    "running totals beside calls",
    [call("lost", newId(1), at(11), 0, { models: undefined }), total("lost", 11, 2 * MILLION)],
  ],
])("%s of a lost start have tokens and no dollars, and say so", (_name, events) => {
  expect(read(...events)).toEqual(expected);
});

it("is no part of what the period before cost", () => {
  const { period } = read(start("old", at(-15), REPO), paid("old", -15), start("then", at(3), REPO), paid("then", 3), paid("lost", 3), total("other", 3, MILLION));
  expect(period).toEqual([5, { current: 5, previous: 5, previousPartial: MARK }, undefined]);
});

it("counts tokens on a model without a price once", () => {
  const { period, models } = read(paid("lost", 11, "house-model"), total("other", 11, MILLION, "house-model"));
  expect(period[2]).toEqual(MARK);
  expect(models).toEqual(expect.arrayContaining([[OPUS, 5], ["house-model", null]]));
});
