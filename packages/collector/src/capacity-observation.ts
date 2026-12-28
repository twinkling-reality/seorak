/**
 * capacity-observation.ts: gather one capacity observation (ADR 011 decision 6)
 * and turn it into a reading.
 *
 * A fresh reading exists only on the machine, so this reads three things at the
 * moment it is asked:
 *
 *   - a fresh sample: memory available, compressor, and pressure
 *     (machine-hardware.ts), load and swap, the volume's free space, and one
 *     `ps` snapshot (capacity-processes.ts);
 *   - the machine observer's own history in `history.sqlite`, read only: its
 *     hourly running state (`local_machine_hour_state`), written every observer
 *     tick, gives the heartbeat that decides `stale` and the saturation
 *     episodes, and the swap in use every two minutes, which gives its growth
 *     over the last ten;
 *   - sessions: `local_session` rows that have not ended, joined through
 *     `local_session_pid` to the `ps` snapshot.
 *
 * Observational only (ADR 008). Nothing here writes, and a history database
 * that does not exist is not created by a read.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { DatabaseSync } from "./sqlite.ts";
import {
  ABANDONED_THRESHOLD_MS,
  CAPACITY_REQUEST_LIMITS,
  type CapacityReading,
} from "@seorak/types";
import {
  DEFAULT_CAPACITY_SETTINGS,
  evaluateCapacity,
  type CapacityObservation,
  type CapacitySettings,
} from "./capacity.ts";
import {
  countStdioMcpServers,
  liveSessionHosts,
  parseCapacityPsTable,
  runCapacityPs,
  treeRssBytes,
  type CapacityProcessRow,
  type CapacitySessionHostBinding,
} from "./capacity-processes.ts";
import { boundedIntOr, MAX_TIMER_MS } from "./env-numbers.ts";
import { readSwapSamples } from "./machine-hour-state.ts";
import { DISPLAYABLE_SESSION_SQL, openLocalHistory } from "./local-store.ts";
import {
  getMachineHardwareProfile,
  readVolumeSpace,
  sampleMachineLoadAndSwap,
  sampleMachineMemory,
  type LocalHardwareProfile,
  type LocalLoadAndSwapSample,
  type LocalMemorySample,
} from "./machine-hardware.ts";
import { localHistoryDatabasePath } from "./paths.ts";

/** A live session quiet this long is idle: open in its host app, doing nothing. */
export const CAPACITY_IDLE_AFTER_MS = 2 * 60 * 60_000;

/**
 * How far back an unended session is still looked at. A host app can keep a
 * quiet session open for days; one quiet for longer than this is not counted.
 */
export const CAPACITY_SESSION_LOOKBACK_MS = 14 * 24 * 60 * 60_000;
const CAPACITY_SESSION_ROW_BUDGET = 1_000;

/** The observer's default and floor interval, read from the same variable the daemon reads. */
const OBSERVER_DEFAULT_INTERVAL_MS = 15_000;
const OBSERVER_MIN_INTERVAL_MS = 5_000;

/** Swap growth is measured over ten minutes, against the sample closest to that age. */
const SWAP_GROWTH_TARGET_MS = 10 * 60_000;
const SWAP_GROWTH_PREFERRED_MIN_MS = 5 * 60_000;
const SWAP_GROWTH_PREFERRED_MAX_MS = 20 * 60_000;
/**
 * The observer may not have run ten minutes ago, so when no sample sits near that
 * age the newest one up to an hour old is used, at its own age.
 */
const SWAP_GROWTH_FALLBACK_MIN_MS = 60_000;
const SWAP_GROWTH_FALLBACK_MAX_MS = 60 * 60_000;
const SWAP_ROW_BUDGET = 64;

export interface CapacityObservationOptions {
  /** Sessions asked about, 1..32. Default 1. */
  requested?: number;
  /** Collector directory (`SEORAK_DIR`); default the collector's own. */
  directory?: string;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
  sampleMemory?: () => LocalMemorySample | null;
  sampleLoadAndSwap?: () => LocalLoadAndSwapSample | null;
  readHardware?: () => LocalHardwareProfile | null;
  /** Raw `ps -axo pid=,ppid=,rss=,etime=,args=` output, or null when it failed. */
  runPs?: () => string | null;
  /** Pre-parsed process rows (used by the machine daemon to avoid a duplicate `ps` spawn). */
  processRows?: readonly CapacityProcessRow[] | null;
  /** Free and total bytes of the volume agent work lives on. */
  readVolume?: () => { freeBytes: number; totalBytes: number } | null;
  /** Private bytes approving every `safe` item would free, from the resource footprint. */
  reclaimableSafeBytes?: () => number | null;
}

interface SwapSample {
  atMs: number;
  bytes: number;
}

