/**
 * open-work.ts -- Which work of a session no receipt has closed yet, asked of the recorded
 * history. The diff of a session begins where that work began.
 */
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { RunVerificationReceipt, SessionIntegrityEvent } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { isOfStart, isWordOfReceipt, type RecordedSessionStart } from "./git.ts";
import { openLocalHistory } from "./local-store/schema.ts";
import { localHistoryDatabasePath } from "./paths.ts";
import { EDIT_TOOL_NAME_LIST, hasHygieneWarning } from "./receipt-facts.ts";

/**
 * Whether the diff of a session begins anew after this receipt: somebody read it, and it showed
 * no shortcut. A shell can change a file too, so a run without an edit call is no exception.
 * Thrash is left out, because the calls tell it and no later diff can end it.
 */
export function closesDiff({ hygiene }: Pick<RunVerificationReceipt, "hygiene">): boolean {
  return hygiene.diffInspected && !hasHygieneWarning({ ...hygiene, editThrashFiles: 0 });
}

/** The receipts of a session, the newest first. */
export function receiptsIn(
  db: DatabaseSync,
  sessionId: string,
): Array<{ seq: number; event: SessionIntegrityEvent }> {
  // The list repeats the condition of idx_local_event_session_kind_at. Without it, or without
  // the plus, SQLite walks every row of a long run.
  const rows = db
    .prepare(
      `SELECT local_seq AS seq, payload_json FROM local_event
        WHERE session_id = ? AND kind = 'session.integrity'
          AND kind IN ('session.delta', 'session.end', 'session.integrity', 'session.linesurvival')
        ORDER BY +local_seq DESC`,
    )
    .all(sessionId) as Array<{ seq: number; payload_json: string }>;
  return rows.flatMap(({ seq, payload_json }) => {
    const event = parseSessionEvent(JSON.parse(payload_json));
    return event?.kind === "session.integrity" ? [{ seq, event }] : [];
  });
}

/** Whether an end outside any repository stored the newest receipt. It names the repository of the
 *  start, reads no diff and leaves the start as it was, so nobody has a word on the diff that is
 *  open there. */
export function hasEndedOutside(
  db: DatabaseSync,
  sessionId: string,
  recorded: RecordedSessionStart | null,
): boolean {
  const [newest] = receiptsIn(db, sessionId);
  if (newest === undefined || recorded === null || newest.event.receipt.hygiene.diffInspected) return false;
  if (isWordOfReceipt(recorded, newest.event.eventId)) return false;
  return isOfStart(recorded) || Boolean(recorded.hasMoved && newest.seq <= (recorded.storedThrough ?? 0));
}

/** What a session did in one repository that the next diff has to hold. */
export interface OpenWork {
  /** The newest row of the session, which places a record of its start among its receipts. */
  storedThrough: number;
  /** When the session first did something, in whichever repository. */
  firstAt: string | null;
  /** When the session last did something before its newest start. */
  lastAt: string | null;
  /** The event id of the newest receipt, in whichever repository. */
  lastReceipt: string | null;
  /** The receipts that close a diff, in whichever repository. */
  closings: { seq: number; repoId: string }[];
  /** The last receipt that closes a diff there. */
  closed: { seq: number; at: string } | null;
  /** The first start, prompt or call after it. */
  begunAt: string | null;
  /** The newest start begins it, and nothing came after that. */
  isJustBegun: boolean;
  beginsWithCall: boolean;
  hasEdits: boolean;
}

/**
 * The rows that are of another repository alone. Prompts and calls name none, and an agent
 * changes its folder without a start, so only a start and the first receipt after it that both
 * name the other one tell. Nor does a folder that is no repository, where no end stores a
 * delta. A diff that begins too early asks too much, one too late hides work.
 */
function stretchesElsewhere(
  db: DatabaseSync,
  sessionId: string,
  repoId: string,
  receipts: ReturnType<typeof receiptsIn>,
): { from: number; until: number }[] {
  const starts = db
    .prepare(
      `SELECT local_seq AS seq, json_extract(payload_json, '$.repoId') AS repoId
         FROM local_event WHERE session_id = ? AND kind = 'session.start'`,
    )
    .all(sessionId) as { seq: number; repoId: string | null }[];
  const marks = [
    ...starts.map((start) => ({ ...start, isStart: true })),
    ...receipts.map(({ seq, event }) => ({ seq, repoId: event.repoId, isStart: false })),
  ].sort((one, other) => one.seq - other.seq);
  const deltas = db
    .prepare(
      `SELECT DISTINCT json_extract(payload_json, '$.repoId') AS repoId FROM local_event
        WHERE session_id = ? AND kind = 'session.delta'
          AND kind IN ('session.delta', 'session.end', 'session.integrity', 'session.linesurvival')`,
    )
    .all(sessionId) as { repoId: string | null }[];
  const repositories = new Set(deltas.map((delta) => delta.repoId));
  const stretches: { from: number; until: number }[] = [];
  let startedIn: string | null = null;
  for (const [index, mark] of marks.entries()) {
    if (mark.isStart) startedIn = mark.repoId;
    const receipt = marks.slice(index + 1).find(({ isStart }) => !isStart);
    const until = marks[index + 1]?.seq;
    const isElsewhere = startedIn !== null && startedIn !== repoId && startedIn === receipt?.repoId;
    if (until !== undefined && isElsewhere && repositories.has(startedIn)) {
      stretches.push({ from: mark.seq, until });
    }
  }
  return stretches;
}

