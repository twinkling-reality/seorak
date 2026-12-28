import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HELP } from "../src/cli/help.ts";
import { runCliAsk, runCliChat } from "../src/cli-tools/chat.ts";
import { appendLocalEvents } from "../src/local-store.ts";

/** What the person does at each prompt: some time passes, and then they type. */
const typed: Array<() => string> = [];

vi.mock("node:readline/promises", () => ({
  createInterface: () => ({
    question: async () => (typed.shift() ?? (() => "exit"))(),
    close: () => {},
  }),
}));

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-cli-chat-"));
  vi.stubEnv("SEORAK_DIR", directory);
  vi.stubEnv("SEORAK_CONTROL_DIR", directory);
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

function recordRun(sessionId: string, at: string, costUsd: number): void {
  appendLocalEvents(
    [
      {
        kind: "session.start",
        sessionId,
        eventId: `${sessionId}-start`,
        at,
        repoId: "a".repeat(64),
        repoLabel: "atlas",
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      {
        kind: "tool.call",
        sessionId,
        eventId: `${sessionId}-call`,
        at,
        toolName: "Read",
        errored: false,
        inputTokens: 1_000,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd,
      },
    ],
    directory,
  );
}

it("answers each question of an open prompt as of the time it is asked", async () => {
  const printed: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line = "") => void printed.push(String(line)));
  vi.setSystemTime("2026-12-20T23:50:00.000Z");
  recordRun("run-before", "2026-12-20T23:45:00.000Z", 2);
  typed.push(
    () => "What did I spend today?",
    () => {
      vi.setSystemTime("2026-12-21T09:00:00.000Z");
      recordRun("run-after", "2026-12-21T08:55:00.000Z", 3);
      return "What did I spend today?";
    },
  );
  expect(await runCliChat({ all: true, deterministic: true })).toBe(0);
  const spent = printed.filter((line) => line.startsWith("Estimated spend"));
  expect(spent.map((line) => /\$[\d.]+/.exec(line)?.[0])).toEqual(["$2.00", "$3.00"]);
});

it("prints the usage that seorak help lists when no question is asked", async () => {
  const refused = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await runCliAsk([], {})).toBe(1);
  const usage = String(refused.mock.calls[0]?.[0]).replace(/^.*usage: /, "");
  expect(HELP).toContain(usage);
});

it("answers each question of an open prompt in the zone where the computer is by then", async () => {
  const printed: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line = "") => void printed.push(String(line)));
  vi.setSystemTime("2026-12-20T23:50:00.000Z");
  vi.stubEnv("TZ", "Asia/Seoul");
  recordRun("run", "2026-12-20T23:45:00.000Z", 2);
  typed.push(
    () => "What did I spend today?",
    () => {
      vi.stubEnv("TZ", "Europe/Paris");
      return "What did I spend today?";
    },
  );
  expect(await runCliChat({ all: true, deterministic: true })).toBe(0);
  expect(printed.join("\n")).toMatch(/today \(Asia\/Seoul\)[\s\S]*today \(Europe\/Paris\)/);
});

it("answers a question of an open prompt in the zone that was chosen before it", async () => {
  const printed: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line = "") => void printed.push(String(line)));
  vi.setSystemTime("2026-12-20T23:50:00.000Z");
  vi.stubEnv("TZ", "Asia/Seoul");
  recordRun("run", "2026-12-20T23:45:00.000Z", 2);
  typed.push(
    () => "What did I spend today?",
    () => {
      const chosen = { calendar: { timeZone: "Europe/Paris" } };
      writeFileSync(join(directory, "settings.json"), JSON.stringify(chosen));
      return "What did I spend today?";
    },
  );
  expect(await runCliChat({ all: true, deterministic: true })).toBe(0);
  expect(printed.join("\n")).toMatch(/today \(Asia\/Seoul\)[\s\S]*today \(Europe\/Paris\)/);
});
