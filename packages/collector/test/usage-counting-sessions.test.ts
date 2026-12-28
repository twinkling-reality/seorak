import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEvent } from "@seorak/types";
import {
  buildLocalLive,
  buildLocalSessionPage,
  buildLocalSessionSummary,
} from "../src/local-projection.ts";
import { appendLocalEvents, listLocalSessions } from "../src/local-store.ts";
import { call, newId, oldHashedId, oldId, snapshot, start, unreadId } from "./support/usage-events.ts";

const NOW = Date.parse("2026-08-02T10:10:00.000Z");
const at = (minute: number): string => new Date(Date.UTC(2026, 7, 2, 10, minute)).toISOString();
const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

/** The one session of this history, on every surface that shows a session. */
function shown(...events: SessionEvent[]) {
  const directory = mkdtempSync(join(tmpdir(), "seorak-usage-sessions-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  const options = { directory, nowMs: NOW };
  return {
    lists: [buildLocalLive(options), buildLocalSessionPage(options)],
    summaries: [
      buildLocalLive(options).live[0]!,
      buildLocalSessionPage(options).sessions[0]!,
      buildLocalSessionSummary("s", options)!,
    ],
    row: listLocalSessions({ directory })[0]!,
  };
}

describe("a session", () => {
  const REPO = "a".repeat(64);

  it("has no cost, no burn rate and no tokens once one call was counted the old way", () => {
    const { lists, summaries, row } = shown(
      start("s", at(0), REPO),
      call("s", oldId(1), at(1), 1_000_000),
      call("s", newId(2), at(5), 1_000_000),
    );
    const usageCountedSince = [{ agent: "claude-code", since: at(1), sessions: 1 }];
    for (const list of lists) expect(list).toMatchObject({ usageCountedSince });
    for (const summary of summaries) {
      expect(summary).toMatchObject({
        costUsd: null,
        burnRateUsdPerMin: null,
        toolCallCount: 2,
        usageCountedSince,
      });
      expect(summary.tokens.total).toBe(0);
    }
    expect(row).toMatchObject({ inputTokens: 0, costUsd: null, usageCountedSince });
  });

  it("has no cost while no call of it could be read, and the cost of those that could", () => {
    const events = [
      start("s", at(0), REPO),
      call("s", unreadId(1), at(1), 0, { models: undefined }),
    ];
    for (const summary of shown(...events).summaries) {
      expect(summary).toMatchObject({ costUsd: null, burnRateUsdPerMin: null, toolCallCount: 1 });
      expect(summary).not.toHaveProperty("usageCountedSince");
    }
    for (const summary of shown(...events, call("s", newId(2), at(5), 1_000_000)).summaries) {
      expect(summary.costUsd).toBe(5);
    }
  });

  it("shows the total of the recount once every old OpenCode total was counted again", () => {
    const again = (n: number, minute: number, tokens: number) =>
      snapshot("s", `u2-${oldHashedId(n)}`, at(minute), tokens);
    const { summaries, row } = shown(
      start("s", at(0), REPO, "opencode"),
      snapshot("s", oldHashedId(1), at(1), 500_000_000),
      snapshot("s", oldHashedId(2), at(2), 700_000_000),
      again(1, 1, 400),
      again(2, 2, 1_000),
      snapshot("s", newId(3), at(3), 1_200),
    );
    expect(row.inputTokens).toBe(1_200);
    expect(row.costUsd).toBeCloseTo((1_200 / 1_000_000) * 5, 10);
    expect(row).not.toHaveProperty("usageCountedSince");
    for (const summary of summaries) expect(summary.tokens.total).toBe(1_200);
  });

  it("keeps its newest total when an older one is counted again after it", () => {
    const { row } = shown(
      start("s", at(0), REPO, "opencode"),
      snapshot("s", oldHashedId(1), at(1), 500_000_000),
      snapshot("s", newId(2), at(2), 1_200),
      snapshot("s", `u2-${oldHashedId(1)}`, at(1), 400),
    );
    expect(row.inputTokens).toBe(1_200);
  });

  it("shows its totals and no field when every call counts", () => {
    const { lists, summaries, row } = shown(
      start("s", at(0), REPO),
      call("s", newId(1), at(1), 1_000),
      call("s", newId(2), at(5), 1_000),
    );
    for (const list of lists) expect(list).not.toHaveProperty("usageCountedSince");
    for (const summary of summaries) {
      expect(summary.tokens.total).toBe(2_000);
      expect(summary).not.toHaveProperty("usageCountedSince");
    }
    expect(row.inputTokens).toBe(2_000);
    expect(row).not.toHaveProperty("usageCountedSince");
  });

  it("of Codex keeps its totals, whatever its event ids look like", () => {
    const { summaries } = shown(start("s", at(0), REPO, "codex"), snapshot("s", oldId(1), at(1), 700));
    for (const summary of summaries) {
      expect(summary.tokens.total).toBe(700);
      expect(summary).not.toHaveProperty("usageCountedSince");
    }
  });
});
