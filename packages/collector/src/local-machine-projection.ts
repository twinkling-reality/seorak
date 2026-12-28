/**
 * local-machine-projection.ts: pure windowed fold over canonical `machine.load`
 * and `machine.command` events into `OverviewSnapshot.machine`.
 *
 * ONE READING PER COMPUTER. Load is threads against one computer's cores, so
 * each computer that sent `machine.load` rows gets its own entry in `machines`
 * and nothing there is summed across computers. Core-seconds, memory peaks, and
 * heavy runs carry no shared denominator and cover every computer.
 *
 * The same reduction as the worker's `eventlog/machine.ts`, line for line from
 * `MACHINE_LIVE_FRESHNESS_MS` to `machineWinnersInWindow`, so
 * `projection-parity:check` compares two implementations of one rule (ADR 003
 * section 2 keeps them separate). What follows it is how this plane feeds that
 * rule from its own stored rows.
 */
import {
  emptyMachineReading,
  MACHINE_OVERVIEW_LIMITS,
  NON_REPO_PROJECT_ID,
  NON_REPO_PROJECT_LABEL,
  type HeavyCommandRun,
  type MachineAgentUsage,
  type MachineCommandEvent,
  type MachineDeviceReading,
  type MachineLoadEvent,
  type MachineLoadHour,
  type MachineProjectUsage,
  type MachineReadingSnapshot,
  type MachineSaturationEpisode,
  type SessionEvent,
} from "@seorak/types";

/** Live machine readings expire after 5 minutes of silence. */
export const MACHINE_LIVE_FRESHNESS_MS = 5 * 60_000;

/** The collector closes an hour's window one millisecond before the next hour
 *  opens it again; windows this close are one episode. Two real episodes are
 *  always at least one poll interval (five seconds or more) apart. */
const EPISODE_JOIN_GAP_MS = 1_000;

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isNewerEvent(
  candidate: { at: string; eventId: string },
  existing: { at: string; eventId: string },
): boolean {
  return (
    candidate.at > existing.at ||
    (candidate.at === existing.at && candidate.eventId > existing.eventId)
  );
}

function newestFirst(
  a: { at: string; eventId: string },
  b: { at: string; eventId: string },
): number {
  return cmp(b.at, a.at) || cmp(b.eventId, a.eventId);
}

function maxNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/** Join episodes that touch across an hour boundary, newest first. */
function joinEpisodes(
  episodes: MachineSaturationEpisode[],
): MachineSaturationEpisode[] {
  const ascending = [...episodes].sort(
    (a, b) => cmp(a.startedAt, b.startedAt) || cmp(a.endedAt, b.endedAt),
  );
  const joined: MachineSaturationEpisode[] = [];
  for (const episode of ascending) {
    const last = joined[joined.length - 1];
    if (
      last !== undefined &&
      last.cpuCores === episode.cpuCores &&
      Date.parse(episode.startedAt) - Date.parse(last.endedAt) <= EPISODE_JOIN_GAP_MS
    ) {
      const durationSeconds = last.durationSeconds + episode.durationSeconds;
      joined[joined.length - 1] = {
        startedAt: last.startedAt,
        endedAt: episode.endedAt > last.endedAt ? episode.endedAt : last.endedAt,
        durationSeconds,
        peakLoad1m: Math.max(last.peakLoad1m, episode.peakLoad1m),
        avgLoad1m:
          durationSeconds > 0
            ? (last.avgLoad1m * last.durationSeconds +
                episode.avgLoad1m * episode.durationSeconds) /
              durationSeconds
            : Math.max(last.avgLoad1m, episode.avgLoad1m),
        peakSwapBytes: maxNullable(last.peakSwapBytes, episode.peakSwapBytes),
        repoIds: [...new Set([...last.repoIds, ...episode.repoIds])].sort(cmp),
        agents: [...new Set([...last.agents, ...episode.agents])].sort(cmp),
        cpuCores: last.cpuCores,
      };
    } else {
      joined.push(episode);
    }
  }
  return joined
    .sort(
      (a, b) =>
        cmp(b.startedAt, a.startedAt) ||
        cmp(b.endedAt, a.endedAt) ||
        b.peakLoad1m - a.peakLoad1m,
    )
    .slice(0, MACHINE_OVERVIEW_LIMITS.saturationWindows);
}

