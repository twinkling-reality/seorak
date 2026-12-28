import { lstatSync } from "node:fs";
import { IDLE_THRESHOLD_MS, type ResourceKind } from "@seorak/types";
import { liveSessionHosts } from "../capacity-processes.ts";
import {
  ATTRIBUTION_STRENGTH,
  commandSegments,
  correlatedCommand,
  ownerState,
  pickSession,
  preferOwner,
  recordedSessions,
  type HostLiveness,
} from "./attribution.ts";
import { groupFingerprint } from "./classifier.ts";
import { resourceIdFor } from "./ids.ts";
import { refreshLeaks } from "./leaks.ts";
import { layerFor, type ResourceLocation } from "./model.ts";
import {
  isWithin,
  type PlatformAdapter,
  type ProcessRecord,
  type ProcessSnapshot,
} from "./platform/types.ts";
import {
  CORRELATION_WINDOW_MS,
  LEAK_LOOKBACK_MS,
  OTHER_TEMP_LABEL,
  OTHER_TEMP_REASONS,
  OWNERS_PAGE,
  TEMP_CHUNK,
  emptyBytes,
  freshClassification,
  iso,
  labelOf,
  ownerFor,
  readHasFailed,
  rollUpGroups,
  sameOwner,
  unverifiedGroup,
  upsertChanged,
  type CycleState,
  type ScanPassInput,
  type ScanPassResult,
} from "./scanner-state.ts";
import type { CommandWindow, HistorySessions, SessionView } from "./sessions.ts";
import type { ResourceRecord, ResourceStore } from "./store.ts";
import {
  listTemp,
  tempMembers,
  type Candidate,
  type DiscoveryContext,
  type RegisteredRepo,
  type TempListing,
} from "./tools/index.ts";

/** Write one discovered path, keeping what is known about it while it is the same item. */
export function upsertCandidate(store: ResourceStore, adapter: PlatformAdapter, candidate: Candidate, nowMs: number): boolean {
  let stat;
  try {
    stat = lstatSync(candidate.path);
  } catch {
    return false; // Gone between discovery and now; the sweep will see it.
  }
  const location: ResourceLocation = { type: "path", path: candidate.path };
  const resourceId = resourceIdFor(candidate.kind, location);
  const existing = store.getResource(resourceId);
  const same = existing !== null && existing.device === stat.dev && existing.inode === stat.ino;
  const birth = same ? existing.bornAt : adapter.birthTimeMs(candidate.path);
  const record: ResourceRecord = {
    resourceId,
    kind: candidate.kind,
    tool: candidate.tool,
    scope: candidate.scope,
    repoId: candidate.repoId,
    repoLabel: candidate.repoLabel,
    location,
    root: candidate.root,
    device: stat.dev,
    inode: stat.ino,
    label: labelOf(candidate.label),
    layer: layerFor(candidate.kind, candidate.scope),
    ruleId: candidate.ruleId,
    pattern: candidate.pattern,
    owner: same ? existing.owner : ownerFor(candidate.ruleId),
    bytes: same ? existing.bytes : emptyBytes(),
    cloneGroup: same ? existing.cloneGroup : null,
    group: null,
    firstSeenAt: existing?.firstSeenAt ?? iso(nowMs),
    bornAt: typeof birth === "number" ? iso(birth) : birth,
    lastActivityAt: same ? existing.lastActivityAt : null,
    lastSeenAt: iso(nowMs),
    goneAt: null,
    classification: { state: "needs_review", reasons: ["unverified"], checkedAt: iso(nowMs), fingerprint: "" },
    fix: null,
    prevent: null,
    facts: same ? existing.facts : {},
  };
  if (same) {
    record.classification = existing.classification;
    record.fix = existing.fix;
    record.prevent = existing.prevent;
  } else {
    Object.assign(record, freshClassification(record, nowMs));
  }
  store.upsertResource(record);
  return true;
}

