/**
 * The action runner (ADR 011 decisions 8a and 8c): takes the developer's
 * queued requests from the inbox and carries out the ones still valid.
 *
 * It runs on demand, as its own process, never inside the collector daemon:
 * it refuses to start as the daemon's service or anywhere below the daemon in
 * the process tree. `seorak reclaim run` and the `app.seorak.actions`
 * LaunchAgent start it on demand.
 */
import { randomBytes } from "node:crypto";
import { basename, dirname } from "node:path";
import { RESOURCE_ACTION_LIMITS, isResourceNeedsReviewReason } from "@seorak/types";
import { lstatOrNull } from "../fs-utils.ts";
import { readOrCreateSalt } from "../git.ts";
import { resourceRefFor, servedResourceFingerprintFor } from "../local-resource-queries.ts";
import { LAUNCHD_LABEL } from "../paths.ts";
import { loadRegistry } from "../registry.ts";
import type { HostLiveness } from "../resources/attribution.ts";
import { createCaseLookup } from "../resources/case-folding.ts";
import { LIFECYCLE_QUIET_MS, catalogEntryFor } from "../resources/classifier.ts";
import type { CatalogEntry } from "../resources/catalog.ts";
import { readKeepList } from "../resources/keep.ts";
import { FIX_PLATFORMS, clearLockRefusal, ownerHoldsFixes, prunesThroughTool, refusedOver, trashSessions } from "../resources/offers.ts";
import { createDarwinAdapter } from "../resources/platform/darwin.ts";
import { platformAdapter } from "../resources/platform/index.ts";
import { readProcessTable } from "../resources/platform/ps.ts";
import type { ProcessRecord } from "../resources/platform/types.ts";
import { createPrivacyGuard } from "../resources/privacy.ts";
import {
  classifyNow,
  groupMembersForAction,
  resourceForAction,
  type ResourceClassificationNow,
} from "../resources/query.ts";
import { openHistorySessions, type HistorySessions } from "../resources/sessions.ts";
import { openResourceStoreReadOnly, type ResourceStore } from "../resources/store.ts";
import {
  ActionAuditUnavailableError,
  auditWriter,
  checkAuditWritable,
  journalPrunedLines,
  remainderGone,
  remainderJournal,
  rotateAuditIfDue,
  tightenRotatedAudits,
  type AuditRequestContext,
  type MemberSkipReason,
  type RequestOutcome,
  type RequestReason,
} from "./audit.ts";
import {
  inspectRunnerFolders,
  listInboxRequests,
  listTakenRequests,
  prepareRunnerFolders,
  readInboxRequest,
  readTakenRequest,
  requestRefOfName,
  retireTakenRequest,
  takeActionRequest,
  type ActionRequestFile,
  type RunnerFolders,
} from "./inbox.ts";
import {
  ACKNOWLEDGED_QUIET_MS,
  agentDataPatterns,
  cacheParents,
  pathPlan,
  registeredCheckoutTops,
  setAsideRoots,
  trashPlan,
  worktreePlan,
  type PathPlan,
  type PlacementFacts,
} from "./kinds.ts";
import { hostLiveness, readProjectNames } from "./owner.ts";
import {
  RunLockLostError,
  acquireLock,
  daemonLeasePid,
  heldByLiveRun,
  isAncestor,
  processAliveFromTable,
  readLock,
  releaseLock,
  resolvePaths,
} from "./runner-lock.ts";
import {
  actOn,
  classifyDefault,
  cleanPathItem,
  clearRowLocks,
  freshHostFacts,
  ownerCheck,
  prunePathItem,
  removeRowWorktree,
  trashPathItem,
} from "./runner-ops.ts";
import {
  CLEAN_MEMBER_OPTIONS,
  CLEAR_LOCK_TAIL_MS,
  HOST_FACTS_MAX_AGE_MS,
  MEMBER_PAGE,
  MEMBER_WALK_LIMITS,
  RECLAIM_RUN_CEILING,
  RECLAIM_RUN_LIMITS,
  RECLAIM_RUN_MAX_MS,
  RECLAIM_RUN_TAIL_MS,
  SNAPSHOT_TIMEOUT_MS,
  WORKTREE_CHECK_TAIL_MS,
  WORKTREE_WRITE_TAIL_MS,
  emptySummary,
  pruneBound,
  readOnlyJournal,
  refusingAudit,
  resolveRunBounds,
  sameReasons,
  type CheckedRequestSummary,
  type DefaultClassifierFacts,
  type EffectiveRunBounds,
  type ReclaimRunOptions,
  type ReclaimRunResult,
  type RequestDescription,
  type RequestSummary,
  type ResolvedRunPaths,
  type Run,
  type RunBounds,
  type RunCeilingRefusal,
} from "./runner-types.ts";
import { TRASH_TOOL, trustedTrashTool, type TrashTool } from "./trash.ts";
import { verifyMember, type VerifyContext } from "./verify.ts";

