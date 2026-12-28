/**
 * machine-hardware.ts: local hardware profile (read once) and OS load/swap
 * readers for the machine observer.
 *
 * Observational only (ADR 008): reads kernel/OS counters and never alters
 * process state, scheduling priority, or power limits.
 *
 * Honesty rules:
 *   - Windows has no POSIX run-queue load average (`os.loadavg()` stubs `[0,0,0]`),
 *     so load on `win32` is `null` (unmeasured), never a fabricated zero.
 *   - Physical core count and chip brand are `null` when the OS or container hides
 *     them, never guessed from logical core count.
 *   - Unreadable swap counters return `null`, never `0`.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { arch as osArch, cpus as osCpus, loadavg as osLoadavg, platform as osPlatform, totalmem as osTotalmem } from "node:os";
import type { MachineHardwareProfile, MachinePlatform } from "@seorak/types";
import { programPath } from "./program-path.ts";

export type LocalHardwareProfile = MachineHardwareProfile;

export interface LocalLoadAndSwapSample {
  load1m: number;
  load5m: number;
  load15m: number;
  swapUsedBytes: number | null;
  swapTotalBytes: number | null;
}

export interface MachineHardwareDeps {
  platform?: () => NodeJS.Platform;
  arch?: () => string;
  cpus?: () => Array<{ model: string }>;
  totalmem?: () => number;
  loadavg?: () => [number, number, number] | number[];
  runSysctl?: (keys: readonly string[]) => string | null;
  readTextFile?: (path: string) => string | null;
  /** darwin `vm_stat` output, or null when it could not run. */
  runVmStat?: () => string | null;
}

/** The kernel's own memory pressure reading, mapped to three levels. */
export type LocalMemoryPressure = "normal" | "warn" | "critical";

/**
 * One fresh memory reading for the capacity check (ADR 011 decision 6). Every
 * figure the OS would not give is null, never zero: an unreadable available
 * size must stop a capacity verdict, not pass for an empty machine.
 */
export interface LocalMemorySample {
  totalBytes: number;
  availableBytes: number | null;
  /** Physical memory the compressor holds (darwin). Null where there is none to read. */
  compressedBytes: number | null;
  pressure: LocalMemoryPressure | null;
}

const SYSCTL_TIMEOUT_MS = 2_000;
const MAX_CHIP_LENGTH = 128;

function defaultRunSysctl(keys: readonly string[]): string | null {
  try {
    const result = spawnSync("sysctl", ["-n", ...keys], {
      encoding: "utf8",
      timeout: SYSCTL_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      env: { ...process.env, PATH: programPath(), LC_ALL: "C" },
    });
    if (result.status !== 0 || typeof result.stdout !== "string") return null;
    return result.stdout;
  } catch {
    return null;
  }
}

function defaultRunVmStat(): string | null {
  try {
    const result = spawnSync("vm_stat", [], {
      encoding: "utf8",
      timeout: SYSCTL_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      env: { ...process.env, PATH: programPath(), LC_ALL: "C" },
    });
    if (result.status !== 0 || typeof result.stdout !== "string") return null;
    return result.stdout;
  } catch {
    return null;
  }
}

function defaultReadTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function cleanChipModel(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[^A-Za-z0-9 ._()+-]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[^A-Za-z0-9]+/, "")
    .trim();
  if (cleaned.length === 0) return null;
  const bounded =
    cleaned.length > MAX_CHIP_LENGTH
      ? cleaned.slice(0, MAX_CHIP_LENGTH).trim()
      : cleaned;
  return /^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,127}$/.test(bounded) ? bounded : null;
}

function normalizeMachinePlatform(raw: string | null | undefined): MachinePlatform | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (raw === "darwin" || raw === "linux" || raw === "win32") return raw;
  return "other";
}