/** The session hosts the processes phase reads from one process table. */
export interface ProcessHosts {
  sessionByPid: Map<number, string>;
  views: Map<string, SessionView>;
  live: string[];
  read: boolean;
}

/**
 * The session hosts running among `table`, read as the runner reads its own
 * (runner.ts, `hostBindingsFor`).
 */
export function processHosts(source: HistorySessions | null, table: readonly ProcessRecord[]): ProcessHosts {
  if (source === null) return { sessionByPid: new Map(), views: new Map(), live: [], read: false };
  const exact = source.hostBindingsFor(table.map((row) => row.pid));
  const read = exact !== null && !readHasFailed(source);
  if (exact === null) return { sessionByPid: new Map(), views: new Map(), live: [], read: false };
  const live = liveSessionHosts(
    table.map((p) => ({ pid: p.pid, ppid: p.ppid, rssBytes: p.rssBytes, elapsedSeconds: 0, startedAtMs: p.startedAtMs, args: "" })),
    exact,
  );
  const views = source.sessions([...live.keys()]);
  const lastEvent = (sessionId: string) => views.get(sessionId)?.lastEventAtMs ?? -Infinity;
  const newestFirst = [...live].sort(([a], [b]) => lastEvent(b) - lastEvent(a) || (a < b ? -1 : a > b ? 1 : 0));
  const sessionByPid = new Map<number, string>();
  for (const [sessionId, pid] of newestFirst) if (!sessionByPid.has(pid)) sessionByPid.set(pid, sessionId);
  return {
    sessionByPid,
    views,
    live: [...live.keys()],
    read,
  };
}

export interface ProcessRow {
  kind: Extract<ResourceKind, "process" | "mcp_server">;
  process: ProcessRecord;
  tool: string;
  label: string;
  repo: RegisteredRepo | null;
}

/**
 * The processes that are resources: stdio MCP servers, headless Chrome, and
 * anything else this user runs whose working directory is inside a
 * registered repository, one of its worktrees, or the temp dir.
 */
export function processRows(
  snapshot: ProcessSnapshot,
  context: DiscoveryContext,
  worktrees: ReadonlyMap<string, string>,
  sessionHostPids: ReadonlySet<number>,
): ProcessRow[] {
  const byPid = new Map(snapshot.processes.map((p) => [p.pid, p]));
  const ours = (p: ProcessRecord) => {
    for (let hop = 0, pid: number | undefined = p.pid; pid !== undefined && hop < 64; hop += 1) {
      if (pid === process.pid) return true;
      pid = byPid.get(pid)?.ppid;
    }
    return false;
  };
  const repoOf = (cwd: string): RegisteredRepo | null => {
    for (const repo of context.repos) if (isWithin(cwd, repo.toplevel)) return repo;
    for (const [path, repoId] of worktrees) {
      if (isWithin(cwd, path)) return context.repos.find((repo) => repo.repoId === repoId) ?? null;
    }
    return null;
  };
  const picked = new Map<number, ProcessRow>();
  for (const p of snapshot.processes) {
    if (context.uid !== null && p.uid !== context.uid) continue;
    if (sessionHostPids.has(p.pid) || p.shell || ours(p)) continue;
    if (p.stdioMcpServer) {
      picked.set(p.pid, { kind: "mcp_server", process: p, tool: "unknown", label: `${p.command} MCP server`, repo: null });
      continue;
    }
    if (p.command === "chrome:headless") {
      picked.set(p.pid, { kind: "process", process: p, tool: "chrome", label: "chrome:headless", repo: null });
      continue;
    }
    const cwd = snapshot.cwd.get(p.pid);
    if (cwd === undefined) continue;
    const repo = repoOf(cwd);
    if (repo !== null) {
      picked.set(p.pid, { kind: "process", process: p, tool: "unknown", label: `${p.command} in ${repo.repoLabel}`, repo });
    } else if (context.tempDir !== null && cwd !== context.tempDir && isWithin(cwd, context.tempDir)) {
      picked.set(p.pid, { kind: "process", process: p, tool: "unknown", label: `${p.command} in $TMP`, repo: null });
    }
  }
  return [...picked.values()].filter((row) => !picked.has(row.process.ppid));
}

