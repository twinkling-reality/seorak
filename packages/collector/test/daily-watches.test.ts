/**
 * daily-watches.test.ts: what "today" is for `daily_cost_cap` and
 * `project_spend_share`, and that each is told once in it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_QUIET_HOURS,
  DEFAULT_THRESHOLDS,
  type SettingsDocument,
} from "@seorak/types";
import { localDay } from "../src/day-calendar.ts";
import { sweepLocalInterventions } from "../src/local-intervention.ts";
import {
  listLocalInterventionFires,
  recordLocalInterventionFire,
} from "../src/local-intervention-store.ts";
import { appendLocalEvent, openLocalHistory } from "../src/local-store.ts";

const APP = "a".repeat(64);
const SITE = "b".repeat(64);

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-daily-watches-"));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** A session of its own that spent `costUsd` in one call at `at`. */
function spend(at: string, costUsd: number, repoId = APP): void {
  const sessionId = `s-${repoId[0]}-${at}`;
  appendLocalEvent(
    {
      kind: "session.start",
      eventId: `start-${sessionId}`,
      sessionId,
      at,
      agent: "claude-code",
      agentVersion: "1.0.0",
      capabilities: {
        hasTokens: true,
        hasCacheTokens: true,
        cost: "estimated",
        toolResult: "both",
        endReason: true,
        duration: "measured",
        verification: "both",
        costScope: "call",
        usageWindow: "count",
      },
      repoId,
      repoLabel: repoId === APP ? "app" : "site",
    },
    directory,
  );
  appendLocalEvent(
    {
      kind: "tool.call",
      eventId: `call-${sessionId}`,
      sessionId,
      at,
      toolName: "Edit",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd,
    },
    directory,
  );
}

function settingsIn(tz: string, share = true): SettingsDocument {
  return {
    projectMerges: [],
    calendar: { timeZone: tz },
    notifications: {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      signals: {
        ...DEFAULT_NOTIFICATION_SETTINGS.signals,
        daily_cost_cap: { enabled: true, thresholds: { dailyCostCapUsd: 10 } },
        project_spend_share: { enabled: share },
      },
      thresholds: DEFAULT_THRESHOLDS,
    },
  } as unknown as SettingsDocument;
}

/** The daily nudges of one check, by the project they are about. */
function told(at: string, tz: string, share = true): string[] {
  return sweepLocalInterventions(settingsIn(tz, share), { directory, nowMs: Date.parse(at) })
    .filter(({ kind }) => kind === "daily_cost_cap" || kind === "project_spend_share")
    .map(({ kind, project }) => (kind === "daily_cost_cap" ? "cap" : `share of ${project}`))
    .sort();
}

describe("localDay", () => {
  it.each([
    ["UTC", "2026-06-11T15:30:00Z", "2026-06-11T00:00:00.000Z", 24],
    ["Asia/Kolkata", "2026-06-11T12:00:00Z", "2026-06-10T18:30:00.000Z", 24],
    ["Asia/Kathmandu", "2026-06-11T12:00:00Z", "2026-06-10T18:15:00.000Z", 24],
    ["America/New_York", "2026-03-08T18:00:00Z", "2026-03-08T05:00:00.000Z", 23],
    ["America/New_York", "2026-11-01T18:00:00Z", "2026-11-01T04:00:00.000Z", 25],
    ["America/Havana", "2025-03-09T18:00:00Z", "2025-03-09T05:00:00.000Z", 23],
    ["America/Havana", "2025-11-02T18:00:00Z", "2025-11-02T04:00:00.000Z", 25],
    ["Not/AZone", "2026-06-11T15:30:00Z", "2026-06-11T00:00:00.000Z", 24],
  ])("finds both ends of the day in %s at %s", (timeZone, at, start, hours) => {
    const day = localDay(Date.parse(at), timeZone);
    expect(day.start).toBe(start);
    expect((Date.parse(day.end) - Date.parse(day.start)) / 3_600_000).toBe(hours);
  });
});

