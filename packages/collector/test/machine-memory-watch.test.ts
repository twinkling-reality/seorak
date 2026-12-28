import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_THRESHOLDS,
  parseSignalBody,
  type SettingsDocument,
} from "@seorak/types";
import {
  DEFAULT_CAPACITY_SETTINGS,
  evaluateCapacity,
  type CapacityObservation,
} from "../src/capacity.ts";
import {
  DEFAULT_MACHINE_MEMORY_HYSTERESIS,
  MachineMemoryHysteresisTracker,
  capacitySettingsFromThresholds,
  evaluateLocalMachineMemory,
  listLocalInterventions,
  recordLocalMachineMemoryReading,
} from "../src/local-intervention.ts";
import { createLocalPlaneServer } from "../src/local-plane.ts";
import { recordLocalSessionPid } from "../src/local-machine-store.ts";
import { appendLocalEvent } from "../src/local-store.ts";
import { MachineDaemonSampler } from "../src/machine-daemon.ts";
import type { LocalHardwareProfile } from "../src/machine-hardware.ts";
import { actionInboxDirectory } from "../src/paths.ts";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const NOW_MS = Date.parse("2026-12-19T15:00:00.000Z");

const HARDWARE: LocalHardwareProfile = {
  platform: "darwin",
  arch: "arm64",
  chip: "Apple M4 Pro",
  physicalCores: 12,
  logicalCores: 12,
  memoryBytes: 32 * GIB,
};

function settingsDoc(
  overrides: Partial<SettingsDocument["notifications"]> = {},
): SettingsDocument {
  return {
    capture: {},
    notifications: {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      ...overrides,
    },
    liveActivity: {},
    projectThemes: {},
    projectMerges: {},
    projectArchive: {},
    calendar: { timeZone: null },
  };
}

