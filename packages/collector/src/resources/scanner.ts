/**
 * The resource scanner (ADR 011 decision 11). Off unless SEORAK_RESOURCES=1.
 * The daemon runs one pass every 10 minutes (never more often than every 2),
 * and each pass stops after a 2 s wall budget, so a cycle spreads over as
 * many passes as it needs and picks up where the last one stopped. Its
 * position lives in the store's scan_state, so a restart resumes it too.
 *
 * The scanner only reads. It never removes, moves, or renames anything except
 * its own store file (store.ts), and any throw disables it and records why.
 */
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { loadRegistry } from "../registry.ts";
import { lineageOwners, ownerResolver, preferOwner } from "./attribution.ts";
import { createCaseLookup } from "./case-folding.ts";
import type { ClassifierContext } from "./classifier.ts";
import { CLASSIFY_SNAPSHOT_MAX_AGE_MS, type EvidenceSources } from "./evidence.ts";
import { createGitEvidenceSources } from "./git-evidence.ts";
import { ignoredDirectories, listWorktrees, refusesAttrSource } from "./git.ts";
import { readKeepList } from "./keep.ts";
import type { ResourceLocation } from "./model.ts";
import { platformAdapter } from "./platform/index.ts";
import { readProcessTable } from "./platform/ps.ts";
import type { ListeningPort, PlatformAdapter, ProcessRecord } from "./platform/types.ts";
import { pruneResolver } from "./prune-tool.ts";
import { classifyStep } from "./scanner-classify.ts";
import {
  ownersStep,
  processHosts,
  processRows,
  refreshLeaksStep,
  tempStep,
  upsertCandidate,
  upsertLoad,
  type ProcessHosts,
} from "./scanner-discovery.ts";
import { measureStep, memberMeasureStep } from "./scanner-measure.ts";
import {
  GIT_TIMEOUT_MS,
  MEMBER_MEASURE_BATCH,
  OWNER_TABLE_MAX_AGE_MS,
  RESOURCE_MEASURE_PHASE_MAX_MS,
  RESOURCE_PASS_BUDGET_MS,
  RESOURCE_POLL_FLOOR_MS,
  RESOURCE_POLL_MS,
  SNAPSHOTS,
  TEMP_CHUNK,
  gitCacheFor,
  iso,
  newCycle,
  presentIds,
  presentPaths,
  readCycle,
  resourcesEnabled,
  resourcesPollMs,
  rollUpGroups,
  sameOwner,
  upsertChanged,
  worktreePaths,
  type CycleState,
  type ScanPassInput,
  type ScanPassResult,
} from "./scanner-state.ts";
import { openHistorySessions, type HistorySessions, type SessionView } from "./sessions.ts";
import { openResourceStore, type ResourceRecord, type ResourceStore } from "./store.ts";
import {
  discoverMachine,
  discoverRepo,
  tempPatterns,
  type DiscoveryContext,
} from "./tools/index.ts";
import { learnedTempPatternsFrom } from "./tools/test-harness.ts";

export {
  MEMBER_MEASURE_BATCH,
  OWNER_TABLE_MAX_AGE_MS,
  RESOURCE_MEASURE_PHASE_MAX_MS,
  RESOURCE_PASS_BUDGET_MS,
  RESOURCE_POLL_FLOOR_MS,
  RESOURCE_POLL_MS,
  TEMP_CHUNK,
  gitCacheFor,
  learnedTempPatternsFrom,
  resourcesEnabled,
  resourcesPollMs,
  type ScanPassInput,
  type ScanPassResult,
};