export function upsertLoad(
  store: ResourceStore,
  kind: ResourceKind,
  location: ResourceLocation,
  row: ProcessRow,
  label: string,
  nowMs: number,
  lineage: ResourceRecord["owner"] | null,
): string {
  const resourceId = resourceIdFor(kind, location);
  const existing = store.getResource(resourceId);
  const scope = row.repo === null ? "machine" : "project";
  const record: ResourceRecord = {
    resourceId,
    kind,
    tool: row.tool,
    scope,
    repoId: row.repo?.repoId ?? null,
    repoLabel: row.repo?.repoLabel ?? null,
    location,
    root: null,
    device: null,
    inode: null,
    label: labelOf(label),
    layer: layerFor(kind, scope),
    ruleId: null,
    pattern: null,
    owner: lineage === null ? (existing?.owner ?? ownerFor(null)) : preferOwner(existing?.owner ?? ownerFor(null), lineage),
    bytes: { apparent: null, private: row.process.rssBytes, basis: "rss", measuredAt: iso(nowMs), topMtimeMs: null },
    cloneGroup: null,
    group: null,
    firstSeenAt: existing?.firstSeenAt ?? iso(nowMs),
    bornAt: iso(row.process.startedAtMs),
    lastActivityAt: null,
    lastSeenAt: iso(nowMs),
    goneAt: null,
    classification: existing?.classification ?? { state: "needs_review", reasons: ["unverified"], checkedAt: iso(nowMs), fingerprint: "" },
    fix: existing?.fix ?? null,
    prevent: existing?.prevent ?? null,
    facts: existing?.facts ?? {},
  };
  if (existing === null) {
    Object.assign(record, freshClassification(record, nowMs));
    store.upsertResource(record);
  } else {
    upsertChanged(store, existing, record, nowMs);
  }
  return resourceId;
}

/**
 * One page of the owners phase: recorded evidence from Claude Code's
 * transcript folders, correlation with heavy command runs for items no
 * stronger evidence names, and every owner's state refreshed.
 */
