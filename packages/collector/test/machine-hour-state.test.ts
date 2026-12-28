import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  canonicalCompactSyncBatchJson,
  type MachineLoadEvent,
  type MachineReadingSnapshot,
  type SessionEvent,
  type SettingsDocument,
} from "@seorak/types";
import { observeCapacity } from "../src/capacity-observation.ts";
import { appendEvents } from "../src/append.ts";
import { buildCompactSyncBatch, renameCompactSyncBatch } from "../src/compact-sync/batch.ts";
import { exportLocalHistory } from "../src/local-dashboard.ts";
import {
  MAX_RETAINED_MACHINE_HOUR_STATES,
  MAX_UNSENT_MACHINE_HOURS,
  buildLocalMachineReading,
  readLocalMachineHourState,
  writeLocalMachineHourState,
} from "../src/local-machine-store.ts";
import { buildSelfHostedDataPlaneStatus } from "../src/local-plane/status.ts";
import { buildLocalOverview } from "../src/local-projection.ts";
import { readNewestMachineLoadOn } from "../src/local-readings/preflight-parts.ts";
import { openLocalHistory } from "../src/local-store.ts";
import {
  acknowledgeLocalSyncCandidate,
  buildLocalSyncCandidate,
  localHistoryFrom,
} from "../src/local-sync-store.ts";
import { MachineDaemonSampler } from "../src/machine-daemon.ts";
import { parsePsSnapshot, parsePsUcomm } from "../src/machine-observer.ts";
import { repoIdentityLedgerPath, resolveEventLogPathContext } from "../src/paths.ts";

const REPO = "a".repeat(64);
const CORES = 8;
const SETTINGS = {} as SettingsDocument;
const at = (time: string): number => Date.parse(`2026-11-17T${time}Z`);

