/**
 * captured-sessions.ts: what the history still knows when a passive tailer (Codex,
 * Antigravity, OpenCode) has lost the state file that says how far it had read.
 */
import { createReadStream } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { openLocalHistory } from "./local-store/schema.ts";
import { isDisplayableLocalSession } from "./local-store/types.ts";
import { READ_WINDOW_CAP_BYTES } from "./tail-state.ts";

/** By state file: the sessions in the history when the state was last found or begun anew,
 *  each with the time of its last event. */
const capturedBefore = new Map<string, Map<string, number>>();

/** The sessions of `agent` in the history, whatever the state file still knows of them. Read
 *  once, and again after `forgetCapturedSessions`, which a tailer calls when it begins anew.
 *  With `startId`, only those whose start is stored under the id that it would get again:
 *  after a loss of `repo-salt` too, every row of the others would be stored a second time. */
export function capturedSessions(
  statePath: string,
  directory: string,
  agent: string,
  startId?: (sessionId: string) => string,
): Map<string, number> {
  let captured = capturedBefore.get(statePath);
  if (captured === undefined) {
    captured = readCapturedSessions(directory, agent);
    if (startId !== undefined) {
      const stored = storedEventIds(directory, [...captured.keys()].map(startId));
      captured = new Map([...captured].filter(([sessionId]) => stored.has(startId(sessionId))));
    }
    capturedBefore.set(statePath, captured);
  }
  return captured;
}

export function forgetCapturedSessions(statePath: string): void {
  capturedBefore.delete(statePath);
}

/** A last row without an event, or a file system with coarse times, is no news. */
const NEWS_MS = 60_000;

/** Whether a transcript was written to after the last event that the history holds of it. An
 *  ended session has its receipt from after its last row, so this one was not read to its end. */
export function wentOnSince(lastEventMs: number | undefined, mtimeMs: number): boolean {
  return lastEventMs !== undefined && mtimeMs > lastEventMs + NEWS_MS;
}

function readCapturedSessions(directory: string, agent: string): Map<string, number> {
  const history = openLocalHistory(directory);
  try {
    const rows = history
      .prepare("SELECT session_id, last_event_at FROM local_session WHERE agent = ?")
      .all(agent) as { session_id: string; last_event_at: string }[];
    return new Map(rows.map((row) => [row.session_id, Date.parse(row.last_event_at)]));
  } finally {
    history.close();
  }
}

/** Which of these event ids the history holds. */
export function storedEventIds(directory: string, ids: readonly string[]): Set<string> {
  const lookup = new StoredEvents(directory);
  try {
    return new Set(ids.filter((id) => lookup.has(id)));
  } finally {
    lookup.close();
  }
}

/** The repository a stored session began in, null for one that is not stored. Throws when the
 *  history cannot be read. */
export function storedRepoOf(directory: string, sessionId: string): { repoId: string; repoLabel: string } | null {
  const history = openLocalHistory(directory);
  try {
    const row = history
      .prepare("SELECT repo_id AS repoId, repo_label AS repoLabel FROM local_session WHERE session_id = ?")
      .get(sessionId) as { repoId: string; repoLabel: string } | undefined;
    return row !== undefined && isDisplayableLocalSession(row.repoId) ? { ...row } : null;
  } finally {
    history.close();
  }
}

/** Asks the history for one event at a time. It is opened with the first question. */
export class StoredEvents {
  readonly #directory: string;
  #history: ReturnType<typeof openLocalHistory> | undefined;

  constructor(directory: string) {
    this.#directory = directory;
  }

  has(id: string): boolean {
    this.#history ??= openLocalHistory(this.#directory);
    return this.#history.prepare("SELECT 1 FROM local_event WHERE event_id = ?").get(id) !== undefined;
  }

  close(): void {
    this.#history?.close();
    this.#history = undefined;
  }
}

/** The events a tailer makes of one row, whose ids hold where that row begins. */
const ROW_KINDS = ["session.prompt", "session.compact", "session.tokens", "tool.call"];

/** The ids that the events of the row at `offset` have in a file that was never cut, and
 *  the times they can have: that of the row, or of the start of what it ends. */
