import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HeavyCommandRun, MachineCommandEvent, SessionEvent, SettingsDocument } from "@seorak/types";
import { appendEvents } from "../src/append.ts";
import { recordLocalSessionPid } from "../src/local-machine-store.ts";
import { buildLocalOverview } from "../src/local-projection.ts";
import { openLocalHistory } from "../src/local-store.ts";
import { acknowledgeLocalSyncCandidate, buildLocalSyncCandidate } from "../src/local-sync-store.ts";
import { MachineDaemonSampler, type MachineDaemonCapacityDeps } from "../src/machine-daemon.ts";
import { parsePsSnapshot, parsePsUcomm } from "../src/machine-observer.ts";
import { repoIdentityLedgerPath, resolveEventLogPathContext } from "../src/paths.ts";

const REPO = "a".repeat(64);
const CORES = 8;
const SETTINGS = {} as SettingsDocument;
const at = (time: string): number => Date.parse(`2026-11-17T${time}Z`);

/** One process of the machine, using `cores` from its start until it is taken off the table. */
interface Work {
  pid: number;
  ppid?: number;
  startedAtMs: number;
  cores: number;
  command: string;
  rssKb?: number;
}

let dir: string;
let table: Work[] = [];
let load1m = 2;
let clockMs = 0;
/** What `lsof` answers: everything here runs in the one repository, unless a test says otherwise. */
let folders: (pids: readonly number[]) => Map<number, string> | null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seorak-machine-runs-"));
  table = [];
  load1m = 2;
  folders = (pids) => new Map(pids.map((pid) => [pid, "/work/seorak"]));
  writeFileSync(
    repoIdentityLedgerPath(),
    JSON.stringify({
      version: 2,
      entries: [
        { repoId: REPO, repoLabel: "seorak", rootKey: "1".repeat(64), origins: [], toplevels: ["/work/seorak"] },
        { repoId: "b".repeat(64), repoLabel: "orchescope", rootKey: "2".repeat(64), origins: [], toplevels: ["/work/orchescope"] },
      ],
    }),
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const build = (startedAtMs: number, pid = 3100): Work => ({
  pid,
  startedAtMs,
  cores: 6,
  command: "vitest run",
});

const twoDigits = (value: number): string => String(value).padStart(2, "0");

/** `ps` prints how long a process has run in whole seconds, so its start can only be estimated. */
function psTable() {
  const rows = table.map((work) => {
    const seconds = Math.floor((clockMs - work.startedAtMs) / 1_000);
    const cpu = seconds * work.cores;
    const time = `${Math.floor(cpu / 60)}:${twoDigits(cpu % 60)}.00`;
    const elapsed = `${twoDigits(Math.floor(seconds / 3_600))}:${twoDigits(Math.floor(seconds / 60) % 60)}:${twoDigits(seconds % 60)}`;
    return `${work.pid} ${work.ppid ?? 1} ${time} ${work.rssKb ?? 800_000} ${elapsed} ${work.command}`;
  });
  return parsePsSnapshot(
    rows.join("\n"),
    parsePsUcomm(table.map((work) => `${work.pid} ${work.command.split(" ")[0]}`).join("\n")),
  );
}

function startDaemon(
  deviceId = "dev-runs",
  readVolume?: MachineDaemonCapacityDeps["readVolume"],
): MachineDaemonSampler {
  return new MachineDaemonSampler({
    ...(readVolume && { capacityDeps: { readVolume, sampleMemory: async () => null } }),
    getDeviceId: async () => deviceId,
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
        swapUsedBytes: 0,
        swapTotalBytes: 0,
      }),
      runPsSnapshot: psTable,
      lookupProcessCwds: (pids) => folders(pids),
      lookupOpenFilePids: () => new Map(),
      readActiveCodexRolloutPaths: () => new Map(),
      pathExists: () => false,
    },
  });
}

