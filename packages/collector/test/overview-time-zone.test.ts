/**
 * The days of the overview and of the assistant in the zone that a request names.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatResponse, OverviewSnapshot, SessionEvent, WithDayList } from "@seorak/types";
import { createCliChatAdapters, runCliAsk } from "../src/cli-tools/chat.ts";
import { computerZone } from "../src/computer-zone.ts";
import { planAndSynthesizeLocalChat } from "../src/local-chat.ts";
import { createLocalPlaneServer } from "../src/local-plane.ts";
import { buildLocalOverview } from "../src/local-projection.ts";
import { runProjectionJob } from "../src/local-projection-worker.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { localSettingsPath } from "../src/paths.ts";
import { call, newId, oldId, snapshot, start, unreadId } from "./support/usage-events.ts";

const ATLAS = "a".repeat(64);
const HARBOR = "b".repeat(64);
const MILLION = 1_000_000;

const directories: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function recorded(events: SessionEvent[]): string {
  const directory = mkdtempSync(join(tmpdir(), "seorak-time-zone-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  return directory;
}

const named = (sessionId: string, at: string, repoLabel: string, agent = "claude-code") =>
  start(sessionId, at, repoLabel === "atlas" ? ATLAS : HARBOR, agent, { repoLabel });

function overview(events: SessionEvent[], now: string, timeZone?: string) {
  return buildLocalOverview({
    directory: recorded(events),
    nowMs: Date.parse(now),
    rangeDays: 7,
    ...(timeZone === undefined ? {} : { timeZone }),
  });
}

/** Half an hour before and after 18:30 UTC, which is midnight in India. */
const AROUND_MIDNIGHT = [
  named("evening", "2026-08-03T18:00:00.000Z", "atlas"),
  call("evening", newId(1), "2026-08-03T18:29:59.999Z", MILLION, { linesAdded: 3, linesRemoved: 1 }),
  call("evening", newId(2), "2026-08-03T18:30:00.000Z", 2 * MILLION, { linesAdded: 5, linesRemoved: 0 }),
  named("codex", "2026-08-03T18:40:00.000Z", "harbor", "codex"),
  snapshot("codex", "codex-1", "2026-08-03T18:20:00.000Z", MILLION),
  snapshot("codex", "codex-2", "2026-08-03T18:45:00.000Z", 5 * MILLION),
];
const NOW = "2026-08-05T12:00:00.000Z";

