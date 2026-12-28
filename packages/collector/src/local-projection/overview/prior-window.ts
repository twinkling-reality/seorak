/**
 * The prior window of the overview fold: only the legs a delta pill needs.
 */
import { priceModelUsage, pricesPerCall } from "@seorak/types";
import { measuredTokens, noteCallWrites, priceToolCall } from "../accumulators.ts";
import { isExecutionEditTool, isExplorationReadTool } from "../performance.ts";
import { PRIOR_WINDOW_SQL, streamEvents } from "../shared.ts";
import type { OverviewFoldContext } from "./context.ts";
import { isLost, markCall } from "./current-window.ts";

/** Every row of the prior window, in stored order. */
export function foldPriorWindow(ctx: OverviewFoldContext): void {
  const {
    priorStart,
    priorEnd,
    counts,
    database,
    meta,
    explorationTotals,
    priorExplorationByRepo,
    measuredSessionIds,
    appliedFor,
    canonicalRepoId,
    priorsFor,
    usage,
    priorPartial,
  } = ctx;

  // ── prior window: only the legs a delta pill needs ────────────────────────
  for (const event of streamEvents(database, usage, PRIOR_WINDOW_SQL, priorStart, priorEnd)) {
    if (!counts(event.sessionId)) continue;
    const session = meta(event.sessionId);
    const targets = priorsFor(session.repoId);
    const noteLeftOut = (): void => {
      for (const target of targets) {
        target.leftOut.note(session.agent, event.sessionId, event.at);
      }
    };
    const place = ctx.placeOf(session);
    if (usage.leftOut(event)) noteLeftOut();
    if (event.kind === "session.start") {
      // The PRIOR leg of `sessionsDelta`, filtered by the same rule as the
      // current leg in `current-window.ts`. Filtering one leg only does not half-fix the count,
      // it replaces an overstatement with a comparison between two different
      // questions  -  a measured current window against a process-count baseline.
      if (measuredSessionIds.has(event.sessionId)) {
        for (const target of targets) target.sessionsStarted.add(event.sessionId);
      }
      continue;
    }
    if (event.kind === "tool.call") {
      if (isExplorationReadTool(event.toolName)) {
        explorationTotals.priorReadCalls += 1;
        if (session.repoId !== "") {
          const cid = canonicalRepoId(session.repoId);
          const bucket = priorExplorationByRepo.get(cid) ?? {
            readCalls: 0,
            editCalls: 0,
          };
          bucket.readCalls += 1;
          priorExplorationByRepo.set(cid, bucket);
        }
      }
      if (isExecutionEditTool(event.toolName)) {
        explorationTotals.priorEditCalls += 1;
        if (session.repoId !== "") {
          const cid = canonicalRepoId(session.repoId);
          const bucket = priorExplorationByRepo.get(cid) ?? {
            readCalls: 0,
            editCalls: 0,
          };
          bucket.editCalls += 1;
          priorExplorationByRepo.set(cid, bucket);
        }
      }
      if (typeof event.linesAdded === "number") {
        for (const target of targets) {
          target.linesAdded += event.linesAdded;
          target.linesMeasured = true;
        }
      }
      const pricesCall = pricesPerCall(session.capabilities);
      const priced = priceToolCall(event, usage);
      markCall(priorPartial, event, priced, place, { isLost: isLost(ctx, event.sessionId, session), pricesCall });
      if (pricesCall && priced.measured) {
        noteCallWrites(targets, session.agent, event);
        for (const target of targets) {
          target.costUsd += priced.costUsd;
          target.costMeasured = true;
        }
      }
      continue;
    }
    const lost = isLost(ctx, event.sessionId, session);
    if (event.kind === "session.tokens" && (session.capabilities.costScope === "session" || lost)) {
      // The prior window's own cumulative reconciliation. Its seed is the last
      // snapshot before the prior window, so the two windows never share cost.
      let cost = 0;
      let measured = false;
      const { growth, leftOut } = appliedFor(event.sessionId, priorStart).advance(event, usage);
      if (leftOut) noteLeftOut();
      for (const { model, tokens } of growth) {
        if (measuredTokens(tokens) === 0) continue;
        const price = priceModelUsage(model, {
          inputTokens: tokens.input,
          outputTokens: tokens.output,
          cacheReadTokens: tokens.cacheRead,
          cacheWriteTokens: tokens.cacheWrite,
        });
        if (price.priced && !lost) {
          cost += price.costUsd;
          measured = true;
        } else {
          priorPartial.note(lost ? {} : place, { unpricedTokens: measuredTokens(tokens) });
        }
      }
      if (measured) {
        for (const target of targets) {
          target.costUsd += cost;
          target.costMeasured = true;
        }
      }
    }
  }
}
