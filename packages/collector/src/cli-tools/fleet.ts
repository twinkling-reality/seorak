/**
 * `seorak fleet` - live multi-agent session tree and file-collision inspection.
 */
import { ABANDONED_THRESHOLD_MS, type ToolCallEvent } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { repoIdentityForReading } from "../git.ts";
import { boardSummary, localSessionRowToSummary, waitingList } from "../local-projection.ts";
import { withExistingHistory, withReadSnapshot } from "../local-readings/history.ts";
import { LINEAGE_LEVELS } from "../local-readings/preflight-parts.ts";
import { resolveTreeRootId } from "../local-readings/row-order.ts";
import { readLocalIntegrationSessionIn } from "../local-integration-store.ts";
import { EVENT_TIME_SQL } from "../local-store/event-time.ts";
import {
  DISPLAYABLE_SESSION_SQL,
  mapLocalSessionRow,
  type LocalSessionRow,
} from "../local-store.ts";
import { collectorDir } from "../paths.ts";
import { FLEET_FLAGS, validateFlags } from "./shared.ts";
import { NO_USAGE_SHOWN } from "../usage-counting.ts";


export interface CliFleetTree {
  rootSessionId: string;
  repoLabel: string;
  rootAgent: string;
  totalNodes: number;
  activeNodes: number;
  maxDepth: number;
  agents: string[];
  sessionIds: string[];
}

export interface CliFleetResult {
  /** Sessions at work, and how many of them are subagents. */
  activeCount: number;
  subagentCount: number;
  /** Sessions that wait for the developer. They do no work, so neither count above has them. */
  awaitingInputCount: number;
  /** The live board: the sessions at work and those that wait. */
  activeSessions: Array<{
    sessionId: string;
    agent: string;
    repoLabel: string;
    status: string;
    awaitingInput: boolean;
    waitingSeconds: number | null;
    startedAt: string;
    lastEventAt: string;
    parentSessionId: string | null;
    rootSessionId: string | null;
    depth: number;
    toolCallCount: number;
  }>;
  trees: CliFleetTree[];
  collisions: Array<{
    repoLabel: string;
    fileLabel: string | null;
    category: string | null;
    sessionIds: string[];
    agents: string[];
    sameRootTree: boolean;
  }>;
}

