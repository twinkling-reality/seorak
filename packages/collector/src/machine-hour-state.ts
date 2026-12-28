/**
 * machine-hour-state.ts: the running rollup of one UTC hour of machine load.
 *
 * The daemon folds each observation into it and keeps it in SQLite. While the
 * hour runs, every reader makes its `machine.load` event from the kept state.
 * When the hour has ended, the daemon stores that event once.
 */
import { createHash } from "node:crypto";
import {
  MACHINE_EVENT_LIMITS,
  canJoinSessionProcesses,
  type MachineHardwareProfile,
  type MachineLoadAgentSlice,
  type MachineLoadEvent,
  type MachineLoadProjectSlice,
  type MachineSaturationWindow,
} from "@seorak/types";
import type { MachineTickObservation, TrackedHeavyCommandRun } from "./machine-observer.ts";

export const SALTED_HASH_RE = /^[0-9a-f]{64}$/;

interface PersistedProjectAcc {
  repoId: string;
  repoLabel: string;
  loggedCoreSeconds: number;
  unloggedCoreSeconds: number;
  peakCores: number;
  peakMemoryBytes: number | null;
  saturatedSeconds: number;
}

interface PersistedAgentAcc {
  agent: string;
  coreSeconds: number;
  peakCores: number;
}

interface PersistedActiveSaturation {
  startedAtMs: number;
  endedAtMs: number;
  durationSeconds: number;
  peakLoad1m: number;
  loadWeightedSum: number;
  peakSwapBytes: number | null;
  repoIds: string[];
  agents: string[];
}

interface PersistedSwapSample {
  atMs: number;
  bytes: number;
}

export interface PersistedMachineHourState {
  version: 1;
  bucket: string;
  hardware: MachineHardwareProfile;
  observedSeconds: number;
  saturatedSeconds: number;
  latestLoad1m: number | null;
  latestSwapUsedBytes: number | null;
  peakLoad1m: number | null;
  peakAt: string | null;
  peakSwapBytes: number | null;
  unattributedCoreSeconds: number;
  byProject: Record<string, PersistedProjectAcc>;
  byAgent: Record<string, PersistedAgentAcc>;
  closedWindows: MachineSaturationWindow[];
  activeWindow: PersistedActiveSaturation | null;
  /** The computer observed. Null in a state an older build wrote, which stored its own rows. */
  deviceId: string | null;
  /** Observations folded in. It only grows, so of two rows for one hour the one with more is newer. */
  samples: number;
  /** The latest instant folded in, which a clock set back does not lower. */
  latestAtMs: number;
  /** Swap in use every two minutes, in the order it was seen (capacity-observation.ts). */
  swapSamples: PersistedSwapSample[];
  /** Heavy commands whose end is not stored yet, for the daemon that starts after this one. */
  openRuns: TrackedHeavyCommandRun[];
}

/** Two slices follow each other when this close: a slice is measured in whole milliseconds. */
const WINDOW_GAP_MS = 1_000;

const SWAP_SAMPLE_CADENCE_MS = 120_000;
/** An hour holds 30 at that cadence, and more only when the clock was set back into it. */
const SWAP_SAMPLES_KEPT = 31;

function emptyHourState(
  bucket: string,
  hardware: MachineHardwareProfile,
): PersistedMachineHourState {
  return {
    version: 1,
    bucket,
    hardware,
    observedSeconds: 0,
    saturatedSeconds: 0,
    latestLoad1m: null,
    latestSwapUsedBytes: null,
    peakLoad1m: null,
    peakAt: null,
    peakSwapBytes: null,
    unattributedCoreSeconds: 0,
    byProject: {},
    byAgent: {},
    closedWindows: [],
    activeWindow: null,
    deviceId: null,
    samples: 0,
    latestAtMs: 0,
    swapSamples: [],
    openRuns: [],
  };
}

/** The state to fold the next observation of `bucket` into: the kept one, or an empty one. */
export function parsePersistedHourState(
  raw: string | null,
  bucket: string,
  hardware: MachineHardwareProfile,
): PersistedMachineHourState {
  const kept = raw === null ? null : readPersistedHourState(raw, bucket);
  return kept === null ? emptyHourState(bucket, hardware) : { ...kept, hardware };
}

/** Swap samples of a kept state, whichever build wrote it. */
export function readSwapSamples(value: unknown): PersistedSwapSample[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (sample): sample is PersistedSwapSample =>
      sample !== null &&
      typeof sample === "object" &&
      Number.isFinite(sample.atMs) &&
      Number.isFinite(sample.bytes) &&
      sample.bytes >= 0,
  );
}