/** Tick every 15 seconds and a bit, so that no tick falls on the whole second a process began. */
async function run(daemon: MachineDaemonSampler, from: number, ticks: number): Promise<string[]> {
  const nudged: string[] = [];
  for (let i = 0; i < ticks; i += 1) {
    clockMs = from + i * 15_013;
    const { firedInterventions } = await daemon.tick({ directory: dir, nowMs: clockMs, settings: SETTINGS });
    nudged.push(...firedInterventions.map((fired) => fired.kind));
  }
  return nudged;
}

function storedCommands(): MachineCommandEvent[] {
  const database = openLocalHistory(dir);
  try {
    return (
      database
        .prepare("SELECT payload_json FROM local_event WHERE kind = 'machine.command' ORDER BY local_seq")
        .all() as Array<{ payload_json: string }>
    ).map((row) => JSON.parse(row.payload_json) as MachineCommandEvent);
  } finally {
    database.close();
  }
}

const shownRuns = (): HeavyCommandRun[] =>
  buildLocalOverview({ directory: dir, rangeDays: 7, nowMs: clockMs + 1 }).machine.heavyCommands;

/** A session of the agent process with pid 3000, which began at 10:04:00. */
async function startSession(sessionId: string, startedAtMs: number): Promise<Work> {
  const sessionStart = {
    kind: "session.start",
    eventId: `start-${sessionId}`,
    sessionId,
    at: new Date(startedAtMs).toISOString(),
    agent: "claude-code",
    agentVersion: "1.0.0",
    repoId: REPO,
    repoLabel: "seorak",
  } as SessionEvent;
  await appendEvents([sessionStart], resolveEventLogPathContext(dir));
  const agent: Work = { pid: 3000, startedAtMs: at("10:04:00"), cores: 0, command: "claude" };
  recordLocalSessionPid(
    { sessionId, pid: agent.pid, startedAtMs: agent.startedAtMs, source: "hook" },
    { directory: dir, nowMs: startedAtMs, replaceExisting: true },
  );
  return agent;
}

async function endSession(sessionId: string, endedAtMs: number): Promise<void> {
  const sessionEnd = {
    kind: "session.end",
    eventId: `end-${sessionId}`,
    sessionId,
    at: new Date(endedAtMs).toISOString(),
    reason: "clear",
  } as SessionEvent;
  await appendEvents([sessionEnd], resolveEventLogPathContext(dir));
}

const lastTickOf = (from: number, ticks: number): string =>
  new Date(from + (ticks - 1) * 15_013).toISOString();

