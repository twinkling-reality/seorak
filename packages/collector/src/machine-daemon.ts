/**
 * machine-daemon.ts: daemon tick coordinator that samples local hardware, OS
 * load/swap, and process trees, folds hourly rollups into SQLite, emits one
 * `machine.load` event when an hour has ended and `machine.command` events as
 * heavy commands start and end, and evaluates
 * `full_machine` and `machine_memory` intervention nudges.
 *
 * Observational only (ADR 008 / ADR 009 / ADR 011): never kills, stops,
 * throttles, or modifies any process, and never emits raw command arguments or
 * file paths.
 */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import {
  ABANDONED_THRESHOLD_MS,
  MACHINE_COMMAND_DESCRIPTOR_PATTERN,
  MACHINE_EMISSION_LIMITS,
  canJoinSessionProcesses,
  type Intervention,
  type MachineCommandEvent,
  type MachineLoadEvent,
  type SessionEvent,
  type SettingsDocument,
} from "@seorak/types";
import { appendEvents, checkEmittable } from "./append.ts";
import { observeCapacity } from "./capacity-observation.ts";
import { getDeviceId } from "./identity.ts";
import {
  MachineMemoryHysteresisTracker,
  recordLocalFullMachineStarts,
  recordLocalMachineMemoryReading,
  type MachineMemoryHysteresisConfig,
} from "./local-intervention.ts";
import { readVolumeSpace, type LocalMemorySample } from "./machine-hardware.ts";
import {
  machineHoursToStoreIn,
  markLocalMachineHoursUnsent,
  readLocalMachineHourState,
  readLocalOpenRuns,
  readLocalSessionPidsIn,
  recordLocalSessionPid,
  writeLocalMachineHourStates,
} from "./local-machine-store.ts";
import {
  DISPLAYABLE_SESSION_SQL,
  openLocalHistory,
} from "./local-store.ts";
import {
  SALTED_HASH_RE,
  finalizeSaturationWindow,
  foldSliceIntoHourState,
  parsePersistedHourState,
  sanitizeLabel,
  type PersistedMachineHourState,
} from "./machine-hour-state.ts";
import {
  DEFAULT_MAX_GAP_SECONDS,
  MachineProcessObserver,
  type ActiveLoggedSession,
  type MachineObserverDeps,
  type ProbeAnswer,
  type SessionPidBinding,
  type TrackedHeavyCommandRun,
} from "./machine-observer.ts";
import { sampleMemory } from "./machine-sampling.ts";
import { resolveEventLogPathContext } from "./paths.ts";

/** How old a start may be for a nudge that a failed tick held up: after that it is no news. */
const NUDGE_WAITS_MS = 5 * 60_000;

/** One event that may not be stored must not keep the others that wait with it from it. */
function mayBeStored(event: SessionEvent): boolean {
  try {
    checkEmittable(event);
    return true;
  } catch {
    return false;
  }
}

export function commandRunIdOf(deviceId: string, runId: string): string {
  return createHash("sha256")
    .update(`${deviceId}:${runId}`)
    .digest("hex")
    .slice(0, 32);
}

