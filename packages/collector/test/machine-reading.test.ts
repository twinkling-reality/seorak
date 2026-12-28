import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MACHINE_OVERVIEW_LIMITS,
  emptyMachineReading,
  type MachineCommandEvent,
  type MachineLoadEvent,
  type SessionEvent,
} from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import {
  MachineWindowAccumulator,
  newestMachineEvents,
} from "../src/local-machine-projection.ts";
import { buildLocalMachineReading } from "../src/local-machine-store.ts";
import { buildLocalOverview } from "../src/local-projection.ts";
import { parseStoredEvent as parseStored } from "../src/local-projection/shared.ts";
import { NO_USAGE_SHOWN } from "../src/usage-counting.ts";
import { appendLocalEvent, appendLocalEvents, openLocalHistory } from "../src/local-store.ts";

const parseStoredEvent = (payload: unknown) => parseStored(payload, NO_USAGE_SHOWN);

const REPO_A = "a".repeat(64);

function load(
  deviceId: string,
  bucket: string,
  at: string,
  overrides: Partial<MachineLoadEvent> = {},
): MachineLoadEvent {
  return {
    kind: "machine.load",
    eventId: `${deviceId}-${at}`,
    sessionId: `machine:${deviceId}`,
    at,
    deviceId,
    bucket,
    hardware: {
      chip: "Apple M5 Max",
      physicalCores: 18,
      logicalCores: 18,
      memoryBytes: 64 * 1024 ** 3,
      platform: "darwin",
      arch: "arm64",
    },
    latestLoad1m: 20,
    latestSwapUsedBytes: null,
    observedSeconds: 3_600,
    saturatedSeconds: 1_200,
    peakLoad1m: 68,
    peakAt: at,
    peakSwapBytes: null,
    unattributedCoreSeconds: 100,
    byProject: [],
    byAgent: [],
    saturationWindows: [],
    ...overrides,
  };
}

