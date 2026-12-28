/**
 * local-chat-prior-cost.test.ts: a period that cannot stand beside the one before it gets
 * its own cost and no word on whether there was an earlier one.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { createCliChatAdapters } from "../src/cli-tools/chat.ts";
import { planAndSynthesizeLocalChat } from "../src/local-chat/planner.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { call, newId, start } from "./support/usage-events.ts";

const NOW = Date.parse("2026-08-20T12:30:00.000Z");
const at = (day: number, hour = 10): string => new Date(Date.UTC(2026, 7, day, hour)).toISOString();
const NONE = "There is no figure here for the period before that.";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-prior-cost-"));
  vi.stubEnv("SEORAK_DIR", directory);
  vi.stubEnv("SEORAK_CONTROL_DIR", directory);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

let ids = 0;
/** 100,000 tokens written to the cache by Claude Opus 4.8. */
function wrote(session: string, when: string, said: { cacheWrite1hTokens?: number }): SessionEvent {
  const used = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 100_000, costUsd: 0 };
  return call(session, newId((ids += 1)), when, 0, {
    ...used,
    models: [{ model: "claude-opus-4-8", ...used, ...said }],
  });
}

const ask = async (message: string) =>
  (
    await planAndSynthesizeLocalChat(
      { message },
      { nowMs: NOW, adapters: createCliChatAdapters({ directory, nowMs: NOW }) },
    )
  ).content;

function record(before: { cacheWrite1hTokens?: number }): void {
  const events = [
    start("first", at(2, 9), "a".repeat(64)),
    start("then", at(9, 9), "a".repeat(64)),
    wrote("then", at(9), before),
    start("now", at(19, 9), "a".repeat(64)),
    wrote("now", at(19), { cacheWrite1hTokens: 100_000 }),
  ];
  appendLocalEvents(events, directory, NOW);
}

it("names no change against a period whose cache writes were priced otherwise", async () => {
  record({});
  expect(await ask("Compare this week vs last week")).toContain(
    `Estimated spend over the last 7 days is $1.00. ${NONE}`,
  );
  const answer = await ask("Did my spend go up this week?");
  expect(answer).toContain(NONE);
  expect(answer).not.toMatch(/up from|baseline/);
});

it("names the change where both periods say how long", async () => {
  record({ cacheWrite1hTokens: 0 });
  expect(await ask("Compare this week vs last week")).toContain("is $1.00, compared to $0.63 in the prior 7 days");
  expect(await ask("Did my spend go up this week?")).not.toContain(NONE);
});
