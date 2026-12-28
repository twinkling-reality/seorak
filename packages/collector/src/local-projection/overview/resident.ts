/**
 * The sessions the window holds: the in-flight counts, the resident pass and
 * the files the live sessions are working on.
 */
import {
  canMeasureCacheReuse,
  type ResolvedSessionCapabilities,
} from "@seorak/types";
import { DISPLAYABLE_SESSION_SQL, mapLocalSessionRow, type LocalSessionRow } from "../../local-store.ts";
import { agentBucket, emptyTokens, highestSurvivalForSession } from "../accumulators.ts";
import { filesInPlayFor, statusFromSilence } from "../live.ts";
import type { OverviewFoldContext } from "./context.ts";

/** Each agent's capabilities as its newest resident session showed them. */
export type ResidentAgentCapabilities = Map<
  string,
  { lastEventAtMs: number; capabilities: ResolvedSessionCapabilities }
>;

/**
 * The sessions from before the window whose running total grew in it, without a call or a
 * start. The period counts them. Their outcome, the live board and the stored row go by the
 * last event as before.
 */
function grownSessions(ctx: OverviewFoldContext): LocalSessionRow[] {
  const { database, usage, projects, grewAt, residentSessionIds } = ctx;
  const read = database.prepare(
    `SELECT * FROM local_session WHERE session_id = ? AND ${DISPLAYABLE_SESSION_SQL}`,
  );
  return [...grewAt.keys()].flatMap((sessionId) => {
    const raw = residentSessionIds.has(sessionId) ? undefined : read.get(sessionId);
    return raw ? [projects.labelled(mapLocalSessionRow(raw as Record<string, unknown>, usage))] : [];
  });
}

