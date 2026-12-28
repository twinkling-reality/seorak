/*
 * `trash` on path rows (ADR 011 decision 8c, U5b2): a `needs_review` item,
 * re-checked at the moment of action, staged into a fresh folder of this run's
 * own, then handed to the trash tool by its absolute staged path.
 *
 * Every test runs in its own sandbox (fixtures/actions/sandbox.ts). The trash
 * tool is a script the test writes into the sandbox, which moves its argument
 * into a sandbox folder and records its argv. The real `/usr/bin/trash` is
 * never run: it writes the user's real Trash whatever HOME says. A guard on
 * the one function that starts tools throws if it is ever asked to, by the
 * file's device and inode, whatever the spelling. The process snapshot, the
 * process table, and the classifier are fakes.
 *
 * The runner trusts a tool only below folders no other user can change, and
 * a sticky temp folder (`/tmp` on the CI runner) does not count. So each run
 * is handed reads in which the folders above the sandbox are root's, mode
 * 0755, as on a default macOS temp folder; everything from the sandbox down
 * is read as it is.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  IDLE_THRESHOLD_MS,
  RESOURCE_ACTION_LIMITS,
  type ResourceKind,
  type ResourceNeedsReviewReason,
  type ResourceTool,
  type SessionEvent,
} from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeActionRequest, type ActionRequestFile } from "../src/actions/inbox.ts";
import { ACKNOWLEDGED_QUIET_MS } from "../src/actions/kinds.ts";
import { runReclaim, type ReclaimRunOptions, type ReclaimRunResult } from "../src/actions/runner.ts";
import { ACTIONS_LAUNCHD_LABEL, LAUNCHD_LABEL } from "../src/paths.ts";
import { TRASH_STAGE_PREFIX, TRASH_TIMEOUT_MS, TRASH_TOOL, trustedTrashTool } from "../src/actions/trash.ts";
import { readOrCreateSalt } from "../src/git.ts";
import { resourceRefFor, servedResourceFingerprintFor } from "../src/local-resource-queries.ts";
import { recordLocalSessionPid } from "../src/local-machine-store.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { actionAuditPath, actionInboxDirectory, actionRemaindersPath, actionRunnerLockPath, actionTakenDirectory } from "../src/paths.ts";
import { GIT_EVIDENCE_TIMEOUT_MS } from "../src/resources/git-evidence.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { liveToolGroupCount } from "../src/resources/platform/exec.ts";
import type { ProcessRecord, ProcessSnapshot } from "../src/resources/platform/types.ts";
import type { ResourceClassifier } from "../src/resources/query.ts";
import { openResourceStore, type ResourceRecord } from "../src/resources/store.ts";
import { claudeProjectFolderName } from "../src/resources/tools/agents.ts";
import type { ReadIo } from "../src/actions/remove.ts";
import { PATH_ITEM_WALK_LIMITS } from "../src/actions/verify.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";
import { sampleRecord } from "./fixtures/resources/records.ts";

/** Every tool the runner starts, in order; the real trash tool throws before it can start. */
const spawned = vi.hoisted(() => [] as Array<{ file: string; args: string[] }>);
/** The time bound each start was given. */
const bounds = vi.hoisted(() => [] as number[]);
/**
 * `isSystemTrash` says whether a file is the system's trash tool, by device
 * and inode wherever `/usr/bin/trash` exists. `whileToolRuns` runs once, just
 * before the next tool starts: a test changes the world under a running tool.
 */
const guard = vi.hoisted(() => ({ isSystemTrash: (_file: string): boolean => true, whileToolRuns: null as (() => void) | null }));
/**
 * `beforeStaging` runs once, just before the next rename into a stage folder
 * (`.seorak-trash-*`), with that folder: a test changes the world between the
 * stage folder's check and the item's move into it. No production seam.
 */
const beforeStaging = vi.hoisted(() => ({ run: null as ((stage: string) => void) | null }));
/**
 * `beforeOpen.run` runs once, just before the next `openSync` of a file named
 * `beforeOpen.name`, with its path: a test changes a file between its check
 * and its read. `afterStageMade.run` runs once, just after the next `chmodSync`
 * of a stage folder, with that folder; `stageStats` changes what the next
 * `lstatSync` of a stage folder reports, once. No production seam.
 */
const beforeOpen = vi.hoisted(() => ({ name: "", run: null as ((file: string) => void) | null }));
const afterStageMade = vi.hoisted(() => ({
  run: null as ((stage: string) => void) | null,
  stageStats: null as ((stats: import("node:fs").Stats) => Partial<import("node:fs").Stats>) | null,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { basename: base, dirname: parent } = await import("node:path");
  const isStage = (at: unknown) => base(String(at)).startsWith(".seorak-trash-");
  const renameSync = ((from: Parameters<typeof actual.renameSync>[0], to: Parameters<typeof actual.renameSync>[1]) => {
    const run = beforeStaging.run;
    if (run !== null && base(parent(String(to))).startsWith(".seorak-trash-")) {
      beforeStaging.run = null;
      run(parent(String(to)));
    }
    actual.renameSync(from, to);
  }) as typeof actual.renameSync;
  const openSync = ((...args: Parameters<typeof actual.openSync>) => {
    const run = beforeOpen.run;
    if (run !== null && base(String(args[0])) === beforeOpen.name) {
      beforeOpen.run = null;
      run(String(args[0]));
    }
    return actual.openSync(...args);
  }) as typeof actual.openSync;
  const chmodSync = ((...args: Parameters<typeof actual.chmodSync>) => {
    actual.chmodSync(...args);
    const run = afterStageMade.run;
    if (run !== null && isStage(args[0])) {
      afterStageMade.run = null;
      run(String(args[0]));
    }
  }) as typeof actual.chmodSync;
  const lstatSync = ((...args: Parameters<typeof actual.lstatSync>) => {
    const stats = actual.lstatSync(...args);
    const vary = afterStageMade.stageStats;
    if (vary === null || stats === undefined || !isStage(args[0])) return stats;
    afterStageMade.stageStats = null;
    return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, vary(stats as import("node:fs").Stats));
  }) as typeof actual.lstatSync;
  const hooked = { renameSync, openSync, chmodSync, lstatSync };
  return { ...actual, ...hooked, default: { ...actual, ...hooked } };
});
vi.mock("../src/resources/platform/exec.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/resources/platform/exec.ts")>();
  const { statSync } = await import("node:fs");
  const identity = (file: string): string | null => {
    try {
      const stats = statSync(file);
      return `${stats.dev}:${stats.ino}`;
    } catch {
      return null;
    }
  };
  const system = identity("/usr/bin/trash");
  guard.isSystemTrash = (file) => system !== null && identity(file) === system;
  return {
    ...actual,
    runCapture: (file: string, args: readonly string[], options: Parameters<typeof actual.runCapture>[2]) => {
      spawned.push({ file, args: [...args] });
      bounds.push(options.timeoutMs);
      if (guard.isSystemTrash(file)) throw new Error("the real trash tool was asked for");
      const during = guard.whileToolRuns;
      guard.whileToolRuns = null;
      during?.();
      return actual.runCapture(file, args, options);
    },
  };
});

const DAY_MS = 24 * 60 * 60_000;
/** Eight days ahead of the real clock: past every kind's quiet window (agent data's is seven days), measured on ctime too. */
const NOW = new Date(Math.ceil(Date.now() / 1_000) * 1_000 + 8 * DAY_MS);
const STORED_FINGERPRINT = "c".repeat(64);
const UID = process.getuid!();

let sb: Sandbox;
let repo: string;
beforeEach(() => {
  sb = sandbox();
  spawned.length = 0;
  bounds.length = 0;
  guard.whileToolRuns = null;
  beforeStaging.run = null;
  beforeOpen.run = null;
  afterStageMade.run = null;
  afterStageMade.stageStats = null;
  repo = makeRepo("app");
});
afterEach(() => {
  sb.restore();
});

// ---------------------------------------------------------------------------
// The world a test builds
// ---------------------------------------------------------------------------

function fixtureEnv(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    HOME: sb.home,
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

function git(cwd: string, ...args: string[]): void {
  gitWith("/usr/bin/git", cwd, ...args);
}

/** Every git on this machine a test runs a repository's own steps with. */
const GITS = ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"].filter((binary) => existsSync(binary));

function gitWith(binary: string, cwd: string, ...args: string[]): void {
  execFileSync(binary, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: fixtureEnv(),
    stdio: "ignore",
  });
}

function makeRepo(name: string): string {
  const path = join(sb.home, "dev", name);
  mkdirSync(path, { recursive: true, mode: 0o755 });
  git(path, "init", "-q", "-b", "main");
  writeFileSync(join(path, "package.json"), "{}\n");
  git(path, "add", "-A");
  git(path, "commit", "-q", "-m", "fixture");
  return path;
}

/** Opens a FIFO for writing after a delay, and kills itself at a hard limit (test/fixtures/actions). */
const LATE_FIFO_WRITER = new URL("./fixtures/actions/late-fifo-writer.mjs", import.meta.url).pathname;

/** Rename a table of the sandbox history, its version unchanged: a read of the old name then fails. */
function renameHistoryTable(from: string, to: string): void {
  const writer = openLocalHistory(sb.seorak);
  try {
    writer.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
  } finally {
    writer.close();
  }
}

/** Record each session's host process in the sandbox history, in one transaction. */
function bindHosts(rows: ReadonlyArray<{ sessionId: string; pid: number; startedAtMs: number }>): void {
  const writer = openLocalHistory(sb.seorak);
  try {
    writer.exec("BEGIN");
    const insert = writer.prepare(
      "INSERT INTO local_session_pid (session_id, pid, process_started_at_ms, source, recorded_at) VALUES (?, ?, ?, 'hook', ?)",
    );
    for (const row of rows) insert.run(row.sessionId, row.pid, row.startedAtMs, NOW.toISOString());
    writer.exec("COMMIT");
  } finally {
    writer.close();
  }
}

/** A folder holding `files` (a name ending in `/` is a folder), every entry last changed `ageMs` before NOW. */
function fill(path: string, files: string[] = ["pkg/index.js"], ageMs = 8 * DAY_MS): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  for (const file of files) {
    const target = join(path, file);
    if (file.endsWith("/")) mkdirSync(target, { recursive: true, mode: 0o700 });
    else {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, "x".repeat(64));
    }
  }
  age(path, ageMs);
  return path;
}

function age(path: string, ageMs: number): void {
  const when = new Date(NOW.getTime() - ageMs);
  const stats = lstatSync(path);
  if (stats.isDirectory()) for (const name of readdirSync(path)) age(join(path, name), ageMs);
  if (!stats.isSymbolicLink()) utimesSync(path, when, when);
}

interface Row {
  kind: ResourceKind;
  tool: ResourceTool;
  path: string;
  root: string;
  pattern: string | null;
  ruleId?: string | null;
  scope?: "project" | "machine";
  reasons?: ResourceNeedsReviewReason[];
  inode?: number;
  owner?: ResourceRecord["owner"];
}

const deps = (path = fill(join(repo, "node_modules"))): Row => ({ kind: "dependencies", tool: "npm", path, root: repo, pattern: "<repo>/**/node_modules", reasons: ["not_reproducible"] });
const build = (path = fill(join(repo, "dist"), ["main.js", "assets/a.css"])): Row => ({ kind: "build_output", tool: "unknown", path, root: repo, pattern: "<repo>/**/dist", reasons: ["dirty"] });
const cache = (path = fill(join(sb.home, ".m2", "repository"), ["org/lib/1.0/lib.jar"])): Row => ({
  kind: "cache",
  tool: "maven",
  path,
  root: path,
  ruleId: "S6",
  pattern: "~/.m2/repository",
  scope: "machine",
  reasons: ["unverified"],
});
const agentData = (path = fill(join(sb.home, ".claude", "projects", "-Users-dev-gone"), ["session-a.jsonl"])): Row => ({
  kind: "agent_data",
  tool: "claude-code",
  path,
  root: dirname(path),
  pattern: "~/.claude/projects/*",
  scope: "machine",
  reasons: ["owner_unknown"],
});
/** A standalone repository where Claude Code keeps worktrees: no linked worktree, so `remove_worktree` does not apply. */
function standalone(name = "wt"): string {
  const path = join(repo, ".claude", "worktrees", name);
  mkdirSync(path, { recursive: true, mode: 0o755 });
  git(path, "init", "-q", "-b", "main");
  writeFileSync(join(path, "notes.md"), "draft\n");
  git(path, "add", "-A");
  git(path, "commit", "-q", "-m", "work");
  age(path, 8 * DAY_MS);
  return path;
}
const worktree = (path = standalone()): Row => ({ kind: "worktree", tool: "claude-code", path, root: repo, pattern: "<repo>/worktree", reasons: ["unverified"] });

