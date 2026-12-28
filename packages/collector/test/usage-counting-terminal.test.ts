import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { cmdAccounts } from "../src/accounts-cli.ts";
import { addOrUpdateAccountProfile } from "../src/accounts-registry.ts";
import { cmdLocalAction, cmdSession } from "../src/cli/local.ts";
import { cmdScoreboard } from "../src/cli-tools/scoreboard.ts";
import { recordLocalSessionAccount } from "../src/local-store/accounts.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { shortLocalTime } from "../src/usage-counting-words.ts";
import { call, newId, oldId, start, unreadId } from "./support/usage-events.ts";

const NOW = Date.parse("2026-08-05T12:00:00.000Z");
const REPO = "a".repeat(64);
const MILLION = 1_000_000;
const hoursAgo = (hours: number): string => new Date(NOW - hours * 3_600_000).toISOString();

let directory: string;
let lines: string[];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-usage-terminal-"));
  lines = [];
  vi.stubEnv("SEORAK_DIR", directory);
  vi.stubEnv("SEORAK_CONTROL_DIR", directory);
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const OLD = [start("s", hoursAgo(9), REPO), call("s", oldId(1), hoursAgo(8), 9 * MILLION)];
const MIXED = [...OLD, call("s", newId(2), hoursAgo(7), MILLION)];
const CLEAN = [start("s", hoursAgo(9), REPO), call("s", newId(1), hoursAgo(8), MILLION)];
const OLD_BEFORE = [
  start("earlier", hoursAgo(24 * 20), REPO),
  start("before", hoursAgo(24 * 9), REPO),
  call("before", oldId(3), hoursAgo(24 * 9), MILLION),
  ...CLEAN,
];

const SENTENCE = `Some Claude Code usage up to ${shortLocalTime(hoursAgo(8))} was counted by an older version and is left out (1 session). No later Claude Code usage is left out for this reason.`;

async function printed(command: () => Promise<number> | number, ...events: SessionEvent[]) {
  appendLocalEvents(events, directory);
  expect(await command()).toBe(0);
  return lines;
}

const report = () => cmdLocalAction("report", [], {});
const summary = () => cmdSession({ days: "7" });
const scoreboard = () => cmdScoreboard([], { all: true, days: "7" });

it("writes a time in the time zone of the computer", () => {
  vi.stubEnv("TZ", "America/Costa_Rica");
  expect(shortLocalTime("2026-08-02T06:05:00.000Z")).toBe("Aug 2, 2026, 00:05");
});

it("says in the report what it leaves out", async () => {
  expect((await printed(report, ...OLD)).slice(-3)).toEqual([
    "tokens: not measured",
    "estimated cost: not measured",
    SENTENCE,
  ]);
  lines.length = 0;
  expect((await printed(report, ...MIXED.slice(2))).slice(-3)).toEqual([
    `tokens: at least ${MILLION}`,
    "estimated cost: $5.00",
    SENTENCE,
  ]);
});

it("prints the report as before when nothing old is stored", async () => {
  expect((await printed(report, ...CLEAN)).slice(-2)).toEqual([
    `tokens: ${MILLION}`,
    "estimated cost: $5.00",
  ]);
});

const about = (part: string): string[] => {
  const from = lines.findIndex((line) => line.trimStart().startsWith(part));
  const more = lines.slice(from + 1).findIndex((line) => !line.startsWith("    "));
  return lines.slice(from, from + 1 + more);
};

it("says in the summary what the period and the history leave out", async () => {
  await printed(summary, ...OLD);
  expect(about("last 7d")).toEqual(["  last 7d: 1 sessions, cost not measured", `    ${SENTENCE}`]);
  expect(about("history")).toEqual([
    "  history: 1 sessions, 1 tool calls, cost not measured",
    `    ${SENTENCE}`,
  ]);
  lines.length = 0;
  // The cost is a part of the whole, and no price is missing.
  await printed(summary, ...MIXED.slice(2));
  expect(about("last 7d")).toEqual(["  last 7d: 1 sessions, $5.00 est.", `    ${SENTENCE}`]);
});

it("blames no price for a call whose usage could not be read", async () => {
  const unread = call("s", unreadId(3), hoursAgo(8), 0, { models: undefined });
  await printed(summary, OLD[0]!, unread);
  expect(about("last 7d")).toEqual(["  last 7d: 1 sessions, cost not measured"]);
  expect(about("history")).toEqual(["  history: 1 sessions, 1 tool calls, cost not measured"]);
  lines.length = 0;
  expect((await printed(report)).slice(-2)).toEqual(["tokens: not measured", "estimated cost: not measured"]);
  lines.length = 0;
  await printed(summary, call("s", newId(2), hoursAgo(7), MILLION));
  expect(about("last 7d")).toEqual([
    "  last 7d: 1 sessions, $5.00 est. (partial: some usage was not read)",
  ]);
  lines.length = 0;
  expect((await printed(report)).slice(-2)).toEqual([
    `tokens: at least ${MILLION}`,
    "estimated cost: $5.00 (partial: some usage was not read)",
  ]);
  lines.length = 0;
  await printed(() => cmdSession({ days: "7", json: true }));
  const { window, totals } = JSON.parse(lines.join("\n"));
  expect(window).toMatchObject({ costUsd: 5, costPartial: true, partial: { unreadCalls: 1 } });
  expect(totals).toMatchObject({ tokens: MILLION, partial: { unreadCalls: 1 } });
});