function deviceReading(
  deviceKey: string,
  rows: readonly MachineLoadEvent[],
  nowMs: number,
  canonical: (repoId: string) => string,
): MachineDeviceReading {
  const newest = rows[0]!;
  let observedSeconds = 0;
  let saturatedSeconds = 0;
  let peakLoad1m: number | null = null;
  let peakAt: string | null = null;
  let peakSwapBytes: number | null = null;
  const episodes: MachineSaturationEpisode[] = [];
  for (const row of rows) {
    observedSeconds += row.observedSeconds;
    saturatedSeconds += row.saturatedSeconds;
    if (row.peakLoad1m !== null && (peakLoad1m === null || row.peakLoad1m > peakLoad1m)) {
      peakLoad1m = row.peakLoad1m;
      peakAt = row.peakAt;
    }
    peakSwapBytes = maxNullable(peakSwapBytes, row.peakSwapBytes);
    for (const w of row.saturationWindows) {
      episodes.push({
        startedAt: w.startedAt,
        endedAt: w.endedAt,
        durationSeconds: w.durationSeconds,
        peakLoad1m: w.peakLoad1m,
        avgLoad1m: w.avgLoad1m,
        peakSwapBytes: w.peakSwapBytes,
        repoIds: [...new Set(w.repoIds.map(canonical))].sort(cmp),
        agents: [...new Set(w.agents)].sort(cmp),
        cpuCores: row.hardware.logicalCores,
      });
    }
  }
  const hours: MachineLoadHour[] = [...rows]
    .sort((a, b) => cmp(a.bucket, b.bucket))
    .slice(-MACHINE_OVERVIEW_LIMITS.hours)
    .map((row) => ({
      hour: row.bucket,
      cpuCores: row.hardware.logicalCores,
      observedSeconds: row.observedSeconds,
      saturatedSeconds: row.saturatedSeconds,
      peakLoad1m: row.peakLoad1m,
      peakSwapBytes: row.peakSwapBytes,
    }));
  const fresh =
    newest.latestLoad1m !== null &&
    nowMs - Date.parse(newest.at) <= MACHINE_LIVE_FRESHNESS_MS;
  return {
    deviceKey,
    hardware: {
      chip: newest.hardware.chip,
      physicalCores: newest.hardware.physicalCores,
      cpuCores: newest.hardware.logicalCores,
      memoryBytes: newest.hardware.memoryBytes,
    },
    live:
      fresh && newest.latestLoad1m !== null
        ? {
            observedAt: newest.at,
            load1m: newest.latestLoad1m,
            swapUsedBytes: newest.latestSwapUsedBytes,
            saturated: newest.latestLoad1m > newest.hardware.logicalCores,
          }
        : null,
    saturation: {
      observedSeconds,
      saturatedSeconds,
      peakLoad1m,
      peakAt: peakLoad1m === null ? null : peakAt,
      peakSwapBytes,
    },
    windows: joinEpisodes(episodes),
    hours,
  };
}

/**
 * Reduce already-windowed, latest-wins machine rows. Both planes hand this the
 * same winners and get the same reading back.
 */