/** The row as the scanner would have recorded it: `needs_review` for `reasons`, and `trash` offered. */
function ledgerRow(row: Row): string {
  const stats = lstatSync(row.path);
  const location = { type: "path" as const, path: row.path };
  const resourceId = resourceIdFor(row.kind, location);
  const opened = openResourceStore({ directory: sb.seorak });
  if (!opened.ok) throw new Error(opened.reason);
  try {
    opened.store.writeState("pass", { completedAt: NOW.toISOString() }, NOW.toISOString());
    opened.store.upsertResource(
      sampleRecord({
        resourceId,
        kind: row.kind,
        tool: row.tool,
        scope: row.scope ?? "project",
        repoId: row.scope === "machine" ? null : "repo-a",
        location,
        root: row.root,
        device: stats.dev,
        inode: row.inode ?? stats.ino,
        ruleId: row.ruleId ?? null,
        pattern: row.pattern,
        ...(row.owner === undefined ? {} : { owner: row.owner }),
        classification: { state: "needs_review", reasons: row.reasons ?? ["unverified"], checkedAt: NOW.toISOString(), fingerprint: STORED_FINGERPRINT },
        fix: "trash",
      }),
    );
  } finally {
    opened.store.close();
  }
  return resourceId;
}

let requestSeq = 0;
function queue(resourceId: string, acknowledged: readonly string[], action: ActionRequestFile["action"] = "trash"): ActionRequestFile {
  const salt = readOrCreateSalt(sb.seorak);
  requestSeq += 1;
  const request: ActionRequestFile = {
    version: 1,
    requestRef: `req_${requestSeq.toString(16).padStart(32, "0")}`,
    queuedAt: new Date(NOW.getTime() - 1_000).toISOString(),
    expiresAt: new Date(NOW.getTime() - 1_000 + RESOURCE_ACTION_LIMITS.requestLifetimeMs).toISOString(),
    source: "http",
    action,
    resourceRef: resourceRefFor(salt, resourceId),
    resourceId,
    fingerprint: servedResourceFingerprintFor(salt, STORED_FINGERPRINT),
    acknowledged: [...acknowledged] as never,
  };
  writeActionRequest(sb.seorak, request);
  return request;
}

/** `needs_review` for the row's own reasons, the stored fingerprint, and `trash`: what the scan said, said again. */
const review: ResourceClassifier = (record, at) => ({
  state: "needs_review",
  reasons: record.classification.reasons,
  fingerprint: STORED_FINGERPRINT,
  checkedAt: at.toISOString(),
  fix: "trash",
  prevent: null,
});

function snapshot(cwd: Record<number, string> = {}): ProcessSnapshot {
  return { takenAtMs: NOW.getTime(), processes: [], cwd: new Map(Object.entries(cwd).map(([pid, path]) => [Number(pid), path])), text: new Map(), open: new Map() };
}

type Behaviour = "move" | "fail" | "lie" | "sleep" | "replace" | "fail_and_fill" | "move_and_litter";

/** The sandbox's Trash, where the fake tool moves what it is given. */
const trashFolder = () => join(sb.root, "Trash");
const toolLog = () => join(sb.root, "trash.log");

/**
 * A trash tool written into the sandbox: it records its argv, then does what
 * `behaviour` says with its second argument (the first is `-s`). `fill` is a
 * path `fail_and_fill` makes an empty folder at before it fails. Asked for
 * anything but `-s` and one absolute path inside the sandbox, it touches
 * nothing and exits 9.
 */
function tool(behaviour: Behaviour, fillAt = ""): string {
  mkdirSync(trashFolder(), { recursive: true, mode: 0o700 });
  const move = `/bin/mv "$2" '${trashFolder()}/'`;
  const body: Record<Behaviour, string[]> = {
    move: [move, "exit 0"],
    fail: ["exit 1"],
    lie: ["exit 0"],
    sleep: ["exec /bin/sleep 5"],
    replace: [move, '/bin/mkdir "$2"', "exit 0"],
    fail_and_fill: [`/bin/mkdir '${fillAt}'`, "exit 1"],
    move_and_litter: [move, '/usr/bin/touch "$(/usr/bin/dirname "$2")/litter"', "exit 0"],
  };
  const file = join(sb.root, `trash-${behaviour}`);
  const fence = [`if [ "$#" -ne 2 ] || [ "$1" != "-s" ]; then exit 9; fi`, `case "$2" in '${sb.root}'/*) ;; *) exit 9 ;; esac`];
  writeFileSync(file, ["#!/bin/sh", `printf '%s\\n' "$@" >> '${toolLog()}'`, ...fence, ...body[behaviour]].join("\n") + "\n");
  chmodSync(file, 0o755);
  return file;
}

/**
 * The reads a run is handed: the folders above the sandbox read as root's,
 * mode 0755, and `vary` may change what one path reads as. Everything else is
 * read as it is.
 */
function sandboxIo(vary: (at: string, stats: import("node:fs").Stats) => Partial<import("node:fs").Stats> | null = () => null): ReadIo {
  const above = (at: string) => at !== sb.root && (at === sep || sb.root.startsWith(`${at}${sep}`));
  const as = (stats: import("node:fs").Stats, changes: Partial<import("node:fs").Stats>) =>
    Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, changes) as import("node:fs").Stats;
  return {
    lstat: (at) => {
      let stats = lstatSync(at);
      if (above(at)) stats = as(stats, { uid: 0, mode: (stats.mode & 0o170000) | 0o755 });
      const changes = vary(at, stats);
      return changes === null ? stats : as(stats, changes);
    },
    readdir: (at) => readdirSync(at),
  };
}

/** Run options a test overrides. One set to `undefined` is left out: `trashTool: undefined` hands the run no tool. */
type RunOverrides = { [K in keyof ReclaimRunOptions]?: ReclaimRunOptions[K] | undefined };

async function run(options: RunOverrides = {}): Promise<ReclaimRunResult> {
  const merged: RunOverrides = {
    directory: sb.seorak,
    home: sb.home,
    tempRoot: sb.tmp,
    configuredRoots: [sb.tmp],
    registeredCheckouts: [repo],
    platform: "darwin",
    env: {},
    pid: process.pid,
    ppid: 1,
    now: () => NOW,
    classifier: review,
    snapshot: async () => snapshot(),
    processTable: async () => [],
    processAlive: async () => false,
    io: sandboxIo(),
    // The default tool is written only when the test names none: writing it resets its mode.
    ...("trashTool" in options ? {} : { trashTool: { file: tool("move"), ownerUid: UID } }),
    ...options,
  };
  return await runReclaim(Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined)) as ReclaimRunOptions);
}

/** Trash `row` with every reason it carries acknowledged, and report the request's summary and the run. */
async function trashOne(row: Row, options: RunOverrides = {}, acknowledged = row.reasons ?? ["unverified"]) {
  queue(ledgerRow(row), acknowledged);
  const result = await run(options);
  expect(result.error).toBeNull();
  return { summary: result.requests.at(-1)!, result };
}

interface AuditLine {
  phase: string;
  outcome?: string;
  reason?: string | null;
  location?: string;
  setAside?: string | null;
  error?: string | null;
  [key: string]: unknown;
}

function audit(): AuditLine[] {
  const path = actionAuditPath(sb.seorak);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as AuditLine);
}

