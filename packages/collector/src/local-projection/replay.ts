/**
 * Per-session replay timeline and keyframe projection over local SQLite history.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  canRateToolOutcomes,
  isCountedOnce,
  isUsageUnread,
  priceModelUsage,
  pricesPerCall,
  type Keyframe,
  type ReplayActivityBucket,
  type ReplayMoment,
  type ReplaySession,
  type RunVerificationReceipt,
  type SessionEvent,
  type ToolCallEvent,
  type WithUsageCounting,
} from "@seorak/types";
import { checkResult, computeRunVerificationReceipt, isCheckWithoutResult } from "../integrity/receipt.ts";
import { LandedCommits } from "../landed-commits.ts";
import { asIntegrityFileCategory } from "../local-integrity-projection.ts";
import {
  DISPLAYABLE_SESSION_SQL,
  mapLocalSessionRow,
  readLocalSessionAccountsIn,
} from "../local-store.ts";
import { EVENT_TIME_SQL, WITHIN_DATES_SQL, storedTime, type EvidenceDates } from "../local-store/event-time.ts";
import {
  addTokens,
  billable,
  emptyTokens,
  measuredTokens,
  priceToolCall,
  type TokenAcc,
} from "./accumulators.ts";
import { localSessionRowToSummary } from "./live.ts";
import { RunningTotal, runningTotalBefore } from "./running-total.ts";
import {
  sessionMetaReader,
  startDeclarationsReader,
} from "./shared.ts";
import { LeftOutUsage, parseStoredEventStrictly, usageReading } from "../usage-counting.ts";


/* -------------------------------------------------------------------------- */
/* Replay                                                                      */
/* -------------------------------------------------------------------------- */

/** Bucket widths for the throughput chart, chosen from the session span so a
 *  short session is not one bar and a long one is not ten thousand. */
function replayBucketMs(spanMs: number): number {
  if (spanMs <= 2 * 60 * 60 * 1000) return 60_000;
  if (spanMs <= 12 * 60 * 60 * 1000) return 300_000;
  return 3_600_000;
}

const REPLAY_KIND_PREDICATE = `kind IN (
  'session.start',
  'tool.call',
  'session.notification',
  'session.prompt',
  'session.compact',
  'session.tokens',
  'session.delta',
  'session.end'
)`;


