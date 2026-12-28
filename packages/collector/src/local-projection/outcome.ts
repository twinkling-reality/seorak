/**
 * Per-session outcome projection over local SQLite event history.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  canRateToolOutcomes,
  type LineSurvivalCommit,
  type LineSurvivalFate,
  type SessionEndReason,
  type SessionEvent,
  type SessionOutcome,
} from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { isCheckWithoutResult } from "../integrity/receipt.ts";
import { commitsLandedIn, commitsReportedBefore } from "../landed-commits.ts";
import { DISPLAYABLE_SESSION_SQL } from "../local-store.ts";
import { EVENT_TIME_SQL, WITHIN_DATES_SQL, storedTime, type EvidenceDates } from "../local-store/event-time.ts";
import {
  collapseSurvivalBySession,
  isNewerSurvivalEntry,
  recordSurvival,
  survivalAcc,
} from "./accumulators.ts";
import { SURVIVAL_COMMIT_FLOOR } from "./overview-rollups.ts";
import { sessionMetaReader, streamEvents } from "./shared.ts";
import { NO_USAGE_SHOWN } from "../usage-counting.ts";


/* -------------------------------------------------------------------------- */
/* Session outcome                                                             */
/* -------------------------------------------------------------------------- */

const OUTCOME_KIND_PREDICATE =
  "kind IN ('session.delta', 'session.linesurvival', 'tool.call', 'session.end')";

const OUTCOME_EVENT_SQL = `
  SELECT payload_json FROM local_event
   WHERE session_id = ?
     AND ${OUTCOME_KIND_PREDICATE}
   ORDER BY ${EVENT_TIME_SQL}, local_seq
`;

/**
 * Refusal of an oversized per-session outcome, thrown rather than returned so it
 * cannot be confused with `null`, which already means "no such session here".
 *
 * It carries the two numbers the shared `SessionOutcomeRefusal` wire shape needs,
 * so the plane answers a routable caller exactly what the hosted plane answers
 * and no client learns a second refusal dialect.
 */
export class LocalSessionOutcomeTooLargeError extends Error {
  // Assigned in the body rather than declared as constructor PARAMETER
  // PROPERTIES. The collector is executed by `node --experimental-strip-types`,
  // which erases annotations without evaluating them and rejects the parameter
  // property form outright  -  and neither `tsc --noEmit` nor vitest would catch
  // it, because both transpile. `EventLogLockTimeoutError` is the same shape for
  // the same reason.
  readonly projectedRows: number;
  readonly rowBudget: number;

  constructor(projectedRows: number, rowBudget: number) {
    super(
      `session outcome projects ${projectedRows} event rows, over the ${rowBudget} row budget`,
    );
    this.name = "LocalSessionOutcomeTooLargeError";
    this.projectedRows = projectedRows;
    this.rowBudget = rowBudget;
  }
}

/**
 * The content-safe per-session outcome, derived from this machine's own rows.
 *
 * Every leg is locally captured: `session.delta` comes from the collector's own
 * hook, `session.linesurvival` from the daemon's maturation sweep, and the error
 * legs from the session's `tool.call` stream. So this is a real local answer,
 * not a worker derivation reimplemented on a guess  -  which is why the plane can
 * declare `sessionOutcome` rather than serving 501.
 *
 * Every honest-null gate the shared contract documents is kept:
 *   - `commitsLanded` null when no delta row could determine it, never a 0 that
 *     would read as "shipped nothing";
 *   - `uncommitted` null until a delta row accrues;
 *   - `lineSurvival` null until the maturation sweep has emitted a row (the
 *     "outcome pending" state), and its `rate` null below the commit floor, on
 *     an unrated fate, or with nothing authored;
 *   - `errorCount` null unless EVERY counted `tool.call` carries the boolean
 *     `errored` flag, because a measured false beside an unknown is not zero. A
 *     check without a result is not counted, see `readSessionErrors` in the worker;
 *   - `endReason` null while the session is running or ended without a reason.
 *     Codex, which writes no end record at all, reads null here forever.
 *
 * THE ROW BUDGET IS PER CALLER, NOT PER PLANE, and `rowBudget` defaults to null
 * because the caller who does not pass one is the loopback plane.
 *
 * That default used to be the whole argument: this reads a local file the user
 * already owns, one row at a time, so there is nothing to protect and a refusal
 * would only withhold their own history. Every word of that depends on the
 * caller being the person at the keyboard, which loopback binding guarantees
 * positionally and a routable socket does not. On the self-hosted binding the
 * caller is whoever holds the credential, over a network, and the cost of an
 * unbounded per-session scan lands on the machine that owns every session while
 * the response stays a fixed handful of counts. That is work amplification, and
 * it is the shape the hosted route already refuses on purpose.
 *
 * So the budget exists exactly where the premise for skipping it does not hold.
 * The loopback path is unchanged and spends no extra query; a routable caller
 * gets the hosted refusal, in the hosted wire shape.
 *
 * Returns null for a session this plane will not show, which the route answers
 * as 404  -  the same answer the worker's own displayability gate gives.
 */

