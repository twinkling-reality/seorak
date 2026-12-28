import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, rename, writeFile, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import type { EventBatch, MachineCommandEvent, MachineLoadEvent, SessionEvent } from "@seorak/types";
import { EVENT_BATCH_BYTE_LIMIT, EVENT_BATCH_EVENT_LIMIT, EVENT_BATCH_SCHEMA_VERSION, machineEventMatchesBatchDevice, parseSessionEvent } from "@seorak/types/event-validation";
import {
  dropStaleRejections,
  forgetRejectionReplay,
  journalEventRejection,
  StaleRejectionReplayError,
  type LocalEventRejectionReason,
} from "./event-rejections.ts";
import { readEventLogGeneration } from "./event-log.ts";
import { eventsLogPath, offsetPath } from "./paths.ts";

/**
 * log-reader.ts — the daemon's durable read position over the active event-log
 * generation. Split out of daemon.ts so offset/crash-recovery semantics are testable
 * without booting the explicit runDaemon process lifecycle.
 *
 * Durability contract (the daemon's at-least-once guarantee):
 *   - The shipping cursor binds a generation to a BYTE position in events.jsonl.
 *     Valid events advance it only after a worker 2xx. Invalid complete records
 *     advance it only after a content-free rejection record has been fsynced.
 *   - The cursor also holds a digest of the bytes before it. A log that was deleted,
 *     replaced or cut since is read from the top, however long the one there now is.
 *   - The chunk reader consumes only COMPLETE lines: a hook that appended a
 *     partial JSON line (or a crash mid-append) leaves a trailing fragment that
 *     is not counted toward the next offset, so it is re-read intact.
 *   - writeOffset is atomic (temp + rename) so a crash mid-write cannot leave a
 *     torn cursor or make an equal-sized new generation look acknowledged.
 */

interface ShippingCursor {
  version: 1;
  generation: number;
  offset: number;
  /** What stands before `offset` (`digestBefore`). An earlier version of Seorak ignores it and
   *  writes cursors without it, which are only held against the size of the log. */
  digestBefore?: string;
}

const DIGESTED_BYTES = 4 * 1024;

/**
 * Tells the log that a cursor was taken from by the bytes right before it, which never change
 * while the log only grows. Not by its inode number, which a new file can take over from a
 * deleted one, and not by its creation time, which a copied or restored log does not keep.
 * What was sent once must not be sent again without need: the live state of a hosted copy
 * remembers only the latest events of a long session.
 */
async function digestBefore(handle: FileHandle, offset: number): Promise<string> {
  const length = Math.min(offset, DIGESTED_BYTES);
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, offset - length);
  return createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("hex");
}

/** The offset to read from: the cursor's own, or 0 when the log was replaced or cut since. */
async function offsetInLog(
  handle: FileHandle,
  size: number,
  offset: number,
  digest: string | undefined,
): Promise<number> {
  let why: string;
  if (size < offset) {
    why = `events log shrank below the read offset (${size} < ${offset})`;
  } else if (digest !== undefined && digest !== (await digestBefore(handle, offset))) {
    why = `events log was replaced since it was read up to ${offset}`;
  } else {
    return offset;
  }
  console.warn(`[seorak/collector] ${why}; re-reading from the top (offset reset to 0)`);
  return 0;
}

async function readShippingCursor(
  requestedGeneration?: number,
): Promise<ShippingCursor> {
  const generation = requestedGeneration ?? (await readEventLogGeneration());
  try {
    const value = JSON.parse(
      await readFile(offsetPath(), "utf8"),
    ) as Partial<ShippingCursor>;
    if (
      value.version !== 1 ||
      value.generation !== generation ||
      !Number.isSafeInteger(value.offset) ||
      value.offset! < 0
    ) {
      return { version: 1, generation, offset: 0 };
    }
    return {
      version: 1,
      generation,
      offset: value.offset!,
      ...(typeof value.digestBefore === "string" ? { digestBefore: value.digestBefore } : {}),
    };
  } catch {
    return { version: 1, generation, offset: 0 };
  }
}

export async function readOffset(): Promise<number> {
  return (await readShippingCursor()).offset;
}