/** Everything a classification reads besides the row, for the rows one step classifies. */
function classifySources(input: ScanPassInput, cycle: CycleState, now: () => number, owners: readonly string[]): EvidenceSources {
  const { store, adapter, context } = input;
  const seorakDir = dirname(store.path);
  const held = SNAPSHOTS.get(store);
  const snapshot =
    held !== undefined && held.cycleStartedAt === cycle.startedAt && now() - held.atMs < CLASSIFY_SNAPSHOT_MAX_AGE_MS ? held.snapshot : null;
  const ended = new Map<string, number | null>();
  if (owners.length > 0) {
    const source = input.sessions?.() ?? null;
    try {
      const views = source?.sessions([...new Set(owners)]) ?? new Map<string, SessionView>();
      for (const [id, view] of views) ended.set(id, view.endedAtMs);
    } finally {
      source?.close();
    }
  }
  const resolve = (path: string): string | null => {
    try {
      return adapter.isPrivacyProtected(path) ? null : realpathSync.native(path);
    } catch {
      return null;
    }
  };
  const registeredCheckouts = context.repos.map((repo) => repo.toplevel);
  const classifierContext: ClassifierContext = {
    platform: context.platform,
    home: context.home,
    seorakDir,
    registeredCheckouts,
    resolved: {
      home: resolve(context.home),
      seorakDir: resolve(seorakDir),
      registeredCheckouts: registeredCheckouts.flatMap((checkout) => resolve(checkout) ?? []),
    },
    tempPatterns: tempPatterns(context),
    foldsCase: input.caseLookup?.() ?? createCaseLookup({ platform: adapter.platform, isPrivacyProtected: (path) => adapter.isPrivacyProtected(path) }),
    ...(context.uid === null ? {} : { pruneResolves: pruneResolver(context.home, context.uid, input.pruneBinaries) }),
  };
  return {
    adapter,
    context: classifierContext,
    keep: readKeepList(seorakDir, context.platform, (entry) => (adapter.isPrivacyProtected(entry) ? null : realpathSync.native(entry))),
    snapshot,
    endedAt: (sessionId) => ended.get(sessionId) ?? null,
    now,
    git: createGitEvidenceSources({ registeredCheckouts: classifierContext.registeredCheckouts, cache: gitCacheFor(store), signal: input.signal }),
    membersOwnerChecked: context.uid !== null,
    uid: context.uid,
  };
}

/**
 * One pass: as much of the current cycle as the budget allows. Never deletes
 * anything on disk. Throws only on a programming or store fault, which the
 * ResourceScanner turns into a disabled scanner with the reason recorded.
 */
