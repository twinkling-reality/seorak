import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountRef, SessionEvent } from "@seorak/types";
import { addOrUpdateAccountProfile } from "../src/accounts-registry.ts";
import { buildLocalAccountsSnapshot } from "../src/accounts-snapshot.ts";
import { readLocalAccountActivityIn } from "../src/local-readings/account-activity.ts";
import {
  appendLocalEvents,
  openLocalHistory,
  recordLocalSessionAccount,
} from "../src/local-store.ts";
import { call, newId, oldId, snapshot, start } from "./support/usage-events.ts";

const NOW = Date.parse("2026-08-02T12:30:00.000Z");
const REPO = "a".repeat(64);
const ACCOUNT = `acct_${"1".repeat(32)}` as AccountRef;
const MILLION = 1_000_000;
const MILLION_USD = 5;

const hoursAgo = (hours: number): string => new Date(NOW - hours * 3_600_000).toISOString();

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

/** What the account of session `s` used. `change` edits the stored history first. */
function activity(...events: SessionEvent[]) {
  return activityAfter("", ...events);
}
function activityAfter(change: string, ...events: SessionEvent[]) {
  const directory = mkdtempSync(join(tmpdir(), "seorak-account-activity-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  expect(recordLocalSessionAccount("s", ACCOUNT, directory)).toBe(true);
  const database = openLocalHistory(directory);
  try {
    database.exec(change);
    return readLocalAccountActivityIn(database, NOW).get(ACCOUNT)!;
  } finally {
    database.close();
  }
}

it("counts a running total once, however many hours it was reported in", () => {
  expect(
    activity(
      start("s", hoursAgo(9), REPO, "codex"),
      snapshot("s", oldId(1), hoursAgo(8), MILLION),
      snapshot("s", oldId(2), hoursAgo(3), 3 * MILLION),
      snapshot("s", oldId(3), hoursAgo(1), 3 * MILLION),
    ),
  ).toMatchObject({
    tokens5h: 2 * MILLION,
    tokens7d: 3 * MILLION,
    estimatedCostUsd5h: 2 * MILLION_USD,
    estimatedCostUsd7d: 3 * MILLION_USD,
  });
});

it("does not add up the hours of a running total, which older versions stored whole in each", () => {
  expect(
    activityAfter(
      "UPDATE local_hour SET input_tokens = 3000000, cost_usd = 15 WHERE input_tokens = 2000000",
      start("s", hoursAgo(9), REPO, "codex"),
      snapshot("s", oldId(1), hoursAgo(8), MILLION),
      snapshot("s", oldId(2), hoursAgo(1), 3 * MILLION),
    ),
  ).toMatchObject({ tokens7d: 3 * MILLION, estimatedCostUsd7d: 3 * MILLION_USD });
});

it("takes the larger of the calls and the running total when a session has both", () => {
  expect(
    activity(
      start("s", hoursAgo(9), REPO, "codex"),
      call("s", oldId(1), hoursAgo(8), MILLION),
      snapshot("s", oldId(2), hoursAgo(8), 3 * MILLION),
    ),
  ).toMatchObject({ tokens7d: 3 * MILLION, estimatedCostUsd7d: 3 * MILLION_USD });
});

it("counts of a session that began before the period only what it used since", () => {
  expect(
    activity(
      start("s", hoursAgo(24 * 9), REPO, "codex"),
      snapshot("s", oldId(1), hoursAgo(24 * 8), 5 * MILLION),
      snapshot("s", oldId(2), hoursAgo(1), 6 * MILLION),
    ),
  ).toMatchObject({ tokens5h: MILLION, tokens7d: MILLION });
});

it.each(["codex", "gemini-cli", "opencode"])(
  "reads no call of %s, whose usage rides its running total",
  (agent) => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-account-activity-"));
    directories.push(directory);
    const calls = Array.from({ length: 50 }, (_, i) =>
      call("s", newId(10 + i), hoursAgo(2), 0, { models: undefined }),
    );
    const totals = [
      snapshot("s", newId(1), hoursAgo(8), MILLION),
      snapshot("s", newId(2), hoursAgo(1), 3 * MILLION),
    ];
    appendLocalEvents([start("s", hoursAgo(9), REPO, agent), ...calls, ...totals], directory);
    recordLocalSessionAccount("s", ACCOUNT, directory);
    const database = openLocalHistory(directory);
    const parse = vi.spyOn(JSON, "parse");
    try {
      const used = readLocalAccountActivityIn(database, NOW).get(ACCOUNT)!;
      const kinds = parse.mock.results.map(({ value }) => (value as { kind?: string } | null)?.kind);
      expect(used).toMatchObject({ tokens5h: 2 * MILLION, tokens7d: 3 * MILLION });
      expect(kinds.filter((kind) => kind === "tool.call")).toHaveLength(0);
      expect(kinds.filter((kind) => kind === "session.tokens")).toHaveLength(2);
    } finally {
      parse.mockRestore();
      database.close();
    }
  },
);

it("adds up the calls of an agent that reports usage call by call", () => {
  expect(
    activity(
      start("s", hoursAgo(9), REPO),
      call("s", newId(1), hoursAgo(8), MILLION),
      call("s", newId(2), hoursAgo(1), 2 * MILLION),
    ),
  ).toMatchObject({
    tokens5h: 2 * MILLION,
    tokens7d: 3 * MILLION,
    estimatedCostUsd7d: 3 * MILLION_USD,
  });
});

describe("an account with old usage", () => {
  const OLD_CALL = [
    start("s", hoursAgo(9), REPO),
    call("s", oldId(1), hoursAgo(8), 9 * MILLION),
    call("s", newId(2), hoursAgo(1), MILLION),
  ];

  it("counts the other calls of a session that has some", () => {
    const { leftOut, ...counted } = activity(...OLD_CALL);
    expect(counted).toMatchObject({
      sessionCount7d: 1,
      tokens5h: MILLION,
      tokens7d: MILLION,
      estimatedCostUsd7d: MILLION_USD,
    });
    expect(leftOut.field()).toEqual({
      usageCountedSince: [{ agent: "claude-code", since: hoursAgo(8), sessions: 1 }],
    });
  });

  it("says nothing about a session whose old usage is older than the period", () => {
    const { leftOut, ...counted } = activity(
      start("s", hoursAgo(24 * 9), REPO),
      call("s", oldId(1), hoursAgo(24 * 8), 9 * MILLION),
      call("s", newId(2), hoursAgo(1), MILLION),
    );
    expect(counted.tokens7d).toBe(MILLION);
    expect(leftOut.field()).toEqual({});
  });

  it("sends 0 captured tokens, no cost and the field, because clients refuse an account without a number", () => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-account-snapshot-"));
    directories.push(directory);
    const configDir = join(directory, "home", ".claude");
    mkdirSync(configDir, { recursive: true });
    const homeDir = join(directory, "home");
    const { profile } = addOrUpdateAccountProfile({
      agent: "claude-code",
      configDir,
      label: "one",
      installHooks: false,
      directory,
      homeDir,
    });
    appendLocalEvents(OLD_CALL.slice(0, 2), directory);
    recordLocalSessionAccount("s", profile.accountRef, directory);
    const [account] = buildLocalAccountsSnapshot({
      directory,
      homeDir,
      now: new Date(NOW),
    }).accounts;
    expect(account).toMatchObject({
      captured5hTokens: 0,
      captured7dTokens: 0,
      captured5hCostUsd: null,
      captured7dCostUsd: null,
      usageCountedSince: [{ agent: "claude-code", since: hoursAgo(8), sessions: 1 }],
    });
  });
});