export async function ownersStep(input: ScanPassInput, cycle: CycleState, nowMs: number): Promise<boolean> {
  const { store, context } = input;
  const source = input.sessions?.() ?? null;
  if (source === null) return true;
  try {
    const page = store.db
      .prepare(
        "SELECT resource_id FROM resource WHERE gone_at IS NULL AND location_type <> 'group' AND resource_id > ? ORDER BY resource_id LIMIT ?",
      )
      .all(cycle.ownersAfter ?? "", OWNERS_PAGE) as Array<{ resource_id: string }>;
    if (page.length === 0) return true;
    const records = page.map((row) => store.getResource(row.resource_id)).filter((record): record is ResourceRecord => record !== null);
    const segments = commandSegments(source.commands(nowMs - CORRELATION_WINDOW_MS, nowMs), nowMs);
    const liveHosts: ReadonlySet<string> | null = cycle.hosts === null ? null : new Set(cycle.hosts.live);

    const evidence = records.map((record) => {
      const path = record.location.type === "path" ? record.location.path : null;
      let recorded: string[] = [];
      if (path !== null && !context.isProtected(path)) {
        if (record.kind === "worktree") recorded = recordedSessions(context.home, path);
        else if (record.kind === "agent_data" && record.tool === "claude-code" && record.scope === "project") {
          recorded = recordedSessions(context.home, path, { transcriptFolder: true });
        }
      }
      const bornMs = record.bornAt === null ? Number.NaN : Date.parse(record.bornAt);
      const correlated =
        ATTRIBUTION_STRENGTH[record.owner.attribution] < ATTRIBUTION_STRENGTH.correlated &&
        Number.isFinite(bornMs) &&
        bornMs >= nowMs - CORRELATION_WINDOW_MS
          ? correlatedCommand(segments, bornMs)
          : null;
      return { record, recorded, correlated };
    });
    const ids = new Set<string>();
    for (const item of evidence) {
      if (item.record.owner.sessionId !== null) ids.add(item.record.owner.sessionId);
      for (const id of item.recorded) ids.add(id);
      if (item.correlated?.sessionId) ids.add(item.correlated.sessionId);
    }
    const views = source.sessions([...ids]);
    const bound = liveHosts === null ? null : source.boundSessionIds([...ids]);
    const hosts: HostLiveness | null = liveHosts !== null && bound !== null ? { live: liveHosts, bound } : null;
    const readFailed = readHasFailed(source) || (liveHosts !== null && bound === null);
    const isLive = (id: string) =>
      liveHosts?.has(id) === true || nowMs - (views.get(id)?.lastEventAtMs ?? Number.NEGATIVE_INFINITY) < IDLE_THRESHOLD_MS;

    store.transaction(() => {
      for (const { record, recorded, correlated } of evidence) {
        let owner = record.owner;
        let facts = record.facts;
        const pick = pickSession(recorded, views, isLive);
        if (pick !== null) {
          owner = preferOwner(owner, { sessionId: pick, agent: views.get(pick)?.agent ?? "claude-code", attribution: "recorded", state: owner.state, command: null });
        }
        if (correlated !== null) {
          const candidate: ResourceRecord["owner"] = {
            sessionId: correlated.sessionId,
            agent: correlated.agent,
            attribution: "correlated",
            state: owner.state,
            command: correlated.command,
          };
          const chosen = preferOwner(owner, candidate);
          if (chosen === candidate) {
            owner = chosen;
            facts = { ...facts, correlated: { repoId: correlated.repoId, repoLabel: correlated.repoLabel } };
          }
        }
        const view = owner.sessionId === null ? undefined : views.get(owner.sessionId);
        let state =
          hosts !== null
            ? ownerState(owner.sessionId, view, hosts, nowMs, owner.state)
            : owner.sessionId !== null && liveHosts?.has(owner.sessionId) === true
              ? "live"
              : ownerState(owner.sessionId, view, null, nowMs, owner.state);
        if (readFailed && owner.sessionId !== null && view === undefined && state !== "live") state = owner.state;
        owner = { ...owner, state };
        if (!sameOwner(owner, record.owner) || facts !== record.facts) upsertChanged(store, record, { ...record, owner, facts }, nowMs);
      }
    });
    cycle.ownersAfter = page[page.length - 1]!.resource_id;
    return page.length < OWNERS_PAGE;
  } finally {
    source.close();
  }
}

/** The index of the first name after `after` in a sorted listing. */
function firstAfter(names: readonly string[], after: string): number {
  let low = 0;
  let high = names.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (names[middle]! <= after) low = middle + 1;
    else high = middle;
  }
  return low;
}