/** The last instant a `Date` can hold. */
const MAX_DATE_MS = 8.64e15;

/** The runs of a kept state that hold all that a stored row is built from. */
export function readOpenRuns(value: unknown): TrackedHeavyCommandRun[] {
  if (!Array.isArray(value)) return [];
  const atLeastZero = (field: unknown) => Number.isFinite(field) && Number(field) >= 0;
  const text = (field: unknown) => field === null || typeof field === "string";
  return value.filter(
    (run): run is TrackedHeavyCommandRun =>
      run !== null &&
      typeof run === "object" &&
      typeof run.id === "string" &&
      typeof run.command === "string" &&
      Number.isSafeInteger(run.leaderPid) &&
      [run.startedAtMs, run.lastSeenAtMs].every((ms) => atLeastZero(ms) && ms <= MAX_DATE_MS) &&
      [run.observedSeconds, run.coreSeconds, run.avgCores, run.peakCores, run.peakMemoryBytes].every(
        atLeastZero,
      ) &&
      (run.load1mAtStart === null || Number.isFinite(run.load1mAtStart)) &&
      [run.repoId, run.project, run.sessionId, run.agent].every(text),
  );
}

/** A kept state as it was written, or null when it is not one of `bucket`. */
function readPersistedHourState(raw: string, bucket: string): PersistedMachineHourState | null {
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedMachineHourState>;
    if (parsed.version !== 1 || parsed.bucket !== bucket || !parsed.hardware) return null;
    return {
      version: 1,
      bucket,
      hardware: parsed.hardware,
      observedSeconds: Number.isFinite(parsed.observedSeconds)
        ? Math.min(3600, Math.max(0, Number(parsed.observedSeconds)))
        : 0,
      saturatedSeconds: Number.isFinite(parsed.saturatedSeconds)
        ? Math.min(3600, Math.max(0, Number(parsed.saturatedSeconds)))
        : 0,
      latestLoad1m:
        typeof parsed.latestLoad1m === "number" && Number.isFinite(parsed.latestLoad1m)
          ? parsed.latestLoad1m
          : null,
      latestSwapUsedBytes:
        typeof parsed.latestSwapUsedBytes === "number" &&
        Number.isSafeInteger(parsed.latestSwapUsedBytes)
          ? parsed.latestSwapUsedBytes
          : null,
      peakLoad1m:
        typeof parsed.peakLoad1m === "number" && Number.isFinite(parsed.peakLoad1m)
          ? parsed.peakLoad1m
          : null,
      peakAt: typeof parsed.peakAt === "string" ? parsed.peakAt : null,
      peakSwapBytes:
        typeof parsed.peakSwapBytes === "number" &&
        Number.isSafeInteger(parsed.peakSwapBytes)
          ? parsed.peakSwapBytes
          : null,
      unattributedCoreSeconds: Number.isFinite(parsed.unattributedCoreSeconds)
        ? Math.max(0, Number(parsed.unattributedCoreSeconds))
        : 0,
      byProject:
        parsed.byProject && typeof parsed.byProject === "object"
          ? parsed.byProject
          : {},
      byAgent:
        parsed.byAgent && typeof parsed.byAgent === "object"
          ? parsed.byAgent
          : {},
      closedWindows: Array.isArray(parsed.closedWindows) ? parsed.closedWindows : [],
      activeWindow:
        parsed.activeWindow && typeof parsed.activeWindow === "object"
          ? parsed.activeWindow
          : null,
      deviceId:
        typeof parsed.deviceId === "string" && parsed.deviceId.length > 0
          ? parsed.deviceId
          : null,
      samples:
        typeof parsed.samples === "number" &&
        Number.isSafeInteger(parsed.samples) &&
        parsed.samples >= 0
          ? parsed.samples
          : 0,
      latestAtMs:
        typeof parsed.latestAtMs === "number" && Number.isFinite(parsed.latestAtMs)
          ? parsed.latestAtMs
          : 0,
      swapSamples: readSwapSamples(parsed.swapSamples),
      openRuns: [],
    };
  } catch {
    return null;
  }
}

export function sanitizeLabel(label: string | null | undefined): string {
  if (typeof label !== "string") return "";
  const cleaned = label.replace(/[/\\]+/g, "").trim();
  return cleaned.length > 255 ? cleaned.slice(0, 255) : cleaned;
}