/** The default macOS trash tool: system `/usr/bin/trash`, owned by root (0). */
const DEFAULT_MACOS_TRASH_TOOL: TrashTool = { file: TRASH_TOOL, ownerUid: 0 };

export {
  CLEAN_MEMBER_OPTIONS,
  CLEAR_LOCK_TAIL_MS,
  HOST_FACTS_MAX_AGE_MS,
  MEMBER_WALK_LIMITS,
  RECLAIM_RUN_CEILING,
  RECLAIM_RUN_LIMITS,
  RECLAIM_RUN_MAX_MS,
  RECLAIM_RUN_TAIL_MS,
  WORKTREE_CHECK_TAIL_MS,
  WORKTREE_WRITE_TAIL_MS,
  readOnlyJournal,
  refusingAudit,
  resolveRunBounds,
  type CheckedRequestSummary,
  type EffectiveRunBounds,
  type ReclaimRunOptions,
  type ReclaimRunResult,
  type RequestDescription,
  type RequestSummary,
  type ResolvedRunPaths,
  type RunBounds,
  type RunCeilingRefusal,
};

/** How many members remain from `after` on, for a bounded request's report. */
function countFrom(store: ResourceStore, resourceId: string, after: string | null): number {
  let total = 0;
  let cursor = after;
  for (;;) {
    const page = groupMembersForAction(store, resourceId, { after: cursor, limit: 5_000 });
    if (page === null) return total;
    total += page.members.length;
    if (page.next === null) return total;
    cursor = page.next;
  }
}

/**
 * Carry out one taken request, filling `summary`; in a dry run, check one
 * request where it waits, writing and retiring nothing. `request` is the
 * file as read, null when it is not a request. True when the run must stop
 * after it (a bound was reached). Throws when the audit cannot take a line or
 * anything else fails: the request then stays taken, unretired, for the next
 * run to close out as abandoned.
 */
