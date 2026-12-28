import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  statSync,
  writeSync,
} from "node:fs";
import {
  type CompactSyncBatch,
  parseCompactSyncBatch,
  parseCompactSyncErrorResponse,
  parseCompactSyncReceipt,
  resolveEffectiveEntitlements,
  seorakRoutes,
} from "@seorak/types";
import { readBoundedJsonResponse } from "./bounded-json-response.ts";
import { archiveKeyReplacedAt, buildCompactSyncBatch, RefusedSyncBatchError, renameCompactSyncBatch } from "./compact-sync/batch.ts";
import {
  RECEIPT_RESPONSE_BYTES,
  answerRebaseline,
  applyRebaselineDirective,
  archiveKeyThatStopsSync,
  authorization,
  cachedDataPlaneStatus,
  cachedServerEntitlement,
  askForChain,
  chainPlace,
  compactSyncOffered,
  effectiveEntitlement,
  entitledDataPlaneRefreshDue,
  localManagedLifecycleWindow,
  localManagedSyncCoverage,
  normalizedWorkerUrl,
  noteGivenUpBatch,
  noteOlderCopy,
  observeDowngradedDataPlane,
  olderCopyUntil,
  refreshDataPlaneStatus,
  signedInToAnotherHome,
  syncsWithAnotherHome,
  rememberedDataPlaneStatus,
  refused,
  rememberChainHome,
  syncErrorReasonFor,
  timedFetch,
  type LocalRebaselineOutcome,
} from "./compact-sync/status.ts";
import {
  readEventLogGeneration,
  readEventLogTail,
  withEventLogLock,
} from "./event-log.ts";
import type { DrainEventQueueResult } from "./ingest-queue.ts";
import {
  acknowledgePendingCompactSync,
  applyLocalRebaseline,
  buildLocalSyncCandidate,
  continueManagedChain,
  clearLocalTransportError,
  compactSyncActivated,
  dropPendingCompactSync,
  readLocalManagedBacklog,
  type LocalSyncCandidate,
  type LocalSyncRows,
  persistPendingCompactSync,
  readLocalManagedSyncState,
  recordLocalSyncAttempt,
  recordLocalSyncError,
  replacePendingCompactSync,
  resendNewestHour,
} from "./local-sync-store.ts";
import { resolveEventLogPathContext } from "./paths.ts";

export {
  applyRebaselineDirective,
  archiveKeyReplacedAt,
  archiveKeyThatStopsSync,
  buildCompactSyncBatch,
  localManagedLifecycleWindow,
  localManagedSyncCoverage,
  signedInToAnotherHome,
  syncsWithAnotherHome,
  type LocalRebaselineOutcome,
};

export type ManagedCompactSyncDrain =
  | { kind: "legacy" }
  // The worker did not say which of the other two it is, so raw events may still be owed.
  | { kind: "unanswered"; result: DrainEventQueueResult }
  | { kind: "handled"; result: DrainEventQueueResult };

type SendableBatch = { withheld: number } & (
  | { kind: "ready"; candidate: LocalSyncCandidate; batch: CompactSyncBatch }
  | { kind: "empty" }
  | { kind: "refused" }
);

/**
 * The next batch the protocol takes. A row it refuses on its own is left out and counted,
 * so that it does not hold back the others, unless its key itself cannot be named (on Node 22,
 * a NUL character in it). It stays due, and is tried again each time: a later report can heal it.
 */
function buildSendableBatch(input: {
  installationId: string;
  sequence: number;
  previousBatchSha256: string | null;
  nowMs: number;
  directory?: string;
  withoutArchives: boolean;
}): SendableBatch {
  const { nowMs, withoutArchives, ...rest } = input;
  const directory = input.directory === undefined ? {} : { directory: input.directory };
  const without: LocalSyncRows = { sessions: [], hours: [], transitions: [], archives: [] };
  const kinds = ["sessions", "hours", "transitions", "archives"] as const;
  const place = { ...rest, olderCopyUntil: olderCopyUntil(input.directory), createdAt: new Date(nowMs).toISOString() };
  for (let withheld = 0; ; ) {
    const candidate = buildLocalSyncCandidate({ nowMs, without, withoutArchives, ...directory });
    if (!candidate) return { kind: "empty", withheld };
    try {
      const batch = buildCompactSyncBatch(candidate, place);
      return { kind: "ready", candidate, batch, withheld };
    } catch (error) {
      if (!(error instanceof RefusedSyncBatchError)) return { kind: "refused", withheld };
      for (const kind of kinds) {
        without[kind] = [...new Set([...without[kind], ...error.rows[kind]])];
      }
      const total = kinds.reduce((sum, kind) => sum + without[kind].length, 0);
      // No new name: a row that cannot be left out by its name would come back for ever.
      if (total === withheld) return { kind: "refused", withheld };
      withheld = total;
    }
  }
}

