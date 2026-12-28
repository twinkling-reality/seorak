/**
 * run-rows.ts -- One session's stored rows, streamed for the receipt and the rescue
 * detector. A long run holds hundreds of thousands of reads and searches that neither of
 * them looks at, so SQLite drops those before a row is copied out, and no caller holds
 * more than the row it is on.
 */
import type { DatabaseSync } from "node:sqlite";
import type { SessionEvent, SessionHygieneFacts } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import type { RecordedSessionStart } from "../git.ts";
import { EVENT_TIME_SQL } from "../local-store/event-time.ts";
import { receiptsIn } from "../open-work.ts";
import { EDIT_TOOL_NAME_LIST } from "../receipt-facts.ts";
import { isReceiptOfElsewhere } from "./receipt-in-folder.ts";

/**
 * SQL for a stored call that can count toward a receipt: an edit, applied or not, or a
 * check, or one that leaves a check without a result. `isEvidence` decides on what this lets
 * through.
 */
export const COUNTED_CALL_SQL = `(
  json_extract(payload_json, '$.toolName') IN (${EDIT_TOOL_NAME_LIST.map((name) => `'${name}'`).join(", ")})
  OR json_extract(payload_json, '$.verificationKind') IS NOT NULL
  OR json_extract(payload_json, '$.unresolvedKinds') IS NOT NULL
)`;

/**
 * One such payload as the event it is, or null. The store takes a call only once the
 * event schema has, so calls are not checked again: over a long run that costs a third
 * of a second, which a hook that ends a session may not have.
 */
export function storedEventOf(payload: unknown): SessionEvent | null {
  const isCall = (payload as { kind?: unknown } | null)?.kind === "tool.call";
  return isCall ? (payload as SessionEvent) : parseSessionEvent(payload);
}

/**
 * The payloads of a session's rows of these kinds, in the order they were stored. Of its
 * calls only the edits, the checks, those that leave a check open, and the undos are read.
 */
export function* runPayloadsIn(
  db: DatabaseSync,
  sessionId: string,
  kinds: readonly string[],
): Generator<unknown> {
  const rows = db.prepare(
    `SELECT payload_json FROM local_event
      WHERE session_id = ?
        AND (
          kind IN (${kinds.map(() => "?").join(", ")})
          OR (
            kind = 'tool.call'
            AND (
              ${COUNTED_CALL_SQL}
              OR json_extract(payload_json, '$.undoKind') IS NOT NULL
            )
          )
        )
      ORDER BY local_seq`,
  ) as unknown as { iterate(...values: string[]): Iterable<{ payload_json: string }> };
  for (const row of rows.iterate(sessionId, ...kinds)) {
    yield JSON.parse(row.payload_json);
  }
}

/** The hygiene of the session's newest receipt, unless a call came after it or it says nothing
 *  of `repoId`, the repository of this end at `cwd`. */
export function hygieneOnRecord(
  db: DatabaseSync,
  sessionId: string,
  recorded: RecordedSessionStart | null,
  { repoId, cwd }: { repoId: string | null; cwd: string },
): SessionHygieneFacts | undefined {
  const [newest] = receiptsIn(db, sessionId);
  const asked = repoId === null ? null : { repoId, cwd };
  if (newest === undefined || isReceiptOfElsewhere(db, sessionId, recorded, asked)) return undefined;
  // Later in the order of storing or by the time, because a clock can step back.
  const later = db
    .prepare(
      `SELECT 1 FROM local_event
        WHERE session_id = ?1 AND kind IN ('session.integrity', 'tool.call')
          AND (
            local_seq > ?2
            OR ${EVENT_TIME_SQL} > (SELECT ${EVENT_TIME_SQL} FROM local_event WHERE local_seq = ?2)
          )
        LIMIT 1`,
    )
    .get(sessionId, newest.seq);
  return later === undefined ? newest.event.receipt.hygiene : undefined;
}
