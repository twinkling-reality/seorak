/**
 * Whole dates instead of the last days by the hour, and what they are compared with.
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OverviewSnapshot, SessionEvent, WithDayList } from "@seorak/types";
import { calendarPeriod } from "../src/day-calendar.ts";
import { createLocalPlaneServer } from "../src/local-plane.ts";
import { buildLocalOverview } from "../src/local-projection.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { storedAsRecorded } from "./support/stored-as-recorded.ts";
import { call, newId, snapshot, start } from "./support/usage-events.ts";

const ATLAS = "a".repeat(64);
const MILLION = 1_000_000;

const directories: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function recorded(events: SessionEvent[]): string {
  const directory = mkdtempSync(join(tmpdir(), "seorak-calendar-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  storedAsRecorded(directory);
  return directory;
}

const overview = (
  events: SessionEvent[],
  now: string,
  asked: { timeZone?: string; period?: "calendar" } = {},
) =>
  buildLocalOverview({ directory: recorded(events), nowMs: Date.parse(now), rangeDays: 7, ...asked });

/** Seoul is nine hours ahead, so its August 5 began at 15:00 UTC on August 4. */
const SEOUL = "Asia/Seoul";
const NOW = "2026-08-05T03:00:00.000Z";
let id = 0;
/** One session with one call of a million tokens and `linesAdded` lines. */
const work = (at: string, linesAdded: number): SessionEvent[] => {
  id += 1;
  return [
    start(`s-${id}`, at, ATLAS, "claude-code", { repoLabel: "atlas" }),
    call(`s-${id}`, newId(id), at, MILLION, { linesAdded }),
  ];
};
const AROUND_THE_EDGES = [
  // The record is older than both periods.
  ...work("2026-07-01T00:00:00.000Z", 1),
  // The period before: July 23 there until noon of July 29.
  ...work("2026-07-22T14:59:59.999Z", 2),
  ...work("2026-07-22T15:00:00.000Z", 4),
  ...work("2026-07-29T02:59:59.999Z", 8),
  ...work("2026-07-29T03:00:00.000Z", 16),
  // The period: July 30 there until now.
  ...work("2026-07-29T14:59:59.999Z", 32),
  ...work("2026-07-29T15:00:00.000Z", 64),
  ...work("2026-08-05T02:59:59.999Z", 128),
];

describe("the overview over whole dates", () => {
  it("counts today and the six dates before, against the same hours of the seven earlier", () => {
    const { usage, period, dayList } = overview(AROUND_THE_EDGES, NOW, {
      timeZone: SEOUL,
      period: "calendar",
    });
    expect(usage.lines).toEqual({ added: 192, removed: 0, delta: { current: 192, previous: 12 } });
    expect(usage.totals.sessionsDelta).toEqual({ current: 2, previous: 2 });
    expect(usage.cost.delta).toEqual({ current: 10, previous: 10 });
    expect(usage.projects[0]!.costDelta).toEqual({ current: 10, previous: 10 });
    expect(period).toEqual({
      kind: "calendar",
      start: "2026-07-29T15:00:00.000Z",
      prior: { start: "2026-07-22T15:00:00.000Z", end: "2026-07-29T03:00:00.000Z" },
    });
    expect(dayList!.days.map(({ day }) => day)).toEqual([
      "2026-07-30", "2026-07-31", "2026-08-01", "2026-08-02", "2026-08-03", "2026-08-04", "2026-08-05",
    ]);
  });

  it("keeps the last 168 hours, and names no period, when none is asked for", () => {
    const answer = overview(AROUND_THE_EDGES, NOW, { timeZone: SEOUL });
    expect(answer).not.toHaveProperty("period");
    expect(answer.usage.lines!.added).toBe(16 + 32 + 64 + 128);
    expect(answer.dayList!.days).toHaveLength(8);
  });

  it("takes the dates of UTC without a zone", () => {
    const { period, dayList } = overview([], NOW, { period: "calendar" });
    expect(period!.start).toBe("2026-07-30T00:00:00.000Z");
    expect(dayList!.timeZone).toBe("UTC");
    expect(dayList!.days).toHaveLength(7);
  });

  it("charges a running total to the period it grew in, and to neither between them", () => {
    const codex = [
      start("codex", "2026-07-20T00:00:00.000Z", ATLAS, "codex"),
      snapshot("codex", "c1", "2026-07-22T10:00:00.000Z", MILLION),
      snapshot("codex", "c2", "2026-07-29T02:00:00.000Z", 3 * MILLION),
      snapshot("codex", "c3", "2026-07-29T10:00:00.000Z", 7 * MILLION),
      snapshot("codex", "c4", "2026-08-04T10:00:00.000Z", 15 * MILLION),
    ];
    const { usage } = overview(codex, NOW, { timeZone: SEOUL, period: "calendar" });
    const { current, previous } = usage.cost.delta!;
    expect(current! / previous!).toBeCloseTo(4);
  });
});

