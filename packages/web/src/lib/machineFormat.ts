// Human-readable formatting and attribution helpers for OverviewSnapshot.machine
// (ADR 008 + ADR 009).
//
// Load is said in cores against one computer's own core count, never another
// computer's: each reading in `machines` carries its own hardware, and nothing
// here adds load or time past cores across computers. CPU core-seconds never
// fold into token, cost, or call figures.
import type {
  HeavyCommandRun,
  MachineDeviceReading,
  MachineHardwareSummary,
  MachineReadingSnapshot,
} from '@seorak/types';
import { getToolMeta } from './toolMeta.js';

const GIB = 1024 ** 3;

export function hasMachineData(
  machine: MachineReadingSnapshot | null | undefined,
): boolean {
  if (!machine) return false;
  return (
    machine.machines.length > 0 ||
    machine.byProject.length > 0 ||
    machine.byAgent.length > 0 ||
    machine.heavyCommands.length > 0 ||
    machine.unattributedCoreSeconds !== null
  );
}

/** The computer to show: the requested one when it reported, else the newest. */
export function pickMachineDevice(
  machine: MachineReadingSnapshot | null | undefined,
  deviceKey: string | null = null,
): MachineDeviceReading | null {
  const machines = machine?.machines ?? [];
  if (machines.length === 0) return null;
  return (deviceKey ? machines.find((m) => m.deviceKey === deviceKey) : undefined) ?? machines[0]!;
}

/** True when the observer actually sampled load on this computer in the window.
 *  Without this, "stayed within its cores" would be a claim about time nobody
 *  watched. */
export function hasLoadSamples(device: MachineDeviceReading | null | undefined): boolean {
  return Boolean(device && device.saturation.observedSeconds > 0);
}

/** This computer's core count, the only one its load is read against. */
export function coreDenominator(device: MachineDeviceReading | null | undefined): number | null {
  const cores = device?.hardware.cpuCores;
  return cores != null && cores > 0 ? cores : null;
}

/** "Apple M5 Max, 18 cores", or "18-core computer" when the chip was not reported. */
export function formatDeviceName(hw: MachineHardwareSummary): string {
  return hw.chip ? `${hw.chip}, ${hw.cpuCores} cores` : `${hw.cpuCores}-core computer`;
}

/** One label per reporting computer, in `machines` order. Computers with the
 *  same chip and cores get "computer 2" and on; the device id is never shown. */
export function machineDeviceLabels(
  machines: readonly MachineDeviceReading[],
): Map<string, string> {
  const seen = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const m of machines) {
    const name = formatDeviceName(m.hardware);
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    labels.set(m.deviceKey, n === 1 ? name : `${name}, computer ${n}`);
  }
  return labels;
}

/** Heavy commands that ran on one computer. */
export function commandsOnDevice(
  commands: readonly HeavyCommandRun[],
  deviceKey: string,
): HeavyCommandRun[] {
  return commands.filter((c) => c.deviceKey === deviceKey);
}

/** The one sentence that says process totals can only undercount. */
export const CORE_TIME_FLOOR_NOTE =
  'These totals can only undercount: a process that starts and exits between two 15-second samples is missed.';

export function formatGigabytes(
  bytes: number | null | undefined,
  decimals = 1,
): string {
  if (bytes == null || !Number.isFinite(bytes)) return '--';
  if (bytes <= 0) return '0 GB';
  const gb = bytes / GIB;
  const scale = 10 ** decimals;
  const rounded = Math.round(gb * scale) / scale;
  if (rounded === 0) return `<${(1 / scale).toFixed(decimals)} GB`;
  if (Number.isInteger(rounded)) return `${rounded.toFixed(0)} GB`;
  return `${rounded.toFixed(decimals)} GB`;
}

export function formatWallSeconds(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '--';
  if (seconds <= 0) return '0m';
  if (seconds < 60) return '<1m';
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hours}h` : `${hours}h ${rem}m`;
}

export function formatWallSecondsLong(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '--';
  if (seconds <= 0) return '0 minutes';
  if (seconds < 60) return 'less than a minute';
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins} ${mins === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  const hourPart = `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  if (rem === 0) return hourPart;
  return `${hourPart} ${rem} ${rem === 1 ? 'minute' : 'minutes'}`;
}

export function formatCoreTime(coreSeconds: number | null | undefined): string {
  if (coreSeconds == null || !Number.isFinite(coreSeconds)) return '--';
  if (coreSeconds <= 0) return '0 core-min';
  if (coreSeconds < 60) return '<1 core-min';
  if (coreSeconds < 3600) return `${Math.round(coreSeconds / 60)} core-min`;
  const coreHours = coreSeconds / 3600;
  return coreHours >= 100
    ? `${Math.round(coreHours).toLocaleString()} core-hr`
    : `${coreHours.toFixed(1)} core-hr`;
}

export function formatCores(cores: number | null | undefined): string {
  if (cores == null || !Number.isFinite(cores)) return '--';
  const rounded = Math.round(cores * 10) / 10;
  const num = Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1);
  return `${num} ${rounded === 1 ? 'core' : 'cores'}`;
}

