import type { CapacityReading } from "@seorak/types";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CAPACITY_SETTINGS,
  evaluateCapacity,
  type CapacityObservation,
} from "../src/capacity.ts";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

/** A calm 64 GiB, 18-core machine: reserve is max(4 GiB, 6.4 GiB) = 6.4 GiB. */
function calm(): CapacityObservation {
  return {
    requested: 1,
    memory: {
      totalBytes: 64 * GiB,
      availableBytes: 30 * GiB,
      compressedBytes: 3 * GiB,
      pressure: "normal",
    },
    swap: { usedBytes: 400 * MiB, totalBytes: 2 * GiB, growthBytesPerMinute: 0 },
    cpu: { load1m: 4, logicalCores: 18, saturatedSecondsLast15m: 0 },
    disk: { volumeFreeBytes: 500 * GiB, volumeTotalBytes: 900 * GiB, reclaimableSafeBytes: null },
    sessions: {
      live: 18,
      idle: 2,
      mcpServers: 10,
      perSessionMemoryBytes: 600 * MiB,
      idleHeldMemoryBytes: 1200 * MiB,
    },
    observedAt: "2026-12-06T21:00:00.000Z",
    stale: false,
  };
}

type Patch = {
  [K in keyof CapacityObservation]?: CapacityObservation[K] extends object
    ? Partial<CapacityObservation[K]>
    : CapacityObservation[K];
};

function with_(patch: Patch): CapacityObservation {
  const base = calm();
  return {
    ...base,
    ...patch,
    memory: { ...base.memory, ...patch.memory },
    swap: { ...base.swap, ...patch.swap },
    cpu: { ...base.cpu, ...patch.cpu },
    disk: { ...base.disk, ...patch.disk },
    sessions: { ...base.sessions, ...patch.sessions },
  } as CapacityObservation;
}

type Expected = Pick<CapacityReading, "verdict" | "allowedNow" | "binding" | "reasons">;

const reserve = 6.4 * GiB;

