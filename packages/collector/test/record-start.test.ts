import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { createCliChatAdapters } from "../src/cli-tools/chat.ts";
import { planAndSynthesizeLocalChat } from "../src/local-chat/planner.ts";
import { buildLocalDeveloperModel, buildLocalOverview } from "../src/local-projection.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { machineFixture } from "./support/local-history-fixture.ts";

const NOW = "2026-12-20T12:00:00.000Z";
const day = (n: number): string => `2026-12-${String(n).padStart(2, "0")}T09:00:00.000Z`;
const LOAD = machineFixture().find((event) => event.kind === "machine.load")!;

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-record-start-"));
  vi.stubEnv("SEORAK_DIR", directory);
  vi.stubEnv("SEORAK_CONTROL_DIR", directory);
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function store(storedAt: string, ...events: SessionEvent[]): void {
  vi.setSystemTime(storedAt);
  appendLocalEvents(events, directory, Date.parse(storedAt));
}

const run = (sessionId: string, agent: string, at: string): SessionEvent[] => [
  { kind: "session.start", sessionId, eventId: `${sessionId}-start`, at, repoId: "a".repeat(64), repoLabel: "atlas", agent, agentVersion: "1" },
  {
    kind: "tool.call", sessionId, eventId: `${sessionId}-call`, at, toolName: "Read", errored: false,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0,
  },
];

async function week() {
  vi.setSystemTime(NOW);
  const nowMs = Date.parse(NOW);
  const { content } = await planAndSynthesizeLocalChat(
    { message: "Compare this week vs last week" },
    { nowMs, adapters: createCliChatAdapters({ directory, nowMs }) },
  );
  return {
    begins: /The record begins on (\S+),/.exec(content)?.[1] ?? null,
    previous: buildLocalOverview({ directory, rangeDays: 7, nowMs }).usage.totals.sessionsDelta?.previous ?? null,
    accrual: buildLocalDeveloperModel({ directory, rangeDays: 7, nowMs }).accrual?.sessions ?? null,
  };
}

it.each(["codex", "antigravity", "opencode"])(
  "begins the record when a conversation of %s was stored, not when it was held",
  async (agent) => {
    store(day(12), ...run("old", agent, day(1)), ...run("older", agent, day(8)));
    store(day(19), ...run("new", agent, day(19)));
    expect(await week()).toEqual({ begins: "2026-12-12", previous: null, accrual: null });
  },
);

it("begins the record with the first hook after such a conversation", async () => {
  store(day(12), ...run("old", "codex", day(1)));
  store(day(12), ...run("hooked", "claude-code", day(10)));
  expect((await week()).begins).toBe("2026-12-10");
});

it("compares where such a conversation was stored before both periods", async () => {
  store(day(5), ...run("old", "codex", day(1)));
  store(day(12), ...run("before", "codex", day(12)));
  store(day(19), ...run("new", "codex", day(19)));
  expect(await week()).toEqual({ begins: null, previous: 1, accrual: 1 });
});

it("knows a record that was stored again by the hours of its machine", async () => {
  store(
    day(20),
    ...run("old", "codex", day(1)),
    { ...LOAD, at: day(4) } as SessionEvent,
    ...run("before", "codex", day(12)),
    ...run("new", "codex", day(19)),
  );
  expect(await week()).toEqual({ begins: null, previous: 1, accrual: 1 });
});
