/** owed-lines.test.ts: an event that a hook could only store is read before commits are credited,
 *  and gets its line before the log rolls over. */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appendEvent, linesOwed, storeWithoutLine } from "../src/append.ts";
import { compactAcknowledgedEventLog } from "../src/event-log.ts";
import { fileIdentityForPath } from "../src/file-id.ts";
import { syncLedger } from "../src/ledger.ts";
import { eventsLogPath, resolveEventLogPathContext, survivalPendingDir } from "../src/paths.ts";
import { loadRegistry, registerRepoFromCwd } from "../src/registry.ts";
import { RepoSweep } from "../src/repo-sweep.ts";
import { makeRepo } from "./support/temp-repos.ts";

let root: string;
let repo: string;
let errors: string[];
const directory = process.env.SEORAK_DIR;
/** Git knows whole seconds only, so what follows on something is dated two later. */
const nowIso = (secondsLater = 0): string => new Date(Date.now() + secondsLater * 1_000).toISOString();

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-owed-lines-")));
  process.env.SEORAK_DIR = join(root, "state");
  errors = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation((...args) => void errors.push(args.join(" ")));
  repo = makeRepo(root, "repo");
  await appendEvent({
    kind: "session.start",
    eventId: "start",
    sessionId: "a",
    at: nowIso(),
    agent: "claude-code",
    agentVersion: "1",
    repoId: "a".repeat(64),
    repoLabel: "repo",
  });
  registerRepoFromCwd(repo, nowIso());
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env.SEORAK_DIR = directory;
  rmSync(root, { recursive: true, force: true });
});

/** The agent writes three lines, and its hook cannot get the lock. */
function editWithoutLine(): void {
  appendFileSync(join(repo, "a.txt"), "one\ntwo\nthree\n");
  const event: SessionEvent = {
    kind: "tool.call",
    eventId: "edit",
    sessionId: "a",
    at: nowIso(2),
    toolName: "Edit",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    errored: false,
    ...fileIdentityForPath(join(repo, "a.txt"), false),
  };
  expect(storeWithoutLine(event, resolveEventLogPathContext())).toBe(true);
}

function commit(): void {
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "work"], {
    cwd: repo,
    env: { ...process.env, GIT_COMMITTER_DATE: nowIso(4) },
  });
}

/** As at the end of a session. An hourly sweep appends the momentum first, and the owed lines with it. */
const credit = (sweeper: RepoSweep): Promise<void> =>
  sweeper.credit(new Set(Object.keys(loadRegistry())));

const idsInLog = (): string[] =>
  readFileSync(eventsLogPath(), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as SessionEvent).eventId);

const credited = (): number =>
  readdirSync(survivalPendingDir(), { withFileTypes: true }).filter((entry) => entry.name.endsWith(".json")).length;

it("credits a commit with an edit that has no line yet", async () => {
  const sweeper = new RepoSweep();
  await credit(sweeper);
  editWithoutLine();
  commit();
  await credit(sweeper);
  expect(idsInLog()).toEqual(["start", "edit"]);
  expect(errors).toEqual([]);
  expect(credited()).toBe(1);
});

it("does not look for such an edit when no commit landed", async () => {
  const sweeper = new RepoSweep();
  await credit(sweeper);
  editWithoutLine();
  await credit(sweeper);
  expect(idsInLog()).toEqual(["start"]);
});

it("credits without such an edit when somebody holds the log for long", async () => {
  const sweeper = new RepoSweep();
  await credit(sweeper);
  editWithoutLine();
  commit();
  // Of another process, as that of the hook is.
  const { lock } = resolveEventLogPathContext();
  mkdirSync(lock);
  const owner = { version: 1, pid: process.ppid, token: "t", at: Date.now() };
  writeFileSync(join(lock, `owner-${process.ppid}-t`), JSON.stringify(owner));
  const began = performance.now();
  await credit(sweeper);
  const tookMs = performance.now() - began;
  expect(tookMs).toBeGreaterThan(900);
  expect(errors.join("\n")).toContain("could not write the lines that are owed");
  expect(tookMs).toBeLessThan(4_000);
  expect(idsInLog()).toEqual(["start"]);
});

it("keeps a log that lacks a line, and rolls over once that was read", async () => {
  await syncLedger(Date.now());
  editWithoutLine();
  const rollOver = async (): ReturnType<typeof compactAcknowledgedEventLog> => {
    const size = statSync(eventsLogPath()).size;
    return compactAcknowledgedEventLog({
      shippingOffset: size,
      attributionOffset: (await syncLedger(Date.now(), { saves: "both" })).offset,
      minimumBytes: 1,
      linesOwed,
    });
  };
  expect(await rollOver()).toMatchObject({ compacted: false, reason: "lines-owed" });
  expect(idsInLog()).toEqual(["start", "edit"]);
  expect(await rollOver()).toMatchObject({ compacted: true });
});