export function buildCliFleet(options: {
  cwd?: string;
  directory?: string;
  nowMs?: number;
} = {}): CliFleetResult {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const activeCutoffIso = new Date(nowMs - ABANDONED_THRESHOLD_MS).toISOString();
  const scopeRepo =
    options.cwd !== undefined ? repoIdentityForReading(options.cwd) : null;

  return withExistingHistory(
    options.directory,
    (database) => {
      const conditions = [
        DISPLAYABLE_SESSION_SQL,
        "ended_at IS NULL",
        "last_event_at > ?",
        "last_event_at <= ?",
      ];
      const values: Array<string | number> = [activeCutoffIso, nowIso];
      if (scopeRepo !== null) {
        conditions.push("repo_id = ?");
        values.push(scopeRepo.repoId);
      }
      const list = (sqlTail: string, binds: Array<string | number>) =>
        (
          database
            .prepare(
              `SELECT * ${sqlTail}
                ORDER BY last_event_at DESC, session_id ASC
                LIMIT 200`,
            )
            .all(...binds) as Array<Record<string, unknown>>
        ).map((row) => mapLocalSessionRow(row, NO_USAGE_SHOWN));
      const waiting = waitingList(nowMs);

      // `waitingRows` fell silent longer ago and only wait for the developer. They are
      // listed after the others, but no tree and no collision below counts them. One
      // snapshot, or a session that is answered between the two lists is in neither.
      const { rows, waitingRows } = withReadSnapshot(database, () => ({
        rows: list(`FROM local_session WHERE ${conditions.join(" AND ")}`, values),
        waitingRows: list(
          `${waiting.sqlTail}${scopeRepo === null ? "" : " AND repo_id = ?"}`,
          scopeRepo === null ? waiting.horizons : [...waiting.horizons, scopeRepo.repoId],
        ),
      }));

      const lineage = new Map<
        string,
        { parentSessionId?: string | null; rootSessionId?: string | null }
      >();
      const sessionById = new Map(rows.map((row) => [row.sessionId, row]));
      for (const row of [...rows, ...waitingRows]) {
        lineage.set(row.sessionId, {
          parentSessionId: row.parentSessionId ?? null,
          rootSessionId: row.rootSessionId ?? null,
        });
      }

      // The sessions above each active one, as far up as the preflights read. A session
      // that is loaded already does not end the way: the walk that loaded it may have.
      for (const row of rows) {
        let parentId = row.parentSessionId ?? null;
        for (let level = 0; level < LINEAGE_LEVELS && parentId; level += 1) {
          const ancestor: LocalSessionRow | null =
            sessionById.get(parentId) ?? readLocalIntegrationSessionIn(database, parentId);
          if (ancestor === null) break;
          sessionById.set(ancestor.sessionId, NO_USAGE_SHOWN.session(ancestor));
          lineage.set(ancestor.sessionId, {
            parentSessionId: ancestor.parentSessionId ?? null,
            rootSessionId: ancestor.rootSessionId ?? null,
          });
          parentId = ancestor.parentSessionId ?? null;
        }
      }

      const activeEntries = rows
        .map((row) => ({
          row,
          summary: localSessionRowToSummary(row, nowMs, null),
        }))
        .filter((e) => e.summary.status !== "ended");

      const waitingEntries = waitingRows.map((row) => ({
        row,
        summary: boardSummary(row, nowMs, null),
      }));

      const activeSessions = [...activeEntries, ...waitingEntries].map(({ row, summary }) => {
        const awaitingInput = summary.awaitingInput === true;
        const lastMs = Date.parse(row.lastEventAt);
        const waitingSeconds =
          awaitingInput && Number.isFinite(lastMs)
            ? Math.max(0, Math.round((nowMs - lastMs) / 1_000))
            : null;
        return {
          sessionId: row.sessionId,
          agent: row.agent,
          repoLabel: row.repoLabel,
          status: summary.status,
          awaitingInput,
          waitingSeconds,
          startedAt: row.startedAt,
          lastEventAt: row.lastEventAt,
          parentSessionId: row.parentSessionId ?? null,
          rootSessionId: resolveTreeRootId(row.sessionId, lineage),
          depth: row.depth ?? 0,
          toolCallCount: row.toolCallCount,
        };
      });
      const atWork = activeSessions.filter((s) => !s.awaitingInput);
      const atWorkIds = new Set(atWork.map((s) => s.sessionId));
      const subagentCount = atWork.filter((s) => s.parentSessionId !== null).length;

      const treeNodesByRoot = new Map<string, LocalSessionRow[]>();
      for (const node of sessionById.values()) {
        const rootId = resolveTreeRootId(node.sessionId, lineage);
        const list = treeNodesByRoot.get(rootId) ?? [];
        list.push(node);
        treeNodesByRoot.set(rootId, list);
      }

      const trees: CliFleetTree[] = [];
      for (const [rootId, nodes] of treeNodesByRoot) {
        const hasSubagent = nodes.some(
          (n) =>
            Boolean(n.parentSessionId) ||
            (n.depth ?? 0) > 0 ||
            nodes.length > 1,
        );
        if (!hasSubagent) continue;
        const rootNode = sessionById.get(rootId) ?? nodes[0]!;
        const activeNodes = nodes.filter((n) => atWorkIds.has(n.sessionId)).length;
        if (activeNodes === 0) continue;
        const maxDepth = Math.max(...nodes.map((n) => n.depth ?? 0));
        trees.push({
          rootSessionId: rootId,
          repoLabel: rootNode.repoLabel,
          rootAgent: rootNode.agent,
          totalNodes: nodes.length,
          activeNodes,
          maxDepth,
          agents: [...new Set(nodes.map((n) => n.agent))].sort(),
          sessionIds: nodes.map((n) => n.sessionId),
        });
      }

      const collisions: CliFleetResult["collisions"] = [];
      if (activeEntries.length >= 2) {
        const activeById = new Map(
          activeEntries.map((e) => [e.row.sessionId, e.row]),
        );
        const placeholders = activeEntries.map(() => "?").join(", ");
        const callRows = database
          .prepare(
            `SELECT session_id, payload_json FROM local_event
              WHERE kind = 'tool.call'
                AND session_id IN (${placeholders})
                AND ${EVENT_TIME_SQL} <= ?
              ORDER BY ${EVENT_TIME_SQL} DESC, local_seq DESC
              LIMIT 10000`,
          )
          .all(
            ...activeEntries.map((e) => e.row.sessionId),
            nowIso,
          ) as Array<{ session_id: string; payload_json: string }>;

        const fileMap = new Map<
          string,
          {
            repoLabel: string;
            fileLabel: string | null;
            category: string | null;
            sessionIds: Set<string>;
          }
        >();
        for (const raw of callRows) {
          const active = activeById.get(raw.session_id);
          if (!active) continue;
          try {
            const parsed = parseSessionEvent(JSON.parse(raw.payload_json));
            if (
              parsed?.kind === "tool.call" &&
              parsed.errored !== true &&
              typeof parsed.fileId === "string" &&
              parsed.fileId.length > 0
            ) {
              const key = `${active.repoId}\0${parsed.fileId}`;
              let entry = fileMap.get(key);
              if (!entry) {
                entry = {
                  repoLabel: active.repoLabel,
                  fileLabel: parsed.fileLabel ?? null,
                  category: parsed.fileCategory ?? null,
                  sessionIds: new Set(),
                };
                fileMap.set(key, entry);
              } else if (entry.fileLabel === null && parsed.fileLabel) {
                entry.fileLabel = parsed.fileLabel;
              }
              entry.sessionIds.add(active.sessionId);
            }
          } catch {
            // Corrupt row skipped.
          }
        }
        for (const entry of fileMap.values()) {
          if (entry.sessionIds.size < 2) continue;
          const ids = [...entry.sessionIds];
          const agents = [
            ...new Set(ids.map((id) => activeById.get(id)!.agent)),
          ].sort();
          const roots = new Set(ids.map((id) => resolveTreeRootId(id, lineage)));
          collisions.push({
            repoLabel: entry.repoLabel,
            fileLabel: entry.fileLabel,
            category: entry.category,
            sessionIds: ids,
            agents,
            sameRootTree: roots.size === 1,
          });
        }
      }

      return {
        activeCount: atWork.length,
        subagentCount,
        awaitingInputCount: activeSessions.length - atWork.length,
        activeSessions,
        trees,
        collisions,
      };
    },
    () => ({
      activeCount: 0,
      subagentCount: 0,
      awaitingInputCount: 0,
      activeSessions: [],
      trees: [],
      collisions: [],
    }),
  );
}

