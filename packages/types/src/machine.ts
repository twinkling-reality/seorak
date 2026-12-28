/**
 * Whole-machine hardware, local process-tree attribution, saturation windows,
 * and episodic heavy-command contracts.
 *
 * Seorak observes the machine beside its agent adapters so an unattended day or
 * night of runs is legible in cores, memory, swap, projects, and commands. It
 * never kills, stops, throttles, or schedules processes, never blends cross-tool
 * token or cost denominators into CPU figures, and treats local inference
 * binaries as ordinary CPU and memory processes with no model-router or GPU
 * special cases.
 *
 * Units never mix. Load (`load1m`) is threads running or waiting to run, read against
 * one machine's `logicalCores`; core-seconds are CPU time measured from
 * cumulative per-process CPU-time deltas between samples; memory is bytes.
 * "Saturated" and "already full" are both exactly 1x logical cores. Processes
 * that start and exit between two samples are not counted, so core-seconds
 * are a floor, never an estimate.
 *
 * Publish-safe: wire contracts, closed enums, and structural bounds only.
 */
import type { AgentId } from "./agent.ts";

export const MACHINE_PLATFORMS = ["darwin", "linux", "win32", "other"] as const;
export type MachinePlatform = (typeof MACHINE_PLATFORMS)[number];

/**
 * Closed pattern for a sanitized, content-free heavy-command descriptor
 * (for example "python3:unittest", "node:vitest", "chrome-headless", "ollama").
 * Raw CLI arguments, file paths, flags, quotes, spaces, and environment values
 * cannot match this pattern and never leave the collector.
 */
export const MACHINE_COMMAND_DESCRIPTOR_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,47}$/;

/** Canonical UTC hour-bucket start timestamp ("YYYY-MM-DDTHH:00:00.000Z"). */
export const MACHINE_HOUR_BUCKET_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/;

/** Structural bounds enforced by collector emit guards and worker ingest validation. */
export const MACHINE_EVENT_LIMITS = {
  projectsPerBucket: 32,
  agentsPerBucket: 16,
  saturationWindowsPerBucket: 16,
  repoIdsPerSaturationWindow: 16,
  agentsPerSaturationWindow: 16,
  chipCharacters: 128,
  archCharacters: 32,
} as const;

/** Result-size caps on OverviewSnapshot.machine arrays. */
export const MACHINE_OVERVIEW_LIMITS = {
  /** Computers described, newest reading first. */
  machines: 8,
  /** Past-cores episodes per computer, newest first. */
  saturationWindows: 48,
  /** Hourly load rows per computer, the newest 31 days of hours. */
  hours: 744,
  heavyCommands: 50,
} as const;

/**
 * How often the collector may send each machine event (ADR 009). A reader can
 * rely on these bounds; the collector enforces them before append.
 *
 * - `machine.load` is sent once for an hour, when the hour has ended. A collector
 *   that starts can repeat the newest one under the same `eventId`. An hour that the
 *   computer's clock went back into is sent again, and the newer event wins.
 * - `machine.command` is sent at most `commandSnapshotsPerRun` times per heavy
 *   run: once when it starts and once when it ends.
 */
export const MACHINE_EMISSION_LIMITS = {
  commandSnapshotsPerRun: 2,
} as const;

/**
 * What makes a command heavy enough to be recorded as a `machine.command`: at
 * least `cores` CPU cores, or at least `memoryBytes` resident with at least
 * `memoryCores` cores. Every command past this floor gets a start snapshot, so a
 * `full_machine` limit is never stricter on one plane than the other. The
 * nudge's own `heavyCommandMinCores` cannot go below `cores`.
 */
export const MACHINE_HEAVY_FLOOR = {
  cores: 1,
  memoryBytes: 2 * 1024 * 1024 * 1024,
  memoryCores: 0.25,
} as const;

/**
 * How an adapter's sessions are bound to the processes they start, so their
 * descendants' CPU can be credited to a logged session.
 *
 * - `session-start-pid`: the agent's SessionStart hook records its host pid.
 * - `rollout-holder`: the session binds to the process holding its rollout file
 *   open, or to the one agent process in its repository.
 * - `none`: no join; the agent's work is counted as unlogged load in its project.
 *
 * An agent missing from this table cannot be joined. Per-agent machine figures
 * only ever cover agents that can be, so they never enter a cross-agent
 * comparison as if every agent were measured the same way.
 */
export type MachineProcessJoin = "session-start-pid" | "rollout-holder" | "none";

export const MACHINE_PROCESS_JOIN: Readonly<Record<string, MachineProcessJoin>> = {
  "claude-code": "session-start-pid",
  codex: "rollout-holder",
  "gemini-cli": "session-start-pid",
  cursor: "session-start-pid",
};

/** Whether an agent's sessions can be joined to the processes they start. */
export function canJoinSessionProcesses(agent: AgentId): boolean {
  const join = MACHINE_PROCESS_JOIN[agent];
  return join !== undefined && join !== "none";
}

/**
 * Hardware denominator read once on the observed computer and carried on each
 * machine.load bucket rollup so windowed reads need no un-windowed event seek.
 */