export function finalizeSaturationWindow(active: PersistedActiveSaturation): MachineSaturationWindow {
  const durationSeconds = Math.max(0, active.durationSeconds);
  const avgLoad1m =
    durationSeconds > 0
      ? active.loadWeightedSum / durationSeconds
      : active.peakLoad1m;
  return {
    startedAt: new Date(active.startedAtMs).toISOString(),
    endedAt: new Date(Math.max(active.startedAtMs, active.endedAtMs)).toISOString(),
    durationSeconds,
    peakLoad1m: active.peakLoad1m,
    avgLoad1m,
    peakSwapBytes: active.peakSwapBytes,
    repoIds: [...new Set(active.repoIds)]
      .filter((id) => SALTED_HASH_RE.test(id))
      .sort()
      .slice(0, MACHINE_EVENT_LIMITS.repoIdsPerSaturationWindow),
    agents: [...new Set(active.agents)]
      .filter((agent) => canJoinSessionProcesses(agent))
      .sort()
      .slice(0, MACHINE_EVENT_LIMITS.agentsPerSaturationWindow),
  };
}

/**
 * One id for one hour of one computer with one content. Closing an hour twice
 * stores it once. An hour that the clock went back into after it was stored gets
 * a second row, and that row wins a tie on `at` because the greater id does: it
 * holds more observed time, or more samples once the hour is full. An older build
 * keeps the time and drops the samples, so the time comes first. The prefix sorts
 * after every random UUID, which is what the rows of older builds carry.
 */
function machineHourEventId(deviceId: string, state: PersistedMachineHourState): string {
  const hour = createHash("sha256")
    .update(`${deviceId}:${state.bucket}`)
    .digest("hex")
    .slice(0, 32);
  const observedMs = String(Math.round(state.observedSeconds * 1_000)).padStart(7, "0");
  return `machine-hour-${hour}-${observedMs}-${String(state.samples).padStart(8, "0")}`;
}

function toMachineLoadEvent(
  state: PersistedMachineHourState,
  deviceId: string,
  atMs: number,
): MachineLoadEvent {
  const observedSeconds = Math.min(3600, Math.max(0, state.observedSeconds));
  const saturatedSeconds = Math.min(
    observedSeconds,
    Math.max(0, state.saturatedSeconds),
  );
  const byProject: MachineLoadProjectSlice[] = Object.values(state.byProject)
    .filter((item) => SALTED_HASH_RE.test(item.repoId))
    .map((item) => ({
      repoId: item.repoId,
      repoLabel: sanitizeLabel(item.repoLabel),
      loggedCoreSeconds: Math.max(0, item.loggedCoreSeconds),
      unloggedCoreSeconds: Math.max(0, item.unloggedCoreSeconds),
      peakCores: Math.max(0, item.peakCores),
      peakMemoryBytes:
        item.peakMemoryBytes !== null && item.peakMemoryBytes >= 0
          ? Math.round(item.peakMemoryBytes)
          : null,
      saturatedSeconds: Math.min(
        observedSeconds,
        Math.max(0, item.saturatedSeconds),
      ),
    }))
    .sort(
      (a, b) =>
        b.loggedCoreSeconds +
          b.unloggedCoreSeconds -
          (a.loggedCoreSeconds + a.unloggedCoreSeconds) ||
        b.peakCores - a.peakCores ||
        a.repoId.localeCompare(b.repoId),
    )
    .slice(0, MACHINE_EVENT_LIMITS.projectsPerBucket);

  const byAgent: MachineLoadAgentSlice[] = Object.values(state.byAgent)
    .filter((item) => canJoinSessionProcesses(item.agent))
    .map((item) => ({
      agent: item.agent,
      coreSeconds: Math.max(0, item.coreSeconds),
      peakCores: Math.max(0, item.peakCores),
    }))
    .sort((a, b) => b.coreSeconds - a.coreSeconds || a.agent.localeCompare(b.agent))
    .slice(0, MACHINE_EVENT_LIMITS.agentsPerBucket);

  const allWindows = [
    ...state.closedWindows,
    ...(state.activeWindow !== null
      ? [finalizeSaturationWindow(state.activeWindow)]
      : []),
  ]
    .sort(
      (a, b) =>
        b.startedAt.localeCompare(a.startedAt) ||
        b.endedAt.localeCompare(a.endedAt),
    )
    .slice(0, MACHINE_EVENT_LIMITS.saturationWindowsPerBucket);

  return {
    kind: "machine.load",
    eventId: machineHourEventId(deviceId, state),
    sessionId: `machine:${deviceId}`,
    at: new Date(atMs).toISOString(),
    deviceId,
    bucket: `${state.bucket}:00:00.000Z`,
    hardware: state.hardware,
    latestLoad1m: state.latestLoad1m,
    latestSwapUsedBytes: state.latestSwapUsedBytes,
    observedSeconds,
    saturatedSeconds,
    peakLoad1m: state.peakLoad1m,
    peakAt: state.peakLoad1m === null ? null : state.peakAt,
    peakSwapBytes: state.peakSwapBytes,
    unattributedCoreSeconds: Math.max(0, state.unattributedCoreSeconds),
    byProject,
    byAgent,
    saturationWindows: allWindows,
  };
}

