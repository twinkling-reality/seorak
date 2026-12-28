/**
 * One stored row that the managed copy's schema refuses never holds back the others. A
 * session whose end is older than its newest report is sent with the times it was
 * measured at; a row that cannot be sent truthfully stays on this computer, counted.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompactSyncBatch, SessionEvent } from "@seorak/types";
import { afterEach, describe, expect, it } from "vitest";
import { drainManagedCompactSync, localManagedSyncCoverage } from "../src/compact-sync.ts";
import { appendLocalEvent, listLocalSessions, openLocalHistory } from "../src/local-store.ts";
import { readLocalManagedBacklog, readLocalManagedSyncState } from "../src/local-sync-store.ts";
import { managedCellAnswer } from "./support/managed-cell.ts";

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const at = (minute: number): string => new Date(NOW - (180 - minute) * 60_000).toISOString();

let ids = 0;
const report = (sessionId: string, minute: number) => ({ eventId: `event-${(ids += 1)}`, sessionId, at: at(minute) });
const start = (id: string, minute = 0, repoLabel = "atlas"): SessionEvent => ({
  kind: "session.start",
  ...report(id, minute),
  repoId: "a".repeat(64),
  repoLabel,
  agent: "claude-code",
  agentVersion: "1.0.0",
});
const end = (id: string, minute: number): SessionEvent => ({ kind: "session.end", ...report(id, minute), reason: "other" });
const turn = (id: string, minute: number): SessionEvent => ({ kind: "session.turn", ...report(id, minute), outcome: "completed" });

function history(...events: SessionEvent[]): string {
  const directory = mkdtempSync(join(tmpdir(), "seorak-refused-rows-"));
  temporary.push(directory);
  for (const event of events) appendLocalEvent(event, directory, NOW);
  return directory;
}

/** Drains until nothing more is accepted, against a cell that takes every batch. */
async function drain(directory: string) {
  const sent: CompactSyncBatch[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const answer = managedCellAnswer(path, init?.method, String(init?.body), NOW, sent);
    return answer === null
      ? new Response(null, { status: 500 })
      : new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } });
  };
  const options = { workerUrl: "https://worker.test", installationId: "install-1", directory, nowMs: NOW, fetchImpl };
  for (let round = 0; ; round += 1) {
    const drained = await drainManagedCompactSync(options);
    if (drained.kind !== "handled") throw new Error("expected the managed route");
    if (drained.result.acceptedEvents === 0 || round === 20) {
      return { sent, last: drained.result, sessions: sent.flatMap((batch) => batch.sessions) };
    }
  }
}

