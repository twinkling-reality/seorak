/**
 * What a preflight answer reads from local history, apart from quota: one copy,
 * so the terminal and the private query cannot tell an agent two things.
 */
import type { DatabaseSync } from "node:sqlite";
import type {
  PrivatePreflightReading,
  RunVerificationStatus,
  SessionEvent,
} from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { hasEditsAfterCheck, reportsHygiene } from "../integrity/receipt.ts";
import { readLocalIntegrationSessionIn } from "../local-integration-store.ts";
import { readMachineHourEventsIn } from "../local-machine-store.ts";
import type { LocalSessionRow } from "../local-store.ts";
import { EVENT_TIME_SQL, OFFSET_REACH_MS } from "../local-store/event-time.ts";
import { isNewerByAtAndId, resolveTreeRootId } from "./row-order.ts";
import { DAY_MS } from "./time.ts";

const MACHINE_WINDOW_MS = 15 * 60_000;
const MACHINE_ROW_BUDGET = 64;
const COLLISION_ROW_BUDGET = 10_000;
const INTEGRITY_ROW_BUDGET = 5_000;
/** Rows read above each active session, as many as `seorak fleet` reads above one. */
export const LINEAGE_LEVELS = 16;

export function unobservedMachine(): PrivatePreflightReading["machine"] {
  return {
    observed: false,
    latestLoad1m: null,
    logicalCores: null,
    saturated: null,
    swapUsedBytes: null,
  };
}

/**
 * The newest machine reading of the last 15 minutes, or null when there is none:
 * the running hour the observer keeps, or a stored `machine.load`.
 */
export function readNewestMachineLoadOn(
  database: DatabaseSync,
  nowMs: number,
): PrivatePreflightReading["machine"] | null {
  const rows = database
    .prepare(
      `SELECT at, payload_json FROM local_event
        WHERE kind = 'machine.load' AND at >= ? AND at <= ?
        ORDER BY at DESC
        LIMIT ?`,
    )
    .all(
      new Date(nowMs - MACHINE_WINDOW_MS).toISOString(),
      new Date(nowMs).toISOString(),
      MACHINE_ROW_BUDGET,
    ) as Array<{ at: string; payload_json: string }>;
  let newest: Extract<SessionEvent, { kind: "machine.load" }> | null = null;
  for (const raw of rows) {
    try {
      const decoded = JSON.parse(raw.payload_json) as Record<string, unknown>;
      const parsed = parseSessionEvent({ ...decoded, at: raw.at });
      if (
        parsed?.kind === "machine.load" &&
        (newest === null ||
          isNewerByAtAndId({ at: raw.at, eventId: parsed.eventId }, newest))
      ) {
        newest = { ...parsed, at: raw.at };
      }
    } catch {
      // Corrupt row skipped.
    }
  }
  const since = new Date(nowMs - MACHINE_WINDOW_MS).toISOString();
  for (const event of readMachineHourEventsIn(database, {
    sinceBucket: since.slice(0, 13),
    untilIso: new Date(nowMs + 1).toISOString(),
  })) {
    if (event.latestLoad1m === null || event.at < since) continue;
    if (newest === null || isNewerByAtAndId(event, newest)) newest = event;
  }
  if (newest === null) return null;
  return {
    observed: true,
    latestLoad1m: newest.latestLoad1m,
    logicalCores: newest.hardware.logicalCores,
    saturated:
      newest.latestLoad1m === null
        ? null
        : newest.latestLoad1m >= newest.hardware.logicalCores,
    swapUsedBytes: newest.latestSwapUsedBytes,
  };
}

/**
 * The rows that say which agent tree each session of `page` belongs to. The sessions
 * above an active one may have gone quiet before the page starts, or work in another
 * repository, so they are read by id, up to one that names the root: without them one
 * tree reads as two.
 */
export function readSessionLineageOn(
  database: DatabaseSync,
  page: readonly LocalSessionRow[],
  active: readonly LocalSessionRow[],
): Map<string, LocalSessionRow> {
  const lineage = new Map(page.map((row) => [row.sessionId, row]));
  for (const { parentSessionId } of active) {
    let above = parentSessionId;
    for (let level = 0; level < LINEAGE_LEVELS && above; level += 1) {
      const row = lineage.get(above) ?? readLocalIntegrationSessionIn(database, above);
      if (row === null) break;
      lineage.set(above, row);
      above = row.rootSessionId ? null : row.parentSessionId;
    }
  }
  return lineage;
}