describe("the overview in a time zone", () => {
  it("cuts the days at midnight there, for everything, each project and each agent", () => {
    const { usage, tools, performance } = overview(AROUND_MIDNIGHT, NOW, "Asia/Calcutta");
    const days = (points: OverviewSnapshot["usage"]["dailyTrends"]) =>
      points.filter(({ sessions, tokensTotal }) => sessions > 0 || tokensTotal)
        .map(({ day, sessions, tokensTotal, costUsd }) => [day, sessions, tokensTotal, costUsd]);

    expect(days(usage.dailyTrends)).toEqual([
      ["2026-08-03", 1, 2 * MILLION, 10],
      ["2026-08-04", 1, 6 * MILLION, 30],
    ]);
    const project = (label: string) => usage.projects.find(({ project }) => project === label)!;
    expect(days(project("atlas").dailyTrends)).toEqual([
      ["2026-08-03", 1, MILLION, 5],
      ["2026-08-04", 0, 2 * MILLION, 10],
    ]);
    expect(tools.agentDaily).toEqual([
      { agent: "claude-code", day: "2026-08-03", sessions: 1, lines: { added: 3, removed: 1 }, tokensTotal: MILLION },
      { agent: "codex", day: "2026-08-03", sessions: 0, lines: null, tokensTotal: MILLION },
      { agent: "claude-code", day: "2026-08-04", sessions: 0, lines: { added: 5, removed: 0 }, tokensTotal: 2 * MILLION },
      { agent: "codex", day: "2026-08-04", sessions: 1, lines: null, tokensTotal: 4 * MILLION },
    ]);
    expect(performance.exploration.daily.map(({ day, editCalls }) => [day, editCalls])).toEqual([
      ["2026-08-03", 1],
      ["2026-08-04", 1],
    ]);
  });

  it("cuts every other series there: ends, reads, and the days without a figure", () => {
    const at = "2026-08-03T18:45:00.000Z";
    const events = (marks: SessionEvent[]) => [
      named("s", "2026-08-03T10:00:00.000Z", "atlas"),
      call("s", newId(1), "2026-08-03T10:10:00.000Z", MILLION),
      ...marks,
    ];
    const read = overview(events([
      call("s", newId(2), at, 0, { toolName: "Read" }),
      { kind: "session.end", eventId: "end", sessionId: "s", at, reason: "clear" },
    ]), NOW, "Asia/Calcutta");
    expect(read.outcomes.endReasonsByDay.map(({ day }) => day)).toEqual(["2026-08-04"]);
    expect(read.performance.exploration.daily.find(({ day }) => day === "2026-08-04")).toMatchObject({ readCalls: 1 });

    for (const mark of [
      [call("s", unreadId(3), at, 0, { models: undefined })],
      [call("s", oldId(4), at, MILLION)],
      [named("g", at, "atlas", "gemini-cli"), snapshot("g", oldId(5), at, MILLION)],
    ]) {
      const { usage } = overview(events(mark), NOW, "Asia/Calcutta");
      for (const trends of [usage.dailyTrends, usage.projects[0]!.dailyTrends]) {
        const point = (day: string) => trends.find((point) => point.day === day);
        expect(point("2026-08-03")).toMatchObject({ tokensTotal: MILLION });
        expect(point("2026-08-04")).toBeDefined();
        expect(point("2026-08-04")).not.toHaveProperty("tokensTotal");
      }
    }
  });

  it("is cut in the zone on the thread too, where no history is kept open", () => {
    const answer = runProjectionJob({
      kind: "overview",
      directory: recorded([]),
      nowMs: Date.parse(NOW),
      rangeDays: 7,
      archivedRepoIds: [],
      merges: { byRepo: {} },
      timeZone: "Asia/Seoul",
      isCalendar: true,
    });
    expect(answer).toHaveProperty("dayList.timeZone", "Asia/Seoul");
    expect(answer).toHaveProperty("period.kind", "calendar");
  });

  it("lists every day it touches with its start, quiet ones too", () => {
    expect(overview(AROUND_MIDNIGHT, NOW, "Asia/Calcutta").dayList).toEqual({
      timeZone: "Asia/Calcutta",
      days: ["07-29", "07-30", "07-31", "08-01", "08-02", "08-03", "08-04", "08-05"].map((day) => ({
        day: `2026-${day}`,
        start: new Date(Date.parse(`2026-${day}T00:00:00+05:30`)).toISOString(),
      })),
    });
  });

  it("starts a day at one o'clock where midnight does not exist", () => {
    const { dayList } = overview([], "2026-03-10T12:00:00.000Z", "America/Havana");
    expect(dayList?.days.slice(-3)).toEqual([
      { day: "2026-03-08", start: "2026-03-08T05:00:00.000Z" },
      { day: "2026-03-09", start: "2026-03-09T04:00:00.000Z" },
      { day: "2026-03-10", start: "2026-03-10T04:00:00.000Z" },
    ]);
  });

  it("changes nothing but the days: the sums of the period stay as they are", () => {
    const withDays = overview(AROUND_MIDNIGHT, NOW, "Asia/Calcutta");
    const without = overview(AROUND_MIDNIGHT, NOW);
    expect(without).not.toHaveProperty("dayList");
    const rest = ({ dayList: _, ...answer }: WithDayList<OverviewSnapshot>) =>
      JSON.parse(JSON.stringify(answer, (key, value) =>
        ["dailyTrends", "agentDaily", "daily"].includes(key) ? undefined : value));
    expect(rest(withDays)).toEqual(rest(without));
  });

  it("cuts the days of UTC at the same instants as without a zone", () => {
    const { dayList, ...inUtc } = overview(AROUND_MIDNIGHT, NOW, "UTC");
    expect(inUtc).toEqual(overview(AROUND_MIDNIGHT, NOW));
    expect(dayList?.days.at(-1)).toEqual({ day: "2026-08-05", start: "2026-08-05T00:00:00.000Z" });
  });
});

