import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  emptyMachineReading,
  parseCompactSyncBatch,
  parseSignalBody,
  type MachineCommandEvent,
  type MachineLoadEvent,
  type SessionStartEvent,
  type SettingsDocument,
} from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { buildCompactSyncBatch } from "../src/compact-sync.ts";
import { EmitAllowlistError, assertEmitSafe } from "../src/emit.ts";
import {
  authorizeLocalIntegrationCredential,
  createLocalIntegrationCredential,
} from "../src/local-integration-store.ts";
import {
  listLocalInterventions,
  sweepLocalInterventions,
} from "../src/local-intervention.ts";
import { newestMachineEvents } from "../src/local-machine-projection.ts";
import { readLocalMachineHourState, recordLocalSessionPid } from "../src/local-machine-store.ts";
import { deliverLocalInterventions } from "../src/local-notify.ts";
import {
  queryLocalPrivateResolveSession,
  queryLocalPrivateSessions,
} from "../src/local-private-queries.ts";
import { buildLocalOverview } from "../src/local-projection.ts";
import { parseStoredEvent } from "../src/local-projection/shared.ts";
import { NO_USAGE_SHOWN } from "../src/usage-counting.ts";
import {
  appendLocalEvent,
  openLocalHistory,
} from "../src/local-store.ts";
import {
  acknowledgeLocalSyncCandidate,
  buildLocalSyncCandidate,
} from "../src/local-sync-store.ts";
import { MachineDaemonSampler } from "../src/machine-daemon.ts";
import { parsePsSnapshot, parsePsUcomm } from "../src/machine-observer.ts";
import { repoIdentityLedgerPath } from "../src/paths.ts";
import { runCapture } from "../src/resources/platform/exec.ts";

vi.mock("../src/resources/platform/exec.ts", async (original) => {
  const exec = await original<typeof import("../src/resources/platform/exec.ts")>();
  return { ...exec, runCapture: vi.fn(exec.runCapture) };
});

const REPO_A = "a".repeat(64);
const REPO_B = "b".repeat(64);
const API_AUDIENCE = "http://127.0.0.1:4318/api/v1";

/** `[pid, ppid, cpuSeconds, rssKiB, etime, ucomm, args]` rows as two `ps` calls would print them. */
type PsRow = [number, number, number, number, string, string, string];

function psFrom(rows: readonly PsRow[]): () => ReturnType<typeof parsePsSnapshot> {
  const table = rows
    .map(([pid, ppid, cpu, rss, etime, , args]) => {
      const minutes = Math.floor(cpu / 60);
      const time = `${minutes}:${(cpu - minutes * 60).toFixed(2).padStart(5, "0")}`;
      return `${pid} ${ppid} ${time} ${rss} ${etime} ${args}`;
    })
    .join("\n");
  const ucomm = parsePsUcomm(rows.map(([pid, , , , , name]) => `${pid} ${name}`).join("\n"));
  return () => parsePsSnapshot(table, ucomm);
}

const PY =
  "/opt/homebrew/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python";

const tempDirs: string[] = [];

function createSandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-machine-e2e-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeSessionStart(
  sessionId: string,
  repoId: string,
  repoLabel: string,
  at: string,
  extra: Partial<SessionStartEvent> = {},
): SessionStartEvent {
  return {
    kind: "session.start",
    eventId: `ev-${sessionId}`,
    sessionId,
    at,
    repoId,
    repoLabel,
    agent: "claude-code",
    agentVersion: "1.0.0",
    ...extra,
  };
}