describe("a heavy command that runs while the daemon stops", () => {
  const seenFrom = at("10:05:05.400");
  const ended = lastTickOf(seenFrom, 8);

  it("ends at the time it was last seen when it is gone at the next start", async () => {
    table = [build(at("10:05:00"))];
    await run(startDaemon(), seenFrom, 8);
    expect(shownRuns()).toMatchObject([{ endedAt: null }]);
    table = [];
    await run(startDaemon(), at("10:08:00"), 2);
    expect(shownRuns()).toMatchObject([{ endedAt: ended }]);
    expect(storedCommands()).toHaveLength(2);
  });

  it("ends after a stop of days, in another hour", async () => {
    table = [build(at("10:05:00"))];
    await run(startDaemon(), seenFrom, 8);
    table = [];
    await run(startDaemon(), at("10:08:00") + 3 * 86_400_000, 3);
    expect(shownRuns()).toMatchObject([{ endedAt: ended }]);
    expect(storedCommands()).toHaveLength(2);
  });

  it("ends when the daemon stopped just after an hour began", async () => {
    table = [build(at("10:59:00"))];
    await run(startDaemon(), at("10:59:46"), 2);
    const lastSeen = lastTickOf(at("10:59:46"), 2);
    expect(lastSeen.slice(11, 13)).toBe("11");
    table = [];
    await run(startDaemon(), at("11:10:00"), 2);
    expect(shownRuns()).toMatchObject([{ endedAt: lastSeen }]);
  });

  it("stays one run when it goes on, and ends once", async () => {
    table = [build(at("10:05:00"))];
    await run(startDaemon(), seenFrom, 8);
    const [before] = shownRuns();
    const second = startDaemon();
    await run(second, at("10:07:30.900"), 4);
    expect(shownRuns()).toMatchObject([{ startedAt: before!.startedAt, endedAt: null }]);
    table = [];
    await run(second, at("10:08:30.900"), 2);
    expect(shownRuns()).toMatchObject([
      { startedAt: before!.startedAt, endedAt: lastTickOf(at("10:07:30.900"), 4) },
    ]);
    expect(storedCommands()).toHaveLength(2);
  });

  it("ends when another process has its pid after a reboot", async () => {
    table = [build(at("10:05:00"))];
    await run(startDaemon(), seenFrom, 8);
    table = [{ ...build(at("10:09:00")), cores: 0 }];
    await run(startDaemon(), at("10:10:00"), 3);
    expect(shownRuns()).toMatchObject([{ endedAt: ended }]);
  });

  it("ends although a clock that ran weeks ahead left a later state", async () => {
    await run(startDaemon(), at("10:00:00") + 14 * 86_400_000, 3);
    table = [build(at("10:05:00"))];
    await run(startDaemon(), seenFrom, 8);
    table = [];
    await run(startDaemon(), at("10:08:00"), 2);
    expect(shownRuns()).toMatchObject([{ endedAt: ended }]);
  });

  it("stays with its session when its agent process is gone", async () => {
    const agent = await startSession("session-one", at("10:04:00"));
    table = [agent, { ...build(at("10:05:00")), ppid: 3000 }];
    await run(startDaemon(), seenFrom, 8);
    expect(shownRuns()).toHaveLength(1);
    expect(storedCommands()[0]!.joinedSessionId).toBe("session-one");
    table = [build(at("10:05:00"))];
    await run(startDaemon(), at("10:07:30.900"), 4);
    expect(shownRuns()).toHaveLength(1);
  });

  it("ends when the clock was set back while no daemon ran", async () => {
    table = [build(at("10:05:00"))];
    await run(startDaemon(), at("10:30:05.400"), 8);
    const shown = shownRuns()[0]!;
    table = [];
    await run(startDaemon(), at("10:20:00"), 3);
    clockMs = at("10:40:00");
    expect(shownRuns()).toMatchObject([{ startedAt: shown.startedAt, endedAt: lastTickOf(at("10:30:05.400"), 8) }]);
  });

  it("has an end that wins over its start when both rows carry one instant", async () => {
    table = [build(at("10:05:00"))];
    const daemon = startDaemon();
    await run(daemon, seenFrom, 8);
    table = [];
    await run(daemon, at("10:07:10"), 3);
    const [start, end] = storedCommands();
    // Readers take the greater event id then, as for two rows a fast clock dated in the future.
    expect(end!.eventId > start!.eventId).toBe(true);
  });

  it("starts although the kept runs are damaged", async () => {
    const [run1] = await (async () => {
      table = [build(at("10:05:00"))];
      await run(startDaemon(), seenFrom, 8);
      const database = openLocalHistory(dir);
      try {
        const row = database.prepare("SELECT json_extract(state_json, '$.openRuns') AS runs FROM local_machine_hour_state").get();
        return JSON.parse(String((row as { runs: string }).runs)) as Record<string, unknown>[];
      } finally {
        database.close();
      }
    })();
    const damaged = ["abc", 7, [null, 7], [{ id: "x" }]].concat(
      Object.entries({
        startedAtMs: 1e300,
        lastSeenAtMs: -1,
        coreSeconds: "9",
        load1mAtStart: "9",
        sessionId: 4,
        leaderPid: 1.5,
        id: null,
        command: null,
      }).map(([key, value]) => [{ ...run1, [key]: value }]) as never[],
    );
    table = [];
    for (const runs of damaged) {
      const database = openLocalHistory(dir);
      database
        .prepare("UPDATE local_machine_hour_state SET state_json = json_set(state_json, '$.openRuns', json(?))")
        .run(JSON.stringify(runs));
      database.close();
      await run(startDaemon(), at("10:08:00"), 2);
      expect(shownRuns(), JSON.stringify(runs).slice(0, 80)).toMatchObject([{ endedAt: null }]);
    }
  });

  it("is not opened again by a later start", async () => {
    table = [build(at("10:05:00"))];
    const first = startDaemon();
    await run(first, seenFrom, 8);
    table = [];
    await run(first, at("10:07:10"), 3);
    const stored = storedCommands();
    await run(startDaemon(), at("10:09:00"), 3);
    await run(startDaemon(), at("11:09:00"), 3);
    expect(storedCommands()).toEqual(stored);
    expect(stored).toHaveLength(2);
    const lines = readFileSync(resolveEventLogPathContext(dir).events, "utf8").trim().split("\n");
    expect(lines.filter((line) => line.includes('"machine.command"'))).toHaveLength(2);
  });
});

