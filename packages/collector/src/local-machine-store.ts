/**
 * local-machine-store.ts: SQLite persistence for session-to-PID bindings,
 * per-session full-machine start facts, and rolling hourly machine-load state.
 *
 * Schema ownership stays in `local-store.ts` (v14 migration creates the tables
 * with `STRICT, WITHOUT ROWID`, leaving `local_session` columns untouched so
 * `assertLocalIntegrationPersonalAuthority` holds).
 */
import type { DatabaseSync } from "node:sqlite";
import {
  NON_REPO_PROJECT_ID,
  type CompactSyncHourMachine,
  type MachineCommandEvent,
  type MachineLoadEvent,
  type MachineReadingSnapshot,
} from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { MachineWindowAccumulator, newestMachineEvents } from "./local-machine-projection.ts";
import {
  keptHourEvent,
  machineLoadBefore,
  readOpenRuns,
  type KeptMachineHour,
} from "./machine-hour-state.ts";
import { openLocalHistory } from "./local-store/schema.ts";
import { transaction } from "./local-store/types.ts";
import type { SessionPidBinding, TrackedHeavyCommandRun } from "./machine-observer.ts";
import { loadRepoIdentityLedger, neverRepoIdsIn } from "./repo-identity.ts";

export const MAX_RETAINED_MACHINE_HOUR_STATES = 48;
/** How many hours without a connection can still be sent once there is one. */
export const MAX_UNSENT_MACHINE_HOURS = 30 * 24;

/**
 * Record or refresh a session's host process `(pid, startedAtMs)`.
 *
 * When `replaceExisting` is true (e.g. a fresh `SessionStart` hook on session
 * start or `--resume`), a newer host process replaces any prior PID for that
 * session. When false (e.g. opportunistic fill on `PostToolUse` or passive
 * discovery), an existing binding is preserved without overwriting.
 */
export function recordLocalSessionPid(
  binding: SessionPidBinding,
  options: {
    directory?: string | undefined;
    nowMs?: number | undefined;
    replaceExisting?: boolean;
  } = {},
): boolean {
  const { sessionId, pid, startedAtMs, source } = binding;
  if (sessionId.length < 1 || sessionId.length > 256) return false;
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  if (!Number.isFinite(startedAtMs) || startedAtMs < 0) return false;

  const recordedAt = new Date(options.nowMs ?? Date.now()).toISOString();
  const roundedStartMs = Math.round(startedAtMs);
  const database = openLocalHistory(options.directory);
  try {
    const sql = options.replaceExisting
      ? `INSERT INTO local_session_pid (
           session_id, pid, process_started_at_ms, source, recorded_at
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET
           pid = excluded.pid,
           process_started_at_ms = excluded.process_started_at_ms,
           source = excluded.source,
           recorded_at = excluded.recorded_at`
      : `INSERT OR IGNORE INTO local_session_pid (
           session_id, pid, process_started_at_ms, source, recorded_at
         ) VALUES (?, ?, ?, ?, ?)`;
    const result = database
      .prepare(sql)
      .run(sessionId, pid, roundedStartMs, source, recordedAt);
    return Number(result.changes) > 0;
  } finally {
    database.close();
  }
}

/** Read recorded PID bindings for the given `sessionIds` on an open connection. */
export function readLocalSessionPidsIn(
  database: DatabaseSync,
  sessionIds: readonly string[],
): SessionPidBinding[] {
  if (sessionIds.length === 0) return [];
  const placeholders = sessionIds.map(() => "?").join(", ");
  const rows = database
    .prepare(
      `SELECT session_id, pid, process_started_at_ms, source
         FROM local_session_pid
        WHERE session_id IN (${placeholders})`,
    )
    .all(...sessionIds) as Array<{
    session_id?: unknown;
    pid?: unknown;
    process_started_at_ms?: unknown;
    source?: unknown;
  }>;
  const bindings: SessionPidBinding[] = [];
  for (const row of rows) {
    const source = row.source;
    if (source !== "hook" && source !== "rollout-fd" && source !== "proc-cwd") {
      continue;
    }
    bindings.push({
      sessionId: String(row.session_id),
      pid: Number(row.pid),
      startedAtMs: Number(row.process_started_at_ms),
      source,
    });
  }
  return bindings;
}

/**
 * Record whether a session started while the machine was already >= 1x cores.
 * First observation wins (`INSERT OR IGNORE`), matching `local_session_launcher`:
 * a session resume hours later does not overwrite the conditions under which the
 * session originally started.
 */
