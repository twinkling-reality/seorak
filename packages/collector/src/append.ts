import { readFileSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { AccountRef, SessionEvent } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { assertEmitSafe } from "./emit.ts";
import { appendEventLine, type EventLogTail, readEventLogTail } from "./event-log.ts";
import {
  appendLocalEvents,
  newestStoredEvents,
  type StoredEventText,
} from "./local-store/events.ts";
import { openLocalHistory } from "./local-store/schema.ts";
import {
  resolveEventLogPathContext,
  type EventLogPathContext,
} from "./paths.ts";

/**
 * Every check appendEvent runs before a line touches disk, without touching it.
 * A batching caller runs this per event first, so one refused event can be
 * dropped or stopped at on its own instead of failing the whole batch.
 */
export function checkEmittable(event: SessionEvent): void {
  // The shared HTTP schema runs first and fails with a content-free error. The
  // collector-specific allowlist below remains an independent privacy tripwire.
  if (parseSessionEvent(event) === null) {
    throw new Error("event failed shared protocol validation");
  }
  // Tripwire: throws on any un-allowlisted key BEFORE the line touches disk, so
  // content that the widened HookInput puts one property access away can never
  // be emitted. See emit.ts.
  assertEmitSafe(event);
}

export interface AppendLocalOptions {
  /** Optional local-only fallback opaque accountRef for already-running sessions. */
  fallbackAccountRef?: AccountRef;
}

/** Beyond these, a search under the lock could cost waiting hooks their five seconds. */
const LARGEST_SEARCHED_LOG_BYTES = 64 * 1024 * 1024;
const MOST_LATE_LINES = 10_000;

/** What `events.jsonl` holds for an event. Every line is made here, a late one too. */
const lineOf = (event: SessionEvent): string => `${JSON.stringify(event)}\n`;

/** How a line names its event. */
const idInLine = (eventId: string): string => `"eventId":${JSON.stringify(eventId)}`;
const IDS_IN_LINES = /"eventId":"(?:[^"\\]|\\.)*"/g;

/**
 * Stored events that never got their line, because their writer died or its disk
 * was full. Oldest first. All of them are newer than the newest event that has a
 * line in this log, so they belong at its end. A gap that a newer line already
 * follows stays one, because a late line would then stand out of order.
 *
 * Nothing is owed when the way back leads to an event from before this log was
 * made: its line may have been in a log that was rolled over or deleted since.
 */
function eventsOwedALine(
  database: DatabaseSync,
  paths: EventLogPathContext,
  tail: EventLogTail,
): SessionEvent[] {
  const [newest] = newestStoredEvents(database, 1);
  if (newest === undefined || tail.lines.includes(idInLine(newest.eventId))) return [];
  let madeAtMs: number;
  let idsInLog: Set<string>;
  try {
    const { size, birthtimeMs } = statSync(paths.events);
    if (size > LARGEST_SEARCHED_LOG_BYTES || birthtimeMs <= 0) return [];
    madeAtMs = birthtimeMs;
    const log = readFileSync(paths.events, "utf8");
    idsInLog = new Set(log.slice(0, log.lastIndexOf("\n") + 1).match(IDS_IN_LINES));
  } catch {
    return [];
  }
  const passed: StoredEventText[] = [];
  for (const row of newestStoredEvents(database, MOST_LATE_LINES + 1)) {
    if (idsInLog.has(idInLine(row.eventId))) return passed.reverse().flatMap(emittableEvent);
    if (Date.parse(row.capturedAt) <= madeAtMs) return [];
    passed.push(row);
  }
  return [];
}

function emittableEvent(row: StoredEventText): SessionEvent[] {
  try {
    const event = JSON.parse(row.payload) as SessionEvent;
    checkEmittable(event);
    return [event];
  } catch {
    return [];
  }
}

/** The lines that stored events are owed by the log that ends in `tail`. */
export function linesOwed(tail: EventLogTail, paths: EventLogPathContext): string {
  const database = openLocalHistory(paths.directory);
  try {
    return eventsOwedALine(database, paths, tail).map(lineOf).join("");
  } finally {
    database.close();
  }
}

/** How long a sweep waits for the lock. Whoever holds it for longer can hold it for good. */
const OWED_LOCK_WAIT_MS = 1_000;

/** Write the lines that are owed, for a reader of the log that will not come back to them. A
 *  look without the lock comes first, as most often none are. */
export async function writeOwedLines(paths: EventLogPathContext = resolveEventLogPathContext()): Promise<void> {
  if (linesOwed(readEventLogTail(paths.events), paths) === "") return;
  await appendEventLine((tail) => linesOwed(tail, paths), paths, { waitMs: OWED_LOCK_WAIT_MS });
}

export async function appendEvent(
  event: SessionEvent,
  paths: EventLogPathContext = resolveEventLogPathContext(),
  options?: AppendLocalOptions,
): Promise<void> {
  await appendEvents([event], paths, options);
}

/**
 * Append several events as one unit: one event-log lock, one SQLite
 * transaction, one JSONL write. SQLite is all or nothing, so on a throw none of
 * the events is in the permanent record and the caller must not advance past
 * any of them. Every event is re-checked here, so the tripwire cannot be
 * skipped by a caller that forgot to filter; one refusal fails the whole call
 * before anything is written.
 *
 * SQLite commits before the compatibility JSONL append. If the file append
 * then fails, a retry is event-id idempotent and the permanent local copy is
 * already safe, and the next writer adds the missing line before its own. The
 * reverse order could acknowledge capture while losing the only
 * non-reclaimable copy across a crash.
 */
export async function appendEvents(
  events: readonly SessionEvent[],
  paths: EventLogPathContext = resolveEventLogPathContext(),
  options?: AppendLocalOptions,
): Promise<void> {
  if (events.length === 0) return;
  for (const event of events) checkEmittable(event);
  await appendEventLine((tail) => {
    let owed: SessionEvent[] = [];
    appendLocalEvents(events, paths.directory, Date.now(), options?.fallbackAccountRef, (database) => {
      owed = eventsOwedALine(database, paths, tail);
    });
    const late = new Set(owed.map((event) => event.eventId));
    return [...owed, ...events.filter((event) => !late.has(event.eventId))].map(lineOf).join("");
  }, paths);
}

/** How long an event waits for the history when it has waited for the event log already: for
 *  three of the turns that an import gives (`TURN_FOR_ALL_EVERY_MS`), as other writers can
 *  fill one. */
const LATE_STORE_WAIT_MS = 2_000;

/**
 * Store an event in the history alone, for a hook that cannot get the lock of the event log.
 * The next append writes its line, as for an event whose writer died before it did. False when
 * the history did not take the event.
 */
export function storeWithoutLine(
  event: SessionEvent,
  paths: EventLogPathContext,
  options?: AppendLocalOptions,
): boolean {
  checkEmittable(event);
  try {
    const ref = options?.fallbackAccountRef;
    appendLocalEvents([event], paths.directory, Date.now(), ref, undefined, LATE_STORE_WAIT_MS);
    return true;
  } catch {
    return false;
  }
}