export async function runScanPass(input: ScanPassInput): Promise<ScanPassResult> {
  const { store, adapter, context } = input;
  const now = input.now ?? Date.now;
  const budgetMs = input.budgetMs ?? RESOURCE_PASS_BUDGET_MS;
  const startedMs = now();
  const deadline = startedMs + budgetMs;
  const result: ScanPassResult = { cycleCompleted: false, phase: "repos", discovered: 0, measured: 0, gone: 0, measuredAlone: false, elapsedMs: 0 };

  let cycle = readCycle(store) ?? newCycle(startedMs);
  const save = () => store.writeState("cycle", cycle, iso(now()));
  let steps = 0;
  // The first step of a pass always runs, so every pass moves the cycle on; a walk measured alone ends it.
  const timeLeft = () => steps === 0 || (!result.measuredAlone && now() < deadline);

  while (timeLeft()) {
    steps += 1;
    const nowMs = now();
    switch (cycle.phase) {
      case "repos": {
        const repos = [...context.repos].sort((a, b) => (a.repoId < b.repoId ? -1 : a.repoId > b.repoId ? 1 : 0));
        const repo = repos.find((entry) => cycle.repoAfter === null || entry.repoId > cycle.repoAfter);
        if (repo === undefined) {
          cycle.phase = "temp";
          break;
        }
        const found = await discoverRepo(repo, context);
        if (found === null) {
          cycle.skippedRepoIds.push(repo.repoId);
          if ((await context.git.refusesAttrSource?.(repo.toplevel)) === true) cycle.oldGitRepoIds.push(repo.repoId);
        } else {
          const at = now();
          store.transaction(() => {
            for (const candidate of found) if (upsertCandidate(store, adapter, candidate, at)) result.discovered += 1;
          });
        }
        cycle.repoAfter = repo.repoId;
        break;
      }
      case "temp": {
        if (tempStep(input, cycle, deadline, now, result)) cycle.phase = "machine";
        break;
      }
      case "machine": {
        const found = discoverMachine(context);
        store.transaction(() => {
          for (const candidate of found) if (upsertCandidate(store, adapter, candidate, nowMs)) result.discovered += 1;
        });
        cycle.phase = "processes";
        break;
      }
      case "processes": {
        if (input.processes === false) {
          cycle.phase = "owners";
          break;
        }
        const timeoutMs = Math.max(1_000, deadline - nowMs);
        const source = input.sessions?.() ?? null;
        try {
          const asked: { hosts: ProcessHosts | null } = { hosts: null };
          const askedAtMs = now();
          const snapshot = await adapter.processSnapshot({
            timeoutMs,
            sessionHosts: (table) => {
              asked.hosts = processHosts(source, table);
              return new Set(asked.hosts.sessionByPid.keys());
            },
          });
          if (snapshot !== null) {
            SNAPSHOTS.set(store, { cycleStartedAt: cycle.startedAt, atMs: askedAtMs, snapshot });
            const hosts = asked.hosts ?? processHosts(source, snapshot.processes);
            const { sessionByPid: hostSessionByPid, views } = hosts;
            const lineageFor = (sessionId: string | null): ResourceRecord["owner"] | null =>
              sessionId === null
                ? null
                : { sessionId, agent: views.get(sessionId)?.agent ?? null, attribution: "lineage", state: "live", command: null };
            const ownerOf = ownerResolver(snapshot, hostSessionByPid);
            const rows = processRows(snapshot, context, worktreePaths(store), new Set(hostSessionByPid.keys()));
            const pids = rows.map((row) => row.process.pid);
            const ports: ListeningPort[] | null =
              pids.length === 0 ? [] : await adapter.listeningPorts({ timeoutMs: Math.max(1_000, deadline - now()), pids });
            const lineagePaths = lineageOwners(snapshot, hostSessionByPid, presentPaths(store));
            const at = now();
            store.transaction(() => {
              for (const row of rows) {
                const p = row.process;
                upsertLoad(store, row.kind, { type: "process", pid: p.pid, startedAtMs: p.startedAtMs }, row, row.label, at, lineageFor(ownerOf(p.pid)));
                result.discovered += 1;
              }
              const byPid = new Map(rows.map((row) => [row.process.pid, row]));
              for (const port of ports ?? []) {
                const row = byPid.get(port.pid);
                if (row === undefined) continue;
                const location: ResourceLocation = { type: "port", port: port.port, pid: port.pid, startedAtMs: row.process.startedAtMs };
                upsertLoad(store, "port", location, row, `:${port.port} ${row.process.command}`, at, lineageFor(ownerOf(port.pid)));
                result.discovered += 1;
              }
              for (const [resourceId, sessionId] of lineagePaths) {
                const record = store.getResource(resourceId);
                if (record === null) continue;
                const owner = preferOwner(record.owner, lineageFor(sessionId)!);
                if (!sameOwner(owner, record.owner)) upsertChanged(store, record, { ...record, owner }, at);
              }
            });
            cycle.processesRead = true;
            cycle.portsRead = ports !== null;
            cycle.hosts = hosts.read ? { live: hosts.live } : null;
          }
        } finally {
          source?.close();
        }
        cycle.phase = "owners";
        break;
      }
      case "owners": {
        if (await ownersStep(input, cycle, nowMs)) {
          cycle.ownersAfter = null;
          cycle.phase = "sweep";
        }
        break;
      }
      case "sweep": {
        const skipped = new Set(cycle.skippedRepoIds);
        const missed = presentIds(store, "path").filter(
          (row) => row.lastSeenAt < cycle.startedAt && (row.repoId === null || !skipped.has(row.repoId)),
        );
        const loads = [
          ...(cycle.processesRead ? presentIds(store, "process") : []),
          ...(cycle.portsRead ? presentIds(store, "port") : []),
        ].filter((row) => row.lastSeenAt < cycle.startedAt);
        const at = iso(nowMs);
        result.gone += store.transaction(() => {
          let gone = store.markGone([...missed, ...loads].map((row) => row.id), at);
          if (cycle.tempRead) gone += store.sweepTempMembers(Date.parse(cycle.startedAt), nowMs);
          return gone + rollUpGroups(store, adapter, nowMs);
        });
        cycle.phase = "measure";
        break;
      }
      case "measure": {
        if (cycle.measureStage === "rows") {
          if (await measureStep(input, deadline, now, result)) cycle.measureStage = "members";
        } else if (await memberMeasureStep(input, deadline, now, result)) {
          cycle.phase = "classify";
        }
        if (nowMs - Date.parse(cycle.startedAt) >= RESOURCE_MEASURE_PHASE_MAX_MS) cycle.phase = "classify";
        break;
      }
      case "classify": {
        cycle.classifyStartedAt ??= iso(nowMs);
        if (await classifyStep(input, cycle, deadline, now, result, classifySources)) cycle.phase = "finish";
        if (nowMs - Date.parse(cycle.classifyStartedAt) >= RESOURCE_MEASURE_PHASE_MAX_MS) cycle.phase = "finish";
        break;
      }
      case "finish": {
        const space = adapter.volumeSpace(context.home);
        if (space !== null) store.writeState("volume", { totalBytes: space.totalBytes, freeBytes: space.freeBytes }, iso(nowMs));
        refreshLeaksStep(input, nowMs);
        store.writeState(
          "pass",
          { completedAt: iso(nowMs), startedAt: cycle.startedAt, oldGitRepoIds: cycle.oldGitRepoIds },
          iso(nowMs),
        );
        result.cycleCompleted = true;
        store.writeState("cycle", null, iso(nowMs));
        result.phase = "repos";
        result.elapsedMs = now() - startedMs;
        return result;
      }
    }
    save();
  }
  result.phase = cycle.phase;
  result.elapsedMs = now() - startedMs;
  return result;
}