function toMachineCommandEvent(
  run: TrackedHeavyCommandRun,
  deviceId: string,
  cpuCores: number,
  atMs: number,
): MachineCommandEvent | null {
  if (!MACHINE_COMMAND_DESCRIPTOR_PATTERN.test(run.command)) return null;
  const repoId = run.repoId && SALTED_HASH_RE.test(run.repoId) ? run.repoId : null;
  const repoLabel = repoId !== null ? sanitizeLabel(run.project) : null;
  const joinedSessionId =
    run.sessionId && run.sessionId.length <= 256 ? run.sessionId : null;
  const agent =
    joinedSessionId !== null &&
    run.agent !== null &&
    canJoinSessionProcesses(run.agent)
      ? run.agent
      : null;
  const commandRunId = commandRunIdOf(deviceId, run.id);
  const provenanceSessionId = joinedSessionId ?? `machine:${deviceId}`;

  return {
    kind: "machine.command",
    // A daemon that takes over a run cannot tell which of its rows were stored, so it
    // stores them again under the same id. Of two rows with one `at` readers take the
    // greater id, so the end has to sort after the start.
    eventId: `machine-command-${commandRunId}-${run.endedAtMs === null ? "begin" : "end"}`,
    sessionId: provenanceSessionId,
    // A clock set back must not date the end before the start, which would win then.
    at: new Date(Math.max(atMs, run.lastSeenAtMs)).toISOString(),
    deviceId,
    commandRunId,
    command: run.command,
    startedAt: new Date(run.startedAtMs).toISOString(),
    endedAt: run.endedAtMs !== null ? new Date(run.endedAtMs).toISOString() : null,
    durationSeconds: Math.max(
      0,
      ((run.endedAtMs ?? run.lastSeenAtMs) - run.startedAtMs) / 1_000,
    ),
    avgCores: Math.max(0, run.avgCores),
    peakCores: Math.max(0, run.peakCores),
    peakMemoryBytes:
      run.peakMemoryBytes >= 0 ? Math.round(run.peakMemoryBytes) : null,
    cpuCores,
    load1mAtStart:
      run.load1mAtStart !== null && Number.isFinite(run.load1mAtStart)
        ? Math.max(0, run.load1mAtStart)
        : null,
    startedIntoFullMachine: run.startedIntoFullMachine,
    ranDuringSaturation: run.ranDuringSaturation,
    repoId,
    repoLabel,
    joinedSessionId,
    agent,
  };
}

function readActiveSessionsAndPids(
  directory: string | undefined,
  nowMs: number,
): {
  activeSessions: ActiveLoggedSession[];
  sessionPids: SessionPidBinding[];
} {
  const database = openLocalHistory(directory);
  try {
    // Include live sessions plus recently-active sessions within ABANDONED_THRESHOLD_MS
    // (plus a 30-minute tail so long test workers outliving the last tool call still join).
    const cutoffIso = new Date(
      Math.max(0, nowMs - (ABANDONED_THRESHOLD_MS + 30 * 60_000)),
    ).toISOString();
    const rows = database
      .prepare(
        `SELECT session_id, agent, repo_id, repo_label, started_at, ended_at
           FROM local_session
          WHERE ${DISPLAYABLE_SESSION_SQL}
            AND ended_at IS NULL
            AND last_event_at >= ?
          ORDER BY last_event_at DESC
          LIMIT 256`,
      )
      .all(cutoffIso) as Array<{
      session_id?: unknown;
      agent?: unknown;
      repo_id?: unknown;
      repo_label?: unknown;
      started_at?: unknown;
      ended_at?: unknown;
    }>;
    const activeSessions: ActiveLoggedSession[] = [];
    for (const row of rows) {
      const startedAtMs = Date.parse(String(row.started_at));
      if (!Number.isFinite(startedAtMs)) continue;
      activeSessions.push({
        sessionId: String(row.session_id),
        agent: String(row.agent),
        repoId: String(row.repo_id),
        project: String(row.repo_label),
        startedAtMs,
        endedAtMs: null,
      });
    }
    const sessionPids = readLocalSessionPidsIn(
      database,
      activeSessions.map((item) => item.sessionId),
    );
    return { activeSessions, sessionPids };
  } finally {
    database.close();
  }
}

export interface MachineDaemonTickResult {
  emittedEvents: number;
  firedInterventions: Intervention[];
  saturated: boolean;
}

export interface MachineDaemonCapacityDeps {
  sampleMemory?: (signal?: AbortSignal) => ProbeAnswer<LocalMemorySample | null>;
  readVolume?: () => { freeBytes: number; totalBytes: number } | null;
}