/** One row of `local_machine_hour_state`. */
export interface KeptMachineHour {
  bucket: string;
  state_json: string;
  updated_at: string;
}

/**
 * The event a kept state stands for, or null when it cannot be read.
 *
 * It is dated when the state was last written, so the reading in it is never
 * called fresher than it is. An hour that has `ended` is dated by the latest
 * instant folded in: a clock set back must not date it before a row it was
 * already stored in. `deviceId` names the computer for a state that does not.
 */
export function keptHourEvent(
  kept: KeptMachineHour,
  options: { ended: boolean; deviceId: string },
): { event: MachineLoadEvent; ownDevice: boolean } | null {
  const state = readPersistedHourState(kept.state_json, kept.bucket);
  const startMs = Date.parse(`${kept.bucket}:00:00.000Z`);
  const writtenMs = Date.parse(kept.updated_at);
  if (state === null) return null;
  if (!Number.isFinite(startMs) || !Number.isFinite(writtenMs)) return null;
  const dated = options.ended ? Math.max(writtenMs, state.latestAtMs) : writtenMs;
  const atMs = Math.min(startMs + 3_600_000 - 1, Math.max(startMs, dated));
  try {
    return {
      event: toMachineLoadEvent(state, state.deviceId ?? options.deviceId, atMs),
      ownDevice: state.deviceId !== null,
    };
  } catch {
    // A state damaged on disk can hold a date that does not exist.
    return null;
  }
}

/** A tick can land between the instant a read is for and the moment it reads. */
const READ_LAG_MS = 60_000;

/**
 * An hour's event as a read of everything before `untilIso` may use it. The
 * hour's totals are taken whole and dated just before that instant. The load
 * and swap in it are the reading at that instant only when they were measured
 * within a minute of it.
 */
export function machineLoadBefore(event: MachineLoadEvent, untilIso: string): MachineLoadEvent {
  if (event.at < untilIso) return event;
  const untilMs = Date.parse(untilIso);
  const measuredLater = Date.parse(event.at) - untilMs > READ_LAG_MS;
  return {
    ...event,
    at: new Date(untilMs - 1).toISOString(),
    ...(measuredLater ? { latestLoad1m: null, latestSwapUsedBytes: null } : {}),
    saturationWindows: event.saturationWindows.filter((window) => window.startedAt < untilIso),
  };
}

