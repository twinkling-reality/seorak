/** What a drain records when an answer breaks off, and when the trouble is over. */
import { mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostedCapabilitiesForAuthority, type CompactSyncBatch, type SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { archiveKeyReplacedAt, archiveKeyThatStopsSync, drainManagedCompactSync, localManagedSyncCoverage } from "../src/compact-sync.ts";
import { appendLocalEvent } from "../src/local-store.ts";
import { cacheLocalDataPlaneStatus, recordLocalSyncError } from "../src/local-sync-store.ts";
import { localArchiveKeyPath } from "../src/paths.ts";
import { managedCellAnswer } from "./support/managed-cell.ts";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const HOUR = 60 * 60_000;
let directory: string;
let accepted: CompactSyncBatch[];
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-sync-faults-"));
  accepted = [];
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function endedSession(id: string, clock = NOW): void {
  const session = { sessionId: id, at: "2026-12-09T09:00:00.000Z" };
  for (const event of [
    { ...session, kind: "session.start", eventId: `${id}-a`, repoId: "a".repeat(64), repoLabel: "atlas", agent: "codex", agentVersion: "1" },
    { ...session, kind: "session.end", eventId: `${id}-b`, reason: "other" },
  ] as SessionEvent[]) {
    appendLocalEvent(event, directory, clock);
  }
}

async function drain(nowMs: number, instead?: (path: string) => Response | undefined) {
  const drained = await drainManagedCompactSync({
    workerUrl: "https://worker.test",
    installationId: "install-1",
    directory,
    nowMs,
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      const answer = managedCellAnswer(path, init?.method, String(init?.body), nowMs, accepted);
      return instead?.(path) ?? new Response(JSON.stringify(answer), { status: answer === null ? 404 : 200 });
    },
  });
  if (drained.kind !== "handled") throw new Error("expected the managed route");
  return drained.result;
}

const coverage = (nowMs: number) => localManagedSyncCoverage({ directory, nowMs });

it.each([200, 409])("records a network fault when the body of a %i answer to a batch breaks off", async (status) => {
  endedSession("one");
  const broken = (path: string) =>
    path === "/sync/v1/batches"
      ? new Response(new ReadableStream({ start: (stream) => stream.error(new Error("reset")) }), { status })
      : undefined;
  expect(await drain(NOW, broken)).toMatchObject({ blocked: true, retriable: true });
  expect(coverage(NOW)).toMatchObject({ state: "paused", lastError: { reason: "network" } });
  expect((await drain(NOW + HOUR)).blocked).toBe(false);
  expect(coverage(NOW + HOUR).state).toBe("current");
});

it.each([
  ["network", true, "current"],
  ["service-unavailable", true, "current"],
  ["authority", false, "blocked"],
])("after a %s fault, a drain that reaches the cell with nothing to send leaves the state right", async (reason, retriable, state) => {
  endedSession("one");
  await drain(NOW);
  recordLocalSyncError({ reason, at: new Date(NOW).toISOString(), retriable }, directory);
  expect((await drain(NOW + HOUR)).blocked).toBe(false);
  expect(accepted).toHaveLength(1);
  expect(coverage(NOW + HOUR).state).toBe(state);
});

it("keeps a network fault while the cell does not answer", async () => {
  endedSession("one");
  await drain(NOW);
  const offline = () => { throw new Error("offline"); };
  await drain(NOW + HOUR, offline);
  await drain(NOW + 2 * HOUR, offline);
  expect(coverage(NOW + 2 * HOUR)).toMatchObject({ state: "paused", lastError: { reason: "network" } });
});

it("sends a session that was stored while the clock of the computer was ahead", async () => {
  endedSession("one", NOW + 200 * 24 * HOUR);
  const row = { sessionId: "two", at: "2026-12-09T09:00:00.000Z" };
  appendLocalEvent(
    { ...row, kind: "session.start", eventId: "two-a", repoId: "a".repeat(64), repoLabel: "atlas", agent: "codex", agentVersion: "1" } as SessionEvent,
    directory,
    NOW + 200 * 24 * HOUR,
  );
  await drain(NOW);
  expect(accepted.flatMap((batch) => batch.sessions).map((session) => session.streamId).sort()).toEqual(["one", "two"]);
});

it("lets a session that goes on during a drain wait like every other one", async () => {
  const session = { sessionId: "one", at: "2026-12-09T09:00:00.000Z" };
  const start = { kind: "session.start", eventId: "one-a", repoId: "a".repeat(64), repoLabel: "atlas", agent: "codex", agentVersion: "1" };
  const tokens = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const call = { kind: "tool.call", eventId: "one-b", toolName: "Read", ...tokens, costUsd: 0, errored: false };
  const store = (event: object, clock: number) =>
    appendLocalEvent({ ...session, ...event } as SessionEvent, directory, clock);
  store(start, NOW);
  await drain(NOW);
  // Stored three seconds later than the time that the next drain goes by.
  store(call, NOW + 3_000);
  const sent = accepted.length;
  await drain(NOW);
  expect(accepted.slice(sent).flatMap((batch) => batch.sessions)).toEqual([]);
  await drain(NOW + 6 * 60_000);
  expect(accepted.slice(sent).flatMap((batch) => batch.sessions)).toHaveLength(1);
});

it("asks about an ended plan again when the answer it remembers is from the future", async () => {
  const asked: string[] = [];
  const free = (path: string) => {
    asked.push(path);
    if (path !== "/entitlements") return undefined;
    const answer = managedCellAnswer(path, "GET", "", NOW + 48 * HOUR, []) as object;
    const hosted = hostedCapabilitiesForAuthority("free", "canceled");
    return new Response(JSON.stringify({ ...answer, plan: "free", state: "canceled", hosted }));
  };
  endedSession("one");
  await drain(NOW);
  cacheLocalDataPlaneStatus("{}", new Date(NOW + 200 * 24 * HOUR).toISOString(), directory);
  await drain(NOW + 48 * HOUR, free);
  expect(asked).toContain("/sync/v1/data-plane");
});

