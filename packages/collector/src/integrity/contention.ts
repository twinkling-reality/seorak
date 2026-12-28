/**
 * contention.ts -- Live cross-session file collision, concurrent repository,
 * and parent -> child subagent execution DAG detector over collector SQLite (ADR 010).
 */
import type { DatabaseSync } from "node:sqlite";
import {
  ABANDONED_THRESHOLD_MS,
  INTEGRITY_EVENT_LIMITS,
  NON_REPO_PROJECT_ID,
  priceModelUsage,
  priceModels,
  pricesPerCall,
  resolveCapabilities,
  type ActiveFileCollision,
  type AgentId,
  type ConcurrentRepoActivity,
  type FileCategory,
  type SessionCapabilities,
  type SessionIntegrityEvent,
  type SessionTokensEvent,
  type SubagentTreeSummary,
  type WithUsageCounting,
} from "@seorak/types";
import { commitsLandedIn, type LandedRow } from "../landed-commits.ts";
import { readLocalDeclaredCapabilitiesIn } from "../local-integration-store/capabilities.ts";
import {
  DISPLAYABLE_SESSION_SQL,
  isDisplayableLocalSession,
  mapLocalSessionRow,
  type LocalSessionRow,
} from "../local-store/types.ts";
import { isNewerByAtAndId } from "../local-readings/row-order.ts";
import { EVENT_TIME_SQL, storedTime } from "../local-store/event-time.ts";
import { classifyEditToolName, countsInCleanRate, hasPassingCheck } from "./receipt.ts";
import {
  LeftOutUsage,
  NO_USAGE_SHOWN,
  parseStoredEventStrictly,
  usageReading,
} from "../usage-counting.ts";

const DEFAULT_COLLISION_LIMIT = 25;
const SQLITE_IN_CHUNK_SIZE = 200;
const MAX_LINEAGE_HOPS = 64;

export interface DetectActiveContentionOptions {
  repoId?: string | null;
  nowMs?: number;
  windowMs?: number;
  collisionLimit?: number;
}