export interface MachineDaemonSamplerOptions {
  observerDeps?: MachineObserverDeps;
  /** Optional overrides for capacity memory/volume reads during `machine_memory` evaluation. */
  capacityDeps?: MachineDaemonCapacityDeps;
  /** Hysteresis and cooldown configuration for `machine_memory` evaluation. */
  memoryHysteresis?: Partial<MachineMemoryHysteresisConfig>;
  getDeviceId?: () => Promise<string>;
  /** The daemon's poll interval; a gap past four of these re-baselines. */
  pollMs?: number;
}

/**
 * Stateful daemon machine coordinator. One instance lives for the daemon's
 * lifetime so process-reparenting, heavy-command episode trackers, and
 * `machine_memory` hysteresis state carry forward across ticks while hourly
 * state persists durably in SQLite.
 */
export class MachineDaemonSampler {
  readonly #observer: MachineProcessObserver;
  readonly #capacityDeps: MachineDaemonCapacityDeps | undefined;
  readonly #evaluateMemoryWatch: boolean;
  readonly #memoryHysteresis: MachineMemoryHysteresisTracker;
  readonly #getDeviceId: () => Promise<string>;
  readonly #maxGapSeconds: number;
  /** The hour up to which every finished hour is known to be stored, or null after a start. */
  #settledBucket: string | null = null;
  readonly #hoursToStore = new Map<string, MachineLoadEvent>();
  readonly #commandEmitState = new Map<
    string,
    { snapshotsEmitted: number; completedEmitted: boolean }
  >();
  /** Command rows and nudges that wait until an append succeeded, so a failed tick loses none. */
  #commandsToStore: { event: MachineCommandEvent; run: TrackedHeavyCommandRun }[] = [];
  #startsToNudge: TrackedHeavyCommandRun[] = [];
  #resumed = false;