/**
 * `path` resolved as the volume stores it: through every link, and in the
 * case the volume keeps, so rows found under it compare alike with the real
 * paths evidence reads. As given when it cannot be resolved.
 */
export function storedSpelling(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

export function defaultDiscoveryContext(adapter: PlatformAdapter, store: ResourceStore, signal?: AbortSignal): DiscoveryContext {
  const tempDir = storedSpelling(tmpdir());
  const darwinSibling = (name: string) =>
    adapter.platform === "darwin" && basename(tempDir) === "T" ? join(dirname(tempDir), name) : null;
  const registry = loadRegistry(dirname(store.path));
  const repos = Object.entries(registry)
    .filter(([, entry]) => typeof entry?.toplevel === "string" && entry.toplevel.startsWith("/"))
    .map(([repoId, entry]) => ({
      repoId,
      repoLabel: typeof entry.repoLabel === "string" && entry.repoLabel.length > 0 ? entry.repoLabel : basename(entry.toplevel),
      toplevel: entry.toplevel,
    }))
    .sort((a, b) => (a.repoId < b.repoId ? -1 : 1));
  return {
    platform: adapter.platform,
    home: homedir(),
    tempDir,
    cacheDir: darwinSibling("C"),
    xDir: darwinSibling("X"),
    uid: process.getuid?.() ?? null,
    repos,
    learnedTempPatterns: learnedTempPatternsFrom(store.readState("learnedTempPatterns")),
    isProtected: (path) => adapter.isPrivacyProtected(path),
    git: {
      listWorktrees: (path) => listWorktrees(path, { timeoutMs: GIT_TIMEOUT_MS, signal }),
      ignoredDirectories: (path) => ignoredDirectories(path, { timeoutMs: GIT_TIMEOUT_MS, signal }),
      refusesAttrSource: (path) => refusesAttrSource(path, { timeoutMs: GIT_TIMEOUT_MS, signal }),
    },
  };
}

export interface ResourceScannerOptions {
  /** The Seorak folder; collectorDir() by default. */
  directory?: string;
  /** The platform adapter; null when the platform has none. */
  adapter?: PlatformAdapter | null;
  context?: (adapter: PlatformAdapter, store: ResourceStore, signal: AbortSignal) => DiscoveryContext;
  /** The history's sessions, opened per step; read-only history.sqlite in the same folder by default. */
  sessions?: () => HistorySessions | null;
  now?: () => number;
  budgetMs?: number;
  /** False skips the process snapshot; see ScanPassInput.processes. */
  processes?: boolean;
  /** See ScanPassInput.processTable; ps.ts `readProcessTable`, as the runner reads it, by default. */
  processTable?: (timeoutMs: number) => Promise<readonly ProcessRecord[] | null>;
}

/**
 * The scanner the daemon runs. Opens its own store on the first tick, runs a
 * pass per tick, and never throws: the first fault disables it, records why
 * in scan_state ("scanner"), and every later tick does nothing. Closing it ends the
 * tool that a pass is waiting for, and what that pass then runs into is no fault.
 */
export class ResourceScanner {
  private store: ResourceStore | null = null;
  private readonly adapter: PlatformAdapter | null;
  private readonly options: ResourceScannerOptions;
  private disabled: string | null = null;
  private readonly closing = new AbortController();

  constructor(options: ResourceScannerOptions = {}) {
    this.options = options;
    this.adapter = options.adapter === undefined ? platformAdapter(process.platform, this.closing.signal) : options.adapter;
  }

  get disabledReason(): string | null {
    return this.disabled;
  }

  async tick(): Promise<ScanPassResult | null> {
    const { signal } = this.closing;
    if (signal.aborted || this.disabled !== null) return null;
    if (this.adapter === null) {
      this.disabled = `no platform adapter for ${process.platform}`;
      return null;
    }
    if (this.store === null) {
      const opened = openResourceStore(this.options.directory === undefined ? {} : { directory: this.options.directory });
      if (!opened.ok) return null;
      this.store = opened.store;
    }
    const store = this.store;
    try {
      const context = (this.options.context ?? defaultDiscoveryContext)(this.adapter, store, signal);
      return await runScanPass({
        store,
        adapter: this.adapter,
        context,
        ...(this.options.now === undefined ? {} : { now: this.options.now }),
        ...(this.options.budgetMs === undefined ? {} : { budgetMs: this.options.budgetMs }),
        ...(this.options.processes === undefined ? {} : { processes: this.options.processes }),
        sessions: this.options.sessions ?? (() => openHistorySessions(this.options.directory)),
        processTable: this.options.processTable ?? ((timeoutMs) => readProcessTable(timeoutMs, Date.now(), undefined, undefined, signal)),
        signal,
      });
    } catch (error) {
      if (signal.aborted) return null;
      const reason = error instanceof Error ? error.message : String(error);
      this.disabled = reason.slice(0, 500);
      try {
        const at = iso((this.options.now ?? Date.now)());
        store.writeState("scanner", { status: "disabled", reason: this.disabled, at }, at);
      } catch {
        // The reason stays in memory.
      }
      this.close();
      return null;
    }
  }

  close(): void {
    if (this.closing.signal.aborted) return;
    this.closing.abort();
    try {
      this.store?.close();
    } catch {
      // Already closed.
    }
    this.store = null;
  }
}