function journal(): Array<{ open?: string; close?: string }> {
  const path = actionRemaindersPath(sb.seorak);
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

/** Where this run stages its `n`th item, and the staged item's own path. */
function staged(result: ReclaimRunResult, folder: string, path: string, n = 1): { stage: string; item: string } {
  const stage = join(folder, `${TRASH_STAGE_PREFIX}${result.runId}-${n}`);
  return { stage, item: join(stage, basename(path)) };
}

const nothingDone = () => {
  expect(spawned).toEqual([]);
  expect(audit().some((line) => line.phase === "before")).toBe(false);
  expect(journal()).toEqual([]);
};

// ---------------------------------------------------------------------------

describe("the late FIFO writer the gitdir tests start", () => {
  /** Start the writer and resolve with how it ended and how long it took; one still running at 10 s is killed here. */
  const ended = (args: string[]) =>
    new Promise<{ signal: NodeJS.Signals | null; code: number | null; ms: number }>((done) => {
      const started = Date.now();
      const writer = spawn(process.execPath, [LATE_FIFO_WRITER, ...args], { stdio: "ignore" });
      const stop = setTimeout(() => writer.kill("SIGKILL"), 10_000);
      writer.on("exit", (code, signal) => {
        clearTimeout(stop);
        done({ code, signal, ms: Date.now() - started });
      });
    });

  it("kills itself at its limit while its open of a FIFO no one reads still waits, and creates nothing where no FIFO is", async () => {
    const fifo = join(sb.root, "unread.fifo");
    execFileSync("/usr/bin/mkfifo", ["-m", "600", fifo]);
    const blocked = await ended([fifo, "50", "800"]);
    expect(blocked.signal).toBe("SIGKILL");
    expect(blocked.ms).toBeLessThan(5_000);
    const missing = join(sb.root, "no-fifo-here");
    expect(await ended([missing, "50", "5000"])).toMatchObject({ code: 0, signal: null });
    expect(existsSync(missing)).toBe(false);
  });
});

describe("the trash tool", () => {
  it("pins its bounds: one item's trash takes no longer than its clean's git and removal", () => {
    expect(TRASH_TOOL).toBe("/usr/bin/trash");
    expect(TRASH_TIMEOUT_MS).toBe(30_000);
    expect(TRASH_TIMEOUT_MS).toBeLessThanOrEqual(GIT_EVIDENCE_TIMEOUT_MS + PATH_ITEM_WALK_LIMITS.wallMs);
    expect(TRASH_STAGE_PREFIX).toBe(".seorak-trash-");
  });

  it("gives the tool its time bound, and never more", async () => {
    await trashOne(deps());
    await trashOne(build(), { trashTool: { file: tool("move"), ownerUid: UID, timeoutMs: 60_000 } });
    expect(bounds).toEqual([TRASH_TIMEOUT_MS, TRASH_TIMEOUT_MS]);
  });

  it("never starts anything for a trash request when trashTool is explicitly null", async () => {
    const row = deps();
    const { summary } = await trashOne(row, { trashTool: null });
    expect(summary).toMatchObject({ outcome: "skipped", reason: "not_built", trashed: 0 });
    expect(readdirSync(row.path)).toEqual(["pkg"]);
    nothingDone();
  });

  it("defaults on darwin to TRASH_TOOL owned by root without spawning real /usr/bin/trash", async () => {
    expect(TRASH_TOOL).toBe("/usr/bin/trash");

    // Non-root owner on the default tool refuses `trash_unavailable` (not `not_built`), with zero spawns.
    // `dryRun: true` guarantees no spawn can happen even under a mutant that weakens the owner check.
    const row = deps();
    queue(ledgerRow(row), row.reasons!);
    const untrustedIo = sandboxIo((at) => (at === TRASH_TOOL ? { uid: 1 } : null));
    const untrusted = await run({ dryRun: true, trashTool: undefined, io: untrustedIo });
    expect(untrusted.error).toBeNull();
    expect(untrusted.requests[0]).toMatchObject({ outcome: "skipped", reason: "trash_unavailable", trashed: 0 });
    expect(readdirSync(row.path)).toEqual(["pkg"]);
    nothingDone();

    // Linux with trashTool omitted stays `not_built`, with zero spawns.
    const linux = await run({ dryRun: true, platform: "linux", trashTool: undefined });
    expect(linux.error).toBeNull();
    expect(linux.requests[0]).toMatchObject({ outcome: "skipped", reason: "not_built", trashed: 0 });
    nothingDone();
  });

  it.runIf(process.platform === "darwin" && existsSync(TRASH_TOOL))(
    "trusts the macOS default TRASH_TOOL in a dry run when trashTool is omitted, without spawning it",
    async () => {
      const row = deps();
      queue(ledgerRow(row), row.reasons!);
      const dry = await run({ dryRun: true, trashTool: undefined });
      expect(dry.error).toBeNull();
      expect(dry.requests[0]).toMatchObject({ outcome: "done", trashed: 0, skipped: {}, wouldAct: { items: 1 } });
      nothingDone();
    },
  );

  it("allows XPC_SERVICE_NAME for app.seorak.actions while still refusing app.seorak.collector", async () => {
    const asDaemon = await run({ env: { XPC_SERVICE_NAME: LAUNCHD_LABEL } });
    expect(asDaemon.refused).toBe("daemon");
    const asActions = await run({ env: { XPC_SERVICE_NAME: ACTIONS_LAUNCHD_LABEL } });
    expect(asActions.refused).toBeNull();
    expect(asActions.error).toBeNull();
  });

  it("does nothing for a trash request on linux, which has no trash tool", async () => {
    const row = deps();
    const { summary } = await trashOne(row, { platform: "linux" });
    expect(summary).toMatchObject({ outcome: "skipped", reason: "not_built" });
    expect(readdirSync(row.path)).toEqual(["pkg"]);
    nothingDone();
  });

  it("trusts a tool only as a regular file of its owner, executable, below folders no one else may change, and writable by no one else", () => {
    // The base: the folders above the sandbox are root's, 0755. Each case below changes one thing from it.
    const io = sandboxIo();
    const good = tool("move");
    expect(trustedTrashTool(good, UID, io)).toBe(true);
    expect(trustedTrashTool(good, UID + 1, io)).toBe(false);
    expect(trustedTrashTool(join(sb.root, "absent"), UID, io)).toBe(false);
    expect(trustedTrashTool(sb.root, UID, io)).toBe(false);
    const link = join(sb.root, "link-to-tool");
    symlinkSync(good, link);
    expect(trustedTrashTool(link, UID, io)).toBe(false);
    for (const [mode, trusted] of [
      [0o755, true],
      [0o700, true],
      [0o775, false],
      [0o757, false],
      [0o644, false],
    ] as const) {
      chmodSync(good, mode);
      expect(trustedTrashTool(good, UID, io), mode.toString(8)).toBe(trusted);
    }
    chmodSync(good, 0o755);
    // Only an absolute path as the file system spells it.
    expect(trustedTrashTool(basename(good), UID, io)).toBe(false);
    expect(trustedTrashTool(`${sb.root}/./${basename(good)}`, UID, io)).toBe(false);
    expect(trustedTrashTool(`${good}/`, UID, io)).toBe(false);
    // Another case of its name: the same file on a volume that ignores case, but not its spelling.
    const otherCase = join(sb.root, basename(good).toUpperCase());
    if (existsSync(otherCase)) expect(trustedTrashTool(otherCase, UID, io)).toBe(false);
    // A folder above it that another user owns: the sandbox, or a folder above the sandbox.
    expect(trustedTrashTool(good, UID, sandboxIo((at) => (at === sb.root ? { uid: UID + 1 } : null)))).toBe(false);
    expect(trustedTrashTool(good, UID, sandboxIo((at) => (at === dirname(sb.root) ? { uid: UID + 1 } : null)))).toBe(false);
    // A folder above the sandbox that others may write, sticky or not: the rule is the same above it.
    for (const mode of [0o040775, 0o040777, 0o041777]) {
      const shared = sandboxIo((at) => (at === dirname(sb.root) ? { mode } : null));
      expect(trustedTrashTool(good, UID, shared), mode.toString(8)).toBe(false);
    }
    // A folder above it that others may write.
    const shared = join(sb.root, "shared");
    mkdirSync(shared, { mode: 0o755 });
    const inside = join(shared, "trash");
    writeFileSync(inside, "#!/bin/sh\n");
    chmodSync(inside, 0o755);
    expect(trustedTrashTool(inside, UID, io)).toBe(true);
    for (const mode of [0o775, 0o777, 0o1777]) {
      chmodSync(shared, mode);
      expect(trustedTrashTool(inside, UID, io), mode.toString(8)).toBe(false);
    }
    chmodSync(shared, 0o755);
    // A link among the folders above it.
    symlinkSync(shared, join(sb.root, "shared-link"));
    expect(trustedTrashTool(join(sb.root, "shared-link", "trash"), UID, io)).toBe(false);
  });

  it("asks the run's own reads whether the tool is trusted", async () => {
    const row = deps();
    const strange = sandboxIo((at) => (at === dirname(sb.root) ? { uid: UID + 1 } : null));
    expect((await trashOne(row, { io: strange })).summary).toMatchObject({ outcome: "skipped", reason: "trash_unavailable" });
    expect(readdirSync(row.path)).toEqual(["pkg"]);
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 1 });
  });

  it("guards the tests by the system tool's device and inode, whatever the spelling", () => {
    expect(guard.isSystemTrash(tool("move"))).toBe(false);
    if (!existsSync(TRASH_TOOL)) return;
    for (const spelling of [TRASH_TOOL, "/usr/bin/../bin/trash", "//usr/bin/trash", "/usr/bin/./trash"]) expect(guard.isSystemTrash(spelling), spelling).toBe(true);
    const link = join(sb.root, "system-trash-link");
    symlinkSync(TRASH_TOOL, link);
    expect(guard.isSystemTrash(link)).toBe(true);
  });

  it.runIf(process.platform === "darwin" && existsSync(TRASH_TOOL))("trusts the system's tool by its lstat alone, owned by root", () => {
    expect(trustedTrashTool(TRASH_TOOL, 0)).toBe(true);
    expect(trustedTrashTool(TRASH_TOOL, UID)).toBe(false);
    // Another case of its name reaches the same file on a volume that ignores case, and is refused.
    for (const spelling of ["/usr/bin/Trash", "/USR/BIN/TRASH", "/Usr/bin/trash"]) {
      if (existsSync(spelling)) expect(trustedTrashTool(spelling, 0), spelling).toBe(false);
    }
    expect(spawned).toEqual([]);
  });

  it("skips every trash request when the tool is not trusted, and looks at it once per run", async () => {
    const row = deps();
    const file = tool("move");
    chmodSync(file, 0o777);
    const { summary } = await trashOne(row, { trashTool: { file, ownerUid: UID } });
    expect(summary).toMatchObject({ outcome: "skipped", reason: "trash_unavailable" });
    expect(readdirSync(row.path)).toEqual(["pkg"]);
    nothingDone();
    // Trusted when the run starts, the tool is not looked at again: a change during the run does not reach it.
    chmodSync(file, 0o755);
    const second = build();
    queue(ledgerRow(deps()), ["not_reproducible"]);
    queue(ledgerRow(second), ["dirty"]);
    writeFileSync(file, readFileSync(file, "utf8").replace("exit 0", `/bin/chmod 0777 '${file}'\nexit 0`));
    const result = await run({ trashTool: { file, ownerUid: UID } });
    expect(result.requests.map((request) => request.trashed)).toEqual([1, 1]);
  });
});