  constructor(options: MachineDaemonSamplerOptions = {}) {
    this.#observer = new MachineProcessObserver(options.observerDeps);
    this.#capacityDeps = options.capacityDeps;
    // Production instantiates without observerDeps and evaluates `machine_memory`
    // on every tick. Tests supplying mocked observerDeps remain hermetic unless
    // they also provide capacityDeps.
    this.#evaluateMemoryWatch =
      options.observerDeps === undefined || options.capacityDeps !== undefined;
    this.#memoryHysteresis = new MachineMemoryHysteresisTracker(options.memoryHysteresis);
    this.#getDeviceId = options.getDeviceId ?? getDeviceId;
    this.#maxGapSeconds = Math.max(
      DEFAULT_MAX_GAP_SECONDS,
      ((options.pollMs ?? 15_000) * 4) / 1_000,
    );
  }

  /**
   * Find the finished hours that have no stored row: the one that just ended, and
   * any that an earlier daemon left open. They stay in `#hoursToStore` until an
   * append succeeded, so one that failed halfway is made again in full.
   */
  #collectFinishedHours(
    directory: string | undefined,
    currentBucket: string,
    deviceId: string,
  ): void {
    const database = openLocalHistory(directory);
    try {
      const events = machineHoursToStoreIn(database, {
        currentBucket,
        deviceId,
        resendLast: this.#settledBucket === null,
      });
      for (const event of events) {
        if (mayBeStored(event)) this.#hoursToStore.set(event.eventId, event);
      }
    } finally {
      database.close();
    }
  }

  /** One tick. `signal` ends the tool it is waiting for, and then the tick, with nothing written. */
  async tick(options: {
    directory?: string;
    nowMs?: number;
    settings: SettingsDocument;
    signal?: AbortSignal;
  }): Promise<MachineDaemonTickResult> {
    const { directory, settings, signal } = options;
    const { activeSessions, sessionPids } = readActiveSessionsAndPids(
      directory,
      options.nowMs ?? Date.now(),
    );

    if (!this.#resumed) {
      const runs = readLocalOpenRuns(options.nowMs ?? Date.now(), directory);
      this.#observer.resumeRuns(runs);
      // Whether its nudge was given is not known. One that was is not given twice.
      this.#startsToNudge = runs;
      this.#resumed = true;
    }

    const obs = await this.#observer.observeTick({
      ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
      maxGapSeconds: this.#maxGapSeconds,
      activeSessions,
      sessionPids,
      signal,
    });
    const memory =
      obs !== null && this.#evaluateMemoryWatch
        ? await (this.#capacityDeps?.sampleMemory ?? sampleMemory)(signal)
        : null;
    // Every tool has been asked by here and nothing is written yet. A daemon told
    // to stop meanwhile is giving up its lease, so it writes none of this tick.
    if (obs === null || signal?.aborted) {
      return { emittedEvents: 0, firedInterventions: [], saturated: false };
    }
    // When `ps` answered, not when this tick began: the interval ends there.
    const nowMs = obs.observedAtMs;
    this.#startsToNudge = [
      ...this.#startsToNudge.filter((run) => nowMs - run.startedAtMs <= NUDGE_WAITS_MS),
      ...obs.newlyStartedHeavyCommands,
    ];

    for (const discovered of obs.discoveredSessionPids) {
      recordLocalSessionPid(discovered, {
        directory,
        nowMs,
        replaceExisting: false,
      });
    }

    const deviceId = await this.#getDeviceId();

    const tickStartMs = Math.max(0, nowMs - Math.round(obs.dtSeconds * 1_000));
    const startBucket = new Date(tickStartMs).toISOString().slice(0, 13);
    const endBucket = new Date(nowMs).toISOString().slice(0, 13);
    const readState = (bucket: string): PersistedMachineHourState =>
      parsePersistedHourState(readLocalMachineHourState(bucket, directory), bucket, obs.hardware);
    const states: PersistedMachineHourState[] = [];

    // An interval across a UTC hour boundary is split between the two hours.
    const boundaryMs = Date.parse(`${endBucket}:00:00.000Z`);
    if (startBucket !== endBucket) {
      const previous = readState(startBucket);
      foldSliceIntoHourState(
        previous,
        obs,
        deviceId,
        (boundaryMs - tickStartMs) / 1_000,
        tickStartMs,
        boundaryMs - 1,
      );
      if (previous.activeWindow !== null) {
        previous.closedWindows.push(finalizeSaturationWindow(previous.activeWindow));
        previous.activeWindow = null;
      }
      states.push(previous);
    }
    const current = readState(endBucket);
    const sliceStartMs = Math.max(tickStartMs, boundaryMs);
    foldSliceIntoHourState(
      current,
      obs,
      deviceId,
      startBucket === endBucket ? obs.dtSeconds : (nowMs - sliceStartMs) / 1_000,
      sliceStartMs,
      nowMs,
    );
    // Every run whose end is not stored: one still open, one that ended just now, and one
    // that waits, which the observer forgets two hours after its end.
    const openRuns = new Map(this.#commandsToStore.map(({ run }) => [run.id, run]));
    for (const run of obs.heavyCommands) {
      if (this.#commandEmitState.get(run.id)?.completedEmitted !== true) openRuns.set(run.id, run);
    }
    current.openRuns = [...openRuns.values()];
    states.push(current);

    const settled = this.#settledBucket === endBucket && this.#hoursToStore.size === 0;
    writeLocalMachineHourStates(
      states.map((state) => ({ bucket: state.bucket, stateJson: JSON.stringify(state) })),
      { directory, nowMs, prune: settled },
    );
    if (!settled) this.#collectFinishedHours(directory, endBucket, deviceId);

    // Emit at most two `machine.command` snapshots per heavy run: once when it
    // starts (for every run past MACHINE_HEAVY_FLOOR, so lowered worker nudge
    // thresholds still evaluate the start) and once when it ends.
    const activeRunIds = new Set<string>();
    for (const run of obs.heavyCommands) {
      activeRunIds.add(run.id);
      const emitTrack = this.#commandEmitState.get(run.id);
      const isCompleted = run.endedAtMs !== null;
      const shouldEmitStart = emitTrack === undefined;
      const shouldEmitCompletion =
        isCompleted &&
        emitTrack !== undefined &&
        !emitTrack.completedEmitted &&
        emitTrack.snapshotsEmitted < MACHINE_EMISSION_LIMITS.commandSnapshotsPerRun;

      if (shouldEmitStart || shouldEmitCompletion) {
        const cmdEvent = toMachineCommandEvent(
          run,
          deviceId,
          obs.hardware.logicalCores,
          nowMs,
        );
        if (cmdEvent !== null) {
          if (mayBeStored(cmdEvent)) this.#commandsToStore.push({ event: cmdEvent, run });
          this.#commandEmitState.set(run.id, {
            snapshotsEmitted: (emitTrack?.snapshotsEmitted ?? 0) + 1,
            completedEmitted: isCompleted,
          });
        }
      }
    }
    for (const trackedId of this.#commandEmitState.keys()) {
      if (!activeRunIds.has(trackedId)) {
        this.#commandEmitState.delete(trackedId);
      }
    }

    const eventsToAppend: SessionEvent[] = [
      ...this.#hoursToStore.values(),
      ...this.#commandsToStore.map(({ event }) => event),
    ];
    // Rows that cannot be stored are tried again on every tick, and the memory is
    // watched all the same meanwhile.
    let failure: { error: unknown } | null = null;
    const firedInterventions: Intervention[] = [];
    try {
      if (eventsToAppend.length > 0) {
        await appendEvents(
          eventsToAppend,
          directory === undefined ? undefined : resolveEventLogPathContext(directory),
        );
      }
      markLocalMachineHoursUnsent(
        new Set(
          this.#commandsToStore
            .map(({ run }) => new Date(run.startedAtMs).toISOString().slice(0, 13))
            .filter((bucket) => bucket !== endBucket),
        ),
        directory,
      );
      this.#settledBucket = endBucket;
      this.#hoursToStore.clear();
      this.#commandsToStore = [];

      const fired = recordLocalFullMachineStarts(
        settings,
        this.#startsToNudge.map((run) => ({
          command: run.command,
          commandCores: Math.max(run.avgCores, run.peakCores),
          load1m: run.load1mAtStart,
          cpuCores: obs.hardware.logicalCores,
          repoId: run.repoId,
          project: run.project,
          sessionId: run.sessionId,
          triggeredAt: new Date(run.startedAtMs).toISOString(),
        })),
        {
          ...(directory === undefined ? {} : { directory }),
          nowMs,
        },
      );
      this.#startsToNudge = [];
      firedInterventions.push(...fired);
    } catch (error) {
      failure = { error };
    }

    if (this.#evaluateMemoryWatch) {
      const capacityObservation = observeCapacity({
        requested: 1,
        ...(directory === undefined ? {} : { directory }),
        nowMs,
        sampleMemory: () => memory,
        sampleLoadAndSwap: () => ({
          load1m: obs.load1m,
          load5m: obs.load5m,
          load15m: obs.load15m,
          swapUsedBytes: obs.swapUsedBytes,
          swapTotalBytes: obs.swapTotalBytes,
        }),
        readHardware: () => obs.hardware,
        processRows: obs.processes.map((proc) => ({
          pid: proc.pid,
          ppid: proc.ppid,
          rssBytes: proc.rssBytes,
          elapsedSeconds: proc.elapsedSeconds,
          startedAtMs: proc.startedAtMs,
          args: proc.command,
        })),
        readVolume:
          this.#capacityDeps?.readVolume ?? (() => readVolumeSpace(homedir())),
      });
      const memoryFire = recordLocalMachineMemoryReading(
        settings,
        capacityObservation,
        this.#memoryHysteresis,
        {
          ...(directory === undefined ? {} : { directory }),
          nowMs,
        },
      );
      if (memoryFire !== null) {
        firedInterventions.push(memoryFire);
      }
    }

    if (failure !== null) throw failure.error;
    return {
      emittedEvents: eventsToAppend.length,
      firedInterventions,
      saturated: obs.saturated,
    };
  }
}