/** The files that two or more active sessions of one repository touched. */
interface FileOverlapGroup {
  repoId: string;
  overlappingFileCount: number;
  /** The sessions that share them, in the order `active` lists them. */
  sessions: LocalSessionRow[];
  agents: string[];
  sameRootTree: boolean;
}

interface StoredCall {
  session_id: string;
  payload_json: string;
}

/**
 * The newest `limit` tool calls of some sessions, newest first.
 *
 * Reading every call of a long run to sort it costs seconds at worst, and the newest
 * day of the history often holds enough of them. An event's time and `local_seq` order
 * the calls completely, so `limit` calls from that day are the newest there are. With
 * fewer the day proves nothing, and all the calls are sorted, by their keys alone: a
 * payload is read only for a call that is kept.
 *
 * When the day falls short, it was read for nothing: 40 ms on a cloud Linux machine for
 * a day of 60,000 calls, some 140 ms for one of 200,000.
 */
export function readNewestCallsOn(
  database: DatabaseSync,
  sessions: readonly LocalSessionRow[],
  until: string,
  limit: number,
): StoredCall[] {
  const ids = sessions.map((row) => row.sessionId);
  const placeholders = ids.map(() => "?").join(", ");
  const since = Date.parse(until) - DAY_MS;
  // The stored counts only choose the way. The unary plus keeps SQLite on the time
  // index, which stops at the limit, where the session index would read every call.
  if (
    sessions.reduce((total, row) => total + row.toolCallCount, 0) >= limit &&
    everyTimeIsStoredOn(database, since - OFFSET_REACH_MS, Date.parse(until) + OFFSET_REACH_MS)
  ) {
    const rows = database
      .prepare(
        `SELECT session_id, payload_json FROM local_event
          WHERE kind = 'tool.call'
            AND +session_id IN (${placeholders})
            AND at >= ? AND at <= ?
          ORDER BY at DESC, local_seq DESC
          LIMIT ?`,
      )
      .all(...ids, new Date(since).toISOString(), until, limit) as unknown as StoredCall[];
    if (rows.length === limit) return rows;
  }
  return database
    .prepare(
      `SELECT session_id, payload_json FROM local_event
        WHERE local_seq IN (
          SELECT local_seq FROM local_event
           WHERE kind = 'tool.call'
             AND session_id IN (${placeholders})
             AND ${EVENT_TIME_SQL} <= ?
           ORDER BY ${EVENT_TIME_SQL} DESC, local_seq DESC
           LIMIT ?
        )
        ORDER BY ${EVENT_TIME_SQL} DESC, local_seq DESC
        LIMIT ?`,
    )
    .all(...ids, until, limit, limit) as unknown as StoredCall[];
}

/** Whether every event of a period has its time in the stored spelling, so that the
 *  index on it is in the order of the instants. An older build stored others. */
function everyTimeIsStoredOn(database: DatabaseSync, fromMs: number, untilMs: number): boolean {
  return (
    database
      .prepare(
        `SELECT 1 FROM local_event
          WHERE at >= ? AND at <= ? AND at NOT GLOB '????-??-??T??:??:??.???Z'
          LIMIT 1`,
      )
      .get(new Date(fromMs).toISOString(), new Date(untilMs).toISOString()) === undefined
  );
}

/** One group per repository where active sessions overlap, off their newest calls. */
export function readFileOverlapsOn(
  database: DatabaseSync,
  { active, lineage, until }: {
    active: readonly LocalSessionRow[];
    lineage: ReadonlyMap<string, LocalSessionRow>;
    until: string;
  },
): FileOverlapGroup[] {
  if (active.length < 2) return [];
  const activeById = new Map(active.map((row) => [row.sessionId, row]));
  const rows = readNewestCallsOn(database, active, until, COLLISION_ROW_BUDGET);

  const filesByRepo = new Map<string, Map<string, Set<string>>>();
  for (const raw of rows) {
    const session = activeById.get(raw.session_id);
    if (!session) continue;
    try {
      const parsed = parseSessionEvent(JSON.parse(raw.payload_json));
      if (
        parsed?.kind === "tool.call" &&
        parsed.errored !== true &&
        typeof parsed.fileId === "string" &&
        parsed.fileId.length > 0
      ) {
        let repoFiles = filesByRepo.get(session.repoId);
        if (!repoFiles) {
          repoFiles = new Map();
          filesByRepo.set(session.repoId, repoFiles);
        }
        let touchedBy = repoFiles.get(parsed.fileId);
        if (!touchedBy) {
          touchedBy = new Set();
          repoFiles.set(parsed.fileId, touchedBy);
        }
        touchedBy.add(session.sessionId);
      }
    } catch {
      // Corrupt row skipped.
    }
  }

  const groups: FileOverlapGroup[] = [];
  for (const [repoId, repoFiles] of filesByRepo) {
    let overlappingFileCount = 0;
    const colliding = new Set<string>();
    for (const touchedBy of repoFiles.values()) {
      if (touchedBy.size < 2) continue;
      overlappingFileCount += 1;
      for (const id of touchedBy) colliding.add(id);
    }
    if (overlappingFileCount === 0) continue;
    const sessions = active.filter((row) => colliding.has(row.sessionId));
    groups.push({
      repoId,
      overlappingFileCount,
      sessions,
      agents: [...new Set(sessions.map((row) => row.agent))].sort(),
      sameRootTree:
        new Set(sessions.map((row) => resolveTreeRootId(row.sessionId, lineage))).size === 1,
    });
  }
  return groups;
}

