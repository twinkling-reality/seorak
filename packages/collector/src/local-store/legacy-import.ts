/**
 * Legacy JSONL event-log import into `history.sqlite`.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import type { SessionEvent } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { resolveEventLogPathContext } from "../paths.ts";
import { insertEvent, projectEvent } from "./events.ts";
import { openLocalHistory } from "./schema.ts";
import { keepingStatements, transaction } from "./types.ts";


export interface LegacyHistoryImport {
  accepted: number;
  rejected: number;
  skipped: boolean;
  digest: string | null;
}

/**
 * The event log's generation, read synchronously and beside the log itself.
 *
 * Derived from the PASSED log path rather than from `SEORAK_DIR`, so a caller
 * that points this at another directory (a test, an embedder) gets that
 * directory's generation rather than the ambient one. An unreadable or
 * unparseable file reads as 0, matching `readEventLogGeneration`, and a wrong
 * generation only ever costs a full re-read.
 */
function readEventLogGenerationSync(eventLogPath: string): number {
  try {
    const value = Number(
      readFileSync(join(dirname(eventLogPath), "events.generation"), "utf8").trim(),
    );
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}

/** Exactly `length` bytes from `offset`, or fewer if the file ends first. Bytes
 *  rather than a decoded string: the resume point is a byte offset, and decoding
 *  first would let an invalid sequence re-encode to a different length and drift
 *  it. */
function readByteRange(path: string, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, "r");
  let read = 0;
  try {
    read = readSync(fd, buffer, 0, length, offset);
  } finally {
    closeSync(fd);
  }
  return buffer.subarray(0, read);
}

/**
 * The lines of one transaction. A hook waits five seconds for the write lock and then
 * loses its event, and 47,000 lines in one transaction held it for more than ten.
 */
const LINES_PER_TRANSACTION = 500;
/** A writer without the event log's lock is not seen while it waits for the history. SQLite
 *  asks again for it every 100 ms, so it needs a turn that long. A hook that could not get
 *  the lock gives up after two seconds (`storeWithoutLine`), so it needs one well within that. */
const TURN_FOR_ALL_MS = 110;
const TURN_FOR_ALL_EVERY_MS = 500;
/** How long hooks can keep the import out between two transactions. */
const LONGEST_PAUSE_MS = 1_500;
/** Hooks that queue for the event log's lock ask for it every 10 ms, so it is free for a
 *  moment between two of them. Free this often in a row, nobody is in the queue any more. */
const FREE_LOOKS = 4;

/** Which lock is there now: a lock taken again has another time. */
function lockStamp(lockPath: string): string | null {
  try {
    const { ino, mtimeNs } = lstatSync(lockPath, { bigint: true });
    return `${ino}:${mtimeNs}`;
  } catch {
    return null;
  }
}

/**
 * Between two transactions when a hook waited at the end of the first: a turn for every hook
 * that holds or queues for the event log's lock.
 * Answers with a lock that did not change in the longest pause. Its process is dead or
 * stuck, and the next pause does not wait for it (`abandoned`).
 */
async function letHooksWrite(lockPath: string, abandoned: string | null): Promise<string | null> {
  const until = performance.now() + LONGEST_PAUSE_MS;
  const seen = new Set<string | null>();
  for (let free = 0; free < FREE_LOOKS; ) {
    if (performance.now() >= until) {
      const [only] = seen;
      return seen.size === 1 && only !== undefined ? only : abandoned;
    }
    await delay(5);
    const stamp = lockStamp(lockPath);
    seen.add(stamp);
    free = stamp === null || stamp === abandoned ? free + 1 : 0;
  }
  return abandoned;
}

/** Where the next `count` lines of `bytes` end, which itself ends with a line. */
function endOfLines(bytes: Buffer, from: number, count: number): number {
  let end = from;
  for (let line = 0; line < count && end < bytes.length; line += 1) {
    end = bytes.indexOf("\n", end) + 1;
  }
  return end;
}

function parseLine(line: string): SessionEvent | null {
  try {
    return parseSessionEvent(JSON.parse(line));
  } catch {
    return null;
  }
}

/**
 * Import the bounded compatibility JSONL before it can be reclaimed. Each transaction
 * stores the events that some lines have and the history has not, together with the
 * position after those lines, so an import that was stopped or killed goes on from there.
 * Whoever stops it must not let the log be reclaimed. `onStored` hears between two
 * transactions, while no lock is held, how many bytes of the log are read.
 */
