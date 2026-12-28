import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_THRESHOLDS,
  type SessionEvent,
  type SettingsDocument,
} from "@seorak/types";
import { listLocalInterventions, sweepLocalInterventions } from "../src/local-intervention.ts";
import { listLocalInterventionFires, recordLocalInterventionFire } from "../src/local-intervention-store.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { localSettingsPath } from "../src/paths.ts";
import { call, newId, oldId, start, unreadId } from "./support/usage-events.ts";

const NOW = Date.parse("2026-08-02T12:00:00.000Z");
const REPO = "a".repeat(64);
const OTHER_REPO = "b".repeat(64);
const MILLION = 1_000_000;
const minutesAgo = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function history(events: SessionEvent[]): string {
  const directory = mkdtempSync(join(tmpdir(), "seorak-usage-watches-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  return directory;
}

/** Every watch that reads usage, on bounds that any real usage of these tests crosses. */
const SETTINGS = {
  calendar: { timeZone: "UTC" },
  notifications: {
    ...DEFAULT_NOTIFICATION_SETTINGS,
    signals: Object.fromEntries(
      Object.entries(DEFAULT_NOTIFICATION_SETTINGS.signals).map(([id, signal]) => [
        id,
        {
          ...signal,
          enabled: [
            "cost_spike",
            "high_burn_rate",
            "token_budget",
            "daily_cost_cap",
            "project_spend_share",
          ].includes(id),
          thresholds: {
            ...DEFAULT_THRESHOLDS,
            costSpikeUsd: 4,
            highBurnRateUsdPerMinute: 0.01,
            sessionTokenBudgetK: 100,
            dailyCostCapUsd: 4,
            projectSpendSharePercent: 60,
          },
        },
      ]),
    ),
  },
  capture: {},
  liveActivity: {},
  projectThemes: {},
  projectMerges: {},
  projectArchive: {},
} as unknown as SettingsDocument;

function fired(...events: SessionEvent[]): string[] {
  const directory = history(events);
  return sweepLocalInterventions(SETTINGS, { directory, nowMs: NOW })
    .map((fire) => fire.kind)
    .sort();
}

const counted = [
  start("s", minutesAgo(20), REPO),
  call("s", newId(1), minutesAgo(10), 3 * MILLION),
  start("t", minutesAgo(20), OTHER_REPO),
  call("t", newId(2), minutesAgo(5), 10_000),
];

describe("the watches over usage", () => {
  it("fire on usage that counts", () => {
    expect(fired(...counted)).toEqual([
      "cost_spike",
      "daily_cost_cap",
      "high_burn_rate",
      "project_spend_share",
      "token_budget",
    ]);
  });

  it("add only what counts to the day, and state no share of an unknown whole", () => {
    expect(fired(...counted, call("s", oldId(3), minutesAgo(15), 1))).toEqual([
      "daily_cost_cap",
    ]);
  });

  it("stay silent on old usage, however much it was", () => {
    expect(
      fired(
        start("s", minutesAgo(20), REPO),
        call("s", oldId(1), minutesAgo(10), 90 * MILLION),
        start("t", minutesAgo(20), OTHER_REPO),
        call("t", newId(2), minutesAgo(5), 10_000),
      ),
    ).toEqual([]);
  });

  it("read the counted calls of a session whose cost is unknown because of an old call", () => {
    expect(
      fired(
        start("s", minutesAgo(20), REPO),
        call("s", oldId(1), minutesAgo(15), 5, { models: undefined }),
        call("s", newId(2), minutesAgo(10), MILLION),
      ),
    ).toEqual(["daily_cost_cap"]);
  });
});

it.each([
  ["whole", [], "Used 3000k tokens so far, past your 100k token budget."],
  [
    "at least that where a call could not be read",
    [call("s", unreadId(2), minutesAgo(9), 0, { models: undefined })],
    "Used at least 3000k tokens so far, past your 100k token budget.",
  ],
  [
    "whole where a model has no price",
    [call("s", newId(2), minutesAgo(9), 0, { inputTokens: MILLION, models: [{ model: "no-such-model", inputTokens: MILLION, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 }] })],
    "Used 4000k tokens so far, past your 100k token budget.",
  ],
])("tells the tokens of a session past its budget as %s", (_what, more, body) => {
  const directory = history([start("s", minutesAgo(20), REPO), call("s", newId(1), minutesAgo(10), 3 * MILLION), ...more]);
  const fires = sweepLocalInterventions(SETTINGS, { directory, nowMs: NOW });
  expect(fires.find(({ kind }) => kind === "token_budget")?.body).toBe(body);
});

/** Records a fire as the sweep does, at a time of its own. */
function record(directory: string, kind: string, sessionId: string, minutes: number): void {
  const fire = {
    kind,
    sessionId,
    project: "repo",
    repoId: REPO,
    triggeredAt: minutesAgo(minutes),
    signalLabel: kind,
    body: kind,
    deepLink: "/",
    interruptionLevel: "active",
  };
  const key = `${kind}:${sessionId}:${minutes}`;
  expect(
    recordLocalInterventionFire(fire, JSON.stringify(fire), key, false, { directory, nowMs: NOW }),
  ).toBe(true);
}

describe("the list of fired alerts", () => {
  it("leaves out a day's alert that fired after the old usage of that day, by the reader's day", () => {
    const listedIn = (tz: string): string[] => {
      const directory = history([
        start("old", minutesAgo(600), REPO),
        call("old", oldId(1), minutesAgo(480), MILLION),
      ]);
      writeFileSync(
        localSettingsPath(directory),
        JSON.stringify({
          notifications: SETTINGS.notifications,
          calendar: { timeZone: tz },
        }),
      );
      record(directory, "daily_cost_cap", "", 20);
      return listLocalInterventions({ directory, nowMs: NOW }).map(({ kind }) => kind);
    };
    // The old call was at 04:00 UTC, which is 22:00 of the day before in Costa Rica.
    expect(listedIn("UTC")).toEqual([]);
    expect(listedIn("America/Costa_Rica")).toEqual(["daily_cost_cap"]);
  });

  it("knows the old usage of a day that began before the list does", () => {
    // The list starts at 12:00 of the day before, and the call was at 08:20 of it.
    const directory = history([
      start("old", minutesAgo(1700), REPO),
      call("old", oldId(1), minutesAgo(1660), MILLION),
    ]);
    record(directory, "daily_cost_cap", "", 1400);
    expect(listLocalInterventions({ directory, nowMs: NOW })).toEqual([]);
  });

  it("leaves out those that rested on old usage, and keeps their rows", () => {
    const directory = history([
      start("old", minutesAgo(60), REPO),
      call("old", oldId(1), minutesAgo(30), MILLION),
      start("right", minutesAgo(60), REPO),
      call("right", newId(2), minutesAgo(25), MILLION),
    ]);
    for (const kind of ["cost_spike", "high_burn_rate", "token_budget", "stuck_loop"]) {
      record(directory, kind, "old", 29);
      record(directory, kind, "right", 24);
    }
    for (const kind of ["daily_cost_cap", "project_spend_share"]) {
      record(directory, kind, "", 40);
      record(directory, kind, "", 20);
    }

    const listed = listLocalInterventions({ directory, nowMs: NOW });
    expect(
      listed.map((fire) => `${fire.kind} ${fire.sessionId} ${fire.triggeredAt}`).sort(),
    ).toEqual(
      [
        `cost_spike right ${minutesAgo(24)}`,
        `high_burn_rate right ${minutesAgo(24)}`,
        `token_budget right ${minutesAgo(24)}`,
        `stuck_loop right ${minutesAgo(24)}`,
        `stuck_loop old ${minutesAgo(29)}`,
      ].sort(),
    );
    const dayStartOf = () => minutesAgo(720);
    expect(listLocalInterventionFires({ directory, nowMs: NOW, limit: 2, dayStartOf })).toHaveLength(2);
    const database = openLocalHistory(directory);
    const rows = database.prepare("SELECT COUNT(*) AS n FROM local_intervention_fire").get();
    database.close();
    expect(rows).toEqual({ n: 12 });
  });
});