export function formatWaitDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 60) {
    return `${Math.max(0, Math.round(seconds))}s`;
  }
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

export function formatFleetLines(result: CliFleetResult): string[] {
  const awaitingNote =
    result.awaitingInputCount > 0
      ? ` ${result.awaitingInputCount} waiting on you,`
      : "";
  const subagentWord = result.subagentCount === 1 ? "subagent" : "subagents";
  const lines = [
    `seorak fleet: ${result.activeCount} active sessions (${result.subagentCount} ${subagentWord}),${awaitingNote} ${result.trees.length} trees, ${result.collisions.length} file collisions`,
  ];

  // Order sessions as parent -> children trees so indented subagents always sit
  // directly beneath their parent rather than under an unrelated root.
  const byId = new Map(result.activeSessions.map((s) => [s.sessionId, s]));
  const childrenByParent = new Map<string, typeof result.activeSessions>();
  const roots: typeof result.activeSessions = [];
  for (const s of result.activeSessions) {
    const pid = s.parentSessionId && byId.has(s.parentSessionId) && s.parentSessionId !== s.sessionId
      ? s.parentSessionId
      : null;
    if (pid) {
      const bucket = childrenByParent.get(pid) ?? [];
      bucket.push(s);
      childrenByParent.set(pid, bucket);
    } else {
      roots.push(s);
    }
  }
  const ordered: Array<{ session: (typeof result.activeSessions)[number]; depth: number }> = [];
  const visited = new Set<string>();
  const walk = (session: (typeof result.activeSessions)[number], depth: number) => {
    if (visited.has(session.sessionId)) return;
    visited.add(session.sessionId);
    ordered.push({ session, depth });
    for (const child of childrenByParent.get(session.sessionId) ?? []) {
      walk(child, depth + 1);
    }
  };
  for (const root of roots) walk(root, root.depth);
  for (const s of result.activeSessions) {
    if (!visited.has(s.sessionId)) walk(s, s.depth);
  }

  for (const { session: s, depth } of ordered) {
    const indent = "  ".repeat(Math.min(4, depth + 1));
    const lineageNote = s.parentSessionId ? ` -> parent ${s.parentSessionId}` : "";
    const waitNote =
      s.awaitingInput && s.waitingSeconds !== null
        ? ` [waiting on you for ${formatWaitDuration(s.waitingSeconds)}]`
        : s.awaitingInput
          ? " [waiting on you]"
          : "";
    lines.push(
      `${indent}${s.agent} [${s.status}] in ${s.repoLabel} (${s.sessionId}, ${s.toolCallCount} calls)${waitNote}${lineageNote}`,
    );
  }
  for (const c of result.collisions) {
    const relation = c.sameRootTree ? "same tree" : "independent sessions";
    const target = c.fileLabel ?? c.category ?? "file";
    lines.push(
      `  collision in ${c.repoLabel} (${target}, ${relation}): ${c.agents.join(", ")}`,
    );
  }
  return lines;
}

