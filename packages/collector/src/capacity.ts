/**
 * capacity.ts: the capacity check's verdict (ADR 011 decision 6).
 *
 * Before an agent or orchestrator fans out it asks how many more sessions fit
 * now. This module answers from one observation, as a pure function: memory,
 * swap, and CPU decide first; disk second. The answer is advice. Seorak blocks
 * nothing (ADR 008); the caller decides.
 *
 * The observation is gathered by capacity-observation.ts. Policy lives here, in
 * the collector, because `@seorak/types` carries wire shapes only (CLAUDE.md
 * rule 2).
 */

import {
  CAPACITY_REASONS,
  CAPACITY_REQUEST_LIMITS,
  type CapacityBinding,
  type CapacityReading,
  type CapacityReason,
  type CapacityVerdict,
} from "@seorak/types";

/** Everything a reading carries except the verdict this module derives from it. */
export type CapacityObservation = Omit<
  CapacityReading,
  "verdict" | "allowedNow" | "binding" | "reasons"
>;

/** One setting per rule, defaults as ADR 011 decision 6 states them. */
export interface CapacitySettings {
  /** Rule 2: the memory reserve is the larger of this and `memoryReserveFraction` of RAM. */
  memoryReserveMinBytes: number;
  memoryReserveFraction: number;
  /**
   * Rule 2: the session size `fitByMemory` divides by while no session tree has
   * been measured. Used in the arithmetic only; the reading still reports the
   * measured size as null.
   */
  unmeasuredSessionMemoryBytes: number;
  /** Rule 3: swap growth past this, per minute, waits. */
  swapGrowthBytesPerMinute: number;
  /** Rule 3: swap use past this share of swap total waits. */
  swapHighFraction: number;
  /** Rule 4: the trailing window saturation is counted over. */
  saturationWindowSeconds: number;
  /** Rule 4: more than this share of the window past one full set of cores waits. */
  sustainedSaturationFraction: number;
  /** Rule 4: load past this multiple of logical cores caps the answer at one. */
  loadCapFraction: number;
  /** Rule 5: the disk floor is the larger of this and `diskFloorFraction` of the volume. */
  diskFloorMinBytes: number;
  diskFloorFraction: number;
  /**
   * Advice: stdio MCP servers at or past this many per live session (with two or
   * more sessions open) is the user-scope pattern, one copy per open session.
   */
  mcpServersPerSessionAdvice: number;
}

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

export const DEFAULT_CAPACITY_SETTINGS: Readonly<CapacitySettings> = Object.freeze({
  memoryReserveMinBytes: 4 * GiB,
  memoryReserveFraction: 0.1,
  unmeasuredSessionMemoryBytes: 1 * GiB,
  swapGrowthBytesPerMinute: 256 * MiB,
  swapHighFraction: 0.5,
  saturationWindowSeconds: 15 * 60,
  sustainedSaturationFraction: 0.5,
  loadCapFraction: 0.8,
  diskFloorMinBytes: 20 * GiB,
  diskFloorFraction: 0.05,
  mcpServersPerSessionAdvice: 1,
});

const BINDING_ORDER: readonly CapacityBinding[] = ["memory", "swap", "cpu", "disk"];

function inCanonicalOrder(reasons: ReadonlySet<CapacityReason>): CapacityReason[] {
  return CAPACITY_REASONS.filter((reason) => reasons.has(reason));
}

/**
 * Apply the six rules of ADR 011 decision 6, in order, to one observation.
 *
 * - Rule 1: a stale reading, or one missing any figure a later rule needs, is
 *   `unknown` with `unobserved`, never `go`. Memory pressure alone may be
 *   unread (linux without PSI); the available size still decides rule 2.
 * - Rules 2 to 5 each may make the answer `wait`; every one that does adds its
 *   reason, and `binding` is the first of them in the order memory, swap, cpu,
 *   disk.
 * - Rule 6: otherwise `allowedNow = min(requested, fitByMemory, cpu cap)`.
 *   Memory that clears the reserve but cannot hold one more session is
 *   reported as `memory_below_reserve`, the reserve plus one session being the
 *   line it fell under.
 *
 * When memory or swap binds, two advisory reasons name the step that frees the
 * most without taking it: idle sessions holding measured memory, and stdio MCP
 * servers multiplied across open sessions.
 */