async function listen(directory: string): Promise<string> {
  const server = createLocalPlaneServer({ directory, assetsDirectory: null });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
}

describe("GET /overview?timeZone=", () => {
  const read = async (base: string, query: string) => {
    const res = await fetch(`${base}/overview?days=7${query}`);
    return { status: res.status, body: (await res.json()) as WithDayList<OverviewSnapshot> & { error?: string } };
  };

  it.each(["", "Mars/Olympus", "+05:30", "%2B05:30", "-08", "UTC%00"])("refuses %j", async (name) => {
    const { status, body } = await read(await listen(recorded([])), `&timeZone=${name}`);
    expect(status).toBe(400);
    expect(body).toEqual({ error: "timeZone must be the name of a time zone, such as Asia/Seoul" });
  });

  it("answers in the zone, by any name of it, and in UTC without one", async () => {
    const base = await listen(recorded([]));
    const [india, calcutta, none] = await Promise.all([
      read(base, "&timeZone=Asia/Kolkata"),
      read(base, "&timeZone=asia/calcutta"),
      read(base, ""),
    ]);
    expect(india.body.dayList?.timeZone).toBe("Asia/Calcutta");
    expect(india.body.dayList).toEqual(calcutta.body.dayList);
    expect(none.status).toBe(200);
    expect(none.body).not.toHaveProperty("dayList");
  });

  it("never answers in one zone from the copy of another with the same midnight", async () => {
    const base = await listen(recorded([]));
    for (const timeZone of ["Asia/Seoul", "Asia/Tokyo"]) {
      expect((await read(base, `&timeZone=${timeZone}`)).body.dayList?.timeZone).toBe(timeZone);
    }
  });

  it("lists the new day right after a midnight, when nothing was recorded", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-08-05T14:59:50.000Z") });
    const base = await listen(recorded([named("s", "2026-08-05T10:00:00.000Z", "atlas")]));
    const lastDay = async (query: string) => {
      const { body } = await read(base, query);
      return [body.generatedAt, body.dayList?.days.at(-1)?.day];
    };
    expect(await lastDay("&timeZone=Asia/Seoul")).toEqual(["2026-08-05T14:59:50.000Z", "2026-08-05"]);
    const before = await lastDay("");
    vi.setSystemTime("2026-08-05T15:00:05.000Z");
    expect(await lastDay("&timeZone=Asia/Seoul")).toEqual(["2026-08-05T15:00:05.000Z", "2026-08-06"]);
    // Midnight in Seoul is nothing to an answer in UTC, which is still kept.
    expect(await lastDay("")).toEqual(before);
  });
});

/** Seoul's 6 August began at 15:00 UTC on the 5th. */
const EVENING = "2026-08-05T20:00:00.000Z";
const SEOUL = [
  named("yesterday-run", "2026-08-05T14:00:00.000Z", "atlas"),
  call("yesterday-run", newId(1), "2026-08-05T14:10:00.000Z", MILLION),
  named("today-run", "2026-08-05T16:00:00.000Z", "harbor"),
  call("today-run", newId(2), "2026-08-05T16:10:00.000Z", 2 * MILLION),
];