export type RowIds = (path: string, offset: number, text: string) => { times: number[]; ids: string[] };

/**
 * Whether the transcript at `path` can be read again from its first row: every stored row
 * still stands where it stood. Then the number of stored rows that others were written over
 * is returned, and otherwise null. In a file that was cut or replaced the rows get other ids
 * and would be stored twice, or new rows get ids that are taken and would not be stored.
 *
 * Another time under the id of a stored row is a sign of a cut only when the stored time
 * is that of another row, which then moved. Otherwise the ids agree, and giving up would
 * lose every later row for at most the few that were written over.
 *
 * A session can have other transcripts, `siblings`. A stored row that is in none of them can
 * be from one that was deleted, when the history knows of more than this one. It then only
 * tells of a cut when a row of its time stands in this file.
 *
 * `signal` ends the search in the middle of a file. The answer then means nothing.
 */
export async function rowsWrittenOver(
  directory: string,
  sessionId: string,
  path: string,
  siblings: readonly string[],
  rowIds: RowIds,
  signal?: AbortSignal,
): Promise<number | null> {
  const { missing, starts } = readStoredRows(directory, sessionId);
  const ownTimes = new Set<number>();
  const elsewhere: number[] = [];
  for await (const { offset, text } of rowsOf(path, signal)) {
    const { times, ids } = rowIds(path, offset, text);
    for (const time of times) ownTimes.add(time);
    for (const id of ids) {
      const storedMs = missing.get(id);
      if (storedMs === undefined) continue;
      if (times.length > 0 && !times.includes(storedMs)) elsewhere.push(storedMs);
      missing.delete(id);
    }
  }
  if (elsewhere.some((storedMs) => ownTimes.has(storedMs))) return null;
  if (missing.size === 0) return elsewhere.length;
  if (starts < 2) return null;
  for (const sibling of siblings) {
    for await (const { offset, text } of rowsOf(sibling, signal)) {
      const { times, ids } = rowIds(sibling, offset, text);
      for (const id of ids) if (times.includes(missing.get(id) ?? Number.NaN)) missing.delete(id);
    }
  }
  return [...missing.values()].some((storedMs) => ownTimes.has(storedMs)) ? null : elsewhere.length;
}

/** The time of each stored row of a session by the id of its event, and how many transcripts
 *  the session began in. */
function readStoredRows(
  directory: string,
  sessionId: string,
): { missing: Map<string, number>; starts: number } {
  const history = openLocalHistory(directory);
  try {
    const rows = history
      .prepare("SELECT event_id, kind, at FROM local_event WHERE session_id = ?")
      .all(sessionId) as { event_id: string; kind: string; at: string }[];
    return {
      missing: new Map(
        rows
          .filter((row) => ROW_KINDS.includes(row.kind))
          .map((row) => [row.event_id, Date.parse(row.at)]),
      ),
      starts: rows.filter((row) => row.kind === "session.start").length,
    };
  } finally {
    history.close();
  }
}

/** Rows between two turns, in which the daemon answers others. */
const ROWS_PER_TURN = 500;

/** The finished rows of a file, without those that are too long for a tailer. */
async function* rowsOf(path: string, signal?: AbortSignal): AsyncGenerator<{ offset: number; text: string }> {
  let offset = 0;
  let begun: Buffer[] = [];
  let begunBytes = 0;
  let rows = 0;
  for await (const part of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    if (signal?.aborted) return;
    const chunk = part as Buffer;
    let start = 0;
    for (let end; (end = chunk.indexOf(0x0a, start) + 1) > 0; start = end) {
      const bytes = begunBytes + end - start;
      if (bytes <= READ_WINDOW_CAP_BYTES) {
        const row = Buffer.concat([...begun, chunk.subarray(start, end)]);
        yield { offset, text: row.toString("utf8") };
      }
      begun = [];
      begunBytes = 0;
      offset += bytes;
      rows += 1;
      if (rows % ROWS_PER_TURN === 0) await nextTurn();
    }
    if (start < chunk.length) {
      begunBytes += chunk.length - start;
      if (begunBytes > READ_WINDOW_CAP_BYTES) begun = [];
      else begun.push(chunk.subarray(start));
    }
  }
}
