import {
  buildSignalBody,
  getSignalMeta,
  type CapacityReading,
  type Intervention,
  type InterventionThresholds,
  type SettingsDocument,
} from "@seorak/types";
import {
  DEFAULT_CAPACITY_SETTINGS,
  evaluateCapacity,
  type CapacityObservation,
  type CapacitySettings,
} from "../capacity.ts";
import { recordLocalInterventionFire } from "../local-intervention-store.ts";
import {
  alertSettingsIn,
  evaluateLocalFullMachine,
  fullMachineDedupeKey,
  resolveLocalSignalConfig,
  withinLocalQuietHours,
  type FullMachineStartInput,
  type LocalInterventionOptions,
} from "./evaluators.ts";

const MACHINE_MEMORY_DEDUPE_KEY = "machine:machine_memory";
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function roundTenths(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Derive `CapacitySettings` for `machine_memory` directly from
 * `DEFAULT_CAPACITY_SETTINGS`, applying any user-configured overrides for
 * memory reserve floor and 10-minute swap growth.
 */
export function capacitySettingsFromThresholds(
  thresholds: InterventionThresholds,
): CapacitySettings {
  return {
    ...DEFAULT_CAPACITY_SETTINGS,
    memoryReserveMinBytes: Math.round(thresholds.machineMemoryReserveGiB * GIB),
    swapGrowthBytesPerMinute: Math.round(thresholds.machineSwapGrowthMiBPerMin * MIB),
  };
}

export interface MachineMemoryHysteresisConfig {
  /** Consecutive breaching ticks required before firing an alert. */
  confirmTicks: number;
  /** Consecutive comfortably-recovered ticks required to clear an active episode. */
  clearTicks: number;
  /** Minimum time between two fires (also applied as the SQLite dedupe window). */
  cooldownMs: number;
}

export const DEFAULT_MACHINE_MEMORY_HYSTERESIS: Readonly<MachineMemoryHysteresisConfig> =
  Object.freeze({
    confirmTicks: 2,
    clearTicks: 2,
    cooldownMs: 30 * 60_000,
  });

export function isMachineMemoryBreach(reading: CapacityReading): boolean {
  return (
    reading.verdict === "wait" &&
    (reading.binding === "memory" || reading.binding === "swap")
  );
}

/**
 * Whether memory and swap have recovered past a hysteresis deadband so an
 * oscillating reading near a threshold cannot clear and re-arm an episode.
 */
export function isMachineMemoryRecovered(
  reading: CapacityReading,
  settings: Readonly<CapacitySettings>,
): boolean {
  if (reading.verdict === "unknown" || isMachineMemoryBreach(reading)) {
    return false;
  }
  const { memory, swap, sessions } = reading;
  if (memory.availableBytes === null) return false;
  if (memory.pressure === "critical" || memory.pressure === "warn") return false;

  const reserve = Math.max(
    settings.memoryReserveMinBytes,
    settings.memoryReserveFraction * memory.totalBytes,
  );
  const sessionBytes =
    sessions.perSessionMemoryBytes !== null && sessions.perSessionMemoryBytes > 0
      ? sessions.perSessionMemoryBytes
      : settings.unmeasuredSessionMemoryBytes;
  const memoryClearMargin = Math.max(512 * MIB, 0.1 * reserve);
  if (memory.availableBytes < reserve + sessionBytes + memoryClearMargin) {
    return false;
  }

  if (
    swap.growthBytesPerMinute !== null &&
    swap.growthBytesPerMinute > settings.swapGrowthBytesPerMinute * 0.5
  ) {
    return false;
  }
  if (
    swap.totalBytes !== null &&
    swap.totalBytes > 0 &&
    swap.usedBytes !== null &&
    swap.usedBytes > Math.max(0, settings.swapHighFraction - 0.1) * swap.totalBytes
  ) {
    return false;
  }
  return true;
}

/**
 * Stateful hysteresis and cooldown tracker for `machine_memory` evaluation on
 * the machine-observer daemon cadence.
 */
export class MachineMemoryHysteresisTracker {
  readonly #confirmTicks: number;
  readonly #clearTicks: number;
  readonly #cooldownMs: number;
  #consecutiveBreachTicks = 0;
  #consecutiveClearTicks = 0;
  #episodeActive = false;
  #lastFiredAtMs: number | null = null;

  constructor(config: Partial<MachineMemoryHysteresisConfig> = {}) {
    this.#confirmTicks = Math.max(
      1,
      Math.trunc(config.confirmTicks ?? DEFAULT_MACHINE_MEMORY_HYSTERESIS.confirmTicks),
    );
    this.#clearTicks = Math.max(
      1,
      Math.trunc(config.clearTicks ?? DEFAULT_MACHINE_MEMORY_HYSTERESIS.clearTicks),
    );
    this.#cooldownMs = Math.max(
      0,
      Math.trunc(config.cooldownMs ?? DEFAULT_MACHINE_MEMORY_HYSTERESIS.cooldownMs),
    );
  }

  get cooldownMs(): number {
    return this.#cooldownMs;
  }

  get episodeActive(): boolean {
    return this.#episodeActive;
  }

  reset(): void {
    this.#consecutiveBreachTicks = 0;
    this.#consecutiveClearTicks = 0;
    this.#episodeActive = false;
    this.#lastFiredAtMs = null;
  }

  observe(
    reading: CapacityReading,
    settings: Readonly<CapacitySettings>,
    nowMs: number,
  ): boolean {
    if (reading.verdict === "unknown") {
      this.#consecutiveBreachTicks = 0;
      this.#consecutiveClearTicks = 0;
      return false;
    }

    if (isMachineMemoryBreach(reading)) {
      this.#consecutiveClearTicks = 0;
      this.#consecutiveBreachTicks += 1;
      if (this.#episodeActive) return false;
      if (this.#consecutiveBreachTicks < this.#confirmTicks) return false;
      if (
        this.#lastFiredAtMs !== null &&
        nowMs - this.#lastFiredAtMs < this.#cooldownMs
      ) {
        return false;
      }
      this.#episodeActive = true;
      this.#lastFiredAtMs = nowMs;
      return true;
    }

    this.#consecutiveBreachTicks = 0;
    if (this.#episodeActive) {
      if (isMachineMemoryRecovered(reading, settings)) {
        this.#consecutiveClearTicks += 1;
        if (this.#consecutiveClearTicks >= this.#clearTicks) {
          this.#episodeActive = false;
          this.#consecutiveClearTicks = 0;
        }
      } else {
        this.#consecutiveClearTicks = 0;
      }
    }
    return false;
  }
}

export interface LocalMachineMemoryEvaluation {
  reading: CapacityReading;
  capacitySettings: CapacitySettings;
  fire: Intervention | null;
}

/**
 * Evaluate `machine_memory` by calling `evaluateCapacity` directly so this
 * watch shares the exact thresholds and decision rules of `capacity_check`
 * (ADR 011 decision 6, tell-only per ADR 008).
 */
export function evaluateLocalMachineMemory(
  observation: CapacityObservation,
  thresholds: InterventionThresholds,
  nowMs: number,
): LocalMachineMemoryEvaluation {
  const capacitySettings = capacitySettingsFromThresholds(thresholds);
  const reading = evaluateCapacity(observation, capacitySettings);
  if (!isMachineMemoryBreach(reading)) {
    return { reading, capacitySettings, fire: null };
  }

  const availableBytes = reading.memory.availableBytes;
  if (availableBytes === null) {
    return { reading, capacitySettings, fire: null };
  }
  const availableGiB = roundTenths(Math.max(0, availableBytes / GIB));
  const reserveBytes = Math.max(
    capacitySettings.memoryReserveMinBytes,
    capacitySettings.memoryReserveFraction * reading.memory.totalBytes,
  );
  const reserveGiB = roundTenths(Math.max(0, reserveBytes / GIB));
  const idleContext =
    reading.reasons.includes("idle_sessions_holding_memory") &&
    reading.sessions.idle > 0 &&
    reading.sessions.idleHeldMemoryBytes !== null &&
    reading.sessions.idleHeldMemoryBytes > 0
      ? {
          idleSessions: reading.sessions.idle,
          idleHeldGiB: Math.max(0.1, roundTenths(reading.sessions.idleHeldMemoryBytes / GIB)),
        }
      : {};

  let body: string | null = null;
  if (reading.reasons.includes("memory_pressure_critical")) {
    body = buildSignalBody({
      signalId: "machine_memory",
      trigger: "memory_pressure_critical",
      availableGiB,
      ...idleContext,
    });
  } else if (reading.reasons.includes("memory_below_reserve")) {
    body = buildSignalBody({
      signalId: "machine_memory",
      trigger: "memory_below_reserve",
      availableGiB,
      reserveGiB,
      belowReserve: availableBytes < reserveBytes,
      ...idleContext,
    });
  } else if (
    reading.reasons.includes("swap_growing") &&
    reading.swap.growthBytesPerMinute !== null
  ) {
    body = buildSignalBody({
      signalId: "machine_memory",
      trigger: "swap_growing",
      swapGrowthMiBPerMin: Math.round(reading.swap.growthBytesPerMinute / MIB),
      availableGiB,
      ...idleContext,
    });
  } else if (
    reading.reasons.includes("swap_high") &&
    reading.swap.usedBytes !== null &&
    reading.swap.totalBytes !== null &&
    reading.swap.totalBytes > 0
  ) {
    body = buildSignalBody({
      signalId: "machine_memory",
      trigger: "swap_high",
      swapUsedPercent: Math.round((reading.swap.usedBytes / reading.swap.totalBytes) * 100),
      availableGiB,
      ...idleContext,
    });
  }

  if (body === null) {
    return { reading, capacitySettings, fire: null };
  }

  const meta = getSignalMeta("machine_memory");
  return {
    reading,
    capacitySettings,
    fire: {
      kind: "machine_memory",
      sessionId: "",
      project: "This machine",
      repoId: "",
      triggeredAt: new Date(nowMs).toISOString(),
      signalLabel: meta.label,
      body,
      deepLink: "seorak://footprint",
      interruptionLevel: meta.interruptionLevel,
    },
  };
}

export function recordLocalMachineMemoryReading(
  settings: SettingsDocument,
  observation: CapacityObservation,
  tracker: MachineMemoryHysteresisTracker,
  options: LocalInterventionOptions = {},
): Intervention | null {
  const nowMs = options.nowMs ?? Date.now();
  const notifications = alertSettingsIn(settings);
  const resolved = resolveLocalSignalConfig(notifications, "", "machine_memory");
  if (!resolved.enabled) {
    tracker.reset();
    return null;
  }

  const { reading, capacitySettings, fire } = evaluateLocalMachineMemory(
    observation,
    resolved.thresholds,
    nowMs,
  );
  const shouldFire = tracker.observe(reading, capacitySettings, nowMs);
  if (!shouldFire || fire === null) return null;

  const quiet = withinLocalQuietHours(notifications.quietHours, nowMs);
  const held = quiet && !resolved.alwaysNotify;
  const stored = held ? { ...fire, held: true } : fire;
  const inserted = recordLocalInterventionFire(
    stored,
    JSON.stringify(stored),
    MACHINE_MEMORY_DEDUPE_KEY,
    held,
    {
      ...(options.directory === undefined ? {} : { directory: options.directory }),
      nowMs,
      dedupeWindowMs: tracker.cooldownMs,
    },
  );
  return inserted && !held ? stored : null;
}

export function recordLocalFullMachineStarts(
  settings: SettingsDocument,
  starts: readonly FullMachineStartInput[],
  options: LocalInterventionOptions = {},
): Intervention[] {
  if (starts.length === 0) return [];
  const nowMs = options.nowMs ?? Date.now();
  const notifications = alertSettingsIn(settings);
  const quiet = withinLocalQuietHours(notifications.quietHours, nowMs);
  const delivered: Intervention[] = [];

  for (const start of starts) {
    const resolved = resolveLocalSignalConfig(
      notifications,
      start.repoId ?? "",
      "full_machine",
    );
    if (!resolved.enabled) continue;
    const fire = evaluateLocalFullMachine(start, resolved.thresholds);
    if (fire === null) continue;
    const held = quiet && !resolved.alwaysNotify;
    const stored = held ? { ...fire, held: true } : fire;
    const inserted = recordLocalInterventionFire(
      stored,
      JSON.stringify(stored),
      fullMachineDedupeKey(fire.repoId, start.command),
      held,
      {
        ...(options.directory === undefined ? {} : { directory: options.directory }),
        nowMs,
      },
    );
    if (inserted && !held) delivered.push(stored);
  }
  return delivered;
}
