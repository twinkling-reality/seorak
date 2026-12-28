import type { Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { lstatOrNull } from "../fs-utils.ts";
import type { HostLiveness } from "../resources/attribution.ts";
import type { CatalogEntry, CatalogPrune } from "../resources/catalog.ts";
import type { ClassifierContext } from "../resources/classifier.ts";
import { classifyResourceNow, type EvidenceSources } from "../resources/evidence.ts";
import { GIT_EVIDENCE_TIMEOUT_MS, createGitEvidenceSources } from "../resources/git-evidence.ts";
import { isKept } from "../resources/keep.ts";
import type { ProcessSnapshot } from "../resources/platform/types.ts";
import { pruneCommand, pruneResolver } from "../resources/prune-tool.ts";
import type { ResourceClassificationNow } from "../resources/query.ts";
import { sizeDue, type ResourceRecord, type ResourceStore } from "../resources/store.ts";
import { learnedTempPatternsFrom, tempPatterns } from "../resources/tools/test-harness.ts";
import type { AuditRequestContext, MemberSkipReason, RequestReason } from "./audit.ts";
import { kindEvidence, setAsideFolderFor, type PathPlan } from "./kinds.ts";
import { FLAG_READ_TIMEOUT_MS, clearLock, readFlags, readStaleLocks, waitForNoGit } from "./locks.ts";
import { ownerVerdict } from "./owner.ts";
import { runPrune } from "./prune.ts";
import { removeSetAside, setAsideMember, setAsidePathFor } from "./remove.ts";
import { RunLockLostError, readLock } from "./runner-lock.ts";
import {
  HOST_FACTS_MAX_AGE_MS,
  REMOVAL_WALL_MS,
  WORKTREE_WRITE_TAIL_MS,
  type CheckedRequestSummary,
  type Run,
} from "./runner-types.ts";
import { stageForTrash, trashStagePathFor, trashStaged, type TrashTool } from "./trash.ts";
import {
  PATH_ITEM_WALK_LIMITS,
  verifyPathItem,
  verifyPruneItem,
  type ItemChecks,
  type OwnerCheck,
  type VerifyResult,
} from "./verify.ts";
import {
  WORKTREE_FLAG_READ_TIMEOUT_MS,
  WORKTREE_REMOVE_TIMEOUT_MS,
  checkWorktree,
  readWorktreeFlags,
  runWorktreeRemove,
  worktreeGuarded,
  type WorktreeCheck,
} from "./worktree.ts";

/** The owner check for one row's items: its recorded owner, and the sessions recorded in each. */
/** `agent`, for another agent's data: every live session of it counts (owner.ts); null for every other item. */
export function ownerCheck(run: Run, owner: ResourceRecord["owner"], agent: string | null): OwnerCheck {
  return (path) => ownerVerdict(path, owner, { ...run.owners, nowMs: run.now().getTime() }, agent);
}

/**
 * Read the hosts again before an item, once the last read is
 * `HOST_FACTS_MAX_AGE_MS` old and the run is still inside its wall bound (an
 * item past it is bounded `time_limit` before it reads anything). A read that
 * fails leaves no hosts, and every owner check `in_use_unknown` until a read
 * succeeds: the old facts are never kept. The age counts from the moment the
 * read began, so the facts are never taken for newer than they are.
 */
export async function freshHostFacts(run: Run): Promise<void> {
  const at = run.clock();
  if (!Number.isFinite(at)) return;
  if (at - run.hostFacts.readAt < HOST_FACTS_MAX_AGE_MS || at - run.startedAt >= run.max.wallMs) return;
  let hosts: HostLiveness | null;
  try {
    hosts = await run.hostFacts.read();
  } catch {
    hosts = null;
  }
  run.owners.hosts = hosts;
  run.hostFacts.readAt = at;
}

/**
 * Re-classify `record` through the real evidence classifier (`classifyResourceNow`)
 * using fresh host, snapshot, git, keep, sync, and prune-binary evidence.
 */
export async function classifyDefault(run: Run, store: ResourceStore, record: ResourceRecord): Promise<ResourceClassificationNow | null> {
  const facts = run.defaultClassify!;
  const targetRoot = record.location.type === "group" ? record.location.root : record.location.type === "path" ? record.location.path : null;
  let snapshot: ProcessSnapshot | null = null;
  if (targetRoot !== null) {
    try {
      snapshot = await run.snapshot([targetRoot]);
    } catch {
      snapshot = null;
    }
  }
  let learned: string[] = [];
  try {
    learned = learnedTempPatternsFrom(store.readState("learnedTempPatterns"));
  } catch {
    learned = [];
  }
  const context: ClassifierContext = {
    platform: run.verify.platform,
    home: run.verify.home,
    seorakDir: run.verify.seorakDir,
    registeredCheckouts: run.verify.registeredCheckouts,
    resolved: facts.resolved,
    tempPatterns: tempPatterns({ repos: facts.repoLabels, learnedTempPatterns: learned }),
    foldsCase: facts.foldsCase,
    ...(run.uid >= 0 ? { pruneResolves: pruneResolver(run.verify.home, run.uid, run.pruneBinaries) } : {}),
  };
  const sources: EvidenceSources = {
    adapter: facts.adapter,
    context,
    keep: run.verify.keep,
    snapshot,
    endedAt: (sessionId) => {
      try {
        return run.owners.history?.sessions([sessionId]).get(sessionId)?.endedAtMs ?? null;
      } catch {
        return null;
      }
    },
    now: () => run.now().getTime(),
    git: createGitEvidenceSources({
      registeredCheckouts: run.verify.registeredCheckouts,
      guard: run.verify.privacyGuard,
      cache: null,
      ...(run.git === undefined ? {} : { git: run.git }),
    }),
    membersOwnerChecked: run.uid >= 0,
    uid: run.uid >= 0 ? run.uid : null,
    owners: run.owners,
  };
  return classifyResourceNow(store, record.resourceId, sources);
}

/**
 * In a dry run, count what one act would take and stop before it: what is
 * counted passed every check a run makes, so it counts against the run's
 * bounds as a run's act does. True when the caller must stop there; a run
 * that is not dry goes on to write.
 */
function wouldAct(run: Run, summary: CheckedRequestSummary, items: number, bytes: number): boolean {
  if (!run.dryRun) return false;
  summary.wouldAct = { items: (summary.wouldAct?.items ?? 0) + items, bytes: (summary.wouldAct?.bytes ?? 0) + bytes };
  run.acted.items += items;
  run.acted.bytes += bytes;
  return true;
}

/**
 * Set one verified item aside and remove it, with its audit lines and
 * journal entries. Throws when the lock is lost or a line or entry cannot be
 * written, and the item is then untouched.
 */
export function actOn(
  run: Run,
  context: AuditRequestContext,
  summary: CheckedRequestSummary,
  path: string,
  verdict: Extract<VerifyResult, { ok: true }>,
  removal: { folder: string; entriesMax: number; keepCredentialNames: boolean; ledgerPrivateBytes: number | null },
): void {
  const skip = (reason: MemberSkipReason) => {
    summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1;
  };
  if (wouldAct(run, summary, 1, verdict.bytes)) return;
  if (readLock(run.lock)?.record?.token !== run.token) throw new RunLockLostError();
  run.setAsideCount += 1;
  const setAside = setAsidePathFor(path, run.runId, run.setAsideCount, removal.folder);
  run.remainders.open(setAside);
  run.audit.append({
    phase: "before",
    ...context,
    location: path,
    setAside,
    inode: verdict.ino,
    device: verdict.dev,
    privateBytes: verdict.bytes,
    ledgerPrivateBytes: removal.ledgerPrivateBytes,
  });
  run.acted.items += 1;
  run.acted.bytes += verdict.bytes;

  const aside = setAsideMember(path, { ino: verdict.ino, dev: verdict.dev }, run.runId, run.setAsideCount, removal.folder);
  if (aside.kind !== "set_aside") {
    const reason: MemberSkipReason = aside.kind;
    skip(reason);
    run.audit.append({
      phase: "after",
      requestRef: summary.requestRef,
      location: path,
      outcome: "skipped",
      reason,
      setAside: aside.kind === "replaced" ? aside.strandedAt : null,
      bytesFreed: 0,
      bytesTrashed: 0,
      error: aside.kind === "set_aside_failed" ? aside.error : null,
    });
    // Left open: the next run names the location while an entry is stranded there, and forgets it otherwise.
    return;
  }
  const removed = removeSetAside(
    aside.path,
    {
      ino: verdict.ino,
      dev: verdict.dev,
      uid: run.uid,
      entriesMax: removal.entriesMax,
      keepCredentialNames: removal.keepCredentialNames,
      deadline: { clock: run.clock, at: run.clock() + REMOVAL_WALL_MS },
    },
    run.verify.io,
  );
  summary.bytesFreed += removed.bytesFreed;
  if (removed.complete) summary.removed += 1;
  else summary.partial += 1;
  run.audit.append({
    phase: "after",
    requestRef: summary.requestRef,
    location: path,
    outcome: removed.complete ? "removed" : "partial",
    reason: null,
    setAside: removed.complete ? null : aside.path,
    bytesFreed: removed.bytesFreed,
    bytesTrashed: 0,
    error: removed.error,
  });
  if (removed.complete) run.remainders.close(setAside);
}

/**
 * Stage one verified item and hand it to the trash tool, with its audit
 * lines and journal entry (trash.ts). Throws when the lock is lost or a line
 * or entry cannot be written, and the item is then untouched. An item the
 * tool did not move stays staged, its journal entry open.
 */
async function trashItem(
  run: Run,
  context: AuditRequestContext,
  summary: CheckedRequestSummary,
  path: string,
  verdict: Extract<VerifyResult, { ok: true }>,
  folder: string,
  tool: TrashTool,
  ledgerPrivateBytes: number | null,
): Promise<void> {
  const skip = (reason: MemberSkipReason) => {
    summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1;
  };
  if (wouldAct(run, summary, 1, verdict.bytes)) return;
  if (readLock(run.lock)?.record?.token !== run.token) throw new RunLockLostError();
  run.setAsideCount += 1;
  const stage = trashStagePathFor(folder, run.runId, run.setAsideCount);
  const staged = join(stage, basename(path));
  run.remainders.open(stage);
  run.audit.append({
    phase: "before",
    ...context,
    location: path,
    setAside: staged,
    inode: verdict.ino,
    device: verdict.dev,
    privateBytes: verdict.bytes,
    ledgerPrivateBytes,
  });
  run.acted.items += 1;
  run.acted.bytes += verdict.bytes;
  const after = (outcome: "trashed" | "skipped", reason: MemberSkipReason | null, setAside: string | null, bytesTrashed: number, error: string | null) =>
    run.audit.append({ phase: "after", requestRef: summary.requestRef, location: path, outcome, reason, setAside, bytesFreed: 0, bytesTrashed, error });

  const put = stageForTrash(path, { ino: verdict.ino, dev: verdict.dev }, stage, run.uid);
  if (put.kind !== "staged") {
    skip(put.kind);
    after("skipped", put.kind, put.kind === "replaced" ? put.strandedAt : null, 0, put.kind === "set_aside_failed" || put.kind === "trash_failed" ? put.error : null);
    // Left open: the next run names the stage while anything is there, and forgets it otherwise.
    return;
  }
  const moved = await trashStaged(put.path, { ino: verdict.ino, dev: verdict.dev }, put.stage, tool);
  if (moved.kind === "trashed") {
    summary.trashed += 1;
    summary.bytesTrashed += verdict.bytes;
    after("trashed", null, moved.stageRemoved ? null : stage, verdict.bytes, moved.stageRemoved ? null : "the stage folder could not be removed");
    if (moved.stageRemoved) run.remainders.close(stage);
    return;
  }
  // Never renamed back (trash.ts): it stays staged, and every later run names its stage as a remainder.
  const reason: MemberSkipReason = moved.kind === "replaced" ? "replaced" : "trash_failed";
  skip(reason);
  after("skipped", reason, put.path, 0, moved.error);
}

/**
 * `clean` on one path row's item, once the request holds: placed, checked
 * now, then acted on. `bounded` is true when a bound stopped it.
 */
export async function cleanPathItem(
  run: Run,
  record: ResourceRecord,
  entry: CatalogEntry | null,
  plan: Extract<PathPlan, { ok: true }>,
  context: AuditRequestContext,
  summary: CheckedRequestSummary,
): Promise<{ bounded: RequestReason | null }> {
  if (record.location.type !== "path") return { bounded: null };
  const path = record.location.path;
  const skip = (reason: MemberSkipReason) => {
    summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1;
  };
  if (run.acted.items >= run.max.items) return { bounded: "item_limit" };
  if (run.clock() - run.startedAt >= run.max.wallMs) return { bounded: "time_limit" };

  const folder = setAsideFolderFor(record, run.placement);
  if (folder === null) {
    skip("outside_roots");
    return { bounded: null };
  }
  const snapshot = await run.snapshot([path]);
  const nowMs = run.now().getTime();
  const checks: ItemChecks = {
    ...run.verify,
    quietMs: plan.quietMs,
    walk: PATH_ITEM_WALK_LIMITS,
    credentialNames: plan.credentialNames,
    checkoutNames: "refuse",
    keptInside: "ignore",
    snapshot,
    nowMs,
    owner: ownerCheck(run, record.owner, null),
  };
  const verdict = await verifyPathItem(path, record, {
    ...checks,
    setAsideFolder: folder,
    kindCheck: () =>
      kindEvidence(record, entry, {
        root: folder,
        registeredCheckouts: run.verify.registeredCheckouts,
        guard: run.verify.privacyGuard,
        nowMs,
      }),
  });
  if (!verdict.ok) {
    skip(verdict.reason);
    return { bounded: null };
  }
  if (run.acted.bytes + verdict.bytes > run.max.bytes) {
    skip("byte_limit");
    return { bounded: null };
  }
  actOn(run, context, summary, path, verdict, {
    folder,
    entriesMax: PATH_ITEM_WALK_LIMITS.entriesMax,
    keepCredentialNames: plan.credentialNames === "skip",
    // No size the scanner's own rule says is due for re-measuring bounds a drain (U5c N2).
    ledgerPrivateBytes: sizeDue(record, verdict, nowMs) ? null : record.bytes.private,
  });
  return { bounded: null };
}

/**
 * `clean` through a tool's own prune on one catalog cache (A2), once the
 * request holds: placed, a binary Seorak trusts found, checked now without a
 * walk, held to the ledger's last private size while the scanner's own rule
 * calls it current (store.ts `sizeDue`), and started only with its
 * whole bound left of the run's budget.
 */
export async function prunePathItem(
  run: Run,
  record: ResourceRecord,
  prune: CatalogPrune,
  context: AuditRequestContext,
  summary: CheckedRequestSummary,
): Promise<{ bounded: RequestReason | null }> {
  if (record.location.type !== "path") return { bounded: null };
  const path = record.location.path;
  const skip = (reason: MemberSkipReason) => {
    summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1;
  };
  if (run.acted.items >= run.max.items) return { bounded: "item_limit" };
  if (run.clock() - run.startedAt >= run.max.wallMs) return { bounded: "time_limit" };

  // Placed as `clean`'s item is, though nothing is set aside.
  const folder = setAsideFolderFor(record, run.placement);
  if (folder === null) {
    skip("outside_roots");
    return { bounded: null };
  }
  // The same answer the offer had (prune-tool.ts), asked again now; PATH is never read.
  const command = pruneCommand(prune, path, run.verify.home, run.uid, run.pruneBinaries);
  if (command === null) {
    skip("tool_unavailable");
    return { bounded: null };
  }
  const snapshot = await run.snapshot([path]);
  const nowMs = run.now().getTime();
  const verdict = verifyPruneItem(path, record, {
    ...run.verify,
    folder,
    snapshot,
    nowMs,
    owner: ownerCheck(run, record.owner, null),
  });
  if (!verdict.ok) {
    skip(verdict.reason);
    return { bounded: null };
  }
  const bound = sizeDue(record, verdict, nowMs) ? null : record.bytes.private;
  if (bound === null) {
    skip("unverified");
    return { bounded: null };
  }
  if (run.acted.bytes + bound > run.max.bytes) {
    skip("byte_limit");
    return { bounded: null };
  }
  // Started only with its whole bound still left, so the run's budget never cuts it short.
  if (run.startedAt + run.budgetMs - run.clock() < run.pruneTimeoutMs) return { bounded: "time_limit" };

  if (wouldAct(run, summary, 1, bound)) return { bounded: null };
  if (readLock(run.lock)?.record?.token !== run.token) throw new RunLockLostError();
  // The item itself stands as `setAside`: nothing moves it, so no remainder is opened.
  run.audit.append({
    phase: "before",
    ...context,
    location: path,
    setAside: path,
    inode: verdict.ino,
    device: verdict.dev,
    privateBytes: bound,
    ledgerPrivateBytes: bound,
    prune: { file: command.file, args: command.args },
  });
  run.acted.items += 1;
  run.acted.bytes += bound;
  const done = await runPrune(command, run.pruneTimeoutMs);
  const after = (outcome: "pruned" | "skipped", reason: MemberSkipReason | null, exitStatus: number | null, error: string | null) =>
    run.audit.append({ phase: "after", requestRef: summary.requestRef, location: path, outcome, reason, setAside: null, bytesFreed: 0, bytesTrashed: 0, exitStatus, error });
  if (done.kind === "pruned") {
    summary.pruned += 1;
    after("pruned", null, done.exitStatus, null);
    return { bounded: null };
  }
  skip(done.kind);
  after("skipped", done.kind, done.kind === "prune_failed" ? done.exitStatus : null, done.error);
  return { bounded: null };
}

/**
 * `trash` on one path row's item, once the request holds: placed, checked
 * now, then staged and handed to the tool. `bounded` is true when a bound
 * stopped it.
 */
export async function trashPathItem(
  run: Run,
  record: ResourceRecord,
  plan: Extract<PathPlan, { ok: true }>,
  context: AuditRequestContext,
  summary: CheckedRequestSummary,
  tool: TrashTool,
  ownerAgent: string | null,
): Promise<{ bounded: RequestReason | null }> {
  if (record.location.type !== "path") return { bounded: null };
  const path = record.location.path;
  const skip = (reason: MemberSkipReason) => {
    summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1;
  };
  if (run.acted.items >= run.max.items) return { bounded: "item_limit" };
  if (run.clock() - run.startedAt >= run.max.wallMs) return { bounded: "time_limit" };

  const folder = setAsideFolderFor(record, run.placement);
  if (folder === null) {
    skip("outside_roots");
    return { bounded: null };
  }
  const snapshot = await run.snapshot([path]);
  const checks: ItemChecks = {
    ...run.verify,
    quietMs: plan.quietMs,
    walk: PATH_ITEM_WALK_LIMITS,
    credentialNames: plan.credentialNames,
    // A repository goes whole, its own and nested git folders with it; every other kind refuses a checkout inside.
    checkoutNames: record.kind === "worktree" ? "allow" : "refuse",
    keptInside: "refuse",
    snapshot,
    nowMs: run.now().getTime(),
    owner: ownerCheck(run, record.owner, ownerAgent),
  };
  // No kind check: the kind's evidence is what made the row `needs_review`, and the developer acknowledged it.
  const verdict = await verifyPathItem(path, record, { ...checks, setAsideFolder: folder, kindCheck: async () => null });
  if (!verdict.ok) {
    skip(verdict.reason);
    return { bounded: null };
  }
  if (run.acted.bytes + verdict.bytes > run.max.bytes) {
    skip("byte_limit");
    return { bounded: null };
  }
  await trashItem(run, context, summary, path, verdict, folder, tool, record.bytes.private);
  return { bounded: null };
}

/**
 * `clear_lock` on one worktree row's locks, once the request holds (locks.ts).
 */
export async function clearRowLocks(run: Run, record: ResourceRecord, context: AuditRequestContext, summary: CheckedRequestSummary): Promise<{ bounded: RequestReason | null }> {
  if (record.location.type !== "path") throw new Error("clear_lock reached a row with no path");
  const row = record.location.path;
  const skip = (reason: MemberSkipReason) => {
    summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1;
  };
  const refuse = (reason: MemberSkipReason) => {
    skip(reason);
    return { bounded: null };
  };
  if (run.acted.items >= run.max.items) return { bounded: "item_limit" };
  if (run.clock() - run.startedAt >= run.max.wallMs) return { bounded: "time_limit" };

  if (run.verify.keep === null) return refuse("in_use_unknown");
  if (isKept(run.verify.keep, [row], run.verify.platform)) return refuse("protected");
  const owner = ownerCheck(run, record.owner, null)(row);
  if (owner !== null) return refuse(owner);

  const read = await readStaleLocks(row, {
    registeredCheckouts: run.verify.registeredCheckouts,
    guard: run.verify.privacyGuard,
    uid: run.uid,
    nowMs: run.now().getTime(),
  });
  if (!read.ok) return refuse(read.reason);
  const { locks, folders } = read;
  if (isKept(run.verify.keep, [row, ...folders, ...locks.map((lock) => lock.path)], run.verify.platform)) return refuse("protected");
  if (run.acted.items + locks.length > run.max.items) return { bounded: "item_limit" };
  const flags = await readFlags([...folders, ...locks.map((lock) => lock.path)], FLAG_READ_TIMEOUT_MS);
  if (flags !== "clear") return refuse("flagged");

  const stopped = await waitForNoGit();
  if (stopped !== null) return refuse(stopped);
  if (wouldAct(run, summary, locks.length, locks.reduce((total, lock) => total + lock.stats.size, 0))) return { bounded: null };
  const nowMs = run.now().getTime();
  for (const lock of locks) {
    if (readLock(run.lock)?.record?.token !== run.token) throw new RunLockLostError();
    run.setAsideCount += 1;
    const aside = setAsidePathFor(lock.path, run.runId, run.setAsideCount, lock.folder);
    run.remainders.open(aside, { gitDir: true });
    run.audit.append({
      phase: "before",
      ...context,
      location: lock.path,
      setAside: aside,
      inode: lock.stats.ino,
      device: lock.stats.dev,
      privateBytes: lock.stats.size,
      ledgerPrivateBytes: null,
    });
    run.acted.items += 1;
    run.acted.bytes += lock.stats.size;
    const after = (outcome: "removed" | "partial" | "skipped", reason: MemberSkipReason | null, setAside: string | null, bytesFreed: number, error: string | null) =>
      run.audit.append({ phase: "after", requestRef: summary.requestRef, location: lock.path, outcome, reason, setAside, bytesFreed, bytesTrashed: 0, error });

    const cleared = clearLock(lock, aside, { uid: run.uid, nowMs });
    switch (cleared.kind) {
      case "removed":
        summary.removed += 1;
        summary.bytesFreed += lock.stats.size;
        after("removed", null, null, lock.stats.size, null);
        run.remainders.close(aside);
        break;
      case "gone":
        skip("gone");
        after("skipped", "gone", null, 0, null);
        run.remainders.close(aside);
        break;
      case "set_aside_failed":
        skip("set_aside_failed");
        after("skipped", "set_aside_failed", null, 0, cleared.error);
        break;
      case "lock_changed":
        skip("lock_changed");
        after("skipped", "lock_changed", cleared.strandedAt, 0, null);
        if (cleared.strandedAt === null) run.remainders.close(aside);
        break;
      case "unlink_failed":
        summary.partial += 1;
        after("partial", null, aside, 0, cleared.error);
        break;
    }
  }
  return { bounded: null };
}

/**
 * `remove_worktree` on one linked worktree row, once the request holds
 * (worktree.ts).
 */
export async function removeRowWorktree(
  run: Run,
  record: ResourceRecord,
  plan: Extract<PathPlan, { ok: true }>,
  fingerprint: string,
  context: AuditRequestContext,
  summary: CheckedRequestSummary,
): Promise<{ bounded: RequestReason | null }> {
  if (record.location.type !== "path") return { bounded: null };
  const row = record.location.path;
  const skip = (reason: MemberSkipReason) => {
    summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1;
  };
  const refuse = (reason: MemberSkipReason) => {
    skip(reason);
    return { bounded: null };
  };
  if (run.acted.items >= run.max.items) return { bounded: "item_limit" };
  if (run.clock() - run.startedAt >= run.max.wallMs) return { bounded: "time_limit" };

  const snapshot = await run.snapshot([row]);
  const nowMs = run.now().getTime();
  const walkEndsAt = run.clock() + PATH_ITEM_WALK_LIMITS.wallMs;
  const checks: ItemChecks = {
    ...run.verify,
    quietMs: plan.quietMs,
    walk: PATH_ITEM_WALK_LIMITS,
    credentialNames: plan.credentialNames,
    checkoutNames: "own_git_file",
    keptInside: "refuse",
    snapshot,
    nowMs,
    owner: ownerCheck(run, record.owner, null),
  };
  let checked = null as WorktreeCheck | null;
  const verdict = await verifyPathItem(row, record, {
    ...checks,
    setAsideFolder: dirname(row),
    kindCheck: async () => {
      checked = await checkWorktree(row, {
        record,
        fingerprint,
        registeredCheckouts: run.verify.registeredCheckouts,
        guard: run.verify.privacyGuard,
        uid: run.uid,
        nowMs,
        snapshot,
        checks,
        walkEndsAt,
        ...(run.git === undefined ? {} : { git: run.git }),
      });
      return checked.ok ? null : checked.reason;
    },
  });
  if (!verdict.ok) return refuse(verdict.reason);
  if (checked === null || !checked.ok) return refuse("unverified");
  const removal = checked.removal;
  if (run.acted.bytes + verdict.bytes > run.max.bytes) return refuse("byte_limit");
  const flags = await readWorktreeFlags(removal, WORKTREE_FLAG_READ_TIMEOUT_MS);
  if (flags !== "clear") return refuse("flagged");
  if (run.startedAt + run.budgetMs - run.clock() < WORKTREE_WRITE_TAIL_MS) return { bounded: "time_limit" };
  const guarded = await worktreeGuarded(removal, {
    guard: run.verify.privacyGuard,
    timeoutMs: GIT_EVIDENCE_TIMEOUT_MS,
    ...(run.git === undefined ? {} : { git: run.git }),
  });
  if (!guarded) return refuse("unguarded");

  if (wouldAct(run, summary, 1, verdict.bytes)) return { bounded: null };
  if (readLock(run.lock)?.record?.token !== run.token) throw new RunLockLostError();
  run.remainders.open(row, { worktree: true });
  run.remainders.open(removal.admin, { worktree: true });
  run.audit.append({
    phase: "before",
    ...context,
    location: row,
    setAside: row,
    inode: verdict.ino,
    device: verdict.dev,
    privateBytes: verdict.bytes,
    ledgerPrivateBytes: sizeDue(record, verdict, nowMs) ? null : record.bytes.private,
    worktree: { admin: removal.admin, head: removal.head, branch: removal.branch },
  });
  run.acted.items += 1;
  run.acted.bytes += verdict.bytes;

  const adminBefore = lstatOrNull(removal.admin);
  const result = await runWorktreeRemove(removal, { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS, ...(run.git === undefined ? {} : { git: run.git }) });
  const rowLeft = lstatOrNull(row);
  const adminLeft = lstatOrNull(removal.admin);
  const after = (outcome: "removed" | "partial" | "skipped", reason: MemberSkipReason | null, setAside: string | null, bytesFreed: number, error: string | null) =>
    run.audit.append({ phase: "after", requestRef: summary.requestRef, location: row, outcome, reason, setAside, bytesFreed, bytesTrashed: 0, error });
  const unchanged = (now: Stats | null, before: { ino: number; dev: number } | null) => now !== null && before !== null && now.ino === before.ino && now.dev === before.dev;
  if (rowLeft === null && adminLeft === null) {
    summary.removed += 1;
    summary.bytesFreed += verdict.bytes;
    after("removed", null, null, verdict.bytes, null);
    run.remainders.close(row);
    run.remainders.close(removal.admin);
    return { bounded: null };
  }
  if (result?.status === 128 && unchanged(rowLeft, verdict) && unchanged(adminLeft, adminBefore)) {
    skip("git_refused");
    after("skipped", "git_refused", null, 0, null);
    run.remainders.close(row);
    run.remainders.close(removal.admin);
    return { bounded: null };
  }
  summary.partial += 1;
  if (rowLeft === null) run.remainders.close(row);
  if (adminLeft === null) run.remainders.close(removal.admin);
  const why =
    result === null ? "git did not finish in time, or could not start" : result.status === 128 ? "git exited 128, as it does when it stops before deleting anything" : `git exited ${result.status}`;
  const left =
    rowLeft === null
      ? "the row is gone, and its admin folder is still there"
      : adminLeft === null
        ? "its admin folder is gone, and the row is still there, maybe in part"
        : unchanged(rowLeft, verdict) && unchanged(adminLeft, adminBefore)
          ? "the row and its admin folder are both still there, and may be whole"
          : "the row and its admin folder are both still there, and at least one is no longer the folder checked";
  after("partial", null, rowLeft !== null ? row : removal.admin, 0, `${why}; ${left}`);
  return { bounded: null };
}