export function buildLocalSessionOutcomeOnDatabase(
  database: DatabaseSync,
  sessionId: string,
  options: {
    nowMs?: number;
    rowBudget?: number | null;
    dates?: EvidenceDates;
  } = {},
): SessionOutcome | null {
  const nowMs = options.nowMs ?? Date.now();
  const rowBudget = options.rowBudget ?? null;
  const row = database
    .prepare(
      `SELECT session_id FROM local_session
        WHERE session_id = ? AND ${DISPLAYABLE_SESSION_SQL}`,
    )
    .get(sessionId) as Record<string, unknown> | undefined;
  if (row === undefined) return null;

  // Integration reads pin the globally AUTOINCREMENT local_seq once. The
  // bounded preflight and LIMIT + 1 payload read therefore see one append set,
  // even when this primitive is called without the outer query transaction.
  const highWater = rowBudget === null
    ? null
    : Number(
        (
          database
            .prepare(
              "SELECT COALESCE(MAX(local_seq), 0) AS high_water FROM local_event",
            )
            .get() as { high_water?: unknown } | undefined
        )?.high_water ?? 0,
      );
  const dates = options.dates;
  const boundedPredicate = dates === undefined
    ? OUTCOME_KIND_PREDICATE
    : `${OUTCOME_KIND_PREDICATE} AND ${WITHIN_DATES_SQL}`;
  const dateValues = dates === undefined
    ? []
    : [dates.since, dates.until];
  if (rowBudget !== null) {
    const counted = database
      .prepare(
        `SELECT COUNT(*) AS outcome_rows FROM (
           SELECT 1 FROM local_event
            WHERE session_id = ?
              AND local_seq <= ?
              AND ${boundedPredicate}
            LIMIT ?
         )`,
      )
      .get(sessionId, highWater, ...dateValues, rowBudget + 1) as
      { outcome_rows?: unknown } | undefined;
    const projectedRows = Number(counted?.outcome_rows ?? 0);
    if (projectedRows > rowBudget) {
      throw new LocalSessionOutcomeTooLargeError(projectedRows, rowBudget);
    }
  }

  // One delta for each time the session ended. The commits are those of all of them,
  // and what is uncommitted is a state, so the latest one says it.
  const deltas: Extract<SessionEvent, { kind: "session.delta" }>[] = [];
  // One row per rung by construction, so the first valid one wins and a
  // re-emitted sweep cannot flip an already-answered rung.
  const survivalByRung = new Map<
    string,
    Extract<SessionEvent, { kind: "session.linesurvival" }>
  >();
  let sawCountedCall = false;
  let errorComplete = true;
  let errorCount = 0;
  let firstErrorAt: string | null = null;
  let endReason: SessionOutcome["endReason"] = null;

  const boundedRows =
    rowBudget === null
      ? null
      : (database
          .prepare(
            `SELECT kind, at, payload_json FROM local_event
              WHERE session_id = ?
                AND local_seq <= ?
                AND ${boundedPredicate}
              ORDER BY ${EVENT_TIME_SQL}, local_seq
              LIMIT ?`,
          )
          .all(sessionId, highWater, ...dateValues, rowBudget + 1) as Array<{
          kind?: unknown;
          at?: unknown;
          payload_json?: unknown;
        }>);
  if (boundedRows !== null && boundedRows.length > rowBudget!) {
    throw new LocalSessionOutcomeTooLargeError(boundedRows.length, rowBudget!);
  }
  const inputs: Array<{
    storedKind: string;
    storedAt: string;
    event: SessionEvent | null;
  }> = boundedRows === null
    ? [...streamEvents(database, NO_USAGE_SHOWN, OUTCOME_EVENT_SQL, sessionId)].map((event) => ({
        storedKind: event.kind,
        storedAt: event.at,
        event,
      }))
    : boundedRows.map((raw) => {
        const storedKind = String(raw.kind);
        const storedAt = storedTime(String(raw.at));
        try {
          const event = parseSessionEvent(JSON.parse(String(raw.payload_json)));
          return {
            storedKind,
            storedAt,
            event: event?.kind === storedKind ? { ...event, at: storedAt } : null,
          };
        } catch {
          return { storedKind, storedAt, event: null };
        }
      });

  for (const input of inputs) {
    const event = input.event;
    if (event === null) {
      if (input.storedKind === "tool.call") {
        sawCountedCall = true;
        errorComplete = false;
      }
      continue;
    }
    switch (event.kind) {
      case "session.delta":
        deltas.push(event);
        break;
      case "session.linesurvival": {
        const existing = survivalByRung.get(event.rung);
        if (
          existing === undefined ||
          isNewerSurvivalEntry({ at: event.at, eventId: event.eventId }, existing)
        ) {
          survivalByRung.set(event.rung, event);
        }
        break;
      }
      case "tool.call":
        if (isCheckWithoutResult(event)) break;
        sawCountedCall = true;
        if (typeof event.errored !== "boolean") {
          errorComplete = false;
          break;
        }
        if (event.errored) {
          errorCount += 1;
          firstErrorAt ??= input.storedAt;
        }
        break;
      case "session.end":
        endReason = event.reason;
        break;
      default:
        break;
    }
  }

  const survival =
    survivalByRung.get("30d") ??
    survivalByRung.get("7d") ??
    survivalByRung.get("3d") ??
    null;
  const rated =
    survival !== null &&
    (survival.fate === "retained" || survival.fate === "overwritten");

  const delta = deltas.at(-1);

  return {
    sessionId,
    generatedAt: new Date(nowMs).toISOString(),
    // A reader limited to dates is told no commit from before the first of them.
    commitsLanded: commitsLandedIn(
      deltas,
      dates?.since ? commitsReportedBefore(database, dates.since) : undefined,
    ),
    uncommitted:
      delta === undefined
        ? null
        : {
            filesTouched: delta.filesTouchedUncommitted,
            linesAdded: delta.linesAddedUncommitted,
            linesRemoved: delta.linesDeletedUncommitted,
            generatedLinesExcluded: delta.generatedLinesExcludedUncommitted,
          },
    lineSurvival:
      survival === null
        ? null
        : {
            rung: survival.rung,
            fate: survival.fate,
            // The same >=3-commit floor the aggregate applies, because it is
            // a property of the contract rather than of a plane.
            rate:
              rated &&
              survival.commitsChecked >= SURVIVAL_COMMIT_FLOOR &&
              survival.linesAuthored > 0
                ? survival.linesSurviving / survival.linesAuthored
                : null,
            linesAuthored: survival.linesAuthored,
            linesSurviving: survival.linesSurviving,
            commitsChecked: survival.commitsChecked,
          },
    errorCount: sawCountedCall && errorComplete ? errorCount : null,
    firstErrorAt:
      sawCountedCall && errorComplete && errorCount > 0 ? firstErrorAt : null,
    endReason,
  };
}