let dir: string;
let load1m = 2;
let swapUsedBytes = 0;
let cpuSeconds = 0;
let clockMs = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seorak-machine-hour-"));
  load1m = 2;
  swapUsedBytes = 0;
  cpuSeconds = 0;
  writeFileSync(
    repoIdentityLedgerPath(),
    JSON.stringify({
      version: 2,
      entries: [
        { repoId: REPO, repoLabel: "seorak", rootKey: "1".repeat(64), origins: [], toplevels: ["/work/seorak"] },
      ],
    }),
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The `ps` spelling of how long a process that started at `fromMs` has run. */
function elapsedSince(fromMs: number): string {
  const seconds = Math.floor((clockMs - fromMs) / 1_000);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${Math.floor(seconds / 86_400)}-${two(Math.floor(seconds / 3_600) % 24)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
}

/** A daemon that just started: its first tick only sets the baseline. One process works in the
 *  repository at half a core, so every tick of 15 seconds adds 7.5 core-seconds. */
function startDaemon(): MachineDaemonSampler {
  return new MachineDaemonSampler({
    getDeviceId: async () => "dev-hour",
    observerDeps: {
      readHardware: () => ({
        chip: "Apple M4",
        physicalCores: CORES,
        logicalCores: CORES,
        memoryBytes: 16 * 1024 ** 3,
        platform: "darwin",
        arch: "arm64",
      }),
      sampleLoadAndSwap: () => ({
        load1m,
        load5m: load1m,
        load15m: load1m,
        swapUsedBytes,
        swapTotalBytes: 8 * 1024 ** 3,
      }),
      runPsSnapshot: () => {
        cpuSeconds += 7.5;
        const time = `${Math.floor(cpuSeconds / 60)}:${(cpuSeconds % 60).toFixed(2).padStart(5, "0")}`;
        return parsePsSnapshot(
          `900 1 ${time} 400000 ${elapsedSince(at("00:00:00") - 30 * 86_400_000)} node server.js`,
          parsePsUcomm("900 node"),
        );
      },
      lookupProcessCwds: () => new Map([[900, "/work/seorak"]]),
      lookupOpenFilePids: () => new Map(),
      readActiveCodexRolloutPaths: () => new Map(),
      pathExists: () => false,
    },
  });
}

/** Tick every 15 seconds from `from` to `to`, both included. */
async function run(
  daemon: MachineDaemonSampler,
  from: number,
  to: number,
  each: (nowMs: number) => void = () => {},
): Promise<void> {
  for (let nowMs = from; nowMs <= to; nowMs += 15_000) {
    clockMs = nowMs;
    await daemon.tick({ directory: dir, nowMs, settings: SETTINGS });
    each(nowMs);
  }
}

function withHistory<T>(read: (database: ReturnType<typeof openLocalHistory>) => T): T {
  const database = openLocalHistory(dir);
  try {
    return read(database);
  } finally {
    database.close();
  }
}

function storedLoads(): MachineLoadEvent[] {
  return withHistory((database) =>
    (
      database
        .prepare("SELECT payload_json FROM local_event WHERE kind = 'machine.load' ORDER BY local_seq")
        .all() as Array<{ payload_json: string }>
    ).map((row) => JSON.parse(row.payload_json) as MachineLoadEvent),
  );
}

const overviewAt = (nowMs: number): MachineReadingSnapshot =>
  buildLocalOverview({ directory: dir, rangeDays: 7, nowMs }).machine;

/** Observed seconds an overview shows for each hour. */
const hoursAt = (nowMs: number): Record<string, number> =>
  Object.fromEntries(
    (overviewAt(nowMs).machines[0]?.hours ?? []).map((hour) => [hour.hour.slice(11, 13), hour.observedSeconds]),
  );

/** Give the permanent history only: what the rows say once every kept state is gone. */
function hoursFromRowsAlone(nowMs: number): Record<string, number> {
  withHistory((database) => database.exec("DELETE FROM local_machine_hour_state"));
  return hoursAt(nowMs);
}

/** Every insert into the history fails, as on a full disk, until the returned function runs. */
function failInserts(): () => void {
  withHistory((database) =>
    database.exec(
      "CREATE TRIGGER refuse_events BEFORE INSERT ON local_event BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    ),
  );
  return () => withHistory((database) => database.exec("DROP TRIGGER refuse_events"));
}

/** Rewrite the kept state of an hour the way the build before this one wrote it. */
function asOlderBuild(bucket: string): void {
  const state = JSON.parse(readLocalMachineHourState(bucket, dir)!) as Record<string, unknown>;
  delete state.deviceId;
  delete state.samples;
  delete state.swapSamples;
  withHistory((database) =>
    database
      .prepare("UPDATE local_machine_hour_state SET state_json = ? WHERE bucket = ?")
      .run(JSON.stringify({ ...state, lastEmittedAtMs: 0, emittedSnapshots: 3 }), bucket),
  );
}

/** A row the older build stored for an hour: a random id, and the hour so far. */
function storeOlderRow(row: MachineLoadEvent, eventId: string): void {
  const event = { ...row, eventId };
  withHistory((database) =>
    database
      .prepare(
        `INSERT INTO local_event (event_id, session_id, kind, at, payload_json, captured_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(event.eventId, event.sessionId, event.kind, event.at, JSON.stringify(event), event.at),
  );
}

describe("one stored machine.load row an hour", () => {
  it("stores a busy hour once, when it ends, and never shows a blank live reading in it", async () => {
    const blank: string[] = [];
    let ticks = 0;
    const daemon = startDaemon();
    await run(daemon, at("10:00:00"), at("11:05:00"), (nowMs) => {
      load1m = (ticks += 1) % 2 === 0 ? 3 : 20;
      if (ticks === 1 || ticks % 8 !== 0) return;
      const live = overviewAt(nowMs + 1).machines[0]?.live;
      if (live?.observedAt !== new Date(nowMs).toISOString()) blank.push(new Date(nowMs).toISOString());
    });
    expect(blank).toEqual([]);
    const rows = storedLoads();
    expect(rows.map((row) => row.bucket)).toEqual(["2026-11-17T10:00:00.000Z"]);
    expect(rows[0]).toMatchObject({ at: "2026-11-17T10:59:59.999Z", observedSeconds: 3600 });
    expect(rows[0]!.byProject[0]!.unloggedCoreSeconds).toBeCloseTo(1800);
    expect(hoursAt(at("11:05:01"))).toEqual({ "10": 3600, "11": 300 });
  });

  it("answers both preflights with the newest tick of a busy hour", async () => {
    let flip = false;
    await run(startDaemon(), at("10:00:00"), at("10:45:00"), () => {
      load1m = (flip = !flip) ? 20 : 3;
    });
    load1m = 5;
    const machine = withHistory((database) => readNewestMachineLoadOn(database, at("10:45:02")));
    const newest = JSON.parse(readLocalMachineHourState("2026-11-17T10", dir)!) as { latestLoad1m: number };
    expect(machine).toMatchObject({ observed: true, latestLoad1m: newest.latestLoad1m, logicalCores: CORES });
    expect(withHistory((database) => readNewestMachineLoadOn(database, at("11:00:01")))).toBeNull();
  });

  it("starts in the middle of an hour with only what it saw", async () => {
    await run(startDaemon(), at("10:40:00"), at("11:01:00"));
    expect(storedLoads()).toHaveLength(1);
    expect(hoursFromRowsAlone(at("11:02:00"))).toEqual({ "10": 1200 });
  });

  it.each([
    ["30 minutes", "2026-11-17T11:10:00Z"],
    ["three days", "2026-11-20T11:10:00Z"],
  ])("stores the hour a daemon left open after a stop of %s", async (_name, back) => {
    await run(startDaemon(), at("10:00:00"), at("10:40:00"));
    expect(storedLoads()).toEqual([]);
    const from = Date.parse(back);
    expect(hoursAt(from)).toEqual({ "10": 2400 });
    await run(startDaemon(), from, from + 30_000);
    expect(storedLoads().map((row) => [row.bucket, row.at, row.observedSeconds])).toEqual([
      ["2026-11-17T10:00:00.000Z", "2026-11-17T10:40:00.000Z", 2400],
    ]);
  });

  it("stores the hour the computer slept through the end of, dated at its last sample", async () => {
    const daemon = startDaemon();
    await run(daemon, at("10:00:00"), at("10:50:00"));
    await run(daemon, at("11:02:00"), at("11:02:15"));
    expect(storedLoads().map((row) => row.at)).toEqual(["2026-11-17T10:50:00.000Z"]);
    expect(hoursFromRowsAlone(at("11:02:20"))).toEqual({ "10": 3000 });
  });

  it("stores an hour once when two daemons in a row close it", async () => {
    await run(startDaemon(), at("10:00:00"), at("11:00:30"));
    await run(startDaemon(), at("11:00:45"), at("11:01:30"));
    expect(storedLoads()).toHaveLength(1);
    expect(hoursAt(at("11:02:00"))).toEqual({ "10": 3600, "11": 75 });
  });

  it("stores the hour on the next tick when the history refused it", async () => {
    const daemon = startDaemon();
    await run(daemon, at("10:00:00"), at("10:59:45"));
    const repair = failInserts();
    await expect(run(daemon, at("11:00:00"), at("11:00:00"))).rejects.toThrow("disk full");
    await expect(run(daemon, at("11:00:15"), at("11:00:15"))).rejects.toThrow("disk full");
    repair();
    await run(daemon, at("11:00:30"), at("11:00:30"));
    expect(storedLoads()).toHaveLength(1);
    expect(hoursAt(at("11:00:31"))).toEqual({ "10": 3600, "11": 30 });
  });

  it("writes the hour to events.jsonl again when only that copy failed", async () => {
    const events = resolveEventLogPathContext(dir).events;
    const daemon = startDaemon();
    await run(daemon, at("10:00:00"), at("10:59:45"));
    mkdirSync(events);
    await expect(run(daemon, at("11:00:00"), at("11:00:00"))).rejects.toThrow("EISDIR");
    rmSync(events, { recursive: true });
    await run(daemon, at("11:00:15"), at("11:00:30"));
    expect(storedLoads()).toHaveLength(1);
    const lines = readFileSync(events, "utf8").trim().split("\n");
    expect(lines.map((line) => (JSON.parse(line) as MachineLoadEvent).bucket)).toEqual([
      "2026-11-17T10:00:00.000Z",
    ]);
  });

  it("writes the hour to events.jsonl again after a kill between the two copies, and only that hour", async () => {
    const events = resolveEventLogPathContext(dir).events;
    await run(startDaemon(), at("09:00:00"), at("10:59:45"));
    rmSync(events);
    mkdirSync(events);
    // The daemon that stored hour 10 in the history died before it wrote the other copy.
    await expect(run(startDaemon(), at("11:00:00"), at("11:00:15"))).rejects.toThrow("EISDIR");
    rmSync(events, { recursive: true });
    await run(startDaemon(), at("11:00:30"), at("11:00:45"));
    expect(storedLoads()).toHaveLength(2);
    const lines = readFileSync(events, "utf8").trim().split("\n");
    expect(lines.map((line) => (JSON.parse(line) as MachineLoadEvent).bucket)).toEqual([
      "2026-11-17T10:00:00.000Z",
    ]);
  });

  it("writes every hour that waited to events.jsonl again after a kill between the two copies", async () => {
    const events = resolveEventLogPathContext(dir).events;
    await run(startDaemon(), at("07:00:00"), at("07:59:45"));
    await run(startDaemon(), at("08:00:00"), at("08:00:15"));
    const refused = failInserts();
    const daemon = startDaemon();
    for (const hour of ["08", "09", "10"]) {
      await run(daemon, at(`${hour}:30:00`), at(`${hour}:30:15`)).catch(() => {});
    }
    refused();
    const before = readFileSync(events, "utf8");
    rmSync(events);
    mkdirSync(events);
    await expect(run(startDaemon(), at("11:59:30"), at("11:59:45"))).rejects.toThrow("EISDIR");
    rmSync(events, { recursive: true });
    writeFileSync(events, before);
    // By the next start one more hour has ended, which nobody has stored at all.
    await run(startDaemon(), at("12:00:30"), at("12:00:45"));
    const buckets = readFileSync(events, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as MachineLoadEvent).bucket.slice(11, 13));
    expect(buckets).toEqual(["07", "08", "09", "10", "11"]);
  });

  it("keeps the peak of a second pass over an hour that was already full", async () => {
    const daemon = startDaemon();
    await run(daemon, at("09:59:45"), at("11:00:15"));
    load1m = 30;
    await run(daemon, at("10:20:00"), at("10:30:00"));
    load1m = 2;
    await run(daemon, at("11:10:00"), at("11:10:15"));
    withHistory((database) => database.exec("DELETE FROM local_machine_hour_state"));
    const ten = overviewAt(at("11:10:16")).machines[0]!.hours.find((hour) => hour.hour.slice(11, 13) === "10");
    expect(ten).toMatchObject({ observedSeconds: 3600, peakLoad1m: 30 });
  });

  it("shows a saturation window that is still open, and stores it when the daemon stopped in it", async () => {
    const daemon = startDaemon();
    await run(daemon, at("10:00:00"), at("10:30:00"));
    load1m = 20;
    await run(daemon, at("10:30:15"), at("10:40:00"));
    const open = { startedAt: "2026-11-17T10:30:00.000Z", endedAt: "2026-11-17T10:40:00.000Z" };
    expect(overviewAt(at("10:40:01")).machines[0]!.windows).toMatchObject([open]);
    await run(startDaemon(), at("11:10:00"), at("11:10:15"));
    expect(storedLoads()[0]!.saturationWindows).toMatchObject([open]);
  });

  it("splits a saturation window where nobody watched, in a sleep or while no daemon ran", async () => {
    load1m = 20;
    const daemon = startDaemon();
    await run(daemon, at("10:05:00"), at("10:06:00"));
    await run(daemon, at("10:20:00"), at("10:21:00"));
    await run(startDaemon(), at("10:36:00"), at("10:37:00"));
    const windows = overviewAt(at("10:37:01")).machines[0]!.windows;
    expect(windows.map((window) => [window.startedAt.slice(11, 19), window.endedAt.slice(11, 19)])).toEqual([
      ["10:36:00", "10:37:00"],
      ["10:20:00", "10:21:00"],
      ["10:05:00", "10:06:00"],
    ]);
    expect(windows.map((window) => window.durationSeconds)).toEqual([60, 60, 60]);
  });

  it("splits a saturation window at a short restart and where the clock was set back", async () => {
    load1m = 20;
    const daemon = startDaemon();
    await run(daemon, at("10:30:00"), at("10:31:00"));
    await run(daemon, at("10:10:00"), at("10:11:00"));
    await run(startDaemon(), at("10:11:20"), at("10:12:05"));
    const windows = overviewAt(at("10:40:00")).machines[0]!.windows;
    expect(windows.map((window) => [window.startedAt.slice(11, 19), window.endedAt.slice(11, 19)])).toEqual([
      ["10:30:00", "10:31:00"],
      ["10:11:20", "10:12:05"],
      ["10:10:00", "10:11:00"],
    ]);
  });

  it("keeps every second of an hour the clock went back into after it was stored", async () => {
    const daemon = startDaemon();
    await run(daemon, at("10:30:00"), at("11:05:00"));
    expect(hoursAt(at("11:05:01"))).toEqual({ "10": 1800, "11": 300 });
    // Ten minutes of hour 10 are seen again, and then the computer sleeps past its end.
    await run(daemon, at("10:35:00"), at("10:45:00"));
    expect(overviewAt(at("10:45:01")).machines[0]?.live?.observedAt).toBe("2026-11-17T10:45:00.000Z");
    await run(daemon, at("11:20:00"), at("11:25:00"));
    expect(hoursAt(at("11:25:01"))).toEqual({ "10": 2400, "11": 600 });
    await run(daemon, at("12:00:00"), at("12:00:15"));
    expect(hoursFromRowsAlone(at("12:00:16"))).toEqual({ "10": 2400, "11": 600 });
  });

  it("does not store an hour that is ahead of a clock set back", async () => {
    const daemon = startDaemon();
    await run(daemon, at("11:00:00"), at("11:10:00"));
    await run(daemon, at("10:10:00"), at("10:20:00"));
    expect(storedLoads()).toEqual([]);
    expect(hoursAt(at("10:20:01"))).toEqual({ "10": 600 });
  });

  it("keeps an hour that has no row yet out of the pruning", async () => {
    const daemon = startDaemon();
    await run(daemon, at("00:00:00"), at("00:59:45"));
    const repair = failInserts();
    const hourMs = 3_600_000;
    for (let hour = 1; hour <= MAX_RETAINED_MACHINE_HOUR_STATES + 2; hour += 1) {
      const from = at("00:00:00") + hour * hourMs + 60_000;
      await run(daemon, from, from).catch(() => {});
      await run(daemon, from + 15_000, from + 15_000).catch(() => {});
    }
    repair();
    const end = at("00:00:00") + (MAX_RETAINED_MACHINE_HOUR_STATES + 2) * hourMs + 90_000;
    // A daemon that remembers none of them finds every one.
    await run(startDaemon(), end, end + 15_000);
    expect(storedLoads()).toHaveLength(MAX_RETAINED_MACHINE_HOUR_STATES + 2);
    expect(storedLoads()[0]!.observedSeconds).toBe(3600);
  });

  /** What the next upload says of hour 10. The worker keeps the one with the greater revision. */
  function nextUpload(nowMs: number, sequence: number) {
    const candidate = buildLocalSyncCandidate({ nowMs, directory: dir });
    if (candidate === null) return null;
    const batch = buildCompactSyncBatch(candidate, {
      installationId: "install-1",
      sequence,
      previousBatchSha256: sequence === 1 ? null : "0".repeat(64),
      directory: dir,
    });
    const hour = batch.hours.find((item) => item.hour === "2026-11-17T10:00:00.000Z");
    return {
      batchId: batch.batchId,
      revision: hour?.revision ?? 0,
      observedSeconds: hour?.machine?.observedSeconds,
      receive: () => acknowledgeLocalSyncCandidate(candidate, dir),
    };
  }

  it("replaces the hour that was sent when its last session ended with the whole one", async () => {
    const daemon = startDaemon();
    await run(daemon, at("10:00:00"), at("10:12:00"));
    const sessionId = "session-one";
    await appendEvents(
      [
        {
          kind: "session.start",
          eventId: "start",
          sessionId,
          at: "2026-11-17T10:05:00.000Z",
          agent: "claude-code",
          agentVersion: "1.0.0",
          repoId: REPO,
          repoLabel: "seorak",
        },
        { kind: "session.end", eventId: "end", sessionId, at: "2026-11-17T10:12:00.000Z", reason: "clear" },
      ] as SessionEvent[],
      resolveEventLogPathContext(dir),
    );
    const first = nextUpload(at("10:12:30"), 1)!;
    expect(first.observedSeconds).toBe(720);
    first.receive();
    await run(daemon, at("10:12:15"), at("11:00:30"));
    const second = nextUpload(at("11:01:00"), 2)!;
    expect(second.observedSeconds).toBe(3600);
    expect(second.revision).toBeGreaterThan(first.revision);
  });

  it("replaces an hour without sessions that went on after it was sent", async () => {
    const daemon = startDaemon();
    await run(daemon, at("10:30:00"), at("11:00:15"));
    const first = nextUpload(at("11:00:20"), 1)!;
    first.receive();
    expect(nextUpload(at("11:00:20"), 2)).toBeNull();
    await run(daemon, at("10:35:00"), at("10:45:00"));
    await run(daemon, at("11:20:00"), at("11:20:15"));
    const second = nextUpload(at("11:20:20"), 2)!;
    expect(second.observedSeconds).toBe(2400);
    expect(second.revision).toBeGreaterThan(first.revision);
  });

  it("keeps an hour unsent that a tick wrote to between its upload and the receipt", async () => {
    const daemon = startDaemon();
    await run(daemon, at("10:00:10"), at("10:59:55"));
    const first = nextUpload(at("11:00:03"), 1)!;
    await run(daemon, at("11:00:10"), at("11:00:25"));
    first.receive();
    const second = nextUpload(at("11:01:00"), 2);
    expect(second?.observedSeconds).toBe(3590);
    second!.receive();
    expect(nextUpload(at("11:01:00"), 3)).toBeNull();
  });

  it("gives an hour that is sent twice with the same content a batch id of its own each time", async () => {
    await run(startDaemon(), at("10:30:00"), at("11:00:15"));
    const first = nextUpload(at("11:00:20"), 1)!;
    first.receive();
    const state = readLocalMachineHourState("2026-11-17T10", dir)!;
    writeLocalMachineHourState("2026-11-17T10", state, { directory: dir, nowMs: at("11:00:20") });
    const second = nextUpload(at("11:00:20"), 2)!;
    expect(second.observedSeconds).toBe(first.observedSeconds);
    expect(second.batchId).not.toBe(first.batchId);
  });

  it("finds a good hour behind more damaged ones than a batch holds, and sends no empty hour", async () => {
    await run(startDaemon(), at("10:30:00"), at("11:00:15"));
    const database = openLocalHistory(dir);
    const insert = database.prepare(
      "INSERT INTO local_machine_hour_state (bucket, state_json, dirty, updated_at) VALUES (?, '{}', 1, ?)",
    );
    for (let index = 0; index < 30; index += 1) {
      const start = new Date(at("10:00:00") - (40 - index) * 3_600_000).toISOString();
      insert.run(start.slice(0, 13), start);
    }
    database.close();
    const candidate = buildLocalSyncCandidate({ nowMs: at("11:00:20"), directory: dir })!;
    expect(Object.keys(candidate.hourMachines ?? {})).toEqual(["2026-11-17T10"]);
    expect(candidate.hourSessionCounts.map((item) => item.bucket)).toEqual(["2026-11-17T10"]);
    acknowledgeLocalSyncCandidate(candidate, dir);
    expect(buildLocalSyncCandidate({ nowMs: at("11:00:20"), directory: dir })).toBeNull();
  });

  it("ranks a renamed batch of an older build between the upload before it and the next one", async () => {
    await run(startDaemon(), at("10:30:00"), at("11:00:15"));
    const candidate = buildLocalSyncCandidate({ nowMs: at("11:00:20"), directory: dir })!;
    const place = { installationId: "install-1", previousBatchSha256: "0".repeat(64), directory: dir };
    const old = buildCompactSyncBatch(candidate, { ...place, sequence: 2 });
    // The older build gave every hour without sessions the revision 1.
    old.batchId = candidate.batchId;
    old.hours[0]!.revision = 1;
    old.batchSha256 = createHash("sha256").update(canonicalCompactSyncBatchJson(old)).digest("hex");
    const renamed = renameCompactSyncBatch(old)!.hours[0]!.revision;
    expect(renamed).toBeGreaterThan(1);
    expect(nextUpload(at("11:00:20"), 3)!.revision).toBeGreaterThan(renamed);

    old.hours[0]!.toolCalls = 777;
    expect(renameCompactSyncBatch(old)).toBeNull();
  });

  /** One minute of each hour, for more hours than their states are kept. */
  async function watchHours(count: number): Promise<number> {
    const daemon = startDaemon();
    for (let hour = 0; hour < count; hour += 1) {
      const from = at("00:00:00") + hour * 3_600_000;
      await run(daemon, from, from + 60_000);
    }
    return at("00:00:00") + (count - 1) * 3_600_000 + 60_001;
  }

  const sendAll = (nowMs: number): string[] => {
    const sent: string[] = [];
    for (;;) {
      const candidate = buildLocalSyncCandidate({ nowMs, directory: dir });
      if (candidate === null) return sent;
      sent.push(...Object.keys(candidate.hourMachines ?? {}));
      acknowledgeLocalSyncCandidate(candidate, dir);
    }
  };

  it("still sends the hours of a stretch without a connection longer than the states are kept", async () => {
    withHistory((database) => database.exec("UPDATE local_sync_state SET mode = 'compact-v1'"));
    const hours = MAX_RETAINED_MACHINE_HOUR_STATES + 12;
    const nowMs = await watchHours(hours);
    const sent = sendAll(nowMs);
    expect(sent).toHaveLength(hours - 1);
    expect(sent[0]).toBe("2026-11-17T00");
    // Once they are sent, the pruning takes them.
    await run(startDaemon(), nowMs + 14_999, nowMs + 44_999);
    const kept = withHistory((database) =>
      database.prepare("SELECT COUNT(*) AS n FROM local_machine_hour_state").get(),
    );
    expect(kept).toEqual({ n: MAX_RETAINED_MACHINE_HOUR_STATES });
  });

  it("keeps no more than a mark of them, and none of an hour that has no row to send", async () => {
    withHistory((database) => database.exec("UPDATE local_sync_state SET mode = 'compact-v1'"));
    await watchHours(3);
    // An hour the wire contract refuses has no row, and no daemon can store one.
    withHistory((database) =>
      database.exec(`DELETE FROM local_event WHERE at < '2026-11-17T01';
        UPDATE local_machine_hour_state SET state_json = '{"version":1}' WHERE bucket = '2026-11-17T00'`),
    );
    const daemon = startDaemon();
    for (let hour = 3; hour < MAX_RETAINED_MACHINE_HOUR_STATES + 2; hour += 1) {
      const start = at("00:00:00") + hour * 3_600_000;
      await run(daemon, start, start + 60_000);
    }
    const marks = withHistory((database) =>
      database.prepare("SELECT bucket FROM local_machine_hour_state WHERE state_json = '{}'").all(),
    );
    expect(marks).toEqual([{ bucket: "2026-11-17T01" }]);
  });

  it("does not keep unsent hours on a computer that never sent any", async () => {
    await watchHours(MAX_RETAINED_MACHINE_HOUR_STATES + 3);
    const kept = withHistory((database) =>
      database.prepare("SELECT COUNT(*) AS n FROM local_machine_hour_state").get(),
    );
    expect(kept).toEqual({ n: MAX_RETAINED_MACHINE_HOUR_STATES });
  });

  it("does not keep unsent hours without an end", async () => {
    withHistory((database) => {
      database.exec("UPDATE local_sync_state SET mode = 'compact-v1'");
      const add = database.prepare(
        "INSERT INTO local_machine_hour_state (bucket, state_json, dirty, updated_at) VALUES (?, '{}', 1, ?)",
      );
      for (let hour = 1; hour <= MAX_UNSENT_MACHINE_HOURS + 5; hour += 1) {
        const iso = new Date(at("00:00:00") - hour * 3_600_000).toISOString();
        add.run(iso.slice(0, 13), iso);
      }
    });
    await watchHours(2);
    const kept = withHistory((database) =>
      database.prepare("SELECT COUNT(*) AS n FROM local_machine_hour_state").get(),
    );
    expect(kept).toEqual({ n: MAX_UNSENT_MACHINE_HOURS });
  });

  it("carries on the hour an older build left open, and stores what its last row missed", async () => {
    await run(startDaemon(), at("09:00:00"), at("09:30:00"));
    await run(startDaemon(), at("10:00:00"), at("10:20:00"));
    const nine = storedLoads()[0]!;
    withHistory((database) => database.exec("DELETE FROM local_event"));
    // The older build stored hour 9 up to 09:28 and hour 10 up to 10:18, and was killed.
    storeOlderRow({ ...nine, observedSeconds: 1680, at: "2026-11-17T09:28:00.000Z" }, "0f-nine");
    storeOlderRow(
      { ...nine, bucket: "2026-11-17T10:00:00.000Z", observedSeconds: 1080, at: "2026-11-17T10:18:00.000Z" },
      "f0-ten",
    );
    asOlderBuild("2026-11-17T09");
    asOlderBuild("2026-11-17T10");
    await run(startDaemon(), at("10:21:00"), at("11:00:15"));
    const hours = { "09": 1800, "10": 1200 + 39 * 60, "11": 15 };
    expect(hoursAt(at("11:00:16"))).toEqual(hours);
    await run(startDaemon(), at("12:00:00"), at("12:00:15"));
    expect(hoursFromRowsAlone(at("12:00:16"))).toEqual(hours);
  });

  it("stores again an hour an older build carried on after its row was stored", async () => {
    await run(startDaemon(), at("10:45:00"), at("11:00:15"));
    const short = storedLoads()[0]!;
    // The clock went back, and the older build saw the rest of the hour and stored its own row.
    await run(startDaemon(), at("10:05:00"), at("10:40:00"));
    asOlderBuild("2026-11-17T10");
    storeOlderRow({ ...short, observedSeconds: 3000 }, "0f-older");
    await run(startDaemon(), at("11:10:00"), at("11:10:15"));
    expect(hoursAt(at("11:10:16"))["10"]).toBe(3000);
    expect(hoursFromRowsAlone(at("11:10:16"))["10"]).toBe(3000);
  });

  it("adds no row for an hour an older build carried on and stored", async () => {
    await run(startDaemon(), at("10:00:00"), at("10:30:00"));
    const event = JSON.parse(readLocalMachineHourState("2026-11-17T10", dir)!) as { observedSeconds: number };
    asOlderBuild("2026-11-17T10");
    const [row] = await (async () => {
      const other = mkdtempSync(join(tmpdir(), "seorak-machine-row-"));
      const kept = dir;
      try {
        dir = other;
        await run(startDaemon(), at("10:00:00"), at("10:30:00"));
        await run(startDaemon(), at("11:00:00"), at("11:00:15"));
        return storedLoads();
      } finally {
        dir = kept;
        rmSync(other, { recursive: true, force: true });
      }
    })();
    storeOlderRow({ ...row!, observedSeconds: event.observedSeconds }, "3c-older");
    await run(startDaemon(), at("11:10:00"), at("11:10:15"));
    expect(storedLoads().map((stored) => stored.eventId)).toEqual(["3c-older"]);
  });

  it("skips a kept state the wire contract refuses and stores the others", async () => {
    await run(startDaemon(), at("10:00:00"), at("10:30:00"));
    writeLocalMachineHourState(
      "2026-11-17T09",
      JSON.stringify({
        ...(JSON.parse(readLocalMachineHourState("2026-11-17T10", dir)!) as object),
        bucket: "2026-11-17T09",
        hardware: { chip: "/Users/dev/chip" },
      }),
      { directory: dir, nowMs: at("09:30:00") },
    );
    await run(startDaemon(), at("11:00:00"), at("11:00:15"));
    expect(storedLoads().map((row) => row.bucket)).toEqual(["2026-11-17T10:00:00.000Z"]);
  });
});

describe("what reads the hours that have no row yet", () => {
  it("takes the hour a past window ends in whole, before and after its row is stored", async () => {
    const daemon = startDaemon();
    await run(daemon, at("09:00:00"), at("10:50:00"));
    const window = (nowMs: number) => {
      const reading = buildLocalMachineReading({
        directory: dir,
        since: "2026-11-17T09:00:00.000Z",
        until: "2026-11-17T10:30:00.000Z",
        nowMs,
      });
      return reading.machines[0]!;
    };
    expect(window(at("10:50:01")).hours.map((hour) => hour.observedSeconds)).toEqual([3600, 3000]);
    await run(daemon, at("10:50:15"), at("11:40:00"));
    const closed = window(at("11:40:01"));
    expect(closed.hours.map((hour) => hour.observedSeconds)).toEqual([3600, 3600]);
    expect(closed.live).toBeNull();
  });

  it("takes the hour a past window ends in whole from its row, once the kept state is gone", async () => {
    await run(startDaemon(), at("08:59:45"), at("11:00:15"));
    withHistory((database) => database.exec("DELETE FROM local_machine_hour_state"));
    const { machines } = buildLocalMachineReading({
      directory: dir,
      since: "2026-11-17T09:00:00.000Z",
      until: "2026-11-17T10:30:00.000Z",
      nowMs: at("11:00:16"),
    });
    expect(machines[0]!.hours.map((hour) => hour.observedSeconds)).toEqual([3600, 3600]);
  });

  it("answers with the second pass over a stored hour after the daemon stopped in it", async () => {
    const daemon = startDaemon();
    await run(daemon, at("10:30:00"), at("11:00:15"));
    await run(daemon, at("10:35:00"), at("10:45:00"));
    expect(hoursAt(at("11:30:00"))).toEqual({ "10": 2400, "11": 15 });
    expect(
      withHistory((database) => database.prepare("SELECT 1 FROM local_event WHERE kind = 'machine.load'").all()),
    ).toHaveLength(1);
  });

  it("shows the running hour to a read whose instant a tick has just passed", async () => {
    await run(startDaemon(), at("10:00:00"), at("10:20:00"));
    const asked = at("10:19:50");
    expect(hoursAt(asked)).toEqual({ "10": 1200 });
    expect(overviewAt(asked).machines[0]?.live).toMatchObject({ load1m: 2 });
    expect(withHistory((database) => readNewestMachineLoadOn(database, asked))?.observed).toBe(true);
    // Ten minutes ahead is no longer that instant's load, though the seconds were observed.
    expect(hoursAt(at("10:10:00"))).toEqual({ "10": 1200 });
    expect(overviewAt(at("10:10:00")).machines[0]?.live).toBeNull();
    expect(withHistory((database) => readNewestMachineLoadOn(database, at("10:10:00")))).toBeNull();
  });

  it("puts an hour an older build left short in the outbox in full, before any tick", async () => {
    await run(startDaemon(), at("10:00:00"), at("10:30:00"));
    await run(startDaemon(), at("11:00:00"), at("11:00:15"));
    const ten = storedLoads()[0]!;
    withHistory((database) => database.exec("DELETE FROM local_event"));
    storeOlderRow({ ...ten, observedSeconds: 1500, at: "2026-11-17T10:25:00.000Z" }, "0f-ten");
    asOlderBuild("2026-11-17T10");
    const candidate = buildLocalSyncCandidate({ directory: dir, nowMs: at("12:00:00") });
    expect(candidate?.hourMachines?.["2026-11-17T10"]?.observedSeconds).toBe(1800);
  });

  it("repairs an older build's hour whose newest row is not its fullest", async () => {
    await run(startDaemon(), at("10:00:00"), at("10:30:00"));
    await run(startDaemon(), at("11:00:00"), at("11:00:15"));
    const ten = storedLoads()[0]!;
    withHistory((database) => database.exec("DELETE FROM local_event"));
    storeOlderRow({ ...ten, observedSeconds: 15, at: "2026-11-17T10:59:59.999Z" }, "ff-early-close");
    storeOlderRow({ ...ten, at: "2026-11-17T10:30:00.000Z" }, "0f-full");
    asOlderBuild("2026-11-17T10");
    expect(hoursAt(at("11:00:20"))["10"]).toBe(1800);
    await run(startDaemon(), at("11:10:00"), at("11:10:15"));
    expect(hoursFromRowsAlone(at("11:10:20"))).toEqual({ "10": 1800 });
  });

  it("measures swap growth after a clock that ran weeks ahead came back", async () => {
    const daemon = startDaemon();
    const weeks = 14 * 86_400_000;
    await run(daemon, at("10:59:00") + weeks, at("11:01:00") + weeks);
    await run(daemon, at("10:00:00"), at("10:12:00"));
    swapUsedBytes = 1024 ** 3;
    const { swap, stale } = observeCapacity({
      directory: dir,
      nowMs: at("10:12:10"),
      env: {},
      sampleMemory: () => null,
      sampleLoadAndSwap: () => ({ load1m, load5m: 1, load15m: 1, swapUsedBytes, swapTotalBytes: 0 }),
      readHardware: () => null,
      runPs: () => null,
      readVolume: () => null,
    });
    expect(swap.growthBytesPerMinute).toBeGreaterThan(0);
    expect(stale).toBe(false);
  });

  it("does not let a clock that ran weeks ahead blank the self-hosted status", async () => {
    const daemon = startDaemon();
    const weeks = 14 * 86_400_000;
    // One hour of the wrong clock is stored, the next one is only kept.
    await run(daemon, at("10:59:00") + weeks, at("11:01:00") + weeks);
    await run(daemon, at("10:00:00"), at("10:12:00"));
    const status = buildSelfHostedDataPlaneStatus([], { directory: dir, nowMs: at("10:12:10") });
    expect(status.coverage?.synchronizedThrough).toBe("2026-11-17T10:12:00.000Z");
  });

  it("reaches as far as the newest tick in the self-hosted status", async () => {
    await run(startDaemon(), at("10:00:00"), at("10:20:00"));
    const status = buildSelfHostedDataPlaneStatus([], { directory: dir, nowMs: at("10:20:05") });
    expect(status.coverage?.synchronizedThrough).toBe("2026-11-17T10:20:00.000Z");
    // Nothing is stored yet, and the history does not deny the hour it serves.
    expect(localHistoryFrom(dir)).toBe("2026-11-17T10:20:00.000Z");
  });

  it("keeps a window that ends now live after the clock went back inside the hour", async () => {
    const daemon = startDaemon();
    await run(daemon, at("09:50:00"), at("10:40:00"));
    const live: Array<string | undefined> = [];
    const observed: number[] = [];
    await run(daemon, at("10:20:00"), at("10:21:00"), (nowMs) => {
      const { machines } = buildLocalMachineReading({
        directory: dir,
        since: "2026-11-17T09:00:00.000Z",
        until: new Date(nowMs + 1).toISOString(),
        nowMs: nowMs + 1,
      });
      live.push(machines[0]!.live?.observedAt.slice(11, 19));
      observed.push(machines[0]!.hours.at(-1)!.observedSeconds);
    });
    expect(live.slice(1)).toEqual(["10:20:15", "10:20:30", "10:20:45", "10:21:00"]);
    expect(observed).toEqual([2400, 2415, 2430, 2445, 2460]);
  });

  it("counts the second pass over a stored hour in a window that ends inside it", async () => {
    const daemon = startDaemon();
    await run(daemon, at("10:30:00"), at("11:00:15"));
    await run(daemon, at("10:35:00"), at("10:45:00"));
    const reading = buildLocalMachineReading({
      directory: dir,
      since: "2026-11-17T10:00:00.000Z",
      until: "2026-11-17T10:45:05.000Z",
      nowMs: at("10:45:05"),
    });
    expect(reading.machines[0]!.hours.map((hour) => hour.observedSeconds)).toEqual([2400]);
  });

  it("exports the running hour once and counts it", async () => {
    const daemon = startDaemon();
    await run(daemon, at("10:00:00"), at("11:20:00"));
    const out = join(dir, "export.json");
    expect(exportLocalHistory(out, dir).events).toBe(2);
    const exported = JSON.parse(readFileSync(out, "utf8")) as {
      report: { counts: { events: number }; totals: { events: number } };
      events: MachineLoadEvent[];
    };
    expect(exported.events.map((event) => [event.bucket.slice(11, 13), event.observedSeconds])).toEqual([
      ["10", 3600],
      ["11", 1200],
    ]);
    expect(exported.report.counts.events).toBe(2);
    expect(exported.report.totals.events).toBe(2);
  });

  it("puts a closed hour in the outbox before its row is stored, and only once after", async () => {
    const daemon = startDaemon();
    await run(daemon, at("10:00:00"), at("10:50:00"));
    const candidate = buildLocalSyncCandidate({ directory: dir, nowMs: at("11:01:00") });
    expect(candidate?.hourMachines?.["2026-11-17T10"]).toMatchObject({ observedSeconds: 3000 });
    acknowledgeLocalSyncCandidate(candidate!, dir);
    await run(daemon, at("11:02:00"), at("11:05:00"));
    expect(storedLoads()).toHaveLength(1);
    expect(buildLocalSyncCandidate({ directory: dir, nowMs: at("11:05:01") })).toBeNull();
  });

  it("measures swap growth over ten minutes from the kept states, across the hour", async () => {
    const MiB = 1024 ** 2;
    // Growth speeds up, so each older sample gives a rate of its own.
    const swapAt = (ms: number) => ((ms - at("10:30:00")) / 60_000) ** 2 * MiB;
    await run(startDaemon(), at("10:30:00"), at("11:04:00"), (nowMs) => {
      swapUsedBytes = swapAt(nowMs + 15_000);
    });
    const nowMs = at("11:04:10");
    const observation = observeCapacity({
      directory: dir,
      nowMs,
      env: {},
      sampleMemory: () => null,
      sampleLoadAndSwap: () => ({
        load1m: 1,
        load5m: 1,
        load15m: 1,
        swapUsedBytes: swapAt(nowMs),
        swapTotalBytes: 8 * 1024 ** 3,
      }),
      readHardware: () => null,
      runPs: () => null,
      readVolume: () => null,
    });
    // Over exactly ten minutes it is 58.3; a sample is at most a minute from that.
    const growth = observation.swap.growthBytesPerMinute! / MiB;
    expect(growth).toBeGreaterThan(57.3);
    expect(growth).toBeLessThan(59.4);
  });
});