export async function importLegacyEventLog(
  eventLogPath: string,
  directory?: string,
  signal?: AbortSignal,
  onStored?: (read: number, size: number) => Promise<void>,
): Promise<LegacyHistoryImport> {
  if (!existsSync(eventLogPath)) {
    return { accepted: 0, rejected: 0, skipped: true, digest: null };
  }
  const size = statSync(eventLogPath).size;
  const generation = readEventLogGenerationSync(eventLogPath);
  const database = openLocalHistory(directory);
  const kept = keepingStatements(database);
  try {
    const prior = database
      .prepare(
        `SELECT digest, generation, bytes FROM local_import_state
          WHERE source = 'events.jsonl'`,
      )
      .get() as
      | { digest?: unknown; generation?: unknown; bytes?: unknown }
      | undefined;

    // Resume only where the append-only assumption actually holds: same
    // generation, and a log that has not shrunk below what was already read.
    // Anything else re-reads from zero, because then the bytes below the offset
    // are not guaranteed to be the bytes that were read.
    const priorGeneration = Number(prior?.generation);
    const priorBytes = Number(prior?.bytes);
    const resumable =
      prior !== undefined &&
      Number.isSafeInteger(priorGeneration) &&
      priorGeneration === generation &&
      Number.isSafeInteger(priorBytes) &&
      priorBytes >= 0 &&
      priorBytes <= size;
    const start = resumable ? priorBytes : 0;
    if (start === size) {
      return {
        accepted: 0,
        rejected: 0,
        skipped: true,
        digest: typeof prior?.digest === "string" ? prior.digest : null,
      };
    }

    // Only COMPLETE lines are consumed. A hook appending right now can leave a
    // partial trailing line, and recording it as read would drop that event
    // forever; the remainder is left for the next run, which is the same
    // discipline the codex tailer and log reader use.
    const chunk = readByteRange(eventLogPath, start, size - start);
    const lastNewline = chunk.lastIndexOf("\n");
    if (lastNewline === -1) {
      return {
        accepted: 0,
        rejected: 0,
        skipped: true,
        digest: typeof prior?.digest === "string" ? prior.digest : null,
      };
    }
    const consumed = chunk.subarray(0, lastNewline + 1);
    const { lock } = resolveEventLogPathContext(dirname(eventLogPath));
    // Kept as a diagnostic of what was last read, not as the resume key. The
    // whole-log digest is what made this O(log) on every start.
    const hash = createHash("sha256");
    const result: LegacyHistoryImport = { accepted: 0, rejected: 0, skipped: false, digest: null };
    const isStored = database.prepare("SELECT 1 FROM local_event WHERE event_id = ?");
    let missing: SessionEvent[] = [];
    let rejected = 0;
    let written = 0;
    let abandonedLock: string | null = null;
    /** Whether the event log's lock was held when a transaction ended. A hook keeps it while
     *  it waits for this import, so with a free one no hook waits. */
    let hookWaits = false;
    let letAllInAt = performance.now();
    /** Stores what was missing in the lines before `to`, with the position after them. False when stopped. */
    const write = async (to: number): Promise<boolean> => {
      if (written > 0 && performance.now() - letAllInAt >= TURN_FOR_ALL_EVERY_MS) {
        await delay(TURN_FOR_ALL_MS);
        letAllInAt = performance.now();
      }
      if (hookWaits) abandonedLock = await letHooksWrite(lock, abandonedLock);
      else if (written > 0) await nextTurn();
      if (signal?.aborted) return false;
      const digest = hash.copy().digest("hex");
      result.accepted += transaction(database, () => {
        let accepted = 0;
        for (const event of missing) {
          if (insertEvent(kept, event, JSON.stringify(event))) {
            projectEvent(kept, event);
            accepted += 1;
          }
        }
        database
          .prepare(
            `
            INSERT INTO local_import_state (
              source, digest, imported_at, accepted, rejected, generation, bytes
            ) VALUES ('events.jsonl', ?, ?, ?, ?, ?, ?)
            ON CONFLICT (source) DO UPDATE SET
              digest = excluded.digest,
              imported_at = excluded.imported_at,
              accepted = local_import_state.accepted + excluded.accepted,
              rejected = local_import_state.rejected + excluded.rejected,
              generation = excluded.generation,
              bytes = excluded.bytes
          `,
          )
          .run(digest, new Date().toISOString(), accepted, rejected, generation, start + to);
        const stamp = lockStamp(lock);
        hookWaits = stamp !== null && stamp !== abandonedLock;
        return accepted;
      });
      result.rejected += rejected;
      result.digest = digest;
      missing = [];
      rejected = 0;
      written = to;
      if (to < consumed.byteLength) await onStored?.(start + to, size);
      return true;
    };
    for (let from = 0; from < consumed.byteLength; ) {
      if (from > 0 && written !== from) await nextTurn();
      if (signal?.aborted) return result;
      const to = endOfLines(consumed, from, LINES_PER_TRANSACTION);
      const part = consumed.subarray(from, to);
      // Every line is read and looked up, which needs no lock. Hooks store their events
      // themselves, so after an ordinary restart nothing is missing.
      const events = part
        .toString("utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map(parseLine);
      const notStored = events.filter(
        (event): event is SessionEvent => event !== null && isStored.get(event.eventId) === undefined,
      );
      if (missing.length + notStored.length > LINES_PER_TRANSACTION && !(await write(from))) return result;
      hash.update(part);
      missing.push(...notStored);
      rejected += events.filter((event) => event === null).length;
      if (missing.length === LINES_PER_TRANSACTION && !(await write(to))) return result;
      from = to;
    }
    if (written < consumed.byteLength) await write(consumed.byteLength);
    return result;
  } finally {
    database.close();
  }
}