export function buildLocalReplayOnDatabase(
  database: DatabaseSync,
  sessionId: string,
  options: {
    nowMs?: number;
    rowBudget?: number | null;
    /**
     * WHICH ROWS a replay is made of, which is a different question from HOW
     * MANY of them one caller may read, and the two used to be answered by the
     * same parameter.
     *
     * `all` is the FIRST-PARTY replay: every event this session recorded, so a
     * moment's `seq` counts the rows the session actually produced. The suite
     * pins it as "preserves the first-party all-event replay sequence", and it
     * is the reason a `session.linesurvival` between two tool calls makes the
     * second one moment 4 rather than moment 3.
     *
     * `replay` is the INTEGRATION lens: only `REPLAY_KIND_PREDICATE`, matching
     * what the hosted `extractKeyframes` reads and what a credentialed third
     * party is entitled to.
     *
     * They were coupled to `rowBudget` being null, which meant "give this read
     * a budget" silently also meant "and answer a different question". On
     * 2026-09-09 that surfaced as two bindings of the same plane disagreeing
     * about one session: 107 activity buckets against 34, shifted `seq` on
     * every moment past the fourth, and a session with events but no
     * replay-kind events answering 200-with-nothing on one socket and 404 on
     * the other. Defaulting to `all` keeps every first-party caller where it
     * was; the integration query asks for `replay` in so many words.
     */
    kinds?: "all" | "replay";
    dates?: EvidenceDates;
    integrationMeasurements?: boolean;
  } = {},
): WithUsageCounting<ReplaySession> | null {
  const rowBudget = options.rowBudget ?? null;
  const kindClause =
    (options.kinds ?? "all") === "replay" ? ` AND ${REPLAY_KIND_PREDICATE}` : "";
  const datesClause = options.dates === undefined
    ? ""
    : ` AND ${WITHIN_DATES_SQL}`;
  const dateValues = options.dates === undefined
    ? []
    : [options.dates.since, options.dates.until];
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
  if (rowBudget !== null) {
    const counted = database
      .prepare(
        `SELECT COUNT(*) AS replay_rows FROM (
           SELECT 1 FROM local_event
            WHERE session_id = ?
              AND local_seq <= ?${kindClause}${datesClause}
            LIMIT ?
         )`,
      )
      .get(sessionId, highWater, ...dateValues, rowBudget + 1) as
      { replay_rows?: unknown } | undefined;
    const projectedRows = Number(counted?.replay_rows ?? 0);
    if (projectedRows > rowBudget) {
      throw new LocalReplayTooLargeError(projectedRows, rowBudget);
    }
  }
  const usage = usageReading(database);
  const leftOut = new LeftOutUsage();
  const meta = sessionMetaReader(database);
  const session = meta(sessionId);
  /**
   * ONE read, where there used to be two arms that answered different questions.
   *
   * The budgeted arm filtered by `REPLAY_KIND_PREDICATE`, clamped to a
   * high-water mark and stopped one row past its budget. The unbudgeted arm read
   * EVERY kind through `streamEvents` with no clamp. Only the second difference
   * is about the budget; the first is about what a replay IS, and it now lives
   * in `options.kinds` where a caller has to say which it means.
   *
   * The coupling was invisible while each arm had exactly one caller, and it
   * stopped being invisible when the plane's routable binding was given a
   * budget: the same session answered differently depending on which socket
   * asked. Measured on the author's history on 2026-09-09, on one 10,316-row
   * session, the two arms returned 107 activity buckets against 34 and shifted
   * `seq` on every moment past the fourth. A session with events but no
   * replay-kind events was worse than different: one arm answered a replay with
   * nothing in it, the other answered null, which the route turns into a 404.
   *
   * The read also stops SILENTLY DROPPING rows. `streamEvents` yields parsed
   * events, so a row zod rejects used to vanish and the replay was short by one
   * moment with nothing saying so. Keeping `storedKind` with a null event is the
   * honest shape and is what the budgeted arm already did.
   */
  const boundedClause = rowBudget === null ? "" : " AND local_seq <= ?";
  const boundedValues = rowBudget === null ? [] : [highWater];
  const limitClause = rowBudget === null ? "" : "\n              LIMIT ?";
  const limitValues = rowBudget === null ? [] : [rowBudget + 1];
  const replayRows = database
    .prepare(
      `SELECT kind, at, payload_json FROM local_event
        WHERE session_id = ?${boundedClause}
${kindClause}${datesClause}
        ORDER BY ${EVENT_TIME_SQL}, local_seq${limitClause}`,
    )
    .all(sessionId, ...boundedValues, ...dateValues, ...limitValues) as Array<{
    kind?: unknown;
    at?: unknown;
    payload_json?: unknown;
  }>;
  if (rowBudget !== null && replayRows.length > rowBudget) {
    throw new LocalReplayTooLargeError(replayRows.length, rowBudget);
  }
  const replayInputs: Array<{
    storedKind: string;
    storedAt: string;
    event: SessionEvent | null;
  }> = replayRows.map((raw) => {
    const storedKind = String(raw.kind);
    const storedAt = storedTime(String(raw.at));
    const event = parseStoredEventStrictly(raw.payload_json, usage);
    if (event?.kind !== storedKind) return { storedKind, storedAt, event: null };
    event.at = storedAt;
    return { storedKind, storedAt, event };
  });
  if (replayInputs.length === 0) return null;

  const perCall = session.capabilities.costScope === "call";
  const integrationMeasurements = options.integrationMeasurements === true;
  const firstInput = replayInputs[0]!;
  const startedAt = session.startedAt ?? firstInput.event?.at ?? firstInput.storedAt;
  let endedAt: string | null = session.endedAt;
  // The integration lenses pass `dates`, and none of them shows commits. So this does not
  // ask what the rows before the dates had reported, as the outcome does.
  const landedCommits = new LandedCommits();
  const keyframes: Keyframe[] = [];
  const moments: ReplayMoment[] = [];
  let toolCallCount = 0;
  let promptCount = 0;
  let costUsd = 0;
  let tokensTotal = 0;
  let filesTouchedUncommitted: number | undefined;
  const peak: { at: string; seq: number; costUsd: number } = {
    at: "",
    seq: 0,
    costUsd: 0,
  };
  const costByInstant = new Map<
    string,
    { costUsd: number; calls: number; tokens: number }
  >();
  // What a session had reported before the dates is not usage of them.
  const since = options.dates?.since ?? null;
  const runningTotal =
    since === null ? new RunningTotal() : runningTotalBefore(database, usage, sessionId, since);
  /** What each model's running total grew by. A total can fall, so the last one is not all. */
  const grownByModel = new Map<string, TokenAcc>();
  let isAnyUnread = false;
  let sawTokenCarrier = false;
  let tokenCarriersComplete = true;
  let sawCostCarrier = false;
  let costCarriersComplete = true;
  let sawPromptCarrier = false;
  let sawErrorCarrier = false;
  let errorCarriersComplete = true;
  let parentSessionId: string | null = null;
  let rootSessionId: string | null = null;
  const replayToolCalls: ToolCallEvent[] = [];
  let latestStoredIntegrity: RunVerificationReceipt | null = null;
  let toolCallAfterStoredIntegrity = false;

  if (!integrationMeasurements) {
    const lineageRow = database
      .prepare(
        `SELECT parent_session_id, root_session_id FROM local_session WHERE session_id = ?`,
      )
      .get(sessionId) as
      | { parent_session_id?: unknown; root_session_id?: unknown }
      | undefined;
    if (typeof lineageRow?.parent_session_id === "string" && lineageRow.parent_session_id.length > 0) {
      parentSessionId = lineageRow.parent_session_id;
    }
    if (typeof lineageRow?.root_session_id === "string" && lineageRow.root_session_id.length > 0) {
      rootSessionId = lineageRow.root_session_id;
    }
  }

  for (const [index, input] of replayInputs.entries()) {
    const seq = index + 1;
    const event = input.event;
    if (event === null) {
      if (input.storedKind === "tool.call") {
        toolCallCount += 1;
        errorCarriersComplete = false;
        if (perCall) {
          sawCostCarrier = true;
          costCarriersComplete = false;
          sawTokenCarrier = true;
          tokenCarriersComplete = false;
        }
        const bucket = costByInstant.get(input.storedAt) ?? {
          costUsd: 0,
          calls: 0,
          tokens: 0,
        };
        bucket.calls += 1;
        costByInstant.set(input.storedAt, bucket);
        moments.push({
          at: input.storedAt,
          seq,
          kind: "tool.call",
          ...(integrationMeasurements ? { costMeasured: false } : {}),
        });
      }
      continue;
    }
    if (usage.leftOut(event)) leftOut.note(session.agent, sessionId, event.at);
    switch (event.kind) {
        case "session.start":
          if (typeof event.parentSessionId === "string" && event.parentSessionId.length > 0) {
            parentSessionId ??= event.parentSessionId;
          }
          if (typeof event.rootSessionId === "string" && event.rootSessionId.length > 0) {
            rootSessionId ??= event.rootSessionId;
          }
          keyframes.push({
            kind: "session-start",
            at: event.at,
            seq,
            label: "Session started",
            detail: event.agent,
          });
          break;
        case "session.end":
          // The session row knows whether the session went on after this end (`goesOn`).
          if (session.endedAt !== null) endedAt = event.at;
          keyframes.push({
            kind: "session-end",
            at: event.at,
            seq,
            label: "Session ended",
            detail: event.reason,
          });
          break;
        case "tool.call": {
          toolCallCount += 1;
          if (!integrationMeasurements) {
            replayToolCalls.push(event);
            if (latestStoredIntegrity !== null) {
              toolCallAfterStoredIntegrity = true;
            }
          }
          if (!isCheckWithoutResult(event)) {
            sawErrorCarrier = true;
            errorCarriersComplete &&= typeof event.errored === "boolean";
          }
          const priced = priceToolCall(event, usage);
          const models = event.models ?? [];
          const externallyPriced = models.map((model) => priceModelUsage(model.model, model));
          isAnyUnread ||= perCall && isUsageUnread(event.eventId);
          // A marked call without a model is measured: another call brings its reply.
          const countedElsewhere = models.length === 0 && isCountedOnce(event.eventId);
          const externalCostKnown =
            models.length > 0
              ? externallyPriced.every((value) => value.priced)
              : event.costUsd > 0 || countedElsewhere;
          const externalCost = models.length > 0
            ? externallyPriced.reduce(
                (sum, value) => sum + (value.priced ? value.costUsd : 0),
                0,
              )
            : event.costUsd;
          const externalTokens = event.inputTokens + event.outputTokens;
          const externalTokenKnown = models.length > 0 || externalTokens > 0 || countedElsewhere;
          const callCost = !perCall
            ? 0
            : integrationMeasurements
              ? externalCost
              : priced.measured
                ? priced.costUsd
                : 0;
          const callTokens = !perCall
            ? 0
            : integrationMeasurements
              ? externalTokens
              : billable(priced.tokens);
          if (perCall) {
            sawCostCarrier = true;
            costCarriersComplete &&= externalCostKnown;
            sawTokenCarrier = true;
            tokenCarriersComplete &&= externalTokenKnown;
          }
          costUsd += callCost;
          tokensTotal += callTokens;
          const bucket = costByInstant.get(event.at) ?? {
            costUsd: 0,
            calls: 0,
            tokens: 0,
          };
          bucket.costUsd += callCost;
          bucket.calls += 1;
          bucket.tokens += callTokens;
          costByInstant.set(event.at, bucket);
          if (toolCallCount === 1) {
            keyframes.push({
              kind: "first-tool-call",
              at: event.at,
              seq,
              label: "First tool call",
              detail: event.toolName,
            });
          }
          if (
            event.errored === true &&
            !keyframes.some((frame) => frame.kind === "first-error")
          ) {
            keyframes.push({
              kind: "first-error",
              at: event.at,
              seq,
              label: "First error",
              detail: event.toolName,
            });
          }
          if (
            checkResult(event) === false &&
            !keyframes.some((frame) => frame.kind === "verification-failed")
          ) {
            keyframes.push({
              kind: "verification-failed",
              at: event.at,
              seq,
              label: "Verification failed",
              ...(event.verificationKind !== undefined
                ? { detail: event.verificationKind }
                : {}),
            });
          }
          if (callCost > 0 && callCost > peak.costUsd) {
            peak.at = event.at;
            peak.seq = seq;
            peak.costUsd = callCost;
          }
          moments.push({
            at: event.at,
            seq,
            kind: "tool.call",
            toolName: event.toolName,
            costUsd:
              perCall &&
              (integrationMeasurements ? externalCost > 0 : priced.measured)
                ? callCost
                : undefined,
            ...(integrationMeasurements
              ? { costMeasured: perCall && externalCostKnown }
              : {}),
            errored: event.errored,
            verificationKind: event.verificationKind,
            verificationPassed: checkResult(event) ?? undefined,
            fileCategory: event.fileCategory,
            fileLanguage: event.fileLanguage,
            undoKind: event.undoKind,
            ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
          });
          break;
        }
        case "session.tokens": {
          if (perCall || usage.replaced(event)) break;
          const step = runningTotal.advance(event, usage);
          if (step.leftOut) leftOut.note(session.agent, sessionId, event.at);
          for (const { model, tokens } of step.growth) {
            const grown = grownByModel.get(model) ?? emptyTokens();
            addTokens(grown, tokens);
            grownByModel.set(model, grown);
          }
          if (integrationMeasurements) break;
          for (const { model, tokens } of step.growth) {
            const price = priceModelUsage(model, {
              inputTokens: tokens.input,
              outputTokens: tokens.output,
              cacheReadTokens: tokens.cacheRead,
              cacheWriteTokens: tokens.cacheWrite,
            });
            tokensTotal += billable(tokens);
            const bucket = costByInstant.get(event.at) ?? {
              costUsd: 0,
              calls: 0,
              tokens: 0,
            };
            bucket.tokens += billable(tokens);
            if (price.priced) {
              costUsd += price.costUsd;
              bucket.costUsd += price.costUsd;
            }
            costByInstant.set(event.at, bucket);
          }
          break;
        }
        case "session.prompt":
          promptCount += 1;
          sawPromptCarrier = true;
          moments.push({ at: event.at, seq, kind: "session.prompt" });
          break;
        case "session.compact":
          keyframes.push({
            kind: "session-compact",
            at: event.at,
            seq,
            label: "Context compacted",
            ...(event.trigger !== undefined ? { detail: event.trigger } : {}),
          });
          moments.push({
            at: event.at,
            seq,
            kind: "session.compact",
            ...(event.trigger !== undefined ? { compactTrigger: event.trigger } : {}),
          });
          break;
        case "session.notification":
          moments.push({
            at: event.at,
            seq,
            kind: "session.notification",
            notificationType: event.notificationType,
          });
          break;
        case "session.delta": {
          filesTouchedUncommitted = event.filesTouchedUncommitted;
          const added = landedCommits.addedBy(event);
          if (added !== null && added > 0) {
            keyframes.push({
              kind: "biggest-commit",
              at: event.at,
              seq,
              label: `Shipped ${added} commit${added === 1 ? "" : "s"}`,
              detail: `${event.filesTouchedUncommitted} file${event.filesTouchedUncommitted === 1 ? "" : "s"} still uncommitted`,
            });
          }
          break;
        }
        case "session.integrity":
          if (!integrationMeasurements) {
            latestStoredIntegrity = event.receipt;
            toolCallAfterStoredIntegrity = false;
          }
          break;
        default:
          break;
      }
  }

  if (!perCall && grownByModel.size > 0) {
    const grown = [...grownByModel].filter(([, tokens]) => measuredTokens(tokens) > 0);
    // A model that used nothing needs no price.
    const priced = (grown.length > 0 ? grown : [...grownByModel]).map(([model, tokens]) =>
      priceModelUsage(model, {
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        cacheReadTokens: tokens.cacheRead,
        cacheWriteTokens: tokens.cacheWrite,
      }),
    );
    if (integrationMeasurements) {
      tokensTotal = [...grownByModel.values()].reduce((sum, tokens) => sum + billable(tokens), 0);
      costUsd = priced.reduce((sum, value) => sum + (value.priced ? value.costUsd : 0), 0);
    }
    sawTokenCarrier = true;
    tokenCarriersComplete = true;
    sawCostCarrier = true;
    costCarriersComplete = priced.every((value) => value.priced);
  }

  // Without all its usage a session has no total and no most expensive call. What each
  // moment used stands on its own.
  const hasTotal = !leftOut.any;
  const isCostPart = sawCostCarrier && !costCarriersComplete;
  if (!hasTotal) {
    costUsd = 0;
    tokensTotal = 0;
  }

  if (peak.seq > 0 && hasTotal) {
    keyframes.push({
      kind: "peak-burn",
      at: peak.at,
      seq: peak.seq,
      label: "Peak burn",
      detail: `$${peak.costUsd.toFixed(4)}`,
    });
  }
  keyframes.sort((a, b) => a.seq - b.seq || (a.at < b.at ? -1 : 1));

  const lastInput = replayInputs.at(-1)!;
  const spanEnd = Date.parse(
    endedAt ?? lastInput.event?.at ?? lastInput.storedAt,
  );
  const spanStart = Date.parse(startedAt);
  const bucketMs = replayBucketMs(Math.max(0, spanEnd - spanStart));
  const activity: ReplayActivityBucket[] = [];
  if (Number.isFinite(spanStart) && Number.isFinite(spanEnd)) {
    const firstBucket = Math.floor(spanStart / bucketMs) * bucketMs;
    const lastBucket = Math.floor(spanEnd / bucketMs) * bucketMs;
    const totals = new Map<number, { costUsd: number; calls: number; tokens: number }>();
    for (const [at, value] of costByInstant) {
      const key = Math.floor(Date.parse(at) / bucketMs) * bucketMs;
      const bucket = totals.get(key) ?? { costUsd: 0, calls: 0, tokens: 0 };
      bucket.costUsd += value.costUsd;
      bucket.calls += value.calls;
      bucket.tokens += value.tokens;
      totals.set(key, bucket);
    }
    for (let at = firstBucket; at <= lastBucket; at += bucketMs) {
      const bucket = totals.get(at) ?? { costUsd: 0, calls: 0, tokens: 0 };
      activity.push({
        at: new Date(at).toISOString(),
        bucketMs,
        costUsd: bucket.costUsd,
        toolCallCount: bucket.calls,
        tokensTotal: bucket.tokens,
      });
    }
  }

  const spawnedSessionIds: string[] | undefined = !integrationMeasurements
    ? (
        database
          .prepare(
            `SELECT session_id FROM local_session
              WHERE parent_session_id = ?
              ORDER BY started_at ASC, session_id ASC
              LIMIT 100`,
          )
          .all(sessionId) as Array<{ session_id?: unknown }>
      )
        .map((row) => String(row.session_id ?? ""))
        .filter((id) => id.length > 0)
    : undefined;

  const integrityReceipt: RunVerificationReceipt | null | undefined = !integrationMeasurements
    ? latestStoredIntegrity !== null && !toolCallAfterStoredIntegrity
      ? latestStoredIntegrity
      : replayToolCalls.length > 0
        ? computeRunVerificationReceipt(replayToolCalls, undefined, {
            preserveSameTimestampOrder: true,
            agent: session.agent,
          })
        : null
    : undefined;

  return {
    sessionId,
    agent: session.agent,
    startedAt,
    endedAt,
    keyframes,
    activity,
    moments,
    totals: {
      costUsd,
      tokensTotal,
      toolCallCount,
      promptCount,
      ...(integrationMeasurements || !hasTotal || isAnyUnread || isCostPart
        ? {
            measured: {
              costUsd: hasTotal && sawCostCarrier && costCarriersComplete,
              tokensTotal: hasTotal && sawTokenCarrier && tokenCarriersComplete,
              promptCount: sawPromptCarrier,
              errors: sawErrorCarrier && errorCarriersComplete,
            },
          }
        : {}),
      ...(filesTouchedUncommitted !== undefined ? { filesTouchedUncommitted } : {}),
    },
    ...(!integrationMeasurements
      ? {
          parentSessionId,
          rootSessionId,
          spawnedSessionIds: spawnedSessionIds ?? [],
          integrity: integrityReceipt ?? null,
        }
      : {}),
    ...leftOut.field(),
  };
}

export class LocalReplayTooLargeError extends Error {
  readonly projectedRows: number;
  readonly rowBudget: number;

  constructor(projectedRows: number, rowBudget: number) {
    super(`replay projects ${projectedRows} event rows, over the ${rowBudget} row budget`);
    this.name = "LocalReplayTooLargeError";
    this.projectedRows = projectedRows;
    this.rowBudget = rowBudget;
  }
}