export interface MachineHardwareProfile {
  /** OS-reported chip model (for example "Apple M5 Max"), or null when unreported. */
  chip: string | null;
  /** Physical CPU core count when reported separately from logical cores, else null. */
  physicalCores: number | null;
  /** Logical CPU core count: the 1x denominator for load-average saturation (>= 1). */
  logicalCores: number;
  /** Installed physical memory in bytes (>= 1). */
  memoryBytes: number;
  /** Normalized OS platform family, or null when unreported. */
  platform: MachinePlatform | null;
  /** CPU architecture token (for example "arm64" or "x64"), or null when unreported. */
  arch: string | null;
}

/** Per-repository CPU and memory attribution inside one machine.load hour bucket. */
export interface MachineLoadProjectSlice {
  /** Salted per-repo id (same recipe as session.start). Never a filesystem path. */
  repoId: string;
  /** Repo basename label (empty string when suppressed or unavailable; never a path). */
  repoLabel: string;
  /** Core-seconds attributed to processes inside a logged agent session's process tree. */
  loggedCoreSeconds: number;
  /** Core-seconds attributed to processes rooted in this repo with no logged session ancestor. */
  unloggedCoreSeconds: number;
  /** Peak concurrent CPU cores observed for this repo during the bucket. */
  peakCores: number;
  /** Peak resident memory in bytes observed for this repo during the bucket, or null when unmeasured. */
  peakMemoryBytes: number | null;
  /** Seconds within the bucket where the machine exceeded 1x cores while this repo burned CPU. */
  saturatedSeconds: number;
}

/** Per-agent CPU attribution inside one machine.load hour bucket (logged session trees only). */
export interface MachineLoadAgentSlice {
  /** Logged agent family whose session process tree owned the work (never guessed for unlogged processes). */
  agent: AgentId;
  /** Core-seconds attributed to this agent's logged session process trees in the bucket. */
  coreSeconds: number;
  /** Peak concurrent CPU cores observed across this agent's logged session process trees in the bucket. */
  peakCores: number;
}

/** One contiguous episode where 1-minute OS load exceeded 1x logical CPU cores. */
export interface MachineSaturationWindow {
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
  /** Highest 1-minute OS load average observed during this episode. */
  peakLoad1m: number;
  /** Mean 1-minute OS load average across samples inside this episode. */
  avgLoad1m: number;
  /** Highest swap bytes in use observed during this episode, or null when swap is unmeasured. */
  peakSwapBytes: number | null;
  /** Salted repoIds whose processes burned CPU during this episode. */
  repoIds: string[];
  /** Logged agent ids whose session trees burned CPU during this episode. */
  agents: AgentId[];
}

/** One computer's hardware, from its newest machine.load row in the window. */
export interface MachineHardwareSummary {
  /** Chip model, or null when unreported. */
  chip: string | null;
  /** Physical CPU core count, or null when unreported. */
  physicalCores: number | null;
  /** Logical CPU cores: this computer's denominator for load. */
  cpuCores: number;
  /** Installed physical memory in bytes. */
  memoryBytes: number;
}

/** Fresh most-recent machine load reading on OverviewSnapshot.machine. */
export interface MachineLiveSample {
  observedAt: string;
  /** 1-minute OS load average: threads running or waiting to run, uncapped at cpuCores. */
  load1m: number;
  /** Swap bytes in use at observedAt, or null when swap is unmeasured. */
  swapUsedBytes: number | null;
  /** True when load1m exceeded 1x logical CPU cores at observedAt. */
  saturated: boolean;
}

/** One computer's observation and > 1x core saturation summary over the window. */
export interface MachineSaturationSummary {
  /** Total wall seconds sampled by the local machine observer in the window. */
  observedSeconds: number;
  /** Wall seconds within observedSeconds where 1-minute load exceeded 1x logical CPU cores. */
  saturatedSeconds: number;
  /** Highest 1-minute load average observed in the window, or null when unmeasured. */
  peakLoad1m: number | null;
  /** Timestamp of peakLoad1m, or null when peakLoad1m is null. */
  peakAt: string | null;
  /** Highest swap bytes in use observed in the window, or null when swap is unmeasured. */
  peakSwapBytes: number | null;
}

/** Window-wide per-project machine spend on OverviewSnapshot.machine. */
export interface MachineProjectUsage {
  repoId: string;
  /** Resolved project display label (basename or merged project name; never a path). */
  project: string;
  /** Core-seconds joined to a logged agent session's process tree in this project. */
  loggedCoreSeconds: number;
  /** Core-seconds matched to this project's path without a logged agent session ancestor. */
  unloggedCoreSeconds: number;
  /** Peak concurrent CPU cores observed for this project in the window. */
  peakCores: number;
  /** Peak resident memory in bytes observed for this project in the window, or null when unmeasured. */
  peakMemoryBytes: number | null;
  /** Seconds the machine spent past 1x cores while this project burned CPU. */
  saturatedSeconds: number;
  /** Heavy command runs attributed to this project in the window. */
  heavyCommandCount: number;
}