describe("the day of the daily watches", () => {
  it("begins at midnight in a zone that is half an hour off", () => {
    // 00:15 in Kolkata, and a check at 09:30.
    spend("2026-06-10T18:45:00.000Z", 15);
    expect(told("2026-06-11T04:00:00.000Z", "Asia/Kolkata")).toEqual(["cap"]);
  });

  it.each([
    ["the calendar", "Asia/Tokyo", { enabled: true, tz: "UTC" }, "UTC", []],
    ["the calendar", "UTC", { enabled: true, tz: "Asia/Tokyo" }, "Asia/Tokyo", ["daily_cost_cap"]],
    ["quiet hours, where the calendar names no zone", "Mars/Olympus", { enabled: true, tz: "Asia/Tokyo" }, "UTC", []],
    ["quiet hours that are on", null, { enabled: true, tz: "Asia/Tokyo" }, "UTC", []],
    ["the computer", null, { enabled: false, tz: "UTC" }, "Asia/Tokyo", []],
    ["the computer", null, { enabled: false, tz: "Asia/Tokyo" }, "UTC", ["daily_cost_cap"]],
  ])("is that of %s: %s, %j, TZ=%s", (_what, timeZone, quiet, computer, kinds) => {
    vi.stubEnv("TZ", computer);
    // An hour before midnight in Tokyo, and a check hours after it.
    spend("2026-06-07T14:00:00.000Z", 15);
    const { notifications } = settingsIn("UTC");
    const settings = {
      notifications: { ...(notifications as object), quietHours: { ...DEFAULT_QUIET_HOURS, ...quiet } },
      calendar: { timeZone },
    } as unknown as SettingsDocument;
    const told = sweepLocalInterventions(settings, {
      directory,
      nowMs: Date.parse("2026-06-07T18:30:00.000Z"),
    }).map(({ kind }) => kind);
    expect(told.filter((kind) => kind === "daily_cost_cap")).toEqual(kinds);
  });
});

it("tells the cap on a total of exactly the cap, whatever its parts add up to", () => {
  // Added by project, these are 0.1 + (0.2 + 9.7) = 9.999999999999998.
  spend("2026-06-11T09:00:00.000Z", 0.1);
  spend("2026-06-11T09:01:00.000Z", 0.2, SITE);
  spend("2026-06-11T09:02:00.000Z", 9.7, SITE);
  expect(told("2026-06-11T10:00:00.000Z", "UTC")).toContain("cap");
});

describe("once a day", () => {
  it.each([
    ["beside the share", true],
    ["alone", false],
  ])("tells the cap %s again on a longer day after a flight to the west", (_what, share) => {
    // 8 June in Tokyo began at 15:00Z on the 7th, in Los Angeles at 07:00Z on the 8th.
    spend("2026-06-07T20:00:00.000Z", 15);
    expect(told("2026-06-07T20:05:00.000Z", "Asia/Tokyo", share)).toEqual(["cap"]);
    expect(told("2026-06-08T16:55:00.000Z", "America/Los_Angeles", share)).toEqual([]);
    spend("2026-06-08T17:00:00.000Z", 15);
    expect(told("2026-06-08T17:05:00.000Z", "America/Los_Angeles", share)).toEqual(["cap"]);
    expect(told("2026-06-09T06:55:00.000Z", "America/Los_Angeles", share)).toEqual([]);
  });

  it("is not told twice after a flight to the east, though the date is another", () => {
    // 9 June in Tokyo began at 15:00Z on the 8th, before the nudge in Los Angeles.
    spend("2026-06-08T20:00:00.000Z", 15);
    expect(told("2026-06-08T20:05:00.000Z", "America/Los_Angeles")).toEqual(["cap"]);
    expect(told("2026-06-08T20:10:00.000Z", "Asia/Tokyo")).toEqual([]);
    expect(told("2026-06-09T14:55:00.000Z", "Asia/Tokyo")).toEqual([]);
  });

  it("goes by project for the share", () => {
    spend("2026-06-08T09:00:00.000Z", 8, APP);
    spend("2026-06-08T09:00:00.000Z", 1, SITE);
    expect(told("2026-06-08T09:05:00.000Z", "UTC")).toEqual(["share of app"]);
    spend("2026-06-08T12:00:00.000Z", 80, SITE);
    expect(told("2026-06-08T12:05:00.000Z", "UTC")).toEqual(["cap", "share of site"]);
    expect(told("2026-06-08T12:10:00.000Z", "UTC")).toEqual([]);
  });

  it("holds to the end of a day of 25 hours, also when something else is recorded", () => {
    spend("2026-11-01T04:01:00.000Z", 15);
    expect(told("2026-11-01T04:05:00.000Z", "America/New_York")).toEqual(["cap"]);
    // The recording of any nudge deletes the old ones. This one is 24 h 25 min later.
    spend("2026-11-02T04:29:00.000Z", 10, SITE);
    const later = sweepLocalInterventions(settingsIn("America/New_York"), {
      directory,
      nowMs: Date.parse("2026-11-02T04:30:00.000Z"),
    });
    expect(later.map(({ kind }) => kind)).toEqual(["cost_spike"]);
    expect(told("2026-11-02T04:35:00.000Z", "America/New_York")).toEqual([]);
  });

  it("keeps the rows of both for 36 hours, of a quota for seven days and of other watches for 24, and lists all for 24", () => {
    const HOUR = 3_600_000;
    const from = Date.parse("2026-06-08T00:00:00.000Z");
    const record = (kind: string, atMs: number) => {
      const triggeredAt = new Date(atMs).toISOString();
      const fire = { kind, sessionId: "", repoId: APP, triggeredAt };
      return recordLocalInterventionFire(fire, JSON.stringify(kind), `${kind}:${atMs}`, false, {
        directory,
        nowMs: atMs,
      });
    };
    /** The kinds left of `from`. Recording something is what deletes. */
    const kept = (hours: number) => {
      record("went_cold", from + hours * HOUR);
      const database = openLocalHistory(directory);
      try {
        return database
          .prepare("SELECT kind FROM local_intervention_fire WHERE triggered_at = ? ORDER BY kind")
          .all(new Date(from).toISOString())
          .map((row) => (row as { kind: string }).kind);
      } finally {
        database.close();
      }
    };
    const both = ["daily_cost_cap", "project_spend_share"];
    const quota = ["account_quota_high", "account_quota_reset"];
    for (const kind of [...quota, "cost_spike", ...both]) expect(record(kind, from)).toBe(true);

    expect(kept(23.9)).toEqual([...quota, "cost_spike", ...both]);
    expect(kept(24)).toEqual([...quota, ...both]);
    const dayStartOf = (ms: number) => localDay(ms, "UTC").start;
    expect(
      listLocalInterventionFires({ directory, nowMs: from + 24 * HOUR, dayStartOf }),
    ).toEqual([
      '"went_cold"',
      '"went_cold"',
    ]);
    expect(kept(35.9)).toEqual([...quota, ...both]);
    expect(kept(36)).toEqual(quota);
    expect(kept(7 * 24 - 0.1)).toEqual(quota);
    expect(kept(7 * 24)).toEqual([]);
  });

  it("is told once by two checks at the same moment, whichever records first", () => {
    spend("2026-06-08T09:00:00.000Z", 15);
    expect(told("2026-06-08T09:05:00.001Z", "UTC")).toEqual(["cap"]);
    expect(told("2026-06-08T09:05:00.000Z", "UTC")).toEqual([]);
  });
});