/** What a drain may still do about a refused chain. Each happens once, whatever the cell says. */
interface DrainRestarts {
  start: boolean;
  answerAgain: boolean;
  goOn: boolean;
}

/**
 * The cell does not hold the chain of this installation. When it has a baseline that this
 * installation never took, the chain went with the hosted copy: all of the local history is
 * due again, from sequence 1. Happens once for each baseline.
 *
 * When the baseline was taken and the first batch is refused, the cell still holds a batch from
 * before that: the answer to the baseline was lost, and another installation answered since. It
 * is given again, once in a drain, and the cell drops what it held since before that other
 * answer. All of the local history is due, so nothing is missing afterwards.
 */
async function startMissedBaseline(
  input: Parameters<typeof refreshDataPlaneStatus>[0] & { installationId: string },
  may: DrainRestarts,
): Promise<DrainRestarts | null> {
  if ((await chainPlace(input)) === "elsewhere") return null;
  const status = await refreshDataPlaneStatus(input);
  const served = status?.rebaseline?.baselineEpoch ?? 0;
  if (may.start && applyLocalRebaseline(served, input.directory, new Date(input.nowMs).toISOString()).applied) {
    return { ...may, start: false };
  }
  const state = readLocalManagedSyncState(input.directory);
  if (!may.answerAgain || served === 0 || served !== state.baselineEpoch || state.nextSequence !== 1) {
    return null;
  }
  return (await answerRebaseline({ ...input, baselineEpoch: served })) ? { ...may, answerAgain: false } : null;
}

/**
 * The cell and this state folder disagree about the chain at one baseline: the folder is an
 * older copy, the database of the cell was restored, or a batch that was given up was stored
 * after all. The cell says where it stands, and the chain goes on from there.
 *
 * Without a note of the home, the cell has to hold the last batch that this folder knows of.
 * Otherwise history would go to a home that never had it. Where both sides agree about the
 * chain, the refusal has another reason, and going on would change nothing.
 */
async function continueFromTheCell(
  input: Parameters<typeof refreshDataPlaneStatus>[0] & { installationId: string },
  may: DrainRestarts,
): Promise<DrainRestarts | null> {
  const place = may.goOn ? await chainPlace(input) : "elsewhere";
  if (place === "elsewhere") return null;
  const state = readLocalManagedSyncState(input.directory);
  const { nextSequence, previousBatchSha256 } = state;
  const asked = { ...input, installationId: state.installationId ?? input.installationId };
  const chain = await askForChain(asked);
  const status = rememberedDataPlaneStatus(input);
  if (chain === null || status === null) return null;
  const { receipt } = chain;
  const held = receipt?.sequence ?? 0;
  if (held === nextSequence - 1 && (receipt?.batchSha256 ?? null) === previousBatchSha256) return null;
  if (place === "unknown" && nextSequence > 1) {
    const last = await askForChain(asked, nextSequence - 1);
    if (last?.receipt?.batchSha256 !== previousBatchSha256) return null;
  }
  const served = status.rebaseline?.baselineEpoch ?? 0;
  // A folder never knows a higher baseline than the cell had, so then the cell was set back.
  const setBack = served < state.baselineEpoch;
  if (receipt !== null && held >= nextSequence && !setBack && !noteOlderCopy(receipt, nextSequence, input.directory)) {
    return null;
  }
  continueManagedChain(receipt, nextSequence, served, input.directory);
  return { ...may, goOn: false };
}

/**
 * Until when the archives of a home wait, because its allowance is spent. A new month brings
 * a new one; a home that keeps too many is asked again once a day.
 */
const archivesWaitUntil = new Map<string, number>();
const DAY_MS = 24 * 60 * 60 * 1000;

/** Later than a day ahead only when the clock was, so that one is over. */
function archivesWait(home: string, nowMs: number): boolean {
  const left = (archivesWaitUntil.get(home) ?? 0) - nowMs;
  return left > 0 && left <= DAY_MS;
}

/** The batch of a folder that the cell refused last, with no unanswered request since. */
const lastRefused = new Map<string, string>();

function pauseArchives(home: string, nowMs: number): void {
  const now = new Date(nowMs);
  const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1);
  archivesWaitUntil.set(home, Math.min(nowMs + DAY_MS, nextMonth));
}