it("says unpriced only when nothing but a price is missing", async () => {
  await printed(summary);
  expect(about("last 7d")).toEqual(["  last 7d: 0 sessions, cost not measured"]);
  lines.length = 0;
  const unpriced = call("s", newId(2), hoursAgo(7), MILLION);
  unpriced.models![0]!.model = "a-model-without-a-price";
  await printed(summary, OLD[0]!, unpriced);
  expect(about("last 7d")).toEqual(["  last 7d: 1 sessions, unpriced"]);
  expect(about("history")).toEqual(["  history: 1 sessions, 1 tool calls, unpriced"]);
  lines.length = 0;
  expect((await printed(report)).slice(-2)).toEqual([`tokens: ${MILLION}`, "estimated cost: unpriced"]);
  lines.length = 0;
  expect((await printed(report, OLD[1]!)).slice(-3)).toEqual([
    `tokens: at least ${MILLION}`,
    "estimated cost: not measured",
    SENTENCE,
  ]);
  lines.length = 0;
  await printed(summary);
  expect(about("last 7d")).toEqual(["  last 7d: 1 sessions, cost not measured", `    ${SENTENCE}`]);
  expect(about("history")[0]).toBe("  history: 1 sessions, 2 tool calls, cost not measured");
});

it("says in the summary that only the comparison misses usage", async () => {
  await printed(summary, ...OLD_BEFORE);
  expect(about("last 7d")).toEqual([
    "  last 7d: 1 sessions, $5.00 est.",
    `    Some Claude Code usage up to ${shortLocalTime(hoursAgo(24 * 9))} was counted by an older version and is left out of the comparison. None of it is in this period.`,
  ]);
});

it("prints the summary as before when nothing old is stored", async () => {
  await printed(summary, ...CLEAN);
  expect(about("last 7d")).toEqual(["  last 7d: 1 sessions, $5.00 est."]);
  expect(about("history")).toEqual(["  history: 1 sessions, 1 tool calls, $5.00 estimated"]);
});

it("says in the scoreboard why an agent has no cost, and only for that agent", async () => {
  await printed(scoreboard, ...OLD, start("c", hoursAgo(9), REPO, "cursor"),
    call("c", "cursor-call", hoursAgo(8), 0, { models: undefined }));
  expect(lines.find((line) => line.startsWith("  claude-code:"))).toMatch(/cost not measured$/);
  expect(lines.find((line) => line.startsWith("  cursor:"))).not.toMatch(/not measured/);
  expect(lines.at(-1)).toBe(`  ${SENTENCE}`);
});

it("prints the scoreboard as before when nothing old is stored", async () => {
  await printed(scoreboard, ...CLEAN);
  expect(lines.at(-1)).toMatch(/^ {2}claude-code: .*cost \$5\.00$/);
});

async function accounts(...events: SessionEvent[]): Promise<string[]> {
  const homeDir = join(directory, "home");
  const configDir = join(homeDir, ".claude");
  mkdirSync(configDir, { recursive: true });
  const { profile } = addOrUpdateAccountProfile({
    agent: "claude-code",
    configDir,
    label: "one",
    installHooks: false,
    directory,
    homeDir,
  });
  appendLocalEvents(events, directory);
  recordLocalSessionAccount("s", profile.accountRef, directory);
  expect(await cmdAccounts(["list"], {}, { homeDir })).toBe(0);
  const from = lines.findIndex((line) => line.startsWith("  captured:"));
  return lines.slice(from, from + 2).map((line) => line.replace(/ \| dir: .*/, ""));
}

it("tells a window of an account that was idle from one that is not measured", async () => {
  // The old usage is 8 hours ago, so the last 5 hours are whole.
  expect(await accounts(...OLD)).toEqual([
    "  captured: 5h 0 tok, 7d not measured",
    `  ${SENTENCE}`,
  ]);
});

it("prints the captured tokens of an account as before when nothing old is stored", async () => {
  expect((await accounts(...CLEAN))[0]).toBe("  captured: 5h 0 tok, 7d 1.0M tok");
  expect(lines.join("\n")).not.toMatch(/older version/);
});

it("puts the field and no sentence into JSON", async () => {
  appendLocalEvents(OLD, directory);
  await cmdLocalAction("report", [], { json: true });
  await cmdLocalAction("sessions", [], {});
  await cmdSession({ days: "7", json: true });
  await cmdScoreboard([], { all: true, days: "7", json: true });
  expect(lines).toHaveLength(4);
  for (const line of lines) {
    expect(line).toContain("usageCountedSince");
    expect(line).not.toMatch(/older version/);
  }
});