/** Whole threads, as people count a load average. */
export function formatThreads(load1m: number | null | undefined): string {
  if (load1m == null || !Number.isFinite(load1m)) return '--';
  const n = Math.round(load1m);
  return `${n} ${n === 1 ? 'thread' : 'threads'}`;
}

/** "a" or "an" before a spoken number: an 8-core, an 11-core, an 18-core. */
export function articleForNumber(n: number): 'a' | 'an' {
  const s = String(Math.round(Math.abs(n)));
  if (s.startsWith('8')) return 'an';
  if (s.length % 3 === 2 && (s.startsWith('11') || s.startsWith('18'))) return 'an';
  return 'a';
}

/** "18-core Apple M5 Max" or "18-core machine"; null when the profile was not read. */
export function formatHostPhrase(hw: MachineHardwareSummary | null | undefined): string | null {
  if (!hw || !(hw.cpuCores > 0)) return null;
  return hw.chip ? `${hw.cpuCores}-core ${hw.chip}` : `${hw.cpuCores}-core machine`;
}

export function formatHardwareLabel(hw: MachineHardwareSummary | null | undefined): string {
  const host = formatHostPhrase(hw);
  if (!hw || !host) return 'Machine profile not read';
  return `${host}, ${formatGigabytes(hw.memoryBytes, 0)} memory`;
}

/**
 * "about 85 threads running or waiting on an 18-core Apple M5 Max" when load
 * was past the computer's cores, "up to 12 threads on 18 cores" when it was
 * not. A load average counts threads running and threads waiting to run, so it
 * is never said as waiting alone.
 */
export function formatPeakThreadsPhrase(
  peakLoad1m: number | null | undefined,
  hw: MachineHardwareSummary | null | undefined,
): string | null {
  if (peakLoad1m == null || !Number.isFinite(peakLoad1m)) return null;
  const host = formatHostPhrase(hw);
  if (!hw || !host) return null;
  const threads = Math.round(peakLoad1m);
  if (peakLoad1m > hw.cpuCores) {
    return `about ${threads} threads running or waiting on ${articleForNumber(hw.cpuCores)} ${host}`;
  }
  return `up to ${formatThreads(peakLoad1m)} on ${hw.cpuCores} cores`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatMonthDay(ms: number): string {
  const d = new Date(ms);
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

export function formatLocalClock(iso: string | number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatEpisodeRange(startedAt: string, endedAt: string | null): string {
  const start = new Date(startedAt);
  if (Number.isNaN(start.getTime())) return '--';
  const dayPrefix = formatMonthDay(start.getTime());
  const startClock = formatLocalClock(startedAt);
  if (!endedAt) return `${dayPrefix}, ${startClock}, still running`;
  const end = new Date(endedAt);
  if (Number.isNaN(end.getTime())) return `${dayPrefix}, ${startClock}`;
  return `${dayPrefix}, ${startClock} to ${formatLocalClock(endedAt)}`;
}

/** Where a heavy command ran and whether a logged session owned it. Unlogged
 *  work is named as unlogged, never given a guessed agent. */
export function formatCommandAttribution(cmd: HeavyCommandRun): string {
  const agentLabel = cmd.agent ? getToolMeta(cmd.agent).label : null;
  if (cmd.project && agentLabel) return `${cmd.project}, ${agentLabel} session`;
  if (cmd.project) return `${cmd.project}, no logged session`;
  if (agentLabel) return `Outside a tracked repo, ${agentLabel} session`;
  return 'Outside a tracked repo, no logged session';
}

/** Core-seconds a command spent: its average cores held for its duration. */
export function commandCoreSeconds(cmd: HeavyCommandRun): number {
  return Math.max(0, cmd.avgCores) * Math.max(0, cmd.durationSeconds);
}

export interface MachineAttributionTotals {
  /** Core-seconds in logged agent session process trees, across projects. */
  loggedCoreSeconds: number;
  /** Core-seconds in tracked repos with no logged session ancestor. */
  repoUnloggedCoreSeconds: number;
  /** Core-seconds outside every tracked repo, or null when unmeasured. */
  outsideRepoCoreSeconds: number | null;
}

/** All three are core-seconds on the same machine record; they are reported
 *  side by side and never folded into an agent total. */
export function computeMachineAttributionTotals(
  machine: MachineReadingSnapshot,
): MachineAttributionTotals {
  let loggedCoreSeconds = 0;
  let repoUnloggedCoreSeconds = 0;
  for (const p of machine.byProject) {
    loggedCoreSeconds += p.loggedCoreSeconds;
    repoUnloggedCoreSeconds += p.unloggedCoreSeconds;
  }
  return {
    loggedCoreSeconds,
    repoUnloggedCoreSeconds,
    outsideRepoCoreSeconds: machine.unattributedCoreSeconds,
  };
}

export function projectCoreSeconds(p: {
  loggedCoreSeconds: number;
  unloggedCoreSeconds: number;
}): number {
  return p.loggedCoreSeconds + p.unloggedCoreSeconds;
}