export function machineReadingFromWinners(
  loadWinners: readonly MachineLoadEvent[],
  commandWinners: readonly MachineCommandEvent[],
  options: {
    nowMs: number;
    projectByRepo: ReadonlyMap<string, string>;
    canonical: (repoId: string) => string;
  },
): MachineReadingSnapshot {
  if (loadWinners.length === 0 && commandWinners.length === 0) {
    return emptyMachineReading();
  }
  const { nowMs, projectByRepo, canonical } = options;
  const loads = [...loadWinners].sort(newestFirst);
  const commands = [...commandWinners].sort(newestFirst);

  const rowsByDevice = new Map<string, MachineLoadEvent[]>();
  for (const row of loads) {
    const rows = rowsByDevice.get(row.deviceId);
    if (rows === undefined) rowsByDevice.set(row.deviceId, [row]);
    else rows.push(row);
  }
  const machines = [...rowsByDevice.entries()]
    .slice(0, MACHINE_OVERVIEW_LIMITS.machines)
    .map(([deviceKey, rows]) => deviceReading(deviceKey, rows, nowMs, canonical));

  const unattributedCoreSeconds =
    loads.length > 0
      ? loads.reduce((sum, row) => sum + row.unattributedCoreSeconds, 0)
      : null;

  interface ProjectAcc {
    loggedCoreSeconds: number;
    unloggedCoreSeconds: number;
    peakCores: number;
    peakMemoryBytes: number | null;
    saturatedSeconds: number;
    heavyCommandCount: number;
    repoLabel: string;
  }
  const projectAccByRepo = new Map<string, ProjectAcc>();
  const ensureProject = (repoId: string): ProjectAcc => {
    let acc = projectAccByRepo.get(repoId);
    if (!acc) {
      acc = {
        loggedCoreSeconds: 0,
        unloggedCoreSeconds: 0,
        peakCores: 0,
        peakMemoryBytes: null,
        saturatedSeconds: 0,
        heavyCommandCount: 0,
        repoLabel: "",
      };
      projectAccByRepo.set(repoId, acc);
    }
    return acc;
  };

  interface AgentAcc {
    coreSeconds: number;
    peakCores: number;
    heavyCommandCount: number;
    startedIntoFullMachineCount: number;
  }
  const agentAccByAgent = new Map<string, AgentAcc>();
  const ensureAgent = (agent: string): AgentAcc => {
    let acc = agentAccByAgent.get(agent);
    if (!acc) {
      acc = {
        coreSeconds: 0,
        peakCores: 0,
        heavyCommandCount: 0,
        startedIntoFullMachineCount: 0,
      };
      agentAccByAgent.set(agent, acc);
    }
    return acc;
  };

  for (const row of loads) {
    for (const slice of row.byProject) {
      const acc = ensureProject(canonical(slice.repoId));
      acc.loggedCoreSeconds += slice.loggedCoreSeconds;
      acc.unloggedCoreSeconds += slice.unloggedCoreSeconds;
      acc.saturatedSeconds += slice.saturatedSeconds;
      if (slice.peakCores > acc.peakCores) acc.peakCores = slice.peakCores;
      acc.peakMemoryBytes = maxNullable(acc.peakMemoryBytes, slice.peakMemoryBytes);
      if (!acc.repoLabel && slice.repoLabel) acc.repoLabel = slice.repoLabel;
    }
    for (const slice of row.byAgent) {
      const acc = ensureAgent(slice.agent);
      acc.coreSeconds += slice.coreSeconds;
      if (slice.peakCores > acc.peakCores) acc.peakCores = slice.peakCores;
    }
  }

  for (const cmd of commands) {
    if (cmd.repoId !== null) {
      const acc = ensureProject(canonical(cmd.repoId));
      acc.heavyCommandCount += 1;
      if (cmd.peakCores > acc.peakCores) acc.peakCores = cmd.peakCores;
      acc.peakMemoryBytes = maxNullable(acc.peakMemoryBytes, cmd.peakMemoryBytes);
      if (!acc.repoLabel && cmd.repoLabel) acc.repoLabel = cmd.repoLabel;
    }
    if (cmd.agent !== null) {
      const acc = ensureAgent(cmd.agent);
      acc.heavyCommandCount += 1;
      if (cmd.startedIntoFullMachine) acc.startedIntoFullMachineCount += 1;
      if (cmd.peakCores > acc.peakCores) acc.peakCores = cmd.peakCores;
    }
  }

  const resolveProjectLabel = (repoId: string, fallbackLabel?: string | null): string =>
    (repoId === NON_REPO_PROJECT_ID ? NON_REPO_PROJECT_LABEL : "") ||
    projectByRepo.get(repoId) ||
    projectAccByRepo.get(repoId)?.repoLabel ||
    fallbackLabel ||
    repoId.slice(0, 12);

  const byProject: MachineProjectUsage[] = [...projectAccByRepo.entries()]
    .map(([repoId, acc]) => ({
      repoId,
      project: resolveProjectLabel(repoId),
      loggedCoreSeconds: acc.loggedCoreSeconds,
      unloggedCoreSeconds: acc.unloggedCoreSeconds,
      peakCores: acc.peakCores,
      peakMemoryBytes: acc.peakMemoryBytes,
      saturatedSeconds: acc.saturatedSeconds,
      heavyCommandCount: acc.heavyCommandCount,
    }))
    .sort(
      (a, b) =>
        b.loggedCoreSeconds +
          b.unloggedCoreSeconds -
          (a.loggedCoreSeconds + a.unloggedCoreSeconds) ||
        b.peakCores - a.peakCores ||
        cmp(a.repoId, b.repoId),
    );

  const byAgent: MachineAgentUsage[] = [...agentAccByAgent.entries()]
    .map(([agent, acc]) => ({
      agent,
      coreSeconds: acc.coreSeconds,
      peakCores: acc.peakCores,
      heavyCommandCount: acc.heavyCommandCount,
      startedIntoFullMachineCount: acc.startedIntoFullMachineCount,
    }))
    .sort(
      (a, b) =>
        b.coreSeconds - a.coreSeconds ||
        b.heavyCommandCount - a.heavyCommandCount ||
        cmp(a.agent, b.agent),
    );

  // The cap keeps the commands that explain the window: those that ran while
  // their computer was past one full set of cores first, then the most CPU
  // time. What survives is listed newest first.
  const heavyCommands: HeavyCommandRun[] = [...commands]
    .sort(
      (a, b) =>
        Number(b.ranDuringSaturation) - Number(a.ranDuringSaturation) ||
        b.avgCores * b.durationSeconds - a.avgCores * a.durationSeconds ||
        cmp(b.startedAt, a.startedAt) ||
        cmp(a.commandRunId, b.commandRunId),
    )
    .slice(0, MACHINE_OVERVIEW_LIMITS.heavyCommands)
    .sort((a, b) => cmp(b.startedAt, a.startedAt) || cmp(a.commandRunId, b.commandRunId))
    .map((cmd) => {
      const repoId = cmd.repoId !== null ? canonical(cmd.repoId) : null;
      return {
        commandRunId: cmd.commandRunId,
        deviceKey: cmd.deviceId,
        command: cmd.command,
        startedAt: cmd.startedAt,
        endedAt: cmd.endedAt,
        durationSeconds: cmd.durationSeconds,
        avgCores: cmd.avgCores,
        peakCores: cmd.peakCores,
        peakMemoryBytes: cmd.peakMemoryBytes,
        cpuCores: cmd.cpuCores,
        load1mAtStart: cmd.load1mAtStart,
        startedIntoFullMachine: cmd.startedIntoFullMachine,
        ranDuringSaturation: cmd.ranDuringSaturation,
        repoId,
        project: repoId !== null ? resolveProjectLabel(repoId, cmd.repoLabel) : null,
        sessionId: cmd.joinedSessionId,
        agent: cmd.agent,
      };
    });

  return {
    machines,
    byProject,
    byAgent,
    unattributedCoreSeconds,
    heavyCommands,
  };
}