interface HourStateRow {
  updatedAtMs: number;
  swap: SwapSample[];
  /** Saturation episodes: start, end, and seconds actually observed saturated. */
  windows: Array<{ startMs: number; endMs: number; seconds: number }>;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Read the observer's running hour state. The shape is the machine daemon's
 * own (`PersistedMachineHourState`, version 1); anything else reads as no
 * state, so a format change fails toward `stale`, never toward `go`.
 */
function parseHourState(stateJson: string, updatedAt: string): HourStateRow | null {
  const updatedAtMs = Date.parse(updatedAt);
  if (!Number.isFinite(updatedAtMs)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stateJson);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const state = parsed as Record<string, unknown>;
  if (state.version !== 1) return null;
  const windows: HourStateRow["windows"] = [];
  if (Array.isArray(state.closedWindows)) {
    for (const raw of state.closedWindows) {
      if (raw === null || typeof raw !== "object") continue;
      const window = raw as Record<string, unknown>;
      const startMs = typeof window.startedAt === "string" ? Date.parse(window.startedAt) : NaN;
      const endMs = typeof window.endedAt === "string" ? Date.parse(window.endedAt) : NaN;
      const seconds = finiteNonNegative(window.durationSeconds);
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && seconds !== null) {
        windows.push({ startMs, endMs, seconds });
      }
    }
  }
  const active = state.activeWindow;
  if (active !== null && typeof active === "object") {
    const window = active as Record<string, unknown>;
    const startMs = finiteNonNegative(window.startedAtMs);
    const endMs = finiteNonNegative(window.endedAtMs);
    const seconds = finiteNonNegative(window.durationSeconds);
    if (startMs !== null && endMs !== null && seconds !== null) {
      windows.push({ startMs, endMs, seconds });
    }
  }
  const swapBytes = finiteNonNegative(state.latestSwapUsedBytes);
  return {
    updatedAtMs,
    swap: [
      ...readSwapSamples(state.swapSamples),
      ...(swapBytes === null ? [] : [{ atMs: updatedAtMs, bytes: swapBytes }]),
    ],
    windows,
  };
}

/**
 * Seconds saturated inside `[sinceMs, nowMs]`. An episode's observed seconds
 * are spread over its span, so a gap the observer did not watch inside an
 * episode is not counted as saturated.
 */
function saturatedSecondsSince(
  states: readonly HourStateRow[],
  sinceMs: number,
  nowMs: number,
): number {
  let total = 0;
  for (const state of states) {
    for (const window of state.windows) {
      const spanMs = window.endMs - window.startMs;
      const overlapMs = Math.min(window.endMs, nowMs) - Math.max(window.startMs, sinceMs);
      if (overlapMs <= 0) continue;
      total += spanMs <= 0 ? window.seconds : window.seconds * Math.min(1, overlapMs / spanMs);
    }
  }
  return Math.round(total);
}

