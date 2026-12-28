/**
 * What a private fold reads, apart from the thread it runs on: one instant of the
 * history, and only what the credential may reach.
 */
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCliChatAdapters } from "../src/cli-tools/chat.ts";
import { buildLocalPeriodFold, buildLocalScoreboardFold } from "../src/local-projection.ts";
import { buildLocalPeriodFoldOn } from "../src/local-projection/period.ts";
import { buildLocalScoreboardFoldOn } from "../src/local-projection/scoreboard.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { localHistoryDatabasePath } from "../src/paths.ts";
import { FIXTURE_NOW, localHistoryFixture, REPO_A } from "./support/local-history-fixture.ts";

const DAY_MS = 24 * 60 * 60_000;
const directories: string[] = [];

function historyOf(events: SessionEvent[]): string {
  const directory = mkdtempSync(join(tmpdir(), "seorak-fold-rules-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  return directory;
}

const window = (repoId: string | null) => ({
  nowMs: FIXTURE_NOW,
  rangeDays: 7 as const,
  boundary: {
    repoId,
    requestedSince: new Date(FIXTURE_NOW - 7 * DAY_MS).toISOString(),
    requestedUntil: new Date(FIXTURE_NOW).toISOString(),
    confidentialSince: null,
    confidentialUntil: null,
  },
});

let directory: string;
beforeEach(() => {
  directory = historyOf(localHistoryFixture());
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const made of directories.splice(0)) rmSync(made, { recursive: true, force: true });
});

/** A session like one of the fixture's, stored later. */
function laterSession(): SessionEvent[] {
  const events = localHistoryFixture();
  const { sessionId } = events.find(
    (event) => event.kind === "tool.call" && Date.parse(event.at) > FIXTURE_NOW - 7 * DAY_MS,
  )!;
  return events
    .filter((event) => event.sessionId === sessionId)
    .map((event) => ({ ...event, eventId: `later-${event.eventId}`, sessionId: "later" }));
}

it.each([
  ["period", buildLocalPeriodFoldOn],
  ["scoreboard", buildLocalScoreboardFoldOn],
])("reads the %s and the history's authority at one instant", (_, fold) => {
  const { prepare } = DatabaseSync.prototype;
  /** The fold, with a commit from another process before its nth statement. */
  const foldWithCommitBefore = (nth: number) => {
    const copy = mkdtempSync(join(tmpdir(), "seorak-fold-rules-"));
    directories.push(copy);
    copyFileSync(localHistoryDatabasePath(directory), localHistoryDatabasePath(copy));
    const database = openLocalHistory(copy);
    let statements = 0;
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
      function (this: DatabaseSync, sql: string) {
        if (this === database && (statements += 1) === nth) {
          // The history stops being Personal in the same moment as it grows.
          appendLocalEvents(laterSession(), copy);
          const writer = new DatabaseSync(localHistoryDatabasePath(copy));
          writer.exec("ALTER TABLE local_session ADD COLUMN member_id TEXT");
          writer.close();
        }
        return prepare.call(this, sql);
      },
    );
    try {
      return { statements: () => statements, value: fold(database, window(null)) };
    } catch {
      return { statements: () => statements, value: "refused" };
    } finally {
      spy.mockRestore();
      database.close();
    }
  };

  const undisturbed = foldWithCommitBefore(0);
  const count = undisturbed.statements();
  expect(count).toBeGreaterThan(2);
  for (let nth = 2; nth <= count; nth += 1) {
    const { value } = foldWithCommitBefore(nth);
    if (value !== "refused") expect(value).toEqual(undisturbed.value);
  }
  const grown = historyOf([...localHistoryFixture(), ...laterSession()]);
  const database = openLocalHistory(grown);
  expect(fold(database, window(null))).not.toEqual(undisturbed.value);
  database.close();
});

it("answers a credential for one repository from that repository alone", () => {
  const alone = localHistoryFixture();
  const ofA = new Set(
    alone.filter((event) => "repoId" in event && event.repoId === REPO_A).map((e) => e.sessionId),
  );
  const onlyA = historyOf(alone.filter((event) => ofA.has(event.sessionId)));

  const { metrics } = buildLocalPeriodFold({ directory, ...window(REPO_A) });
  expect(metrics).toEqual(buildLocalPeriodFold({ directory: onlyA, ...window(REPO_A) }).metrics);
  expect(metrics).not.toEqual(buildLocalPeriodFold({ directory, ...window(null) }).metrics);
  const { metrics: whole } = buildLocalPeriodFold({ directory: onlyA, ...window(null) });
  expect(metrics).toMatchObject({
    sessionCount: whole.sessionCount,
    completedSessionCount: whole.completedSessionCount,
    inputTokens: whole.inputTokens,
    outputTokens: whole.outputTokens,
  });
});

it("answers zero for a repository that has nothing in the window, not the whole history", () => {
  expect(buildLocalPeriodFold({ directory, ...window("0".repeat(64)) }).metrics).toEqual({
    sessionCount: 0,
    completedSessionCount: 0,
    toolCallCount: 0,
    promptCount: null,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    shippedChangeRate: null,
  });
  const { scoreboard } = buildLocalScoreboardFold({ directory, ...window("0".repeat(64)) });
  expect(scoreboard.byAgent).toEqual([]);
});

it("gives the terminal's chat its own scoreboard and verification", () => {
  expect(createCliChatAdapters({ directory })).toMatchObject({
    getScoreboard: expect.any(Function),
    getVerify: expect.any(Function),
  });
});