describe("a row the compact sync schema refuses", () => {
  it.each([
    ["a turn that trails the end", [start("odd"), end("odd", 10), turn("odd", 11)], [0, 10]],
    ["an end older than the only start", [start("odd", 20), end("odd", 10)], [10, 10]],
  ])("sends the end of a session with %s, and leaves the stored row", async (_order, events, [began, ended]) => {
    const directory = history(...events, start("later", 30));
    const stored = listLocalSessions({ directory }).find((row) => row.sessionId === "odd")!;
    expect(Date.parse(stored.endedAt!)).toBeLessThan(Date.parse(stored.lastEventAt));

    const { sessions, last } = await drain(directory);
    expect(sessions.map((session) => session.streamId).sort()).toEqual(["later", "odd"]);
    expect(sessions.find((session) => session.streamId === "odd")).toMatchObject({
      status: "ended",
      startedAt: at(began!),
      lastEventAt: at(ended!),
      endedAt: at(ended!),
    });
    expect(last).toMatchObject({ blocked: false, rejectedLocalRecords: 0 });
    expect(localManagedSyncCoverage({ directory, nowMs: NOW })).toMatchObject({ state: "current", lastError: null });
    const kept = listLocalSessions({ directory }).find((row) => row.sessionId === "odd")!;
    expect([kept.startedAt, kept.lastEventAt, kept.endedAt]).toEqual([stored.startedAt, stored.lastEventAt, stored.endedAt]);
  });

  it("sends a time an older build stored with an offset as its instant", async () => {
    const directory = history(start("old"), end("old", 5));
    const database = openLocalHistory(directory);
    const spelled = "2026-12-09T11:30:00+02:00";
    database.exec(`UPDATE local_session SET started_at = '${spelled}', last_event_at = '${spelled}', ended_at = '${spelled}';
                   UPDATE local_transition SET at = '${spelled}'`);
    database.close();
    const { sent, last } = await drain(directory);
    const instant = "2026-12-09T09:30:00.000Z";
    expect(sent[0]!.sessions).toEqual([expect.objectContaining({ startedAt: instant, lastEventAt: instant, endedAt: instant })]);
    expect(sent[0]!.liveTransitions.map((transition) => transition.at)).toEqual([instant, instant]);
    expect(last).toMatchObject({ blocked: false, rejectedLocalRecords: 0 });
  });

  it("sends the rest when a row cannot be sent, and says that one was not", async () => {
    const directory = history(start("tab", 0, "two\twords"), start("fine", 1));
    const { sessions, last } = await drain(directory);
    expect(sessions.map((session) => session.streamId)).toEqual(["fine"]);
    expect(last).toMatchObject({ blocked: false, rejectedLocalRecords: 1 });
    expect(readLocalManagedBacklog(directory)).toMatchObject({ sessions: 1 });
    expect(localManagedSyncCoverage({ directory, nowMs: NOW })).toMatchObject({
      state: "blocked",
      lastError: { reason: "local-state", retriable: false },
      managedCopyComplete: false,
    });

    // A resume in a folder with a plain name heals the row, and the error goes with it.
    appendLocalEvent(start("tab", 40), directory, NOW);
    const healed = await drain(directory);
    expect(healed.sessions.map((session) => session.streamId)).toEqual(["tab"]);
    expect(healed.last).toMatchObject({ rejectedLocalRecords: 0 });
    expect(readLocalManagedSyncState(directory).lastErrorReason).toBeNull();
  });

  it("leaves out an hour, and all that names a session id, that cannot be sent", async () => {
    const directory = history(start("odd\tid"), end("odd\tid", 5), start("fine", 1), end("fine", 6), start("later", 70));
    const database = openLocalHistory(directory);
    const refused = at(0).slice(0, 13);
    database.exec(`UPDATE local_hour SET errored_tool_call_count = tool_call_count + 1 WHERE bucket = '${refused}'`);
    database.close();
    const { sent, last } = await drain(directory);
    const batches = <T>(rows: (batch: CompactSyncBatch) => T[]): T[] => [...new Set(sent.flatMap(rows))];
    expect(batches((batch) => batch.sessions.map((row) => row.streamId)).sort()).toEqual(["fine", "later"]);
    expect(batches((batch) => batch.liveTransitions.map((row) => row.streamId)).sort()).toEqual(["fine", "later"]);
    expect(batches((batch) => batch.archives.flatMap((row) => row.streamIds))).toEqual(["fine"]);
    expect(batches((batch) => batch.hours.map((row) => row.hour))).toEqual([`${at(70).slice(0, 13)}:00:00.000Z`]);
    // The session, its two transitions, its archive and the hour.
    expect(last).toMatchObject({ blocked: false, rejectedLocalRecords: 5 });
  });

  it("reaches the rows behind more refused ones than a batch holds", async () => {
    const refused = Array.from({ length: 70 }, (_, n) => start(`a-${n}`, 0, "two\twords"));
    const directory = history(...refused, start("z-fine", 1));
    const { sessions, last } = await drain(directory);
    expect(sessions.map((session) => session.streamId)).toEqual(["z-fine"]);
    expect(last).toMatchObject({ blocked: false, rejectedLocalRecords: 70 });
  });

  it("stops for a row it cannot name, and does not look for it for ever", async () => {
    const id = "\u0001a\u0000b";
    const directory = history(start("good"), start(id));
    // Node 22 reads a text of SQLite only up to its first NUL, so this id never finds its row.
    // Later versions read all of it, and the row is left out like any other.
    const isNamed = listLocalSessions({ directory }).some((row) => row.sessionId === id);
    const { sessions, last } = await drain(directory);
    expect(sessions.map((session) => session.streamId)).toEqual(isNamed ? ["good"] : []);
    expect(last).toMatchObject({ blocked: !isNamed, acceptedEvents: 0 });
  });
});