/**
 * Pick the latest-wins winners a window holds. A load row belongs to the window
 * by its hour; a command run by whether its episode overlaps the window.
 */
export function machineWinnersInWindow(
  events: Iterable<MachineLoadEvent | MachineCommandEvent>,
  sinceIso: string,
  untilIso: string,
): { loads: MachineLoadEvent[]; commands: MachineCommandEvent[] } {
  const sinceBucket = sinceIso.slice(0, 13);
  const loadWinners = new Map<string, MachineLoadEvent>();
  const commandWinners = new Map<string, MachineCommandEvent>();
  for (const event of events) {
    if (event.at >= untilIso) continue;
    if (event.kind === "machine.load") {
      if (event.bucket.slice(0, 13) < sinceBucket || event.bucket >= untilIso) continue;
      const key = `${event.deviceId}\x00${event.bucket}`;
      const existing = loadWinners.get(key);
      if (existing === undefined || isNewerEvent(event, existing)) {
        loadWinners.set(key, event);
      }
    } else {
      const key = `${event.deviceId}\x00${event.commandRunId}`;
      const existing = commandWinners.get(key);
      if (existing === undefined || isNewerEvent(event, existing)) {
        commandWinners.set(key, event);
      }
    }
  }
  const commands = [...commandWinners.values()].filter(
    (cmd) => cmd.startedAt < untilIso && (cmd.endedAt ?? cmd.at) >= sinceIso,
  );
  return { loads: [...loadWinners.values()], commands };
}

/**
 * How a stored `machine.load` row starts: the observer builds the event with
 * these keys first, and the history keeps `JSON.stringify` of it. The match is
 * anchored, so the four fields read here are the event's own and never the same
 * words inside a label or a slice. A row that starts any other way is parsed,
 * and so is one whose `at` is spelled in another way than the store spells a
 * time, because these fields are compared as text.
 */