export function recordLocalSessionMachineStartIn(
  database: DatabaseSync,
  sessionId: string,
  startedIntoFullMachine: boolean,
  recordedAt: string,
): boolean {
  if (sessionId.length < 1 || sessionId.length > 256) return false;
  const result = database
    .prepare(
      `INSERT OR IGNORE INTO local_session_machine_start (
         session_id, started_into_full_machine, recorded_at
       ) VALUES (?, ?, ?)`,
    )
    .run(sessionId, startedIntoFullMachine ? 1 : 0, recordedAt);
  return Number(result.changes) > 0;
}

/** Read `startedIntoFullMachine` (`true | false`) for each session that recorded one. */
export function readLocalSessionMachineStartsIn(
  database: DatabaseSync,
  sessionIds: readonly string[],
): Map<string, boolean> {
  const out = new Map<string, boolean>();
  if (sessionIds.length === 0) return out;
  const placeholders = sessionIds.map(() => "?").join(", ");
  const rows = database
    .prepare(
      `SELECT session_id, started_into_full_machine
         FROM local_session_machine_start
        WHERE session_id IN (${placeholders})`,
    )
    .all(...sessionIds) as Array<{
    session_id?: unknown;
    started_into_full_machine?: unknown;
  }>;
  for (const row of rows) {
    out.set(String(row.session_id), Number(row.started_into_full_machine) === 1);
  }
  return out;
}

/** Read persisted running state JSON for one hour bucket (`YYYY-MM-DDTHH`). */
export function readLocalMachineHourState(
  bucket: string,
  directory?: string,
): string | null {
  const database = openLocalHistory(directory);
  try {
    const row = database
      .prepare("SELECT state_json FROM local_machine_hour_state WHERE bucket = ?")
      .get(bucket) as { state_json?: unknown } | undefined;
    return typeof row?.state_json === "string" ? row.state_json : null;
  } finally {
    database.close();
  }
}

/** The heavy commands that the state written last still follows, for a daemon that just started. */
export function readLocalOpenRuns(nowMs: number, directory?: string): TrackedHeavyCommandRun[] {
  const database = openLocalHistory(directory);
  try {
    // Like every read of these states, not one that a clock which ran ahead left behind.
    const row = database
      .prepare(
        `SELECT json_extract(state_json, '$.openRuns') AS runs,
                json_type(state_json, '$.openRuns') AS type FROM local_machine_hour_state
          WHERE bucket <= ? ORDER BY bucket DESC LIMIT 1`,
      )
      .get(new Date(nowMs).toISOString().slice(0, 13)) as { runs?: unknown; type?: unknown } | undefined;
    return row?.type === "array" ? readOpenRuns(JSON.parse(String(row.runs))) : [];
  } finally {
    database.close();
  }
}

interface WriteHourStateOptions {
  directory?: string | undefined;
  nowMs?: number | undefined;
  /** False while a finished hour may still have no stored row: its state is the only copy. */
  prune?: boolean;
}

/** Upsert persisted running state JSON for an hour bucket and prune old buckets. */
export function writeLocalMachineHourState(
  bucket: string,
  stateJson: string,
  options: WriteHourStateOptions = {},
): void {
  writeLocalMachineHourStates([{ bucket, stateJson }], options);
}