export function foldSliceIntoHourState(
  state: PersistedMachineHourState,
  obs: MachineTickObservation,
  deviceId: string,
  sliceSeconds: number,
  sliceStartMs: number,
  sliceEndMs: number,
): void {
  const remainingRoom = Math.max(0, 3600 - state.observedSeconds);
  const clampedSeconds = Math.min(remainingRoom, Math.max(0, sliceSeconds));
  const scale =
    obs.dtSeconds > 0 ? Math.min(1, clampedSeconds / obs.dtSeconds) : 0;

  state.deviceId = deviceId;
  state.samples += 1;
  state.latestAtMs = Math.max(state.latestAtMs, sliceEndMs);
  state.observedSeconds += clampedSeconds;
  state.latestLoad1m = obs.load1m;
  state.latestSwapUsedBytes = obs.swapUsedBytes;
  if (state.peakLoad1m === null || obs.load1m > state.peakLoad1m) {
    state.peakLoad1m = obs.load1m;
    state.peakAt = new Date(sliceEndMs).toISOString();
  }
  if (obs.swapUsedBytes !== null) {
    state.peakSwapBytes =
      state.peakSwapBytes === null
        ? obs.swapUsedBytes
        : Math.max(state.peakSwapBytes, obs.swapUsedBytes);
    const last = state.swapSamples.at(-1);
    // Either direction, so a clock set back does not stop the samples until it catches up.
    if (last === undefined || Math.abs(sliceEndMs - last.atMs) >= SWAP_SAMPLE_CADENCE_MS) {
      state.swapSamples.push({ atMs: sliceEndMs, bytes: obs.swapUsedBytes });
      state.swapSamples = state.swapSamples.slice(-SWAP_SAMPLES_KEPT);
    }
  }

  state.unattributedCoreSeconds += obs.unattributedCoreSeconds * scale;

  const activeRepoIds: string[] = [];
  for (const proj of obs.byProject) {
    if (!SALTED_HASH_RE.test(proj.repoId)) continue;
    activeRepoIds.push(proj.repoId);
    let acc = state.byProject[proj.repoId];
    if (acc === undefined) {
      acc = {
        repoId: proj.repoId,
        repoLabel: proj.project,
        loggedCoreSeconds: 0,
        unloggedCoreSeconds: 0,
        peakCores: 0,
        peakMemoryBytes: null,
        saturatedSeconds: 0,
      };
      state.byProject[proj.repoId] = acc;
    } else if (!acc.repoLabel && proj.project) {
      acc.repoLabel = proj.project;
    }
    acc.loggedCoreSeconds += proj.loggedCoreSeconds * scale;
    acc.unloggedCoreSeconds += proj.unloggedCoreSeconds * scale;
    acc.peakCores = Math.max(acc.peakCores, proj.loggedCores + proj.unloggedCores);
    acc.peakMemoryBytes =
      acc.peakMemoryBytes === null
        ? proj.memoryBytes
        : Math.max(acc.peakMemoryBytes, proj.memoryBytes);
    if (obs.saturated) {
      acc.saturatedSeconds += clampedSeconds;
    }
  }

  const activeAgents: string[] = [];
  for (const ag of obs.byAgent) {
    if (!canJoinSessionProcesses(ag.agent)) continue;
    activeAgents.push(ag.agent);
    let acc = state.byAgent[ag.agent];
    if (acc === undefined) {
      acc = {
        agent: ag.agent,
        coreSeconds: 0,
        peakCores: 0,
      };
      state.byAgent[ag.agent] = acc;
    }
    acc.coreSeconds += ag.coreSeconds * scale;
    acc.peakCores = Math.max(acc.peakCores, ag.cores);
  }

  // An episode is contiguous, so one that nobody watched up to this slice is over.
  if (
    state.activeWindow !== null &&
    Math.abs(sliceStartMs - state.activeWindow.endedAtMs) > WINDOW_GAP_MS
  ) {
    state.closedWindows.push(finalizeSaturationWindow(state.activeWindow));
    state.activeWindow = null;
  }
  if (obs.saturated) {
    state.saturatedSeconds += clampedSeconds;
    if (state.activeWindow === null) {
      state.activeWindow = {
        startedAtMs: sliceStartMs,
        endedAtMs: sliceEndMs,
        durationSeconds: clampedSeconds,
        peakLoad1m: obs.load1m,
        loadWeightedSum: obs.load1m * clampedSeconds,
        peakSwapBytes: obs.swapUsedBytes,
        repoIds: activeRepoIds,
        agents: activeAgents,
      };
    } else {
      state.activeWindow.endedAtMs = sliceEndMs;
      state.activeWindow.durationSeconds += clampedSeconds;
      state.activeWindow.peakLoad1m = Math.max(
        state.activeWindow.peakLoad1m,
        obs.load1m,
      );
      state.activeWindow.loadWeightedSum += obs.load1m * clampedSeconds;
      if (obs.swapUsedBytes !== null) {
        state.activeWindow.peakSwapBytes =
          state.activeWindow.peakSwapBytes === null
            ? obs.swapUsedBytes
            : Math.max(state.activeWindow.peakSwapBytes, obs.swapUsedBytes);
      }
      for (const id of activeRepoIds) {
        if (!state.activeWindow.repoIds.includes(id)) {
          state.activeWindow.repoIds.push(id);
        }
      }
      for (const agent of activeAgents) {
        if (!state.activeWindow.agents.includes(agent)) {
          state.activeWindow.agents.push(agent);
        }
      }
    }
  } else if (state.activeWindow !== null) {
    state.closedWindows.push(finalizeSaturationWindow(state.activeWindow));
    state.activeWindow = null;
  }
}