const LOAD_ROW_HEAD =
  /^\{"kind":"machine\.load","eventId":"([^"\\]+)","sessionId":"[^"\\]+","at":"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)","deviceId":"([^"\\]*)","bucket":"([^"\\]*)"/;

/** Anything after the head that could name one of its keys again, spelled out or
 *  escaped. `JSON.parse` keeps the last copy of a key, so the head cannot be
 *  trusted alone. */
const REPEATED_HEAD_KEY = /"(?:kind|eventId|sessionId|at|deviceId|bucket)"|\\u/;

type MachineEvent = MachineLoadEvent | MachineCommandEvent;
type LoadRowHead = Pick<MachineLoadEvent, "deviceId" | "bucket" | "at" | "eventId">;

/** What decides whether a load row is superseded, read from its text, or null
 *  when only a parse can say. */
function readLoadRowHead(payload: string): LoadRowHead | null {
  const head = LOAD_ROW_HEAD.exec(payload);
  if (head === null || REPEATED_HEAD_KEY.test(payload.slice(head[0].length))) return null;
  return { eventId: head[1]!, at: head[2]!, deviceId: head[3]!, bucket: head[4]! };
}

/**
 * The stored machine events a window's reduction can use: every command, and
 * only the newest `machine.load` row of each computer's hour.
 *
 * The observer stores an hour once, but older builds stored it again every two
 * minutes and those rows stay, so there about 29 in 30 say nothing. They are told
 * apart by their text, and are neither parsed nor held.
 *
 * `parse` decides which rows are valid, and a row it refuses must not hide the
 * older valid one behind it. The text cannot tell, so when a winner does not
 * parse, or two winners tie, `readRows` is called again and every row is parsed.
 */
export function newestMachineEvents(
  readRows: () => Iterable<{ payload_json?: unknown }>,
  parse: (payload: unknown) => SessionEvent | null,
  untilIso: string,
): MachineEvent[] {
  const newestByHour = new Map<
    string,
    { at: string; eventId: string; load: MachineLoadEvent | string }
  >();
  const commands: MachineCommandEvent[] = [];
  const offer = (head: LoadRowHead, load: MachineLoadEvent | string): void => {
    // A row past the window must not supersede one inside it.
    if (head.at >= untilIso) return;
    const key = `${head.deviceId}\x00${head.bucket}`;
    const existing = newestByHour.get(key);
    if (existing === undefined || isNewerEvent(head, existing)) {
      newestByHour.set(key, { at: head.at, eventId: head.eventId, load });
    }
  };
  for (const { payload_json: payload } of readRows()) {
    const head = typeof payload === "string" ? readLoadRowHead(payload) : null;
    if (head !== null) {
      offer(head, payload as string);
      continue;
    }
    const event = parse(payload);
    if (event?.kind === "machine.load") offer(event, event);
    else if (event?.kind === "machine.command") commands.push(event);
  }

  const loads: MachineLoadEvent[] = [];
  // Two winners with one time and one event id keep the order their hours were
  // first seen in, and a row that `parse` refuses may have set that order. The
  // store refuses a second row with the same event id, so this stays rare.
  const sent = new Set<string>();
  for (const { at, eventId, load } of newestByHour.values()) {
    const event = typeof load === "string" ? parse(load) : load;
    if (event?.kind !== "machine.load" || sent.has(`${at}\x00${eventId}`)) {
      return everyMachineEvent(readRows(), parse);
    }
    sent.add(`${at}\x00${eventId}`);
    loads.push(event);
  }
  return [...loads, ...commands];
}

function everyMachineEvent(
  rows: Iterable<{ payload_json?: unknown }>,
  parse: (payload: unknown) => SessionEvent | null,
): MachineEvent[] {
  const events: MachineEvent[] = [];
  for (const { payload_json: payload } of rows) {
    const event = parse(payload);
    if (event?.kind === "machine.load" || event?.kind === "machine.command") events.push(event);
  }
  return events;
}

/**
 * Collects machine events for one window and reduces them with the worker's
 * rule. Feed it what `newestMachineEvents` returns for the rows whose `at` is
 * at or after the window's first hour; it applies the window itself. Every row
 * would give the same reading, but it holds all that it is given.
 */
export class MachineWindowAccumulator {
  readonly #events: Array<MachineLoadEvent | MachineCommandEvent> = [];

  add(event: MachineLoadEvent | MachineCommandEvent): void {
    this.#events.push(event);
  }

  build(options: {
    sinceIso: string;
    untilIso: string;
    nowMs: number;
    projectLabels: ReadonlyMap<string, string>;
    canonicalRepoId?: (repoId: string) => string;
  }): MachineReadingSnapshot {
    const { loads, commands } = machineWinnersInWindow(
      this.#events,
      options.sinceIso,
      options.untilIso,
    );
    return machineReadingFromWinners(loads, commands, {
      nowMs: options.nowMs,
      projectByRepo: options.projectLabels,
      canonical: options.canonicalRepoId ?? ((repoId: string) => repoId),
    });
  }
}