function swapGrowthPerMinute(
  samples: readonly SwapSample[],
  nowSwapBytes: number | null,
  nowMs: number,
): number | null {
  if (nowSwapBytes === null) return null;
  const aged = samples
    .map((sample) => ({ ...sample, ageMs: nowMs - sample.atMs }))
    .filter((sample) => sample.ageMs > 0);
  const preferred = aged
    .filter(
      (sample) =>
        sample.ageMs >= SWAP_GROWTH_PREFERRED_MIN_MS &&
        sample.ageMs <= SWAP_GROWTH_PREFERRED_MAX_MS,
    )
    .sort(
      (a, b) =>
        Math.abs(a.ageMs - SWAP_GROWTH_TARGET_MS) - Math.abs(b.ageMs - SWAP_GROWTH_TARGET_MS) ||
        b.atMs - a.atMs,
    )[0];
  const reference =
    preferred ??
    aged
      .filter(
        (sample) =>
          sample.ageMs >= SWAP_GROWTH_FALLBACK_MIN_MS &&
          sample.ageMs <= SWAP_GROWTH_FALLBACK_MAX_MS,
      )
      .sort((a, b) => a.ageMs - b.ageMs)[0];
  if (reference === undefined) return null;
  return Math.round((nowSwapBytes - reference.bytes) / (reference.ageMs / 60_000));
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

interface HistoryRead {
  hourStates: HourStateRow[];
  swapSamples: SwapSample[];
  sessions: Array<{ sessionId: string; lastEventAtMs: number }>;
  bindings: CapacitySessionHostBinding[];
}

function readHistory(directory: string | undefined, nowMs: number): HistoryRead {
  const empty: HistoryRead = { hourStates: [], swapSamples: [], sessions: [], bindings: [] };
  if (!existsSync(localHistoryDatabasePath(directory))) return empty;
  let database: DatabaseSync;
  try {
    database = openLocalHistory(directory);
  } catch {
    return empty;
  }
  try {
    const nowIso = new Date(nowMs).toISOString();
    const hourStates = (
      database
        .prepare(
          `SELECT state_json, updated_at FROM local_machine_hour_state
            WHERE bucket <= ?
            ORDER BY bucket DESC LIMIT 2`,
        )
        .all(nowIso.slice(0, 13)) as Array<{ state_json: unknown; updated_at: unknown }>
    )
      .map((row) =>
        typeof row.state_json === "string" && typeof row.updated_at === "string"
          ? parseHourState(row.state_json, row.updated_at)
          : null,
      )
      .filter((row): row is HourStateRow => row !== null);

    const swapSince = new Date(nowMs - SWAP_GROWTH_FALLBACK_MAX_MS).toISOString();
    const swapSamples: SwapSample[] = [];
    // Rows an older build stored through the hour, for the first hour after an upgrade.
    for (const row of database
      .prepare(
        `SELECT at, payload_json FROM local_event
          WHERE kind = 'machine.load' AND at >= ? AND at <= ?
          ORDER BY at DESC LIMIT ?`,
      )
      .all(swapSince, nowIso, SWAP_ROW_BUDGET) as Array<{ at: unknown; payload_json: unknown }>) {
      if (typeof row.at !== "string" || typeof row.payload_json !== "string") continue;
      const atMs = Date.parse(row.at);
      if (!Number.isFinite(atMs)) continue;
      try {
        const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        const bytes = finiteNonNegative(payload.latestSwapUsedBytes);
        if (bytes !== null) swapSamples.push({ atMs, bytes });
      } catch {
        // A corrupt row is skipped, as every other machine read skips it.
      }
    }
    for (const state of hourStates) swapSamples.push(...state.swap);

    const lookbackIso = new Date(nowMs - CAPACITY_SESSION_LOOKBACK_MS).toISOString();
    const sessionRows = database
      .prepare(
        `SELECT s.session_id, s.last_event_at, p.pid, p.process_started_at_ms
           FROM local_session s
           LEFT JOIN local_session_pid p ON p.session_id = s.session_id
          WHERE ${DISPLAYABLE_SESSION_SQL.replaceAll("repo_id", "s.repo_id")}
            AND s.ended_at IS NULL
            AND s.parent_session_id IS NULL
            AND s.last_event_at >= ?
            AND s.last_event_at <= ?
          ORDER BY s.last_event_at DESC
          LIMIT ?`,
      )
      .all(lookbackIso, nowIso, CAPACITY_SESSION_ROW_BUDGET) as Array<{
      session_id: unknown;
      last_event_at: unknown;
      pid: unknown;
      process_started_at_ms: unknown;
    }>;
    const sessions: HistoryRead["sessions"] = [];
    const bindings: CapacitySessionHostBinding[] = [];
    for (const row of sessionRows) {
      if (typeof row.session_id !== "string" || typeof row.last_event_at !== "string") continue;
      const lastEventAtMs = Date.parse(row.last_event_at);
      if (!Number.isFinite(lastEventAtMs)) continue;
      sessions.push({ sessionId: row.session_id, lastEventAtMs });
      const pid = Number(row.pid);
      const startedAtMs = Number(row.process_started_at_ms);
      if (row.pid !== null && Number.isSafeInteger(pid) && Number.isFinite(startedAtMs)) {
        bindings.push({ sessionId: row.session_id, pid, startedAtMs });
      }
    }
    return { hourStates, swapSamples, sessions, bindings };
  } finally {
    database.close();
  }
}

/** Gather one capacity observation. Every figure that could not be read is null, never zero. */
export function observeCapacity(options: CapacityObservationOptions = {}): CapacityObservation {
  const nowMs = options.nowMs ?? Date.now();
  const requested = options.requested ?? CAPACITY_REQUEST_LIMITS.default;
  const env = options.env ?? process.env;

  const memory = (options.sampleMemory ?? sampleMachineMemory)();
  const loadAndSwap = (options.sampleLoadAndSwap ?? sampleMachineLoadAndSwap)();
  const hardware = (options.readHardware ?? getMachineHardwareProfile)();
  const preParsedRows = options.processRows;
  const psOutput = preParsedRows !== undefined ? null : (options.runPs ?? runCapacityPs)();
  const volume = (options.readVolume ?? (() => readVolumeSpace(homedir())))();
  const reclaimableSafeBytes = options.reclaimableSafeBytes?.() ?? null;

  const history = readHistory(options.directory, nowMs);

  const observerIntervalMs = boundedIntOr(
    env.SEORAK_MACHINE_POLL_MS,
    OBSERVER_DEFAULT_INTERVAL_MS,
    OBSERVER_MIN_INTERVAL_MS,
    MAX_TIMER_MS,
  );
  const heartbeatMs = history.hourStates.reduce<number | null>(
    (newest, state) => (newest === null || state.updatedAtMs > newest ? state.updatedAtMs : newest),
    null,
  );
  const stale = heartbeatMs === null || nowMs - heartbeatMs > 2 * observerIntervalMs;

  const swapUsedBytes = loadAndSwap?.swapUsedBytes ?? null;
  const growthBytesPerMinute = swapGrowthPerMinute(history.swapSamples, swapUsedBytes, nowMs);
  const saturatedSecondsLast15m =
    history.hourStates.length === 0
      ? null
      : saturatedSecondsSince(
          history.hourStates,
          nowMs - DEFAULT_CAPACITY_SETTINGS.saturationWindowSeconds * 1_000,
          nowMs,
        );

  // Sessions.
  const rows: readonly CapacityProcessRow[] | null =
    preParsedRows !== undefined
      ? preParsedRows
      : psOutput === null
        ? null
        : parseCapacityPsTable(psOutput, nowMs);
  const hosts = rows === null ? new Map<string, number>() : liveSessionHosts(rows, history.bindings);
  let live = 0;
  let idle = 0;
  const liveHostPids = new Set<number>();
  const idleHostPids = new Set<number>();
  for (const session of history.sessions) {
    const quietMs = nowMs - session.lastEventAtMs;
    const hostPid = hosts.get(session.sessionId);
    if (quietMs >= ABANDONED_THRESHOLD_MS && hostPid === undefined) continue;
    live += 1;
    if (hostPid !== undefined) liveHostPids.add(hostPid);
    if (quietMs >= CAPACITY_IDLE_AFTER_MS) {
      idle += 1;
      if (hostPid !== undefined) idleHostPids.add(hostPid);
    }
  }
  const treeBytes = new Map<number, number>();
  if (rows !== null) {
    for (const pid of liveHostPids) {
      const bytes = treeRssBytes(rows, pid);
      if (bytes !== null) treeBytes.set(pid, bytes);
    }
  }
  const perSessionMemoryBytes = median([...treeBytes.values()]);
  let idleHeldMemoryBytes: number | null = rows === null ? null : 0;
  for (const pid of idleHostPids) {
    const bytes = treeBytes.get(pid);
    idleHeldMemoryBytes =
      idleHeldMemoryBytes === null || bytes === undefined ? null : idleHeldMemoryBytes + bytes;
  }
  const mcpServers = rows === null ? 0 : countStdioMcpServers(rows, liveHostPids);

  const observed =
    memory !== null &&
    memory.availableBytes !== null &&
    loadAndSwap !== null &&
    hardware !== null &&
    rows !== null;

  return {
    requested,
    memory: {
      totalBytes: memory?.totalBytes ?? hardware?.memoryBytes ?? 0,
      availableBytes: memory?.availableBytes ?? null,
      compressedBytes: memory?.compressedBytes ?? null,
      pressure: memory?.pressure ?? null,
    },
    swap: {
      usedBytes: swapUsedBytes,
      totalBytes: loadAndSwap?.swapTotalBytes ?? null,
      growthBytesPerMinute,
    },
    cpu: {
      load1m: loadAndSwap?.load1m ?? null,
      logicalCores: hardware?.logicalCores ?? 0,
      saturatedSecondsLast15m,
    },
    disk: {
      volumeFreeBytes: volume?.freeBytes ?? null,
      volumeTotalBytes: volume?.totalBytes ?? null,
      reclaimableSafeBytes,
    },
    sessions: {
      live,
      idle,
      mcpServers,
      perSessionMemoryBytes,
      idleHeldMemoryBytes,
    },
    observedAt: observed ? new Date(nowMs).toISOString() : null,
    stale,
  };
}

/** Observe and decide: the reading `capacity_check`, the HTTP read, and `seorak capacity` return. */
export function readCapacity(
  options: CapacityObservationOptions & { settings?: Readonly<CapacitySettings> } = {},
): CapacityReading {
  const requested = options.requested ?? CAPACITY_REQUEST_LIMITS.default;
  if (
    !Number.isSafeInteger(requested) ||
    requested < CAPACITY_REQUEST_LIMITS.min ||
    requested > CAPACITY_REQUEST_LIMITS.max
  ) {
    throw new RangeError(
      `requested sessions must be an integer from ${CAPACITY_REQUEST_LIMITS.min} to ${CAPACITY_REQUEST_LIMITS.max}`,
    );
  }
  return evaluateCapacity(
    observeCapacity(options),
    options.settings ?? DEFAULT_CAPACITY_SETTINGS,
  );
}