describe("what it trashes", () => {
  const kinds: Array<[string, () => Row, () => string]> = [
    ["a dependency folder", () => deps(), () => repo],
    ["a build folder", () => build(), () => repo],
    ["a catalog cache, staged beside itself", () => cache(), () => join(sb.home, ".m2")],
    ["an agent's project folder, staged beside itself", () => agentData(), () => join(sb.home, ".claude", "projects")],
    ["a standalone repository, its own .git with it", () => worktree(), () => repo],
  ];
  for (const [what, make, folderOf] of kinds) {
    it(`trashes ${what} by its absolute staged path, with its audit lines and journal`, async () => {
      // A history that holds none of the sessions a project folder names: none of them is live.
      openLocalHistory(sb.seorak).close();
      const row = make();
      const folder = folderOf();
      const { summary, result } = await trashOne(row);
      const { stage, item } = staged(result, folder, row.path);
      expect(spawned).toEqual([{ file: join(sb.root, "trash-move"), args: ["-s", item] }]);
      expect(readFileSync(toolLog(), "utf8")).toBe(`-s\n${item}\n`);
      expect(existsSync(row.path)).toBe(false);
      expect(existsSync(stage)).toBe(false);
      expect(readdirSync(trashFolder())).toEqual([basename(row.path)]);
      expect(summary).toMatchObject({ outcome: "done", reason: null, removed: 0, partial: 0, trashed: 1, bytesFreed: 0, skipped: {} });
      expect(summary.bytesTrashed).toBeGreaterThan(0);
      const lines = audit();
      expect(lines.map((line) => `${line.phase}:${line.outcome ?? ""}`)).toEqual(["before:", "after:trashed", "request:done"]);
      expect(lines[0]).toMatchObject({ location: row.path, setAside: item, action: "trash", kind: row.kind, privateBytes: summary.bytesTrashed, ledgerPrivateBytes: 1_000 });
      expect(lines[1]).toEqual({
        v: 1,
        phase: "after",
        requestRef: summary.requestRef,
        location: row.path,
        outcome: "trashed",
        reason: null,
        setAside: null,
        bytesFreed: 0,
        bytesTrashed: summary.bytesTrashed,
        error: null,
        at: expect.any(String),
        runId: result.runId,
      });
      expect(lines[2]).toMatchObject({ trashed: 1, bytesTrashed: summary.bytesTrashed, bytesFreed: 0 });
      expect(journal()).toEqual([{ open: stage }, { close: stage }]);
    });
  }

  it("stages into a fresh folder only this run can enter, and keeps the item's own name", async () => {
    const row = deps();
    const { result } = await trashOne(row, { trashTool: { file: tool("fail"), ownerUid: UID } });
    const stats = statSync(staged(result, repo, row.path).stage);
    expect({ mode: stats.mode & 0o7777, uid: stats.uid, names: readdirSync(staged(result, repo, row.path).stage) }).toEqual({
      mode: 0o700,
      uid: UID,
      names: ["node_modules"],
    });
  });

  it("never acts on anything inside a stranded stage or set-aside folder, which a later scan may list as a row", async () => {
    for (const folder of [".seorak-trash-r-2", ".seorak-reclaim-r-4/react"]) {
      const row = deps(fill(join(repo, folder, "node_modules")));
      expect((await trashOne(row)).summary).toMatchObject({ trashed: 0, skipped: { outside_roots: 1 } });
      expect(readdirSync(row.path)).toEqual(["pkg"]);
    }
    expect(spawned).toEqual([]);
  });

  it("never stages an item that is itself a stage or set-aside folder", async () => {
    for (const name of [".seorak-trash-0123456789abcdef-1", ".seorak-reclaim-0123456789abcdef-1"]) {
      const row = agentData(fill(join(sb.home, ".claude", "projects", name), ["kept/item.txt"]));
      const { summary } = await trashOne(row);
      expect(summary, name).toMatchObject({ trashed: 0, skipped: { set_aside_failed: 1 } });
      expect(readdirSync(row.path), name).toEqual(["kept"]);
    }
    expect(spawned).toEqual([]);
  });

  it("trashes a standalone repository holding a nested repository, and refuses one holding a registered checkout", async () => {
    const path = standalone();
    const nested = join(path, "vendor", "lib");
    mkdirSync(nested, { recursive: true, mode: 0o755 });
    git(nested, "init", "-q", "-b", "main");
    age(path, 8 * DAY_MS);
    expect((await trashOne(worktree(path))).summary).toMatchObject({ trashed: 1, skipped: {} });

    const other = standalone("other");
    const registered = join(other, "inner");
    mkdirSync(registered, { mode: 0o755 });
    age(other, 8 * DAY_MS);
    const { summary } = await trashOne(worktree(other), { registeredCheckouts: [repo, registered] });
    expect(summary).toMatchObject({ trashed: 0, skipped: { protected: 1 } });
    expect(existsSync(join(other, ".git"))).toBe(true);
  });

  describe("a standalone repository's linked worktrees", () => {
    /** The admin folder git keeps for linked worktree `name` of the repository whose git folder is `gitFolder`. */
    const admin = (gitFolder: string, name: string) => join(gitFolder, "worktrees", name);
    /** Whether `binary` can write a relative gitdir (git 2.48 and later). */
    const writesRelative = (binary: string) => {
      const [major = 0, minor = 0] = (execFileSync(binary, ["--version"], { encoding: "utf8" }).match(/(\d+)\.(\d+)/) ?? []).slice(1).map(Number);
      return major > 2 || (major === 2 && minor >= 48);
    };

    it.each(GITS)("refuses one serving a linked worktree outside it, by %s's absolute or relative gitdir, and the worktree keeps working", async (binary) => {
      for (const relativePaths of writesRelative(binary) ? [false, true] : [false]) {
        const name = `wt-${relativePaths ? "rel" : "abs"}`;
        const path = standalone(name);
        const outside = join(sb.home, "dev", `${name}-feature`);
        gitWith(binary, path, "-c", `worktree.useRelativePaths=${relativePaths}`, "worktree", "add", "-q", "-b", "feature", outside);
        const gitdir = readFileSync(join(admin(join(path, ".git"), basename(outside)), "gitdir"), "utf8").trim();
        expect(gitdir.startsWith("/"), gitdir).toBe(!relativePaths);
        const { summary } = await trashOne(worktree(path));
        expect(summary, name).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
        expect(readdirSync(path)).toContain(".git");
        gitWith(binary, outside, "status", "--short");
      }
    });

    it.each(GITS)("trashes one whose linked worktrees all live inside it, by %s's absolute or relative gitdir", async (binary) => {
      for (const relativePaths of writesRelative(binary) ? [false, true] : [false]) {
        const path = standalone(`wt-in-${relativePaths ? "rel" : "abs"}`);
        gitWith(binary, path, "-c", `worktree.useRelativePaths=${relativePaths}`, "worktree", "add", "-q", "-b", "inner", join(path, "inner"));
        age(path, 8 * DAY_MS);
        expect((await trashOne(worktree(path))).summary).toMatchObject({ trashed: 1, skipped: {} });
      }
    });

    it("resolves a relative gitdir against its own admin folder, and compares the path exactly", async () => {
      // The same two repositories, their gitdirs rewritten as paths relative to their admin folders.
      const inside = standalone("wt-hand-in");
      git(inside, "worktree", "add", "-q", "-b", "inner", join(inside, "inner"));
      writeFileSync(join(admin(join(inside, ".git"), "inner"), "gitdir"), `${relative(admin(join(inside, ".git"), "inner"), join(inside, "inner", ".git"))}\n`);
      age(inside, 8 * DAY_MS);
      expect((await trashOne(worktree(inside))).summary).toMatchObject({ trashed: 1 });

      const holder = standalone("wt-hand-out");
      const outside = join(sb.home, "dev", "wt-hand-out-feature");
      git(holder, "worktree", "add", "-q", "-b", "feature", outside);
      const own = admin(join(holder, ".git"), basename(outside));
      writeFileSync(join(own, "gitdir"), `${relative(own, join(outside, ".git"))}\n`);
      expect((await trashOne(worktree(holder))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
      // A path spelled in another case is another path here, and refuses.
      writeFileSync(join(own, "gitdir"), `${join(holder.toUpperCase(), "feature", ".git")}\n`);
      expect((await trashOne(worktree(holder))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
    });

    it.each(GITS)("refuses one holding a bare repository that serves a linked worktree outside it, by %s, and trashes one whose bare repository's worktrees live inside it", async (binary) => {
      const tag = basename(dirname(dirname(binary)));
      const holder = standalone(`bare-out-${tag}`);
      const bare = join(holder, "store.git");
      gitWith(binary, holder, "clone", "-q", "--bare", "--no-hardlinks", holder, bare);
      const outside = join(sb.home, "dev", `bare-out-${tag}-feature`);
      gitWith(binary, bare, "worktree", "add", "-q", "-b", "feature", outside);
      expect(existsSync(join(admin(bare, basename(outside)), "gitdir"))).toBe(true);
      age(holder, 8 * DAY_MS);
      expect((await trashOne(worktree(holder))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
      gitWith(binary, outside, "status", "--short");

      const inside = standalone(`bare-in-${tag}`);
      const store = join(inside, "store.git");
      gitWith(binary, inside, "clone", "-q", "--bare", "--no-hardlinks", inside, store);
      gitWith(binary, store, "worktree", "add", "-q", "-b", "inner", join(inside, "inner"));
      age(inside, 8 * DAY_MS);
      expect((await trashOne(worktree(inside))).summary).toMatchObject({ trashed: 1, skipped: {} });
    });

    it.each(GITS)("refuses one whose submodule's module folder serves a linked worktree outside it, by %s, even when that folder is not shaped like a repository", async (binary) => {
      const tag = basename(dirname(dirname(binary)));
      const lib = join(sb.home, "dev", `lib-${tag}`);
      mkdirSync(lib, { recursive: true, mode: 0o755 });
      gitWith(binary, lib, "init", "-q", "-b", "main");
      writeFileSync(join(lib, "a.txt"), "a\n");
      gitWith(binary, lib, "add", "-A");
      gitWith(binary, lib, "commit", "-q", "-m", "lib");
      const holder = standalone(`sub-${tag}`);
      gitWith(binary, holder, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "vendor/lib");
      gitWith(binary, holder, "commit", "-q", "-m", "submodule");
      // The module is named for its path, so its folder sits two levels below `.git/modules`.
      const module = join(holder, ".git", "modules", "vendor", "lib");
      age(holder, 8 * DAY_MS);
      expect((await trashOne(worktree(holder))).summary, "a module with no linked worktree").toMatchObject({ trashed: 1, skipped: {} });

      const served = standalone(`sub-out-${tag}`);
      gitWith(binary, served, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "vendor/lib");
      gitWith(binary, served, "commit", "-q", "-m", "submodule");
      const outside = join(sb.home, "dev", `sub-out-${tag}-feature`);
      gitWith(binary, join(served, "vendor", "lib"), "worktree", "add", "-q", "-b", "feature", outside);
      const served_module = join(served, ".git", "modules", "vendor", "lib");
      expect(existsSync(join(admin(served_module, basename(outside)), "gitdir"))).toBe(true);
      age(served, 8 * DAY_MS);
      expect((await trashOne(worktree(served))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
      gitWith(binary, outside, "status", "--short");
      // Not shaped like a repository, and `modules` spelled in another case: still read.
      renameSync(join(served_module, "objects"), join(served_module, "objects-aside"));
      renameSync(join(served, ".git", "modules"), join(served, ".git", "Modules"));
      age(served, 8 * DAY_MS);
      expect((await trashOne(worktree(served))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
      expect(existsSync(module)).toBe(false);
    });

    it("opens a gitdir so that a FIFO, or a link, in its place never blocks the run and refuses the item", async () => {
      /**
       * A writer that opens `fifo` only after 20 s: a wrong open waits that long and fails the test, never hangs it.
       * It kills itself at 25 s, so it never outlives a test that could not stop it by more than that.
       */
      const rescue = (fifo: string) => {
        const writer = spawn(process.execPath, [LATE_FIFO_WRITER, fifo, "20000", "25000"], { stdio: "ignore" });
        return () => writer.kill("SIGKILL");
      };
      const timed = async (row: Row, options: RunOverrides = {}) => {
        const started = Date.now();
        const { summary } = await trashOne(row, options);
        return { summary, ms: Date.now() - started };
      };
      const fifoAt = (at: string) => execFileSync("/usr/bin/mkfifo", ["-m", "600", at]);
      const path = standalone("wt-fifo");
      git(path, "worktree", "add", "-q", "-b", "inner", join(path, "inner"));
      const gitdir = join(admin(join(path, ".git"), "inner"), "gitdir");
      const saved = readFileSync(gitdir, "utf8");
      const releases: Array<() => void> = [];
      try {
        // A FIFO at rest, and a link to one outside the item.
        unlinkSync(gitdir);
        fifoAt(gitdir);
        releases.push(rescue(gitdir));
        age(path, 8 * DAY_MS);
        let outcome = await timed(worktree(path));
        expect(outcome.summary, "a FIFO").toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
        expect(outcome.ms, "a FIFO").toBeLessThan(5_000);
        unlinkSync(gitdir);
        const away = join(sb.root, "away.fifo");
        fifoAt(away);
        releases.push(rescue(away));
        symlinkSync(away, gitdir);
        age(path, 8 * DAY_MS);
        outcome = await timed(worktree(path));
        expect(outcome.summary, "a link to a FIFO").toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
        expect(outcome.ms, "a link to a FIFO").toBeLessThan(5_000);

        // A regular file when it is read, then a FIFO, or a link to a file naming a path inside, when it is opened.
        unlinkSync(gitdir);
        writeFileSync(gitdir, saved);
        age(path, 8 * DAY_MS);
        const swapped = (to: () => void) =>
          sandboxIo((at) => {
            if (at === gitdir) to();
            return null;
          });
        outcome = await timed(worktree(path), {
          io: swapped(() => {
            unlinkSync(gitdir);
            fifoAt(gitdir);
            releases.push(rescue(gitdir));
          }),
        });
        expect(outcome.summary, "a FIFO once read").toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
        expect(outcome.ms, "a FIFO once read").toBeLessThan(5_000);
        // A FIFO once read, holding a path inside the item that a writer put there and left: never read.
        unlinkSync(gitdir);
        writeFileSync(gitdir, saved);
        age(path, 8 * DAY_MS);
        const held: number[] = [];
        try {
          outcome = await timed(worktree(path), {
            io: swapped(() => {
              unlinkSync(gitdir);
              fifoAt(gitdir);
              held.push(openSync(gitdir, constants.O_RDONLY | constants.O_NONBLOCK));
              execFileSync("/usr/bin/tee", [gitdir], { input: saved, stdio: ["pipe", "ignore", "ignore"] });
              releases.push(rescue(gitdir));
            }),
          });
        } finally {
          for (const fd of held) closeSync(fd);
        }
        expect(held).toHaveLength(1);
        expect(outcome.summary, "a FIFO holding a path").toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
        expect(outcome.ms, "a FIFO holding a path").toBeLessThan(5_000);
        unlinkSync(gitdir);
        writeFileSync(gitdir, saved);
        const named = join(sb.root, "named-gitdir");
        writeFileSync(named, saved);
        age(path, 8 * DAY_MS);
        outcome = await timed(worktree(path), {
          io: swapped(() => {
            unlinkSync(gitdir);
            symlinkSync(named, gitdir);
          }),
        });
        expect(outcome.summary, "a link once read").toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
      } finally {
        for (const release of releases) release();
      }
      // The control: the same repository, its gitdir a plain file again, trashes.
      rmSync(gitdir, { force: true });
      writeFileSync(gitdir, saved);
      age(path, 8 * DAY_MS);
      expect((await trashOne(worktree(path))).summary).toMatchObject({ trashed: 1, skipped: {} });
    });

    it("refuses one whose gitdir holds a NUL byte, which git reads only up to, so the outside worktree it names still works", async () => {
      const path = standalone("wt-nul");
      const outside = join(sb.home, "dev", "nul-outside");
      git(path, "worktree", "add", "-q", "-b", "outside", outside);
      const gitdir = join(admin(join(path, ".git"), "nul-outside"), "gitdir");
      const named = readFileSync(gitdir, "utf8").trimEnd();
      // Past the NUL, a path that leads back inside the item: read whole, the text resolves inside.
      writeFileSync(gitdir, `${named}\0/${"../".repeat(64)}${path.slice(1)}/inner/.git\n`);
      age(path, 8 * DAY_MS);
      expect((await trashOne(worktree(path))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
      expect(existsSync(join(path, ".git", "worktrees", "nul-outside"))).toBe(true);
      git(outside, "status", "--short");
    });

    it("refuses one whose gitdir grows past one path's worth between its check and its read", async () => {
      const path = standalone("wt-grow");
      git(path, "worktree", "add", "-q", "-b", "inner", join(path, "inner"));
      const gitdir = join(admin(join(path, ".git"), "inner"), "gitdir");
      const named = readFileSync(gitdir, "utf8").trimEnd();
      // Grown to more than the 4,096 bytes a gitdir is read to, its first 4,097 still a path inside the item:
      // only the read's own bound refuses it.
      beforeOpen.name = "gitdir";
      beforeOpen.run = (file) => writeFileSync(file, `${named}/${"a".repeat(4_096)}\n`);
      age(path, 8 * DAY_MS);
      expect((await trashOne(worktree(path))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
      expect(beforeOpen.run).toBeNull();
      // The same worktree, its gitdir as git wrote it: nothing outside depends on the item.
      writeFileSync(gitdir, `${named}\n`);
      age(path, 8 * DAY_MS);
      expect((await trashOne(worktree(path))).summary).toMatchObject({ trashed: 1, skipped: {} });
    });

    it("refuses one whose linked worktree's gitdir cannot be read, or that a nested repository serves outside it", async () => {
      const path = standalone("wt-unread");
      git(path, "worktree", "add", "-q", "-b", "inner", join(path, "inner"));
      const gitdir = join(admin(join(path, ".git"), "inner"), "gitdir");
      chmodSync(gitdir, 0o000);
      expect((await trashOne(worktree(path))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
      chmodSync(gitdir, 0o644);
      unlinkSync(gitdir);
      expect((await trashOne(worktree(path))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
      writeFileSync(gitdir, "\n");
      expect((await trashOne(worktree(path))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
      // The worktrees folder itself cannot be listed, or is not a folder.
      const worktrees = join(path, ".git", "worktrees");
      chmodSync(worktrees, 0o000);
      expect((await trashOne(worktree(path))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
      chmodSync(worktrees, 0o755);
      rmSync(worktrees, { recursive: true });
      writeFileSync(worktrees, "");
      expect((await trashOne(worktree(path))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });

      const holder = standalone("wt-nested");
      const nested = join(holder, "vendor", "lib");
      mkdirSync(nested, { recursive: true, mode: 0o755 });
      git(nested, "init", "-q", "-b", "main");
      writeFileSync(join(nested, "a.txt"), "a\n");
      git(nested, "add", "-A");
      git(nested, "commit", "-q", "-m", "lib");
      git(nested, "worktree", "add", "-q", "-b", "feature", join(sb.home, "dev", "lib-feature"));
      age(holder, 8 * DAY_MS);
      expect((await trashOne(worktree(holder))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
    });
  });

  it("refuses a checkout inside any item that is not a repository's own row", async () => {
    const dist = fill(join(repo, "dist"), [".git/HEAD", "main.js"]);
    expect((await trashOne(build(dist))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
    const modules = fill(join(repo, "node_modules"), ["mirror/HEAD", "mirror/objects/", "pkg/index.js"]);
    expect((await trashOne(deps(modules))).summary).toMatchObject({ trashed: 0, skipped: { checkout_inside: 1 } });
    expect(spawned).toEqual([]);
  });

  it.runIf(process.platform === "darwin")("refuses whole an item holding a link into a folder the privacy guard keeps", async () => {
    const dist = fill(join(repo, "dist"), ["main.js"]);
    symlinkSync(join(sb.home, "Documents", "notes"), join(dist, "notes"));
    age(dist, 8 * DAY_MS);
    expect((await trashOne(build(dist))).summary).toMatchObject({ trashed: 0, skipped: { protected: 1 } });
    expect(readdirSync(dist).sort()).toEqual(["main.js", "notes"]);
    nothingDone();
  });

  it("refuses whole an item holding a credential-named file or a protected path, and lets a dependency folder's own go with it", async () => {
    const dist = fill(join(repo, "dist"), ["main.js", "config/.env.production"]);
    expect((await trashOne(build(dist))).summary).toMatchObject({ trashed: 0, skipped: { holds_credentials: 1 } });
    expect(readdirSync(join(dist, "config"))).toEqual([".env.production"]);
    openLocalHistory(sb.seorak).close();
    const project = fill(join(sb.home, ".claude", "projects", "-Users-dev-kept"), ["session-a.jsonl", "memory/notes.md"]);
    expect((await trashOne(agentData(project))).summary).toMatchObject({ trashed: 0, skipped: { protected: 1 } });
    expect(readdirSync(project).sort()).toEqual(["memory", "session-a.jsonl"]);
    const store = fill(join(repo, "node_modules"), ["pkg/.env.example", "pkg/index.js"]);
    expect((await trashOne(deps(store))).summary).toMatchObject({ trashed: 1 });
  });
});

describe("a dry run", () => {
  it("checks an item as a run would, trusting the tool the same, and stops before staging it: no tool runs, nothing is written", async () => {
    const row = deps();
    queue(ledgerRow(row), row.reasons!);
    const before = readdirSync(row.path);
    const dry = await run({ dryRun: true });
    expect(dry).toMatchObject({ refused: null, error: null, dryRun: true });
    expect(dry.requests).toEqual([expect.objectContaining({ outcome: "done", trashed: 0, bytesTrashed: 0, skipped: {}, wouldAct: { items: 1, bytes: expect.any(Number) } })]);
    expect(dry.requests[0]!.wouldAct!.bytes).toBeGreaterThan(0);
    nothingDone();
    expect(existsSync(toolLog())).toBe(false);
    expect(readdirSync(row.path)).toEqual(before);
    expect(readdirSync(repo).filter((name) => name.startsWith(TRASH_STAGE_PREFIX))).toEqual([]);
    expect(readdirSync(actionInboxDirectory(sb.seorak))).toHaveLength(1);
    for (const written of [actionAuditPath(sb.seorak), actionRemaindersPath(sb.seorak), actionRunnerLockPath(sb.seorak), actionTakenDirectory(sb.seorak)]) {
      expect(existsSync(written)).toBe(false);
    }
    // A tool the run may not trust is refused in a dry run as in a run.
    const loose = tool("move");
    chmodSync(loose, 0o777);
    expect((await run({ dryRun: true, trashTool: { file: loose, ownerUid: UID } })).requests[0]).toMatchObject({ outcome: "skipped", reason: "trash_unavailable" });
    expect((await run({ dryRun: true, trashTool: null })).requests[0]).toMatchObject({ outcome: "skipped", reason: "not_built" });

    const real = await run();
    expect(real.requests).toEqual([expect.objectContaining({ outcome: "done", trashed: 1 })]);
    expect(existsSync(row.path)).toBe(false);
  });
});

describe("what the request must still say", () => {
  it("builds nothing for a row whose fresh reasons say it is synced or holds credentials", async () => {
    for (const reason of ["synced", "holds_credentials"] as const) {
      const row = { ...deps(), reasons: [reason] };
      const { summary } = await trashOne(row);
      expect(summary, reason).toMatchObject({ outcome: "skipped", reason: "not_built" });
      expect(existsSync(row.path)).toBe(true);
    }
    nothingDone();
  });

  it("refuses a request that does not acknowledge exactly the fresh reasons", async () => {
    const row = { ...build(), reasons: ["dirty", "recently_active"] as ResourceNeedsReviewReason[] };
    expect((await trashOne(row, {}, ["dirty"])).summary).toMatchObject({ outcome: "skipped", reason: "unacknowledged" });
    expect((await trashOne(row, {}, ["dirty", "recently_active", "unverified"])).summary).toMatchObject({ reason: "unacknowledged" });
    nothingDone();
  });

  it("refuses a request when the fresh classification offers another fix, or calls the row safe", async () => {
    const row = deps();
    const cleanNow: ResourceClassifier = (record, at) => ({ ...review(record, at), fix: "clean" });
    expect((await trashOne(row, { classifier: cleanNow })).summary).toMatchObject({ reason: "not_offered" });
    const safeNow: ResourceClassifier = (record, at) => ({ ...review(record, at), state: "safe", reasons: ["restores_from_lockfile"], fix: "clean" });
    expect((await trashOne(row, { classifier: safeNow })).summary).toMatchObject({ reason: "state_changed" });
    nothingDone();
  });

  it("builds nothing for a kind it does not serve", async () => {
    const path = fill(join(sb.tmp, "seorak-left"));
    const { summary } = await trashOne({ kind: "temp_dir", tool: "unknown", path, root: sb.tmp, pattern: "seorak-*" });
    expect(summary).toMatchObject({ outcome: "skipped", reason: "not_built" });
    nothingDone();
  });

  it("trashes a change inside the quiet window only when the developer acknowledged it as recent", async () => {
    const path = fill(join(repo, "node_modules"), ["pkg/index.js"]);
    age(join(path, "pkg", "index.js"), 60 * 60_000);
    expect((await trashOne(deps(path))).summary).toMatchObject({ trashed: 0, skipped: { recently_active: 1 } });
    const acknowledged = { ...deps(path), reasons: ["not_reproducible", "recently_active"] as ResourceNeedsReviewReason[] };
    expect((await trashOne(acknowledged)).summary).toMatchObject({ trashed: 1 });
  });

  it("holds a catalog cache to the classifier's one-day window, its kind having none of its own", async () => {
    const row = cache();
    const jar = join(row.path, "org", "lib", "1.0", "lib.jar");
    age(jar, 12 * 60 * 60_000);
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 0, skipped: { recently_active: 1 } });
    age(jar, 25 * 60 * 60_000);
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 1, skipped: {} });
  });

  it("refuses agent data below a literal root its pattern names, as not where it may be staged", async () => {
    const path = fill(join(sb.home, ".codex", "sessions", "2026"), ["12/09/rollout-a.jsonl"]);
    const row: Row = { kind: "agent_data", tool: "codex", path, root: dirname(path), pattern: "~/.codex/sessions", scope: "machine", reasons: ["owner_unknown"] };
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 0, skipped: { outside_roots: 1 } });
    expect(readdirSync(path)).toEqual(["12"]);
    expect(spawned).toEqual([]);
  });

  it("keeps a 30 s window when the developer acknowledged the item as recent: a change that new means something writes there now", async () => {
    openLocalHistory(sb.seorak).close();
    expect(ACKNOWLEDGED_QUIET_MS).toBe(IDLE_THRESHOLD_MS);
    expect(ACKNOWLEDGED_QUIET_MS).toBe(30_000);
    // A Claude Code project folder with a transcript written 1 s ago, then 31 s ago.
    const folder = fill(join(sb.home, ".claude", "projects", "-Users-dev-gone"), ["session-a.jsonl"]);
    const transcript = join(folder, "session-a.jsonl");
    const project = { ...agentData(folder), reasons: ["owner_unknown", "recently_active"] as ResourceNeedsReviewReason[] };
    age(transcript, 1_000);
    expect((await trashOne(project)).summary).toMatchObject({ trashed: 0, skipped: { recently_active: 1 } });
    expect(existsSync(transcript)).toBe(true);
    age(transcript, 31_000);
    expect((await trashOne(project)).summary).toMatchObject({ trashed: 1, skipped: {} });
    expect(readdirSync(trashFolder())).toContain("-Users-dev-gone");
    // A dependency folder: a file changed 29 s ago is refused, 31 s ago goes.
    const path = fill(join(repo, "node_modules"), ["pkg/index.js"]);
    const modules = { ...deps(path), reasons: ["not_reproducible", "recently_active"] as ResourceNeedsReviewReason[] };
    age(join(path, "pkg", "index.js"), 29_000);
    expect((await trashOne(modules)).summary).toMatchObject({ trashed: 0, skipped: { recently_active: 1 } });
    age(join(path, "pkg", "index.js"), 31_000);
    expect((await trashOne(modules)).summary).toMatchObject({ trashed: 1, skipped: {} });
  });
});

describe("an agent's project folder a running session still writes into", () => {
  const MINUTE = 60_000;
  const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
  const event = (sessionId: string, kind: "session.start" | "session.end", agoMs: number) =>
    ({
      kind,
      eventId: `${sessionId}-${kind}`,
      sessionId,
      at: at(agoMs),
      ...(kind === "session.start" ? { repoId: "a".repeat(64), repoLabel: "app", agent: "claude-code", agentVersion: "1.0.0" } : { reason: "clear" }),
    }) as SessionEvent;
  const host: ProcessRecord = { pid: 4242, ppid: 1, uid: UID, startedAtMs: NOW.getTime() - 10 * MINUTE, command: "claude", rssBytes: 0, shell: false, stdioMcpServer: false };

  /**
   * The folder holds `s-old`, ended three days ago, and `s-run`, started ten minutes ago from a host that is
   * still running and working in another folder. The ledger names `ownerId`, recorded ended, as its owner.
   */
  function folderOf(ownerId: string, writtenAgoMs: number, reasons: ResourceNeedsReviewReason[]): Row {
    openLocalHistory(sb.seorak).close();
    appendLocalEvents([event("s-old", "session.start", 4 * DAY_MS), event("s-old", "session.end", 3 * DAY_MS), event("s-run", "session.start", 10 * MINUTE)], sb.seorak, NOW.getTime());
    recordLocalSessionPid({ sessionId: "s-run", pid: host.pid, startedAtMs: host.startedAtMs, source: "hook" }, { directory: sb.seorak, nowMs: NOW.getTime(), replaceExisting: true });
    const folder = fill(join(sb.home, ".claude", "projects", "-Users-dev-app-x"), ["s-old.jsonl", "s-run.jsonl"], writtenAgoMs);
    return {
      ...agentData(folder),
      reasons,
      owner: { sessionId: ownerId, agent: "claude-code", attribution: "pattern", state: "ended", command: null },
    };
  }
  const running = { processTable: async () => [host], snapshot: async () => snapshot({ [host.pid]: join(sb.home, "dev", "app") }) };

  it("leaves the folder while a session whose transcript it holds runs, idle or not, owner or not", async () => {
    for (const [ownerId, writtenAgoMs, reasons] of [
      ["s-old", 5 * MINUTE, ["owner_unknown", "recently_active"]],
      ["s-run", 5 * MINUTE, ["owner_unknown", "recently_active"]],
      ["s-old", 5 * MINUTE, ["owner_unknown"]],
      ["s-old", 8 * DAY_MS, ["owner_unknown"]],
    ] as const) {
      const row = folderOf(ownerId, writtenAgoMs, [...reasons]);
      const { summary } = await trashOne(row, running);
      expect(summary, `${ownerId} ${writtenAgoMs} ${reasons.join(",")}`).toMatchObject({ trashed: 0, skipped: { owner_live: 1 } });
      expect(readdirSync(row.path).sort()).toEqual(["s-old.jsonl", "s-run.jsonl"]);
    }
  });

  it("trashes it once that session's host has stopped", async () => {
    const row = folderOf("s-old", 8 * DAY_MS, ["owner_unknown"]);
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 1, skipped: {} });
  });

  it("leaves the folder while a session it holds runs, when the history's sessions cannot be read", async () => {
    const row = folderOf("s-old", 8 * DAY_MS, ["owner_unknown"]);
    expect((await trashOne(row, running)).summary).toMatchObject({ trashed: 0, skipped: { owner_live: 1 } });
    renameHistoryTable("local_session", "local_session_aside");
    expect((await trashOne(row, running)).summary).toMatchObject({ trashed: 0, skipped: { owner_live: 1 } });
    expect(readdirSync(row.path).sort()).toEqual(["s-old.jsonl", "s-run.jsonl"]);
  });

  it("leaves the folder when the read of the sessions it holds fails, though no host of theirs runs", async () => {
    // `s-now` acted five seconds ago, its transcript is old, and no host is recorded for it: only the history says it acts.
    openLocalHistory(sb.seorak).close();
    appendLocalEvents([event("s-now", "session.start", 5_000)], sb.seorak, NOW.getTime());
    const folder = fill(join(sb.home, ".claude", "projects", "-Users-dev-app-z"), ["s-now.jsonl"], 8 * DAY_MS);
    const row: Row = { ...agentData(folder), reasons: ["owner_unknown"], owner: { sessionId: null, agent: "claude-code", attribution: "pattern", state: "unknown", command: null } };
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 0, skipped: { owner_live: 1 } });
    renameHistoryTable("local_session", "local_session_aside");
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 0, skipped: { in_use_unknown: 1 } });
    expect(readdirSync(folder)).toEqual(["s-now.jsonl"]);
  });

  it("leaves the folder while the host recorded for a session it holds runs, before the history holds that session", async () => {
    // A host is recorded at a session's start; its events reach the history later.
    openLocalHistory(sb.seorak).close();
    appendLocalEvents([event("s-old", "session.start", 4 * DAY_MS), event("s-old", "session.end", 3 * DAY_MS)], sb.seorak, NOW.getTime());
    bindHosts([{ sessionId: "s-new", pid: host.pid, startedAtMs: host.startedAtMs }]);
    const folder = fill(join(sb.home, ".claude", "projects", "-Users-dev-app-w"), ["s-old.jsonl", "s-new.jsonl"], 8 * DAY_MS);
    const row: Row = { ...agentData(folder), reasons: ["owner_unknown"], owner: { sessionId: "s-old", agent: "claude-code", attribution: "pattern", state: "ended", command: null } };
    expect((await trashOne(row, running)).summary).toMatchObject({ trashed: 0, skipped: { owner_live: 1 } });
    expect(readdirSync(folder).sort()).toEqual(["s-new.jsonl", "s-old.jsonl"]);
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 1, skipped: {} });
  });
});

describe("another agent's data, which names none of its sessions", () => {
  const MINUTE = 60_000;
  const start = (sessionId: string, agoMs: number, agent: string) =>
    ({
      kind: "session.start",
      eventId: `${sessionId}-start`,
      sessionId,
      at: new Date(NOW.getTime() - agoMs).toISOString(),
      repoId: "a".repeat(64),
      repoLabel: "app",
      agent,
      agentVersion: "1.0.0",
    }) as SessionEvent;
  const host: ProcessRecord = { pid: 4343, ppid: 1, uid: UID, startedAtMs: NOW.getTime() - 61 * MINUTE, command: "codex", rssBytes: 0, shell: false, stdioMcpServer: false };
  const codexSessions = (): Row => {
    const path = fill(join(sb.home, ".codex", "sessions"), ["2026/12/09/rollout-a.jsonl"]);
    return { kind: "agent_data", tool: "codex", path, root: dirname(path), pattern: "~/.codex/sessions", scope: "machine", reasons: ["owner_unknown"] };
  };

  it("leaves it while any session of that agent acts or its host runs, and trashes it when none does", async () => {
    openLocalHistory(sb.seorak).close();
    // A Claude Code session acting now does not hold Codex's data.
    appendLocalEvents([start("claude-now", 5_000, "claude-code"), start("codex-idle", 60 * MINUTE, "codex")], sb.seorak, NOW.getTime());
    recordLocalSessionPid({ sessionId: "codex-idle", pid: host.pid, startedAtMs: host.startedAtMs, source: "hook" }, { directory: sb.seorak, nowMs: NOW.getTime(), replaceExisting: true });
    const row = codexSessions();
    expect((await trashOne(row, { processTable: async () => [host] })).summary).toMatchObject({ trashed: 0, skipped: { owner_live: 1 } });
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 1, skipped: {} });
  });

  it.each([999, 1_000, 1_500])("leaves it while that agent's recorded host runs, with %i bound sessions newer than it in the history", async (newer) => {
    // The Codex session started two hours ago and has not acted since. Every other bound session acted after it and
    // ended, and its host is gone.
    const started = { ...host, startedAtMs: NOW.getTime() - 121 * MINUTE };
    const others = Array.from({ length: newer }, (_, i) => `ended-${i}`);
    const end = (sessionId: string, agoMs: number) =>
      ({ kind: "session.end", eventId: `${sessionId}-end`, sessionId, at: new Date(NOW.getTime() - agoMs).toISOString(), reason: "clear" }) as SessionEvent;
    openLocalHistory(sb.seorak).close();
    appendLocalEvents(
      [start("codex-idle", 120 * MINUTE, "codex"), ...others.flatMap((id, i) => [start(id, 100 * MINUTE - i * 1_000, "claude-code"), end(id, 50 * MINUTE)])],
      sb.seorak,
      NOW.getTime(),
    );
    bindHosts([
      { sessionId: "codex-idle", pid: started.pid, startedAtMs: started.startedAtMs },
      ...others.map((sessionId, i) => ({ sessionId, pid: 10_000 + i, startedAtMs: NOW.getTime() - 101 * MINUTE })),
    ]);
    const row = codexSessions();
    expect((await trashOne(row, { processTable: async () => [started] })).summary).toMatchObject({ trashed: 0, skipped: { owner_live: 1 } });
    expect(readdirSync(row.path)).toEqual(["2026"]);
  });

  it.each([0, 499, 500, 501, 1_000, 1_200])(
    "leaves it while that agent's recorded host runs at place %i of 1,201 running processes, behind 1,000 newer bound sessions",
    async (place) => {
      // The host is asked about wherever it sits in the process table, not only among the first 500 processes.
      const started = { ...host, startedAtMs: NOW.getTime() - 121 * MINUTE };
      const ended = Array.from({ length: 1_000 }, (_, i) => `ended-${i}`);
      const end = (sessionId: string, agoMs: number) =>
        ({ kind: "session.end", eventId: `${sessionId}-end`, sessionId, at: new Date(NOW.getTime() - agoMs).toISOString(), reason: "clear" }) as SessionEvent;
      openLocalHistory(sb.seorak).close();
      appendLocalEvents(
        [start("codex-idle", 120 * MINUTE, "codex"), ...ended.flatMap((id, i) => [start(id, 100 * MINUTE - i * 1_000, "claude-code"), end(id, 50 * MINUTE)])],
        sb.seorak,
        NOW.getTime(),
      );
      bindHosts([
        { sessionId: "codex-idle", pid: started.pid, startedAtMs: started.startedAtMs },
        ...ended.map((sessionId, i) => ({ sessionId, pid: 10_000 + i, startedAtMs: NOW.getTime() - 101 * MINUTE })),
      ]);
      const others: ProcessRecord[] = Array.from({ length: 1_200 }, (_, i) => ({
        ...host,
        pid: 40_000 + i,
        startedAtMs: NOW.getTime() - 60 * MINUTE,
        command: "zsh",
      }));
      const table = [...others.slice(0, place), started, ...others.slice(place)];
      expect(table).toHaveLength(1_201);
      expect(table[place]).toBe(started);
      const row = codexSessions();
      expect((await trashOne(row, { processTable: async () => table })).summary).toMatchObject({ trashed: 0, skipped: { owner_live: 1 } });
      expect(readdirSync(row.path)).toEqual(["2026"]);
    },
  );

  it("leaves it when the recorded hosts cannot be read", async () => {
    openLocalHistory(sb.seorak).close();
    appendLocalEvents([start("codex-idle", 60 * MINUTE, "codex")], sb.seorak, NOW.getTime());
    recordLocalSessionPid({ sessionId: "codex-idle", pid: host.pid, startedAtMs: host.startedAtMs, source: "hook" }, { directory: sb.seorak, nowMs: NOW.getTime(), replaceExisting: true });
    const row = codexSessions();
    expect((await trashOne(row, { processTable: async () => [host] })).summary).toMatchObject({ trashed: 0, skipped: { owner_live: 1 } });
    renameHistoryTable("local_session_pid", "local_session_pid_aside");
    expect((await trashOne(row, { processTable: async () => [host] })).summary).toMatchObject({ trashed: 0, skipped: { in_use_unknown: 1 } });
    expect(readdirSync(row.path)).toEqual(["2026"]);
  });

  it("leaves it while a session of that agent acted a second ago, whatever offset the time was written with", async () => {
    // One second before the run, written at -05:00: as text it sorts hours before any bound written in UTC.
    const wall = new Date(NOW.getTime() - 1_000 - 5 * 60 * MINUTE).toISOString().slice(0, 23);
    openLocalHistory(sb.seorak).close();
    appendLocalEvents([{ ...start("codex-now", 0, "codex"), at: `${wall}-05:00` } as SessionEvent], sb.seorak, NOW.getTime());
    const row = codexSessions();
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 0, skipped: { owner_live: 1 } });
    expect(readdirSync(row.path)).toEqual(["2026"]);
  });

  it("leaves it, as one it cannot rule out, when a session's stored time has no zone and the two readers of it disagree", async () => {
    // A row an older build could have left: one second before the run in UTC, with no zone. SQLite reads it as UTC and
    // Date.parse as local time, nine hours earlier in Tokyo.
    openLocalHistory(sb.seorak).close();
    appendLocalEvents([start("codex-legacy", 2 * DAY_MS, "codex")], sb.seorak, NOW.getTime());
    const writer = openLocalHistory(sb.seorak);
    try {
      writer.prepare("UPDATE local_session SET last_event_at = ? WHERE session_id = 'codex-legacy'").run(new Date(NOW.getTime() - 1_000).toISOString().slice(0, 23));
    } finally {
      writer.close();
    }
    const zone = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    try {
      const row = codexSessions();
      expect((await trashOne(row)).summary).toMatchObject({ trashed: 0, skipped: { in_use_unknown: 1 } });
      expect(readdirSync(row.path)).toEqual(["2026"]);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it("leaves it while a session of that agent acted a second ago at -05:00, after starting two minutes ago at Z", async () => {
    // As text the first time sorts after the second, so the history once kept the older one.
    const wall = new Date(NOW.getTime() - 1_000 - 5 * 60 * MINUTE).toISOString().slice(0, 23);
    openLocalHistory(sb.seorak).close();
    appendLocalEvents(
      [start("codex-mix", 2 * MINUTE, "codex"), { ...start("codex-mix", 0, "codex"), eventId: "codex-mix-resume", at: `${wall}-05:00` } as SessionEvent],
      sb.seorak,
      NOW.getTime(),
    );
    const row = codexSessions();
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 0, skipped: { owner_live: 1 } });
    expect(readdirSync(row.path)).toEqual(["2026"]);
  });

  it("leaves it while a session of that agent has just acted, with no host recorded", async () => {
    openLocalHistory(sb.seorak).close();
    appendLocalEvents([start("codex-now", 5_000, "codex")], sb.seorak, NOW.getTime());
    const row = codexSessions();
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 0, skipped: { owner_live: 1 } });
  });

  it("leaves it when the history cannot be read", async () => {
    const row = codexSessions();
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 0, skipped: { in_use_unknown: 1 } });
  });

  it("builds nothing for an agent whose sessions it does not ask about yet", async () => {
    openLocalHistory(sb.seorak).close();
    const cursor = fill(join(sb.home, ".cursor", "projects", "Users-dev-app"), ["agent-transcripts/a.txt"]);
    const gemini = fill(join(sb.home, ".gemini", "tmp", "a".repeat(64)), ["chats/session-a.json"]);
    for (const row of [
      { kind: "agent_data", tool: "cursor", path: cursor, root: dirname(cursor), pattern: "~/.cursor/projects/*", scope: "machine", reasons: ["owner_unknown"] },
      { kind: "agent_data", tool: "gemini-cli", path: gemini, root: dirname(gemini), pattern: "~/.gemini/tmp/*", scope: "machine", reasons: ["owner_unknown"] },
    ] as Row[]) {
      expect((await trashOne(row)).summary, row.pattern!).toMatchObject({ outcome: "skipped", reason: "not_built", trashed: 0 });
      expect(existsSync(row.path)).toBe(true);
    }
    nothingDone();
  });
});

describe("the item as it is now", () => {
  it("refuses an item a process is in, or with no snapshot or no process table to say", async () => {
    const row = deps();
    expect((await trashOne(row, { snapshot: async () => snapshot({ 4242: join(row.path, "pkg") }) })).summary).toMatchObject({ skipped: { in_use: 1 } });
    expect((await trashOne(row, { snapshot: async () => null })).summary).toMatchObject({ skipped: { in_use_unknown: 1 } });
    expect((await trashOne(row, { processTable: async () => null })).summary).toMatchObject({ skipped: { in_use_unknown: 1 } });
    nothingDone();
  });

  it("refuses an item while a transcript recorded in it is being written", async () => {
    openLocalHistory(sb.seorak).close();
    const row = deps();
    const transcript = join(sb.home, ".claude", "projects", claudeProjectFolderName(row.path), "never-recorded.jsonl");
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, "");
    utimesSync(transcript, new Date(NOW.getTime() - 1_000), new Date(NOW.getTime() - 1_000));
    expect((await trashOne(row)).summary).toMatchObject({ trashed: 0, skipped: { owner_live: 1 } });
    nothingDone();
  });

  it("refuses an item that was replaced, kept, or is not where its kind may be staged", async () => {
    expect((await trashOne({ ...deps(), inode: 1 })).summary).toMatchObject({ skipped: { replaced: 1 } });
    const kept = deps();
    writeFileSync(join(sb.seorak, "keep.json"), JSON.stringify({ version: 1, paths: [kept.path] }));
    expect((await trashOne(kept)).summary).toMatchObject({ skipped: { protected: 1 } });
    writeFileSync(join(sb.seorak, "keep.json"), JSON.stringify({ version: 1, paths: [] }));
    // A worktree outside its repository's top, and agent data under a pattern no adapter names: built for no agent,
    // it is refused before it is placed (placement refuses it too: action-clean-paths).
    const outside = join(sb.home, "dev", "app-feature");
    mkdirSync(outside, { mode: 0o755 });
    fill(outside, ["notes.md"]);
    expect((await trashOne(worktree(outside))).summary).toMatchObject({ skipped: { outside_roots: 1 } });
    const unknown = fill(join(sb.home, ".claude", "elsewhere", "x"));
    expect((await trashOne({ ...agentData(unknown), pattern: "~/.claude/elsewhere/*" })).summary).toMatchObject({ outcome: "skipped", reason: "not_built" });
    expect((await trashOne({ ...agentData(fill(join(sb.home, ".claude", "projects", "a", "b"))) })).summary).toMatchObject({ skipped: { outside_roots: 1 } });
    nothingDone();
  });

  it("counts trashed bytes against the run's byte bound", async () => {
    const first = deps();
    queue(ledgerRow(first), ["not_reproducible"]);
    const dry = await run({ trashTool: { file: tool("fail"), ownerUid: UID } });
    const bytes = audit().find((line) => line.phase === "before")!.privateBytes as number;
    expect(dry.requests[0]).toMatchObject({ skipped: { trash_failed: 1 } });
    // Room for one item of that size and not two: the second is left once the first is trashed.
    const one = deps(fill(join(repo, "a", "node_modules")));
    const two = deps(fill(join(repo, "b", "node_modules")));
    queue(ledgerRow(one), ["not_reproducible"]);
    queue(ledgerRow(two), ["not_reproducible"]);
    const result = await run({ max: { bytes: bytes + 1 } });
    expect(result.requests.map((request) => [request.trashed, request.skipped])).toEqual([
      [1, {}],
      [0, { byte_limit: 1 }],
    ]);
    expect(existsSync(two.path)).toBe(true);
  });

  it("counts trashed items against the run's item bound", async () => {
    const one = deps(fill(join(repo, "a", "node_modules")));
    const two = deps(fill(join(repo, "b", "node_modules")));
    queue(ledgerRow(one), ["not_reproducible"]);
    queue(ledgerRow(two), ["not_reproducible"]);
    const result = await run({ max: { items: 1 } });
    expect(result.requests.map((request) => [request.outcome, request.reason, request.trashed])).toEqual([
      ["done", null, 1],
      ["bounded", "item_limit", 0],
    ]);
    expect(existsSync(two.path)).toBe(true);
  });

  it("stops at the run's item and time bounds before an item is touched, leaving it for the next run", async () => {
    const row = deps();
    expect((await trashOne(row, { max: { items: 0 } })).summary).toMatchObject({ outcome: "bounded", reason: "item_limit", left: 1 });
    let ms = 0;
    expect((await trashOne(row, { clock: () => (ms += 1), max: { wallMs: 2 } })).summary).toMatchObject({ outcome: "bounded", reason: "time_limit", left: 1 });
    nothingDone();
  });

  it("stops the run with the item untouched when the lock is lost after its check", async () => {
    const row = deps();
    queue(ledgerRow(row), ["not_reproducible"]);
    const lock = actionRunnerLockPath(sb.seorak);
    const result = await run({
      snapshot: async () => {
        writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAtMs: 1, token: "another run" }));
        return snapshot();
      },
    });
    expect(result.error).not.toBeNull();
    expect(result.requests[0]).toMatchObject({ outcome: "failed", reason: "lock_lost", trashed: 0 });
    expect(readdirSync(row.path)).toEqual(["pkg"]);
    nothingDone();
  });

  it("reports a failed move, not a gone item, when the stage folder is gone and the item is still in place", async () => {
    const row = deps();
    const aside = join(sb.root, "stage-aside");
    beforeStaging.run = (stage) => renameSync(stage, aside);
    const { summary } = await trashOne(row);
    expect(beforeStaging.run).toBeNull();
    expect(summary).toMatchObject({ trashed: 0, skipped: { trash_failed: 1 } });
    expect(audit().find((line) => line.phase === "after")).toMatchObject({
      outcome: "skipped",
      reason: "trash_failed",
      error: "the item cannot be moved into the stage folder: ENOENT",
    });
    expect(readdirSync(row.path)).toEqual(["pkg"]);
    expect(readdirSync(aside)).toEqual([]);
    expect(spawned).toEqual([]);
  });

  it("reports a failed move, not a gone item, when the item cannot even be read after the move fails", async () => {
    // The folder holding the item loses its search permission: the move fails, and so does every read of the item.
    const row = deps();
    beforeStaging.run = () => chmodSync(repo, 0o600);
    try {
      const { summary } = await trashOne(row);
      expect(beforeStaging.run).toBeNull();
      expect(summary).toMatchObject({ trashed: 0, skipped: { trash_failed: 1 } });
      expect(audit().find((line) => line.phase === "after")).toMatchObject({
        reason: "trash_failed",
        error: "the item cannot be moved into the stage folder: EACCES",
      });
    } finally {
      chmodSync(repo, 0o755);
    }
    expect(readdirSync(row.path)).toEqual(["pkg"]);
    expect(spawned).toEqual([]);
  });

  it("hands nothing to the tool when the item is gone before it is staged", async () => {
    const row = deps();
    let moved = false;
    const now = () => {
      if (!moved && journal().length > 0) {
        moved = true;
        renameSync(row.path, join(sb.root, "elsewhere"));
      }
      return NOW;
    };
    const { summary, result } = await trashOne(row, { now });
    expect(summary).toMatchObject({ trashed: 0, skipped: { gone: 1 } });
    expect(spawned).toEqual([]);
    expect(existsSync(staged(result, repo, row.path).stage)).toBe(false);
    expect(readdirSync(join(sb.root, "elsewhere"))).toEqual(["pkg"]);
  });

  it("leaves whatever took the item's place before it was staged, and never hands it to the tool", async () => {
    const row = deps();
    const original = join(sb.root, "original");
    let swapped = false;
    const now = () => {
      // The "before" line is the first write that asks the time once the journal is open: swap the item then.
      if (!swapped && journal().length > 0) {
        swapped = true;
        renameSync(row.path, original);
        fill(row.path, ["other/file.js"]);
      }
      return NOW;
    };
    const { summary, result } = await trashOne(row, { now });
    expect(summary).toMatchObject({ trashed: 0, skipped: { replaced: 1 } });
    expect(spawned).toEqual([]);
    const { item } = staged(result, repo, row.path);
    expect(readdirSync(item)).toEqual(["other"]);
    expect(readdirSync(original)).toEqual(["pkg"]);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ outcome: "skipped", reason: "replaced", setAside: item });
  });
});