/** The same for the two hours one observation can fall in: both are written, or neither. */
export function writeLocalMachineHourStates(
  states: readonly { bucket: string; stateJson: string }[],
  options: WriteHourStateOptions = {},
): void {
  const updatedAt = new Date(options.nowMs ?? Date.now()).toISOString();
  const database = openLocalHistory(options.directory);
  try {
    transaction(database, () => {
      const upsert = database.prepare(
        `INSERT INTO local_machine_hour_state (bucket, state_json, dirty, updated_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT (bucket) DO UPDATE SET
           state_json = excluded.state_json,
           dirty = 1,
           updated_at = excluded.updated_at`,
      );
      for (const { bucket, stateJson } of states) upsert.run(bucket, stateJson, updatedAt);
      if (options.prune === false) return;
      // Hours later than the one written come from a clock that ran ahead. They
      // must not push out the hours of the right time.
      const newest = states.reduce((max, { bucket }) => (bucket > max ? bucket : max), "");
      const older = `bucket IN (
        SELECT bucket FROM local_machine_hour_state
         WHERE bucket <= ? ORDER BY bucket DESC LIMIT -1 OFFSET ?
      )`;
      // Where hours are synced, one that is not sent yet leaves its mark behind: the
      // hour itself is read from its stored row then.
      const unsent = `dirty = 1 AND EXISTS (
        SELECT 1 FROM local_sync_state WHERE scope = 'managed' AND mode = 'compact-v1'
      ) AND (state_json = '{}' OR EXISTS (
        SELECT 1 FROM local_event WHERE kind = 'machine.load'
           AND at >= bucket || ':00:00.000Z' AND at <= bucket || ':59:59.999Z'
      ))`;
      database
        .prepare(`DELETE FROM local_machine_hour_state WHERE ${older} AND NOT (${unsent})`)
        .run(newest, MAX_RETAINED_MACHINE_HOUR_STATES);
      database
        .prepare(
          `UPDATE local_machine_hour_state SET state_json = '{}'
            WHERE ${older} AND state_json <> '{}'`,
        )
        .run(newest, MAX_RETAINED_MACHINE_HOUR_STATES);
      database
        .prepare(`DELETE FROM local_machine_hour_state WHERE ${older}`)
        .run(newest, MAX_UNSENT_MACHINE_HOURS);
    });
  } finally {
    database.close();
  }
}

/** Mark kept hours as unsent again: a command row stored now can belong to an hour already sent. */
export function markLocalMachineHoursUnsent(
  buckets: ReadonlySet<string>,
  directory?: string,
): void {
  if (buckets.size === 0) return;
  const database = openLocalHistory(directory);
  try {
    const mark = database.prepare("UPDATE local_machine_hour_state SET dirty = 1 WHERE bucket = ?");
    for (const bucket of buckets) mark.run(bucket);
  } finally {
    database.close();
  }
}

/** How many rows of one hour may be unreadable before the hour counts as having none. */
const STORED_LOAD_ROW_BUDGET = 64;

/** The stored row that readers use for an hour: the newest by `at`, then by event id. */
function newestStoredLoadIn(database: DatabaseSync, bucket: string): MachineLoadEvent | null {
  const newestFirst = database.prepare(
    `SELECT payload_json FROM local_event
      WHERE kind = 'machine.load' AND at >= ? AND at <= ?
      ORDER BY at DESC, event_id DESC
      LIMIT ${STORED_LOAD_ROW_BUDGET}`,
  ) as unknown as {
    iterate(from: string, to: string): Iterable<{ payload_json?: unknown }>;
  };
  for (const row of newestFirst.iterate(`${bucket}:00:00.000Z`, `${bucket}:59:59.999Z`)) {
    const event = parseMachineEvent(row.payload_json);
    if (event?.kind === "machine.load" && event.bucket.slice(0, 13) === bucket) return event;
  }
  return null;
}

function parseMachineEvent(payload: unknown): ReturnType<typeof parseSessionEvent> {
  try {
    return parseSessionEvent(JSON.parse(String(payload)));
  } catch {
    return null;
  }
}

/**
 * The hours the observer keeps, each as the `machine.load` event it stands for:
 * the running hour, which has no stored row, and the finished hours whose row
 * may not be stored yet. Beside the stored rows the newest event of an hour
 * wins, as it does among rows. A state the wire contract refuses is left out.
 *
 * An older build stored its own rows, so a state of its making counts only when
 * it holds more seconds than the row readers use, as after a kill between the
 * two. That row also names the computer; `deviceId` does when there is no row.
 */
export function readMachineHourEventsIn(
  database: DatabaseSync,
  options: {
    /** First hour wanted (`YYYY-MM-DDTHH`). */
    sinceBucket?: string;
    /** Only hours that began before this instant, and nothing dated at or after it. */
    untilIso: string;
    deviceId?: string | undefined;
  },
): MachineLoadEvent[] {
  const { sinceBucket = "", untilIso } = options;
  const kept = database
    .prepare(
      `SELECT bucket, state_json, updated_at FROM local_machine_hour_state
        WHERE bucket >= ? AND bucket < ?
        ORDER BY bucket`,
    )
    .all(sinceBucket, untilIso) as unknown as KeptMachineHour[];
  const events: MachineLoadEvent[] = [];
  for (const hour of kept) {
    if (`${hour.bucket}:00:00.000Z` >= untilIso) continue;
    const ended = `${hour.bucket}:59:59.999Z` < untilIso;
    let found = keptHourEvent(hour, { ended, deviceId: options.deviceId ?? "" });
    if (found === null) continue;
    if (!found.ownDevice) {
      const stored = newestStoredLoadIn(database, hour.bucket);
      if (stored !== null && found.event.observedSeconds <= stored.observedSeconds) continue;
      const deviceId = stored?.deviceId ?? options.deviceId;
      if (deviceId === undefined) continue;
      found = keptHourEvent(hour, { ended, deviceId })!;
      if (stored !== null && stored.at > found.event.at) found.event.at = stored.at;
    }
    const event = machineLoadBefore(found.event, untilIso);
    if (parseSessionEvent(event) !== null) events.push(event);
  }
  return events;
}