describe("whole-machine daemon rollup, projection, interventions, private v1, and compact sync", () => {
  it("blocks raw paths, CLI flags, and un-allowlisted keys on machine.load and machine.command", () => {
    const baseCommand = {
      kind: "machine.command" as const,
      eventId: "mc-1",
      sessionId: "machine:dev-1",
      at: "2026-11-17T10:05:00.000Z",
      deviceId: "dev-1",
      commandRunId: "run-1",
      command: "python:unittest",
      startedAt: "2026-11-17T10:00:00.000Z",
      endedAt: "2026-11-17T10:05:00.000Z",
      durationSeconds: 300,
      avgCores: 8.1,
      peakCores: 10.4,
      peakMemoryBytes: 2_147_483_648,
      cpuCores: 18,
      load1mAtStart: 64.2,
      startedIntoFullMachine: true,
      ranDuringSaturation: true,
      repoId: REPO_A,
      repoLabel: "seorak",
      joinedSessionId: "sess-1",
      agent: "claude-code",
    };
    expect(() => assertEmitSafe(baseCommand)).not.toThrow();

    // Raw CLI command / prompt / secret flag rejected by descriptor regex.
    for (const leaked of [
      "python -m unittest discover -k secret",
      "/usr/local/bin/python3",
      "OPENAI_API_KEY=sk-123",
      "Prompt text",
    ]) {
      expect(() =>
        assertEmitSafe({ ...baseCommand, command: leaked }),
      ).toThrow(EmitAllowlistError);
    }
    // Path in repoLabel or raw SHA in repoId rejected.
    expect(() =>
      assertEmitSafe({ ...baseCommand, repoLabel: "/Users/dev/seorak" }),
    ).toThrow(EmitAllowlistError);
    expect(() =>
      assertEmitSafe({ ...baseCommand, repoId: "c".repeat(40) }),
    ).toThrow(EmitAllowlistError);
    // Un-allowlisted top-level key rejected.
    expect(() =>
      assertEmitSafe({ ...baseCommand, argv: ["-k", "secret"] } as never),
    ).toThrow(EmitAllowlistError);
  });

  it("samples process trees across ticks, joins descendant suites, projects OverviewSnapshot.machine, and fires full_machine nudges", async () => {
    const dir = createSandbox();
    const t0 = Date.parse("2026-11-17T10:00:00.000Z");
    const t1 = t0 + 15_000;
    const t2 = t1 + 15_000;

    // Seed repo-identity ledger so cwd attribution needs zero git spawns.
    writeFileSync(
      repoIdentityLedgerPath(),
      JSON.stringify({
        version: 2,
        entries: [
          {
            repoId: REPO_A,
            repoLabel: "seorak",
            rootKey: "1".repeat(64),
            origins: [],
            toplevels: ["/work/seorak"],
          },
          {
            repoId: REPO_B,
            repoLabel: "orchescope",
            rootKey: "2".repeat(64),
            origins: [],
            toplevels: ["/work/orchescope"],
          },
        ],
      }),
      "utf8",
    );

    appendLocalEvent(
      makeSessionStart(
        "sess-claude",
        REPO_A,
        "seorak",
        new Date(t0 - 120_000).toISOString(),
        { startedIntoFullMachine: true },
      ),
      dir,
      t0,
    );
    recordLocalSessionPid(
      {
        sessionId: "sess-claude",
        pid: 2000,
        startedAtMs: t0 - 120_000,
        source: "hook",
      },
      { directory: dir, nowMs: t0, replaceExisting: true },
    );

    let currentLoad = 68.4;
    let currentPs = psFrom([]);
    const sampler = new MachineDaemonSampler({
      getDeviceId: async () => "dev-m5-max",
      observerDeps: {
        readHardware: () => ({
          chip: "Apple M5 Max",
          physicalCores: 18,
          logicalCores: 18,
          memoryBytes: 68_719_476_736,
          platform: "darwin",
          arch: "arm64",
        }),
        sampleLoadAndSwap: () => ({
          load1m: currentLoad,
          load5m: 52.0,
          load15m: 34.0,
          swapUsedBytes: 32_212_254_720,
          swapTotalBytes: 34_359_738_368,
        }),
        runPsSnapshot: () => currentPs(),
        lookupProcessCwds: (pids) => {
          const map = new Map<number, string>();
          for (const pid of pids) {
            if (pid === 3100) map.set(pid, "/work/orchescope/packages/api");
            if (pid === 4100) map.set(pid, "/var/tmp");
          }
          return map;
        },
        lookupOpenFilePids: () => new Map(),
        readActiveCodexRolloutPaths: () => new Map(),
        pathExists: () => false,
      },
    });

    // Tick 0 is the baseline: cumulative CPU time needs a previous sample, so
    // nothing is observed or emitted yet.
    currentPs = psFrom([
      [2000, 1000, 60, 150_000, "01:45", "claude", "claude"],
      [4100, 1, 3_000, 6_200_000, "14:45", "ollama", "ollama runner --model local-qwen"],
    ]);
    const baseline = await sampler.tick({ directory: dir, nowMs: t0, settings: {} as SettingsDocument });
    expect(baseline).toEqual({ emittedEvents: 0, firedInterventions: [], saturated: false });

    // Tick 1: Claude runs an 8.2-core python:unittest pool in seorak; an IDE
    // worker runs unlogged in orchescope (3.5 cores); standalone ollama runs
    // outside any repo (4.0 cores) as an ordinary process.
    currentPs = psFrom([
      [2000, 1000, 60.75, 150_000, "02:00", "claude", "claude"],
      [2010, 2000, 18, 420_000, "00:05", "Python", `${PY} -m unittest discover -s tests -k secret_token`],
      [2011, 2010, 52.5, 510_000, "00:05", "Python", `${PY} -c from multiprocessing.spawn import spawn_main`],
      [2012, 2010, 52.5, 510_000, "00:05", "Python", `${PY} -c from multiprocessing.spawn import spawn_main`],
      [3100, 1, 52.5, 800_000, "00:08", "node", "node /work/orchescope/node_modules/.bin/vitest run"],
      [4100, 1, 3_060, 6_200_000, "15:00", "ollama", "ollama runner --model local-qwen"],
    ]);

    const tick1 = await sampler.tick({
      directory: dir,
      nowMs: t1,
      settings: {} as SettingsDocument,
    });
    expect(tick1.saturated).toBe(true);
    expect(tick1.emittedEvents).toBeGreaterThanOrEqual(2);
    // Both newly-started heavy commands (`python:unittest` at 8.2 cores and `vitest`
    // at 3.5 cores; `ollama` has been running 15 minutes so it did not just start!)
    // fire `full_machine` nudges!
    expect(tick1.firedInterventions.map((f) => f.project).sort()).toEqual([
      "orchescope",
      "seorak",
    ]);
    for (const fire of tick1.firedInterventions) {
      expect(fire.kind).toBe("full_machine");
      expect(parseSignalBody(fire.body, "full_machine")).not.toBeNull();
    }

    // Verify macOS osascript delivery receives safe argv without throwing.
    const notifier = vi.mocked(runCapture);
    notifier.mockClear();
    notifier.mockResolvedValue({ status: 0, stdout: "" });
    try {
      const delivery = await deliverLocalInterventions(tick1.firedInterventions, "darwin");
      expect(delivery.delivered).toBe(2);
      expect(notifier).toHaveBeenCalledTimes(2);
    } finally {
      notifier.mockReset();
    }

    // Tick 2: python:unittest finishes, load drops below 18 cores -> saturation window closes
    // and completed `machine.command` is emitted.
    currentLoad = 6.2;
    currentPs = psFrom([
      [2000, 1000, 61.05, 150_000, "02:15", "claude", "claude"],
      [4100, 1, 3_078, 6_200_000, "15:15", "ollama", "ollama runner --model local-qwen"],
    ]);
    const tick2 = await sampler.tick({
      directory: dir,
      nowMs: t2,
      settings: {} as SettingsDocument,
    });
    expect(tick2.saturated).toBe(false);
    expect(tick2.firedInterventions).toHaveLength(0);

    // Re-running sweepLocalInterventions does not duplicate already-recorded fires.
    expect(sweepLocalInterventions({} as SettingsDocument, { directory: dir, nowMs: t2 })).toEqual([]);
    expect(listLocalInterventions({ directory: dir, nowMs: t2 })).toHaveLength(2);

    // Every stored event in local_event validates against @seorak/types/event-validation
    // and leaks zero raw CLI args (`secret_token`, `local-qwen`, `/work/`).
    const database = openLocalHistory(dir);
    try {
      const storedRows = database
        .prepare("SELECT payload_json FROM local_event ORDER BY local_seq")
        .all() as Array<{ payload_json: string }>;
      for (const row of storedRows) {
        expect(row.payload_json).not.toContain("secret_token");
        expect(row.payload_json).not.toContain("local-qwen");
        expect(row.payload_json).not.toContain("/work/");
        expect(parseSessionEvent(JSON.parse(row.payload_json))).not.toBeNull();
      }
    } finally {
      database.close();
    }

    // Overview projection reflects hardware, live load, saturation window, logged vs
    // unlogged project core-seconds, agent core-seconds, unattributed host load, and
    // completed heavy commands.
    const overview = buildLocalOverview({
      directory: dir,
      rangeDays: 7,
      nowMs: t2 + 1_000,
    });
    expect(overview.machine.machines).toHaveLength(1);
    const [machine] = overview.machine.machines;
    expect(machine!.hardware).toEqual({
      chip: "Apple M5 Max",
      physicalCores: 18,
      cpuCores: 18,
      memoryBytes: 68_719_476_736,
    });
    expect(machine!.live).toEqual({
      observedAt: new Date(t2).toISOString(),
      load1m: 6.2,
      swapUsedBytes: 32_212_254_720,
      saturated: false,
    });
    expect(machine!.saturation.saturatedSeconds).toBeGreaterThan(0);
    expect(machine!.saturation.peakLoad1m).toBeCloseTo(68.4);
    expect(machine!.saturation.peakSwapBytes).toBe(32_212_254_720);
    expect(machine!.windows).toHaveLength(1);
    expect(machine!.windows[0]?.agents).toEqual(["claude-code"]);
    expect(machine!.windows[0]?.repoIds).toEqual([REPO_A, REPO_B].sort());
    expect(machine!.windows[0]?.cpuCores).toBe(18);
    expect(machine!.hours.length).toBeGreaterThan(0);
    expect(machine!.hours.every((hour) => hour.cpuCores === 18)).toBe(true);

    const projSeorak = overview.machine.byProject.find((p) => p.repoId === REPO_A);
    const projOrchescope = overview.machine.byProject.find(
      (p) => p.repoId === REPO_B,
    );
    expect(projSeorak?.loggedCoreSeconds).toBeGreaterThan(100);
    expect(projSeorak?.unloggedCoreSeconds).toBe(0);
    expect(projSeorak?.heavyCommandCount).toBe(1);
    expect(projOrchescope?.loggedCoreSeconds).toBe(0);
    expect(projOrchescope?.unloggedCoreSeconds).toBeGreaterThan(40);
    expect(projOrchescope?.heavyCommandCount).toBe(1);

    expect(overview.machine.byAgent).toHaveLength(1);
    expect(overview.machine.byAgent[0]?.agent).toBe("claude-code");
    expect(overview.machine.byAgent[0]?.startedIntoFullMachineCount).toBe(1);
    expect(overview.machine.unattributedCoreSeconds).toBeGreaterThan(60);

    const unittestCmd = overview.machine.heavyCommands.find(
      (c) => c.command === "python:unittest",
    );
    expect(unittestCmd).toMatchObject({
      command: "python:unittest",
      // Closed at the last sample that saw it, not at the sample that missed it.
      endedAt: new Date(t1).toISOString(),
      startedIntoFullMachine: true,
      ranDuringSaturation: true,
      repoId: REPO_A,
      project: "seorak",
      sessionId: "sess-claude",
      agent: "claude-code",
    });
    const ollamaCmd = overview.machine.heavyCommands.find(
      (c) => c.command === "ollama",
    );
    expect(ollamaCmd).toMatchObject({
      command: "ollama",
      repoId: null,
      project: null,
      sessionId: null,
      agent: null,
    });
  });

  it("splits a tick at the hour by when ps answered, not by when it was asked", async () => {
    const dir = createSandbox();
    vi.useFakeTimers({ toFake: ["Date"] });
    let psTakesMs = 0;
    const sampler = new MachineDaemonSampler({
      getDeviceId: async () => "dev-hour",
      observerDeps: {
        readHardware: () => ({
          chip: null,
          physicalCores: 4,
          logicalCores: 4,
          memoryBytes: 8 * 1024 ** 3,
          platform: "linux",
          arch: "x64",
        }),
        sampleLoadAndSwap: () => ({
          load1m: 1,
          load5m: 1,
          load15m: 1,
          swapUsedBytes: 0,
          swapTotalBytes: 0,
        }),
        runPsSnapshot: async () => {
          vi.setSystemTime(Date.now() + psTakesMs);
          return psFrom([[7100, 1, 0, 512 * 1024, "10:00", "node", "node build.js"]])();
        },
        // Asked where that much memory works, and as slow. It does not date the tick.
        lookupProcessCwds: async () => {
          vi.setSystemTime(Date.now() + psTakesMs);
          return new Map();
        },
      },
    });
    const tickAt = (at: string) => {
      vi.setSystemTime(Date.parse(at));
      return sampler.tick({ directory: dir, settings: {} as SettingsDocument });
    };
    const observedSeconds = (bucket: string): number | null => {
      const state = readLocalMachineHourState(bucket, dir);
      return state === null ? null : (JSON.parse(state) as { observedSeconds: number }).observedSeconds;
    };
    await tickAt("2026-11-14T10:59:43.000Z");
    psTakesMs = 5_000;
    await tickAt("2026-11-14T10:59:58.000Z");

    expect(observedSeconds("2026-11-14T10")).toBe(17);
    expect(observedSeconds("2026-11-14T11")).toBe(3);
  });

  it("exposes startedIntoFullMachine on private v1 sessions/resolve and syncs machine hours in Compact Sync v1", async () => {
    const dir = createSandbox();
    const baseMs = Date.parse("2026-11-17T10:00:00.000Z");

    appendLocalEvent(
      makeSessionStart("sess-full", REPO_A, "seorak", "2026-11-17T10:01:00.000Z", {
        startedIntoFullMachine: true,
      }),
      dir,
      baseMs,
    );
    appendLocalEvent(
      makeSessionStart("sess-quiet", REPO_A, "seorak", "2026-11-17T10:02:00.000Z", {
        startedIntoFullMachine: false,
      }),
      dir,
      baseMs,
    );
    appendLocalEvent(
      makeSessionStart("sess-legacy", REPO_A, "seorak", "2026-11-17T10:03:00.000Z"),
      dir,
      baseMs,
    );

    // Cold-start overview with zero machine events returns emptyMachineReading().
    expect(
      buildLocalOverview({ directory: dir, rangeDays: 7, nowMs: baseMs + 600_000 })
        .machine,
    ).toEqual(emptyMachineReading());

    // Private Integration v1 (`sessions:read`)
    const issued = createLocalIntegrationCredential({
      directory: dir,
      audience: API_AUDIENCE,
      scopes: ["sessions:read"],
      expiresAt: "2026-12-01T00:00:00.000Z",
      nowMs: baseMs + 300_000,
    });
    const auth = authorizeLocalIntegrationCredential(`Bearer ${issued.token}`, {
      directory: dir,
      audience: API_AUDIENCE,
      scope: "sessions:read",
      routeClass: "read",
      nowMs: baseMs + 301_000,
    });
    expect(auth.ok).toBe(true);
    if (!auth.ok) throw new Error("expected authorized principal");

    const page = queryLocalPrivateSessions(auth.principal, {
      directory: dir,
      limit: 10,
      cursor: null,
      now: new Date(baseMs + 302_000),
    });
    expect(page.items.map((item) => item.startedIntoFullMachine)).toEqual([
      null,
      false,
      true,
    ]);

    const resolvedFull = queryLocalPrivateResolveSession(
      auth.principal,
      { agent: "claude-code", nativeSessionId: "sess-full" },
      { directory: dir, now: new Date(baseMs + 303_000) },
    );
    expect(resolvedFull.session?.startedIntoFullMachine).toBe(true);

    const resolvedLegacy = queryLocalPrivateResolveSession(
      auth.principal,
      { agent: "claude-code", nativeSessionId: "sess-legacy" },
      { directory: dir, now: new Date(baseMs + 304_000) },
    );
    expect(resolvedLegacy.session?.startedIntoFullMachine).toBeNull();

    // Seed a machine.load + machine.command in 10:00 hour and advance past 11:00 UTC
    // so Compact Sync v1 builds the closed hour with `machine` populated.
    const sampler = new MachineDaemonSampler({
      getDeviceId: async () => "dev-sync-1",
      observerDeps: {
        readHardware: () => ({
          chip: "Apple M5 Max",
          physicalCores: 18,
          logicalCores: 18,
          memoryBytes: 68_719_476_736,
          platform: "darwin",
          arch: "arm64",
        }),
        sampleLoadAndSwap: () => ({
          load1m: 24.0,
          load5m: 20.0,
          load15m: 15.0,
          swapUsedBytes: 1_073_741_824,
          swapTotalBytes: 4_294_967_296,
        }),
        runPsSnapshot: () => vitestPs(),
        lookupProcessCwds: () => new Map([[5100, "/work/seorak"]]),
        lookupOpenFilePids: () => new Map(),
        readActiveCodexRolloutPaths: () => new Map(),
        pathExists: () => false,
      },
    });
    let vitestPs = psFrom([[5100, 1, 0, 900_000, "00:01", "node", "node /work/seorak/node_modules/.bin/vitest run"]]);
    writeFileSync(
      repoIdentityLedgerPath(),
      JSON.stringify({
        version: 2,
        entries: [
          {
            repoId: REPO_A,
            repoLabel: "seorak",
            rootKey: "1".repeat(64),
            origins: [],
            toplevels: ["/work/seorak"],
          },
        ],
      }),
      "utf8",
    );
    await sampler.tick({ directory: dir, nowMs: baseMs + 585_000, settings: {} as SettingsDocument });
    vitestPs = psFrom([[5100, 1, 60, 900_000, "00:16", "node", "node /work/seorak/node_modules/.bin/vitest run"]]);
    await sampler.tick({
      directory: dir,
      nowMs: baseMs + 600_000,
      settings: {} as SettingsDocument,
    });

    const afterHourMs = Date.parse("2026-11-17T11:05:00.000Z");
    const candidate = buildLocalSyncCandidate({
      directory: dir,
      nowMs: afterHourMs,
    });
    expect(candidate).not.toBeNull();
    expect(candidate?.sessionMachineStarts).toEqual({
      "sess-full": true,
      "sess-quiet": false,
    });
    expect(candidate?.hourMachines?.["2026-11-17T10"]).toMatchObject({
      cpuCores: 18,
      peakLoad1m: 24.0,
      peakSwapBytes: 1_073_741_824,
      heavyCommandCount: 1,
    });

    // Verify full wire serialization through buildCompactSyncBatch + parseCompactSyncBatch
    // + acknowledgeLocalSyncCandidate.
    const encoded = buildCompactSyncBatch(candidate!, {
      installationId: "inst-1",
      sequence: 1,
      previousBatchSha256: null,
      createdAt: "2026-11-17T11:05:00.000Z",
      directory: dir,
    });
    const parsedBatch = parseCompactSyncBatch(encoded);
    expect(parsedBatch).not.toBeNull();
    expect(
      parsedBatch?.sessions.find((s) => s.streamId === "sess-full")
        ?.startedIntoFullMachine,
    ).toBe(true);
    expect(
      parsedBatch?.sessions.find((s) => s.streamId === "sess-quiet")
        ?.startedIntoFullMachine,
    ).toBe(false);
    expect(
      parsedBatch?.sessions.find((s) => s.streamId === "sess-legacy")
        ?.startedIntoFullMachine,
    ).toBeUndefined();
    expect(parsedBatch?.hours[0]?.machine?.cpuCores).toBe(18);

    acknowledgeLocalSyncCandidate(candidate!, dir);
    expect(
      buildLocalSyncCandidate({ directory: dir, nowMs: afterHourMs }),
    ).toBeNull();
  });

  it("stores one machine.load row for an hour however often it changes, limits machine.command to at most two snapshots per run, emits start snapshots at the 1-core floor, and leaves unjoinable adapters out of byAgent", async () => {
    const dir = createSandbox();
    const hourStart = Date.parse("2026-11-17T14:00:00.000Z");

    writeFileSync(
      repoIdentityLedgerPath(),
      JSON.stringify({
        version: 2,
        entries: [
          {
            repoId: REPO_A,
            repoLabel: "seorak",
            rootKey: "1".repeat(64),
            origins: [],
            toplevels: ["/work/seorak"],
          },
        ],
      }),
      "utf8",
    );

    // Log a session from an adapter without process-join support (`future-agent`)
    // and bind a PID anyway to verify the observer refuses to join it and counts
    // its repo work as unlogged load instead of per-agent load.
    appendLocalEvent(
      makeSessionStart(
        "sess-unjoinable",
        REPO_A,
        "seorak",
        new Date(hourStart - 30_000).toISOString(),
        { agent: "future-agent" },
      ),
      dir,
      hourStart,
    );
    recordLocalSessionPid(
      {
        sessionId: "sess-unjoinable",
        pid: 7000,
        startedAtMs: hourStart - 30_000,
        source: "hook",
      },
      { directory: dir, nowMs: hourStart, replaceExisting: true },
    );

    let load1m = 6.0;
    let cumulativeCpu = 0;
    let runAlive = true;
    let nowMs = hourStart;
    const sampler = new MachineDaemonSampler({
      getDeviceId: async () => "dev-cap-test",
      observerDeps: {
        readHardware: () => ({
          chip: "Apple M4 Pro",
          physicalCores: 12,
          logicalCores: 12,
          memoryBytes: 25_769_803_776,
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
        runPsSnapshot: () => {
          const rows: PsRow[] = [[7000, 1, 2, 100_000, "01:00", "future", "future"]];
          if (runAlive) {
            const elapsedSec = Math.max(1, Math.floor((nowMs - hourStart) / 1_000));
            const mm = String(Math.floor(elapsedSec / 60)).padStart(2, "0");
            const ss = String(elapsedSec % 60).padStart(2, "0");
            // 1.2 cores (>= 1.0 heavy floor, < 2.0 default nudge threshold) under pid 7000.
            rows.push([
              7010,
              7000,
              cumulativeCpu,
              300_000,
              `${mm}:${ss}`,
              "cargo",
              "cargo test",
            ]);
          }
          return psFrom(rows)();
        },
        lookupProcessCwds: () => new Map([[7000, "/work/seorak"], [7010, "/work/seorak"]]),
        lookupOpenFilePids: () => new Map(),
        readActiveCodexRolloutPaths: () => new Map(),
        pathExists: () => false,
      },
    });

    // Baseline at 14:00:00Z.
    await sampler.tick({ directory: dir, nowMs: hourStart, settings: {} as SettingsDocument });

    // Drive 55 ticks (15s apart -> ~13m45s, crossing the old 10m heartbeat) inside
    // 14:00 UTC, alternating load across 12 cores on every tick to maximize triggers.
    for (let i = 1; i <= 55; i += 1) {
      nowMs = hourStart + i * 15_000;
      cumulativeCpu += 18; // 18 core-s / 15s = 1.2 cores
      load1m = i % 2 === 1 ? 14.0 : 6.0;
      await sampler.tick({ directory: dir, nowMs, settings: {} as SettingsDocument });
    }

    // End the 1.2-core cargo:test run on tick 56 inside the same hour.
    runAlive = false;
    nowMs = hourStart + 56 * 15_000;
    await sampler.tick({ directory: dir, nowMs, settings: {} as SettingsDocument });

    // Jump cleanly to 14:59:50Z (in 60s steps so maxGapSeconds does not reset) and
    // cross 15:00:00Z so the row for 14:00 UTC is stored.
    while (nowMs < hourStart + 3_590_000) {
      nowMs = Math.min(hourStart + 3_590_000, nowMs + 60_000);
      await sampler.tick({ directory: dir, nowMs, settings: {} as SettingsDocument });
    }
    await sampler.tick({ directory: dir, nowMs: hourStart + 3_605_000, settings: {} as SettingsDocument });

    const database = openLocalHistory(dir);
    let loadEvents14: MachineLoadEvent[] = [];
    let commandEvents: MachineCommandEvent[] = [];
    let parsedLoadRows = 0;
    try {
      const rows = database
        .prepare("SELECT payload_json FROM local_event ORDER BY local_seq")
        .all() as Array<{ payload_json: string }>;
      for (const row of rows) {
        const parsed = parseSessionEvent(JSON.parse(row.payload_json));
        if (parsed?.kind === "machine.load" && parsed.bucket === "2026-11-17T14:00:00.000Z") {
          loadEvents14.push(parsed);
        } else if (parsed?.kind === "machine.command") {
          commandEvents.push(parsed);
        }
      }
      const newest = rows.find((row) => row.payload_json.startsWith('{"kind":"machine.load"'))!;
      const older = {
        ...(JSON.parse(newest.payload_json) as MachineLoadEvent),
        eventId: "0f-older",
        at: "2026-11-17T14:30:00.000Z",
      };
      newestMachineEvents(
        () => [{ payload_json: JSON.stringify(older) }, ...rows],
        (payload) => {
          const event = parseStoredEvent(payload, NO_USAGE_SHOWN);
          if (event?.kind === "machine.load") parsedLoadRows += 1;
          return event;
        },
        "9999",
      );
    } finally {
      database.close();
    }

    // One row for 14:00 UTC, stored when the hour ended.
    expect(loadEvents14.length).toBe(1);
    expect(loadEvents14.at(-1)?.at).toBe("2026-11-17T14:59:59.999Z");
    // A window fold reads a load row's hour from its text alone, which holds only
    // while the observer writes its keys in the order that read expects. So an
    // older row of the hour, like those earlier builds left, is never parsed.
    expect(parsedLoadRows).toBe(1);

    // Heavy run emitted at most 2 snapshots: start (endedAt null, with load1mAtStart
    // recorded despite 1.2 cores < 2 default nudge floor) and completion (endedAt non-null).
    expect(commandEvents).toHaveLength(2);
    expect(commandEvents[0]?.endedAt).toBeNull();
    expect(commandEvents[0]?.peakCores).toBeCloseTo(1.2);
    expect(commandEvents[0]?.load1mAtStart).toBe(14.0);
    expect(commandEvents[0]?.joinedSessionId).toBeNull();
    expect(commandEvents[0]?.agent).toBeNull();
    expect(commandEvents[1]?.endedAt).not.toBeNull();

    // Unjoinable adapter (`future-agent`) is absent from machine.byAgent and its
    // repo CPU counted as unloggedCoreSeconds, never loggedCoreSeconds.
    const overview = buildLocalOverview({
      directory: dir,
      rangeDays: 7,
      nowMs: hourStart + 3_606_000,
    });
    expect(overview.machine.byAgent).toEqual([]);
    const repoSlice = overview.machine.byProject.find((p) => p.repoId === REPO_A);
    expect(repoSlice?.loggedCoreSeconds).toBe(0);
    expect(repoSlice?.unloggedCoreSeconds).toBeGreaterThan(900);
  });
});
