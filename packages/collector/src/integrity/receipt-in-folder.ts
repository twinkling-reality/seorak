/**
 * integrity/receipt-in-folder.ts -- Whether the newest receipt of a session answers for the folder
 * that is asked about, and whether the work that was left open there is still in it. Only an end
 * and `seorak verify` ask, so no other hook loads it.
 */
import type { DatabaseSync } from "node:sqlite";
import type { SessionIntegrityEvent } from "@seorak/types";
import { GIT_WAS_SILENT, hasKeptWork, isOfStart, isWordOfReceipt, type RecordedSessionStart } from "../git.ts";
import { receiptsIn } from "../open-work.ts";

/** Whether git may be able to read by now, in the checkout of the run at `cwd`, a diff that this
 *  receipt does not hold. One that was `empty` was read, and what changed since is not the run's.
 *  Nobody finds the work there once it has gone, as to another branch or into a stash. An
 *  inferred end comes half an hour after the run, when the folder can hold other work, so only a
 *  git that was silent is asked again. Its word names no receipt. */
function canBeReadSince(
  db: DatabaseSync,
  { seq, event }: { seq: number; event: SessionIntegrityEvent },
  recorded: RecordedSessionStart | null,
  cwd: string,
): boolean {
  if (event.receipt.hygiene.diffInspected || recorded === null) return false;
  const isInferred = Boolean(recorded.diffUnread && !recorded.receiptId);
  if (isInferred && recorded.diffUnread !== GIT_WAS_SILENT) return false;
  if (isWordOfReceipt(recorded, event.eventId) && recorded.diffUnread === "empty") return false;
  // An end that git kept waiting is stored late, and somebody can have gone on meanwhile.
  const lastCall = db
    .prepare(
      `SELECT at FROM local_event WHERE session_id = ? AND kind = 'tool.call' AND local_seq < ?
        ORDER BY local_seq DESC LIMIT 1`,
    )
    .get(event.sessionId, seq) as { at: string } | undefined;
  return hasKeptWork(cwd, Date.parse(lastCall?.at ?? event.at));
}

/** Whether the session was started in another repository or checkout after the end that made its
 *  newest receipt, or that end was not in the repository where the answer is asked for, or could
 *  not read the diff there. Only the record of the start knows the checkout. */
export function isReceiptOfElsewhere(
  db: DatabaseSync,
  sessionId: string,
  recorded: RecordedSessionStart | null,
  asked: { repoId: string; cwd: string } | null = null,
): boolean {
  const [newest] = receiptsIn(db, sessionId);
  if (newest === undefined) return false;
  if (recorded?.hasMoved && newest.seq <= (recorded.storedThrough ?? 0)) {
    // A repeated end keeps this too. Where no diff was read, the work can have gone since.
    const canHaveGone = !isOfStart(recorded) && !newest.event.receipt.hygiene.diffInspected;
    if (asked === null || !canHaveGone) return true;
  }
  if (asked !== null) {
    // An agent changes its folder without a start.
    if (newest.event.repoId !== asked.repoId) return true;
    if (canBeReadSince(db, newest, recorded, asked.cwd)) return true;
  }
  const start = db
    .prepare(
      `SELECT json_extract(payload_json, '$.repoId') AS repoId FROM local_event
        WHERE session_id = ? AND kind = 'session.start' AND local_seq > ?
        ORDER BY local_seq DESC LIMIT 1`,
    )
    .get(sessionId, newest.seq) as { repoId: string } | undefined;
  return start !== undefined && start.repoId !== newest.event.repoId;
}