export interface ActiveContentionResult {
  activeFileCollisions: ActiveFileCollision[];
  concurrentRepos: ConcurrentRepoActivity[];
  subagentTrees: Array<WithUsageCounting<SubagentTreeSummary>>;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isLiveActiveRow(row: LocalSessionRow, nowMs: number): boolean {
  if (row.endedAt !== null) return false;
  if (row.repoId === NON_REPO_PROJECT_ID) return false;
  const lastMs = Date.parse(row.lastEventAt);
  if (!Number.isFinite(lastMs)) return false;
  return nowMs - lastMs < ABANDONED_THRESHOLD_MS;
}

interface ResolvedLineage {
  rootId: string;
  depth: number;
}

export function buildLineageResolver(
  sessionsById: ReadonlyMap<string, LocalSessionRow>,
  inferredParentByChild: ReadonlyMap<string, string> = new Map(),
): (sessionId: string) => ResolvedLineage {
  const cache = new Map<string, ResolvedLineage>();

  return (sessionId: string): ResolvedLineage => {
    const cached = cache.get(sessionId);
    if (cached !== undefined) return cached;

    const startRow = sessionsById.get(sessionId);
    let currentId = sessionId;
    let chainDepth = 0;
    const visited = new Set<string>([sessionId]);

    while (chainDepth < MAX_LINEAGE_HOPS) {
      const row = sessionsById.get(currentId);
      const nextParent =
        row?.parentSessionId ?? inferredParentByChild.get(currentId);
      if (nextParent === undefined || nextParent === null || nextParent === "") {
        if (
          row?.rootSessionId !== undefined &&
          row.rootSessionId !== null &&
          row.rootSessionId !== "" &&
          row.rootSessionId !== currentId &&
          !visited.has(row.rootSessionId)
        ) {
          visited.add(row.rootSessionId);
          currentId = row.rootSessionId;
          chainDepth += 1;
          continue;
        }
        break;
      }
      if (visited.has(nextParent)) {
        break;
      }
      visited.add(nextParent);
      currentId = nextParent;
      chainDepth += 1;
    }

    const explicitRoot = startRow?.rootSessionId;
    let rootId = currentId;
    if (
      explicitRoot !== undefined &&
      explicitRoot !== null &&
      explicitRoot !== ""
    ) {
      const explicitRootRow = sessionsById.get(explicitRoot);
      if (
        explicitRootRow?.rootSessionId !== undefined &&
        explicitRootRow.rootSessionId !== null &&
        explicitRootRow.rootSessionId !== ""
      ) {
        rootId = explicitRootRow.rootSessionId;
      } else {
        rootId = explicitRoot;
      }
    }

    const declaredDepth = startRow?.depth ?? 0;
    const minimumChildDepth = rootId !== sessionId ? 1 : 0;
    const resolved: ResolvedLineage = {
      rootId,
      depth: Math.max(declaredDepth, chainDepth, minimumChildDepth),
    };
    cache.set(sessionId, resolved);
    return resolved;
  };
}

interface FileTouchAcc {
  repoId: string;
  project: string;
  fileId: string;
  label: string | null;
  category: FileCategory | null;
  sessionIds: Set<string>;
  agents: Set<AgentId>;
  lastTouchedAt: string;
  edits: number;
}

/**
 * Detect live cross-session file collisions, concurrent multi-session repos,
 * and active parent -> subagent execution trees from collector SQLite.
 */
export function detectActiveContention(
  db: DatabaseSync,
  options?: DetectActiveContentionOptions,
): ActiveContentionResult {
  const nowMs = options?.nowMs ?? Date.now();
  const repoFilter =
    options?.repoId !== undefined &&
    options.repoId !== null &&
    options.repoId !== ""
      ? options.repoId
      : null;

  if (
    repoFilter !== null &&
    (!isDisplayableLocalSession(repoFilter) || repoFilter === NON_REPO_PROJECT_ID)
  ) {
    return {
      activeFileCollisions: [],
      concurrentRepos: [],
      subagentTrees: [],
    };
  }

  const usage = usageReading(db);
  const horizonIso = new Date(nowMs - ABANDONED_THRESHOLD_MS).toISOString();
  const rawActiveRows = (
    repoFilter !== null
      ? db
          .prepare(
            `SELECT * FROM local_session
              WHERE ended_at IS NULL
                AND last_event_at >= ?
                AND repo_id = ?
                AND ${DISPLAYABLE_SESSION_SQL}
              ORDER BY last_event_at DESC, session_id`,
          )
          .all(horizonIso, repoFilter)
      : db
          .prepare(
            `SELECT * FROM local_session
              WHERE ended_at IS NULL
                AND last_event_at >= ?
                AND ${DISPLAYABLE_SESSION_SQL}
              ORDER BY last_event_at DESC, session_id`,
          )
          .all(horizonIso)
  ) as Array<Record<string, unknown>>;

  const activeRows = rawActiveRows
    .map((raw) => mapLocalSessionRow(raw, NO_USAGE_SHOWN))
    .filter((row) => isLiveActiveRow(row, nowMs));

  const activeById = new Map<string, LocalSessionRow>();
  for (const row of activeRows) {
    activeById.set(row.sessionId, row);
  }

  const rawLineageRows = db
    .prepare(
      `SELECT * FROM local_session
        WHERE ${DISPLAYABLE_SESSION_SQL}
          AND repo_id != ?
          AND (
            parent_session_id IS NOT NULL
            OR root_session_id IS NOT NULL
            OR depth > 0
            OR session_id IN (
              SELECT DISTINCT parent_session_id FROM local_session WHERE parent_session_id IS NOT NULL
              UNION
              SELECT DISTINCT root_session_id FROM local_session WHERE root_session_id IS NOT NULL
            )
          )`,
    )
    .all(NON_REPO_PROJECT_ID) as Array<Record<string, unknown>>;

  const allKnownSessions = new Map<string, LocalSessionRow>(activeById);
  for (const raw of rawLineageRows) {
    const mapped = mapLocalSessionRow(raw, NO_USAGE_SHOWN);
    allKnownSessions.set(mapped.sessionId, mapped);
  }

  const inferredParentByChild = new Map<string, string>();
  const fileTouches = new Map<string, FileTouchAcc>();

  const activeIds = [...activeById.keys()];
  for (let offset = 0; offset < activeIds.length; offset += SQLITE_IN_CHUNK_SIZE) {
    const chunk = activeIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const eventRows = db
      .prepare(
        `SELECT session_id, payload_json FROM local_event
          WHERE session_id IN (${placeholders})
            AND kind = 'tool.call'
          ORDER BY ${EVENT_TIME_SQL}, local_seq`,
      )
      .all(...chunk) as Array<{ session_id?: unknown; payload_json?: unknown }>;

    for (const rawEvent of eventRows) {
      const parsed = parseStoredEventStrictly(rawEvent.payload_json, NO_USAGE_SHOWN);
      if (parsed === null || parsed.kind !== "tool.call") continue;

      const sessionRow = activeById.get(parsed.sessionId);
      if (sessionRow === undefined) continue;

      const spawnedList: string[] = [];
      if (
        typeof parsed.spawnedSessionId === "string" &&
        parsed.spawnedSessionId.length > 0
      ) {
        spawnedList.push(parsed.spawnedSessionId);
      }
      if (Array.isArray(parsed.spawnedSessionIds)) {
        for (const childId of parsed.spawnedSessionIds) {
          if (
            typeof childId === "string" &&
            childId.length > 0 &&
            !spawnedList.includes(childId)
          ) {
            spawnedList.push(childId);
          }
        }
      }
      for (const childId of spawnedList) {
        if (childId === parsed.sessionId) continue;
        if (!inferredParentByChild.has(childId)) {
          inferredParentByChild.set(childId, parsed.sessionId);
        }
        if (!allKnownSessions.has(childId)) {
          const spawnedRaw = db
            .prepare(
              `SELECT * FROM local_session
                WHERE session_id = ? AND ${DISPLAYABLE_SESSION_SQL}`,
            )
            .get(childId) as Record<string, unknown> | undefined;
          if (spawnedRaw !== undefined) {
            allKnownSessions.set(childId, mapLocalSessionRow(spawnedRaw, NO_USAGE_SHOWN));
          }
        }
      }

      if (
        !classifyEditToolName(parsed.toolName) ||
        parsed.errored === true ||
        typeof parsed.fileId !== "string" ||
        parsed.fileId.length === 0
      ) {
        continue;
      }

      const key = `${sessionRow.repoId}\u0000${parsed.fileId}`;
      let touch = fileTouches.get(key);
      if (touch === undefined) {
        touch = {
          repoId: sessionRow.repoId,
          project: sessionRow.repoLabel,
          fileId: parsed.fileId,
          label: parsed.fileLabel ?? null,
          category: parsed.fileCategory ?? null,
          sessionIds: new Set<string>(),
          agents: new Set<AgentId>(),
          lastTouchedAt: storedTime(parsed.at),
          edits: 0,
        };
        fileTouches.set(key, touch);
      }
      touch.sessionIds.add(sessionRow.sessionId);
      touch.agents.add(sessionRow.agent);
      touch.edits += 1;
      const touchedAt = storedTime(parsed.at);
      if (touchedAt > touch.lastTouchedAt) {
        touch.lastTouchedAt = touchedAt;
      }
      if (touch.label === null && parsed.fileLabel !== undefined) {
        touch.label = parsed.fileLabel;
      }
      if (touch.category === null && parsed.fileCategory !== undefined) {
        touch.category = parsed.fileCategory;
      }
    }
  }

  const resolveLineage = buildLineageResolver(
    allKnownSessions,
    inferredParentByChild,
  );

  const collisionLimit = Math.max(
    1,
    Math.min(
      INTEGRITY_EVENT_LIMITS.activeCollisionsInOverview,
      options?.collisionLimit ?? DEFAULT_COLLISION_LIMIT,
    ),
  );

  const collidingFilesByRepo = new Map<string, Set<string>>();
  const rawCollisions: Array<{
    collision: ActiveFileCollision;
    sessionCount: number;
    lastTouchedAt: string;
    edits: number;
  }> = [];

  for (const touch of fileTouches.values()) {
    if (touch.sessionIds.size < 2) continue;

    let repoCollisions = collidingFilesByRepo.get(touch.repoId);
    if (repoCollisions === undefined) {
      repoCollisions = new Set<string>();
      collidingFilesByRepo.set(touch.repoId, repoCollisions);
    }
    repoCollisions.add(touch.fileId);

    const sortedSessionIds = [...touch.sessionIds].sort(cmp);
    const rootSet = new Set<string>();
    for (const sid of sortedSessionIds) {
      rootSet.add(resolveLineage(sid).rootId);
    }

    rawCollisions.push({
      collision: {
        fileId: touch.fileId,
        label: touch.label,
        category: touch.category,
        repoId: touch.repoId,
        project: touch.project,
        sessionIds: sortedSessionIds.slice(
          0,
          INTEGRITY_EVENT_LIMITS.maxCollisionSessionIds,
        ),
        agents: [...touch.agents].sort(cmp),
        sameRootTree: rootSet.size === 1,
      },
      sessionCount: touch.sessionIds.size,
      lastTouchedAt: touch.lastTouchedAt,
      edits: touch.edits,
    });
  }

  rawCollisions.sort(
    (a, b) =>
      b.sessionCount - a.sessionCount ||
      cmp(b.lastTouchedAt, a.lastTouchedAt) ||
      b.edits - a.edits ||
      cmp(a.collision.repoId, b.collision.repoId) ||
      cmp(a.collision.fileId, b.collision.fileId),
  );

  const activeFileCollisions = rawCollisions
    .slice(0, collisionLimit)
    .map((entry) => entry.collision);

  // Concurrent repositories (>= 2 sessions at work in the same repo). A session that waits
  // for the developer does no work, though its edits still collide.
  const activeSessionsByRepo = new Map<
    string,
    {
      project: string;
      sessions: LocalSessionRow[];
      agents: Set<AgentId>;
      lastEventAt: string;
    }
  >();

  for (const row of activeRows) {
    if (row.status === "needs-you") continue;
    let bucket = activeSessionsByRepo.get(row.repoId);
    if (bucket === undefined) {
      bucket = {
        project: row.repoLabel,
        sessions: [],
        agents: new Set<AgentId>(),
        lastEventAt: row.lastEventAt,
      };
      activeSessionsByRepo.set(row.repoId, bucket);
    }
    bucket.sessions.push(row);
    bucket.agents.add(row.agent);
    if (row.lastEventAt > bucket.lastEventAt) {
      bucket.lastEventAt = row.lastEventAt;
    }
    if (bucket.project === "" && row.repoLabel !== "") {
      bucket.project = row.repoLabel;
    }
  }

  const concurrentRepos = [...activeSessionsByRepo.entries()]
    .filter(([, bucket]) => bucket.sessions.length >= 2)
    .sort(
      (a, b) =>
        b[1].sessions.length - a[1].sessions.length ||
        (collidingFilesByRepo.get(b[0])?.size ?? 0) -
          (collidingFilesByRepo.get(a[0])?.size ?? 0) ||
        cmp(b[1].lastEventAt, a[1].lastEventAt) ||
        cmp(a[0], b[0]),
    )
    .slice(0, INTEGRITY_EVENT_LIMITS.concurrentReposInOverview)
    .map(([repoId, bucket]): ConcurrentRepoActivity => ({
      repoId,
      project: bucket.project,
      activeSessions: bucket.sessions.length,
      agents: [...bucket.agents].sort(cmp),
      overlappingFiles: collidingFilesByRepo.get(repoId)?.size ?? 0,
    }));

  // Subagent DAG execution trees grouped by effective rootSessionId
  const treesByRoot = new Map<
    string,
    Array<{ row: LocalSessionRow; depth: number }>
  >();

  for (const row of allKnownSessions.values()) {
    const lineage = resolveLineage(row.sessionId);
    let members = treesByRoot.get(lineage.rootId);
    if (members === undefined) {
      members = [];
      treesByRoot.set(lineage.rootId, members);
    }
    members.push({ row, depth: lineage.depth });
  }

  const windowCutoffMs =
    options?.windowMs !== undefined ? nowMs - options.windowMs : null;

  const candidateTrees: Array<{
    rootSessionId: string;
    repoId: string;
    rootEntry: { row: LocalSessionRow; depth: number };
    members: Array<{ row: LocalSessionRow; depth: number }>;
    activeNodes: number;
    maxDepth: number;
    lastEventAt: string;
    agents: Set<AgentId>;
  }> = [];

  for (const [rootSessionId, members] of treesByRoot.entries()) {
    const isRealTree =
      members.length >= 2 ||
      members.some(
        ({ row, depth }) =>
          depth > 0 ||
          (row.parentSessionId !== undefined && row.parentSessionId !== null) ||
          (row.rootSessionId !== undefined &&
            row.rootSessionId !== null &&
            row.rootSessionId !== row.sessionId) ||
          inferredParentByChild.has(row.sessionId),
      );
    if (!isRealTree) continue;

    members.sort(
      (a, b) =>
        (a.row.sessionId === rootSessionId ? -1 : 0) -
          (b.row.sessionId === rootSessionId ? -1 : 0) ||
        a.depth - b.depth ||
        cmp(a.row.startedAt, b.row.startedAt) ||
        cmp(a.row.sessionId, b.row.sessionId),
    );

    const rootEntry =
      members.find((m) => m.row.sessionId === rootSessionId) ?? members[0]!;
    const repoId = rootEntry.row.repoId;
    if (repoFilter !== null && repoId !== repoFilter) continue;

    let activeNodes = 0;
    let maxDepth = 0;
    let lastEventAt = "";
    const agents = new Set<AgentId>();

    for (const { row, depth } of members) {
      if (activeById.has(row.sessionId) && row.status !== "needs-you") {
        activeNodes += 1;
      }
      if (depth > maxDepth) {
        maxDepth = depth;
      }
      if (row.lastEventAt > lastEventAt) {
        lastEventAt = row.lastEventAt;
      }
      agents.add(row.agent);
    }

    const inWindow =
      windowCutoffMs !== null
        ? activeNodes > 0 || Date.parse(lastEventAt) >= windowCutoffMs
        : activeNodes > 0;
    if (!inWindow) continue;

    candidateTrees.push({
      rootSessionId,
      repoId,
      rootEntry,
      members,
      activeNodes,
      maxDepth,
      lastEventAt,
      agents,
    });
  }

  // Hydrate file touches, latest session.integrity winners, and session.delta
  // ship counts for all surviving tree members. Note: live tree cost computed
  // below is cumulative across all recorded events for active tree members
  // (distinct from overview's windowed cost delta, which sums only events
  // inside the overview window).
  const allTreeSessionIds = new Set<string>();
  for (const tree of candidateTrees) {
    for (const { row } of tree.members) {
      allTreeSessionIds.add(row.sessionId);
    }
  }

  const filesByTreeSession = new Map<string, Set<string>>();
  const latestIntegrityBySession = new Map<string, SessionIntegrityEvent>();
  const latestTokensBySession = new Map<string, SessionTokensEvent>();
  const perCallCostBySession = new Map<string, number>();
  const deltasByTreeSession = new Map<string, LandedRow[]>();

  const treeIdsList = [...allTreeSessionIds];
  for (let offset = 0; offset < treeIdsList.length; offset += SQLITE_IN_CHUNK_SIZE) {
    const chunk = treeIdsList.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT kind, payload_json FROM local_event
          WHERE session_id IN (${placeholders})
            AND kind IN ('tool.call', 'session.tokens', 'session.integrity', 'session.delta')
          ORDER BY at, local_seq`,
      )
      .all(...chunk) as Array<{ kind?: unknown; payload_json?: unknown }>;

    for (const rawEvent of rows) {
      const parsed = parseStoredEventStrictly(rawEvent.payload_json, usage);
      if (parsed === null) continue;

      if (parsed.kind === "tool.call") {
        if (typeof parsed.fileId === "string" && parsed.fileId.length > 0) {
          let files = filesByTreeSession.get(parsed.sessionId);
          if (files === undefined) {
            files = new Set<string>();
            filesByTreeSession.set(parsed.sessionId, files);
          }
          files.add(parsed.fileId);
        }
        const sessionRow = allKnownSessions.get(parsed.sessionId);
        const caps = resolveCapabilities(sessionRow?.agent ?? "unknown", undefined);
        if (pricesPerCall(caps)) {
          if (parsed.models !== undefined && parsed.models.length > 0) {
            const priced = priceModels(parsed.models);
            if (priced.priced) {
              perCallCostBySession.set(
                parsed.sessionId,
                (perCallCostBySession.get(parsed.sessionId) ?? 0) + priced.costUsd,
              );
            }
          } else if (parsed.costUsd > 0) {
            perCallCostBySession.set(
              parsed.sessionId,
              (perCallCostBySession.get(parsed.sessionId) ?? 0) + parsed.costUsd,
            );
          }
        }
      } else if (parsed.kind === "session.tokens") {
        const existing = latestTokensBySession.get(parsed.sessionId);
        if (existing === undefined || isNewerByAtAndId(parsed, existing)) {
          latestTokensBySession.set(parsed.sessionId, parsed);
        }
      } else if (parsed.kind === "session.integrity") {
        const existing = latestIntegrityBySession.get(parsed.sessionId);
        if (existing === undefined || isNewerByAtAndId(parsed, existing)) {
          latestIntegrityBySession.set(parsed.sessionId, parsed);
        }
      } else if (parsed.kind === "session.delta") {
        const deltas = deltasByTreeSession.get(parsed.sessionId) ?? [];
        deltasByTreeSession.set(parsed.sessionId, deltas);
        deltas.push(parsed);
      }
    }
  }

  // What an agent could report decides whether its receipt may enter a rate.
  const declaredBySession = new Map<string, SessionCapabilities | undefined>();
  const receiptIds = [...latestIntegrityBySession.keys()];
  for (let offset = 0; offset < receiptIds.length; offset += SQLITE_IN_CHUNK_SIZE) {
    const chunk = receiptIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
    for (const [sessionId, declared] of readLocalDeclaredCapabilitiesIn(db, chunk)) {
      declaredBySession.set(sessionId, declared);
    }
  }

  const measuredCostByTreeSession = new Map<string, number>(perCallCostBySession);
  for (const [sid, tokEvent] of latestTokensBySession.entries()) {
    let sum = 0;
    let priced = false;
    for (const model of tokEvent.models) {
      const res = priceModelUsage(model.model, {
        inputTokens: model.inputTokens,
        outputTokens: model.outputTokens,
        cacheReadTokens: model.cacheReadTokens,
        cacheWriteTokens: model.cacheWriteTokens,
      });
      if (res.priced) {
        sum += res.costUsd;
        priced = true;
      }
    }
    if (priced) {
      measuredCostByTreeSession.set(
        sid,
        (measuredCostByTreeSession.get(sid) ?? 0) + sum,
      );
    }
  }

  const rawTrees: Array<{
    summary: WithUsageCounting<SubagentTreeSummary>;
    lastEventAt: string;
  }> = [];

  for (const tree of candidateTrees) {
    const directChildrenByParent = new Map<string, number>();
    const touchingSessions = new Set<string>();
    const sessionsByTreeFile = new Map<string, Set<string>>();
    let totalCostSum = 0;
    let sawTreeCost = false;
    const leftOut = new LeftOutUsage();
    let evaluatedNodes = 0;
    let cleanNodes = 0;
    let verifiedNodes = 0;
    let shipDeterminableNodes = 0;
    let shippedNodes = 0;

    for (const { row } of tree.members) {
      leftOut.noteSession(usage.session(row));
      const effectiveParent =
        row.parentSessionId ?? inferredParentByChild.get(row.sessionId);
      if (effectiveParent !== undefined && effectiveParent !== null && effectiveParent !== "") {
        directChildrenByParent.set(
          effectiveParent,
          (directChildrenByParent.get(effectiveParent) ?? 0) + 1,
        );
      }

      const touched = filesByTreeSession.get(row.sessionId);
      if (touched && touched.size > 0) {
        touchingSessions.add(row.sessionId);
        for (const fileId of touched) {
          let sids = sessionsByTreeFile.get(fileId);
          if (!sids) {
            sids = new Set<string>();
            sessionsByTreeFile.set(fileId, sids);
          }
          sids.add(row.sessionId);
        }
      }

      const measuredCost = measuredCostByTreeSession.get(row.sessionId);
      if (typeof measuredCost === "number" && Number.isFinite(measuredCost)) {
        totalCostSum += measuredCost;
        sawTreeCost = true;
      }

      const winner = latestIntegrityBySession.get(row.sessionId);
      if (
        winner !== undefined &&
        countsInCleanRate(
          winner.receipt,
          resolveCapabilities(row.agent, declaredBySession.get(row.sessionId)).verification,
        )
      ) {
        evaluatedNodes += 1;
        if (winner.receipt.status === "clean") cleanNodes += 1;
        if (
          hasPassingCheck(winner.receipt) &&
          winner.receipt.lastVerificationPassed === true &&
          winner.receipt.unverifiedEditsAfterCheck === 0
        ) {
          verifiedNodes += 1;
        }
      }

      const commitsLanded = commitsLandedIn(deltasByTreeSession.get(row.sessionId) ?? []);
      if (commitsLanded !== null) {
        shipDeterminableNodes += 1;
        if (commitsLanded > 0) shippedNodes += 1;
      }
    }

    let fanOut = 0;
    for (const count of directChildrenByParent.values()) {
      if (count > fanOut) fanOut = count;
    }

    let siblingCollisionRate: number | null = null;
    if (sessionsByTreeFile.size > 0 && touchingSessions.size >= 2) {
      let collidingTreeFiles = 0;
      for (const sids of sessionsByTreeFile.values()) {
        if (sids.size >= 2) collidingTreeFiles += 1;
      }
      siblingCollisionRate = collidingTreeFiles / sessionsByTreeFile.size;
    }

    rawTrees.push({
      summary: {
        rootSessionId: tree.rootSessionId,
        repoId: tree.repoId,
        project: tree.rootEntry.row.repoLabel,
        rootAgent: tree.rootEntry.row.agent,
        totalNodes: tree.members.length,
        activeNodes: tree.activeNodes,
        maxDepth: tree.maxDepth,
        fanOut,
        siblingCollisionRate,
        totalCostUsd: sawTreeCost && !leftOut.any ? totalCostSum : null,
        evaluatedNodes,
        cleanNodes,
        cleanRate: evaluatedNodes > 0 ? cleanNodes / evaluatedNodes : null,
        verifiedNodes,
        verifiedRate: evaluatedNodes > 0 ? verifiedNodes / evaluatedNodes : null,
        shipDeterminableNodes,
        shippedNodes,
        shipRate:
          shipDeterminableNodes > 0 ? shippedNodes / shipDeterminableNodes : null,
        agents: [...tree.agents].sort(cmp),
        sessionIds: tree.members
          .map((m) => m.row.sessionId)
          .slice(0, INTEGRITY_EVENT_LIMITS.maxTreeSessionIds),
        ...leftOut.field(),
      },
      lastEventAt: tree.lastEventAt,
    });
  }

  rawTrees.sort(
    (a, b) =>
      b.summary.activeNodes - a.summary.activeNodes ||
      b.summary.totalNodes - a.summary.totalNodes ||
      cmp(b.lastEventAt, a.lastEventAt) ||
      cmp(a.summary.rootSessionId, b.summary.rootSessionId),
  );

  const subagentTrees = rawTrees
    .slice(0, INTEGRITY_EVENT_LIMITS.subagentTreesInOverview)
    .map((entry) => entry.summary);

  return {
    activeFileCollisions,
    concurrentRepos,
    subagentTrees,
  };
}
