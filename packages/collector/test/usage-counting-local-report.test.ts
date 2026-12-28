import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { cmdSession } from "../src/cli/local.ts";
import { buildLocalReport, exportLocalHistory } from "../src/local-dashboard.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { call, newId, oldId, snapshot, start, unreadId } from "./support/usage-events.ts";

const REPO = "a".repeat(64);
const MILLION = 1_000_000;
const MILLION_USD = 5;
const at = (minute: number): string => new Date(Date.UTC(2026, 7, 2, 10, minute)).toISOString();

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function history(...events: SessionEvent[]): string {
  const directory = mkdtempSync(join(tmpdir(), "seorak-usage-report-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  return directory;
}

it("adds what each session used after its last old usage, and says so", () => {
  const { totals, recentSessions } = buildLocalReport(
    history(
      start("s", at(0), REPO),
      call("s", oldId(1), at(1), 9 * MILLION),
      call("s", newId(2), at(2), MILLION),
      start("t", at(0), REPO),
      call("t", newId(3), at(3), 2 * MILLION),
      start("g", at(0), REPO, "gemini-cli"),
      snapshot("g", oldId(4), at(1), 9 * MILLION),
      snapshot("g", newId(5), at(2), 3 * MILLION),
      snapshot("g", newId(6), at(3), 4 * MILLION),
    ),
  );
  expect(totals).toMatchObject({
    sessions: 3,
    toolCalls: 3,
    tokens: 4 * MILLION,
    costUsd: 4 * MILLION_USD,
    usageCountedSince: [
      { agent: "claude-code", since: at(1), sessions: 1 },
      { agent: "gemini-cli", since: at(2), sessions: 1 },
    ],
  });
  expect(recentSessions.find((row) => row.sessionId === "s")).toMatchObject({
    inputTokens: 0,
    costUsd: null,
  });
});

it("measures nothing when there is only old usage", () => {
  const { totals } = buildLocalReport(
    history(start("s", at(0), REPO), call("s", oldId(1), at(1), MILLION)),
  );
  expect(totals).toMatchObject({ toolCalls: 1, tokens: null, costUsd: null });
});

it("keeps the cost of all others beside a session of which no call could be read", () => {
  const { totals } = buildLocalReport(
    history(
      start("s", at(0), REPO),
      call("s", newId(1), at(1), MILLION),
      start("u", at(0), REPO),
      call("u", unreadId(2), at(2), 0, { models: undefined }),
    ),
  );
  expect(totals).toMatchObject({ toolCalls: 2, tokens: MILLION, costUsd: MILLION_USD });
});

it("answers as before when nothing old is stored", () => {
  const { totals } = buildLocalReport(
    history(start("s", at(0), REPO), call("s", newId(1), at(1), MILLION)),
  );
  expect(totals).toEqual({
    sessions: 1,
    completedSessions: 0,
    events: 2,
    toolCalls: 1,
    erroredToolCalls: 0,
    prompts: 0,
    tokens: MILLION,
    costUsd: MILLION_USD,
  });
});

it("exports the stored events as they are", () => {
  const events = [start("s", at(0), REPO), call("s", oldId(1), at(1), MILLION)];
  const directory = history(...events);
  const path = join(directory, "export.json");
  exportLocalHistory(path, directory);
  expect(JSON.parse(readFileSync(path, "utf8")).events).toEqual(events);
});

it("hands the field to the JSON of the summary command, for the window and for the totals", async () => {
  const anHourAgo = Date.now() - 3_600_000;
  const recent = (minutes: number): string =>
    new Date(anHourAgo + minutes * 60_000).toISOString();
  const directory = history(
    start("s", recent(0), REPO),
    call("s", oldId(1), recent(1), MILLION),
    call("s", newId(2), recent(2), MILLION),
  );
  vi.stubEnv("SEORAK_DIR", directory);
  vi.stubEnv("SEORAK_CONTROL_DIR", directory);
  const printed = vi.spyOn(console, "log").mockImplementation(() => {});
  expect(await cmdSession({ json: true, days: "7" })).toBe(0);
  const answer = JSON.parse(String(printed.mock.calls[0]![0]));
  const usageCountedSince = [{ agent: "claude-code", since: recent(1), sessions: 1 }];
  expect(answer.window).toMatchObject({ costUsd: MILLION_USD, usageCountedSince });
  expect(answer.totals).toMatchObject({ costUsd: MILLION_USD, usageCountedSince });
});
