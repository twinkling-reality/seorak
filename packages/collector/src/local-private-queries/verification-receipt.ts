/** The verification receipt of one run, from the rows a credential reaches. */
import {
  SESSION_OUTCOME_MAX_ROWS,
  type RunVerificationReceipt,
  type VerificationCheckKind,
} from "@seorak/types";
import { checksWithoutResult, hasPassingCheck, openFailuresBehind } from "../integrity/receipt.ts";
import type { LocalIntegrationReadScope } from "../local-integration-store.ts";
import { LocalSessionOutcomeTooLargeError } from "../local-projection.ts";
import {
  completeStoredReceipt,
  deriveRunVerificationReceiptFromToolCalls,
  foldRunVerificationRows,
  type RunVerificationRow,
} from "../local-readings/verification.ts";
import type { LocalSessionRow } from "../local-store.ts";
import { EVENT_TIME_SQL, WITHIN_DATES_SQL } from "../local-store/event-time.ts";
import type { LocalDatabase } from "./shared.ts";

export function readVerificationReceiptOn(
  database: LocalDatabase,
  { sessionId, agent }: Pick<LocalSessionRow, "sessionId" | "agent">,
  boundary: LocalIntegrationReadScope,
  nowMs: number,
): {
  receipt: RunVerificationReceipt;
  passOnRecord: boolean;
  openFailures: VerificationCheckKind[];
  unknownChecks: VerificationCheckKind[];
} {
  // A call stored late can be dated before its session row, and a receipt after it, so
  // the row's own times bound nothing here. The dates a credential is cut to bound both.
  const reached = `session_id = ?
            AND (kind = 'tool.call' OR (kind = 'session.integrity' AND ${EVENT_TIME_SQL} <= ?))
            AND ${WITHIN_DATES_SQL}`;
  const values = [
    sessionId,
    new Date(nowMs).toISOString(),
    boundary.confidentialSince,
    boundary.confidentialUntil,
    SESSION_OUTCOME_MAX_ROWS + 1,
  ];
  // Counted first, because the rows are sorted, payloads and all, before a limit applies.
  const { count } = database
    .prepare(
      `SELECT COUNT(*) AS count FROM (SELECT 1 FROM local_event WHERE ${reached} LIMIT ?)`,
    )
    .get(...values) as { count: number };
  if (count > SESSION_OUTCOME_MAX_ROWS) {
    throw new LocalSessionOutcomeTooLargeError(count, SESSION_OUTCOME_MAX_ROWS);
  }
  const rows = database
    .prepare(
      `SELECT kind, at, local_seq AS seq, payload_json FROM local_event
          WHERE ${reached}
          ORDER BY ${EVENT_TIME_SQL}, local_seq
          LIMIT ?`,
    )
    .all(...values) as unknown as RunVerificationRow[];
  const { toolCalls, currentReceipt, failedSince, passInReceipt } = foldRunVerificationRows(rows);
  const receipt =
    currentReceipt === null
      ? deriveRunVerificationReceiptFromToolCalls(toolCalls, agent)
      : completeStoredReceipt(currentReceipt, toolCalls, agent, failedSince);
  return {
    receipt,
    passOnRecord: passInReceipt || hasPassingCheck(receipt),
    openFailures: openFailuresBehind(receipt, toolCalls),
    unknownChecks: checksWithoutResult(toolCalls),
  };
}