function command(
  id: string,
  startedAt: string,
  overrides: Partial<MachineCommandEvent> = {},
): MachineCommandEvent {
  return {
    kind: "machine.command",
    eventId: `cmd-${id}`,
    sessionId: "machine:dev-a",
    at: startedAt,
    deviceId: "dev-a",
    commandRunId: id,
    command: "node",
    startedAt,
    endedAt: startedAt,
    durationSeconds: 60,
    avgCores: 1,
    peakCores: 1,
    peakMemoryBytes: null,
    cpuCores: 18,
    load1mAtStart: null,
    startedIntoFullMachine: false,
    ranDuringSaturation: false,
    repoId: null,
    repoLabel: null,
    joinedSessionId: null,
    agent: null,
    ...overrides,
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("machine reading", () => {
  it("reads each computer against its own cores and never adds two computers' seconds together", () => {
    const acc = new MachineWindowAccumulator();
    acc.add(load("dev-a", "2026-11-14T02:00:00.000Z", "2026-11-14T02:59:00.000Z"));
    acc.add(
      load("dev-b", "2026-11-14T02:00:00.000Z", "2026-11-14T03:10:00.000Z", {
        hardware: {
          chip: "Intel Xeon",
          physicalCores: 8,
          logicalCores: 16,
          memoryBytes: 32 * 1024 ** 3,
          platform: "linux",
          arch: "x64",
        },
        observedSeconds: 1_800,
        saturatedSeconds: 0,
        peakLoad1m: 4,
      }),
    );
    const reading = acc.build({
      sinceIso: "2026-11-14T00:00:00.000Z",
      untilIso: "2026-11-14T03:11:00.000Z",
      nowMs: Date.parse("2026-11-14T03:11:00.000Z"),
      projectLabels: new Map(),
    });
    expect(reading.machines.map((m) => m.deviceKey)).toEqual(["dev-b", "dev-a"]);
    expect(reading.machines[0]!.hardware).toEqual({
      chip: "Intel Xeon",
      physicalCores: 8,
      cpuCores: 16,
      memoryBytes: 32 * 1024 ** 3,
    });
    expect(reading.machines[0]!.saturation).toMatchObject({
      observedSeconds: 1_800,
      saturatedSeconds: 0,
      peakLoad1m: 4,
    });
    expect(reading.machines[1]!.saturation).toMatchObject({
      observedSeconds: 3_600,
      saturatedSeconds: 1_200,
      peakLoad1m: 68,
    });
    expect(reading.machines[1]!.hours).toEqual([
      {
        hour: "2026-11-14T02:00:00.000Z",
        cpuCores: 18,
        observedSeconds: 3_600,
        saturatedSeconds: 1_200,
        peakLoad1m: 68,
        peakSwapBytes: null,
      },
    ]);
    // Core time outside every repository has no denominator, so it covers both.
    expect(reading.unattributedCoreSeconds).toBe(200);
  });

  it("reads one night-long episode as one, across the hour it crossed", () => {
    const acc = new MachineWindowAccumulator();
    const window = (startedAt: string, endedAt: string, durationSeconds: number, peak: number) => ({
      startedAt,
      endedAt,
      durationSeconds,
      peakLoad1m: peak,
      avgLoad1m: peak / 2,
      peakSwapBytes: null,
      repoIds: [REPO_A],
      agents: [],
    });
    acc.add(
      load("dev-a", "2026-11-14T02:00:00.000Z", "2026-11-14T02:59:59.999Z", {
        saturatedSeconds: 600,
        saturationWindows: [
          window("2026-11-14T02:50:00.000Z", "2026-11-14T02:59:59.999Z", 600, 60),
          window("2026-11-14T02:10:00.000Z", "2026-11-14T02:12:00.000Z", 120, 30),
        ],
      }),
    );
    acc.add(
      load("dev-a", "2026-11-14T03:00:00.000Z", "2026-11-14T03:30:00.000Z", {
        observedSeconds: 1_800,
        saturatedSeconds: 300,
        saturationWindows: [
          window("2026-11-14T03:00:00.000Z", "2026-11-14T03:05:00.000Z", 300, 90),
        ],
      }),
    );
    const [machine] = acc.build({
      sinceIso: "2026-11-14T00:00:00.000Z",
      untilIso: "2026-11-14T04:00:00.000Z",
      nowMs: Date.parse("2026-11-14T04:00:00.000Z"),
      projectLabels: new Map(),
    }).machines;
    expect(machine!.windows.map((w) => [w.startedAt, w.endedAt, w.durationSeconds, w.peakLoad1m, w.cpuCores])).toEqual([
      ["2026-11-14T02:50:00.000Z", "2026-11-14T03:05:00.000Z", 900, 90, 18],
      ["2026-11-14T02:10:00.000Z", "2026-11-14T02:12:00.000Z", 120, 30, 18],
    ]);
    expect(machine!.windows[0]!.avgLoad1m).toBeCloseTo((30 * 600 + 45 * 300) / 900);
  });

  it("keeps the commands that ran while the machine was full when the list is capped", () => {
    const acc = new MachineWindowAccumulator();
    acc.add(load("dev-a", "2026-11-14T02:00:00.000Z", "2026-11-14T02:59:00.000Z"));
    const total = MACHINE_OVERVIEW_LIMITS.heavyCommands + 10;
    for (let i = 0; i < total; i += 1) {
      const minute = String(i % 60).padStart(2, "0");
      acc.add(
        command(`run-${i}`, `2026-11-14T0${i < 60 ? 3 : 4}:${minute}:00.000Z`, {
          // The oldest one ran during saturation and must survive the cap.
          ranDuringSaturation: i === 0,
        }),
      );
    }
    const reading = acc.build({
      sinceIso: "2026-11-14T00:00:00.000Z",
      untilIso: "2026-11-14T05:00:00.000Z",
      nowMs: Date.parse("2026-11-14T05:00:00.000Z"),
      projectLabels: new Map(),
    });
    expect(reading.heavyCommands).toHaveLength(MACHINE_OVERVIEW_LIMITS.heavyCommands);
    expect(reading.heavyCommands.some((c) => c.commandRunId === "run-0")).toBe(true);
    const starts = reading.heavyCommands.map((c) => c.startedAt);
    expect(starts).toEqual([...starts].sort().reverse());
  });

  it("answers an arbitrary window such as last night, and is honest-empty outside it", () => {
    const dir = mkdtempSync(join(tmpdir(), "seorak-machine-reading-"));
    tempDirs.push(dir);
    const nowMs = Date.parse("2026-11-14T09:00:00.000Z");
    appendLocalEvent(
      load("dev-a", "2026-11-14T02:00:00.000Z", "2026-11-14T02:59:59.999Z", {
        byProject: [
          {
            repoId: REPO_A,
            repoLabel: "seorak",
            loggedCoreSeconds: 9_000,
            unloggedCoreSeconds: 3_000,
            peakCores: 12,
            peakMemoryBytes: null,
            saturatedSeconds: 1_200,
          },
        ],
        saturationWindows: [
          {
            startedAt: "2026-11-14T02:10:00.000Z",
            endedAt: "2026-11-14T02:30:00.000Z",
            durationSeconds: 1_200,
            peakLoad1m: 68,
            avgLoad1m: 50,
            peakSwapBytes: null,
            repoIds: [REPO_A],
            agents: ["claude-code"],
          },
        ],
      }),
      dir,
      nowMs,
    );
    appendLocalEvent(
      command("suite", "2026-11-14T02:12:00.000Z", {
        command: "python:unittest",
        avgCores: 8,
        peakCores: 9,
        durationSeconds: 1_200,
        ranDuringSaturation: true,
        repoId: REPO_A,
        repoLabel: "seorak",
      }),
      dir,
      nowMs,
    );

    const night = buildLocalMachineReading({
      directory: dir,
      since: "2026-11-13T22:00:00.000Z",
      until: "2026-11-14T08:00:00.000Z",
      nowMs,
    });
    expect(night.machines[0]!.windows.map((w) => [w.startedAt, w.repoIds])).toEqual([
      ["2026-11-14T02:10:00.000Z", [REPO_A]],
    ]);
    expect(night.byProject[0]).toMatchObject({
      repoId: REPO_A,
      project: "seorak",
      loggedCoreSeconds: 9_000,
      unloggedCoreSeconds: 3_000,
      heavyCommandCount: 1,
    });
    expect(night.heavyCommands.map((c) => c.command)).toEqual(["python:unittest"]);

    expect(
      buildLocalMachineReading({
        directory: dir,
        since: "2026-11-14T08:00:00.000Z",
        until: "2026-11-14T09:00:00.000Z",
        nowMs,
      }),
    ).toEqual(emptyMachineReading());
  });
});

const SINCE = "2026-11-14T00:00:00.000Z";
const UNTIL = "2026-11-14T04:00:00.000Z";
const HOUR_2 = "2026-11-14T02:00:00.000Z";
const HOUR_3 = "2026-11-14T03:00:00.000Z";

/** The parser of the arbitrary-window reading, which validates every field. */
function parseStrictly(payload: unknown): SessionEvent | null {
  try {
    return parseSessionEvent(JSON.parse(String(payload)));
  } catch {
    return null;
  }
}

/** One project slice, so that a reading shows which snapshot it came from. */
function slice(loggedCoreSeconds: number, repoLabel = "seorak"): Partial<MachineLoadEvent> {
  return {
    byProject: [
      {
        repoId: REPO_A,
        repoLabel,
        loggedCoreSeconds,
        unloggedCoreSeconds: 0,
        peakCores: 1,
        peakMemoryBytes: null,
        saturatedSeconds: 0,
      },
    ],
  };
}

function text(event: MachineLoadEvent | MachineCommandEvent): string {
  return JSON.stringify(event);
}

function reduce(events: Iterable<SessionEvent | null>) {
  const acc = new MachineWindowAccumulator();
  for (const event of events) {
    if (event?.kind === "machine.load" || event?.kind === "machine.command") acc.add(event);
  }
  return acc.build({
    sinceIso: SINCE,
    untilIso: UNTIL,
    nowMs: Date.parse(UNTIL),
    projectLabels: new Map(),
  });
}

function readRows(payloads: readonly string[], parse: (payload: unknown) => SessionEvent | null) {
  let parses = 0;
  const events = newestMachineEvents(
    () => payloads.map((payload_json) => ({ payload_json })),
    (payload) => {
      parses += 1;
      return parse(payload);
    },
    UNTIL,
  );
  return { reading: reduce(events), parses };
}

describe("superseded load rows", () => {
  const older = text(load("dev-a", HOUR_2, "2026-11-14T02:10:00.000Z", slice(10)));
  const newer = load("dev-a", HOUR_2, "2026-11-14T02:20:00.000Z", slice(20));
  const { kind, eventId, sessionId, at, deviceId, bucket, ...rest } = newer;
  const newerText = text(newer);

  it("parses one row for each hour of each computer, and every command", () => {
    const rows: string[] = [];
    for (const device of ["dev-a", "dev-b"]) {
      for (const hour of [HOUR_2, HOUR_3]) {
        for (let minute = 0; minute < 60; minute += 2) {
          const sentAt = new Date(Date.parse(hour) + minute * 60_000 + 59_000).toISOString();
          rows.push(text(load(device, hour, sentAt, slice(minute))));
        }
      }
    }
    rows.push(text(command("run", "2026-11-14T02:30:00.000Z")));

    const { reading, parses } = readRows(rows, parseStoredEvent);
    expect(parses).toBe(5);
    expect(reading).toEqual(reduce(rows.map(parseStoredEvent)));
    expect(reading.byProject[0]!.loggedCoreSeconds).toBe(4 * 58);
  });

  it.each([
    {
      reader: "the overview",
      read: (directory: string) =>
        buildLocalOverview({
          directory,
          rangeDays: 7,
          nowMs: Date.parse(UNTIL),
          neverRepoIds: new Set(),
        }).machine,
    },
    {
      reader: "the arbitrary-window reading",
      read: (directory: string) =>
        buildLocalMachineReading({
          directory,
          since: SINCE,
          until: UNTIL,
          nowMs: Date.parse(UNTIL),
        }),
    },
  ])("parses one row for each stored hour in $reader", ({ read }) => {
    const dir = mkdtempSync(join(tmpdir(), "seorak-machine-reading-"));
    tempDirs.push(dir);
    appendLocalEvents(
      [HOUR_2, HOUR_3].flatMap((hour) =>
        [10, 20, 30].map((minute) => {
          const sentAt = new Date(Date.parse(hour) + minute * 60_000).toISOString();
          return load("dev-a", hour, sentAt, slice(minute));
        }),
      ),
      dir,
      Date.parse(UNTIL),
    );
    // Feeding the fold every row gives the same answer, so only the parses tell.
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(read(dir).byProject[0]!.loggedCoreSeconds).toBe(60);
      const loads = parse.mock.calls.filter(([row]) => row.startsWith('{"kind":"machine.load"'));
      expect(loads).toHaveLength(2);
    } finally {
      parse.mockRestore();
    }
  });

  // Rows whose text could mislead a reader that stops before the end of it. The
  // answer has to be the one that parsing every row gives, for both parsers.
  const REPEATED_AT = '"at":"2026-11-14T02:05:00.000Z"';
  const { at: _at, eventId: _id, sessionId: _session, deviceId: _device, ...commandFields } =
    command("inside-a-load-row", "2026-11-14T02:10:00.000Z");
  const ODD_ROWS: Record<string, string[]> = {
    "a row with its keys in another order": [
      older,
      JSON.stringify({ ...rest, bucket, deviceId, at, sessionId, eventId, kind }),
    ],
    "a row stored with whitespace": [older, JSON.stringify(newer, null, 2)],
    "a time repeated later in the row": [older, newerText.replace(/\}$/, `,${REPEATED_AT}}`)],
    "an older row whose repeated time is the newest": [
      older.replace(/\}$/, ',"at":"2026-11-14T02:50:00.000Z"}'),
      newerText,
    ],
    "a time repeated under an escaped key": [
      older,
      newerText.replace(/\}$/, `,${REPEATED_AT.replace("at", "\\u0061t")}}`),
    ],
    "an hour repeated later in the row": [
      older,
      newerText.replace(/\}$/, `,"bucket":"${HOUR_3}"}`),
    ],
    "a computer repeated later in the row": [
      older,
      newerText.replace(/\}$/, ',"deviceId":"dev-z"}'),
    ],
    "a repeated event id that settles one instant sent twice": [
      text({ ...newer, eventId: "b", ...slice(2) }),
      text({ ...newer, eventId: "a", ...slice(1) }).replace(/\}$/, ',"eventId":"c"}'),
    ],
    "an older row whose repeated kind makes it a command": [
      older.replace(/\}$/, `,${JSON.stringify(commandFields).slice(1)}`),
      newerText,
    ],
    "a device named inside another field": [
      older,
      newerText.replace('"chip":', '"deviceId":"dev-z","bucket":"2026-11-14T01:00:00.000Z","chip":'),
    ],
    "a label that reads like the row's own fields": [
      older,
      text({ ...newer, ...slice(20, `","deviceId":"dev-z","bucket":"${HOUR_3}`) }),
    ],
    "labels outside ASCII": [
      older,
      text({ ...newer, ...slice(20, "caf\u00e9 \u6771\u4eac \u{1f3d4}\u2028\u0007") }),
    ],
    "a computer named outside ASCII": [
      text(load("m\u00fcnchen \u6771", HOUR_2, "2026-11-14T02:10:00.000Z", slice(10))),
      text(load("m\u00fcnchen \u6771", HOUR_2, "2026-11-14T02:20:00.000Z", slice(20))),
    ],
    "a computer whose name needs escaping": [
      text(load('the "big" one', HOUR_2, "2026-11-14T02:10:00.000Z", slice(10))),
      text(load('the "big" one', HOUR_2, "2026-11-14T02:20:00.000Z", slice(20))),
    ],
    "one instant sent twice, the higher event id last": [
      text({ ...newer, eventId: "a", ...slice(1) }),
      text({ ...newer, eventId: "b", ...slice(2) }),
    ],
    "one instant sent twice, the higher event id first": [
      text({ ...newer, eventId: "b", ...slice(2) }),
      text({ ...newer, eventId: "a", ...slice(1) }),
    ],
    "the newer row stored first": [newerText, older],
    "a row sent after the window closed": [
      older,
      text({ ...newer, eventId: "late", at: UNTIL, ...slice(99) }),
    ],
    "a time without fractions": [older, text({ ...newer, at: "2026-11-14T02:20:00Z" })],
    "an older time spelled east of UTC, which sorts last as text": [
      text({ ...newer, eventId: "east", at: "2026-11-14T02:40:00.000+00:30", ...slice(10) }),
      newerText,
    ],
    "the newest time spelled west of UTC, which sorts first as text": [
      newerText,
      text({ ...newer, eventId: "west", at: "2026-11-13T21:30:00.000-05:00", ...slice(30) }),
    ],
    "a time that is not a time": [older, text({ ...newer, at: "yesterday" })],
    "an empty event id": [older, text({ ...newer, eventId: "" })],
    "text that is not JSON": [older, newerText.slice(0, -1)],
    "a row that parses but breaks a rule": [older, text({ ...newer, saturatedSeconds: 3_601 })],
    "only rows that break a rule": [text({ ...newer, saturatedSeconds: 3_601 })],
    "a row that breaks a rule under a newer valid one": [
      text({ ...newer, eventId: "bad", at: "2026-11-14T02:15:00.000Z", saturatedSeconds: 3_601 }),
      newerText,
    ],
    "two computers tied on time and event id, one first seen in a row that breaks a rule": [
      text(load("dev-a", HOUR_2, "2026-11-14T02:10:00.000Z", { saturatedSeconds: 3_601 })),
      text(load("dev-b", HOUR_2, newer.at, { eventId: "same" })),
      text(load("dev-a", HOUR_2, newer.at, { eventId: "same" })),
    ],
  };
  const PARSERS = { stored: parseStoredEvent, strict: parseStrictly };
  it.each(
    Object.keys(ODD_ROWS).flatMap((name) =>
      (["stored", "strict"] as const).map((parser) => ({ name, parser })),
    ),
  )("reads $name as the $parser parser does", ({ name, parser }) => {
    const rows = [...ODD_ROWS[name]!, text(command("run", "2026-11-14T02:30:00.000Z"))];
    expect(readRows(rows, PARSERS[parser]).reading).toEqual(reduce(rows.map(PARSERS[parser])));
  });

  it("falls back to an hour's older valid row when the newest one is not valid", () => {
    const rows = ODD_ROWS["a row that parses but breaks a rule"]!;
    expect(readRows(rows, parseStrictly).reading.byProject[0]!.loggedCoreSeconds).toBe(10);
    const cut = ODD_ROWS["text that is not JSON"]!;
    expect(readRows(cut, parseStoredEvent).reading.byProject[0]!.loggedCoreSeconds).toBe(10);
  });

  it("keeps a stored hour when its newest row is not valid", () => {
    const dir = mkdtempSync(join(tmpdir(), "seorak-machine-reading-"));
    tempDirs.push(dir);
    // Straight into the table, because the append path refuses such a row.
    const store = (id: string, sentAt: string, payload: string): void => {
      const database = openLocalHistory(dir);
      try {
        database
          .prepare(
            `INSERT INTO local_event (event_id, session_id, kind, at, payload_json, captured_at)
             VALUES (?, 'machine:dev-a', 'machine.load', ?, ?, ?)`,
          )
          .run(id, sentAt, payload, UNTIL);
      } finally {
        database.close();
      }
    };
    const nowMs = Date.parse(UNTIL);
    const night = buildLocalMachineReading.bind(null, {
      directory: dir,
      since: SINCE,
      until: UNTIL,
      nowMs,
    });
    store("older", "2026-11-14T02:10:00.000Z", older);
    store("next-hour", HOUR_3, text(load("dev-a", HOUR_3, HOUR_3, slice(3))));

    // A row that belongs to no session is refused by both read paths.
    const { sessionId: _absent, ...unowned } = newer;
    store("unowned", newer.at, JSON.stringify(unowned));
    expect(night().byProject[0]!.loggedCoreSeconds).toBe(13);
    expect(
      buildLocalOverview({ directory: dir, rangeDays: 7, nowMs, neverRepoIds: new Set() }).machine
        .byProject[0]!.loggedCoreSeconds,
    ).toBe(13);

    // This one reads as the newest by its text, and only validation refuses it.
    store("broken", newer.at, text({ ...newer, eventId: "broken", saturatedSeconds: 3_601 }));
    expect(night().byProject[0]!.loggedCoreSeconds).toBe(13);
  });
});