describe("a command that grows heavy in the hour after it started", () => {
  it("is counted again in the hour it started in, which was sent by then", async () => {
    const quiet = { ...build(at("10:59:00")), cores: 0 };
    table = [quiet];
    const daemon = startDaemon();
    await run(daemon, at("10:59:10"), 5);
    const count = (candidate: ReturnType<typeof buildLocalSyncCandidate>) =>
      candidate?.hourMachines?.["2026-11-17T10"]?.heavyCommandCount;
    const first = buildLocalSyncCandidate({ nowMs: at("11:01:00"), directory: dir })!;
    expect(count(first)).toBe(0);
    acknowledgeLocalSyncCandidate(first, dir);
    table = [{ ...quiet, cores: 6 }];
    await run(daemon, at("11:01:10"), 4);
    expect(storedCommands()).toHaveLength(1);
    expect(count(buildLocalSyncCandidate({ nowMs: at("11:03:00"), directory: dir }))).toBe(1);
  });
});

describe("a heavy command whose rows could not be stored", () => {
  /** Storing fails, as it does while another process holds the event log. */
  function failInserts(): () => void {
    const exec = (sql: string) => {
      const database = openLocalHistory(dir);
      try {
        database.exec(sql);
      } finally {
        database.close();
      }
    };
    exec(
      "CREATE TRIGGER refuse_events BEFORE INSERT ON local_event BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    return () => exec("DROP TRIGGER refuse_events");
  }

  it("stores the end on the next tick", async () => {
    table = [build(at("10:05:00"))];
    const daemon = startDaemon();
    await run(daemon, at("10:05:05.400"), 4);
    const repair = failInserts();
    table = [];
    await expect(run(daemon, at("10:06:05.400"), 1)).rejects.toThrow("disk full");
    repair();
    await run(daemon, at("10:06:20.400"), 2);
    expect(storedCommands().map((event) => event.endedAt)).toEqual([
      null,
      lastTickOf(at("10:05:05.400"), 4),
    ]);
  });

  it("stores the end when the daemon that failed to store it is gone", async () => {
    table = [build(at("10:05:00"))];
    const daemon = startDaemon();
    await run(daemon, at("10:05:05.400"), 4);
    const repair = failInserts();
    table = [];
    await expect(run(daemon, at("10:06:05.400"), 1)).rejects.toThrow("disk full");
    await expect(run(daemon, at("10:06:20.400"), 1)).rejects.toThrow("disk full");
    repair();
    await run(startDaemon(), at("10:07:00"), 2);
    expect(shownRuns()).toMatchObject([{ endedAt: lastTickOf(at("10:05:05.400"), 4) }]);
  });

  it("still gives the nudge for a command that started into a full machine", async () => {
    const daemon = startDaemon();
    load1m = 20;
    await run(daemon, at("10:04:45"), 2);
    const repair = failInserts();
    table = [build(at("10:05:05"))];
    await expect(run(daemon, at("10:05:15"), 1)).rejects.toThrow("disk full");
    repair();
    expect(await run(daemon, at("10:05:30"), 3)).toEqual(["full_machine"]);
    expect(storedCommands()).toHaveLength(1);
  });

  it("drops a nudge that waited until it is no news, and still stores the row", async () => {
    const daemon = startDaemon();
    load1m = 20;
    await run(daemon, at("10:04:45"), 2);
    const repair = failInserts();
    table = [build(at("10:05:05"))];
    for (let minute = 0; minute < 6; minute += 1) {
      await expect(run(daemon, at("10:05:15") + minute * 60_000, 1)).rejects.toThrow("disk full");
    }
    repair();
    expect(await run(daemon, at("10:11:15"), 2)).toEqual([]);
    expect(storedCommands()).toHaveLength(1);
  });

  it("gives the nudge when the daemon that could not is gone", async () => {
    const daemon = startDaemon();
    load1m = 20;
    await run(daemon, at("10:04:45"), 2);
    const repair = failInserts();
    table = [build(at("10:05:05"))];
    await expect(run(daemon, at("10:05:15"), 1)).rejects.toThrow("disk full");
    repair();
    expect(await run(startDaemon(), at("10:05:30"), 3)).toEqual(["full_machine"]);
    // One that was given is not given again.
    expect(await run(startDaemon(), at("10:06:30"), 3)).toEqual([]);
  });

  it("stores an end that waited for hours when the daemon is gone by then", async () => {
    table = [build(at("10:05:00"))];
    const daemon = startDaemon();
    await run(daemon, at("10:05:05.400"), 4);
    const repair = failInserts();
    table = [];
    for (let ticks = 0; ticks < 8 * 60; ticks += 1) {
      await run(daemon, at("10:06:05.400") + ticks * 30_000, 1).catch(() => {});
    }
    repair();
    await run(startDaemon(), at("14:10:00"), 2);
    expect(shownRuns()).toMatchObject([{ endedAt: lastTickOf(at("10:05:05.400"), 4) }]);
  });

  it("keeps watching the memory while a row waits", async () => {
    let readings = 0;
    const daemon = startDaemon("dev-runs", () => {
      readings += 1;
      return { freeBytes: 1e12, totalBytes: 1e12 };
    });
    table = [build(at("10:05:00"))];
    await run(daemon, at("10:05:05.400"), 1);
    failInserts();
    for (let ticks = 1; ticks < 5; ticks += 1) {
      await expect(run(daemon, at("10:05:05.400") + ticks * 15_013, 1)).rejects.toThrow("disk full");
    }
    expect(readings).toBe(4);
  });

  it("does not let a row the wire contract refuses hold up the ticks after it", async () => {
    table = [build(at("10:05:00"))];
    await run(startDaemon("d".repeat(600)), at("10:05:05.400"), 4);
    expect(storedCommands()).toEqual([]);
  });

  it("writes one start to the history when only events.jsonl refused it", async () => {
    const events = resolveEventLogPathContext(dir).events;
    const daemon = startDaemon();
    table = [build(at("10:05:00"))];
    await run(daemon, at("10:05:05.400"), 1);
    mkdirSync(events);
    await expect(run(daemon, at("10:05:20.400"), 1)).rejects.toThrow("EISDIR");
    rmSync(events, { recursive: true });
    await run(daemon, at("10:05:35.400"), 1);
    expect(storedCommands()).toHaveLength(1);
    expect(readFileSync(events, "utf8").trim().split("\n")).toHaveLength(1);
  });
});

describe("a heavy command whose attribution changes while it runs", () => {
  const from = at("10:05:05.400");
  const suite = (cores: number): Work => ({ ...build(at("10:05:00")), cores });
  const worker = (pid: number, ppid = 3100): Work => ({
    pid,
    ppid,
    startedAtMs: at("10:05:01"),
    cores: 2,
    command: "node worker.js",
  });
  const oneRun = (run: Partial<HeavyCommandRun>): void => {
    expect(shownRuns()).toMatchObject([run]);
    expect(new Set(storedCommands().map((event) => event.commandRunId)).size).toBe(1);
  };

  it("stays one run when its main process idles past the five minutes a folder is remembered", async () => {
    table = [{ ...suite(2), pid: 3100 }, worker(3101), worker(3102)];
    const daemon = startDaemon();
    await run(daemon, from, 3);
    table[0] = { ...table[0]!, cores: 0, rssKb: 90_000 };
    await run(daemon, from + 3 * 15_013, 30);
    oneRun({ command: "vitest", project: "seorak", endedAt: null });
    table = [];
    await run(daemon, from + 33 * 15_013, 2);
    oneRun({ endedAt: lastTickOf(from, 33) });
  });

  it("finds the main process of a command that grows heavy after its folder was forgotten", async () => {
    const idle = { ...suite(0), rssKb: 300_000 };
    table = [idle];
    const daemon = startDaemon();
    await run(daemon, from, 3);
    table = [{ ...idle, rssKb: 90_000 }];
    await run(daemon, from + 3 * 15_013, 22);
    const grown = from + 25 * 15_013;
    table = [table[0]!, ...[3101, 3102].map((pid) => ({ ...worker(pid), startedAtMs: grown - 5_000 }))];
    await run(daemon, grown, 3);
    oneRun({ command: "vitest", project: "seorak" });
  });

  it("stays one run when it outlives its session, also under a process nobody looked up", async () => {
    const agent = await startSession("session-one", at("10:04:00"));
    const script: Work = { ...suite(0), pid: 3050, ppid: 3000, command: "npm run test", rssKb: 90_000 };
    table = [agent, script, { ...suite(6), ppid: 3050 }];
    const daemon = startDaemon();
    await run(daemon, from, 4);
    expect(storedCommands()[0]!.joinedSessionId).toBe("session-one");
    await endSession("session-one", from + 4 * 15_013 - 5_000);
    table = [{ ...script, ppid: 1 }, { ...suite(6), ppid: 3050 }];
    await run(daemon, from + 4 * 15_013, 30);
    oneRun({ command: "npm", endedAt: null });
  });

  it("stays one run when the session of its agent process is cleared", async () => {
    const agent = await startSession("session-one", at("10:04:00"));
    table = [agent, { ...suite(6), ppid: 3000 }];
    const daemon = startDaemon();
    await run(daemon, from, 4);
    await endSession("session-one", from + 4 * 15_013 - 5_000);
    await startSession("session-two", from + 4 * 15_013 - 4_000);
    await run(daemon, from + 4 * 15_013, 30);
    oneRun({ command: "vitest" });
    table = [agent];
    await run(daemon, from + 34 * 15_013, 2);
    oneRun({ endedAt: lastTickOf(from, 34) });
  });

  it("gets its project, and one nudge, when lsof answers late", async () => {
    const late = at("10:05:14.400");
    load1m = 20;
    const daemon = startDaemon();
    await run(daemon, late - 15_013, 1);
    table = [suite(6)];
    const answer = folders;
    folders = () => null;
    const nudges = await run(daemon, late, 1);
    folders = answer;
    nudges.push(...(await run(daemon, late + 15_013, 3)));
    table = [];
    await run(daemon, late + 4 * 15_013, 2);
    oneRun({ project: "seorak", endedAt: lastTickOf(late, 4) });
    expect(nudges).toEqual(["full_machine"]);
  });

  it("keeps the name it was seen under when its process renames itself", async () => {
    table = [suite(6)];
    const daemon = startDaemon();
    await run(daemon, from, 3);
    table = [{ ...suite(6), command: "node main.js" }];
    await run(daemon, from + 3 * 15_013, 3);
    oneRun({ command: "vitest", endedAt: null });
  });

  it("takes the session that is found after it began", async () => {
    const agent: Work = { pid: 3000, startedAtMs: at("10:04:00"), cores: 0, command: "claude" };
    const script: Work = { ...suite(0), pid: 3050, ppid: 3000, command: "npm run test", rssKb: 90_000 };
    table = [agent, script, { ...suite(6), ppid: 3050 }];
    const daemon = startDaemon();
    folders = (pids) => new Map(pids.flatMap((pid) => (pid === 3000 ? [] : [[pid, "/work/seorak"]])));
    await run(daemon, from, 3);
    expect(storedCommands()[0]!.joinedSessionId).toBeNull();
    await startSession("session-one", at("10:04:00"));
    await run(daemon, from + 3 * 15_013, 3);
    table = [agent];
    await run(daemon, from + 6 * 15_013, 2);
    oneRun({ endedAt: lastTickOf(from, 6) });
    expect(storedCommands()[1]).toMatchObject({ joinedSessionId: "session-one", agent: "claude-code" });
  });

  it("keeps the project of its session when it works in another one", async () => {
    folders = (pids) => new Map(pids.map((pid) => [pid, "/work/orchescope"]));
    const agent = await startSession("session-one", at("10:04:00"));
    const script: Work = { ...suite(0), pid: 3050, ppid: 3000, command: "npm run test", rssKb: 90_000 };
    table = [agent, script, { ...suite(6), ppid: 3050 }];
    const daemon = startDaemon();
    await run(daemon, from, 4);
    await endSession("session-one", from + 4 * 15_013 - 5_000);
    table = [{ ...script, ppid: 1 }, { ...suite(6), ppid: 3050 }];
    await run(daemon, from + 4 * 15_013, 30);
    oneRun({ command: "npm", project: "seorak" });
  });

  it("keeps the project of its session when its own folder is in another one", async () => {
    folders = (pids) => new Map(pids.map((pid) => [pid, "/work/orchescope"]));
    const agent = await startSession("session-one", at("10:04:00"));
    table = [agent, { ...suite(6), ppid: 3000 }];
    const daemon = startDaemon();
    await run(daemon, from, 4);
    await endSession("session-one", from + 4 * 15_013 - 5_000);
    table = [{ ...suite(6), ppid: 1 }];
    await run(daemon, from + 4 * 15_013, 30);
    oneRun({ command: "vitest", project: "seorak" });
  });

  it("gets its project when its folder can be read later", async () => {
    table = [suite(6)];
    const answer = folders;
    folders = () => new Map();
    const daemon = startDaemon();
    await run(daemon, from, 3);
    oneRun({ project: null });
    folders = answer;
    await run(daemon, from + 3 * 15_013, 22);
    table = [];
    await run(daemon, from + 25 * 15_013, 2);
    oneRun({ project: "seorak" });
  });

  it("counts a new worker as its own before lsof has answered for it", async () => {
    const agent = await startSession("session-one", at("10:04:00"));
    const script: Work = { ...suite(0), pid: 3050, ppid: 3000, command: "npm run test", rssKb: 90_000 };
    table = [agent, script, { ...suite(6), ppid: 3050 }];
    const daemon = startDaemon();
    await run(daemon, from, 4);
    await endSession("session-one", from + 4 * 15_013 - 5_000);
    table = [{ ...script, ppid: 1 }, { ...suite(6), ppid: 3050 }];
    await run(daemon, from + 4 * 15_013, 25);
    folders = () => null;
    const grown = from + 29 * 15_013;
    table.push({ ...worker(3101, 3050), startedAtMs: grown - 10_000 });
    await run(daemon, grown, 3);
    oneRun({ command: "npm" });
  });

  it("does not own a command it starts in another project", async () => {
    folders = (pids) => new Map(pids.map((pid) => [pid, pid === 3100 ? "/work/seorak" : "/work/orchescope"]));
    table = [suite(6)];
    const daemon = startDaemon();
    await run(daemon, from, 3);
    table.push({ ...worker(3101), startedAtMs: at("10:05:40") });
    await run(daemon, from + 3 * 15_013, 3);
    expect(shownRuns().map((shown) => shown.project).sort()).toEqual(["orchescope", "seorak"]);
  });

  it("is not named after a busy agent that started it", async () => {
    const agent: Work = { pid: 3000, startedAtMs: at("10:04:00"), cores: 2, command: "claude" };
    table = [agent, { ...suite(6), ppid: 3000 }];
    const daemon = startDaemon();
    await run(daemon, from, 3);
    table.push({ ...worker(3200, 3000), startedAtMs: at("10:05:40") });
    await run(daemon, from + 3 * 15_013, 3);
    expect(shownRuns().map((shown) => shown.command).sort()).toEqual(["claude", "node", "vitest"]);
  });

  it("does not belong to a heavy command that runs the agent of its session", async () => {
    const around: Work = { pid: 2900, startedAtMs: at("10:00:00"), cores: 2, command: "node cli.js" };
    const agent = { ...(await startSession("session-one", at("10:04:00"))), ppid: 2900 };
    table = [around, agent];
    const daemon = startDaemon();
    await run(daemon, from - 45_000, 3);
    table.push({ ...suite(6), ppid: 3000 });
    await run(daemon, from, 3);
    expect(shownRuns().map((shown) => shown.command).sort()).toEqual(["node", "vitest"]);
  });

  it("does not belong to the terminal multiplexer it runs in", async () => {
    const agent = await startSession("session-one", at("10:04:00"));
    const tmux: Work = { pid: 2900, ppid: 3000, startedAtMs: at("10:05:00"), cores: 0.1, command: "tmux" };
    table = [agent, tmux, { ...suite(6), ppid: 2900 }];
    const daemon = startDaemon();
    await run(daemon, from, 4);
    await endSession("session-one", from + 4 * 15_013 - 5_000);
    table = [{ ...tmux, ppid: 1, cores: 0 }];
    await run(daemon, from + 4 * 15_013, 30);
    const later = from + 34 * 15_013;
    table.push({ ...build(later - 10_000, 3200), ppid: 2900, command: "cargo build" });
    await run(daemon, later, 3);
    expect(shownRuns()).toMatchObject([
      { command: "cargo:build", endedAt: null },
      { command: "vitest", endedAt: lastTickOf(from, 4) },
    ]);
  });

  it("has no project from the folder a shell was in long ago", async () => {
    const shell: Work = { pid: 2900, startedAtMs: at("10:00:00"), cores: 1, command: "zsh" };
    table = [shell];
    const daemon = startDaemon();
    await run(daemon, from, 3);
    table = [{ ...shell, cores: 0, rssKb: 1_000 }];
    await run(daemon, from + 3 * 15_013, 30);
    folders = (pids) => new Map(pids.map((pid) => [pid, "/tmp"]));
    const later = from + 33 * 15_013;
    table.push({ ...build(later - 10_000, 3200), ppid: 2900, command: "ffmpeg" });
    await run(daemon, later, 3);
    expect(shownRuns()).toMatchObject([{ command: "ffmpeg", project: null }]);
  });

  it("stays with its own project and session when others turn up around it", async () => {
    const agent = await startSession("session-one", at("10:04:00"));
    table = [agent, { ...suite(6), ppid: 3000 }];
    const daemon = startDaemon();
    await run(daemon, from, 3);
    await startSession("session-two", at("10:04:00"));
    await run(daemon, from + 3 * 15_013, 3);
    table = [agent];
    await run(daemon, from + 6 * 15_013, 2);
    expect(storedCommands().map((event) => event.joinedSessionId)).toEqual(["session-one", "session-one"]);
  });

  it("does not own the helpers of a program outside every project", async () => {
    folders = () => new Map();
    const browser: Work = { pid: 2900, startedAtMs: at("10:00:00"), cores: 2, command: "browser" };
    table = [browser];
    const daemon = startDaemon();
    await run(daemon, from, 3);
    table.push({ ...worker(2901, 2900), startedAtMs: at("10:05:40"), command: "renderer" });
    await run(daemon, from + 3 * 15_013, 3);
    expect(shownRuns().map((shown) => shown.command).sort()).toEqual(["browser", "renderer"]);
  });

  it("does not belong to a heavy program outside the project that started it", async () => {
    const editor: Work = { pid: 2900, startedAtMs: at("10:00:00"), cores: 2, command: "electron" };
    table = [editor, { ...suite(6), ppid: 2900 }];
    folders = (pids) => new Map(pids.map((pid) => [pid, pid === 2900 ? "/" : "/work/seorak"]));
    await run(startDaemon(), from, 4);
    expect(shownRuns().map((shown) => [shown.command, shown.project])).toEqual([
      ["vitest", "seorak"],
      ["electron", null],
    ]);
  });
});