/** The in-flight counts, the resident pass and the files in play, in that order. */
export function foldResidentSessions(ctx: OverviewFoldContext): ResidentAgentCapabilities {
  const {
    nowMs,
    windowStart,
    database,
    meta,
    global,
    filesInPlay,
    carrierTokens,
    windowCostBySession,
    callsOfSession,
    partlyPricedSessions,
    unpricedUsageSessions,
    provenByLeftOutSnapshot,
    live,
    residentRows,
    residentSessionIds,
    partial,
    placeOf,
    repoLabels,
    canonicalRepoId,
    aggregatesFor,
  } = ctx;

  // Stuckness belongs to the sessions currently in flight, so not to one that the
  // board keeps because it waits for the developer. The active/ended split it used
  // to be computed beside now comes from the resident pass below, because a session
  // that is live no more has not stopped existing: it is ENDED, and counting it in
  // neither column left `usage.totals.sessions` larger than
  // `activeCount + endedCount`, which is a partition the chat surface renders as
  // one sentence ("N sessions. X ended, Y still in flight").
  for (const session of live) {
    for (const target of aggregatesFor(session.repoId, session.project)) {
      target.inFlight += 1;
      if (session.status === "stuck") target.stuckSessionIds.push(session.sessionId);
    }
  }

  // ── the RESIDENT pass ─────────────────────────────────────────────────────
  //
  // Every scalar whose contract says "the sessions currently held in KV within
  // the window" is summed HERE, over the `residentRows` that `context.ts` fetched.
  // `AgentRollup.firstSeenAt`  -  "the EARLIEST event the log holds for this
  // agent, across the WHOLE log and NOT the window", deliberately asymmetric
  // with the in-window `lastEventAt` beside it. Windowing it answered a
  // different question and answered it in the one direction that misleads: a
  // 30-day view would report both agents' records starting 30 days ago, which is
  // exactly the false symmetry the field exists to break. The local plane holds
  // the complete record, so it can say the true thing.
  const agentFirstSeen = new Map<string, string>();
  for (const raw of database
    .prepare(
      `SELECT agent, MIN(started_at) AS first_at FROM local_session
        WHERE ${DISPLAYABLE_SESSION_SQL}
        GROUP BY agent`,
    )
    .all() as Array<Record<string, unknown>>) {
    const agent = typeof raw.agent === "string" ? raw.agent : null;
    const firstAt = typeof raw.first_at === "string" ? raw.first_at : null;
    if (agent === null || firstAt === null) continue;
    const existing = agentFirstSeen.get(agent);
    if (existing === undefined || firstAt < existing) {
      agentFirstSeen.set(agent, firstAt);
    }
  }

  const residentAgentCapabilities = new Map<
    string,
    { lastEventAtMs: number; capabilities: ResolvedSessionCapabilities }
  >();
  const grown = grownSessions(ctx);
  for (const row of [...residentRows, ...grown]) {
    const isGrown = !residentSessionIds.has(row.sessionId);
    const session = meta(row.sessionId);
    const carried = carrierTokens.get(row.sessionId);
    const carries = carried !== undefined || provenByLeftOutSnapshot.has(row.sessionId);
    const effectiveCaps: ResolvedSessionCapabilities = carries
      ? {
          ...session.capabilities,
          hasTokens: true,
          hasCacheTokens: true,
          cost:
            session.capabilities.cost === "none"
              ? "estimated"
              : session.capabilities.cost,
        }
      : session.capabilities;
    const lastMs = Date.parse(row.lastEventAt);
    const prevAgentCap = residentAgentCapabilities.get(row.agent);
    if (prevAgentCap === undefined || lastMs > prevAgentCap.lastEventAtMs) {
      residentAgentCapabilities.set(row.agent, {
        lastEventAtMs: lastMs,
        capabilities: effectiveCaps,
      });
    }
    if (row.toolCallCount === 0 && !carries) continue;
    const ended =
      statusFromSilence(row.endedAt, row.lastEventAt, nowMs) === "ended";
    const canPrice =
      carried !== undefined || session.capabilities.cost !== "none";
    // A row without a total says nothing about the window. Its own events did. Nor does
    // one that lacks a part or all of it: that may have been used before the window.
    if (
      canPrice &&
      ((row.usageCountedSince === undefined &&
        row.costUsd === null &&
        row.startedAt >= windowStart) ||
        partlyPricedSessions.has(row.sessionId) ||
        unpricedUsageSessions.has(row.sessionId)) &&
      !windowCostBySession.has(row.sessionId)
    ) {
      global.costPartial = true;
    }
    // The row itself is of the whole life of the session, which can be older than the
    // window. A running total that did not grow says that nothing was used in it.
    const inWindow = callsOfSession.get(row.sessionId) ?? { calls: 0, tokens: emptyTokens() };
    const tokens = carried ?? inWindow.tokens;
    // Its tokens above are those of the window, so an older gap takes nothing from them.
    const gapInWindow = row.usageCountedSince?.find(({ since }) => since >= windowStart);
    if (gapInWindow) partial.note(placeOf(session), { leftOutSince: gapInWindow.since });
    for (const target of aggregatesFor(row.repoId, row.repoLabel)) {
      // It went on after its end, so that is not how it ended.
      if (row.endedAt === null) target.endReasons.delete(row.sessionId);
      if (gapInWindow) target.leftOut.noteSession(row);
      if (ended && !isGrown) {
        target.outcomeRows.set(row.sessionId, {
          sessionId: row.sessionId,
          project: session.project,
          repoId: session.repoId,
          endedAt: row.endedAt ?? row.lastEventAt,
          status:
            highestSurvivalForSession(target.survival, row.sessionId)?.fate ??
            "pending",
        });
      }
      const perAgent = agentBucket(target, session, row.lastEventAt);
      perAgent.capabilities =
        residentAgentCapabilities.get(session.agent)?.capabilities ?? effectiveCaps;
      const seen = agentFirstSeen.get(session.agent);
      if (seen !== undefined) perAgent.firstSeenAt = seen;
      for (const acc of [target.resident, perAgent.resident]) {
        acc.sessions.add(row.sessionId);
        if (ended) acc.ended += 1;
        else acc.active += 1;
        acc.toolCalls += inWindow.calls;
        acc.tokensTotal += tokens.input + tokens.output;
        // A tool that cannot report a cache split is dropped from BOTH legs. A
        // carrier in hand outranks a stale declaration that one was impossible.
        if (carries || canMeasureCacheReuse(session.capabilities)) {
          acc.cacheRead += tokens.cacheRead;
          acc.cacheInput += tokens.input;
        }
      }
    }
  }

  // A renamed project carries the name of its newest session, and the rows are in no
  // order of time. The row of folders that never were a repo keeps a name of its own.
  const namedAtMs = new Map<string, number>();
  for (const { repoId, repoLabel, lastEventAt } of [...residentRows, ...grown]) {
    if (repoId === "" || repoLabel === "" || canonicalRepoId(repoId) !== repoId) continue;
    const atMs = Date.parse(lastEventAt);
    if (atMs < (namedAtMs.get(repoId) ?? -Infinity)) continue;
    namedAtMs.set(repoId, atMs);
    repoLabels.set(repoId, repoLabel);
  }

  for (const session of live) {
    for (const file of filesInPlayFor(database, session, windowStart)) {
      const entry = filesInPlay.get(file.fileId) ?? {
        label: file.label,
        category: file.category,
        edits: 0,
        lastEditedAt: file.at,
        projects: new Map(),
      };
      entry.edits += file.edits;
      if (file.at > entry.lastEditedAt) entry.lastEditedAt = file.at;
      if (entry.label === null) entry.label = file.label;
      if (entry.category === null) entry.category = file.category;
      if (session.repoId !== "") {
        const split = entry.projects.get(session.repoId) ?? {
          project: session.project,
          edits: 0,
          sessions: new Set<string>(),
        };
        split.edits += file.edits;
        split.sessions.add(session.sessionId);
        entry.projects.set(session.repoId, split);
      }
      filesInPlay.set(file.fileId, entry);
    }
  }

  return residentAgentCapabilities;
}
