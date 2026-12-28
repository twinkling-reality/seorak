/**
 * prior-period-partial.test.ts: what the cost of the period before lacks is named beside it.
 * packages/worker/test/prior-period-partial.test.ts asks the hosted plane the same.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { buildLocalOverview } from "../src/local-projection.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { FIXTURE_PRICED_MODEL as OPUS } from "./support/local-history-fixture.ts";
import { call, newId, start } from "./support/usage-events.ts";

const NOW = Date.parse("2026-08-20T12:00:00.000Z");
const at = (day: number): string => new Date(Date.UTC(2026, 7, day, 10)).toISOString();
const MILLION = 1_000_000;
const REPO = "a".repeat(64);
const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

let ids = 100;
const begin = (session: string, day: number): SessionEvent => start(session, at(day), REPO);
const paid = (session: string, day: number, model = OPUS): SessionEvent => {
  const event = call(session, newId((ids += 1)), at(day), MILLION);
  return { ...event, models: [{ ...event.models![0]!, model }] };
};
const unread = (session: string, day: number): SessionEvent => {
  const { models: _none, ...event } = call(session, newId((ids += 1)).replace(/^u2-/, "u0-"), at(day), 0);
  return event;
};

function changes(...events: SessionEvent[]) {
  const directory = mkdtempSync(join(tmpdir(), "seorak-prior-partial-"));
  directories.push(directory);
  const first = [begin("old", 2), paid("old", 2), begin("then", 9), paid("then", 9), begin("now", 18), paid("now", 18)];
  for (const event of [...first, ...events]) appendLocalEvents([event], directory);
  const { usage } = buildLocalOverview({ directory, nowMs: NOW, rangeDays: 7 });
  return [usage.cost.delta, usage.projects[0]!.costDelta];
}

const same = (previousPartial?: object) => {
  const delta = { current: 5, previous: 5, ...(previousPartial && { previousPartial }) };
  return [delta, delta];
};

it("names nothing when the period before is whole, whatever this one lacks", () => {
  expect(changes(unread("now", 18))).toEqual(same());
});

it("names the calls of the period before that could not be read", () => {
  expect(changes(unread("then", 9))).toEqual(same({ unreadCalls: 1 }));
});

it("names the tokens of the period before that have no price", () => {
  expect(changes(paid("then", 9, "house-model"))).toEqual(same({ unpricedTokens: MILLION }));
});

it("names on the period alone the tokens of a session whose start never arrived", () => {
  expect(changes(paid("lost", 9))).toEqual([same({ unpricedTokens: MILLION })[0], same()[1]]);
});