export async function writeOffset(
  offset: number,
  requestedGeneration?: number,
  digest?: string,
): Promise<void> {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("event-log offset must be a non-negative safe integer");
  }
  const currentGeneration = await readEventLogGeneration();
  const generation = requestedGeneration ?? currentGeneration;
  if (generation !== currentGeneration) {
    throw new Error("event-log generation changed before offset acknowledgement");
  }
  // Atomic: write a temp file then rename over the cursor. A crash mid-write
  // leaves the previous valid generation + offset intact.
  // rename(2) is atomic within a filesystem.
  const path = offsetPath();
  const tmp = `${path}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    tmp,
    JSON.stringify({
      version: 1,
      generation,
      offset,
      ...(digest === undefined ? {} : { digestBefore: digest }),
    } satisfies ShippingCursor),
    { encoding: "utf8", mode: 0o600 },
  );
  await rename(tmp, path);
}

interface CompleteLogRecord {
  startOffset: number;
  nextOffset: number;
  bytes: number;
  raw: Buffer | null;
}

/**
 * Stream complete JSONL records from an arbitrary byte position. A record larger
 * than the request-body ceiling is counted but not retained in memory (`raw:
 * null`), and a trailing partial record is never yielded.
 */
async function* completeLogRecords(
  startOffset: number,
): AsyncGenerator<CompleteLogRecord> {
  let lineStart = startOffset;
  let absolute = startOffset;
  let lineBytes = 0;
  let parts: Buffer[] = [];
  let oversize = false;
  const stream = createReadStream(eventsLogPath(), { start: startOffset });

  for await (const value of stream) {
    const chunk = value as Buffer;
    let segmentStart = 0;
    for (let index = 0; index < chunk.length; index += 1) {
      if (chunk[index] !== 0x0a) continue;
      const segment = chunk.subarray(segmentStart, index);
      lineBytes += segment.byteLength;
      if (!oversize && lineBytes <= EVENT_BATCH_BYTE_LIMIT) {
        parts.push(segment);
      } else {
        oversize = true;
        parts = [];
      }

      const nextOffset = absolute + index + 1;
      yield {
        startOffset: lineStart,
        nextOffset,
        bytes: lineBytes,
        raw: oversize ? null : Buffer.concat(parts, lineBytes),
      };

      lineStart = nextOffset;
      lineBytes = 0;
      parts = [];
      oversize = false;
      segmentStart = index + 1;
    }

    const trailing = chunk.subarray(segmentStart);
    lineBytes += trailing.byteLength;
    if (!oversize && lineBytes <= EVENT_BATCH_BYTE_LIMIT) {
      parts.push(trailing);
    } else {
      oversize = true;
      parts = [];
    }
    absolute += chunk.byteLength;
  }
}

export interface EventLogChunk {
  generation: number;
  batch: EventBatch;
  body: string;
  startOffset: number;
  /** Byte position after the last included or durably rejected complete line. */
  nextOffset: number;
  rejected: number;
  /** To be stored with `nextOffset`: what stands before it in the log it was read from. */
  digestBefore?: string | undefined;
}

function versionedBatch(
  collectorVersion: string,
  deviceId: string,
  events: SessionEvent[],
): EventBatch {
  return {
    schemaVersion: EVENT_BATCH_SCHEMA_VERSION,
    collectorVersion,
    deviceId,
    events,
  };
}

function serializeBatch(
  collectorVersion: string,
  deviceId: string,
  events: SessionEvent[],
): { batch: EventBatch; body: string } {
  const batch = versionedBatch(collectorVersion, deviceId, events);
  return { batch, body: JSON.stringify(batch) };
}

/**
 * Read one shippable prefix from the durable shipping cursor.
 *
 * Both protocol limits are exact: at most 128 events, and at most 524,288 UTF-8
 * bytes after the versioned batch envelope is serialized. Invalid complete
 * records are fsynced to a content-free rejection checkpoint before `nextOffset`
 * can pass them. A valid record that belongs to the next chunk is not consumed.
 */
export async function readNextEventChunk(options: {
  collectorVersion: string;
  deviceId: string;
}): Promise<EventLogChunk> {
  const generation = await readEventLogGeneration();
  const cursor = await readShippingCursor(generation);
  let handle: FileHandle;
  try {
    handle = await open(eventsLogPath(), "r");
  } catch {
    const empty = serializeBatch(options.collectorVersion, options.deviceId, []);
    return {
      ...empty,
      generation,
      startOffset: cursor.offset,
      nextOffset: cursor.offset,
      rejected: 0,
    };
  }
  try {
    // Held open to the end: if the log is replaced meanwhile, the digest is of the old one,
    // and the next read notices.
    return await readChunkFrom(handle, cursor, options);
  } finally {
    await handle.close();
  }
}

async function readChunkFrom(
  handle: FileHandle,
  cursor: ShippingCursor,
  options: { collectorVersion: string; deviceId: string },
): Promise<EventLogChunk> {
  const { generation } = cursor;
  const { size } = await handle.stat();
  const offset = await offsetInLog(handle, size, cursor.offset, cursor.digestBefore);

  if (offset !== cursor.offset) {
    // A rejection is only recorded for a chunk that begins at the stored cursor. The
    // cursor moves last, so that a crash in between repeats both.
    await forgetRejectionReplay();
    await writeOffset(offset, generation);
  }

  const refusedAt = new Set<number>();
  const refuse = async (record: CompleteLogRecord, reason: LocalEventRejectionReason) => {
    const rejection = {
      generation,
      chunkStartOffset: offset,
      offset: record.startOffset,
      nextOffset: record.nextOffset,
      bytes: record.bytes,
      reason,
    };
    try {
      await journalEventRejection(rejection);
    } catch (error) {
      if (!(error instanceof StaleRejectionReplayError)) throw error;
      // The digest cannot tell a log that was replaced before anything of it was sent.
      // Its refused records can. Without this, delivery stood still for good.
      await dropStaleRejections(rejection, refusedAt);
      await journalEventRejection(rejection);
    }
    refusedAt.add(record.startOffset);
  };

  const events: SessionEvent[] = [];
  let nextOffset = offset;
  let rejected = 0;
  let deviceId = options.deviceId;

  for await (const record of completeLogRecords(offset)) {
    let reason: LocalEventRejectionReason | null = null;
    let event: SessionEvent | null = null;

    if (record.raw === null) {
      reason = "oversize-record";
    } else if (record.raw.byteLength === 0) {
      reason = "empty-record";
    } else {
      let decoded: string;
      try {
        decoded = new TextDecoder("utf-8", { fatal: true }).decode(record.raw);
      } catch {
        decoded = "";
        reason = "invalid-json";
      }
      if (reason === null) {
        try {
          event = parseSessionEvent(JSON.parse(decoded));
          if (event === null) reason = "invalid-event";
        } catch {
          reason = "invalid-json";
        }
      }
    }

    if (reason !== null) {
      await refuse(record, reason);
      rejected += 1;
      nextOffset = record.nextOffset;
      if (rejected >= EVENT_BATCH_EVENT_LIMIT) break;
      continue;
    }

    if (!machineEventMatchesBatchDevice(event!, deviceId)) {
      // The id file was replaced while this row waited. The worker takes a machine row
      // only from the device it names, so the row goes first in a batch of that device.
      if (events.length > 0) break;
      deviceId = (event as MachineLoadEvent | MachineCommandEvent).deviceId;
    }

    const candidate = serializeBatch(options.collectorVersion, deviceId, [
      ...events,
      event!,
    ]);
    if (Buffer.byteLength(candidate.body, "utf8") > EVENT_BATCH_BYTE_LIMIT) {
      if (events.length > 0) break;
      await refuse(record, "oversize-record");
      rejected += 1;
      nextOffset = record.nextOffset;
      if (rejected >= EVENT_BATCH_EVENT_LIMIT) break;
      continue;
    }

    events.push(event!);
    nextOffset = record.nextOffset;
    if (events.length >= EVENT_BATCH_EVENT_LIMIT) break;
  }

  const serialized = serializeBatch(
    options.collectorVersion,
    deviceId,
    events,
  );
  return {
    ...serialized,
    generation,
    startOffset: offset,
    nextOffset,
    rejected,
    digestBefore: await digestBefore(handle, nextOffset),
  };
}

/**
 * Read complete, current-contract events from an arbitrary byte offset for the
 * file-touch attribution ledger. Its cursor is intentionally independent from
 * shipping: a worker outage cannot stall local attribution, and a checkpoint
 * recovery cannot cause network replay.
 */
export async function readEventsFrom(
  offset: number,
  digest?: string,
): Promise<{ events: SessionEvent[]; nextOffset: number; digestBefore?: string }> {
  let handle;
  try {
    handle = await open(eventsLogPath(), "r");
  } catch (error) {
    // A log that is there and cannot be opened is not an empty one. Whoever takes it for
    // that credits the next commits without the edits in it.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { events: [], nextOffset: offset };
  }
  try {
    const stat = await handle.stat();
    offset = await offsetInLog(handle, stat.size, offset, digest);
    if (stat.size <= offset) return { events: [], nextOffset: offset };
    const { buffer, bytesRead } = await handle.read(
      Buffer.alloc(stat.size - offset), 0, stat.size - offset, offset,
    );
    // Up to the last line that is complete. In bytes: decoded, a line that was cut inside a
    // character is longer than it is in the log.
    const consumedBytes = buffer.subarray(0, bytesRead).lastIndexOf(0x0a) + 1;
    const completeLines = buffer.toString("utf8", 0, consumedBytes).split("\n");
    const events: SessionEvent[] = [];
    for (const line of completeLines) {
      if (!line.trim()) continue;
      try {
        const event = parseSessionEvent(JSON.parse(line));
        if (event === null) {
          console.warn("[seorak/collector] attribution ledger skipped an invalid event");
          continue;
        }
        events.push(event);
      } catch {
        console.warn("[seorak/collector] attribution ledger skipped invalid JSON");
      }
    }
    const nextOffset = offset + consumedBytes;
    return { events, nextOffset, digestBefore: await digestBefore(handle, nextOffset) };
  } finally {
    await handle.close();
  }
}
