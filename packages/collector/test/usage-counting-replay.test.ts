import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExternalSessionRef, SessionEvent } from "@seorak/types";
import { buildLocalIntegrationReplayLens } from "../src/local-integration-replay-lenses.ts";
import { buildLocalReplay, buildLocalReplayOnDatabase } from "../src/local-projection.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { call, newId, oldHashedId, oldId, snapshot, start, unreadId } from "./support/usage-events.ts";

const REPO = "a".repeat(64);
const MILLION = 1_000_000;
const MILLION_USD = 5;
const at = (minute: number): string => new Date(Date.UTC(2026, 7, 2, 10, minute)).toISOString();

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

/** The replay that the dashboard reads, and the one a credential reads. */
function replays(...events: SessionEvent[]) {
  const directory = mkdtempSync(join(tmpdir(), "seorak-usage-replay-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  return replaysIn(directory);
}

function replaysIn(directory: string, dates?: { since: string | null; until: string }) {
  const own = buildLocalReplay("s", { directory })!;
  const database = openLocalHistory(directory);
  try {
    const integration = buildLocalReplayOnDatabase(database, "s", {
      kinds: "replay",
      integrationMeasurements: true,
      ...(dates === undefined ? {} : { dates }),
    })!;
    return { own, integration };
  } finally {
    database.close();
  }
}

function lensMetrics(replay: Parameters<typeof buildLocalIntegrationReplayLens>[0]) {
  const lens = (name: "session-detail" | "tool-mix" | "cadence") =>
    buildLocalIntegrationReplayLens(replay, "ses_x" as ExternalSessionRef, name);
  const value = (name: "session-detail" | "tool-mix", key: string) =>
    lens(name).rows[0]!.metrics.find((metric) => metric.key === key)!.value;
  return { lens, value };
}

describe("the replay of a session with one old call", () => {
  const { own, integration } = replays(
    start("s", at(0), REPO),
    call("s", oldId(1), at(1), 9 * MILLION),
    call("s", newId(2), at(5), MILLION),
  );
  const usageCountedSince = [{ agent: "claude-code", since: at(1), sessions: 1 }];

  it("has no total and no peak, on both surfaces", () => {
    for (const replay of [own, integration]) {
      expect(replay.totals).toMatchObject({
        costUsd: 0,
        tokensTotal: 0,
        toolCallCount: 2,
        measured: { costUsd: false, tokensTotal: false },
      });
      expect(replay.keyframes.map((frame) => frame.kind)).not.toContain("peak-burn");
      expect(replay.usageCountedSince).toEqual(usageCountedSince);
    }
  });

  it("keeps both moments, and the cost of the one that counts", () => {
    expect(own.moments.map((moment) => moment.costUsd)).toEqual([undefined, MILLION_USD]);
    expect(integration.moments.map((moment) => moment.costMeasured)).toEqual([false, true]);
  });

  it("gives null on the lenses that show usage, and the field there only", () => {
    const { lens, value } = lensMetrics(integration);
    expect(value("session-detail", "costUsd")).toBeNull();
    expect(value("session-detail", "tokens")).toBeNull();
    expect(value("session-detail", "toolCalls")).toBe(2);
    expect(value("tool-mix", "costUsd")).toBeNull();
    expect(lens("session-detail").usageCountedSince).toEqual(usageCountedSince);
    expect(lens("tool-mix").usageCountedSince).toEqual(usageCountedSince);
    expect(lens("cadence")).not.toHaveProperty("usageCountedSince");
  });
});

it("answers as before when nothing old is stored", () => {
  const events = [
    start("s", at(0), REPO),
    call("s", newId(1), at(1), MILLION),
    call("s", newId(2), at(5), 2 * MILLION),
  ];
  const plain = events.map((event, index) => ({ ...event, eventId: `plain-${index}` }));
  expect(replays(...events)).toEqual(replays(...plain));
  const { own } = replays(...events);
  expect(own.totals).toEqual({
    costUsd: 3 * MILLION_USD,
    tokensTotal: 3 * MILLION,
    toolCallCount: 2,
    promptCount: 0,
  });
  expect(own).not.toHaveProperty("usageCountedSince");
});

it("knows the total when a marked call names no model, because another call brought its reply", () => {
  const events = (eventId: string): SessionEvent[] => [
    start("s", at(0), REPO),
    call("s", eventId, at(1), 0, { models: undefined }),
    call("s", newId(2), at(2), MILLION),
  ];
  const { integration } = replays(...events(newId(1)));
  expect(integration.totals).toMatchObject({
    costUsd: MILLION_USD,
    measured: { costUsd: true, tokensTotal: true },
  });
  const unread = replays(...events(`u0-${oldId(1)}`)).integration;
  expect(unread.totals.measured).toMatchObject({ costUsd: false, tokensTotal: false });
  expect(unread).not.toHaveProperty("usageCountedSince");
});

it("says in the owner's own replay too that the usage of a call could not be read", () => {
  const unread = call("s", unreadId(1), at(1), 0, { models: undefined });
  for (const beside of [[], [call("s", newId(2), at(2), MILLION)]]) {
    const { own } = replays(start("s", at(0), REPO), unread, ...beside);
    expect(own.totals.measured).toMatchObject({ costUsd: false, tokensTotal: false });
  }
});

describe("the replay of a running total", () => {
  it("counts for a credential of some dates only what it grew by inside them", () => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-usage-replay-"));
    directories.push(directory);
    appendLocalEvents(
      [
        start("s", at(0), REPO, "codex"),
        snapshot("s", newId(1), at(1), 4 * MILLION),
        snapshot("s", newId(2), at(3), 5 * MILLION),
        snapshot("s", newId(3), at(4), MILLION),
        snapshot("s", newId(4), at(5), 2 * MILLION),
      ],
      directory,
    );
    const { integration } = replaysIn(directory, { since: at(2), until: at(9) });
    expect(integration.totals).toMatchObject({ tokensTotal: 2 * MILLION, costUsd: 2 * MILLION_USD });
  });

  it("takes for a credential of some dates the last total of every model before them", () => {
    const two = (id: number, minute: string, first: number, second: number) => ({
      ...snapshot("s", newId(id), minute, 0),
      models: [
        ...(first > 0 ? snapshot("s", "", minute, first).models : []),
        ...snapshot("s", "", minute, second, "claude-sonnet-4-6").models,
      ],
    });
    const directory = mkdtempSync(join(tmpdir(), "seorak-usage-replay-"));
    directories.push(directory);
    appendLocalEvents(
      [
        start("s", at(0), REPO, "codex"),
        two(1, at(1), 4 * MILLION, MILLION),
        two(2, at(2), 0, 2 * MILLION),
        two(3, at(4), 4 * MILLION, 3 * MILLION),
      ],
      directory,
    );
    const tokensSince = (since: string) =>
      replaysIn(directory, { since, until: at(9) }).integration.totals.tokensTotal;
    expect(tokensSince(at(3))).toBe(MILLION);
    // A total at the very start is of the dates.
    expect(tokensSince(at(2))).toBe(2 * MILLION);
    // An older version stored times as they were written.
    const database = openLocalHistory(directory);
    database
      .prepare("UPDATE local_event SET at = ? WHERE event_id = ?")
      .run("2026-08-02T12:02:00.000+02:00", newId(2));
    database.close();
    expect(tokensSince(at(3))).toBe(MILLION);
  });

  it("knows the cost when a model without a price used nothing", () => {
    const unused = { model: "made-up-model", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const total = snapshot("s", newId(1), at(1), MILLION);
    const { integration } = replays(start("s", at(0), REPO, "codex"), {
      ...total,
      models: [...total.models, unused],
    });
    expect(integration.totals).toMatchObject({ costUsd: MILLION_USD, measured: { costUsd: true } });
  });

  it("counts what it grew by before and after it fell, for a credential too", () => {
    const { own, integration } = replays(
      start("s", at(0), REPO, "codex"),
      snapshot("s", newId(1), at(1), 2 * MILLION),
      snapshot("s", newId(2), at(2), MILLION / 2),
      snapshot("s", newId(3), at(3), MILLION),
    );
    expect(own.totals).toMatchObject({ tokensTotal: 2.5 * MILLION, costUsd: 12.5 });
    expect(integration.totals).toMatchObject({ tokensTotal: 2.5 * MILLION, costUsd: 12.5 });
  });

  it("does not take the newest snapshot for the total when an old one came before", () => {
    const { own, integration } = replays(
      start("s", at(0), REPO, "gemini-cli"),
      snapshot("s", oldId(1), at(1), 9 * MILLION),
      snapshot("s", newId(2), at(2), 3 * MILLION),
      snapshot("s", newId(3), at(3), 4 * MILLION),
    );
    for (const replay of [own, integration]) {
      expect(replay.totals).toMatchObject({
        costUsd: 0,
        tokensTotal: 0,
        measured: { costUsd: false, tokensTotal: false },
      });
      expect(replay.usageCountedSince).toEqual([
        { agent: "gemini-cli", since: at(2), sessions: 1 },
      ]);
    }
    expect(own.activity.map((bucket) => bucket.tokensTotal)).toEqual([0, 0, 0, MILLION]);
  });

  it("ignores an OpenCode snapshot that was stored again with a mark", () => {
    const { own, integration } = replays(
      start("s", at(0), REPO, "opencode"),
      snapshot("s", `u2-${oldHashedId(1)}`, at(1), 2 * MILLION),
      snapshot("s", oldHashedId(1), at(1), 7 * MILLION),
    );
    for (const replay of [own, integration]) {
      expect(replay.totals).toMatchObject({ costUsd: 2 * MILLION_USD, tokensTotal: 2 * MILLION });
      expect(replay).not.toHaveProperty("usageCountedSince");
    }
    expect(own.totals).not.toHaveProperty("measured");
    expect(integration.totals.measured).toMatchObject({ costUsd: true, tokensTotal: true });
  });
});

it.each([
  ["a call", [call("s", newId(1), at(1), MILLION), call("s", newId(2), at(2), MILLION, { models: [{ ...call("s", newId(2), at(0), MILLION).models![0]!, model: "house-model" }] })], "claude-code"],
  ["a running total", [snapshot("s", newId(1), at(1), MILLION), snapshot("s", newId(2), at(2), MILLION, "house-model")], "codex"],
] as const)("says that the cost is a part where %s has no price", (_name, events, agent) => {
  const { own } = replays(start("s", at(0), REPO, agent), ...events);
  expect(own.totals).toMatchObject({ costUsd: MILLION_USD, measured: { costUsd: false, tokensTotal: true } });
  const { own: whole } = replays(start("s", at(0), REPO, agent), events[0]!);
  expect(whole.totals).not.toHaveProperty("measured");
});
