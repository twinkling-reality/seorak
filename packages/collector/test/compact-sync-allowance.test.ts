/** A spent archive allowance pauses the archives of a home, and nothing else. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompactSyncBatch, SessionEvent } from "@seorak/types";
import { afterEach, expect, it } from "vitest";
import { drainManagedCompactSync, localManagedSyncCoverage } from "../src/compact-sync.ts";
import { appendLocalEvent } from "../src/local-store.ts";
import { readLocalManagedSyncState } from "../src/local-sync-store.ts";
import { managedCellAnswer } from "./support/managed-cell.ts";

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

const HOUR = 60 * 60_000;

/** A computer, and a cell that takes no batch with an archive before `opensAt`. */
function home(opensAt: string) {
  const directory = mkdtempSync(join(tmpdir(), "seorak-allowance-"));
  temporary.push(directory);
  const posted: CompactSyncBatch[] = [];
  const accepted: CompactSyncBatch[] = [];
  const fault = { loseNextAnswer: false, refuse: false };
  let clock = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const before = posted.length;
    const answer = managedCellAnswer(path, init?.method, String(init?.body), clock, posted);
    const batch = posted[before];
    if (batch !== undefined) {
      if (fault.loseNextAnswer) {
        fault.loseNextAnswer = false;
        throw new Error("timed out");
      }
      if (batch.archives.length > 0 && (fault.refuse || clock < Date.parse(opensAt))) {
        return new Response(
          JSON.stringify({ error: "compact sync rejected", code: "archive_allowance_exhausted" }),
          { status: 503 },
        );
      }
      accepted.push(batch);
    }
    return new Response(JSON.stringify(answer), { status: answer === null ? 404 : 200 });
  };
  return {
    accepted,
    posted,
    fault,
    refuse: (always: boolean) => void (fault.refuse = always),
    endedSession(id: string, at: string) {
      const session = { sessionId: id, at };
      const events = [
        { ...session, kind: "session.start", eventId: `${id}-a`, repoId: "a".repeat(64), repoLabel: "atlas", agent: "codex", agentVersion: "1" },
        { ...session, kind: "session.end", eventId: `${id}-b`, reason: "other" },
      ] as SessionEvent[];
      for (const event of events) appendLocalEvent(event, directory, Date.parse(at));
    },
    async drain(at: string) {
      clock = Date.parse(at);
      const drained = await drainManagedCompactSync({
        workerUrl: "https://worker.test",
        installationId: "install-1",
        directory,
        nowMs: clock,
        fetchImpl,
      });
      if (drained.kind !== "handled") throw new Error("expected the managed route");
      return drained.result;
    },
    coverage: (at: string) => localManagedSyncCoverage({ directory, nowMs: Date.parse(at) }),
    state: () => readLocalManagedSyncState(directory),
  };
}

it("sends sessions and hours while the archives wait, and the archives in the next month", async () => {
  const one = home("2026-12-01T00:00:00.000Z");
  one.endedSession("first", "2026-11-30T09:00:00.000Z");
  expect((await one.drain("2026-11-30T12:00:00.000Z")).blocked).toBe(false);
  expect(one.accepted.map((batch) => [batch.sequence, batch.sessions.length, batch.archives.length])).toEqual([[1, 1, 0]]);
  expect(one.coverage("2026-11-30T12:00:00.000Z")).toMatchObject({
    state: "paused",
    lastError: { reason: "capacity", retriable: true },
    backlog: { sessions: 0, hours: 0, archives: 1 },
    managedCopyComplete: false,
  });

  // The refused archive is not uploaded again with every drain.
  one.endedSession("second", "2026-11-30T13:00:00.000Z");
  one.posted.length = 0;
  await one.drain("2026-11-30T15:00:00.000Z");
  expect(one.posted.map((batch) => batch.archives.length)).toEqual([0]);
  expect(one.coverage("2026-11-30T15:00:00.000Z")).toMatchObject({ state: "paused", backlog: { archives: 2 } });

  await one.drain("2026-12-01T00:05:00.000Z");
  expect(one.accepted.at(-1)).toMatchObject({ sequence: 3, archives: [{}, {}] });
  expect(one.coverage("2026-12-01T00:05:00.000Z")).toMatchObject({ state: "current", managedCopyComplete: true });
});

it("asks once a day whether archives fit again when the home keeps too many", async () => {
  const one = home("2026-12-05T00:00:00.000Z");
  one.endedSession("first", "2026-12-02T09:00:00.000Z");
  const start = Date.parse("2026-12-02T12:00:00.000Z");
  for (let hour = 0; hour <= 72; hour += 1) {
    const result = await one.drain(new Date(start + hour * HOUR).toISOString());
    expect(result.blocked).toBe(false);
  }
  expect(one.posted.filter((batch) => batch.archives.length > 0)).toHaveLength(3 + 1);
  expect(one.accepted.map((batch) => batch.archives.length)).toEqual([0, 1]);
  expect(one.state()).toMatchObject({ pendingBatchJson: null, lastErrorReason: null });
});

it("does not give up a batch that an earlier request may still be storing", async () => {
  const one = home("2027-01-01T00:00:00.000Z");
  one.endedSession("first", "2026-12-02T09:00:00.000Z");
  one.fault.loseNextAnswer = true;
  await one.drain("2026-12-02T12:00:00.000Z");
  const pending = one.state().pendingBatchJson;
  expect(pending).not.toBeNull();
  // The refusal overtook the request that was not answered. That one may still end well.
  expect(await one.drain("2026-12-02T12:01:00.000Z")).toMatchObject({ blocked: true, retriable: true });
  expect(one.state().pendingBatchJson).toBe(pending);
  expect((await one.drain("2026-12-02T12:02:00.000Z")).blocked).toBe(false);
  expect(one.accepted.map((batch) => [batch.sequence, batch.archives.length])).toEqual([[1, 0]]);
});

it("does not hold archives back for longer than a day after the clock was ahead", async () => {
  const one = home("2026-12-04T00:00:00.000Z");
  one.endedSession("first", "2026-12-02T09:00:00.000Z");
  // The cell knows the right time, and refuses.
  one.refuse(true);
  await one.drain("2027-07-20T12:00:00.000Z");
  one.refuse(false);
  await one.drain("2026-12-05T12:00:00.000Z");
  expect(one.accepted.at(-1)!.archives).toHaveLength(1);
});
