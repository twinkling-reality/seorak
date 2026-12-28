import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { detectActiveContention } from "../src/integrity/contention.ts";
import {
  authorizeLocalIntegrationCredential,
  createLocalIntegrationCredential,
} from "../src/local-integration-store.ts";
import {
  queryLocalPrivatePeriod,
  queryLocalPrivateRepoScoreboard,
  queryLocalPrivateResolveSession,
  queryLocalPrivateSessions,
} from "../src/local-private-queries.ts";
import { buildCliScoreboard } from "../src/local-readings/cli-scoreboard.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { call, newId, oldHashedId, oldId, snapshot, start } from "./support/usage-events.ts";

const NOW = Date.parse("2026-08-02T12:00:00.000Z");
const REPO = "a".repeat(64);
const OTHER_REPO = "b".repeat(64);
const SILENT_REPO = "c".repeat(64);
const MILLION = 1_000_000;
const MILLION_USD = 5;
const AUDIENCE = "http://127.0.0.1:4318/api/v1";

const at = (daysAgo: number, minute = 0): string =>
  new Date(NOW - daysAgo * 86_400_000 - 1_800_000 + minute * 60_000).toISOString();

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function history(...events: SessionEvent[]): string {
  const directory = mkdtempSync(join(tmpdir(), "seorak-usage-scoped-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  return directory;
}

function principal(
  directory: string,
  repoId?: string,
  dates: { dataNotBefore?: string; dataNotAfter?: string } = {},
) {
  const { token } = createLocalIntegrationCredential({
    directory,
    audience: AUDIENCE,
    scopes: ["period:read", "sessions:read", "replay:read"],
    expiresAt: new Date(NOW + 86_400_000).toISOString(),
    nowMs: NOW,
    ...(repoId !== undefined ? { repoId } : {}),
    ...dates,
  });
  const authorized = authorizeLocalIntegrationCredential(`Bearer ${token}`, {
    directory,
    audience: AUDIENCE,
    scope: "sessions:read",
    routeClass: "read",
    nowMs: NOW,
  });
  if (!authorized.ok) throw new Error(authorized.reason);
  return authorized.principal;
}

const mixed = [
  start("clean", at(1), REPO),
  call("clean", newId(1), at(1, 1), MILLION),
  start("old", at(0), OTHER_REPO),
  call("old", oldId(2), at(0, 1), 7 * MILLION, { fileId: "f".repeat(64) }),
  call("old", newId(3), at(0, 2), MILLION),
  start("silent", at(9), SILENT_REPO),
  call("silent", oldId(4), at(9, 1), MILLION),
];
const OLD_ENTRY = [{ agent: "claude-code", since: at(0, 1), sessions: 1 }];

describe("a credential", () => {
  const period = async (repoId?: string) => {
    const directory = history(...mixed);
    const answer = await queryLocalPrivatePeriod(principal(directory, repoId), 7, {
      directory,
      now: new Date(NOW),
    });
    return answer.metrics;
  };

  it("reads what counted of the whole period", async () => {
    expect(await period()).toMatchObject({
      costUsd: 2 * MILLION_USD,
      inputTokens: 2 * MILLION,
      toolCallCount: 3,
      usageCountedSince: [{ agent: "claude-code", since: at(0, 1), sessions: 1 }],
    });
  });

  it("of one repository learns nothing about the others", async () => {
    expect(await period(REPO)).not.toHaveProperty("usageCountedSince");
    expect(await period(OTHER_REPO)).toMatchObject({
      costUsd: MILLION_USD,
      usageCountedSince: OLD_ENTRY,
    });
    expect(await period("d".repeat(64))).not.toHaveProperty("usageCountedSince");
  });

  it("of one repository learns no time of another from a session that worked in both", async () => {
    const directory = history(
      start("both", at(1), REPO),
      call("both", newId(1), at(1, 1), MILLION),
      { ...start("both", at(0), OTHER_REPO), eventId: "both-moves" },
      call("both", oldId(2), at(0, 1), MILLION),
      // A check of the lines that it left in the first one.
      {
        kind: "session.linesurvival", eventId: "both-check", sessionId: "both", at: at(0, 2), repoId: REPO,
        gitContext: "clean", rung: "3d", fate: "retained", commitsChecked: 1, linesAuthored: 10, linesSurviving: 10,
      } as SessionEvent,
    );
    const read = async (repoId: string) =>
      (await queryLocalPrivatePeriod(principal(directory, repoId), 7, { directory, now: new Date(NOW) })).metrics;
    expect(await read(OTHER_REPO)).toMatchObject({ usageCountedSince: OLD_ENTRY });
    expect(await read(REPO)).not.toHaveProperty("usageCountedSince");
  });

  it("of a repository that was silent in the window reads its own entry", async () => {
    expect(await period(SILENT_REPO)).toMatchObject({
      sessionCount: 0,
      usageCountedSince: [{ agent: "claude-code", since: at(9, 1), sessions: 0 }],
    });
  });

  it("of some dates learns nothing about the days before them", async () => {
    const directory = history(
      ...mixed,
      start("before", at(9), REPO, "gemini-cli"),
      snapshot("before", oldId(5), at(9, 1), MILLION),
      // Its old usage is from before the dates, and inside them nothing of it is left out.
      start("goes-on", at(10), REPO, "opencode"),
      snapshot("goes-on", oldHashedId(6), at(10, 1), MILLION),
      call("goes-on", newId(7), at(1), 0, { models: undefined }),
    );
    const read = async (dataNotBefore?: string) => {
      const reader = principal(directory, undefined, dataNotBefore ? { dataNotBefore, dataNotAfter: at(-1) } : {});
      const { metrics } = await queryLocalPrivatePeriod(reader, 7, { directory, now: new Date(NOW) });
      return (metrics as { usageCountedSince?: unknown }).usageCountedSince;
    };
    const claude = { agent: "claude-code", since: at(0, 1), sessions: 1 };
    expect(await read()).toEqual([
      claude,
      { agent: "gemini-cli", since: at(9, 1), sessions: 0 },
      { agent: "opencode", since: at(10, 1), sessions: 0 },
    ]);
    expect(await read(at(8))).toEqual([claude]);
  });

  it("reads the scoreboard of its own repository only", async () => {
    const directory = history(...mixed);
    const board = async (repoId?: string) =>
      (
        await queryLocalPrivateRepoScoreboard(
          principal(directory, repoId),
          { rangeDays: 7 },
          { directory, now: new Date(NOW) },
        )
      ).scoreboard!;
    expect(await board(REPO)).not.toHaveProperty("usageCountedSince");
    expect(await board(OTHER_REPO)).toMatchObject({ usageCountedSince: OLD_ENTRY });
  });

  it("reads no cost for a session without a total", () => {
    const directory = history(...mixed);
    const options = { directory, now: new Date(NOW) };
    const reader = principal(directory);
    const listed = queryLocalPrivateSessions(reader, { limit: 10, cursor: null, ...options });
    expect(listed.items.map((item) => [item.costUsd, "usageCountedSince" in item])).toEqual([
      [null, true],
      [MILLION_USD, false],
      [null, true],
    ]);
    const resolved = queryLocalPrivateResolveSession(
      reader,
      { agent: "claude-code", nativeSessionId: "old" },
      options,
    );
    expect(resolved.session).toMatchObject({ costUsd: null, usageCountedSince: OLD_ENTRY });
  });
});

describe("the scoreboard", () => {
  const board = (...events: SessionEvent[]) =>
    buildCliScoreboard({ all: true, directory: history(...events), nowMs: NOW, rangeDays: 7 });

  it("counts only the calls whose usage counts, and keeps the rest of the work", () => {
    const result = board(...mixed);
    expect(result.byAgent).toMatchObject([
      { agent: "claude-code", sessions: 2, toolCalls: 3, costUsd: 2 * MILLION_USD },
    ]);
    expect(result.byModel).toMatchObject([{ calls: 2, tokensTotal: 2 * MILLION }]);
    expect(result.usageCountedSince).toEqual(OLD_ENTRY);
  });

  it("has no cost for an agent with old usage only, although the session worked", () => {
    const result = board(
      start("g", at(0), REPO, "gemini-cli"),
      snapshot("g", oldId(1), at(0, 1), MILLION),
    );
    expect(result.byAgent).toMatchObject([{ agent: "gemini-cli", sessions: 1, costUsd: null }]);
    expect(result.byModel).toEqual([]);
    expect(result.usageCountedSince).toEqual([
      { agent: "gemini-cli", since: at(0, 1), sessions: 1 },
    ]);
  });

  it("does not add a whole running total after an old snapshot from before the window", () => {
    const result = board(
      start("g", at(8), REPO, "gemini-cli"),
      snapshot("g", oldId(1), at(8, 1), MILLION),
      snapshot("g", newId(2), at(0, 1), 5 * MILLION),
      snapshot("g", newId(3), at(0, 2), 6 * MILLION),
      call("g", "g-call", at(0, 3), 0, { models: undefined }),
    );
    expect(result.byAgent[0]).toMatchObject({ costUsd: MILLION_USD });
    expect(result.usageCountedSince![0]).toMatchObject({ since: at(0, 1) });
  });

  it("answers as before when nothing old is stored", () => {
    const events = [
      start("s", at(0), REPO),
      call("s", newId(1), at(0, 1), MILLION),
      start("c", at(0), REPO, "codex"),
      snapshot("c", oldHashedId(2), at(0, 1), MILLION),
      snapshot("c", oldId(3), at(0, 2), 2 * MILLION),
    ];
    const plain = events.map((event, index) => ({ ...event, eventId: `plain-${index}` }));
    expect(board(...events)).toEqual(board(...plain));
    expect(board(...events)).not.toHaveProperty("usageCountedSince");
    expect(board(...events).byAgent.map((row) => row.costUsd)).toEqual([MILLION_USD, 2 * MILLION_USD]);
  });
});

describe("a live tree", () => {
  const tree = (agent: string, ...usage: SessionEvent[]) => {
    const database = openLocalHistory(
      history(
        start("root", at(0), REPO),
        call("root", newId(100), at(0, 1), MILLION),
        start("child", at(0, 2), REPO, agent, {
          parentSessionId: "root",
          rootSessionId: "root",
          depth: 1,
        }),
        ...usage,
      ),
    );
    try {
      return detectActiveContention(database, { nowMs: NOW }).subagentTrees[0]!;
    } finally {
      database.close();
    }
  };

  it("has no cost once one session of it has old usage", () => {
    const old = tree(
      "claude-code",
      call("child", oldId(1), at(0, 3), 0, { models: undefined }),
      call("child", newId(2), at(0, 4), MILLION),
    );
    expect(old).toMatchObject({
      totalCostUsd: null,
      usageCountedSince: [{ agent: "claude-code", since: at(0, 3), sessions: 1 }],
    });
    const right = tree("claude-code", call("child", newId(2), at(0, 4), MILLION));
    expect(right.totalCostUsd).toBe(2 * MILLION_USD);
    expect(right).not.toHaveProperty("usageCountedSince");
  });

  it("ignores an OpenCode snapshot that was stored again with a mark", () => {
    const replaced = tree(
      "opencode",
      snapshot("child", `u2-${oldHashedId(1)}`, at(0, 3), MILLION),
      snapshot("child", oldHashedId(1), at(0, 3), 9 * MILLION),
    );
    expect(replaced.totalCostUsd).toBe(2 * MILLION_USD);
    expect(replaced).not.toHaveProperty("usageCountedSince");
  });
});