const TABLE: Array<[string, CapacityObservation, Expected]> = [
  [
    "a calm machine fits one more",
    calm(),
    { verdict: "go", allowedNow: 1, binding: null, reasons: [] },
  ],
  [
    "a calm machine fits the most anyone may ask for",
    with_({ requested: 32 }),
    { verdict: "go", allowedNow: 32, binding: null, reasons: [] },
  ],
  [
    "rule 1: a stale reading is unknown, never go",
    with_({ stale: true }),
    { verdict: "unknown", allowedNow: null, binding: null, reasons: ["unobserved"] },
  ],
  [
    "rule 1: no observation time is unknown",
    with_({ observedAt: null }),
    { verdict: "unknown", allowedNow: null, binding: null, reasons: ["unobserved"] },
  ],
  [
    "rule 1: unread available memory is unknown",
    with_({ memory: { availableBytes: null } }),
    { verdict: "unknown", allowedNow: null, binding: null, reasons: ["unobserved"] },
  ],
  [
    "rule 1: unread swap growth is unknown",
    with_({ swap: { growthBytesPerMinute: null } }),
    { verdict: "unknown", allowedNow: null, binding: null, reasons: ["unobserved"] },
  ],
  [
    "rule 1: unread swap use is unknown",
    with_({ swap: { usedBytes: null } }),
    { verdict: "unknown", allowedNow: null, binding: null, reasons: ["unobserved"] },
  ],
  [
    "rule 1: unread load is unknown",
    with_({ cpu: { load1m: null } }),
    { verdict: "unknown", allowedNow: null, binding: null, reasons: ["unobserved"] },
  ],
  [
    "rule 1: unread saturation is unknown",
    with_({ cpu: { saturatedSecondsLast15m: null } }),
    { verdict: "unknown", allowedNow: null, binding: null, reasons: ["unobserved"] },
  ],
  [
    "rule 1: unread disk is unknown",
    with_({ disk: { volumeFreeBytes: null } }),
    { verdict: "unknown", allowedNow: null, binding: null, reasons: ["unobserved"] },
  ],
  [
    "rule 1 wins over every other rule",
    with_({ stale: true, memory: { pressure: "critical" } }),
    { verdict: "unknown", allowedNow: null, binding: null, reasons: ["unobserved"] },
  ],
  [
    "rule 2: critical pressure waits on memory and names the idle sessions",
    with_({ memory: { pressure: "critical" } }),
    {
      verdict: "wait",
      allowedNow: 0,
      binding: "memory",
      reasons: ["memory_pressure_critical", "idle_sessions_holding_memory"],
    },
  ],
  [
    "rule 2: available below the reserve waits on memory",
    with_({ memory: { availableBytes: 5 * GiB } }),
    {
      verdict: "wait",
      allowedNow: 0,
      binding: "memory",
      reasons: ["memory_below_reserve", "idle_sessions_holding_memory"],
    },
  ],
  [
    "rule 2: the reserve is at least 4 GiB on a small machine",
    with_({
      memory: { totalBytes: 16 * GiB, availableBytes: 3.9 * GiB },
      sessions: { idle: 0, idleHeldMemoryBytes: 0 },
    }),
    { verdict: "wait", allowedNow: 0, binding: "memory", reasons: ["memory_below_reserve"] },
  ],
  [
    "rule 2: warn pressure alone is a reason, not a wait",
    with_({ memory: { pressure: "warn" } }),
    { verdict: "go", allowedNow: 1, binding: null, reasons: ["memory_pressure_warn"] },
  ],
  [
    "rule 2: memory for two and a half more sessions allows two of four",
    with_({
      requested: 4,
      memory: { availableBytes: reserve + 2.5 * 600 * MiB },
    }),
    {
      verdict: "go_reduced",
      allowedNow: 2,
      binding: "memory",
      reasons: ["idle_sessions_holding_memory"],
    },
  ],
  [
    "rule 2: memory above the reserve but short of one session waits",
    with_({ memory: { availableBytes: reserve + 0.5 * 600 * MiB } }),
    {
      verdict: "wait",
      allowedNow: 0,
      binding: "memory",
      reasons: ["memory_below_reserve", "idle_sessions_holding_memory"],
    },
  ],
  [
    "rule 2: an unmeasured session size is sized at 1 GiB for the arithmetic only",
    with_({
      requested: 5,
      memory: { availableBytes: 10 * GiB },
      sessions: { perSessionMemoryBytes: null, idle: 0, idleHeldMemoryBytes: 0 },
    }),
    { verdict: "go_reduced", allowedNow: 3, binding: "memory", reasons: [] },
  ],
  [
    "rule 3: swap growing past 256 MiB a minute waits on swap",
    with_({ swap: { growthBytesPerMinute: 300 * MiB } }),
    {
      verdict: "wait",
      allowedNow: 0,
      binding: "swap",
      reasons: ["swap_growing", "idle_sessions_holding_memory"],
    },
  ],
  [
    "rule 3: exactly 256 MiB a minute is not growth past the line",
    with_({ swap: { growthBytesPerMinute: 256 * MiB } }),
    { verdict: "go", allowedNow: 1, binding: null, reasons: [] },
  ],
  [
    "rule 3: shrinking swap is fine",
    with_({ swap: { growthBytesPerMinute: -500 * MiB } }),
    { verdict: "go", allowedNow: 1, binding: null, reasons: [] },
  ],
  [
    "rule 3: swap more than half used waits on swap",
    with_({ swap: { usedBytes: 1.2 * GiB } }),
    {
      verdict: "wait",
      allowedNow: 0,
      binding: "swap",
      reasons: ["swap_high", "idle_sessions_holding_memory"],
    },
  ],
  [
    "rule 3: a machine with no swap configured is not swap_high",
    with_({ swap: { usedBytes: 0, totalBytes: 0 } }),
    { verdict: "go", allowedNow: 1, binding: null, reasons: [] },
  ],
  [
    "rule 4: more than half of 15 minutes saturated waits on cpu",
    with_({ cpu: { saturatedSecondsLast15m: 451 } }),
    { verdict: "wait", allowedNow: 0, binding: "cpu", reasons: ["sustained_saturation"] },
  ],
  [
    "rule 4: exactly half is not more than half",
    with_({ cpu: { saturatedSecondsLast15m: 450 } }),
    { verdict: "go", allowedNow: 1, binding: null, reasons: [] },
  ],
  [
    "rule 4: load past 0.8x cores caps three at one",
    with_({ requested: 3, cpu: { load1m: 14.5 } }),
    { verdict: "go_reduced", allowedNow: 1, binding: "cpu", reasons: ["load_past_cores"] },
  ],
  [
    "rule 4: the cap still lets one through",
    with_({ cpu: { load1m: 14.5 } }),
    { verdict: "go", allowedNow: 1, binding: null, reasons: ["load_past_cores"] },
  ],
  [
    "rule 4: load at exactly 0.8x cores is not past it",
    with_({ requested: 3, cpu: { load1m: 14.4 } }),
    { verdict: "go", allowedNow: 3, binding: null, reasons: [] },
  ],
  [
    "rule 5: free below max(20 GiB, 5%) waits on disk",
    with_({ disk: { volumeFreeBytes: 44 * GiB } }),
    { verdict: "wait", allowedNow: 0, binding: "disk", reasons: ["disk_below_floor"] },
  ],
  [
    "rule 5: the floor is at least 20 GiB on a small volume",
    with_({ disk: { volumeFreeBytes: 19 * GiB, volumeTotalBytes: 100 * GiB } }),
    { verdict: "wait", allowedNow: 0, binding: "disk", reasons: ["disk_below_floor"] },
  ],
  [
    "rule 6: binding is the first limit hit in the order memory, swap, cpu, disk",
    with_({
      memory: { pressure: "critical" },
      swap: { growthBytesPerMinute: 300 * MiB },
      cpu: { saturatedSecondsLast15m: 900 },
      disk: { volumeFreeBytes: 1 * GiB },
    }),
    {
      verdict: "wait",
      allowedNow: 0,
      binding: "memory",
      reasons: [
        "memory_pressure_critical",
        "swap_growing",
        "sustained_saturation",
        "disk_below_floor",
        "idle_sessions_holding_memory",
      ],
    },
  ],
  [
    "rule 6: memory binds first when both memory and cpu reduce the answer",
    with_({
      requested: 3,
      memory: { availableBytes: reserve + 2 * 600 * MiB },
      cpu: { load1m: 15 },
      sessions: { idle: 0, idleHeldMemoryBytes: 0 },
    }),
    { verdict: "go_reduced", allowedNow: 1, binding: "memory", reasons: ["load_past_cores"] },
  ],
  [
    "advice: user-scope MCP servers multiplied across sessions are named when memory binds",
    with_({
      memory: { pressure: "critical" },
      sessions: { live: 10, mcpServers: 30, idle: 0, idleHeldMemoryBytes: 0 },
    }),
    {
      verdict: "wait",
      allowedNow: 0,
      binding: "memory",
      reasons: ["memory_pressure_critical", "mcp_servers_per_session"],
    },
  ],
  [
    "advice: none when the answer is go",
    with_({ sessions: { live: 10, mcpServers: 30 } }),
    { verdict: "go", allowedNow: 1, binding: null, reasons: [] },
  ],
  [
    "advice: none when cpu binds, since closing sessions frees memory, not cores",
    with_({
      cpu: { saturatedSecondsLast15m: 900 },
      sessions: { live: 10, mcpServers: 30 },
    }),
    { verdict: "wait", allowedNow: 0, binding: "cpu", reasons: ["sustained_saturation"] },
  ],
  [
    "advice: idle sessions with no measured memory are not named",
    with_({ memory: { pressure: "critical" }, sessions: { idleHeldMemoryBytes: null } }),
    { verdict: "wait", allowedNow: 0, binding: "memory", reasons: ["memory_pressure_critical"] },
  ],
  [
    "advice: one session with its own servers is not the multiplied pattern",
    with_({
      memory: { pressure: "critical" },
      sessions: { live: 1, mcpServers: 5, idle: 0, idleHeldMemoryBytes: 0 },
    }),
    { verdict: "wait", allowedNow: 0, binding: "memory", reasons: ["memory_pressure_critical"] },
  ],
];