/** Kept after an accepted batch too, which clears it: the copy is not complete. */
function recordIncomplete(input: {
  withheld: number;
  withoutArchives: boolean;
  nowMs: number;
  directory: string | undefined;
}): void {
  const at = new Date(input.nowMs).toISOString();
  if (input.withheld > 0) {
    recordLocalSyncError({ reason: "local-state", at, retriable: false }, input.directory);
  } else if (input.withoutArchives && readLocalManagedBacklog(input.directory, input.nowMs).archives > 0) {
    recordLocalSyncError({ reason: "capacity", at, retriable: true }, input.directory);
  }
}

export async function drainManagedCompactSync(input: {
  workerUrl: string;
  installationId: string;
  ingestKey?: string;
  readKey?: string;
  directory?: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
  signal?: AbortSignal;
  onAccepted?: () => Promise<void>;
}, may: DrainRestarts = { start: true, answerAgain: true, goOn: true }): Promise<ManagedCompactSyncDrain> {
  const workerUrl = normalizedWorkerUrl(input.workerUrl);
  const fetchImpl = input.fetchImpl ?? fetch;
  const nowMs = input.nowMs ?? Date.now();
  const cached = cachedServerEntitlement(input.directory);
  if (cached && nowMs < Date.parse(cached.refreshAfter)) {
    const effective = resolveEffectiveEntitlements(cached, nowMs);
    if (!effective.hosted.managedSync) {
      await observeDowngradedDataPlane({
        workerUrl,
        ...(input.ingestKey ? { ingestKey: input.ingestKey } : {}),
        ...(input.readKey ? { readKey: input.readKey } : {}),
        ...(input.directory ? { directory: input.directory } : {}),
        fetchImpl,
        nowMs,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      return {
        kind: "handled",
        result: {
          acceptedEvents: 0,
          acceptedChunks: 0,
          rejectedLocalRecords: 0,
          blocked: false,
        },
      };
    }
  }
  const offered = await compactSyncOffered(
    workerUrl,
    fetchImpl,
    nowMs,
    input.directory,
    input.signal,
  );
  if (offered !== "yes") {
    const activated = compactSyncActivated(input.directory);
    return offered === "unknown" || activated
      ? {
          kind: activated ? "handled" : "unanswered",
          result: refused({
            reason: "network",
            retriable: true,
            ...(input.directory ? { directory: input.directory } : {}),
            nowMs,
          }),
        }
      : { kind: "legacy" };
  }

  const entitlement = await effectiveEntitlement({
    workerUrl,
    ...(input.ingestKey ? { ingestKey: input.ingestKey } : {}),
    ...(input.readKey ? { readKey: input.readKey } : {}),
    ...(input.directory ? { directory: input.directory } : {}),
    fetchImpl,
    nowMs,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (!entitlement.hosted.managedSync) {
    await observeDowngradedDataPlane({
      workerUrl,
      ...(input.ingestKey ? { ingestKey: input.ingestKey } : {}),
      ...(input.readKey ? { readKey: input.readKey } : {}),
      ...(input.directory ? { directory: input.directory } : {}),
      fetchImpl,
      nowMs,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    return {
      kind: "handled",
      result: {
        acceptedEvents: 0,
        acceptedChunks: 0,
        rejectedLocalRecords: 0,
        blocked: false,
      },
    };
  }

  let state = readLocalManagedSyncState(input.directory);
  const priorDataPlane = cachedDataPlaneStatus(input.directory);
  const entitlementIssuedAt =
    cachedServerEntitlement(input.directory)?.issuedAt ?? null;
  const dataPlane = entitledDataPlaneRefreshDue({
    workerUrl,
    ...(input.directory ? { directory: input.directory } : {}),
    fetchImpl,
    state,
    cachedStatus: priorDataPlane,
    entitlementIssuedAt,
    nowMs,
  })
    ? await refreshDataPlaneStatus({
        workerUrl,
        ...(input.ingestKey ? { ingestKey: input.ingestKey } : {}),
        ...(input.readKey ? { readKey: input.readKey } : {}),
        ...(input.directory ? { directory: input.directory } : {}),
        fetchImpl,
        nowMs,
        ...(input.signal ? { signal: input.signal } : {}),
      })
    : priorDataPlane;
  // A status that could not be refreshed can still ask for a baseline that was answered long
  // ago. An accepted batch after it says so, and another answer could end the chain it is in.
  const begun =
    state.nextSequence > 1 && state.baselineEpoch === dataPlane?.rebaseline?.baselineEpoch;
  const home = { ...input, workerUrl, fetchImpl };
  if (dataPlane?.rebaseline?.required && !begun && (await chainPlace(home)) !== "elsewhere") {
    const outcome = await applyRebaselineDirective({
      workerUrl,
      installationId: input.installationId,
      status: dataPlane,
      ...(input.ingestKey ? { ingestKey: input.ingestKey } : {}),
      ...(input.directory ? { directory: input.directory } : {}),
      fetchImpl,
      nowMs,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (outcome && !outcome.acknowledged) {
      return {
        kind: "handled",
        result: refused({
          reason: "network",
          retriable: true,
          ...(input.directory ? { directory: input.directory } : {}),
          nowMs,
        }),
      };
    }
    state = readLocalManagedSyncState(input.directory);
  }
  // The cell asks for a baseline only until the first installation of the owner answers. Any
  // other one learns from the epoch that it may have missed it, and from the answer to its
  // next batch whether it did: a chain can also have begun after the deletion.
  const servedEpoch = dataPlane?.rebaseline?.baselineEpoch ?? 0;

  let batchValue: CompactSyncBatch | null = null;
  let candidate: LocalSyncCandidate | null = null;
  let withheld = 0;
  const archiveHome = `${workerUrl}\u0000${input.directory ?? ""}`;
  const withoutArchives = archivesWait(archiveHome, nowMs);
  const carriedOver = state.pendingBatchJson !== null;
  if (state.pendingBatchJson && state.pendingCandidateJson) {
    try {
      batchValue = parseCompactSyncBatch(JSON.parse(state.pendingBatchJson));
      candidate = JSON.parse(state.pendingCandidateJson) as LocalSyncCandidate;
    } catch {
      batchValue = null;
      candidate = null;
    }
    if (!batchValue || !candidate) {
      return {
        kind: "handled",
        result: refused({
          reason: "local-state",
          retriable: false,
          ...(input.directory ? { directory: input.directory } : {}),
          nowMs,
        }),
      };
    }
  } else {
    const place = {
      installationId: state.installationId ?? input.installationId,
      sequence: state.nextSequence,
      previousBatchSha256: state.previousBatchSha256,
      nowMs,
      withoutArchives,
      ...(input.directory ? { directory: input.directory } : {}),
    };
    let fresh = buildSendableBatch(place);
    if (
      fresh.kind === "empty" &&
      servedEpoch > state.baselineEpoch &&
      state.nextSequence > 1 &&
      resendNewestHour(input.directory)
    ) {
      fresh = buildSendableBatch(place);
    }
    withheld = fresh.withheld;
    if (fresh.kind === "refused") {
      return {
        kind: "handled",
        result: refused({
          reason: "local-state",
          retriable: false,
          ...(input.directory ? { directory: input.directory } : {}),
          nowMs,
        }),
      };
    }
    if (fresh.kind === "empty") {
      // The cell has answered since the fault: a failed question about its health is not
      // remembered, and a batch or an answer that did not arrive would still be waiting.
      clearLocalTransportError(input.directory);
      recordIncomplete({ withheld, withoutArchives, nowMs, directory: input.directory });
      return {
        kind: "handled",
        result: {
          acceptedEvents: 0,
          acceptedChunks: 0,
          rejectedLocalRecords: withheld,
          blocked: false,
        },
      };
    }
    candidate = fresh.candidate;
    batchValue = fresh.batch;
    persistPendingCompactSync(
      {
        installationId: batchValue.installationId,
        batchJson: JSON.stringify(batchValue),
        candidateJson: JSON.stringify(candidate),
      },
      input.directory,
    );
    state = readLocalManagedSyncState(input.directory);
  }

  recordLocalSyncAttempt(new Date(nowMs).toISOString(), input.directory);
  let response: Response;
  let answer: unknown;
  try {
    response = await timedFetch(
      fetchImpl,
      `${workerUrl}${seorakRoutes.compactSyncBatches()}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...authorization(input.ingestKey),
        },
        body: state.pendingBatchJson ?? JSON.stringify(batchValue),
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    answer = await readBoundedJsonResponse(response, RECEIPT_RESPONSE_BYTES);
  } catch {
    lastRefused.delete(archiveHome);
    return {
      kind: "handled",
      result: refused({
        reason: "network",
        retriable: true,
        ...(input.directory ? { directory: input.directory } : {}),
        nowMs,
      }),
    };
  }
  if (!response.ok) {
    const error = parseCompactSyncErrorResponse(answer);
    // An older build named a batch after its content alone, and the worker takes a name once.
    // This one may be refused because its name is taken, so it goes out under a new one. That
    // happens once: the new name is not the old kind.
    const renamed =
      error?.code === "batch_conflict" && batchValue.batchId === candidate.batchId
        ? renameCompactSyncBatch(batchValue)
        : null;
    if (renamed !== null && state.pendingBatchJson !== null) {
      // When another process changed the pending batch meanwhile, this goes on from that one.
      replacePendingCompactSync(state.pendingBatchJson, JSON.stringify(renamed), input.directory);
      return drainManagedCompactSync(input, may);
    }
    // The cell stored nothing of the batch: it returns the receipt of one that it holds before
    // it looks at the allowance. So its rows can go out without the archives, which stay due.
    // An earlier request for this batch that was not answered may still store it, though. So a
    // batch of an earlier drain is given up at its second refusal, not at the first.
    const givenUp = !carriedOver || lastRefused.get(archiveHome) === batchValue.batchId;
    lastRefused.set(archiveHome, batchValue.batchId);
    if (error?.code === "archive_allowance_exhausted" && batchValue.archives.length > 0 && givenUp) {
      noteGivenUpBatch(batchValue.batchSha256, input.directory);
      dropPendingCompactSync(state.pendingBatchJson ?? JSON.stringify(batchValue), input.directory);
      pauseArchives(archiveHome, nowMs);
      return drainManagedCompactSync(input, may);
    }
    // A cell that holds a first batch refuses another one by its name or by its sequence.
    if (error?.code === "sequence_conflict" || error?.code === "batch_conflict") {
      const cell = { ...input, workerUrl, fetchImpl, nowMs };
      const left = (await startMissedBaseline(cell, may)) ?? (await continueFromTheCell(cell, may));
      if (left !== null) return drainManagedCompactSync(input, left);
    }
    const retriable =
      response.status === 408 ||
      response.status === 425 ||
      response.status === 429 ||
      response.status >= 500 ||
      error?.code === "sync_unavailable" ||
      error?.code === "archive_allowance_exhausted";
    return {
      kind: "handled",
      result: refused({
        reason: syncErrorReasonFor(response.status, error?.code),
        retriable,
        status: response.status,
        ...(input.directory ? { directory: input.directory } : {}),
        nowMs,
      }),
    };
  }
  const receipt = parseCompactSyncReceipt(answer);
  if (
    !receipt ||
    receipt.batchId !== batchValue.batchId ||
    receipt.batchSha256 !== batchValue.batchSha256 ||
    receipt.installationId !== batchValue.installationId ||
    receipt.sequence !== batchValue.sequence
  ) {
    return {
      kind: "handled",
      result: refused({
        reason: "protocol",
        retriable: false,
        status: response.status,
        ...(input.directory ? { directory: input.directory } : {}),
        nowMs,
      }),
    };
  }
  await rememberChainHome(home, receipt.sequence === 1, servedEpoch);
  acknowledgePendingCompactSync(
    {
      batchId: receipt.batchId,
      batchSha256: receipt.batchSha256,
      candidate,
      baselineEpoch: servedEpoch,
    },
    input.directory,
  );
  recordIncomplete({ withheld, withoutArchives, nowMs, directory: input.directory });
  await input.onAccepted?.();
  return {
    kind: "handled",
    result: {
      acceptedEvents:
        candidate.sessions.length +
        candidate.hours.length +
        candidate.archives.length +
        candidate.transitions.length,
      acceptedChunks: 1,
      rejectedLocalRecords: withheld,
      blocked: false,
    },
  };
}

/** Once the compact endpoint is authoritative, events.jsonl is only a bounded
 * compatibility mirror. SQLite already holds every record before append, so
 * advancing this cursor cannot discard local history or pending compact work. */
export async function acknowledgeLocalEventMirror(
  directory?: string,
): Promise<void> {
  const paths = resolveEventLogPathContext(directory);
  await withEventLogLock(paths, async () => {
    let size = 0;
    try {
      // Up to the last line break: the next writer finishes a line that a full disk cut,
      // and a reader that began inside that line would refuse it.
      size = statSync(paths.events).size - readEventLogTail(paths.events).cut.length;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const generation = await readEventLogGeneration(paths);
    const temporary = `${paths.offset}.tmp`;
    const descriptor = openSync(temporary, "w", 0o600);
    try {
      writeSync(
        descriptor,
        JSON.stringify({ version: 1, generation, offset: size }),
      );
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, paths.offset);
  });
}