describe("the share of projects that are merged into one", () => {
  const OTHER = "c".repeat(64);
  const shares = (merges: Record<string, string>): string[] => {
    const settings = { ...settingsIn("UTC"), projectMerges: { byRepo: merges } } as SettingsDocument;
    return sweepLocalInterventions(settings, { directory, nowMs: Date.parse("2026-06-11T12:00:00Z") })
      .filter(({ kind }) => kind === "project_spend_share")
      .map(({ project, repoId, body }) => `${project} ${repoId[0]}: ${body}`);
  };
  const day = (usd: Record<string, number>): void => {
    for (const [repoId, costUsd] of Object.entries(usd)) spend("2026-06-11T09:00:00.000Z", costUsd, repoId);
  };

  it("is none where they are all there is", () => {
    day({ [APP]: 7, [SITE]: 3 });
    expect(shares({ [SITE]: APP })).toEqual([]);
  });

  it("is that of their sum, under the name of the project they count in", () => {
    day({ [APP]: 1, [SITE]: 7, [OTHER]: 2 });
    expect(shares({ [OTHER]: APP })).toEqual([
      expect.stringMatching(/^site b: Reached 70% /),
    ]);
    expect(shares({ [SITE]: APP })).toEqual([
      "app a: Reached 80% of today's estimated spend ($8.00 of $10.00), past your 70% share alert.",
    ]);
  });

  it("has that name also when only the merged one worked today", () => {
    spend("2026-06-01T09:00:00.000Z", 1);
    day({ [SITE]: 9, [OTHER]: 1 });
    expect(shares({ [SITE]: APP })).toEqual([expect.stringMatching(/^app a: Reached 90% /)]);
  });

  it("leaves projects alone whose merges lead in a circle", () => {
    day({ [APP]: 9, [SITE]: 1 });
    expect(shares({ [APP]: SITE, [SITE]: APP })).toEqual([expect.stringMatching(/^app a: Reached 90% /)]);
  });
});