describe("evaluateCapacity (ADR 011 decision 6)", () => {
  for (const [name, observation, expected] of TABLE) {
    it(name, () => {
      const reading = evaluateCapacity(observation);
      expect({
        verdict: reading.verdict,
        allowedNow: reading.allowedNow,
        binding: reading.binding,
        reasons: reading.reasons,
      }).toEqual(expected);
    });
  }

  it("passes every measured figure through unchanged, including an unmeasured session size", () => {
    const observation = with_({ sessions: { perSessionMemoryBytes: null } });
    const reading = evaluateCapacity(observation);
    const { verdict: _v, allowedNow: _a, binding: _b, reasons: _r, ...rest } = reading;
    expect(rest).toEqual(observation);
    expect(reading.sessions.perSessionMemoryBytes).toBeNull();
  });

  it("refuses a request outside 1..32 rather than answering a question nobody may ask", () => {
    expect(() => evaluateCapacity(with_({ requested: 0 }))).toThrow(RangeError);
    expect(() => evaluateCapacity(with_({ requested: 33 }))).toThrow(RangeError);
    expect(() => evaluateCapacity(with_({ requested: 1.5 }))).toThrow(RangeError);
  });

  it("reads each threshold from settings", () => {
    expect(DEFAULT_CAPACITY_SETTINGS).toEqual({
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
    const strict = evaluateCapacity(calm(), {
      ...DEFAULT_CAPACITY_SETTINGS,
      diskFloorMinBytes: 600 * GiB,
    });
    expect(strict.verdict).toBe("wait");
    expect(strict.binding).toBe("disk");
  });
});