async function processRequest(run: Run, name: string, request: ActionRequestFile | null, summary: CheckedRequestSummary): Promise<boolean> {
  let context: AuditRequestContext = {
    requestRef: summary.requestRef,
    resourceId: request?.resourceId ?? null,
    kind: null,
    scope: null,
    repoId: null,
    action: request?.action ?? null,
    source: request?.source ?? null,
  };
  const description: RequestDescription = { action: request?.action ?? null, kind: null, label: null, resourceRef: null };
  run.described[summary.requestRef] = description;
  const finish = (outcome: RequestOutcome, reason: RequestReason | null, stop = false) => {
    summary.outcome = outcome;
    summary.reason = reason;
    if (!run.dryRun) {
      run.audit.append({ phase: "request", ...context, ...summary });
      retireTakenRequest(run.directory, name);
    }
    return stop;
  };

  if (request === null || resourceRefFor(run.salt, request.resourceId) !== request.resourceRef) {
    return finish("invalid", "invalid");
  }
  description.resourceRef = request.resourceRef;
  const nowMs = run.now().getTime();
  const queuedMs = Date.parse(request.queuedAt);
  const expiresMs = Date.parse(request.expiresAt);
  if (queuedMs > nowMs || expiresMs - queuedMs > RESOURCE_ACTION_LIMITS.requestLifetimeMs) return finish("invalid", "invalid");
  if (expiresMs <= nowMs) return finish("expired", "expired");
  if (request.action === "stop") return finish("skipped", "not_offered");
  if (request.action !== "clean" && request.action !== "trash" && request.action !== "clear_lock" && request.action !== "remove_worktree") {
    return finish("skipped", "not_built");
  }
  if (!FIX_PLATFORMS[request.action].has(run.verify.platform)) return finish("skipped", "not_built");
  if (request.action === "trash" && run.trash === null) return finish("skipped", "not_built");

  const store = openResourceStoreReadOnly(run.directory);
  if (store === null) return finish("skipped", "ledger_unavailable");
  try {
    const record = resourceForAction(store, request.resourceId);
    if (record === null || record.goneAt !== null) return finish("skipped", "gone");
    context = { ...context, kind: record.kind, scope: record.scope, repoId: record.repoId };
    description.kind = record.kind;
    description.label = record.label;
    let entry: CatalogEntry | null = null;
    let plan: PathPlan | null = null;
    if (record.location.type === "group") {
      if (record.kind !== "temp_dir" || request.action !== "clean") return finish("skipped", "not_built");
      if (record.location.pattern === null) return finish("skipped", "not_offered");
    } else if (request.action === "clear_lock") {
      const refused = clearLockRefusal(record);
      if (refused !== null) return finish("skipped", refused);
    } else {
      entry = catalogEntryFor(record, { platform: run.verify.platform });
      plan = request.action === "trash" ? trashPlan(record, entry) : request.action === "remove_worktree" ? worktreePlan(record) : pathPlan(record, entry);
      if (!plan.ok) return finish("skipped", plan.reason);
    }
    if (ownerHoldsFixes(record.owner)) return finish("skipped", "owner_live");

    let fresh: ResourceClassificationNow | null;
    if (run.classifier !== undefined) {
      fresh = classifyNow(store, request.resourceId, { classifier: run.classifier, now: run.now() });
    } else {
      await freshHostFacts(run);
      fresh = await classifyDefault(run, store, record);
    }
    if (fresh === null) return finish("skipped", "gone");
    if (servedResourceFingerprintFor(run.salt, fresh.fingerprint) !== request.fingerprint) {
      return finish("skipped", "stale_fingerprint");
    }
    if (fresh.state === "protected") return finish("skipped", "protected");
    if (fresh.state !== record.classification.state) return finish("skipped", "state_changed");
    if (fresh.fix !== request.action) return finish("skipped", "not_offered");
    const owed = fresh.state === "needs_review" ? fresh.reasons.filter(isResourceNeedsReviewReason) : [];
    if (!sameReasons(request.acknowledged, owed)) return finish("skipped", "unacknowledged");
    if (request.action === "clean" && record.kind === "cache") {
      const offered = new Set<string>(entry?.safeReasons ?? []);
      if (fresh.reasons.length === 0 || !fresh.reasons.every((reason) => offered.has(reason))) return finish("skipped", "not_offered");
    }
    await freshHostFacts(run);

    if (request.action === "clear_lock") {
      const { bounded } = await clearRowLocks(run, record, context, summary);
      if (bounded !== null) {
        summary.left = 1;
        return finish("bounded", bounded, true);
      }
      return finish("done", null);
    }
    if (request.action === "remove_worktree") {
      if (refusedOver("remove_worktree", owed)) return finish("skipped", "not_built");
      if (plan === null || !plan.ok) return finish("skipped", "not_built");
      const checked = owed.includes("recently_active") ? { ...plan, quietMs: ACKNOWLEDGED_QUIET_MS } : plan;
      const { bounded } = await removeRowWorktree(run, record, checked, fresh.fingerprint, context, summary);
      if (bounded !== null) {
        summary.left = 1;
        return finish("bounded", bounded, true);
      }
      return finish("done", null);
    }
    if (request.action === "trash") {
      if (refusedOver("trash", owed)) return finish("skipped", "not_built");
      const served = trashSessions(record);
      if (!served.ok) return finish("skipped", served.reason);
      const sessions = served.sessions;
      const trash = run.trash!;
      trash.trusted ??= trustedTrashTool(trash.tool.file, trash.tool.ownerUid, run.verify.io);
      if (!trash.trusted) return finish("skipped", "trash_unavailable");
      if (plan === null || !plan.ok) return finish("skipped", "not_built");
      const checked = owed.includes("recently_active") ? { ...plan, quietMs: ACKNOWLEDGED_QUIET_MS } : plan;
      const { bounded } = await trashPathItem(run, record, checked, context, summary, trash.tool, sessions?.by === "agent" ? sessions.agent : null);
      if (bounded !== null) {
        summary.left = 1;
        return finish("bounded", bounded, true);
      }
      return finish("done", null);
    }
    if (plan !== null) {
      const prunes = prunesThroughTool(entry);
      if (prunes && plan.prune === undefined) return finish("skipped", "not_built");
      const { bounded } =
        prunes && plan.prune !== undefined ? await prunePathItem(run, record, plan.prune, context, summary) : await cleanPathItem(run, record, entry, plan, context, summary);
      if (bounded !== null) {
        summary.left = 1;
        return finish("bounded", bounded, true);
      }
      return finish("done", null);
    }
    if (record.location.type !== "group" || record.location.pattern === null) return finish("skipped", "not_built");
    const { root } = record.location;
    const pattern = record.location.pattern;
    const owner = ownerCheck(run, record.owner, null);

    const skip = (reason: MemberSkipReason) => {
      summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1;
    };
    let after: string | null = null;
    for (;;) {
      const page = groupMembersForAction(store, request.resourceId, { after, limit: MEMBER_PAGE });
      if (page === null || page.members.length === 0) break;
      const pageBounded = (reason: RequestReason) => {
        summary.left = page.members.length + (page.next === null ? 0 : countFrom(store, request.resourceId, page.next));
        return finish("bounded", reason, true);
      };
      if (run.acted.items >= run.max.items) return pageBounded("item_limit");
      if (run.clock() - run.startedAt >= run.max.wallMs) return pageBounded("time_limit");
      const snapshot = await run.snapshot([root]);
      const verify: VerifyContext = { ...run.verify, ...CLEAN_MEMBER_OPTIONS, root, pattern, snapshot, nowMs: run.now().getTime(), owner };
      for (let i = 0; i < page.members.length; i += 1) {
        const member = page.members[i]!;
        const bounded = (reason: RequestReason) => {
          summary.left = page.members.length - i + (page.next === null ? 0 : countFrom(store, request.resourceId, page.next));
          return finish("bounded", reason, true);
        };
        if (run.acted.items >= run.max.items) return bounded("item_limit");
        await freshHostFacts(run);
        if (run.clock() - run.startedAt >= run.max.wallMs) return bounded("time_limit");

        const verdict = verifyMember(member, verify);
        if (!verdict.ok) {
          skip(verdict.reason);
          continue;
        }
        if (run.acted.bytes + verdict.bytes > run.max.bytes) {
          skip("byte_limit");
          continue;
        }

        actOn(run, context, summary, member.path, verdict, {
          folder: dirname(member.path),
          entriesMax: run.verify.walk.entriesMax,
          keepCredentialNames: true,
          ledgerPrivateBytes: member.measuredAt === null ? null : member.privateBytes,
        });
      }
      if (page.next === null) break;
      after = page.next;
    }
    return finish("done", null);
  } finally {
    store.close();
  }
}