describe("the assistant in a time zone", () => {
  const ask = async (message: string, timeZone?: string, events = SEOUL) => {
    const directory = recorded(events);
    const nowMs = Date.parse(EVENING);
    const { content } = await planAndSynthesizeLocalChat(
      {
        message,
        context: { surface: "terminal", rangeDays: 7, ...(timeZone === undefined ? {} : { timeZone }) },
      },
      { directory, nowMs, adapters: createCliChatAdapters({ directory, nowMs }) },
    );
    return content;
  };

  it.each([
    ["What did I spend today?", undefined, "Estimated spend today (UTC) is $15.00"],
    ["What did I spend today?", "Asia/Seoul", "Estimated spend today (Asia/Seoul) is $10.00"],
    ["What did I spend yesterday?", "Asia/Seoul", "Estimated spend yesterday (Asia/Seoul) is $5.00"],
    ["What did I spend today?", "Asia/Kolkata", "No measured spend recorded today (Asia/Kolkata) yet."],
    ["What did atlas cost today?", "Asia/Seoul", "Nothing is recorded for atlas today (Asia/Seoul)."],
    ["What did atlas cost yesterday?", "Asia/Seoul", "atlas yesterday (Asia/Seoul): 1 session started, estimated spend $5.00."],
    ["What happened in my last session yesterday?", "Asia/Seoul", "atlas"],
    ["Compare today with yesterday", "Asia/Seoul", "Today (Asia/Seoul): estimated spend $10.00, 1 session started. Yesterday (Asia/Seoul): estimated spend $5.00, 1 session started."],
  ])("%s in %s", async (question, timeZone, answer) => {
    expect(await ask(question, timeZone)).toContain(answer);
  });

  it("takes the day before a short one from the start of the day, not from 24 hours ago", async () => {
    // Half past midnight on 9 March, when 8 March had 23 hours: 24 hours ago is 7 March.
    const directory = recorded([
      named("eighth", "2026-03-08T12:00:00.000Z", "atlas"),
      call("eighth", newId(1), "2026-03-08T12:10:00.000Z", MILLION),
    ]);
    const nowMs = Date.parse("2026-03-09T04:30:00.000Z");
    const { content } = await planAndSynthesizeLocalChat(
      { message: "What did I spend yesterday?", context: { surface: "terminal", rangeDays: 7, timeZone: "America/New_York" } },
      { directory, nowMs, adapters: createCliChatAdapters({ directory, nowMs }) },
    );
    expect(content).toContain("Estimated spend yesterday (America/New_York) is $5.00");
  });

  it("names old usage by the clock of the zone, on the days there that it can be missing from", async () => {
    const old = [
      named("old", "2026-08-05T14:00:00.000Z", "atlas"),
      call("old", oldId(1), "2026-08-05T14:30:00.000Z", 9 * MILLION),
      ...SEOUL.slice(2),
    ];
    expect(await ask("What did I spend today?", "Asia/Seoul", old)).not.toContain("older version");
    expect(await ask("What did I spend yesterday?", "Asia/Seoul", old)).toContain(
      "Some Claude Code usage up to Aug 5, 2026, 23:30 was counted by an older version",
    );
  });

  it("looks for old usage on the day there, also where that is another date than in UTC", async () => {
    // Two in the morning of 6 August in Seoul.
    const old = [...SEOUL, call("today-run", oldId(1), "2026-08-05T17:00:00.000Z", 9 * MILLION)];
    expect(await ask("What did I spend today?", "Asia/Seoul", old)).toContain("older version");
    expect(await ask("What happened in my last session?", "Asia/Seoul", old)).toContain("Aug 6, 2026, 02:00");
  });

  it.each([
    ["How many sessions today?", "today (Asia/Seoul)"],
    ["What happened in my last session yesterday?", "yesterday (Asia/Seoul)"],
    ["What did I spend this morning?", "today (Asia/Seoul)"],
    ["Compare this week with last week", "The record begins on 2026-08-06"],
  ])("speaks of the zone in the answer to %j", async (question, said) => {
    const events = /^Compare|yesterday/.test(question) ? SEOUL.slice(2) : SEOUL;
    expect((await ask(question, "Asia/Seoul", events)).toLowerCase()).toContain(said.toLowerCase());
  });

  it("names the address that gives the same days as its source", async () => {
    const directory = recorded(SEOUL);
    const nowMs = Date.parse(EVENING);
    const sources = async (zone: { timeZone?: string }) =>
      (await planAndSynthesizeLocalChat(
        { message: "What did I spend today?", context: { surface: "terminal", rangeDays: 7, ...zone } },
        { directory, nowMs, adapters: createCliChatAdapters({ directory, nowMs }) },
      )).groundedSources;
    expect(await sources({ timeZone: "Asia/Seoul" })).toContain("/overview?days=7&timeZone=Asia/Seoul");
    expect(await sources({})).toContain("/overview?days=7");
  });

  it("goes on in the zone after a question about today", async () => {
    const directory = recorded(SEOUL);
    const nowMs = Date.parse(EVENING);
    const { content } = await planAndSynthesizeLocalChat(
      {
        message: "and yesterday?",
        history: [
          { role: "user", content: "What did I spend today?" },
          { role: "assistant", content: "Estimated spend today (Asia/Seoul) is $10.00." },
        ],
        context: { surface: "terminal", rangeDays: 7, timeZone: "Asia/Seoul" },
      },
      { directory, nowMs, adapters: createCliChatAdapters({ directory, nowMs }) },
    );
    expect(content).toContain("Estimated spend yesterday (Asia/Seoul) is $5.00");
  });
});