/** Window-wide per-agent machine spend over logged session process trees on OverviewSnapshot.machine. */
export interface MachineAgentUsage {
  agent: AgentId;
  /** Core-seconds joined to logged sessions of this agent in the window. */
  coreSeconds: number;
  /** Peak concurrent CPU cores across logged sessions of this agent in the window. */
  peakCores: number;
  /** Heavy command runs joined to logged sessions of this agent in the window. */
  heavyCommandCount: number;
  /** Heavy command runs joined to this agent that started into an already-full machine. */
  startedIntoFullMachineCount: number;
}

/**
 * One continuous run of load past one full set of a computer's cores. The
 * collector closes its hour's window at the hour boundary; the projection joins
 * windows that touch across it, so one night-long episode reads as one.
 */
export interface MachineSaturationEpisode extends MachineSaturationWindow {
  /** Logical cores of the computer this episode was measured against. */
  cpuCores: number;
}

/** One UTC hour of one computer's load, from its machine.load row for that hour. */
export interface MachineLoadHour {
  /** UTC hour start ("YYYY-MM-DDTHH:00:00.000Z"). */
  hour: string;
  /** Logical cores the hour was measured against. */
  cpuCores: number;
  /** Seconds the observer sampled in this hour (0..3600). Unsampled time is a gap, not a calm hour. */
  observedSeconds: number;
  /** Seconds of observedSeconds past one full set of cores. */
  saturatedSeconds: number;
  /** Highest 1-minute load sampled in the hour, or null when nothing was sampled. */
  peakLoad1m: number | null;
  /** Highest swap in use sampled in the hour, or null when unmeasured. */
  peakSwapBytes: number | null;
}

/**
 * One computer's reading. Every load figure here is stated against this
 * computer's own cores and never against another's.
 */
export interface MachineDeviceReading {
  /** The collector installation's random device id. Opaque; not a credential or a hardware serial. */
  deviceKey: string;
  hardware: MachineHardwareSummary;
  /** Fresh most-recent sample, or null when this computer's newest row is older than five minutes. */
  live: MachineLiveSample | null;
  saturation: MachineSaturationSummary;
  /** Past-cores episodes, newest first, capped at MACHINE_OVERVIEW_LIMITS.saturationWindows. */
  windows: MachineSaturationEpisode[];
  /** Hourly load, oldest first, capped at MACHINE_OVERVIEW_LIMITS.hours (the newest are kept). */
  hours: MachineLoadHour[];
}

/** One episodic heavy command run projected onto OverviewSnapshot.machine. */
export interface HeavyCommandRun {
  commandRunId: string;
  /** deviceKey of the computer that ran it. */
  deviceKey: string;
  /** Sanitized content-free command descriptor matching MACHINE_COMMAND_DESCRIPTOR_PATTERN. */
  command: string;
  /** OS start time of the command's leader process. */
  startedAt: string;
  /** Null while the command episode is still running. */
  endedAt: string | null;
  /** Wall seconds from startedAt to endedAt, or to the latest sample while running. */
  durationSeconds: number;
  /** Core-seconds over the seconds the observer sampled this command. */
  avgCores: number;
  peakCores: number;
  peakMemoryBytes: number | null;
  /** Logical CPU core count of the machine that ran this command. */
  cpuCores: number;
  /** 1-minute OS load average when this command started, or null when unavailable. */
  load1mAtStart: number | null;
  /** True when this command started while load1m was already at or past 1x cpuCores. */
  startedIntoFullMachine: boolean;
  /** True when this command ran during any > 1x core saturation window. */
  ranDuringSaturation: boolean;
  /** Salted repoId when the process cwd resolved inside a repository, else null. */
  repoId: string | null;
  /** Resolved project display label when repoId is non-null, else null. */
  project: string | null;
  /** Joined logged SessionId when (pid, ppid, time) matched an active session tree, else null. */
  sessionId: string | null;
  /** Joined logged session's AgentId when sessionId is non-null, else null. */
  agent: AgentId | null;
}

/**
 * OverviewSnapshot.machine — per-computer load and hardware, project/agent core
 * attribution, unattributed host load, and heavy commands over `rangeDays`.
 *
 * `machines` holds one reading per computer that sent machine.load rows in the
 * window, newest first. Core-seconds, memory peaks, and heavy runs carry no
 * shared denominator (each run names its own computer and cores), so they stay
 * top-level and cover every computer.
 *
 * Non-nullable plain object with honest-empty null / [] leaves when no
 * machine.load or machine.command rows have arrived.
 */
export interface MachineReadingSnapshot {
  machines: MachineDeviceReading[];
  byProject: MachineProjectUsage[];
  byAgent: MachineAgentUsage[];
  /** Core-seconds outside every repository across all computers, or null when no load was sampled. */
  unattributedCoreSeconds: number | null;
  heavyCommands: HeavyCommandRun[];
}

/** Construct a fresh honest-empty MachineReadingSnapshot with unmeasured null / [] leaves. */
export function emptyMachineReading(): MachineReadingSnapshot {
  return {
    machines: [],
    byProject: [],
    byAgent: [],
    unattributedCoreSeconds: null,
    heavyCommands: [],
  };
}