export async function runReclaim(options: ReclaimRunOptions = {}): Promise<ReclaimRunResult> {
  const env = options.env ?? process.env;
  const dryRun = options.dryRun === true;
  const result: ReclaimRunResult = {
    refused: null,
    dryRun,
    bounds: null,
    runId: null,
    requests: [],
    described: {},
    liveRun: false,
    remainders: [],
    notReached: 0,
    aboveCeiling: null,
    error: null,
    resolved: null,
  };
  if (env.SEORAK_ACTIONS === "0") return { ...result, refused: "disabled" };
  const asked = resolveRunBounds(options.max, options.raise, () => options.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true));
  if (!asked.ok) return { ...result, refused: "max_refused", error: asked.error, aboveCeiling: asked.aboveCeiling ?? null };
  const bounds = asked.bounds;

  let paths: ResolvedRunPaths;
  try {
    paths = resolvePaths(options, env);
  } catch (error) {
    return { ...result, refused: "actions_unavailable", error: (error as Error).message };
  }
  result.resolved = paths;

  const pid = options.pid ?? process.pid;
  const ppid = options.ppid ?? process.ppid;
  if (env.XPC_SERVICE_NAME === LAUNCHD_LABEL) return { ...result, refused: "daemon" };
  let lease: number | null;
  try {
    lease = daemonLeasePid(paths.directory, paths.home);
  } catch (error) {
    return { ...result, refused: "actions_unavailable", error: (error as Error).message };
  }
  const readTable = options.processTable ?? (() => readProcessTable(SNAPSHOT_TIMEOUT_MS, Date.now()));
  let table: readonly ProcessRecord[] | null;
  try {
    table = await readTable();
  } catch {
    table = null;
  }
  if (lease !== null) {
    if (table === null) {
      return { ...result, refused: "actions_unavailable", error: "the process table cannot be read to rule out the collector daemon" };
    }
    if (isAncestor(lease, { pid, ppid }, table)) return { ...result, refused: "daemon" };
  }

  let folders: RunnerFolders = { inbox: true, taken: true };
  try {
    if (dryRun) folders = inspectRunnerFolders(paths.directory);
    else prepareRunnerFolders(paths.directory);
  } catch (error) {
    return { ...result, refused: "actions_unavailable", error: (error as Error).message };
  }

  const now = options.now ?? (() => new Date());
  const clock = options.clock ?? (() => performance.now());
  const uid = options.uid ?? process.getuid?.() ?? -1;
  const runId = randomBytes(8).toString("hex");
  result.runId = runId;
  const token = randomBytes(16).toString("hex");
  const startedAtMs = Date.now() - process.uptime() * 1_000;
  if (!dryRun) {
    let locked: "taken" | "held" | "not_replaced";
    try {
      locked = await acquireLock(paths.lock, { pid, startedAtMs, token }, options.processAlive ?? processAliveFromTable, now().getTime());
    } catch (error) {
      return { ...result, refused: "actions_unavailable", error: `the run lock cannot be taken: ${(error as Error).message}` };
    }
    if (locked !== "taken") return { ...result, refused: "locked", liveRun: locked === "held" };
  } else {
    try {
      const existing = readLock(paths.lock);
      result.liveRun = existing !== null && (await heldByLiveRun(existing, options.processAlive ?? processAliveFromTable, now().getTime()));
    } catch (error) {
      return { ...result, refused: "actions_unavailable", error: `the run lock cannot be read: ${(error as Error).message}` };
    }
  }

  let history: HistorySessions | null = null;
  try {
    const platform = options.platform ?? (process.platform === "linux" ? "linux" : "darwin");
    let registeredCheckouts: readonly string[];
    let repoLabels: ReadonlyArray<{ repoLabel: string }>;
    if (options.registeredCheckouts !== undefined) {
      registeredCheckouts = options.registeredCheckouts;
      repoLabels = registeredCheckouts.map((checkout) => ({ repoLabel: basename(checkout) }));
    } else {
      const registry = loadRegistry(paths.directory);
      registeredCheckouts = registeredCheckoutTops(registry);
      repoLabels = Object.values(registry)
        .filter((entry) => typeof entry?.toplevel === "string" && entry.toplevel.startsWith("/"))
        .map((entry) => ({
          repoLabel: typeof entry.repoLabel === "string" && entry.repoLabel.length > 0 ? entry.repoLabel : basename(entry.toplevel),
        }));
    }
    if (!dryRun) rotateAuditIfDue(paths.audit, uid, now());
    if (!dryRun) tightenRotatedAudits(paths.audit, uid);
    if (!dryRun) checkAuditWritable(paths.audit, uid);
    const privacyGuard = options.privacyGuard ?? createPrivacyGuard({ platform, home: paths.home });
    const placement: PlacementFacts = {
      home: paths.home,
      registeredCheckouts,
      cacheParents: cacheParents(platform, paths.home),
      agentDataPatterns: agentDataPatterns(platform),
    };
    history = openHistorySessions(paths.directory);
    const sessions = history;
    const hostsFrom = (rows: readonly ProcessRecord[] | null): HostLiveness | null => {
      const bound = rows === null || sessions === null ? [] : sessions.hostBindingsFor(rows.map((row) => row.pid));
      return bound === null ? null : hostLiveness(rows, bound);
    };
    const hosts = hostsFrom(table);
    const journal = remainderJournal(
      paths.remainders,
      uid,
      setAsideRoots({ configuredRoots: paths.configuredRoots, registeredCheckouts, platform, home: paths.home }).map((root) => root.path),
    );
    const startedAt = clock();
    const trashTool = options.trashTool === undefined ? (platform === "darwin" ? DEFAULT_MACOS_TRASH_TOOL : null) : options.trashTool;
    let defaultClassify: DefaultClassifierFacts | null = null;
    if (options.classifier === undefined) {
      let darwinSync: ReturnType<typeof createDarwinAdapter> | null = null;
      defaultClassify = {
        adapter: {
          isPrivacyProtected: (path) => privacyGuard.isProtected(path),
          syncState:
            platform === "darwin"
              ? (path) => {
                  darwinSync ??= createDarwinAdapter({ home: paths.home });
                  return darwinSync.syncState(path);
                }
              : async () => ({ synced: false }),
        },
        resolved: {
          home: privacyGuard.resolve(paths.home),
          seorakDir: privacyGuard.resolve(paths.directory),
          registeredCheckouts: registeredCheckouts.flatMap((checkout) => privacyGuard.resolve(checkout) ?? []),
        },
        repoLabels,
        foldsCase: createCaseLookup({ platform, isPrivacyProtected: (path) => privacyGuard.isProtected(path) }),
      };
    }
    const run: Run = {
      directory: paths.directory,
      lock: paths.lock,
      token,
      runId,
      uid,
      salt: readOrCreateSalt(paths.directory),
      audit: dryRun ? refusingAudit(paths.audit) : auditWriter(paths.directory, runId, now, uid),
      remainders: dryRun ? readOnlyJournal(journal) : journal,
      now,
      clock,
      startedAt,
      max: { items: bounds.items, bytes: bounds.bytes, wallMs: bounds.wallMs },
      budgetMs: bounds.wallMs + RECLAIM_RUN_TAIL_MS,
      dryRun,
      acted: { items: 0, bytes: 0 },
      setAsideCount: 0,
      described: result.described,
      classifier: options.classifier,
      defaultClassify,
      snapshot:
        options.snapshot ??
        (async (roots) => (await platformAdapter()?.processSnapshot({ timeoutMs: SNAPSHOT_TIMEOUT_MS, underRoots: roots })) ?? null),
      verify: {
        configuredRoots: paths.configuredRoots,
        uid,
        platform,
        home: paths.home,
        seorakDir: paths.directory,
        registeredCheckouts,
        privacyGuard,
        quietMs: LIFECYCLE_QUIET_MS.temp_dir!,
        walk: options.memberWalk ?? MEMBER_WALK_LIMITS,
        keep: readKeepList(paths.directory, platform, (entry) => privacyGuard.resolve(entry)),
        clock,
        ...(options.io === undefined ? {} : { io: options.io }),
      },
      owners: {
        home: paths.home,
        projectNames: readProjectNames(paths.home, privacyGuard),
        history,
        hosts,
      },
      hostFacts: { readAt: startedAt, read: async () => hostsFrom(await readTable()) },
      placement,
      trash: trashTool === null ? null : { tool: trashTool, trusted: null },
      git: options.git,
      pruneBinaries: options.pruneBinaries,
      pruneTimeoutMs: pruneBound(options.pruneTimeoutMs),
    };

    result.bounds = bounds;
    if (!dryRun && bounds.raised.length > 0) {
      run.audit.append({ phase: "bounds", items: bounds.items, bytes: bounds.bytes, wallMs: bounds.wallMs, raised: bounds.raised });
    }

    const opened = run.remainders.read();
    const pruned = new Set(opened.filter((path) => !run.remainders.inRoots(path) && remainderGone(path)));
    const kept = opened.filter((path) => (run.remainders.inRoots(path) ? lstatOrNull(path) !== null : !pruned.has(path)));
    result.remainders = kept.filter((path) => run.remainders.inRoots(path));
    if (!dryRun) {
      for (const line of journalPrunedLines([...pruned])) run.audit.append(line);
      run.remainders.rewrite(kept);
      if (result.remainders.length > 0) run.audit.append({ phase: "remainders", locations: result.remainders });
    }

    for (const name of folders.taken ? listTakenRequests(paths.directory) : []) {
      const summary = { ...emptySummary(requestRefOfName(name)!), outcome: "abandoned" as const };
      const request = readTakenRequest(paths.directory, name);
      result.described[summary.requestRef] = {
        action: request?.action ?? null,
        kind: null,
        label: null,
        resourceRef: request !== null && resourceRefFor(run.salt, request.resourceId) === request.resourceRef ? request.resourceRef : null,
      };
      if (!dryRun) {
        run.audit.append({
          phase: "request",
          resourceId: request?.resourceId ?? null,
          kind: null,
          scope: null,
          repoId: null,
          action: request?.action ?? null,
          source: request?.source ?? null,
          ...summary,
        });
        retireTakenRequest(paths.directory, name);
      }
      result.requests.push(dryRun && result.liveRun ? { ...summary, outcome: "in_flight" } : summary);
    }

    const names = folders.inbox ? listInboxRequests(paths.directory) : [];
    for (const [index, name] of names.entries()) {
      if (run.clock() - run.startedAt >= run.max.wallMs) {
        result.notReached = names.length - index;
        break;
      }
      let request: ActionRequestFile | null;
      if (dryRun) {
        const read = readInboxRequest(paths.directory, name);
        if (read.gone) continue;
        request = read.request;
      } else {
        if (takeActionRequest(paths.directory, name) === null) continue;
        request = readTakenRequest(paths.directory, name);
      }
      const summary = emptySummary(requestRefOfName(name)!);
      result.requests.push(summary);
      let stop: boolean;
      try {
        stop = await processRequest(run, name, request, summary);
      } catch (error) {
        summary.outcome = "failed";
        summary.reason =
          error instanceof ActionAuditUnavailableError ? "audit_unavailable" : error instanceof RunLockLostError ? "lock_lost" : "error";
        throw error;
      }
      if (stop) {
        result.notReached = names.length - index - 1;
        break;
      }
    }
  } catch (error) {
    result.error =
      error instanceof ActionAuditUnavailableError || error instanceof RunLockLostError
        ? error.message
        : `the run stopped: ${(error as Error).message}`;
  } finally {
    history?.close();
    if (!dryRun) releaseLock(paths.lock, token);
  }
  return result;
}