describe("POST /chat with a time zone", () => {
  const post = async (base: string, context: object) => {
    const res = await fetch(`${base}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "What did I spend today?", context: { surface: "web", ...context } }),
    });
    return { status: res.status, body: (await res.json()) as ChatResponse & { error?: string } };
  };

  it("answers for the day there, and in UTC without one", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(EVENING) });
    const base = await listen(recorded(SEOUL));
    expect((await post(base, { timeZone: "Asia/Seoul" })).body.message.content).toContain("today (Asia/Seoul) is $10.00");
    for (const none of [{}, { timeZone: null }]) {
      expect((await post(base, none)).body.message.content).toContain("today (UTC) is $15.00");
    }
  });

  it.each(["", "+09:00", "Mars/Olympus", 9])("refuses %j", async (timeZone) => {
    const { status, body } = await post(await listen(recorded([])), { timeZone });
    expect(status).toBe(400);
    expect(body.error).toContain("name of a time zone");
  });
});

describe("the zone of the computer", () => {
  it("is what seorak ask means by today", async () => {
    vi.stubEnv("TZ", "Asia/Seoul");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(EVENING) });
    const directory = recorded(SEOUL);
    vi.stubEnv("SEORAK_DIR", directory);
    vi.stubEnv("SEORAK_CONTROL_DIR", directory);
    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line = "") => void printed.push(String(line)));
    expect(await runCliAsk(["What did I spend today?"], { all: true, deterministic: true })).toBe(0);
    expect(printed.join("\n")).toContain("Estimated spend today (Asia/Seoul) is $10.00");
  });

  it.each([
    ["America/New_York", "America/New_York", "$15.00"],
    // A name that this runtime does not know, which only a hand can have written.
    ["Mars/Olympus", "Asia/Seoul", "$10.00"],
  ])("gives way to a chosen zone: %s", async (timeZone, said, spend) => {
    vi.stubEnv("TZ", "Asia/Seoul");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(EVENING) });
    const directory = recorded(SEOUL);
    vi.stubEnv("SEORAK_DIR", directory);
    vi.stubEnv("SEORAK_CONTROL_DIR", directory);
    writeFileSync(localSettingsPath(directory), JSON.stringify({ calendar: { timeZone } }));
    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line = "") => void printed.push(String(line)));
    expect(await runCliAsk(["What did I spend today?"], { all: true, deterministic: true })).toBe(0);
    expect(printed.join("\n")).toContain(`Estimated spend today (${said}) is ${spend}`);
  });

  it.each([
    ["Asia/Seoul", { timeZone: "Asia/Seoul" }],
    ["UTC-5", {}],
    ["", {}],
    ["Mars/Olympus", {}],
  ])("with TZ=%s", (value, zone) => {
    vi.stubEnv("TZ", value);
    expect(computerZone()).toEqual(zone);
  });
});