function normalizeMachineArch(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return /^[A-Za-z0-9._-]{1,32}$/.test(trimmed) ? trimmed : null;
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Parse Linux `/proc/cpuinfo` for model name, logical processor count, and
 * physical core count across sockets when exposed.
 */
export function parseLinuxCpuinfo(raw: string): {
  chip: string | null;
  logicalCores: number | null;
  physicalCores: number | null;
} {
  let chip: string | null = null;
  let logicalCount = 0;
  const blocks = raw.split(/\n\s*\n/);
  const socketCores = new Set<string>();
  const coresBySocket = new Map<string, number>();

  for (const block of blocks) {
    if (!block.trim()) continue;
    let hasProcessor = false;
    let physicalId: string | null = null;
    let coreId: string | null = null;
    let cpuCores: number | null = null;
    for (const line of block.split("\n")) {
      const colon = line.indexOf(":");
      if (colon === -1) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (key === "processor" && /^\d+$/.test(value)) {
        hasProcessor = true;
      } else if ((key === "model name" || key === "hardware" || key === "cpu model") && chip === null) {
        chip = cleanChipModel(value);
      } else if (key === "physical id") {
        physicalId = value;
      } else if (key === "core id") {
        coreId = value;
      } else if (key === "cpu cores") {
        cpuCores = parsePositiveInt(value);
      }
    }
    if (hasProcessor) {
      logicalCount += 1;
      if (physicalId !== null && coreId !== null) {
        socketCores.add(`${physicalId}:${coreId}`);
      }
      if (cpuCores !== null) {
        coresBySocket.set(physicalId ?? "0", cpuCores);
      }
    }
  }

  let physicalCores: number | null = null;
  if (socketCores.size > 0) {
    physicalCores = socketCores.size;
  } else if (coresBySocket.size > 0) {
    let sum = 0;
    for (const count of coresBySocket.values()) sum += count;
    if (sum > 0) physicalCores = sum;
  }

  return {
    chip,
    logicalCores: logicalCount > 0 ? logicalCount : null,
    physicalCores,
  };
}

const SWAP_UNIT_BYTES: Readonly<Record<string, number>> = {
  b: 1,
  k: 1024,
  kb: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
};

function parseSwapQuantityBytes(amountRaw: string, unitRaw: string): number | null {
  const normalized = amountRaw.replace(",", ".");
  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0) return null;
  const mult = SWAP_UNIT_BYTES[unitRaw.toLowerCase()];
  if (mult === undefined) return null;
  return Math.round(value * mult);
}

/**
 * Parse macOS `sysctl -n vm.swapusage`:
 *   `total = 1024.00M  used = 1.44M  free = 1022.56M  (encrypted)`
 */
export function parseDarwinSwapUsage(
  raw: string | null | undefined,
): { swapUsedBytes: number; swapTotalBytes: number } | null {
  if (typeof raw !== "string") return null;
  const totalMatch = /\btotal\s*=\s*([0-9]+(?:[.,][0-9]+)?)\s*([A-Za-z]+)\b/.exec(raw);
  const usedMatch = /\bused\s*=\s*([0-9]+(?:[.,][0-9]+)?)\s*([A-Za-z]+)\b/.exec(raw);
  if (totalMatch === null || usedMatch === null) return null;
  const swapTotalBytes = parseSwapQuantityBytes(totalMatch[1]!, totalMatch[2]!);
  const swapUsedBytes = parseSwapQuantityBytes(usedMatch[1]!, usedMatch[2]!);
  if (swapTotalBytes === null || swapUsedBytes === null) return null;
  return { swapUsedBytes, swapTotalBytes };
}

/**
 * Parse Linux `/proc/meminfo` `SwapTotal` and `SwapFree` (reported in KiB).
 */
export function parseLinuxMeminfoSwap(
  raw: string | null | undefined,
): { swapUsedBytes: number; swapTotalBytes: number } | null {
  if (typeof raw !== "string") return null;
  const totalMatch = /^SwapTotal:\s*(\d+)\s*kB\b/im.exec(raw);
  const freeMatch = /^SwapFree:\s*(\d+)\s*kB\b/im.exec(raw);
  if (totalMatch === null || freeMatch === null) return null;
  const totalKb = Number(totalMatch[1]);
  const freeKb = Number(freeMatch[1]);
  if (!Number.isFinite(totalKb) || !Number.isFinite(freeKb) || totalKb < 0 || freeKb < 0) {
    return null;
  }
  const swapTotalBytes = Math.round(totalKb * 1024);
  const swapUsedBytes = Math.round(Math.max(0, totalKb - freeKb) * 1024);
  return { swapUsedBytes, swapTotalBytes };
}