it("makes a new archive key when the file of the first one was left empty", async () => {
  endedSession("one");
  writeFileSync(localArchiveKeyPath(directory), "");
  expect((await drain(NOW)).blocked).toBe(false);
  expect(accepted[0]!.archives).toHaveLength(1);
  expect(readFileSync(localArchiveKeyPath(directory))).toHaveLength(32);
});

it.each([
  ["was emptied", (path: string) => writeFileSync(path, "")],
  ["is gone", (path: string) => rmSync(path)],
])("says that the archives sent before need the old key when its file %s", async (_name, lose) => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    endedSession("one");
    await drain(NOW);
    expect(logged).not.toHaveBeenCalled();
    expect(archiveKeyReplacedAt(directory)).toBeNull();

    lose(localArchiveKeyPath(directory));
    endedSession("two");
    expect((await drain(NOW + HOUR)).blocked).toBe(false);
    expect(accepted.flatMap((batch) => batch.archives)).toHaveLength(2);
    expect(readFileSync(localArchiveKeyPath(directory))).toHaveLength(32);
    expect(Date.now() - Date.parse(archiveKeyReplacedAt(directory)!)).toBeLessThan(60_000);
    expect(logged.mock.calls).toEqual([[expect.stringContaining("open only with the old key")]]);

    endedSession("three");
    await drain(NOW + 2 * HOUR);
    expect(logged).toHaveBeenCalledTimes(1);
  } finally {
    logged.mockRestore();
  }
});

it("never replaces a link to an archive key that is not there now", async () => {
  endedSession("one");
  symlinkSync(join(directory, "elsewhere"), localArchiveKeyPath(directory));
  expect((await drain(NOW)).blocked).toBe(true);
  expect(readlinkSync(localArchiveKeyPath(directory))).toBe(join(directory, "elsewhere"));
});

it("never replaces an archive key that holds something", async () => {
  endedSession("one");
  writeFileSync(localArchiveKeyPath(directory), "damaged");
  expect((await drain(NOW)).blocked).toBe(true);
  expect(readFileSync(localArchiveKeyPath(directory), "utf8")).toBe("damaged");
});

it("names the archive key as the cause only while it is what stops the sync", async () => {
  const path = localArchiveKeyPath(directory);
  endedSession("one");
  writeFileSync(path, "damaged");
  expect(archiveKeyThatStopsSync(directory, NOW)).toBeNull();
  await drain(NOW);
  expect(archiveKeyThatStopsSync(directory, NOW)).toBe(path);
  writeFileSync(path, Buffer.alloc(32, 1));
  expect(archiveKeyThatStopsSync(directory, NOW)).toBeNull();
  expect((await drain(NOW)).blocked).toBe(false);
  // Nothing is due that needs the key.
  writeFileSync(path, "damaged");
  expect(archiveKeyThatStopsSync(directory, NOW)).toBeNull();
});

it.each([false, true])("sends the hour and the archive of an open session from a clock that was ahead, goes on: %s", async (goesOn) => {
  const ahead = NOW + 200 * 24 * HOUR;
  const tokens = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const store = (event: object, clock: number) =>
    appendLocalEvent({ sessionId: "one", at: new Date(clock).toISOString(), ...event } as SessionEvent, directory, clock);
  const call = { kind: "tool.call", toolName: "Read", ...tokens, costUsd: 0, errored: false };
  store({ kind: "session.start", eventId: "one-a", repoId: "a".repeat(64), repoLabel: "atlas", agent: "codex", agentVersion: "1" }, ahead);
  store({ ...call, eventId: "one-b" }, ahead);
  await drain(NOW);
  expect(accepted.flatMap((batch) => batch.hours)).toHaveLength(1);
  if (goesOn) {
    accepted.length = 0;
    store({ ...call, eventId: "one-c" }, NOW + 6 * 60_000);
    await drain(NOW + 12 * 60_000);
    // It is at work, so its archive waits.
    expect(accepted.flatMap((batch) => batch.archives)).toEqual([]);
  }
  await drain(NOW + 26 * HOUR);
  expect(accepted.flatMap((batch) => batch.archives)).toHaveLength(1);
  expect(coverage(NOW + 26 * HOUR)).toMatchObject({ state: "current", backlog: { sessions: 0, hours: 0, archives: 0 } });
});

it.each([false, true])("sends an hour up to a day ahead when it has come, the cell would drop it before, session ended: %s", async (ended) => {
  const tokens = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const store = (event: object, clock: number) =>
    appendLocalEvent({ sessionId: "one", at: new Date(clock).toISOString(), ...event } as SessionEvent, directory, clock);
  store({ kind: "session.start", eventId: "one-a", repoId: "a".repeat(64), repoLabel: "atlas", agent: "codex", agentVersion: "1" }, NOW + 3 * HOUR);
  store({ kind: "tool.call", eventId: "one-b", toolName: "Read", ...tokens, costUsd: 0, errored: false }, NOW + 3 * HOUR);
  if (ended) store({ kind: "session.end", eventId: "one-c", reason: "other" }, NOW + 3 * HOUR);
  await drain(NOW);
  expect(accepted.flatMap((batch) => batch.hours)).toEqual([]);
  expect(coverage(NOW)).toMatchObject({ state: "backfilling", backlog: { hours: 1 } });
  await drain(NOW + 4 * HOUR);
  expect(accepted.flatMap((batch) => batch.hours)).toHaveLength(1);
});