export async function cmdFleet(
  extraPositionals: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  if (extraPositionals.length > 0) {
    console.error(`✘ unexpected fleet argument: ${extraPositionals[0]}`);
    return 1;
  }
  const flagError = validateFlags(flags, FLEET_FLAGS, "fleet");
  if (flagError) {
    console.error(`✘ ${flagError}`);
    return 1;
  }
  const intervalRaw =
    typeof flags.interval === "string" ? Number(flags.interval) : 3;
  if (
    flags.interval !== undefined &&
    (!Number.isFinite(intervalRaw) || intervalRaw < 1 || intervalRaw > 60)
  ) {
    console.error("✘ --interval must be between 1 and 60 seconds");
    return 1;
  }
  const cwd =
    flags.all === true
      ? undefined
      : typeof flags.cwd === "string"
        ? flags.cwd
        : undefined;

  const renderOnce = (): CliFleetResult => {
    const result = buildCliFleet({
      ...(cwd === undefined ? {} : { cwd }),
      directory: collectorDir(),
    });
    if (flags.json === true) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const line of formatFleetLines(result)) console.log(line);
    }
    return result;
  };

  if (flags.watch !== true) {
    renderOnce();
    return 0;
  }

  // Passive read-only watch loop (ADR 008: observes SQLite only, never controls agents).
  const intervalMs = Math.round(intervalRaw * 1_000);
  const drawFrame = () => {
    if (process.stdout.isTTY && flags.json !== true) {
      process.stdout.write("\x1b[2J\x1b[H");
    }
    renderOnce();
    if (flags.json !== true) {
      console.log(`\n(watching every ${intervalRaw}s, press Ctrl+C to stop)`);
    }
  };
  drawFrame();
  await new Promise<void>((resolve) => {
    const timer = setInterval(drawFrame, intervalMs);
    const stop = () => {
      clearInterval(timer);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
  return 0;
}