/**
 * The work since the last receipt that closes a diff in this repository. A compaction stores a
 * start too, and begins nothing. Without `repoId` every row counts.
 */
export function openWorkOf(db: DatabaseSync, sessionId: string, repoId: string | null): OpenWork {
  const receipts = receiptsIn(db, sessionId);
  const closing = receipts.filter(({ event }) => closesDiff(event.receipt));
  const closings = closing.map(({ seq, event }) => ({ seq, repoId: event.repoId }));
  const closed = closing.filter(({ event }) => repoId === null || event.repoId === repoId);
  const newest = db.prepare("SELECT MAX(local_seq) AS seq FROM local_event WHERE session_id = ?");
  const storedThrough = (newest.get(sessionId) as { seq: number | null }).seq ?? 0;
  const last = db
    .prepare(
      `SELECT at FROM local_event
        WHERE session_id = ?1
          AND kind IN ('session.start', 'session.prompt', 'tool.call', 'session.turn', 'session.end')
          AND local_seq < (SELECT MAX(local_seq) FROM local_event
                            WHERE session_id = ?1 AND kind = 'session.start')
        ORDER BY local_seq DESC LIMIT 1`,
    )
    .get(sessionId) as { at: string } | undefined;
  const lastAt = last?.at ?? null;
  const lastReceipt = receipts[0]?.event.eventId ?? null;
  const first = db.prepare(
    `SELECT at FROM local_event WHERE session_id = ? AND kind IN ('session.start', 'session.prompt', 'tool.call')
      ORDER BY local_seq LIMIT 1`,
  );
  const firstAt = (first.get(sessionId) as { at: string } | undefined)?.at ?? null;
  const elsewhere = repoId === null ? [] : stretchesElsewhere(db, sessionId, repoId, receipts);
  const next = db.prepare(
    `SELECT local_seq AS seq, at, kind FROM local_event
      WHERE session_id = ? AND local_seq > ?
        AND kind IN ('session.start', 'session.prompt', 'tool.call')
      ORDER BY local_seq LIMIT 1`,
  );
  const edit = db.prepare(
    `SELECT local_seq AS seq, at, kind FROM local_event
      WHERE session_id = ? AND local_seq > ? AND kind = 'tool.call'
        AND json_extract(payload_json, '$.toolName') IN (${EDIT_TOOL_NAME_LIST.map((name) => `'${name}'`).join(", ")})
        AND json_extract(payload_json, '$.errored') IS NOT 1
      ORDER BY local_seq LIMIT 1`,
  );
  type Row = { seq: number; at: string; kind: string };
  const firstHere = (rows: typeof next, after: number): Row | undefined => {
    const row = rows.get(sessionId, after) as Row | undefined;
    const stretch = row && elsewhere.find(({ from, until }) => row.seq >= from && row.seq < until);
    return stretch ? firstHere(rows, stretch.until - 1) : row;
  };
  for (const [index, seq] of [...closed.map((row) => row.seq), 0].entries()) {
    const begun = firstHere(next, seq);
    if (begun === undefined) continue;
    return {
      storedThrough,
      firstAt,
      lastAt,
      lastReceipt,
      closings,
      closed: closed[index] ? { seq: closed[index].seq, at: closed[index].event.at } : null,
      begunAt: begun.at,
      isJustBegun: begun.kind === "session.start" && next.get(sessionId, begun.seq) === undefined,
      beginsWithCall: begun.kind === "tool.call",
      hasEdits: firstHere(edit, begun.seq - 1) !== undefined,
    };
  }
  const begun = { begunAt: null, isJustBegun: false, beginsWithCall: false, hasEdits: false };
  return { storedThrough, firstAt, lastAt, lastReceipt, closings, closed: null, ...begun };
}

/** The work that no receipt has closed yet. null where nothing is recorded. */
export function openWorkOnRecord(sessionId: string, repoId: string | null): OpenWork | null {
  if (!existsSync(localHistoryDatabasePath())) return null;
  const db = openLocalHistory();
  try {
    return openWorkOf(db, sessionId, repoId);
  } finally {
    db.close();
  }
}