export function evaluateCapacity(
  observation: CapacityObservation,
  settings: Readonly<CapacitySettings> = DEFAULT_CAPACITY_SETTINGS,
): CapacityReading {
  const { requested } = observation;
  if (
    !Number.isSafeInteger(requested) ||
    requested < CAPACITY_REQUEST_LIMITS.min ||
    requested > CAPACITY_REQUEST_LIMITS.max
  ) {
    throw new RangeError(
      `requested sessions must be an integer from ${CAPACITY_REQUEST_LIMITS.min} to ${CAPACITY_REQUEST_LIMITS.max}`,
    );
  }

  const { memory, swap, cpu, disk, sessions } = observation;
  const availableBytes = memory.availableBytes;
  const swapUsed = swap.usedBytes;
  const swapTotal = swap.totalBytes;
  const growth = swap.growthBytesPerMinute;
  const load1m = cpu.load1m;
  const saturated = cpu.saturatedSecondsLast15m;
  const diskFree = disk.volumeFreeBytes;
  const diskTotal = disk.volumeTotalBytes;

  // Rule 1.
  if (
    observation.stale ||
    observation.observedAt === null ||
    availableBytes === null ||
    swapUsed === null ||
    swapTotal === null ||
    growth === null ||
    load1m === null ||
    saturated === null ||
    diskFree === null ||
    diskTotal === null
  ) {
    return {
      ...observation,
      verdict: "unknown",
      allowedNow: null,
      binding: null,
      reasons: ["unobserved"],
    };
  }

  const reasons = new Set<CapacityReason>();
  const waits = new Set<CapacityBinding>();

  // Rule 2.
  const reserve = Math.max(
    settings.memoryReserveMinBytes,
    settings.memoryReserveFraction * memory.totalBytes,
  );
  if (memory.pressure === "critical") {
    reasons.add("memory_pressure_critical");
    waits.add("memory");
  } else if (memory.pressure === "warn") {
    reasons.add("memory_pressure_warn");
  }
  if (availableBytes < reserve) {
    reasons.add("memory_below_reserve");
    waits.add("memory");
  }
  const sessionBytes =
    sessions.perSessionMemoryBytes !== null && sessions.perSessionMemoryBytes > 0
      ? sessions.perSessionMemoryBytes
      : settings.unmeasuredSessionMemoryBytes;
  const fitByMemory = Math.max(0, Math.floor((availableBytes - reserve) / sessionBytes));

  // Rule 3.
  if (growth > settings.swapGrowthBytesPerMinute) {
    reasons.add("swap_growing");
    waits.add("swap");
  }
  if (swapTotal > 0 && swapUsed > settings.swapHighFraction * swapTotal) {
    reasons.add("swap_high");
    waits.add("swap");
  }

  // Rule 4.
  if (saturated > settings.sustainedSaturationFraction * settings.saturationWindowSeconds) {
    reasons.add("sustained_saturation");
    waits.add("cpu");
  }
  let cpuCap = Number.POSITIVE_INFINITY;
  if (load1m > settings.loadCapFraction * cpu.logicalCores) {
    reasons.add("load_past_cores");
    cpuCap = 1;
  }

  // Rule 5.
  const diskFloor = Math.max(settings.diskFloorMinBytes, settings.diskFloorFraction * diskTotal);
  if (diskFree < diskFloor) {
    reasons.add("disk_below_floor");
    waits.add("disk");
  }

  // Rule 6.
  let verdict: CapacityVerdict;
  let allowedNow: number;
  let binding: CapacityBinding | null;
  if (waits.size > 0) {
    verdict = "wait";
    allowedNow = 0;
    binding = BINDING_ORDER.find((candidate) => waits.has(candidate)) ?? null;
  } else {
    allowedNow = Math.min(requested, fitByMemory, cpuCap);
    if (allowedNow === requested) {
      verdict = "go";
      binding = null;
    } else {
      verdict = allowedNow === 0 ? "wait" : "go_reduced";
      binding = fitByMemory < requested ? "memory" : "cpu";
      if (fitByMemory === 0) reasons.add("memory_below_reserve");
    }
  }

  if (binding === "memory" || binding === "swap") {
    if (
      sessions.idle > 0 &&
      sessions.idleHeldMemoryBytes !== null &&
      sessions.idleHeldMemoryBytes > 0
    ) {
      reasons.add("idle_sessions_holding_memory");
    }
    if (
      sessions.live >= 2 &&
      sessions.mcpServers >= settings.mcpServersPerSessionAdvice * sessions.live
    ) {
      reasons.add("mcp_servers_per_session");
    }
  }

  return {
    ...observation,
    verdict,
    allowedNow,
    binding,
    reasons: inCanonicalOrder(reasons),
  };
}
