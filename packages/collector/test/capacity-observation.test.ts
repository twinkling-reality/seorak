import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SettingsDocument } from "@seorak/types";
import { afterEach, describe, expect, it } from "vitest";
import type { MachineLoadEvent, SessionEvent } from "@seorak/types";
import {
  CAPACITY_IDLE_AFTER_MS,
  observeCapacity,
  readCapacity,
  type CapacityObservationOptions,
} from "../src/capacity-observation.ts";
import { recordLocalSessionPid, writeLocalMachineHourState } from "../src/local-machine-store.ts";
import { MachineDaemonSampler } from "../src/machine-daemon.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { localHistoryDatabasePath } from "../src/paths.ts";

const GiB = 1024 ** 3;
const REPO = "a".repeat(64);
const NOW = Date.parse("2026-12-06T21:05:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const minutes = (n: number) => n * 60_000;

const tempDirs: string[] = [];
function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-capacity-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function start(sessionId: string, atMs: number, parentSessionId?: string): SessionEvent {
  return {
    kind: "session.start",
    eventId: `${sessionId}-start`,
    sessionId,
    at: iso(atMs),
    repoId: REPO,
    repoLabel: "seorak",
    agent: "claude-code",
    agentVersion: "1.0.0",
    ...(parentSessionId === undefined ? {} : { parentSessionId, rootSessionId: parentSessionId }),
  } as SessionEvent;
}

function call(sessionId: string, atMs: number): SessionEvent {
  return {
    kind: "tool.call",
    eventId: `${sessionId}-call-${atMs}`,
    sessionId,
    at: iso(atMs),
    toolName: "Read",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  } as SessionEvent;
}

function end(sessionId: string, atMs: number): SessionEvent {
  return {
    kind: "session.end",
    eventId: `${sessionId}-end`,
    sessionId,
    at: iso(atMs),
    reason: "clear",
  } as SessionEvent;
}

function load(atMs: number, swapBytes: number | null): MachineLoadEvent {
  const at = iso(atMs);
  return {
    kind: "machine.load",
    eventId: `machine-${at}`,
    sessionId: "machine:dev",
    at,
    deviceId: "dev",
    bucket: `${at.slice(0, 13)}:00:00.000Z`,
    hardware: {
      chip: "Apple M5 Max",
      physicalCores: 18,
      logicalCores: 18,
      memoryBytes: 64 * GiB,
      platform: "darwin",
      arch: "arm64",
    },
    latestLoad1m: 4,
    latestSwapUsedBytes: swapBytes,
    observedSeconds: 600,
    saturatedSeconds: 0,
    peakLoad1m: 4,
    peakAt: at,
    peakSwapBytes: swapBytes,
    unattributedCoreSeconds: 0,
    byProject: [],
    byAgent: [],
    saturationWindows: [],
  };
}

function hourState(
  bucket: string,
  options: {
    swapBytes: number | null;
    closed?: Array<{ startedAt: string; endedAt: string; durationSeconds: number }>;
    active?: { startedAtMs: number; endedAtMs: number; durationSeconds: number } | null;
  },
): string {
  return JSON.stringify({
    version: 1,
    bucket,
    hardware: { logicalCores: 18 },
    observedSeconds: 600,
    saturatedSeconds: 0,
    latestLoad1m: 4,
    latestSwapUsedBytes: options.swapBytes,
    peakLoad1m: 4,
    peakAt: null,
    peakSwapBytes: null,
    unattributedCoreSeconds: 0,
    byProject: {},
    byAgent: {},
    closedWindows: (options.closed ?? []).map((window) => ({
      ...window,
      peakLoad1m: 20,
      avgLoad1m: 19,
      peakSwapBytes: null,
      repoIds: [],
      agents: [],
    })),
    activeWindow:
      options.active === undefined || options.active === null
        ? null
        : {
            ...options.active,
            peakLoad1m: 20,
            loadWeightedSum: 0,
            peakSwapBytes: null,
            repoIds: [],
            agents: [],
          },
    lastEmittedAtMs: 0,
    emittedSnapshots: 1,
  });
}

/** `ps -axo pid=,ppid=,rss=,etime=,args=` at NOW. */
const PS = [
  "    1     0   10000 10-00:00:00 /sbin/launchd",
  // live-active's host and its MCP server and a test run.
  "  500     1  400000  01:06:00 /Users/dev/.local/bin/claude",
  "  501   500  100000     30:00 npm exec @playwright/mcp@latest",
  "  502   500    2000     00:05 /bin/zsh -c npm test",
  // idle-open's host and its MCP server.
  "  600     1  300000  06:06:00 /Users/dev/.local/bin/claude",
  "  601   600   60000  06:00:00 uv tool uvx mcp-server-fetch",
  // pid 800 now belongs to a process that started after reused-pid's host.
  "  800     1   50000     05:00 /usr/bin/some-daemon",
].join("\n");

const TREE_500 = (400_000 + 100_000 + 2_000) * 1024;
const TREE_600 = (300_000 + 60_000) * 1024;

function seed(dir: string): void {
  openLocalHistory(dir).close();
  appendLocalEvents(
    [
      start("live-active", NOW - minutes(65)),
      call("live-active", NOW - minutes(5)),
      start("idle-open", NOW - minutes(6 * 60 + 5)),
      call("idle-open", NOW - minutes(3 * 60 + 5)),
      start("host-gone", NOW - minutes(6 * 60)),
      call("host-gone", NOW - minutes(3 * 60)),
      start("recent-unbound", NOW - minutes(40)),
      call("recent-unbound", NOW - minutes(15)),
      start("ended", NOW - minutes(65)),
      end("ended", NOW - minutes(35)),
      start("subagent", NOW - minutes(10), "live-active"),
      call("subagent", NOW - minutes(1)),
      start("reused-pid", NOW - minutes(5 * 60)),
      call("reused-pid", NOW - minutes(4 * 60)),
      load(NOW - minutes(35), 0.5 * GiB),
      load(NOW - minutes(10), 1 * GiB),
      load(NOW - minutes(4), 1.5 * GiB),
    ],
    dir,
    NOW,
  );
  const bind = (sessionId: string, pid: number, startedAtMs: number) =>
    recordLocalSessionPid(
      { sessionId, pid, startedAtMs, source: "hook" },
      { directory: dir, nowMs: NOW, replaceExisting: true },
    );
  bind("live-active", 500, NOW - minutes(66));
  bind("idle-open", 600, NOW - minutes(6 * 60 + 6));
  bind("host-gone", 700, NOW - minutes(6 * 60));
  bind("ended", 500, NOW - minutes(66));
  bind("reused-pid", 800, NOW - minutes(5 * 60));
  // The previous hour closed with one saturation episode, 20:40 to 20:55.
  writeLocalMachineHourState(
    "2026-12-06T20",
    hourState("2026-12-06T20", {
      swapBytes: 1.2 * GiB,
      closed: [
        {
          startedAt: "2026-12-06T20:40:00.000Z",
          endedAt: "2026-12-06T20:55:00.000Z",
          durationSeconds: 900,
        },
      ],
    }),
    { directory: dir, nowMs: Date.parse("2026-12-06T20:59:59.999Z") },
  );
  // This hour: one closed minute and one episode still running.
  writeLocalMachineHourState(
    "2026-12-06T21",
    hourState("2026-12-06T21", {
      swapBytes: 1.9 * GiB,
      closed: [
        {
          startedAt: "2026-12-06T21:00:00.000Z",
          endedAt: "2026-12-06T21:01:00.000Z",
          durationSeconds: 60,
        },
      ],
      active: {
        startedAtMs: Date.parse("2026-12-06T21:03:00.000Z"),
        endedAtMs: Date.parse("2026-12-06T21:04:50.000Z"),
        durationSeconds: 110,
      },
    }),
    { directory: dir, nowMs: NOW - 10_000 },
  );
}

function options(dir: string, overrides: Partial<CapacityObservationOptions> = {}): CapacityObservationOptions {
  return {
    directory: dir,
    nowMs: NOW,
    env: {},
    sampleMemory: () => ({
      totalBytes: 64 * GiB,
      availableBytes: 30 * GiB,
      compressedBytes: 3 * GiB,
      pressure: "normal",
    }),
    sampleLoadAndSwap: () => ({
      load1m: 4,
      load5m: 4,
      load15m: 4,
      swapUsedBytes: 2 * GiB,
      swapTotalBytes: 4 * GiB,
    }),
    readHardware: () => ({
      chip: "Apple M5 Max",
      logicalCores: 18,
      physicalCores: 18,
      memoryBytes: 64 * GiB,
      platform: "darwin",
      arch: "arm64",
    }),
    runPs: () => PS,
    readVolume: () => ({ freeBytes: 500 * GiB, totalBytes: 900 * GiB }),
    ...overrides,
  };
}

describe("observeCapacity", () => {
  it("reads one observation from a fresh sample, the observer's history, and one ps snapshot", () => {
    const dir = createTempDir();
    seed(dir);
    expect(observeCapacity(options(dir, { requested: 2 }))).toEqual({
      requested: 2,
      memory: {
        totalBytes: 64 * GiB,
        availableBytes: 30 * GiB,
        compressedBytes: 3 * GiB,
        pressure: "normal",
      },
      swap: {
        usedBytes: 2 * GiB,
        totalBytes: 4 * GiB,
        // Against the row closest to 10 minutes old: 1 GiB more in 10 minutes.
        growthBytesPerMinute: Math.round((1 * GiB) / 10),
      },
      cpu: {
        load1m: 4,
        logicalCores: 18,
        // 20:50 to 20:55 of the closed episode, 21:00 to 21:01, and 21:03 to 21:04:50.
        saturatedSecondsLast15m: 300 + 60 + 110,
      },
      disk: { volumeFreeBytes: 500 * GiB, volumeTotalBytes: 900 * GiB, reclaimableSafeBytes: null },
      sessions: {
        // live-active (recent event), idle-open (host alive), recent-unbound (recent event).
        live: 3,
        idle: 1,
        mcpServers: 2,
        perSessionMemoryBytes: Math.round((TREE_500 + TREE_600) / 2),
        idleHeldMemoryBytes: TREE_600,
      },
      observedAt: iso(NOW),
      stale: false,
    });
  });

  it("turns the observation into a verdict: 470 of the last 900 seconds saturated waits on cpu", () => {
    const dir = createTempDir();
    seed(dir);
    const reading = readCapacity(options(dir));
    expect([reading.verdict, reading.allowedNow, reading.binding, reading.reasons]).toEqual([
      "wait",
      0,
      "cpu",
      ["sustained_saturation"],
    ]);
  });

  it("calls a session idle once it has been quiet for two hours", () => {
    expect(CAPACITY_IDLE_AFTER_MS).toBe(2 * 60 * 60_000);
  });

  it("measures swap growth against the newest sample's own age when no sample is near 10 minutes old", () => {
    const dir = createTempDir();
    openLocalHistory(dir).close();
    // Whole bytes: the event schema takes nothing else.
    const newestSwapBytes = Math.round(1.8 * GiB);
    appendLocalEvents([load(NOW - minutes(2), newestSwapBytes), load(NOW - minutes(95), Math.round(0.1 * GiB))], dir, NOW);
    writeLocalMachineHourState(
      "2026-12-06T21",
      hourState("2026-12-06T21", { swapBytes: 1.9 * GiB }),
      { directory: dir, nowMs: NOW - 5_000 },
    );
    const observation = observeCapacity(options(dir));
    // From the 2 GiB in use now, against the newest sample over its own two minutes.
    expect(observation.swap.growthBytesPerMinute).toBe(Math.round((2 * GiB - newestSwapBytes) / 2));
    expect(observation.cpu.saturatedSecondsLast15m).toBe(0);
    expect(observation.stale).toBe(false);
  });

  it("is stale once the observer's newest sample is older than two observer intervals", () => {
    const dir = createTempDir();
    openLocalHistory(dir).close();
    writeLocalMachineHourState(
      "2026-12-06T21",
      hourState("2026-12-06T21", { swapBytes: 1 * GiB }),
      { directory: dir, nowMs: NOW - 31_000 },
    );
    expect(observeCapacity(options(dir)).stale).toBe(true);
    expect(readCapacity(options(dir)).verdict).toBe("unknown");
    // A slower observer, configured the way the daemon reads it, has more room.
    expect(
      observeCapacity(options(dir, { env: { SEORAK_MACHINE_POLL_MS: "60000" } })).stale,
    ).toBe(false);
  });

  it("with no history at all reports stale and unmeasured trends, never zero", () => {
    const dir = createTempDir();
    const observation = observeCapacity(options(dir));
    expect(observation.stale).toBe(true);
    expect(observation.swap.growthBytesPerMinute).toBeNull();
    expect(observation.cpu.saturatedSecondsLast15m).toBeNull();
    expect(observation.sessions).toEqual({
      live: 0,
      idle: 0,
      mcpServers: 0,
      perSessionMemoryBytes: null,
      idleHeldMemoryBytes: 0,
    });
    expect(readCapacity(options(dir)).reasons).toEqual(["unobserved"]);
  });

  it("is unobserved when ps, memory, or the hardware profile cannot be read", () => {
    const dir = createTempDir();
    seed(dir);
    const noPs = observeCapacity(options(dir, { runPs: () => null }));
    expect(noPs.observedAt).toBeNull();
    expect(noPs.sessions.perSessionMemoryBytes).toBeNull();
    expect(noPs.sessions.idleHeldMemoryBytes).toBeNull();
    expect(observeCapacity(options(dir, { sampleMemory: () => null })).observedAt).toBeNull();
    expect(
      observeCapacity(
        options(dir, {
          sampleMemory: () => ({
            totalBytes: 64 * GiB,
            availableBytes: null,
            compressedBytes: null,
            pressure: null,
          }),
        }),
      ).observedAt,
    ).toBeNull();
    expect(observeCapacity(options(dir, { readHardware: () => null })).observedAt).toBeNull();
    expect(readCapacity(options(dir, { runPs: () => null })).verdict).toBe("unknown");
  });

  it("carries the reclaimable safe bytes the footprint reports", () => {
    const dir = createTempDir();
    seed(dir);
    expect(
      observeCapacity(options(dir, { reclaimableSafeBytes: () => 12 * GiB })).disk
        .reclaimableSafeBytes,
    ).toBe(12 * GiB);
  });

  it("does not create a history database it was only asked to read", () => {
    const dir = createTempDir();
    observeCapacity(options(dir));
    expect(existsSync(localHistoryDatabasePath(dir))).toBe(false);
  });

  it("refuses a requested count outside 1..32", () => {
    const dir = createTempDir();
    expect(() => readCapacity(options(dir, { requested: 0 }))).toThrow(RangeError);
  });
});

describe("observeCapacity against the machine daemon's own writes", () => {
  it("reads the heartbeat, saturation episodes, and swap trend the sampler persists, across an hour boundary", async () => {
    const dir = createTempDir();
    openLocalHistory(dir).close();
    const MiB = 1024 ** 2;
    const t0 = Date.parse("2026-12-06T20:56:00.000Z");
    const swapAt = (atMs: number) => 2 * GiB + Math.round(((atMs - t0) / 60_000) * 100 * MiB);
    const hardware = {
      chip: "Apple M5 Max",
      physicalCores: 18,
      logicalCores: 18,
      memoryBytes: 64 * GiB,
      platform: "darwin" as const,
      arch: "arm64",
    };
    let atMs = t0;
    let load1m = 30;
    const sampler = new MachineDaemonSampler({
      getDeviceId: async () => "dev",
      pollMs: 60_000,
      observerDeps: {
        readHardware: () => hardware,
        sampleLoadAndSwap: () => ({
          load1m,
          load5m: load1m,
          load15m: load1m,
          swapUsedBytes: swapAt(atMs),
          swapTotalBytes: 8 * GiB,
        }),
        runPsSnapshot: () => [],
        lookupProcessCwds: () => new Map(),
        lookupOpenFilePids: () => new Map(),
        readActiveCodexRolloutPaths: () => new Map(),
        pathExists: () => false,
      },
    });
    // One tick a minute from 20:56 (the baseline) to 21:08: saturated through
    // 21:02, calm 21:02 to 21:06, saturated again 21:06 to 21:08 and still so.
    for (let minute = 0; minute <= 12; minute += 1) {
      atMs = t0 + minutes(minute);
      load1m = minute <= 6 || minute >= 11 ? 30 : 4;
      await sampler.tick({ directory: dir, nowMs: atMs, settings: {} as SettingsDocument });
    }

    const now = atMs + 10_000;
    const observation = observeCapacity(
      options(dir, {
        nowMs: now,
        env: { SEORAK_MACHINE_POLL_MS: "60000" },
        runPs: () => "",
        sampleLoadAndSwap: () => ({
          load1m: 30,
          load5m: 30,
          load15m: 30,
          swapUsedBytes: swapAt(now),
          swapTotalBytes: 8 * GiB,
        }),
      }),
    );
    expect(observation.stale).toBe(false);
    expect(observation.observedAt).toBe(iso(now));
    // 20:56 to 21:00 closed by the hour boundary, 21:00 to 21:02, and the
    // episode open since 21:06.
    expect(observation.cpu.saturatedSecondsLast15m).toBe(240 + 120 + 120);
    // Linear growth reads as its own slope against whichever snapshot is the reference.
    expect(observation.swap.growthBytesPerMinute).toBeCloseTo(100 * MiB, -3);

    // The heartbeat is the sampler's last write: two poll intervals later it is stale.
    expect(
      observeCapacity(
        options(dir, { nowMs: atMs + 120_001, env: { SEORAK_MACHINE_POLL_MS: "60000" }, runPs: () => "" }),
      ).stale,
    ).toBe(true);
  });
});