/**
 * How many sessions stored a receipt in the window, by the status of each one's newest,
 * and whether one of those has edits that its strongest check did not see, or reports
 * hygiene. The status names only the worst of these, so it cannot answer either.
 */
export function readIntegrityCountsOn(
  database: DatabaseSync,
  { since, until, repoIds, inside = { conditions: [], values: [] } }: {
    since: string;
    until: string;
    /** The repositories to count in. Null counts in all of them. */
    repoIds: readonly string[] | null;
    /** The sessions that count, for a reader that may not know of all of them. */
    inside?: { conditions: readonly string[]; values: readonly string[] };
  },
): {
  recentVerification: PrivatePreflightReading["recentVerification"];
  recentUncheckedEdits: boolean;
  recentHygieneWarning: boolean;
} {
  // Before the limit: receipts that do not count must not crowd out one that does.
  const counted: string[] = [];
  if (repoIds !== null) {
    counted.push(
      `AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.repoId') END
            IN (${repoIds.map(() => "?").join(", ")})`,
    );
  }
  if (inside.conditions.length > 0) {
    counted.push(
      `AND +session_id IN (SELECT session_id FROM local_session WHERE ${inside.conditions.join(" AND ")})`,
    );
  }
  const rows = database
    .prepare(
      `SELECT at, payload_json FROM local_event
        WHERE kind = 'session.integrity' AND at >= ? AND at <= ?
          AND ${EVENT_TIME_SQL} BETWEEN ? AND ?
          ${counted.join("\n          ")}
        ORDER BY ${EVENT_TIME_SQL} DESC
        LIMIT ?`,
    )
    // The index holds the text, which an older build stored with an offset, of less than a day.
    .all(
      new Date(Date.parse(since) - DAY_MS).toISOString(),
      new Date(Date.parse(until) + DAY_MS).toISOString(),
      since,
      until,
      ...(repoIds ?? []),
      ...inside.values,
      INTEGRITY_ROW_BUDGET,
    ) as Array<{ at: string; payload_json: string }>;
  const latest = new Map<
    string,
    {
      at: string;
      eventId: string;
      status: RunVerificationStatus;
      uncheckedEdits: boolean;
      hygiene: boolean;
    }
  >();
  for (const raw of rows) {
    try {
      const parsed = parseSessionEvent(JSON.parse(raw.payload_json));
      if (parsed?.kind !== "session.integrity") continue;
      const candidate = {
        at: raw.at,
        eventId: parsed.eventId,
        status: parsed.receipt.status,
        uncheckedEdits: hasEditsAfterCheck(parsed.receipt),
        hygiene: reportsHygiene(parsed.receipt),
      };
      const existing = latest.get(parsed.sessionId);
      if (existing === undefined || isNewerByAtAndId(candidate, existing)) {
        latest.set(parsed.sessionId, candidate);
      }
    } catch {
      // Corrupt row skipped.
    }
  }

  const recentVerification = {
    checkedSessionCount: latest.size,
    cleanCount: 0,
    staleVerificationCount: 0,
    hygieneWarningCount: 0,
    unverifiedCount: 0,
  };
  for (const { status } of latest.values()) {
    if (status === "clean") recentVerification.cleanCount += 1;
    else if (status === "stale_verification") recentVerification.staleVerificationCount += 1;
    else if (status === "hygiene_warning") recentVerification.hygieneWarningCount += 1;
    else if (status === "unverified") recentVerification.unverifiedCount += 1;
  }
  return {
    recentVerification,
    recentUncheckedEdits: [...latest.values()].some((entry) => entry.uncheckedEdits),
    recentHygieneWarning: [...latest.values()].some((entry) => entry.hygiene),
  };
}