describe("the period of whole dates", () => {
  it("never compares a period with a part of itself, where the earlier dates had an hour less", () => {
    // New York: March 8 has 23 hours. By 23:30 of the seventh date 167.5 hours have passed.
    const { start: from, prior } = calendarPeriod(
      Date.parse("2026-03-21T03:30:00.000Z"),
      7,
      "America/New_York",
    );
    expect(from).toBe("2026-03-14T04:00:00.000Z");
    expect(prior).toEqual({ start: "2026-03-07T05:00:00.000Z", end: from });
  });

  it("lasts as long as this one so far, across a date of 25 hours", () => {
    const { start: from, prior } = calendarPeriod(
      Date.parse("2026-11-03T12:00:00.000Z"),
      7,
      "America/New_York",
    );
    expect(from).toBe("2026-10-28T04:00:00.000Z");
    expect(prior).toEqual({ start: "2026-10-21T04:00:00.000Z", end: "2026-10-27T12:00:00.000Z" });
  });

  it("finds the first of the earlier dates across a date of 25 hours, late in the day", () => {
    // 23:30 in New York on November 13. The first of 14 dates is October 31.
    const { prior } = calendarPeriod(Date.parse("2026-11-14T04:30:00.000Z"), 7, "America/New_York");
    expect(prior.start).toBe("2026-10-31T04:00:00.000Z");
  });

  it("begins at one o'clock where midnight does not exist", () => {
    // Havana: March 8 begins at 01:00, which is 05:00 UTC.
    expect(calendarPeriod(Date.parse("2026-03-14T12:00:00.000Z"), 7, "America/Havana").start).toBe(
      "2026-03-08T05:00:00.000Z",
    );
  });
});

describe("GET /overview?period=", () => {
  async function plane(events: SessionEvent[]) {
    const directory = recorded(events);
    const server = createLocalPlaneServer({ directory });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    return (query: string) => fetch(`http://127.0.0.1:${address.port}/overview?days=7${query}`);
  }

  it.each(["", "rolling", "Calendar"])("refuses %j", async (name) => {
    const response = await (await plane([]))(`&period=${name}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "period must be calendar, or left out for the last days by the hour",
    });
  });

  it("answers for whole dates and for hours side by side, each from its own copy", async () => {
    const get = await plane([]);
    const read = async (query: string) =>
      (await (await get(query)).json()) as WithDayList<OverviewSnapshot>;
    expect(await read("")).not.toHaveProperty("period");
    const dates = await read("&period=calendar&timeZone=Asia/Seoul");
    expect(dates.period!.kind).toBe("calendar");
    expect(dates.dayList!.days).toHaveLength(7);
    expect(await read("&timeZone=Asia/Seoul")).not.toHaveProperty("period");
    expect((await read("&period=calendar")).dayList!.timeZone).toBe("UTC");
  });
});