function vmStatPages(raw: string, label: string): number | null {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^${escaped}:\\s+(\\d+)\\.?\\s*$`, "m").exec(raw);
  if (match === null) return null;
  const pages = Number(match[1]);
  return Number.isSafeInteger(pages) && pages >= 0 ? pages : null;
}

/**
 * Parse darwin `vm_stat`. Available memory is free + speculative + inactive
 * pages: `vm_stat` prints free without the speculative pages the kernel counts
 * as free, and inactive pages are reclaimable without paging anything a
 * process is using. The compressor figure is the physical memory it occupies,
 * not the larger amount it stores.
 */
export function parseDarwinVmStat(
  raw: string | null | undefined,
): { availableBytes: number; compressedBytes: number | null } | null {
  if (typeof raw !== "string") return null;
  const pageSizeMatch = /\(page size of (\d+) bytes\)/.exec(raw);
  if (pageSizeMatch === null) return null;
  const pageSize = Number(pageSizeMatch[1]);
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0) return null;
  const free = vmStatPages(raw, "Pages free");
  const inactive = vmStatPages(raw, "Pages inactive");
  if (free === null || inactive === null) return null;
  const speculative = vmStatPages(raw, "Pages speculative") ?? 0;
  const compressor = vmStatPages(raw, "Pages occupied by compressor");
  return {
    availableBytes: (free + speculative + inactive) * pageSize,
    compressedBytes: compressor === null ? null : compressor * pageSize,
  };
}

/** Map darwin `kern.memorystatus_vm_pressure_level` (1, 2, 4). Anything else is unread. */
export function parseDarwinMemoryPressureLevel(
  raw: string | null | undefined,
): LocalMemoryPressure | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value === "1") return "normal";
  if (value === "2") return "warn";
  if (value === "4") return "critical";
  return null;
}

/** Parse linux `/proc/meminfo` `MemAvailable` (KiB) to bytes. */
export function parseLinuxMemAvailable(raw: string | null | undefined): number | null {
  if (typeof raw !== "string") return null;
  const match = /^MemAvailable:\s*(\d+)\s*kB\b/im.exec(raw);
  if (match === null) return null;
  const kib = Number(match[1]);
  return Number.isSafeInteger(kib) && kib >= 0 ? kib * 1024 : null;
}

/** Share of the last 10 seconds, in percent, that marks a PSI stall as pressure. */
export const LINUX_PSI_PRESSURE_PERCENT = 10;

/**
 * Parse linux `/proc/pressure/memory`. `full` means every runnable task was
 * stalled on memory, so a full stall past the line is critical; a `some` stall
 * past it is a warning.
 */
export function parseLinuxMemoryPressure(
  raw: string | null | undefined,
): LocalMemoryPressure | null {
  if (typeof raw !== "string") return null;
  const avg10 = (kind: "some" | "full"): number | null => {
    const match = new RegExp(`^${kind}\\s+avg10=([0-9]+(?:\\.[0-9]+)?)\\b`, "m").exec(raw);
    if (match === null) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) && value >= 0 ? value : null;
  };
  const some = avg10("some");
  if (some === null) return null;
  const full = avg10("full");
  if (full !== null && full >= LINUX_PSI_PRESSURE_PERCENT) return "critical";
  if (some >= LINUX_PSI_PRESSURE_PERCENT) return "warn";
  return "normal";
}

/**
 * Read memory available, compressor, and pressure now. Returns null only when
 * physical memory itself cannot be read; any other unread figure is null.
 */
export function sampleMachineMemory(deps: MachineHardwareDeps = {}): LocalMemorySample | null {
  const totalBytes = (deps.totalmem ?? osTotalmem)();
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) return null;
  const platformName = (deps.platform ?? osPlatform)();
  if (platformName === "darwin") {
    const runSysctl = deps.runSysctl ?? defaultRunSysctl;
    const vm = parseDarwinVmStat((deps.runVmStat ?? defaultRunVmStat)());
    return {
      totalBytes,
      availableBytes: vm?.availableBytes ?? null,
      compressedBytes: vm?.compressedBytes ?? null,
      pressure: parseDarwinMemoryPressureLevel(
        runSysctl(["kern.memorystatus_vm_pressure_level"]),
      ),
    };
  }
  if (platformName === "linux") {
    const readTextFile = deps.readTextFile ?? defaultReadTextFile;
    return {
      totalBytes,
      availableBytes: parseLinuxMemAvailable(readTextFile("/proc/meminfo")),
      compressedBytes: null,
      pressure: parseLinuxMemoryPressure(readTextFile("/proc/pressure/memory")),
    };
  }
  return { totalBytes, availableBytes: null, compressedBytes: null, pressure: null };
}

export interface VolumeSpaceDeps {
  statfs?: (path: string) => { bsize: number; blocks: number; bavail: number } | null;
}

function defaultStatfs(path: string): { bsize: number; blocks: number; bavail: number } | null {
  try {
    const stats = statfsSync(path);
    return { bsize: Number(stats.bsize), blocks: Number(stats.blocks), bavail: Number(stats.bavail) };
  } catch {
    return null;
  }
}

/**
 * Free and total bytes of the volume holding `path`. Free is what an unprivileged
 * process may still write (`bavail`), not the root-reserved remainder.
 */
export function readVolumeSpace(
  path: string,
  deps: VolumeSpaceDeps = {},
): { freeBytes: number; totalBytes: number } | null {
  const stats = (deps.statfs ?? defaultStatfs)(path);
  if (stats === null) return null;
  const freeBytes = stats.bavail * stats.bsize;
  const totalBytes = stats.blocks * stats.bsize;
  if (
    !Number.isSafeInteger(freeBytes) ||
    !Number.isSafeInteger(totalBytes) ||
    totalBytes <= 0 ||
    freeBytes < 0
  ) {
    return null;
  }
  return { freeBytes, totalBytes };
}

/**
 * Read the local machine's hardware profile once. Returns null only if logical
 * CPU count or physical memory cannot be read at all.
 */
export function readMachineHardwareProfile(
  deps: MachineHardwareDeps = {},
): LocalHardwareProfile | null {
  const platformName = (deps.platform ?? osPlatform)();
  const normalizedPlatform = normalizeMachinePlatform(platformName);
  const archName = normalizeMachineArch((deps.arch ?? osArch)());
  const cpuList = (deps.cpus ?? osCpus)();
  const totalMem = (deps.totalmem ?? osTotalmem)();
  const runSysctl = deps.runSysctl ?? defaultRunSysctl;
  const readTextFile = deps.readTextFile ?? defaultReadTextFile;

  const fallbackChip = cleanChipModel(cpuList[0]?.model);
  const fallbackLogical =
    cpuList.length > 0 && cpuList.length <= 4096 ? cpuList.length : null;
  const fallbackMem = Number.isSafeInteger(totalMem) && totalMem > 0 ? totalMem : null;

  if (platformName === "darwin") {
    const brand = cleanChipModel(runSysctl(["machdep.cpu.brand_string"]));
    const countsRaw = runSysctl(["hw.physicalcpu", "hw.logicalcpu", "hw.memsize"]);
    const countLines = countsRaw === null ? [] : countsRaw.trim().split(/\r?\n/);
    const physicalCores =
      parsePositiveInt(countLines[0]) ??
      parsePositiveInt(runSysctl(["hw.physicalcpu"]) ?? undefined);
    const rawLogical =
      parsePositiveInt(countLines[1]) ??
      parsePositiveInt(runSysctl(["hw.logicalcpu"]) ?? undefined) ??
      fallbackLogical;
    const logicalCores =
      rawLogical !== null && rawLogical <= 4096 ? rawLogical : null;
    const memoryBytes =
      parsePositiveInt(countLines[2]) ??
      parsePositiveInt(runSysctl(["hw.memsize"]) ?? undefined) ??
      fallbackMem;

    if (logicalCores === null || memoryBytes === null) return null;
    return {
      chip: brand ?? fallbackChip,
      logicalCores,
      physicalCores,
      memoryBytes,
      platform: normalizedPlatform,
      arch: archName,
    };
  }

  if (platformName === "linux") {
    const cpuinfoRaw = readTextFile("/proc/cpuinfo");
    const parsed = cpuinfoRaw !== null ? parseLinuxCpuinfo(cpuinfoRaw) : null;
    const rawLogical = fallbackLogical ?? parsed?.logicalCores ?? null;
    const logicalCores =
      rawLogical !== null && rawLogical <= 4096 ? rawLogical : null;
    if (logicalCores === null || fallbackMem === null) return null;
    return {
      chip: parsed?.chip ?? fallbackChip,
      logicalCores,
      physicalCores: parsed?.physicalCores ?? null,
      memoryBytes: fallbackMem,
      platform: normalizedPlatform,
      arch: archName,
    };
  }

  if (fallbackLogical === null || fallbackMem === null) return null;
  return {
    chip: fallbackChip,
    logicalCores: fallbackLogical,
    physicalCores: null,
    memoryBytes: fallbackMem,
    platform: normalizedPlatform,
    arch: archName,
  };
}

let cachedHardwareProfile: LocalHardwareProfile | null | undefined;

/** The profile this process has read, or undefined when it has not yet. */
export function rememberedMachineHardwareProfile(): LocalHardwareProfile | null | undefined {
  return cachedHardwareProfile;
}

/** Keep a complete reading for the life of the process. The first one stays. */
export function rememberMachineHardwareProfile(profile: LocalHardwareProfile | null): void {
  if (cachedHardwareProfile === undefined) cachedHardwareProfile = profile;
}

/** Read and memoize the host hardware profile for the life of the process. */
export function getMachineHardwareProfile(): LocalHardwareProfile | null {
  if (cachedHardwareProfile === undefined) {
    cachedHardwareProfile = readMachineHardwareProfile();
  }
  return cachedHardwareProfile;
}

/**
 * Sample OS run-queue load averages and swap usage. Returns null on platforms
 * with no POSIX load average (`win32`).
 */
export function sampleMachineLoadAndSwap(
  deps: MachineHardwareDeps = {},
): LocalLoadAndSwapSample | null {
  const platformName = (deps.platform ?? osPlatform)();
  if (platformName === "win32") return null;

  const avg = (deps.loadavg ?? osLoadavg)();
  const load1m = avg[0];
  const load5m = avg[1];
  const load15m = avg[2];
  if (
    typeof load1m !== "number" ||
    typeof load5m !== "number" ||
    typeof load15m !== "number" ||
    !Number.isFinite(load1m) ||
    !Number.isFinite(load5m) ||
    !Number.isFinite(load15m) ||
    load1m < 0 ||
    load5m < 0 ||
    load15m < 0
  ) {
    return null;
  }

  const runSysctl = deps.runSysctl ?? defaultRunSysctl;
  const readTextFile = deps.readTextFile ?? defaultReadTextFile;

  let swap: { swapUsedBytes: number; swapTotalBytes: number } | null = null;
  if (platformName === "darwin") {
    swap = parseDarwinSwapUsage(runSysctl(["vm.swapusage"]));
  } else if (platformName === "linux") {
    swap = parseLinuxMeminfoSwap(readTextFile("/proc/meminfo"));
  }

  return {
    load1m,
    load5m,
    load15m,
    swapUsedBytes: swap?.swapUsedBytes ?? null,
    swapTotalBytes: swap?.swapTotalBytes ?? null,
  };
}

/** Kill switch for whole-machine load observation: on unless SEORAK_MACHINE=0. */
export function machineEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SEORAK_MACHINE !== "0";
}

/**
 * Fast, zero-subprocess check of whether 1-minute OS load is currently at or past
 * 1x logical CPU cores. Returns `undefined` when machine load is disabled or
 * unmeasured (for example on `win32`), never fabricating `false`.
 */
export function readLiveMachineFullState(options: {
  env?: NodeJS.ProcessEnv;
  platform?: () => NodeJS.Platform;
  loadavg?: () => [number, number, number] | number[];
  logicalCores?: number;
  cpus?: () => Array<{ model: string }>;
} = {}): boolean | undefined {
  if (!machineEnabled(options.env)) return undefined;
  const platformName = (options.platform ?? osPlatform)();
  if (platformName === "win32") return undefined;
  const cores = options.logicalCores ?? (options.cpus ?? osCpus)().length;
  if (!Number.isSafeInteger(cores) || cores < 1) return undefined;
  const load1m = (options.loadavg ?? osLoadavg)()[0];
  if (typeof load1m !== "number" || !Number.isFinite(load1m) || load1m < 0) {
    return undefined;
  }
  return load1m >= cores;
}