function healthyObservation(
  overrides: {
    memory?: Partial<CapacityObservation["memory"]>;
    swap?: Partial<CapacityObservation["swap"]>;
    cpu?: Partial<CapacityObservation["cpu"]>;
    disk?: Partial<CapacityObservation["disk"]>;
    sessions?: Partial<CapacityObservation["sessions"]>;
    stale?: boolean;
    observedAt?: string | null;
  } = {},
): CapacityObservation {
  return {
    requested: 1,
    memory: {
      totalBytes: 32 * GIB,
      availableBytes: 14 * GIB,
      compressedBytes: 2 * GIB,
      pressure: "normal",
      ...overrides.memory,
    },
    swap: {
      usedBytes: 256 * MIB,
      totalBytes: 4 * GIB,
      growthBytesPerMinute: 0,
      ...overrides.swap,
    },
    cpu: {
      load1m: 2.5,
      logicalCores: 12,
      saturatedSecondsLast15m: 0,
      ...overrides.cpu,
    },
    disk: {
      volumeFreeBytes: 200 * GIB,
      volumeTotalBytes: 1000 * GIB,
      reclaimableSafeBytes: null,
      ...overrides.disk,
    },
    sessions: {
      live: 1,
      idle: 0,
      mcpServers: 0,
      perSessionMemoryBytes: 1 * GIB,
      idleHeldMemoryBytes: 0,
      ...overrides.sessions,
    },
    observedAt: overrides.observedAt === undefined ? new Date(NOW_MS).toISOString() : overrides.observedAt,
    stale: overrides.stale ?? false,
  };
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("machine_memory threshold parity with evaluateCapacity", () => {
  it("matches DEFAULT_CAPACITY_SETTINGS byte-for-byte with DEFAULT_THRESHOLDS", () => {
    expect(capacitySettingsFromThresholds(DEFAULT_THRESHOLDS)).toEqual(
      DEFAULT_CAPACITY_SETTINGS,
    );
  });

  it("fires on critical macOS memory pressure and ignores warn-only pressure", () => {
    const warnObs = healthyObservation({ memory: { pressure: "warn", availableBytes: 12 * GIB } });
    expect(evaluateCapacity(warnObs, DEFAULT_CAPACITY_SETTINGS).verdict).toBe("go");
    expect(evaluateLocalMachineMemory(warnObs, DEFAULT_THRESHOLDS, NOW_MS).fire).toBeNull();

    const criticalObs = healthyObservation({
      memory: { pressure: "critical", availableBytes: 2.4 * GIB },
    });
    const res = evaluateLocalMachineMemory(criticalObs, DEFAULT_THRESHOLDS, NOW_MS);
    expect(res.reading.verdict).toBe("wait");
    expect(res.reading.binding).toBe("memory");
    expect(res.fire).not.toBeNull();
    expect(res.fire?.kind).toBe("machine_memory");
    expect(res.fire?.sessionId).toBe("");
    expect(res.fire?.repoId).toBe("");
    expect(res.fire?.project).toBe("This machine");
    expect(res.fire?.deepLink).toBe("seorak://footprint");
    expect(parseSignalBody(res.fire!.body, "machine_memory")).toEqual({
      signalId: "machine_memory",
      trigger: "memory_pressure_critical",
      availableGiB: 2.4,
    });
  });

  it("fires when available memory drops below reserve or cannot fit another session", () => {
    // 32 GiB RAM -> reserve is max(4 GiB, 3.2 GiB) = 4 GiB.
    const belowReserve = healthyObservation({
      memory: { availableBytes: 3.1 * GIB, pressure: "normal" },
    });
    const r1 = evaluateLocalMachineMemory(belowReserve, DEFAULT_THRESHOLDS, NOW_MS);
    expect(r1.fire).not.toBeNull();
    expect(parseSignalBody(r1.fire!.body, "machine_memory")).toEqual({
      signalId: "machine_memory",
      trigger: "memory_below_reserve",
      availableGiB: 3.1,
      reserveGiB: 4,
      belowReserve: true,
    });

    // Above 4 GiB reserve (4.5 GiB), but session size is 1 GiB so fitByMemory === 0.
    const noRoom = healthyObservation({
      memory: { availableBytes: 4.5 * GIB, pressure: "normal" },
      sessions: { perSessionMemoryBytes: 1 * GIB },
    });
    const r2 = evaluateLocalMachineMemory(noRoom, DEFAULT_THRESHOLDS, NOW_MS);
    expect(r2.reading.verdict).toBe("wait");
    expect(r2.reading.reasons).toContain("memory_below_reserve");
    expect(parseSignalBody(r2.fire!.body, "machine_memory")).toEqual({
      signalId: "machine_memory",
      trigger: "memory_below_reserve",
      availableGiB: 4.5,
      reserveGiB: 4,
      belowReserve: false,
    });

    // At 5.2 GiB with 1 GiB session, fitByMemory === 1 -> go, does not fire.
    const fits = healthyObservation({
      memory: { availableBytes: 5.2 * GIB, pressure: "normal" },
    });
    expect(evaluateLocalMachineMemory(fits, DEFAULT_THRESHOLDS, NOW_MS).fire).toBeNull();
  });

  it("fires on 10-minute swap growth > 256 MiB/min and swap > 50% capacity", () => {
    const atLimit = healthyObservation({
      swap: { growthBytesPerMinute: 256 * MIB },
    });
    expect(evaluateLocalMachineMemory(atLimit, DEFAULT_THRESHOLDS, NOW_MS).fire).toBeNull();

    const growing = healthyObservation({
      swap: { growthBytesPerMinute: 340 * MIB },
      memory: { availableBytes: 8.5 * GIB },
    });
    const rGrow = evaluateLocalMachineMemory(growing, DEFAULT_THRESHOLDS, NOW_MS);
    expect(rGrow.reading.binding).toBe("swap");
    expect(parseSignalBody(rGrow.fire!.body, "machine_memory")).toEqual({
      signalId: "machine_memory",
      trigger: "swap_growing",
      swapGrowthMiBPerMin: 340,
      availableGiB: 8.5,
    });

    const highSwap = healthyObservation({
      swap: { usedBytes: 3 * GIB, totalBytes: 4 * GIB, growthBytesPerMinute: 0 },
      memory: { availableBytes: 7.2 * GIB },
    });
    const rHigh = evaluateLocalMachineMemory(highSwap, DEFAULT_THRESHOLDS, NOW_MS);
    expect(rHigh.reading.binding).toBe("swap");
    expect(parseSignalBody(rHigh.fire!.body, "machine_memory")).toEqual({
      signalId: "machine_memory",
      trigger: "swap_high",
      swapUsedPercent: 75,
      availableGiB: 7.2,
    });
  });

  it("includes idle sessions holding resident memory in the fire body and round-trips", () => {
    const obs = healthyObservation({
      memory: { availableBytes: 2.8 * GIB, pressure: "critical" },
      sessions: {
        live: 3,
        idle: 2,
        perSessionMemoryBytes: 1.5 * GIB,
        idleHeldMemoryBytes: 3.6 * GIB,
      },
    });
    const res = evaluateLocalMachineMemory(obs, DEFAULT_THRESHOLDS, NOW_MS);
    expect(res.reading.reasons).toContain("idle_sessions_holding_memory");
    expect(res.fire?.body).toContain("2 idle sessions holding 3.6 GiB.");
    expect(parseSignalBody(res.fire!.body, "machine_memory")).toEqual({
      signalId: "machine_memory",
      trigger: "memory_pressure_critical",
      availableGiB: 2.8,
      idleSessions: 2,
      idleHeldGiB: 3.6,
    });
  });

  it("does not fire on CPU-only, disk-only, or unknown/stale capacity readings", () => {
    const cpuWait = healthyObservation({
      cpu: { saturatedSecondsLast15m: 600 },
    });
    expect(evaluateCapacity(cpuWait, DEFAULT_CAPACITY_SETTINGS).binding).toBe("cpu");
    expect(evaluateLocalMachineMemory(cpuWait, DEFAULT_THRESHOLDS, NOW_MS).fire).toBeNull();

    const diskWait = healthyObservation({
      disk: { volumeFreeBytes: 5 * GIB, volumeTotalBytes: 1000 * GIB },
    });
    expect(evaluateCapacity(diskWait, DEFAULT_CAPACITY_SETTINGS).binding).toBe("disk");
    expect(evaluateLocalMachineMemory(diskWait, DEFAULT_THRESHOLDS, NOW_MS).fire).toBeNull();

    const stale = healthyObservation({
      memory: { pressure: "critical", availableBytes: 1 * GIB },
      stale: true,
    });
    expect(evaluateLocalMachineMemory(stale, DEFAULT_THRESHOLDS, NOW_MS).fire).toBeNull();

    const missingSwapGrowth = healthyObservation({
      memory: { pressure: "critical", availableBytes: 1 * GIB },
      swap: { growthBytesPerMinute: null },
    });
    expect(
      evaluateLocalMachineMemory(missingSwapGrowth, DEFAULT_THRESHOLDS, NOW_MS).fire,
    ).toBeNull();
  });

  it("honors custom threshold overrides for memory reserve and swap growth", () => {
    const customThresholds = {
      ...DEFAULT_THRESHOLDS,
      machineMemoryReserveGiB: 8,
      machineSwapGrowthMiBPerMin: 128,
    };
    const obsReserve = healthyObservation({ memory: { availableBytes: 7.5 * GIB } });
    expect(evaluateLocalMachineMemory(obsReserve, DEFAULT_THRESHOLDS, NOW_MS).fire).toBeNull();
    const reserveFire = evaluateLocalMachineMemory(obsReserve, customThresholds, NOW_MS).fire;
    expect(reserveFire).not.toBeNull();
    expect(parseSignalBody(reserveFire!.body, "machine_memory")).toEqual({
      signalId: "machine_memory",
      trigger: "memory_below_reserve",
      availableGiB: 7.5,
      reserveGiB: 8,
      belowReserve: true,
    });

    const obsSwap = healthyObservation({ swap: { growthBytesPerMinute: 180 * MIB } });
    expect(evaluateLocalMachineMemory(obsSwap, DEFAULT_THRESHOLDS, NOW_MS).fire).toBeNull();
    const swapFire = evaluateLocalMachineMemory(obsSwap, customThresholds, NOW_MS).fire;
    expect(swapFire).not.toBeNull();
    expect(parseSignalBody(swapFire!.body, "machine_memory")).toEqual({
      signalId: "machine_memory",
      trigger: "swap_growing",
      swapGrowthMiBPerMin: 180,
      availableGiB: 14,
    });
  });
});

describe("MachineMemoryHysteresisTracker hysteresis and cooldown", () => {
  const capSettings = DEFAULT_CAPACITY_SETTINGS;

  it("ignores single-tick spikes and alternating oscillations around thresholds", () => {
    const tracker = new MachineMemoryHysteresisTracker({
      confirmTicks: 2,
      clearTicks: 2,
      cooldownMs: 30 * 60_000,
    });
    const breach = evaluateCapacity(
      healthyObservation({ memory: { availableBytes: 3 * GIB } }),
      capSettings,
    );
    const ok = evaluateCapacity(healthyObservation(), capSettings);

    for (let i = 0; i < 6; i += 1) {
      const t = NOW_MS + i * 15_000;
      expect(tracker.observe(i % 2 === 0 ? breach : ok, capSettings, t)).toBe(false);
    }
    expect(tracker.episodeActive).toBe(false);
  });

  it("fires once on sustained breach, latches across deadband jitter, clears after sustained recovery, and enforces cooldown", () => {
    const tracker = new MachineMemoryHysteresisTracker(DEFAULT_MACHINE_MEMORY_HYSTERESIS);
    const breach = evaluateCapacity(
      healthyObservation({ memory: { availableBytes: 3.5 * GIB } }),
      capSettings,
    );
    // Reserve (4 GiB) + session (1 GiB) = 5 GiB; clear margin = 512 MiB -> deadband is [5.0, 5.5) GiB.
    const deadband = evaluateCapacity(
      healthyObservation({ memory: { availableBytes: 5.2 * GIB } }),
      capSettings,
    );
    const recovered = evaluateCapacity(
      healthyObservation({ memory: { availableBytes: 10 * GIB } }),
      capSettings,
    );

    // Tick 1: first breach -> pending confirmation.
    expect(tracker.observe(breach, capSettings, NOW_MS)).toBe(false);
    // Tick 2: confirmed -> fires once and latches.
    expect(tracker.observe(breach, capSettings, NOW_MS + 15_000)).toBe(true);
    expect(tracker.episodeActive).toBe(true);
    // Tick 3: sustained breach -> stays latched, no second fire.
    expect(tracker.observe(breach, capSettings, NOW_MS + 30_000)).toBe(false);

    // Deadband recovery does NOT clear the latch, so dipping back does not re-fire.
    expect(tracker.observe(deadband, capSettings, NOW_MS + 45_000)).toBe(false);
    expect(tracker.observe(deadband, capSettings, NOW_MS + 60_000)).toBe(false);
    expect(tracker.episodeActive).toBe(true);
    expect(tracker.observe(breach, capSettings, NOW_MS + 75_000)).toBe(false);

    // Comfortable recovery for 1 tick is not enough; 2nd tick clears the latch.
    expect(tracker.observe(recovered, capSettings, NOW_MS + 90_000)).toBe(false);
    expect(tracker.episodeActive).toBe(true);
    expect(tracker.observe(recovered, capSettings, NOW_MS + 105_000)).toBe(false);
    expect(tracker.episodeActive).toBe(false);

    // Re-breach 5 minutes later (inside 30-min cooldown) is suppressed.
    const tWithinCooldown = NOW_MS + 5 * 60_000;
    expect(tracker.observe(breach, capSettings, tWithinCooldown)).toBe(false);
    expect(tracker.observe(breach, capSettings, tWithinCooldown + 15_000)).toBe(false);

    // Clear again, then re-breach past 30-min cooldown -> fires cleanly.
    expect(tracker.observe(recovered, capSettings, tWithinCooldown + 30_000)).toBe(false);
    expect(tracker.observe(recovered, capSettings, tWithinCooldown + 45_000)).toBe(false);
    const tAfterCooldown = NOW_MS + 31 * 60_000;
    expect(tracker.observe(breach, capSettings, tAfterCooldown)).toBe(false);
    expect(tracker.observe(breach, capSettings, tAfterCooldown + 15_000)).toBe(true);
  });
});

describe("recordLocalMachineMemoryReading settings, quiet hours, and restart dedupe", () => {
  it("suppresses when disabled and holds during quiet hours while still recording in ledger", () => {
    const dir = makeTempDir("seorak-mem-settings-");
    const breachObs = healthyObservation({
      memory: { pressure: "critical", availableBytes: 2.1 * GIB },
    });
    const tracker = new MachineMemoryHysteresisTracker({ confirmTicks: 1, clearTicks: 1 });

    // Disabled -> returns null, writes nothing.
    const disabledSettings = settingsDoc({
      signals: {
        ...DEFAULT_NOTIFICATION_SETTINGS.signals,
        machine_memory: { enabled: false },
      },
    });
    expect(
      recordLocalMachineMemoryReading(disabledSettings, breachObs, tracker, {
        directory: dir,
        nowMs: NOW_MS,
      }),
    ).toBeNull();
    expect(listLocalInterventions({ directory: dir, nowMs: NOW_MS })).toEqual([]);

    // Quiet hours active (14:00 to 16:00 UTC, NOW_MS is 15:00 UTC) -> recorded as held, not delivered.
    const quietSettings = settingsDoc({
      quietHours: { enabled: true, start: "14:00", end: "16:00", tz: "UTC" },
    });
    const deliveredDuringQuiet = recordLocalMachineMemoryReading(
      quietSettings,
      breachObs,
      tracker,
      { directory: dir, nowMs: NOW_MS },
    );
    expect(deliveredDuringQuiet).toBeNull();
    const stored = listLocalInterventions({ directory: dir, nowMs: NOW_MS });
    expect(stored).toHaveLength(1);
    expect(stored[0]?.kind).toBe("machine_memory");
    expect(stored[0]?.held).toBe(true);
  });

  it("enforces durable SQLite cooldown across daemon restarts (fresh tracker instance)", () => {
    const dir = makeTempDir("seorak-mem-restart-");
    const breachObs = healthyObservation({
      memory: { availableBytes: 2.5 * GIB, pressure: "critical" },
    });
    const settings = settingsDoc();

    const firstTracker = new MachineMemoryHysteresisTracker({
      confirmTicks: 1,
      clearTicks: 1,
      cooldownMs: 30 * 60_000,
    });
    const fire1 = recordLocalMachineMemoryReading(settings, breachObs, firstTracker, {
      directory: dir,
      nowMs: NOW_MS,
    });
    expect(fire1?.kind).toBe("machine_memory");

    // Simulate daemon restart 10 minutes later with a fresh in-memory tracker.
    const restartedTracker = new MachineMemoryHysteresisTracker({
      confirmTicks: 1,
      clearTicks: 1,
      cooldownMs: 30 * 60_000,
    });
    const fireWithinCooldown = recordLocalMachineMemoryReading(
      settings,
      breachObs,
      restartedTracker,
      { directory: dir, nowMs: NOW_MS + 10 * 60_000 },
    );
    expect(fireWithinCooldown).toBeNull();
    expect(listLocalInterventions({ directory: dir, nowMs: NOW_MS + 10 * 60_000 })).toHaveLength(1);

    // 31 minutes after first fire, a restarted daemon can record a fresh fire.
    const afterCooldownTracker = new MachineMemoryHysteresisTracker({
      confirmTicks: 1,
      clearTicks: 1,
      cooldownMs: 30 * 60_000,
    });
    const fireAfterCooldown = recordLocalMachineMemoryReading(
      settings,
      breachObs,
      afterCooldownTracker,
      { directory: dir, nowMs: NOW_MS + 31 * 60_000 },
    );
    expect(fireAfterCooldown?.kind).toBe("machine_memory");
    expect(listLocalInterventions({ directory: dir, nowMs: NOW_MS + 31 * 60_000 })).toHaveLength(2);
  });
});

describe("MachineDaemonSampler end-to-end /interventions recording and ADR 008/011 invariants", () => {
  it("records machine_memory fires via MachineDaemonSampler, serves them from GET /interventions, and never kills or queues actions", async () => {
    const dir = makeTempDir("seorak-mem-e2e-");
    const t0 = Date.parse("2026-12-19T15:00:00.000Z");
    const repoId = "a".repeat(64);
    const idleSessionId = "sess-idle-mem";

    // Seed an idle live session (>2h quiet) bound to PID 4100 holding 2.5 GiB RSS,
    // plus a 10-minute-old machine.load sample so swap growth is observed honestly.
    appendLocalEvent(
      {
        kind: "session.start",
        eventId: "ev-idle-start",
        sessionId: idleSessionId,
        at: new Date(t0 - 3 * 60 * 60_000).toISOString(),
        agent: "claude-code",
        agentVersion: "1.0.0",
        repoId,
        repoLabel: "seorak",
      },
      dir,
    );
    recordLocalSessionPid(
      {
        sessionId: idleSessionId,
        pid: 4100,
        startedAtMs: t0 - 3 * 60 * 60_000,
        source: "hook",
      },
      { directory: dir, nowMs: t0 - 3 * 60 * 60_000 },
    );
    appendLocalEvent(
      {
        kind: "machine.load",
        eventId: "ev-load-10m-ago",
        sessionId: "machine:dev-mac",
        at: new Date(t0 - 10 * 60_000).toISOString(),
        deviceId: "dev-mac",
        bucket: "2026-12-19T14:00:00.000Z",
        hardware: HARDWARE,
        latestLoad1m: 2.0,
        latestSwapUsedBytes: 512 * MIB,
        observedSeconds: 300,
        saturatedSeconds: 0,
        peakLoad1m: 3.0,
        peakAt: new Date(t0 - 10 * 60_000).toISOString(),
        peakSwapBytes: 512 * MIB,
        unattributedCoreSeconds: 5,
        byProject: [],
        byAgent: [],
        saturationWindows: [],
      },
      dir,
    );

    const idleStartedAtMs = t0 - 3 * 60 * 60_000;
    const memoryAvailable = 2.6 * GIB;
    const memoryPressure: "normal" | "warn" | "critical" = "critical";
    const swapUsed = 4.5 * GIB;
    let psReads = 0;

    const sampler = new MachineDaemonSampler({
      pollMs: 15_000,
      getDeviceId: async () => "dev-mac",
      observerDeps: {
        platform: () => "darwin",
        readHardware: () => HARDWARE,
        sampleLoadAndSwap: () => ({
          load1m: 3.2,
          load5m: 2.8,
          load15m: 2.4,
          swapUsedBytes: swapUsed,
          swapTotalBytes: 8 * GIB,
        }),
        runPsSnapshot: () => [
          {
            pid: 4100,
            ppid: 1,
            cpuSeconds: 5,
            rssBytes: Math.round(2.5 * GIB),
            // Running since `idleStartedAtMs`, and read every 15 s.
            elapsedSeconds: (t0 - idleStartedAtMs) / 1_000 + 15 * psReads++,
            command: "claude",
            isSystemDaemon: false,
            isShellWrapper: false,
          },
          {
            pid: 5200,
            ppid: 1,
            cpuSeconds: 10,
            rssBytes: 1 * GIB,
            elapsedSeconds: 3_600,
            command: "electron",
            isSystemDaemon: false,
            isShellWrapper: false,
          },
          {
            pid: 5300,
            ppid: 1,
            cpuSeconds: 12,
            rssBytes: 2 * GIB,
            elapsedSeconds: 7_200,
            command: "chrome",
            isSystemDaemon: false,
            isShellWrapper: false,
          },
        ],
        lookupProcessCwds: () => new Map(),
        readActiveCodexRolloutPaths: () => new Map(),
        loadLedger: () => ({ version: 2, entries: [] }),
      },
      capacityDeps: {
        sampleMemory: async () => ({
          totalBytes: 32 * GIB,
          availableBytes: memoryAvailable,
          compressedBytes: 6 * GIB,
          pressure: memoryPressure,
        }),
        readVolume: () => ({
          freeBytes: 200 * GIB,
          totalBytes: 1000 * GIB,
        }),
      },
    });

    const killSpy = vi.spyOn(process, "kill");
    try {
      const settings = settingsDoc();
      // Tick 0: baselines MachineProcessObserver CPU-time deltas (returns null obs).
      const tick0 = await sampler.tick({ directory: dir, nowMs: t0, settings });
      expect(tick0.firedInterventions).toEqual([]);

      // Tick 1 (15s later): first observed breaching tick -> pending confirmation.
      const tick1 = await sampler.tick({ directory: dir, nowMs: t0 + 15_000, settings });
      expect(tick1.firedInterventions).toEqual([]);

      // Tick 2 (30s later): second consecutive breaching tick -> confirmed fire!
      const tick2 = await sampler.tick({ directory: dir, nowMs: t0 + 30_000, settings });
      expect(tick2.firedInterventions).toHaveLength(1);
      const fire = tick2.firedInterventions[0]!;
      expect(fire.kind).toBe("machine_memory");
      expect(fire.project).toBe("This machine");
      expect(fire.signalLabel).toBe("Memory pressure");
      expect(fire.deepLink).toBe("seorak://footprint");
      expect(fire.body).toContain("1 idle session holding 2.5 GiB.");
      expect(parseSignalBody(fire.body, "machine_memory")).toEqual({
        signalId: "machine_memory",
        trigger: "memory_pressure_critical",
        availableGiB: 2.6,
        idleSessions: 1,
        idleHeldGiB: 2.5,
      });

      // Tick 3 (45s later): still critical -> latched, zero duplicate fires.
      const tick3 = await sampler.tick({ directory: dir, nowMs: t0 + 45_000, settings });
      expect(tick3.firedInterventions).toEqual([]);

      // Verify GET /interventions on the local plane returns the recorded fire.
      const server = createLocalPlaneServer({
        directory: dir,
        integrationNow: () => new Date(t0 + 45_000),
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        if (address === null || typeof address === "string") {
          throw new Error("local plane server did not bind a port");
        }
        const res = await fetch(`http://127.0.0.1:${address.port}/interventions`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as Array<{ kind: string; deepLink: string; body: string }>;
        expect(body).toHaveLength(1);
        expect(body[0]?.kind).toBe("machine_memory");
        expect(body[0]?.deepLink).toBe("seorak://footprint");
        expect(body[0]?.body).toBe(fire.body);
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        );
      }

      // ADR 008 & ADR 011 safety invariants: tell-only, never kills any process,
      // never queues any action request to stop sessions, editors, or browsers.
      expect(killSpy).not.toHaveBeenCalled();
      const inboxDir = actionInboxDirectory(dir);
      expect(existsSync(inboxDir) ? readdirSync(inboxDir) : []).toEqual([]);
    } finally {
      killSpy.mockRestore();
    }
  });
});
