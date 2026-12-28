/**
 * tail-state.ts: what the passive tailers (Codex, Antigravity, OpenCode) share about the
 * state that each of them keeps per conversation.
 */
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { countsOf, wireModelId } from "./adapters/types.ts";
import { finiteNonNeg, isPlainObject } from "./json-guards.ts";

/** The longest row that a tailer reads. One that is longer is passed over. */
export const READ_WINDOW_CAP_BYTES = 64 * 1024 * 1024;

const LONG_ROW_PART_BYTES = 4 * 1024 * 1024;

/** How much of the end of such a row is its mark. */
const LONG_ROW_MARK_BYTES = 64 * 1024;

/** Where the row ends that begins at `offset` and is longer than a tailer reads, or undefined
 *  while it is still written. Only one part of it is in memory at a time. */
async function endOfLongRow(path: string, offset: number, size: number): Promise<number | undefined> {
  const part = Buffer.alloc(LONG_ROW_PART_BYTES);
  const fd = openSync(path, "r");
  try {
    for (let at = offset + READ_WINDOW_CAP_BYTES; at < size; ) {
      const read = readSync(fd, part, 0, Math.min(part.length, size - at), at);
      if (read === 0) return undefined; // it was cut meanwhile
      const end = part.subarray(0, read).indexOf(0x0a);
      if (end !== -1) return at + end + 1;
      at += read;
      await nextTurn();
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** Put the cursor behind a row that is too long to read, and say so, or leave it while the row
 *  is still written. Whether it moved. */
export async function passLongRow(
  path: string,
  entry: FileCursor & { receipt: unknown },
  size: number,
  who: string,
): Promise<boolean> {
  const end = await endOfLongRow(path, entry.offset, size);
  if (end === undefined) return false;
  const bytes = end - entry.offset;
  console.error(
    `[seorak/collector] ${who} has a row of ${bytes} bytes, which is too long to read; reading on behind it`,
  );
  entry.offset = end;
  const mark = endOf(path, end, LONG_ROW_MARK_BYTES);
  if (mark === undefined) delete entry.mark;
  else entry.mark = mark;
  entry.receipt = null; // it would count a part of the session as all of it
  return true;
}

/**
 * The state a tailer wrote, or undefined when there is none or it is no JSON object. A
 * file that is there but cannot be read right now throws: a tailer that then began anew
 * would never read on in any conversation that is quiet at that moment.
 */
export function readTailState(path: string): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const state: unknown = JSON.parse(text);
    return isPlainObject(state) ? state : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Put `entry` back to exactly what `snapshot` holds, for rows that will be read again.
 * A key that the snapshot does not have is taken away: a count that first appeared in
 * those rows would otherwise be there already when the next tick counts them.
 */
export function rollBack<Entry extends object>(entry: Entry, snapshot: Entry): void {
  for (const key of Object.keys(entry) as (keyof Entry)[]) {
    if (!(key in snapshot)) delete entry[key];
  }
  Object.assign(entry, snapshot);
}

/**
 * A poll comes every 30 s and finds a new row at most that long after it was written, or
 * twice that long when one poll was skipped or could not store what it had read. An older
 * row was read late, by a daemon that was off or behind.
 */
const LIVE_ROW_MS = 60_000;

/** Whether a row dated `at` was only just written, so that what holds now held for it too. */
export function isLiveRow(at: string, nowMs: number): boolean {
  return Math.abs(nowMs - Date.parse(at)) <= LIVE_ROW_MS;
}

/**
 * How long a call without a result is held once its conversation has gone quiet. A
 * command can run for hours and its result still be read; a program that was killed
 * during the call never writes one, and after a day the call is stored without it.
 */
export const HELD_CALL_LIMIT_MS = 24 * 60 * 60 * 1000;

/**
 * The time of a receipt that is stored long after its session was over: an hour after the
 * last activity, when the wait for an end is over at the latest. Dated by the tick, it would
 * count the session on a later day and ring for its edits as news. One that is stored when
 * a held call is let go comes just after, so that it is the newer of the two.
 */
export function lateReceiptAt(lastActivityMs: number, released: boolean): string {
  return new Date(lastActivityMs + 60 * 60_000 + (released ? 1 : 0)).toISOString();
}

/** The last row a tailer read. Rows of one kind can end alike, so all of it counts. */
export interface RowMark {
  bytes: number;
  digest: string;
}

export function markOf(row: Buffer): RowMark {
  return { bytes: row.length, digest: createHash("sha256").update(row).digest("hex").slice(0, 32) };
}

export function readRowMark(raw: unknown): RowMark | undefined {
  if (!isPlainObject(raw) || typeof raw.digest !== "string") return undefined;
  const { bytes, digest } = raw;
  if (typeof bytes !== "number" || !Number.isInteger(bytes)) return undefined;
  return bytes > 0 ? { bytes, digest } : undefined;
}

/** The mark of the `bytes` before `offset`, or undefined where the file is shorter. */
function endOf(path: string, offset: number, bytes: number): RowMark | undefined {
  if (bytes > offset) return undefined;
  const row = Buffer.alloc(bytes);
  const fd = openSync(path, "r");
  try {
    return readSync(fd, row, 0, bytes, offset - bytes) === bytes ? markOf(row) : undefined;
  } finally {
    closeSync(fd);
  }
}

/** Whether the row that ends at `offset` is still the one that was read there. */
function holdsMark(path: string, offset: number, mark: RowMark): boolean {
  return endOf(path, offset, mark.bytes)?.digest === mark.digest;
}

/** Where the marked row ends in a file that was cut, by the place nearest to `offset`. */
function findMark(path: string, offset: number, mark: RowMark): number | undefined {
  const file = readFileSync(path);
  let nearest: number | undefined;
  for (let start = 0, end; (end = file.indexOf(0x0a, start) + 1) > 0; start = end) {
    if (end - start !== mark.bytes) continue;
    if (markOf(file.subarray(start, end)).digest !== mark.digest) continue;
    if (nearest === undefined || Math.abs(end - offset) <= Math.abs(nearest - offset)) nearest = end;
  }
  return nearest;
}

/** The rows a cut file still holds that were read before the cut. */
export interface Reread {
  /** The last row read before the cut, when it is known. */
  mark?: RowMark;
  /** Where that row ends now. Absent when the file holds it no more. */
  until?: number;
  /** The newest time among the rows read before the cut. */
  upTo: string;
}

export function readReread(raw: unknown): Reread | undefined {
  if (!isPlainObject(raw) || typeof raw.upTo !== "string") return undefined;
  if (!Number.isFinite(Date.parse(raw.upTo))) return undefined;
  const mark = readRowMark(raw.mark);
  return {
    upTo: raw.upTo,
    ...(mark !== undefined ? { mark } : {}),
    ...(finiteNonNeg(raw.until) ? { until: raw.until } : {}),
  };
}

/** What a tailer of append-only files keeps of its place in one file. */
export interface FileCursor {
  offset: number;
  /** The row before `offset`. Absent in state that an older build wrote. */
  mark?: RowMark;
  /** How often the file was cut or replaced. It is part of the ids of later rows, which
   *  stand at offsets where other rows stood before. */
  cuts?: number;
  /** Set from a cut until the first row that was not read before it. */
  reread?: Reread;
  inferredEndOffset?: number;
  /** Since when the file is no longer where it was. */
  goneSince?: string;
}

type Check = (value: unknown) => boolean;

const orAbsent = (check: Check): Check => (value) => value === undefined || check(value);
export const isTextOrNull: Check = (value) => value === null || typeof value === "string";
export const isDate: Check = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));

const CURSOR_CHECKS: Record<string, Check> = {
  offset: isPlace,
  sessionId: (value) => value !== "" && isTextOrNull(value),
  startOffset: (value) => value === null || isPlace(value),
  startEmitted: (value) => typeof value === "boolean",
  skip: (value) => typeof value === "boolean",
  tokensByModel: isPlainObject,
  mark: orAbsent((value) => readRowMark(value) !== undefined),
  cuts: orAbsent((value) => isPlace(value) && value !== 0),
  reread: orAbsent(
    (value) =>
      isPlainObject(value) &&
      readReread(value) !== undefined &&
      Object.keys(readReread(value)!).length === Object.keys(value).length,
  ),
  inferredEndOffset: orAbsent(isPlace),
  goneSince: orAbsent(isDate),
  cwd: orAbsent((value) => typeof value === "string"),
  startSha: orAbsent(isTextOrNull),
};

function isPlace(value: unknown): boolean {
  return Number.isInteger(value) && (value as number) >= 0;
}

/**
 * Whether every field of a saved entry is one that a build can have written. The rest of an
 * entry that is not whole cannot be trusted, and a tailer takes it for lost: what the history
 * holds of the transcript tells where to read on. `required` and `optional` are the fields
 * that only one tailer has. A receipt is not looked at, because it is counted again.
 */
export function isWholeEntry(
  raw: Record<string, unknown>,
  required: Record<string, Check>,
  optional: Record<string, Check> = {},
): boolean {
  const hold = (checks: Record<string, Check>): boolean =>
    Object.entries(checks).every(([field, check]) => check(raw[field]));
  if (!hold(CURSOR_CHECKS) || !hold(required)) return false;
  if (!Object.entries(optional).every(([field, check]) => orAbsent(check)(raw[field]))) return false;
  if (raw.skip === true) return true;
  // A stored start had a place and named the session.
  return raw.startEmitted === false || (raw.startOffset !== null && raw.sessionId !== null);
}

/** Whether each count of each model in `tokensByModel` is one. */
export function areCounts(raw: unknown, fields: readonly string[]): boolean {
  return (
    isPlainObject(raw) &&
    Object.values(raw).every(
      (counts) => isPlainObject(counts) && fields.every((field) => finiteNonNeg(counts[field])),
    )
  );
}

/** Whether no build has read a row of this file yet. An emptied file is at 0 as well. */
export function isUnread(saved: Pick<FileCursor, "cuts"> & { offset?: unknown }): boolean {
  return saved.offset === 0 && saved.cuts === undefined;
}

export function readFileCursor(raw: Record<string, unknown>): Omit<FileCursor, "offset"> {
  const mark = readRowMark(raw.mark);
  const reread = readReread(raw.reread);
  const { cuts, inferredEndOffset, goneSince } = raw;
  return {
    ...(mark !== undefined ? { mark } : {}),
    ...(typeof cuts === "number" && Number.isInteger(cuts) && cuts > 0 ? { cuts } : {}),
    ...(reread !== undefined ? { reread } : {}),
    ...(finiteNonNeg(inferredEndOffset) ? { inferredEndOffset } : {}),
    ...(typeof goneSince === "string" && Number.isFinite(Date.parse(goneSince)) ? { goneSince } : {}),
  };
}

/**
 * Start `cursor` over when the file is no longer the one it was read from: shorter than
 * the cursor, or with another row in front of it. The rows that were read are then passed
 * over, and what was written after the cut is read: up to the last row that was read where
 * the file still holds it, and by their time where it does not. Returns whether it did.
 *
 * `newest` is the newest time of any row read, or the present when nobody noted it. A file as
 * long as it was is looked at only when it `isNew` in its place: in the others nothing changed.
 */
export function startOverWhenCut(
  path: string,
  size: number,
  cursor: FileCursor,
  newest: string,
  isNew: boolean,
): boolean {
  const cut =
    size < cursor.offset ||
    ((size > cursor.offset || isNew) &&
      cursor.mark !== undefined &&
      !holdsMark(path, cursor.offset, cursor.mark));
  if (!cut) return false;
  const reread = (cursor.reread ??= {
    upTo: newest,
    ...(cursor.mark !== undefined ? { mark: cursor.mark } : {}),
  });
  const until = reread.mark && findMark(path, reread.until ?? cursor.offset, reread.mark);
  if (until === undefined) delete reread.until;
  else reread.until = until;
  cursor.cuts = (cursor.cuts ?? 0) + 1;
  // An end that was inferred already moves along with the rows that are passed over.
  if (cursor.inferredEndOffset === cursor.offset) cursor.inferredEndOffset = 0;
  else delete cursor.inferredEndOffset;
  cursor.offset = 0;
  delete cursor.mark;
  return true;
}

/** What the state holds of a transcript that stands, or stood, at `path`. */
interface Follower<Entry> {
  path: string;
  entry: Entry;
}

/** Puts `entry` beside the others that follow the same transcript. A sweep asks for them for
 *  every file without an entry of its own: after a lost state that is every old file. */
export function addFollower<Entry>(
  followers: Map<string, Follower<Entry>[]>,
  transcript: string,
  path: string,
  entry: Entry,
): void {
  followers.set(transcript, [...(followers.get(transcript) ?? []), { path, entry }]);
}

/**
 * What the state holds of the transcript that now stands at `path` too, moved there or copied.
 * It knows how far that was read, the calls that wait for a result, and the cuts, which the
 * ids of the later rows count and the file does not show.
 *
 * A transcript that `isGone` from its place stands here now, also when it was cut or written
 * to on the way. Beside one that is still there this is a copy, which can be older: it is known
 * only as far as that one was read, so an uncut one with more than that is asked about instead.
 */
export function carriedOver<Entry extends FileCursor & { skip?: boolean }>(
  followers: readonly Follower<Entry>[],
  path: string,
  size: number,
  isGone: (path: string) => boolean,
): { entry: Entry; movedFrom?: string } | undefined {
  const read = followers
    .filter(({ entry }) => entry.skip !== true)
    .sort((a, b) => b.entry.offset - a.entry.offset);
  const standsHere = ({ entry }: Follower<Entry>): boolean =>
    entry.mark !== undefined && size >= entry.offset && holdsMark(path, entry.offset, entry.mark);
  const gone = read.filter((other) => isGone(other.path));
  const moved = gone.find(standsHere);
  const from =
    moved ??
    gone[0] ??
    read.find((other) => other.entry.cuts !== undefined && standsHere(other)) ??
    read.find((other) => other.entry.offset === size && standsHere(other));
  if (from === undefined) return undefined;
  const entry = structuredClone(from.entry);
  delete entry.goneSince;
  return { entry, ...(moved === undefined ? {} : { movedFrom: moved.path }) };
}

/**
 * The place of a longer transcript that a follower reads and that begins with all of the one
 * at `path`. When the history has every stored row in that one, the rows that are missing here
 * are no sign of a cut, and this one can be read from its first row.
 */
export function longerOne<Entry extends FileCursor & { skip?: boolean }>(
  followers: readonly Follower<Entry>[],
  path: string,
  size: number,
  isGone: (path: string) => boolean,
): string | undefined {
  const end = endOf(path, size, Math.min(size, LONG_ROW_MARK_BYTES));
  return followers.find(
    ({ path: other, entry }) =>
      entry.skip !== true && entry.cuts === undefined && end !== undefined &&
      size <= entry.offset && !isGone(other) && holdsMark(other, size, end),
  )?.path;
}

/** How long the state keeps its place in a transcript that is gone. A disk or a synced folder
 *  comes back, and the transcript would be read again from its first row. */
const GONE_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Whether to keep `entry`, whose file is gone, for a while longer. Not when one of the `others`
 * that are still there has read as far: what is stored from there is not in this entry, and
 * would be stored again if the transcript came back to it. Not when its folder `isWatched` no
 * more. One that was cut is kept until the transcript stands elsewhere, because only the state
 * knows of the cuts.
 */
export function keepsPlace<Entry extends FileCursor & { skip?: boolean; lastActivityAt?: string | null }>(
  entry: Entry,
  nowMs: number,
  { others, standsElsewhere, isWatched }: { others: readonly Entry[]; standsElsewhere: boolean; isWatched: boolean },
): boolean {
  if (entry.skip === true) return false;
  if (others.some((other) => other.skip !== true && hasReadAsFar(other, entry))) return false;
  if (entry.cuts !== undefined && !standsElsewhere) return true;
  if (!isWatched) return false;
  return entry.goneSince === undefined || nowMs - Date.parse(entry.goneSince) < GONE_FOR_MS;
}

function hasReadAsFar<Entry extends FileCursor & { lastActivityAt?: string | null }>(
  one: Entry,
  other: Entry,
): boolean {
  if (Date.parse(one.lastActivityAt ?? "") > Date.parse(other.lastActivityAt ?? "")) return true;
  const moreCuts = (one.cuts ?? 0) - (other.cuts ?? 0);
  return moreCuts > 0 || (moreCuts === 0 && one.offset >= other.offset);
}

/**
 * Whether another transcript of the same session has read further, so that this one is an
 * older copy. A copy found later would otherwise end the session a second time, with the
 * receipt of the part it holds. One that is gone ends nothing.
 */
export function isOlderCopy(
  files: Record<string, FileCursor & { sessionId: string | null; lastActivityAt?: string | null; skip?: boolean }>,
  path: string,
): boolean {
  const entry = files[path]!;
  const newest = Date.parse(entry.lastActivityAt ?? "");
  return Object.entries(files).some(([otherPath, other]) => {
    if (otherPath === path || other.skip || other.goneSince !== undefined) return false;
    if (other.sessionId !== entry.sessionId) return false;
    const otherNewest = Date.parse(other.lastActivityAt ?? "");
    if (otherNewest !== newest) return otherNewest > newest;
    return other.offset > entry.offset || (other.offset === entry.offset && otherPath < path);
  });
}

/** Whether a row of a cut file was read before the cut, so that it is passed over. */
export function passOver(
  cursor: FileCursor,
  row: { offset: number; byteSpan: number },
  rowMs: number | undefined,
): boolean {
  const { reread } = cursor;
  if (reread === undefined) return false;
  const wasRead =
    reread.until !== undefined
      ? row.offset < reread.until
      : rowMs === undefined || rowMs <= Date.parse(reread.upTo);
  if (!wasRead) {
    delete cursor.reread;
    return false;
  }
  if (cursor.inferredEndOffset === row.offset) {
    cursor.inferredEndOffset = row.offset + row.byteSpan;
  }
  return true;
}

/** Stored token counts under names the event schema takes. An older build stored the name
 *  as the agent wrote it; the counts of two names that become equal are added up. */
export function countsByWireModel<Counts extends { [Field in keyof Counts]: number }>(
  raw: unknown,
  fields: readonly (keyof Counts & string)[],
): Record<string, Counts> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, Counts> = {};
  for (const [name, counts] of Object.entries(raw)) {
    const model = wireModelId(name);
    if (model === undefined || !isPlainObject(counts)) continue;
    if (!fields.every((field) => finiteNonNeg(counts[field]))) continue;
    const sum = countsOf(out, model) ?? (Object.fromEntries(fields.map((field) => [field, 0])) as Counts);
    out[model] = sum;
    for (const field of fields) (sum[field] as number) += counts[field] as number;
  }
  return out;
}

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

/** Whether another program has a database for itself, which passes. */
export function isLocked(error: unknown): boolean {
  const code = (error as { errcode?: unknown }).errcode;
  if (typeof code !== "number") return false;
  // The low byte is the error itself, the rest says more about it.
  return (code & 0xff) === SQLITE_BUSY || (code & 0xff) === SQLITE_LOCKED;
}