/**
 * The finished hours whose event is not in the history yet, dated so that each
 * becomes the row readers use. `resendLast` adds the hours stored last even so: a
 * daemon killed between the history and `events.jsonl` can leave what it stored at once
 * out of the second, and the event id makes a repeat harmless.
 */
export function machineHoursToStoreIn(
  database: DatabaseSync,
  options: { currentBucket: string; deviceId: string; resendLast: boolean },
): MachineLoadEvent[] {
  const sequenceOf = database.prepare("SELECT local_seq FROM local_event WHERE event_id = ?");
  const finished = readMachineHourEventsIn(database, {
    untilIso: `${options.currentBucket}:00:00.000Z`,
    deviceId: options.deviceId,
  });
  const sequences = finished.map(
    (event) => (sequenceOf.get(event.eventId) as { local_seq: number } | undefined)?.local_seq,
  );
  // Hours stored at once have rows that follow each other. So have hours with nothing
  // stored between them, whose repeat costs a line each.
  let first = Math.max(...sequences.map((sequence) => sequence ?? 0));
  while (sequences.includes(first - 1)) first -= 1;
  return finished.flatMap((event, index) => {
    const sequence = sequences[index];
    if (sequence !== undefined) return options.resendLast && sequence >= first ? [event] : [];
    const stored = newestStoredLoadIn(database, event.bucket.slice(0, 13));
    return [stored !== null && stored.at > event.at ? { ...event, at: stored.at } : event];
  });
}

/**
 * Derive the `CompactSyncHourMachine` summary for a UTC hour bucket (`YYYY-MM-DDTHH`)
 * from canonical `machine.load` and `machine.command` events in `local_event`,
 * and from the state the observer keeps of an hour whose row is not stored yet.
 */
export function buildCompactSyncHourMachineIn(
  database: DatabaseSync,
  bucket: string,
): CompactSyncHourMachine | undefined {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(bucket)) return undefined;
  const bucketIso = `${bucket}:00:00.000Z`;
  // Scan from the start of the hour; a bucket's closing flush can land shortly
  // into the next hour, so allow a 1-hour trailing horizon on `at`.
  const fromIso = bucketIso;
  const untilMs = Date.parse(bucketIso) + 2 * 3_600_000;
  const untilIso = Number.isFinite(untilMs)
    ? new Date(untilMs).toISOString()
    : `${bucket}:59:59.999Z`;

  const rows = database
    .prepare(
      `SELECT kind, payload_json
         FROM local_event
        WHERE kind IN ('machine.load', 'machine.command')
          AND at >= ? AND at <= ?
        ORDER BY at ASC, local_seq ASC`,
    )
    .all(fromIso, untilIso) as Array<{ kind?: unknown; payload_json?: unknown }>;

  let winner: MachineLoadEvent | null = null;
  const commandRunIds = new Set<string>();
  const kept = Number.isFinite(untilMs)
    ? readMachineHourEventsIn(database, {
        sinceBucket: bucket,
        untilIso: new Date(untilMs - 3_600_000).toISOString(),
      })
    : [];

  for (const parsed of [...rows.map((row) => parseMachineEvent(row.payload_json)), ...kept]) {
    if (parsed === null) continue;
    if (parsed.kind === "machine.load" && parsed.bucket === bucketIso) {
      if (
        winner === null ||
        parsed.at > winner.at ||
        (parsed.at === winner.at && parsed.eventId > winner.eventId)
      ) {
        winner = parsed;
      }
    } else if (parsed.kind === "machine.command") {
      const cmd = parsed as MachineCommandEvent;
      if (cmd.startedAt.slice(0, 13) === bucket) {
        commandRunIds.add(cmd.commandRunId);
      }
    }
  }

  if (winner === null) return undefined;
  let loggedCoreSeconds = 0;
  let unloggedCoreSeconds = 0;
  for (const slice of winner.byProject) {
    loggedCoreSeconds += slice.loggedCoreSeconds;
    unloggedCoreSeconds += slice.unloggedCoreSeconds;
  }
  const observedSeconds = Math.min(3600, Math.max(0, winner.observedSeconds));
  const saturatedSeconds = Math.min(
    observedSeconds,
    Math.max(0, winner.saturatedSeconds),
  );
  return {
    cpuCores: winner.hardware.logicalCores,
    observedSeconds,
    saturatedSeconds,
    peakLoad1m: winner.peakLoad1m,
    peakSwapBytes: winner.peakSwapBytes,
    loggedCoreSeconds,
    unloggedCoreSeconds,
    unattributedCoreSeconds: winner.unattributedCoreSeconds,
    heavyCommandCount: commandRunIds.size,
  };
}

