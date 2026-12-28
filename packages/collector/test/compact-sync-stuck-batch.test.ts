/**
 * An older build named a batch after its content alone. The worker takes a name once, so
 * content sent a second time was refused with `batch_conflict`, and stayed pending.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalCompactSyncBatchJson, type CompactSyncBatch, type SessionEvent } from "@seorak/types";
import { afterEach, expect, it } from "vitest";
import { buildCompactSyncBatch } from "../src/compact-sync/batch.ts";
import { drainManagedCompactSync } from "../src/compact-sync.ts";
import { appendLocalEvent } from "../src/local-store.ts";
import {
  buildLocalSyncCandidate,
  persistPendingCompactSync,
  readLocalManagedSyncState,
} from "../src/local-sync-store.ts";
import { managedCellAnswer } from "./support/managed-cell.ts";

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-09T12:00:00.000Z");

/** A history with an ended session, and its batch pending as the older build wrote it. */
function stuck() {
  const directory = mkdtempSync(join(tmpdir(), "seorak-stuck-batch-"));
  temporary.push(directory);
  const session = { sessionId: "one", agent: "claude-code", agentVersion: "1.0.0" };
  const events = [
    { ...session, kind: "session.start", eventId: "a", at: "2026-12-09T09:00:00.000Z", repoId: "a".repeat(64), repoLabel: "atlas" },
    { kind: "session.end", eventId: "b", sessionId: "one", at: "2026-12-09T09:10:00.000Z", reason: "other" },
  ] as SessionEvent[];
  for (const event of events) appendLocalEvent(event, directory, NOW);
  const candidate = buildLocalSyncCandidate({ directory, nowMs: NOW })!;
  const built = buildCompactSyncBatch(candidate, {
    installationId: "install-1",
    sequence: 1,
    previousBatchSha256: null,
    directory,
  });
  const pending = {
    ...built,
    batchId: candidate.batchId,
    hours: built.hours.map((hour) => ({ ...hour, revision: hour.revision - 1 })),
  };
  pending.batchSha256 = createHash("sha256").update(canonicalCompactSyncBatchJson(pending)).digest("hex");
  persistPendingCompactSync(
    { installationId: "install-1", batchJson: JSON.stringify(pending), candidateJson: JSON.stringify(candidate) },
    directory,
  );
  return { directory, pending };
}

/** One drain against a cell that refuses with `code` what `refuses` names. */
async function drain(directory: string, refuses: (batch: CompactSyncBatch) => boolean | Promise<boolean>, code = "batch_conflict") {
  const posted: CompactSyncBatch[] = [];
  const drained = await drainManagedCompactSync({
    workerUrl: "https://worker.test",
    installationId: "install-1",
    directory,
    nowMs: NOW,
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      const before = posted.length;
      const answer = managedCellAnswer(path, init?.method, String(init?.body), NOW, posted);
      if (posted.length > before && (await refuses(posted.at(-1)!))) {
        return new Response(JSON.stringify({ error: "compact sync rejected", code }), { status: 409 });
      }
      return new Response(JSON.stringify(answer), { status: answer === null ? 500 : 200 });
    },
  });
  if (drained.kind !== "handled") throw new Error("expected the managed route");
  return { posted, result: drained.result, state: readLocalManagedSyncState(directory) };
}

it("sends a batch that is refused for its old name again under a new one, with all its content", async () => {
  const { directory, pending } = stuck();
  const { posted, result, state } = await drain(directory, (batch) => batch.batchId === pending.batchId);
  expect(result.blocked).toBe(false);
  expect(posted).toHaveLength(2);
  expect(posted[1]!.batchId).not.toBe(pending.batchId);
  expect(posted[1]).toEqual({
    ...pending,
    batchId: posted[1]!.batchId,
    batchSha256: createHash("sha256").update(canonicalCompactSyncBatchJson(posted[1]!)).digest("hex"),
  });
  expect(state).toMatchObject({ nextSequence: 2, pendingBatchJson: null, previousBatchSha256: posted[1]!.batchSha256 });
  expect(buildLocalSyncCandidate({ directory, nowMs: NOW })).toBeNull();
});

it("goes on from the batch as it is when another process renamed and sent it meanwhile", async () => {
  const { directory, pending } = stuck();
  const old = (batch: CompactSyncBatch) => batch.batchId === pending.batchId;
  const { posted, result } = await drain(directory, async (batch) => {
    if (!old(batch)) return false;
    expect((await drain(directory, old)).result.blocked).toBe(false);
    return true;
  });
  expect(posted).toEqual([pending]);
  expect(result.blocked).toBe(false);
  expect(readLocalManagedSyncState(directory)).toMatchObject({
    nextSequence: 2,
    pendingBatchJson: null,
    lastErrorReason: null,
  });
});

it("reports a conflict that a new name does not end, and keeps that batch", async () => {
  const { directory, pending } = stuck();
  const first = await drain(directory, () => true);
  expect(first.posted).toHaveLength(2);
  expect(first.result).toMatchObject({ blocked: true, retriable: false, status: 409 });
  expect(first.state).toMatchObject({ nextSequence: 1, lastErrorReason: "protocol" });
  const second = await drain(directory, () => true);
  expect(second.posted).toEqual([first.posted[1]]);
  expect(second.posted[0]!.batchId).not.toBe(pending.batchId);
});

it("leaves a batch as it is when it is refused for another reason", async () => {
  const { directory, pending } = stuck();
  const { posted, state } = await drain(directory, () => true, "sequence_conflict");
  expect(posted).toHaveLength(1);
  expect(JSON.parse(state.pendingBatchJson!)).toEqual(pending);
});