function groupRow(existing: ResourceRecord | null, listing: TempListing, pattern: string | null, nowMs: number): ResourceRecord {
  const location = { type: "group" as const, root: listing.root, pattern };
  const ruleId = pattern === null ? null : "S1";
  const stays = existing !== null && existing.goneAt === null && pattern !== null;
  const record: ResourceRecord = {
    resourceId: resourceIdFor("temp_dir", location),
    kind: "temp_dir",
    tool: pattern === null ? "unknown" : "test-harness",
    scope: "machine",
    repoId: null,
    repoLabel: null,
    location,
    root: listing.root,
    device: listing.device,
    inode: null,
    label: pattern === null ? OTHER_TEMP_LABEL : labelOf(`$TMP/${pattern}`),
    layer: layerFor("temp_dir", "machine"),
    ruleId,
    pattern: `$TMP/${pattern ?? "*"}`,
    owner: existing?.owner ?? ownerFor(ruleId),
    bytes: existing?.bytes ?? emptyBytes(),
    cloneGroup: null,
    group: {
      members: existing?.group?.members ?? 0,
      measuredMembers: existing?.group?.measuredMembers ?? 0,
      eligible: stays ? existing.group?.eligible ?? null : null,
      eligibleBytes: stays ? existing.group?.eligibleBytes ?? null : null,
    },
    firstSeenAt: existing?.firstSeenAt ?? iso(nowMs),
    bornAt: existing?.bornAt ?? null,
    lastActivityAt: existing?.lastActivityAt ?? null,
    lastSeenAt: iso(nowMs),
    goneAt: null,
    classification: { state: "needs_review", reasons: ["unverified"], checkedAt: iso(nowMs), fingerprint: "" },
    fix: null,
    prevent: null,
    facts: existing?.facts ?? {},
  };
  if (pattern === null) {
    record.classification = {
      state: "needs_review",
      reasons: OTHER_TEMP_REASONS,
      checkedAt: iso(nowMs),
      fingerprint: groupFingerprint({ ruleId: null, root: listing.root, pattern: null, state: "needs_review", reasons: OTHER_TEMP_REASONS }),
    };
  } else if (stays) {
    record.classification = existing.classification;
    record.fix = existing.fix;
    record.prevent = existing.prevent;
  } else {
    Object.assign(record, unverifiedGroup(record, nowMs));
  }
  return record;
}

/**
 * One temp step: list the temp dir once, then record its names as members a
 * chunk at a time, from where the last pass stopped, until the time is up.
 */
export function tempStep(input: ScanPassInput, cycle: CycleState, deadline: number, now: () => number, result: ScanPassResult): boolean {
  const { store, adapter, context } = input;
  const listing = listTemp(context);
  if (listing === null) {
    cycle.tempRead = false;
    cycle.tempAfter = null;
    return true;
  }
  const seenMs = Date.parse(cycle.startedAt);
  let index = cycle.tempAfter === null ? 0 : firstAfter(listing.names, cycle.tempAfter);
  for (let first = true; index < listing.names.length && (first || now() < deadline); first = false) {
    const names = listing.names.slice(index, index + TEMP_CHUNK);
    const found = tempMembers(context, listing, names);
    const at = now();
    store.transaction(() => {
      const groups = new Map<string | null, string>();
      for (const member of found) {
        if (groups.has(member.pattern)) continue;
        const id = resourceIdFor("temp_dir", { type: "group", root: listing.root, pattern: member.pattern });
        const existing = store.getResource(id);
        if (existing === null || existing.goneAt !== null || existing.lastSeenAt < cycle.startedAt) {
          store.upsertResource(groupRow(existing, listing, member.pattern, at));
        }
        groups.set(member.pattern, id);
      }
      store.recordTempMembers(
        listing.root,
        found.map((member) => ({
          name: member.name,
          groupId: groups.get(member.pattern)!,
          other: member.pattern === null,
          inode: member.inode,
          bornMs: member.bornMs,
          topMtimeMs: member.topMtimeMs,
        })),
        seenMs,
      );
    });
    result.discovered += found.length;
    index += names.length;
    cycle.tempAfter = names[names.length - 1]!;
  }
  if (index < listing.names.length) return false;
  store.transaction(() => rollUpGroups(store, adapter, now()));
  cycle.tempRead = true;
  cycle.tempAfter = null;
  return true;
}

/**
 * Refresh 7-day and 30-day leak findings and `learnedTempPatterns` at the end
 * of a completed scan cycle (ADR 011 decision 10, gaps B5 and B6).
 */
export function refreshLeaksStep(input: ScanPassInput, nowMs: number): void {
  try {
    const source = input.sessions?.() ?? null;
    let commands: readonly CommandWindow[] = [];
    try {
      if (source !== null) {
        commands = source.commands(nowMs - LEAK_LOOKBACK_MS, nowMs);
        if (readHasFailed(source)) return;
      }
    } finally {
      source?.close();
    }
    refreshLeaks(input.store, { nowMs, commands, home: input.context.home });
  } catch {
    // Leak refresh must never disable the resource scanner or block cycle completion.
  }
}
