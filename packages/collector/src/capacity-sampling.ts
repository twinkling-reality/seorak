/**
 * capacity-sampling.ts: what a capacity reading and a preflight need from the
 * machine, read without holding up the daemon's event loop.
 *
 * The daemon's planes answer on the thread that captures. Run synchronously, the
 * tools behind one capacity reading (`ps`, `vm_stat`, `sysctl`) stopped capture and
 * every other request for as long as they took. Here they are awaited first, and
 * then the same `readCapacity` the terminal uses decides over what they said. The
 * terminal has no loop to hold up and keeps the synchronous tools.
 *
 * Requests that come while the tools run share that run. Nothing is kept for a
 * request that comes later.
 */
import type { CapacityReading } from "@seorak/types";
import { readCapacity } from "./capacity-observation.ts";
import { CAPACITY_PS_COLUMNS, CAPACITY_PS_LIMITS, parseCapacityPsTable } from "./capacity-processes.ts";
import type {
  LocalHardwareProfile,
  LocalLoadAndSwapSample,
  LocalMemorySample,
} from "./machine-hardware.ts";
import {
  readPs,
  sampleHardware,
  sampleLoadAndSwap,
  sampleMemory,
} from "./machine-sampling.ts";

export interface CapacityReaderInput {
  requested: number;
  /** Private bytes approving every `safe` item would free; null when unknown. */
  reclaimableSafeBytes: number | null;
  directory?: string;
  nowMs: number;
}

/** Load, swap and hardware: what a preflight reads when no stored reading is recent. */
export interface MachinePosture {
  hardware: LocalHardwareProfile | null;
  loadAndSwap: LocalLoadAndSwapSample | null;
}

/** The machine as a daemon reads it. A figure whose tool gave no answer is null,
 *  except the counts of MCP servers and cores and the total memory: their type has no null, so 0. */
export interface MachineSampler {
  readCapacity(input: CapacityReaderInput): Promise<CapacityReading>;
  readPosture(): Promise<MachinePosture>;
}

interface HostSample extends MachinePosture {
  /** When the first tool was asked. Every figure is at least this fresh. */
  startedAtMs: number;
  memory: LocalMemorySample | null;
  /** `ps` output and when it came, since an age in it counts back from there. */
  processes: { table: string; atMs: number } | null;
}

async function sampleHost(signal: AbortSignal | undefined): Promise<HostSample> {
  const startedAtMs = Date.now();
  const [memory, loadAndSwap, hardware, processes] = await Promise.all([
    sampleMemory(signal),
    sampleLoadAndSwap(signal),
    sampleHardware(signal),
    readPs(CAPACITY_PS_COLUMNS, signal, CAPACITY_PS_LIMITS).then((table) =>
      table === null ? null : { table, atMs: Date.now() }),
  ]);
  return { startedAtMs, memory, loadAndSwap, hardware, processes };
}

/** `read`, with everyone who asks while it runs given the same run. */
function shared<T>(read: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | null = null;
  return () =>
    (running ??= read().finally(() => {
      running = null;
    }));
}

/** Once `signal` aborts, the tools that run end and none is started: every figure is null. */
export function createMachineSampler(signal?: AbortSignal): MachineSampler {
  const host = shared(() => sampleHost(signal));
  const readPosture = shared(async () => {
    const [hardware, loadAndSwap] = await Promise.all([
      sampleHardware(signal),
      sampleLoadAndSwap(signal),
    ]);
    return { hardware, loadAndSwap };
  });
  return {
    readPosture,
    async readCapacity(input) {
      const askedAtMs = Date.now();
      const sample = await host();
      // The caller's clock, moved on by the wait: what was captured meanwhile is not in
      // the future. The wall clock tells the wait, because `ps` dates processes by it.
      const onCallersClock = (atMs: number): number => input.nowMs + (atMs - askedAtMs);
      const { processes } = sample;
      const reading = readCapacity({
        requested: input.requested,
        nowMs: Math.max(input.nowMs, onCallersClock(Date.now())),
        reclaimableSafeBytes: () => input.reclaimableSafeBytes,
        sampleMemory: () => sample.memory,
        sampleLoadAndSwap: () => sample.loadAndSwap,
        readHardware: () => sample.hardware,
        processRows:
          processes === null
            ? null
            : parseCapacityPsTable(processes.table, onCallersClock(processes.atMs)),
        ...(input.directory === undefined ? {} : { directory: input.directory }),
      });
      // Dated by when the tools were asked, not by when the slowest of them answered:
      // a reading may be fresher than it says and never older. That is before the
      // request for one that joined a run already going.
      return reading.observedAt === null
        ? reading
        : {
            ...reading,
            observedAt: new Date(
              Math.min(input.nowMs, onCallersClock(sample.startedAtMs)),
            ).toISOString(),
          };
    },
  };
}