const MACHINE_WINDOW_SQL = `
  SELECT payload_json FROM local_event
   WHERE kind IN ('machine.load', 'machine.command') AND at >= ? AND at < ?
   ORDER BY at, local_seq
`;

const PROJECT_LABEL_SQL = `
  SELECT repo_id, repo_label FROM local_session
   WHERE repo_id <> '' AND repo_label <> ''
   ORDER BY last_event_at
`;

/**
 * The machine reading for an arbitrary window, such as last night from 22:00 to
 * 08:00, in the same `MachineReadingSnapshot` shape as `OverviewSnapshot.machine`.
 *
 * Saturation windows and heavy commands keep their own timestamps. Totals ride
 * hourly `machine.load` buckets, so they cover each hour from `since`'s hour up
 * to `until`, and are hour-granular at the window's two edges: the hour `until`
 * falls in is taken whole, because one row holds it.
 */
export function buildLocalMachineReadingIn(
  database: DatabaseSync,
  options: {
    since: string;
    until: string;
    nowMs: number;
    neverRepoIds?: ReadonlySet<string>;
  },
): MachineReadingSnapshot {
  const accumulator = new MachineWindowAccumulator();
  const sinceBucket = options.since.slice(0, 13);
  const lastHourEnd = new Date(
    Math.ceil(Date.parse(options.until) / 3_600_000) * 3_600_000,
  ).toISOString();
  const rows = database
    .prepare(MACHINE_WINDOW_SQL)
    .all(sinceBucket, lastHourEnd) as Array<{ payload_json?: unknown }>;
  // A kept hour holds all that its stored row does, so the row is not needed beside it.
  const hourOf = (event: MachineLoadEvent) => `${event.deviceId} ${event.bucket}`;
  const kept = readMachineHourEventsIn(database, { sinceBucket, untilIso: options.until });
  const keptHours = new Set(kept.map(hourOf));
  for (const event of kept) accumulator.add(event);
  for (const event of newestMachineEvents(() => rows, parseMachineEvent, lastHourEnd)) {
    if (event.kind === "machine.command") accumulator.add(event);
    else if (!keptHours.has(hourOf(event))) accumulator.add(machineLoadBefore(event, options.until));
  }
  const projectLabels = new Map<string, string>();
  for (const row of database.prepare(PROJECT_LABEL_SQL).all() as Array<{
    repo_id?: unknown;
    repo_label?: unknown;
  }>) {
    projectLabels.set(String(row.repo_id), String(row.repo_label));
  }
  const neverRepoIds = options.neverRepoIds ?? new Set<string>();
  return accumulator.build({
    sinceIso: options.since,
    untilIso: options.until,
    nowMs: options.nowMs,
    projectLabels,
    canonicalRepoId: (repoId) => (neverRepoIds.has(repoId) ? NON_REPO_PROJECT_ID : repoId),
  });
}

/** `buildLocalMachineReadingIn` on the local history, folding never-tracked repos. */
export function buildLocalMachineReading(options: {
  since: string;
  until: string;
  directory?: string | undefined;
  nowMs?: number | undefined;
}): MachineReadingSnapshot {
  const database = openLocalHistory(options.directory);
  try {
    return buildLocalMachineReadingIn(database, {
      since: options.since,
      until: options.until,
      nowMs: options.nowMs ?? Date.now(),
      neverRepoIds: neverRepoIdsIn(loadRepoIdentityLedger().ledger),
    });
  } finally {
    database.close();
  }
}