describe("when the tool does not move it", () => {
  /** The item, staged and untouched; the journal still open on its stage; the next run names the stage. */
  async function leftStaged(row: Row, result: ReclaimRunResult, folder = repo) {
    const { stage, item } = staged(result, folder, row.path);
    expect(existsSync(row.path)).toBe(false);
    expect(readdirSync(item)).toEqual(["pkg"]);
    expect(journal()).toEqual([{ open: stage }]);
    const next = await run();
    expect(next.remainders).toEqual([stage]);
    return { stage, item };
  }

  it("leaves the item staged when the tool fails, and never renames it back", async () => {
    const row = deps();
    const inode = lstatSync(row.path).ino;
    const { summary, result } = await trashOne(row, { trashTool: { file: tool("fail"), ownerUid: UID } });
    expect(summary).toMatchObject({ outcome: "done", trashed: 0, skipped: { trash_failed: 1 } });
    const { item } = await leftStaged(row, result);
    expect(lstatSync(item).ino).toBe(inode);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ outcome: "skipped", reason: "trash_failed", setAside: item, error: "the trash tool exited with status 1" });
  });

  it("counts nothing trashed when the stage folder is moved or replaced while the tool runs, and keeps the journal open", async () => {
    // The project renamed under the running tool: the staged path is gone because its stage folder moved.
    const row = deps();
    const renamed = `${repo}-renamed`;
    guard.whileToolRuns = () => renameSync(repo, renamed);
    const { summary, result } = await trashOne(row, { trashTool: { file: tool("fail"), ownerUid: UID } });
    expect(summary).toMatchObject({ outcome: "done", trashed: 0, bytesTrashed: 0, skipped: { trash_failed: 1 } });
    const { stage, item } = staged(result, repo, row.path);
    expect(readdirSync(join(renamed, basename(stage), basename(row.path)))).toEqual(["pkg"]);
    expect(readdirSync(trashFolder())).toEqual([]);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({
      outcome: "skipped",
      reason: "trash_failed",
      setAside: item,
      bytesTrashed: 0,
      error: "the trash tool exited with status 1, and the stage folder was moved, replaced or removed while it ran",
    });
    expect(journal()).toEqual([{ open: stage }]);
    // Renamed back, the next run names the stage.
    renameSync(renamed, repo);
    expect((await run()).remainders).toEqual([stage]);
  });

  it("counts nothing trashed when another folder takes the stage folder's name while the tool runs", async () => {
    const row = deps();
    const aside = join(sb.root, "stage-aside");
    guard.whileToolRuns = () => {
      const stage = dirname(spawned.at(-1)!.args[1]!);
      renameSync(stage, aside);
      mkdirSync(stage, { mode: 0o700 });
    };
    const { summary, result } = await trashOne(row, { trashTool: { file: tool("fail"), ownerUid: UID } });
    expect(summary).toMatchObject({ trashed: 0, skipped: { trash_failed: 1 } });
    expect(readdirSync(join(aside, basename(row.path)))).toEqual(["pkg"]);
    expect(journal()).toEqual([{ open: staged(result, repo, row.path).stage }]);
  });

  it("counts nothing trashed when another folder takes the stage folder's name before the item moves in", async () => {
    // Between the stage folder's check and the rename, a folder of the same name, mode and owner takes its place;
    // the item moves into that one, and the tool moves it on. Only the identity taken when the stage was made tells.
    const row = deps();
    const inode = lstatSync(row.path).ino;
    const aside = join(sb.root, "stage-aside");
    beforeStaging.run = (stage) => {
      renameSync(stage, aside);
      mkdirSync(stage, { mode: 0o700 });
    };
    const { summary, result } = await trashOne(row, { trashTool: { file: tool("move"), ownerUid: UID } });
    expect(beforeStaging.run).toBeNull();
    expect(summary).toMatchObject({ outcome: "done", trashed: 0, bytesTrashed: 0, skipped: { trash_failed: 1 } });
    expect(readdirSync(aside)).toEqual([]);
    expect(lstatSync(join(trashFolder(), basename(row.path))).ino).toBe(inode);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({
      outcome: "skipped",
      reason: "trash_failed",
      bytesTrashed: 0,
      error: "the trash tool exited with status 0, and the stage folder was moved, replaced or removed while it ran",
    });
    expect(journal()).toEqual([{ open: staged(result, repo, row.path).stage }]);
  });

  it("counts nothing trashed when the project is deleted while the tool runs", async () => {
    const row = deps();
    guard.whileToolRuns = () => rmSync(repo, { recursive: true, force: true });
    const { summary, result } = await trashOne(row, { trashTool: { file: tool("move"), ownerUid: UID } });
    expect(summary).toMatchObject({ outcome: "done", trashed: 0, bytesTrashed: 0, skipped: { trash_failed: 1 } });
    expect(readdirSync(trashFolder())).toEqual([]);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ outcome: "skipped", reason: "trash_failed", bytesTrashed: 0 });
    expect(journal()).toEqual([{ open: staged(result, repo, row.path).stage }]);
  });

  it("stages nothing into a stage folder that is not, once made, a folder of this user's alone on the item's device", async () => {
    const changes: Array<[string, (stage: string) => void]> = [
      ["another mode", (stage) => chmodSync(stage, 0o750)],
      [
        "a link to a folder",
        (stage) => {
          const elsewhere = join(sb.root, "stage-elsewhere");
          mkdirSync(elsewhere, { mode: 0o700 });
          rmSync(stage, { recursive: true });
          symlinkSync(elsewhere, stage);
        },
      ],
      // A link's own mode differs too; here only its kind does.
      ["not a folder", () => (afterStageMade.stageStats = () => ({ isDirectory: () => false, isSymbolicLink: () => true }))],
      ["another owner", () => (afterStageMade.stageStats = (stats) => ({ uid: stats.uid + 1 }))],
      ["another device", () => (afterStageMade.stageStats = (stats) => ({ dev: stats.dev + 1 }))],
    ];
    // Each refusal leaves the item where it is, so the same item is asked for again.
    const row = deps();
    for (const [name, change] of changes) {
      spawned.length = 0;
      afterStageMade.run = change;
      const { summary } = await trashOne(row);
      expect(afterStageMade.run, name).toBeNull();
      expect(afterStageMade.stageStats, name).toBeNull();
      expect(summary, name).toMatchObject({ trashed: 0, skipped: { set_aside_failed: 1 } });
      expect(audit().filter((line) => line.phase === "after").at(-1), name).toMatchObject({ reason: "set_aside_failed", error: "the stage folder is not this run's own" });
      expect(readdirSync(row.path), name).toEqual(["pkg"]);
      expect(spawned, name).toEqual([]);
    }
  });

  it("never replaces what appears at the item's place while it is staged", async () => {
    const row = deps();
    const { summary, result } = await trashOne(row, { trashTool: { file: tool("fail_and_fill", row.path), ownerUid: UID } });
    expect(summary).toMatchObject({ skipped: { trash_failed: 1 } });
    // The empty folder that appeared is still there, and the item is still staged.
    expect(readdirSync(row.path)).toEqual([]);
    const { item } = staged(result, repo, row.path);
    expect(readdirSync(item)).toEqual(["pkg"]);
    expect(journal()).toEqual([{ open: staged(result, repo, row.path).stage }]);
  });

  it("counts nothing trashed when the staged item is gone but the tool did not exit 0, and keeps the journal open", async () => {
    // Another process of this user takes the item out of the stage folder, which stays as made, and the tool fails.
    const row = deps();
    const away = join(sb.root, "taken");
    guard.whileToolRuns = () => renameSync(spawned.at(-1)!.args[1]!, away);
    const { summary, result } = await trashOne(row, { trashTool: { file: tool("fail"), ownerUid: UID } });
    expect(summary).toMatchObject({ outcome: "done", trashed: 0, bytesTrashed: 0, skipped: { trash_failed: 1 } });
    expect(audit().find((line) => line.phase === "after")).toMatchObject({
      outcome: "skipped",
      reason: "trash_failed",
      bytesTrashed: 0,
      error: "the trash tool exited with status 1, and the staged item is gone",
    });
    const { stage } = staged(result, repo, row.path);
    expect(readdirSync(stage)).toEqual([]);
    expect(readdirSync(away)).toEqual(["pkg"]);
    expect(journal()).toEqual([{ open: stage }]);
  });

  it("believes the file system, not the tool's status", async () => {
    const row = deps();
    const { summary, result } = await trashOne(row, { trashTool: { file: tool("lie"), ownerUid: UID } });
    expect(summary).toMatchObject({ trashed: 0, skipped: { trash_failed: 1 } });
    await leftStaged(row, result);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ error: "the trash tool exited with status 0 and the item is still staged" });
  });

  it("stops a tool that runs past its time, leaving nothing running, and counts nothing trashed though it moved the item first", async () => {
    const row = deps();
    const slow = { file: tool("sleep"), ownerUid: UID, timeoutMs: 300 };
    const { summary, result } = await trashOne(row, { trashTool: slow });
    expect(summary).toMatchObject({ trashed: 0, skipped: { trash_failed: 1 } });
    expect(liveToolGroupCount()).toBe(0);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ error: "the trash tool did not finish within 300 ms or could not be run" });
    await leftStaged(row, result);

    // Move the staged folder out right as the hung tool starts so this does not race /bin/mv against the timeout under load.
    const moved = build();
    guard.whileToolRuns = () => renameSync(spawned.at(-1)!.args[1]!, join(trashFolder(), "dist"));
    const late = { file: tool("sleep"), ownerUid: UID, timeoutMs: 300 };
    const stopped = await trashOne(moved, { trashTool: late });
    expect(stopped.summary).toMatchObject({ trashed: 0, skipped: { trash_failed: 1 } });
    expect(liveToolGroupCount()).toBe(0);
    expect(readdirSync(trashFolder())).toContain("dist");
    // Recorded as less than happened: the stage folder stays, and the journal names it.
    const { stage } = staged(stopped.result, repo, moved.path);
    expect(audit().filter((line) => line.phase === "after").at(-1)).toMatchObject({
      reason: "trash_failed",
      error: "the trash tool did not finish within 300 ms or could not be run, and the staged item is gone",
    });
    expect(journal().filter((line) => line.open === stage || line.close === stage)).toEqual([{ open: stage }]);
  });

  it("counts an item trashed when the tool leaves something in its stage folder, and names the folder", async () => {
    const row = deps();
    const { summary, result } = await trashOne(row, { trashTool: { file: tool("move_and_litter"), ownerUid: UID } });
    expect(summary).toMatchObject({ trashed: 1, skipped: {} });
    const { stage } = staged(result, repo, row.path);
    expect(readdirSync(stage)).toEqual(["litter"]);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ outcome: "trashed", setAside: stage, error: "the stage folder could not be removed" });
    expect(journal()).toEqual([{ open: stage }]);
    expect((await run()).remainders).toEqual([stage]);
  });

  it("leaves whatever took the staged item's place, and says so", async () => {
    const row = deps();
    const { summary, result } = await trashOne(row, { trashTool: { file: tool("replace"), ownerUid: UID } });
    expect(summary).toMatchObject({ trashed: 0, skipped: { replaced: 1 } });
    const { stage, item } = staged(result, repo, row.path);
    expect(readdirSync(item)).toEqual([]);
    expect(journal()).toEqual([{ open: stage }]);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ outcome: "skipped", reason: "replaced", setAside: item });
  });
});
