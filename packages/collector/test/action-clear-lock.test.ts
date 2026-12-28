/*
 * `clear_lock` on a worktree row (ADR 011 decision 8, U5b3a): the stale lock
 * files git left in the row's git dir and its common dir, removed once no git
 * process runs at all.
 *
 * Every test runs in its own sandbox (fixtures/actions/sandbox.ts) with real
 * git repositories. The process snapshot, the process table, the
 * classifier, and by default clear_lock's own `/bin/ps` read (`hooks.ps`)
 * are fakes: this machine runs short git calls nearly all the time, so a test
 * that clears needs a process read that shows none. Git and `/usr/bin/find` run for real; the flag and
 * ACL read is macOS's, so the tests that reach it run on darwin only. A test
 * that sets a BSD flag or an ACL takes it off again before the sandbox goes.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { RESOURCE_ACTION_LIMITS, type ResourceKind, type ResourceNeedsReviewReason } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeActionRequest, type ActionRequestFile } from "../src/actions/inbox.ts";
import {
  FLAG_READ_TIMEOUT_MS,
  GIT_PROCESS_READ_ARGS,
  GIT_PROCESS_READ_SPACING_MS,
  GIT_PROCESS_READ_TIMEOUT_MS,
  GIT_PROCESS_READS,
  GIT_PROCESS_READS_MAX_MS,
  PS,
} from "../src/actions/locks.ts";
import { CLEAR_LOCK_TAIL_MS, RECLAIM_RUN_LIMITS, RECLAIM_RUN_MAX_MS, runReclaim, type ReclaimRunOptions, type ReclaimRunResult } from "../src/actions/runner.ts";
import { readOrCreateSalt } from "../src/git.ts";
import { KEEP_FILE } from "../src/resources/keep.ts";
import { createPrivacyGuard } from "../src/resources/privacy.ts";
import { resourceRefFor, servedResourceFingerprintFor } from "../src/local-resource-queries.ts";
import { actionAuditPath, actionInboxDirectory, actionRemaindersPath, actionRunnerLockPath, actionTakenDirectory } from "../src/paths.ts";
import { GIT_EVIDENCE_TIMEOUT_MS } from "../src/resources/git-evidence.ts";
import { STALE_LOCK_AGE_MS } from "../src/resources/git-locks.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import type { ProcessRecord, ProcessSnapshot } from "../src/resources/platform/types.ts";
import type { ResourceClassifier } from "../src/resources/query.ts";
import { openResourceStore, type ResourceRecord } from "../src/resources/store.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";
import { sampleRecord } from "./fixtures/resources/records.ts";

/**
 * `beforeAside` runs once, just before the next rename to a `.seorak-reclaim-*`
 * name, with the lock and that name; `afterAside` once, just after it. `lstatAs`
 * changes what `lstatSync` reports for a path while it is set. `events` records
 * each tool's start and end, and each snapshot, in order. `ps` answers each
 * `/bin/ps` read in place of the real one; undefined runs the real one. No
 * production seam.
 */
const hooks = vi.hoisted(() => ({
  beforeAside: null as ((lock: string, aside: string) => void) | null,
  afterAside: null as ((lock: string, aside: string) => void) | null,
  lstatAs: null as ((path: string) => Partial<import("node:fs").Stats> | null) | null,
  /** Changes what `fstatSync` reports for an open file while it is set, given what it would report. */
  fstatAs: null as ((stats: import("node:fs").Stats) => Partial<import("node:fs").Stats> | null) | null,
  /** An error code `lstatSync` throws for a path while it is set. */
  lstatFails: null as ((path: string) => string | null) | null,
  /** Runs once, just before the next tool whose basename is `beforeTool.name` starts. */
  beforeTool: { name: "", run: null as (() => void) | null },
  events: [] as string[],
  spawned: [] as Array<{ file: string; args: string[]; timeoutMs: number; atMs: number }>,
  ps: null as (() => { status: number | null; stdout: string } | null | undefined) | null,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { basename: base } = await import("node:path");
  const renameSync = ((from: Parameters<typeof actual.renameSync>[0], to: Parameters<typeof actual.renameSync>[1]) => {
    const aside = base(String(to)).startsWith(".seorak-reclaim-");
    const before = aside ? hooks.beforeAside : null;
    if (before !== null) {
      hooks.beforeAside = null;
      before(String(from), String(to));
    }
    actual.renameSync(from, to);
    const after = aside ? hooks.afterAside : null;
    if (after !== null) {
      hooks.afterAside = null;
      after(String(from), String(to));
    }
  }) as typeof actual.renameSync;
  const lstatSync = ((...args: Parameters<typeof actual.lstatSync>) => {
    const code = hooks.lstatFails?.(String(args[0])) ?? null;
    if (code !== null) throw Object.assign(new Error(`${code}: lstat '${String(args[0])}'`), { code });
    const stats = actual.lstatSync(...args);
    const changes = hooks.lstatAs?.(String(args[0])) ?? null;
    if (changes === null || stats === undefined) return stats;
    return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, changes);
  }) as typeof actual.lstatSync;
  const fstatSync = ((...args: Parameters<typeof actual.fstatSync>) => {
    const stats = actual.fstatSync(...args);
    const changes = stats === undefined ? null : (hooks.fstatAs?.(stats as import("node:fs").Stats) ?? null);
    if (changes === null) return stats;
    return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, changes);
  }) as typeof actual.fstatSync;
  const hooked = { renameSync, lstatSync, fstatSync };
  return { ...actual, ...hooked, default: { ...actual, ...hooked } };
});
vi.mock("../src/resources/platform/exec.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/resources/platform/exec.ts")>();
  const { basename: base } = await import("node:path");
  return {
    ...actual,
    runCapture: async (file: string, args: readonly string[], options: Parameters<typeof actual.runCapture>[2]) => {
      hooks.spawned.push({ file, args: [...args], timeoutMs: options.timeoutMs, atMs: performance.now() });
      const before = base(file) === hooks.beforeTool.name ? hooks.beforeTool.run : null;
      if (before !== null) {
        hooks.beforeTool.run = null;
        before();
      }
      hooks.events.push(`start ${base(file)}`);
      const answered = file === "/bin/ps" ? hooks.ps?.() : undefined;
      const result = answered === undefined ? await actual.runCapture(file, args, options) : answered;
      hooks.events.push(`end ${base(file)}`);
      return result;
    },
  };
});

const DAY_MS = 24 * 60 * 60_000;
const NOW = new Date(Math.ceil(Date.now() / 1_000) * 1_000);
const STORED_FINGERPRINT = "d".repeat(64);
const UID = process.getuid!();
const onDarwin = it.runIf(process.platform === "darwin");

/** The read the runner makes on every lock and its folder, before it acts. */
const FLAG_PRIMARIES = ["(", "-acl", "-o", "-flags", "+uchg", "-o", "-flags", "+uappnd", "-o", "-flags", "+schg", "-o", "-flags", "+sappnd", "-o", "-flags", "+restricted", ")"];

let sb: Sandbox;
let repo: string;
let flagged: string[];
let acled: string[];
beforeEach(() => {
  sb = sandbox();
  hooks.beforeAside = null;
  hooks.afterAside = null;
  hooks.lstatAs = null;
  hooks.lstatFails = null;
  hooks.fstatAs = null;
  hooks.beforeTool.run = null;
  hooks.events.length = 0;
  hooks.spawned.length = 0;
  hooks.ps = () => clean;
  flagged = [];
  acled = [];
  repo = makeRepo("app");
});
afterEach(() => {
  // Flags and ACLs off first: the sandbox's removal cannot take a flagged file.
  for (const path of flagged) if (existsSync(path)) execFileSync("/usr/bin/chflags", ["nouchg,nouappnd", path]);
  for (const path of acled) if (existsSync(path)) execFileSync("/bin/chmod", ["-N", path]);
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync("/usr/bin/git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: fixtureEnv(),
    encoding: "utf8",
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

/** A linked worktree of `repo` where Claude Code keeps them; its admin folder is `.git/worktrees/<name>`. */
function linkedWorktree(name = "wt"): { path: string; admin: string } {
  const path = join(repo, ".claude", "worktrees", name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  git(repo, "worktree", "add", "-q", "-b", `work-${name}`, path);
  return { path, admin: join(repo, ".git", "worktrees", name) };
}

/** A linked worktree of `repo` beside it, outside the main checkout, as `git worktree add ../app-wt` makes. */
function siblingWorktree(name = "app-wt"): { path: string; admin: string } {
  const path = join(sb.home, "dev", name);
  git(repo, "worktree", "add", "-q", "-b", `work-${name}`, path);
  return { path, admin: join(repo, ".git", "worktrees", name) };
}

function keep(...paths: string[]): void {
  writeFileSync(join(sb.seorak, KEEP_FILE), JSON.stringify({ version: 1, paths }));
}

/** A whole process read that shows no git: two processes, as `/bin/ps -axo uid=,ucomm=` prints them. */
const clean = { status: 0, stdout: `  ${UID} zsh\n    0 launchd\n` };

/** A whole process read that shows `name` among others. */
const showing = (name: string, uid = UID) => ({ status: 0, stdout: `  ${UID} zsh\n${String(uid).padStart(5)} ${name}\n    0 launchd\n` });

/** The process reads the request made, in order. */
const psReads = () => hooks.spawned.filter((call) => call.file === PS);

/** The bytes every lock a test makes holds. */
const LOCK_TEXT = "0123456789";

/** A lock file last changed `ageMs` before NOW. */
function lockAt(path: string, ageMs = 2 * DAY_MS): string {
  writeFileSync(path, LOCK_TEXT);
  const when = new Date(NOW.getTime() - ageMs);
  utimesSync(path, when, when);
  return path;
}

function setFlag(path: string, flag: "uchg" | "uappnd"): void {
  execFileSync("/usr/bin/chflags", [flag, path]);
  flagged.push(path);
}

function setAcl(path: string, entry: string): void {
  execFileSync("/bin/chmod", ["+a", entry, path]);
  acled.push(path);
}

/** The row as the scanner would have recorded it: `needs_review` for a stale lock, and `clear_lock` offered. */
function ledgerRow(path: string, kind: ResourceKind = "worktree", reasons: ResourceNeedsReviewReason[] = ["stale_lock"]): string {
  const stats = lstatSync(path);
  const location = { type: "path" as const, path };
  const resourceId = resourceIdFor(kind, location);
  const opened = openResourceStore({ directory: sb.seorak });
  if (!opened.ok) throw new Error(opened.reason);
  try {
    opened.store.writeState("pass", { completedAt: NOW.toISOString() }, NOW.toISOString());
    opened.store.upsertResource(
      sampleRecord({
        resourceId,
        kind,
        tool: "claude-code",
        scope: "project",
        repoId: "a".repeat(64),
        location,
        root: repo,
        device: stats.dev,
        inode: stats.ino,
        ruleId: null,
        pattern: "<repo>/worktree",
        classification: { state: "needs_review", reasons, checkedAt: NOW.toISOString(), fingerprint: STORED_FINGERPRINT },
        fix: "clear_lock",
      }),
    );
  } finally {
    opened.store.close();
  }
  return resourceId;
}

let requestSeq = 0;
function queue(resourceId: string, acknowledged: readonly string[] = ["stale_lock"], action: ActionRequestFile["action"] = "clear_lock"): void {
  const salt = readOrCreateSalt(sb.seorak);
  requestSeq += 1;
  writeActionRequest(sb.seorak, {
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
  });
}

/** `needs_review` for the row's own reasons, the stored fingerprint, and `clear_lock`: what the scan said, said again. */
const offered: ResourceClassifier = (record, at) => ({
  state: "needs_review",
  reasons: record.classification.reasons,
  fingerprint: STORED_FINGERPRINT,
  checkedAt: at.toISOString(),
  fix: "clear_lock",
  prevent: null,
});

function snapshot(processes: ProcessRecord[] = [], cwd: Record<number, string> = {}): ProcessSnapshot {
  return { takenAtMs: NOW.getTime(), processes, cwd: new Map(Object.entries(cwd).map(([pid, path]) => [Number(pid), path])), text: new Map(), open: new Map() };
}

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
    classifier: offered,
    snapshot: async () => {
      hooks.events.push("snapshot");
      return snapshot();
    },
    processTable: async () => [],
    processAlive: async () => false,
    ...options,
  };
  return await runReclaim(Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined)) as ReclaimRunOptions);
}

/** Clear `path`'s locks with the stale lock acknowledged, and report the request's summary and the run. */
async function clearOne(path: string, options: RunOverrides = {}) {
  queue(ledgerRow(path));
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

function journal(): Array<{ open?: string; close?: string; gitDir?: boolean }> {
  const path = actionRemaindersPath(sb.seorak);
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

/** Every set-aside name left in `folders`. */
function asideNames(...folders: string[]): string[] {
  return folders.flatMap((folder) => readdirSync(folder).filter((name) => name.startsWith(".seorak-reclaim-")).map((name) => join(folder, name)));
}

const nothingDone = (...locks: string[]) => {
  for (const lock of locks) expect(existsSync(lock)).toBe(true);
  expect(audit().some((line) => line.phase === "before")).toBe(false);
  expect(journal()).toEqual([]);
};

// ---------------------------------------------------------------------------

describe("clear_lock clears", () => {
  onDarwin("every stale lock in the row's git dir and its common dir, each set aside in its own folder and then removed", async () => {
    const { path, admin } = linkedWorktree();
    const common = join(repo, ".git");
    const index = lockAt(join(admin, "index.lock"));
    const packed = lockAt(join(common, "packed-refs.lock"));

    const { summary, result } = await clearOne(path);

    expect(summary).toMatchObject({ outcome: "done", reason: null, removed: 2, partial: 0, bytesFreed: 2 * LOCK_TEXT.length, skipped: {} });
    expect(existsSync(index)).toBe(false);
    expect(existsSync(packed)).toBe(false);
    expect(asideNames(admin, common)).toEqual([]);
    const asideIndex = join(admin, `.seorak-reclaim-${result.runId}-1`);
    const asidePacked = join(common, `.seorak-reclaim-${result.runId}-2`);
    const lines = audit().filter((line) => line.phase === "before" || line.phase === "after");
    expect(lines.map((line) => [line.phase, line.location, line.setAside, line.outcome ?? null])).toEqual([
      ["before", index, asideIndex, null],
      ["after", index, null, "removed"],
      ["before", packed, asidePacked, null],
      ["after", packed, null, "removed"],
    ]);
    expect(lines.filter((line) => line.phase === "before").map((line) => line.privateBytes)).toEqual([LOCK_TEXT.length, LOCK_TEXT.length]);
    // A lock has no ledger size of its own; clear_lock is never a drain (U5c).
    expect(lines.filter((line) => line.phase === "before").map((line) => line.ledgerPrivateBytes)).toEqual([null, null]);
    expect(lines.filter((line) => line.phase === "after").map((line) => line.bytesFreed)).toEqual([LOCK_TEXT.length, LOCK_TEXT.length]);
    expect(journal()).toEqual([{ open: asideIndex, gitDir: true }, { close: asideIndex }, { open: asidePacked, gitDir: true }, { close: asidePacked }]);
    // Git works in the row again.
    expect(git(path, "status", "--porcelain")).toBe("");
  });

  onDarwin("a standalone repository's own locks, its git dir and common dir being one folder", async () => {
    const path = join(repo, ".claude", "worktrees", "solo");
    mkdirSync(path, { recursive: true, mode: 0o755 });
    git(path, "init", "-q", "-b", "main");
    const head = lockAt(join(path, ".git", "HEAD.lock"));
    const config = lockAt(join(path, ".git", "config.lock"));

    const { summary } = await clearOne(path);

    expect(summary).toMatchObject({ outcome: "done", removed: 2, skipped: {} });
    expect(existsSync(head)).toBe(false);
    expect(existsSync(config)).toBe(false);
  });

  onDarwin("reads flags and ACLs on every lock and its folder with one bounded find, after git has exited and before the process read", async () => {
    const { path, admin } = linkedWorktree();
    const common = join(repo, ".git");
    const index = lockAt(join(admin, "index.lock"));
    const packed = lockAt(join(common, "packed-refs.lock"));

    await clearOne(path);

    expect(hooks.spawned.filter((call) => call.file === "/usr/bin/find").map(({ file, args, timeoutMs }) => ({ file, args, timeoutMs }))).toEqual([
      { file: "/usr/bin/find", args: ["-x", admin, common, index, packed, "-maxdepth", "0", ...FLAG_PRIMARIES, "-print"], timeoutMs: FLAG_READ_TIMEOUT_MS },
    ]);
    // Every tool the request started had ended before the one process read, and nothing started after it.
    expect(hooks.events.slice(-2)).toEqual(["start ps", "end ps"]);
    const before = hooks.events.slice(0, -2);
    expect(before.filter((event) => event.startsWith("start")).length).toBe(before.filter((event) => event.startsWith("end")).length);
    expect(before.at(-1)).toBe("end find");
    expect(hooks.events).not.toContain("snapshot");
  });
});

describe("clear_lock refuses", () => {
  it("on linux: not built", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    const { summary } = await clearOne(path, { platform: "linux" });
    expect(summary).toMatchObject({ outcome: "skipped", reason: "not_built" });
    nothingDone(index);
    expect(hooks.spawned).toEqual([]);
  });

  it("on a row that is not a worktree: not built", async () => {
    const folder = join(repo, "node_modules");
    mkdirSync(folder, { mode: 0o755 });
    lockAt(join(repo, ".git", "index.lock"));
    queue(ledgerRow(folder, "dependencies", ["stale_lock"]));
    const result = await run();
    expect(result.requests.at(-1)).toMatchObject({ outcome: "skipped", reason: "not_built" });
    nothingDone(join(repo, ".git", "index.lock"));
  });

  onDarwin("every clear while any user's process the kernel names git runs, read after read, and says so", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    // Git, its helpers (a kernel name keeps 16 characters), and root's git: any user, whatever its path.
    for (const [name, uid] of [["git", UID], ["git-remote-https", UID], ["git-credential-o", UID], ["git", 0], ["git   ", UID]] as const) {
      hooks.spawned.length = 0;
      hooks.ps = () => showing(name, uid);
      const { summary } = await clearOne(path);
      expect(summary, name).toMatchObject({ outcome: "done", removed: 0, skipped: { git_running: 1 } });
      expect(psReads()).toHaveLength(GIT_PROCESS_READS);
    }
    // The reads are spaced, so a short git call can end between them.
    const at = psReads().map((call) => call.atMs);
    for (let read = 1; read < at.length; read += 1) expect(at[read]! - at[read - 1]!).toBeGreaterThanOrEqual(GIT_PROCESS_READ_SPACING_MS - 5);
    nothingDone(index);
  });

  onDarwin("with nothing awaited from the read that shows no git to the last lock", async () => {
    const { path, admin } = linkedWorktree();
    lockAt(join(admin, "index.lock"));
    lockAt(join(repo, ".git", "packed-refs.lock"));
    const order: string[] = [];
    // A turn of the event loop queued as the read answers: it runs as soon as anything is awaited.
    hooks.ps = () => {
      setImmediate(() => order.push("turn"));
      return clean;
    };
    const aside = (lock: string) => {
      order.push(`aside ${basename(lock)}`);
      hooks.afterAside = aside;
    };
    hooks.afterAside = aside;
    const { summary } = await clearOne(path);
    await new Promise((resolve) => setImmediate(resolve));
    hooks.afterAside = null;
    expect(summary).toMatchObject({ outcome: "done", removed: 2 });
    expect(order).toEqual(["aside index.lock", "aside packed-refs.lock", "turn"]);
  });

  onDarwin("as soon as a read shows no git, while git processes come and go", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    const answers = [showing("git"), showing("git-upload-pack"), showing("git"), clean, showing("git")];
    hooks.ps = () => answers.shift();
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(existsSync(index)).toBe(false);
    // It acted right after the first read with none: the fourth, and no other tool after it.
    expect(psReads()).toHaveLength(4);
    expect(hooks.events.at(-1)).toBe("end ps");
  });

  onDarwin("clears while processes run whose names only start like git's", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    hooks.ps = () => ({ status: 0, stdout: `  ${UID} gitk\n  ${UID} github-desktop\n  ${UID} lazygit\n  ${UID} Google Chrome H\n    0 git_x\n` });
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ outcome: "done", removed: 1 });
    expect(existsSync(index)).toBe(false);
  });

  const unanswered: Array<[string, { status: number | null; stdout: string } | null]> = [
    ["a read that did not start, finish in time, or fit (no answer)", null],
    ["a read that exited non-zero", { status: 1, stdout: clean.stdout }],
    ["a read with no lines", { status: 0, stdout: "" }],
    ["a read cut off mid-line", { status: 0, stdout: `  ${UID} zsh\n  ${UID} gi` }],
    ["a read with a line that is no owner and name", { status: 0, stdout: `  ${UID} zsh\nPID COMMAND\n` }],
    ["a read with an owner and no name", { status: 0, stdout: `  ${UID} zsh\n  ${UID}\n` }],
  ];
  for (const [what, answer] of unanswered) {
    onDarwin(`every clear on ${what}, with no second read`, async () => {
      const { path, admin } = linkedWorktree();
      const index = lockAt(join(admin, "index.lock"));
      hooks.ps = () => answer;
      const { summary } = await clearOne(path);
      expect(summary).toMatchObject({ outcome: "done", removed: 0, skipped: { in_use_unknown: 1 } });
      expect(psReads()).toHaveLength(1);
      nothingDone(index);
    });
  }

  onDarwin("every clear on the real process read while a git run from an app bundle holds on", async (context) => {
    // The real /bin/ps: the kernel names the copy git, whatever folder it runs from, and the runner reads that name.
    // Homebrew's git is a real binary; /usr/bin/git is a shim that finds git by its own path.
    if (!existsSync("/opt/homebrew/bin/git")) return context.skip();
    const app = join(sb.root, "Probe.app", "Contents", "MacOS");
    mkdirSync(app, { recursive: true });
    copyFileSync(realpathSync("/opt/homebrew/bin/git"), join(app, "git"));
    chmodSync(join(app, "git"), 0o755);
    const child = spawn(join(app, "git"), ["-C", repo, "cat-file", "--batch"], { env: fixtureEnv(), stdio: ["pipe", "ignore", "ignore"] });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(execFileSync("/bin/ps", ["-o", "ucomm=", "-p", String(child.pid)], { encoding: "utf8" }).trim()).toBe("git");
      const { path, admin } = linkedWorktree();
      const index = lockAt(join(admin, "index.lock"));
      hooks.ps = () => undefined;
      const { summary } = await clearOne(path);
      expect(summary).toMatchObject({ outcome: "done", removed: 0, skipped: { git_running: 1 } });
      nothingDone(index);
    } finally {
      child.stdin!.end();
      child.kill("SIGKILL");
    }
  });

  onDarwin("every lock when one is not yet stale", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"), STALE_LOCK_AGE_MS - 60_000);
    const packed = lockAt(join(repo, ".git", "packed-refs.lock"));
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ outcome: "done", removed: 0, skipped: { recently_active: 1 } });
    nothingDone(index, packed);
  });

  onDarwin("a lock that is a symbolic link, and leaves what it names alone", async () => {
    const { path, admin } = linkedWorktree();
    const target = lockAt(join(sb.root, "elsewhere"));
    symlinkSync(target, join(admin, "index.lock"));
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ removed: 0, skipped: { symlink: 1 } });
    nothingDone(join(admin, "index.lock"), target);
  });

  onDarwin("a lock with another name elsewhere", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    linkSync(index, join(sb.root, "second-name"));
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ removed: 0, skipped: { hard_linked: 1 } });
    nothingDone(index);
  });

  onDarwin("a lock that is not a regular file", async () => {
    const { path, admin } = linkedWorktree();
    mkdirSync(join(admin, "index.lock"));
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ removed: 0, skipped: { not_regular: 1 } });
    nothingDone(join(admin, "index.lock"));
  });

  onDarwin("a lock another user owns", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    hooks.lstatAs = (at) => (at === index ? { uid: UID + 1 } : null);
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ removed: 0, skipped: { not_owned: 1 } });
    hooks.lstatAs = null;
    nothingDone(index);
  });

  onDarwin("a lock whose folder another user may write", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    chmodSync(admin, 0o777);
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ removed: 0, skipped: { writable_by_others: 1 } });
    nothingDone(index);
  });

  onDarwin("every lock when one carries a BSD flag", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    const packed = lockAt(join(repo, ".git", "packed-refs.lock"));
    setFlag(packed, "uchg");
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ removed: 0, skipped: { flagged: 1 } });
    nothingDone(index, packed);
  });

  onDarwin("every lock when a lock's folder carries an ACL", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    setAcl(admin, "everyone deny delete_child");
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ removed: 0, skipped: { flagged: 1 } });
    nothingDone(index);
  });

  onDarwin("when the row is not the repository git answers for", async () => {
    // A plain folder inside the main checkout: git answers with the main checkout's top, not the row.
    const path = join(repo, "plain");
    mkdirSync(path, { mode: 0o755 });
    const index = lockAt(join(repo, ".git", "index.lock"));
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
    nothingDone(index);
  });

  onDarwin("nothing when the run has exactly as many items left as the row has locks: it clears them all", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    const packed = lockAt(join(repo, ".git", "packed-refs.lock"));
    const { summary } = await clearOne(path, { max: { items: 2 } });
    expect(summary).toMatchObject({ outcome: "done", removed: 2, skipped: {} });
    expect([existsSync(index), existsSync(packed)]).toEqual([false, false]);
  });

  onDarwin("when the run has fewer items left than the row has locks", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    const packed = lockAt(join(repo, ".git", "packed-refs.lock"));
    const { summary } = await clearOne(path, { max: { items: 1 } });
    expect(summary).toMatchObject({ outcome: "bounded", reason: "item_limit", removed: 0 });
    nothingDone(index, packed);
  });

  onDarwin("nothing when the row has no lock left, and says so", async () => {
    const { path } = linkedWorktree();
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ outcome: "done", removed: 0, skipped: { gone: 1 } });
    expect(psReads()).toEqual([]);
  });
});

describe("clear_lock clears only the row's own locks", () => {
  const kept: Array<[string, (locks: { index: string; packed: string; admin: string }) => string]> = [
    ["the main checkout", () => repo],
    ["the main checkout's .git", () => join(repo, ".git")],
    ["a shared lock itself", ({ packed }) => packed],
    ["the worktree's own lock itself", ({ index }) => index],
    ["another file in the worktree's admin folder", ({ admin }) => join(admin, "HEAD")],
  ];
  for (const [what, held] of kept) {
    onDarwin(`refuses every lock when the keep list holds ${what}, though not the row`, async () => {
      const { path, admin } = siblingWorktree();
      const locks = { index: lockAt(join(admin, "index.lock")), packed: lockAt(join(repo, ".git", "packed-refs.lock")), admin };
      keep(held(locks));
      const { summary } = await clearOne(path);
      expect(summary).toMatchObject({ removed: 0, skipped: { protected: 1 } });
      nothingDone(locks.index, locks.packed);
      expect(hooks.spawned.filter((call) => call.file === "/usr/bin/find")).toEqual([]);
    });
  }

  onDarwin("clears a sibling worktree's own locks and the shared ones, and never the main checkout's index and HEAD", async () => {
    const { path, admin } = siblingWorktree();
    const own = lockAt(join(admin, "index.lock"));
    const packed = lockAt(join(repo, ".git", "packed-refs.lock"));
    const mainIndex = lockAt(join(repo, ".git", "index.lock"));
    const mainHead = lockAt(join(repo, ".git", "HEAD.lock"));
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ outcome: "done", removed: 2, skipped: {} });
    expect([existsSync(own), existsSync(packed), existsSync(mainIndex), existsSync(mainHead)]).toEqual([false, false, true, true]);
  });

  onDarwin("refuses a folder whose .git is a second name of a kept worktree's .git file, and leaves that worktree's locks", async () => {
    const { path: kept, admin } = siblingWorktree();
    const index = lockAt(join(admin, "index.lock"));
    const packed = lockAt(join(repo, ".git", "packed-refs.lock"));
    const elsewhere = join(sb.home, "dev", "elsewhere");
    mkdirSync(elsewhere, { mode: 0o755 });
    linkSync(join(kept, ".git"), join(elsewhere, ".git"));
    // Git takes the folder as the kept worktree, with the folder as its top; the admin folder's gitdir names the same file.
    expect(git(elsewhere, "rev-parse", "--absolute-git-dir").trim()).toBe(realpathSync(admin));
    expect(git(elsewhere, "rev-parse", "--show-toplevel").trim()).toBe(realpathSync(elsewhere));
    keep(kept);
    const { summary } = await clearOne(elsewhere);
    expect(summary).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
    nothingDone(index, packed);
  });

  onDarwin("clears a worktree git made with relative paths, reading its gitdir from its admin folder", async () => {
    const path = join(sb.home, "dev", "app-rel");
    git(repo, "worktree", "add", "-q", "--relative-paths", "-b", "work-rel", path);
    const admin = join(repo, ".git", "worktrees", "app-rel");
    expect(readFileSync(join(admin, "gitdir"), "utf8")).toMatch(/^\.\.\//);
    expect(readFileSync(join(path, ".git"), "utf8")).toMatch(/^gitdir: \.\.\//);
    const index = lockAt(join(admin, "index.lock"));
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(existsSync(index)).toBe(false);
  });

  onDarwin("pairs the row with its git folders before it reads any lock path", async () => {
    const { path, admin } = linkedWorktree("orig");
    const index = lockAt(join(admin, "index.lock"));
    const copy = join(repo, ".claude", "worktrees", "copy");
    execFileSync("/bin/cp", ["-R", path, copy]);
    const seen: string[] = [];
    hooks.lstatAs = (at) => {
      seen.push(at);
      return null;
    };
    const { summary } = await clearOne(copy);
    hooks.lstatAs = null;
    expect(summary).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
    // The folder checks and the pairing read the git folders; no lock path is read for a row that does not pair.
    expect(seen.some((at) => at.startsWith(realpathSync(admin)))).toBe(true);
    expect(seen.filter((at) => ["index.lock", "HEAD.lock", "config.lock", "packed-refs.lock", "shallow.lock"].includes(basename(at)))).toEqual([]);
    nothingDone(index);
  });

  /** Each builds a row whose git answers name git folders that are not its own, and returns the lock they would clear. */
  const unpaired: Array<[string, () => { row: string; lock: string; registered?: string[] }]> = [
    [
      "a folder whose .git file names another repository's git dir",
      () => {
        const other = makeRepo("other");
        const row = join(sb.home, "dev", "redirect");
        mkdirSync(row, { mode: 0o755 });
        writeFileSync(join(row, ".git"), `gitdir: ${join(other, ".git")}\n`);
        return { row, lock: lockAt(join(other, ".git", "index.lock")), registered: [repo, other] };
      },
    ],
    [
      "a copy of a linked worktree's folder, whose .git file still names the original's admin folder",
      () => {
        const { path, admin } = linkedWorktree("orig");
        const row = join(repo, ".claude", "worktrees", "copy");
        execFileSync("/bin/cp", ["-R", path, row]);
        return { row, lock: lockAt(join(admin, "index.lock")) };
      },
    ],
    [
      "a repository whose git dir lives elsewhere (--separate-git-dir)",
      () => {
        const row = join(repo, ".claude", "worktrees", "separate");
        mkdirSync(dirname(row), { recursive: true, mode: 0o755 });
        const gitDir = join(sb.home, "dev", "separate.git");
        git(join(sb.home, "dev"), "init", "-q", "-b", "main", `--separate-git-dir=${gitDir}`, row);
        return { row, lock: lockAt(join(gitDir, "index.lock")) };
      },
    ],
    [
      "a .git that is a link to another repository's .git",
      () => {
        const other = makeRepo("other");
        const row = join(repo, ".claude", "worktrees", "linked-git");
        mkdirSync(row, { recursive: true, mode: 0o755 });
        symlinkSync(join(other, ".git"), join(row, ".git"));
        return { row, lock: lockAt(join(other, ".git", "index.lock")), registered: [repo, other] };
      },
    ],
    [
      "an admin folder whose gitdir file names the row, not the row's .git",
      () => {
        const { path, admin } = linkedWorktree();
        writeFileSync(join(admin, "gitdir"), `${path}\n`);
        return { row: path, lock: lockAt(join(admin, "index.lock")) };
      },
    ],
    [
      "an admin folder whose gitdir file is a link to one that names the row's .git",
      () => {
        const { path, admin } = linkedWorktree();
        const named = join(sb.root, "gitdir-named");
        writeFileSync(named, `${join(path, ".git")}\n`);
        unlinkSync(join(admin, "gitdir"));
        symlinkSync(named, join(admin, "gitdir"));
        return { row: path, lock: lockAt(join(admin, "index.lock")) };
      },
    ],
    [
      "a .git folder whose commondir names another repository's git dir",
      () => {
        const other = makeRepo("other");
        const row = join(repo, ".claude", "worktrees", "borrowed");
        mkdirSync(join(row, ".git"), { recursive: true, mode: 0o755 });
        writeFileSync(join(row, ".git", "HEAD"), "ref: refs/heads/main\n");
        writeFileSync(join(row, ".git", "commondir"), `${join(other, ".git")}\n`);
        return { row, lock: lockAt(join(other, ".git", "packed-refs.lock")), registered: [repo, other] };
      },
    ],
    [
      "a .git that is a link to a file naming the row's own admin folder",
      () => {
        const { path, admin } = linkedWorktree();
        const moved = join(sb.root, "dot-git-file");
        execFileSync("/bin/mv", [join(path, ".git"), moved]);
        symlinkSync(moved, join(path, ".git"));
        return { row: path, lock: lockAt(join(admin, "index.lock")) };
      },
    ],
    [
      "a folder with no .git that an enclosing repository's core.worktree names",
      () => {
        const outer = makeRepo("outer");
        const row = join(outer, "sub");
        mkdirSync(row, { mode: 0o755 });
        git(outer, "config", "core.worktree", row);
        return { row, lock: lockAt(join(outer, ".git", "index.lock")), registered: [repo, outer] };
      },
    ],
    [
      "an admin folder outside the common dir's worktrees folder",
      () => {
        const { path, admin } = linkedWorktree();
        const elsewhere = join(repo, ".git", "elsewhere", "wt");
        mkdirSync(dirname(elsewhere), { recursive: true, mode: 0o755 });
        execFileSync("/bin/cp", ["-R", admin, elsewhere]);
        writeFileSync(join(path, ".git"), `gitdir: ${elsewhere}\n`);
        return { row: path, lock: lockAt(join(elsewhere, "index.lock")) };
      },
    ],
  ];
  onDarwin("refuses an admin folder whose gitdir file is another user's", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    const gitdir = lstatSync(join(admin, "gitdir"));
    hooks.fstatAs = (stats) => (stats.ino === gitdir.ino && stats.dev === gitdir.dev ? { uid: UID + 1 } : null);
    const { summary } = await clearOne(path);
    hooks.fstatAs = null;
    expect(summary).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
    nothingDone(index);
  });

  for (const [what, build] of unpaired) {
    onDarwin(`refuses ${what}`, async () => {
      const { row, lock, registered } = build();
      const { summary } = await clearOne(row, registered === undefined ? {} : { registeredCheckouts: registered });
      expect(summary).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
      nothingDone(lock);
    });
  }
});

describe("clear_lock refuses on the row itself", () => {
  onDarwin("when the keep list holds the row, or cannot be read", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    writeFileSync(join(sb.seorak, KEEP_FILE), JSON.stringify({ version: 1, paths: [path] }));
    expect((await clearOne(path)).summary).toMatchObject({ removed: 0, skipped: { protected: 1 } });
    writeFileSync(join(sb.seorak, KEEP_FILE), "not json");
    expect((await clearOne(path)).summary).toMatchObject({ removed: 0, skipped: { in_use_unknown: 1 } });
    nothingDone(index);
    expect(hooks.spawned).toEqual([]);
  });

  onDarwin("when the privacy guard keeps the row", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    const real = createPrivacyGuard({ platform: "darwin", home: sb.home });
    const privacyGuard = { ...real, isProtected: (at: string) => at === path || real.isProtected(at), resolve: (at: string) => (at === path ? null : real.resolve(at)) };
    const { summary } = await clearOne(path, { privacyGuard });
    expect(summary).toMatchObject({ removed: 0, skipped: { protected: 1 } });
    nothingDone(index);
  });

  onDarwin("when who owns the row cannot be told", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    mkdirSync(join(sb.home, ".claude"), { recursive: true });
    writeFileSync(join(sb.home, ".claude", "projects"), "");
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ removed: 0, skipped: { in_use_unknown: 1 } });
    nothingDone(index);
  });

  onDarwin("when the row is spelled through a link", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    const spelled = join(sb.home, "linked-wt");
    symlinkSync(path, spelled);
    const { summary } = await clearOne(spelled);
    expect(summary).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
    nothingDone(index);
  });

  onDarwin("when a lock's folder is another user's", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    hooks.lstatAs = (at) => (at === admin ? { uid: UID + 1 } : null);
    const { summary } = await clearOne(path);
    hooks.lstatAs = null;
    expect(summary).toMatchObject({ removed: 0, skipped: { not_owned: 1 } });
    nothingDone(index);
  });

  onDarwin("every lock when one cannot be read", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    const packed = lockAt(join(repo, ".git", "packed-refs.lock"));
    hooks.lstatFails = (at) => (at === index ? "EACCES" : null);
    const { summary } = await clearOne(path);
    hooks.lstatFails = null;
    expect(summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    nothingDone(index, packed);
  });

  onDarwin("when the privacy guard keeps a lock's folder", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    const real = createPrivacyGuard({ platform: "darwin", home: sb.home });
    const privacyGuard = { ...real, isProtected: (at: string) => at === admin || real.isProtected(at), resolve: (at: string) => (at === admin ? null : real.resolve(at)) };
    const { summary } = await clearOne(path, { privacyGuard });
    expect(summary).toMatchObject({ removed: 0, skipped: { protected: 1 } });
    nothingDone(index);
  });

  onDarwin("every lock when find gives no whole answer", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    const packed = lockAt(join(repo, ".git", "packed-refs.lock"));
    // Gone between its check and the read: find cannot read it, and exits non-zero.
    hooks.beforeTool = { name: "find", run: () => unlinkSync(index) };
    const { summary } = await clearOne(path);
    expect(summary).toMatchObject({ removed: 0, skipped: { flagged: 1 } });
    expect(psReads()).toEqual([]);
    nothingDone(packed);
  });
});

describe("clear_lock at the moment of the rename", () => {
  onDarwin("skips a lock it cannot set aside, untouched", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    hooks.beforeAside = () => chmodSync(admin, 0o555);
    const { summary, result } = await clearOne(path);
    chmodSync(admin, 0o755);
    expect(summary).toMatchObject({ removed: 0, skipped: { set_aside_failed: 1 } });
    expect(existsSync(index)).toBe(true);
    const aside = join(admin, `.seorak-reclaim-${result.runId}-1`);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ outcome: "skipped", reason: "set_aside_failed", setAside: null });
    expect(journal()).toEqual([{ open: aside, gitDir: true }]);
    // Nothing is there, so the next run forgets it.
    expect((await run()).remainders).toEqual([]);
    expect(journal()).toEqual([]);
  });

  onDarwin("reports a lock set aside that could not be unlinked, and names it until it is gone", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    hooks.afterAside = () => chmodSync(admin, 0o555);
    const { summary, result } = await clearOne(path);
    chmodSync(admin, 0o755);
    const aside = join(admin, `.seorak-reclaim-${result.runId}-1`);
    expect(summary).toMatchObject({ removed: 0, partial: 1, bytesFreed: 0 });
    expect(existsSync(index)).toBe(false);
    expect(existsSync(aside)).toBe(true);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ outcome: "partial", setAside: aside });
    expect((await run()).remainders).toEqual([aside]);
  });

  onDarwin("puts back a lock that changed after its check, without replacing anything, and skips it", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    hooks.beforeAside = (lock) => {
      unlinkSync(lock);
      writeFileSync(lock, "newer");
    };
    const { summary, result } = await clearOne(path);
    expect(summary).toMatchObject({ removed: 0, skipped: { lock_changed: 1 } });
    expect(readFileSync(index, "utf8")).toBe("newer");
    expect(lstatSync(index).nlink).toBe(1);
    expect(asideNames(admin)).toEqual([]);
    const aside = join(admin, `.seorak-reclaim-${result.runId}-1`);
    expect(journal()).toEqual([{ open: aside, gitDir: true }, { close: aside }]);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ outcome: "skipped", reason: "lock_changed", setAside: null });
  });

  onDarwin("leaves a changed lock set aside when git took the name again meanwhile, and reports it until it is gone", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    hooks.beforeAside = (lock) => {
      unlinkSync(lock);
      writeFileSync(lock, "newer");
    };
    hooks.afterAside = (lock) => writeFileSync(lock, "newest");
    const { summary, result } = await clearOne(path);
    const aside = join(admin, `.seorak-reclaim-${result.runId}-1`);
    expect(summary).toMatchObject({ removed: 0, skipped: { lock_changed: 1 } });
    expect(readFileSync(index, "utf8")).toBe("newest");
    expect(readFileSync(aside, "utf8")).toBe("newer");
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ outcome: "skipped", reason: "lock_changed", setAside: aside });
    expect(journal()).toEqual([{ open: aside, gitDir: true }]);

    // The next run names it, and never acts on it.
    const next = await run();
    expect(next.remainders).toEqual([aside]);
    expect(readFileSync(aside, "utf8")).toBe("newer");
    expect(journal()).toEqual([{ open: aside, gitDir: true }]);
    unlinkSync(aside);
    expect((await run()).remainders).toEqual([]);
    expect(journal()).toEqual([]);
  });

  // Each changes one thing the check compares, and nothing else.
  const changes: Array<[string, (lock: string) => void, "put_back" | "stranded"]> = [
    [
      "another file of the same size and time",
      (lock) => {
        const { mtime } = lstatSync(lock);
        unlinkSync(lock);
        writeFileSync(lock, LOCK_TEXT);
        utimesSync(lock, mtime, mtime);
      },
      "put_back",
    ],
    [
      "the same file grown, its time set back",
      (lock) => {
        const { mtime } = lstatSync(lock);
        appendFileSync(lock, "x");
        utimesSync(lock, mtime, mtime);
      },
      "put_back",
    ],
    [
      "the same file with an older time, still stale",
      (lock) => {
        const older = new Date(lstatSync(lock).mtimeMs - DAY_MS);
        utimesSync(lock, older, older);
      },
      "put_back",
    ],
    ["the same file given a second name", (lock) => linkSync(lock, join(sb.root, "second-name")), "put_back"],
    [
      "a link in its place",
      (lock) => {
        unlinkSync(lock);
        symlinkSync(join(sb.root, "nowhere"), lock);
      },
      "put_back",
    ],
    [
      "a folder in its place",
      (lock) => {
        unlinkSync(lock);
        mkdirSync(lock);
      },
      "stranded",
    ],
  ];
  for (const [what, change, ends] of changes) {
    onDarwin(`skips as changed ${what}, and ${ends === "put_back" ? "puts it back as it was" : "leaves it set aside"}`, async () => {
      const { path, admin } = linkedWorktree();
      const index = lockAt(join(admin, "index.lock"));
      let changed: import("node:fs").Stats | null = null;
      hooks.beforeAside = (lock) => {
        change(lock);
        changed = lstatSync(lock);
      };
      const { summary, result } = await clearOne(path);
      const aside = join(admin, `.seorak-reclaim-${result.runId}-1`);
      expect(summary).toMatchObject({ removed: 0, skipped: { lock_changed: 1 } });
      const at = ends === "put_back" ? index : aside;
      const left = lstatSync(at);
      // A link is put back as a new link to the same place; anything else as the same file.
      if (changed!.isSymbolicLink()) expect([left.isSymbolicLink(), readlinkSync(at)]).toEqual([true, join(sb.root, "nowhere")]);
      else expect([left.ino, left.size, left.mtimeMs, left.mode]).toEqual([changed!.ino, changed!.size, changed!.mtimeMs, changed!.mode]);
      if (ends === "put_back") {
        expect(existsSync(aside)).toBe(false);
        expect(journal()).toEqual([{ open: aside, gitDir: true }, { close: aside }]);
      } else {
        expect(existsSync(index)).toBe(false);
        expect(journal()).toEqual([{ open: aside, gitDir: true }]);
      }
    });
  }

  onDarwin("skips as changed a lock another user's by the time it moved", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    hooks.lstatAs = (at) => (basename(at).startsWith(".seorak-reclaim-") ? { uid: UID + 1 } : null);
    const { summary } = await clearOne(path);
    hooks.lstatAs = null;
    expect(summary).toMatchObject({ removed: 0, skipped: { lock_changed: 1 } });
    expect(readFileSync(index, "utf8")).toBe(LOCK_TEXT);
  });

  onDarwin("stops the run with every lock untouched when the run's lock is lost after the process read", async () => {
    const { path, admin } = linkedWorktree();
    const index = lockAt(join(admin, "index.lock"));
    const lock = actionRunnerLockPath(sb.seorak);
    queue(ledgerRow(path));
    hooks.ps = () => {
      writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAtMs: 1, token: "another run" }));
      return clean;
    };
    const result = await run();
    expect(result.error).not.toBeNull();
    expect(result.requests[0]).toMatchObject({ outcome: "failed", reason: "lock_lost", removed: 0 });
    nothingDone(index);
  });

  onDarwin("skips a lock already gone, as gone and not as an error", async () => {
    const { path, admin } = linkedWorktree();
    lockAt(join(admin, "index.lock"));
    hooks.beforeAside = (lock) => unlinkSync(lock);
    const { summary, result } = await clearOne(path);
    expect(summary).toMatchObject({ outcome: "done", removed: 0, skipped: { gone: 1 } });
    const aside = join(admin, `.seorak-reclaim-${result.runId}-1`);
    expect(journal()).toEqual([{ open: aside, gitDir: true }, { close: aside }]);
  });
});

describe("clear_lock in a dry run", () => {
  onDarwin("checks every lock and waits out git as a run would, then stops before the first rename, writing nothing", async () => {
    const { path, admin } = linkedWorktree();
    const common = join(repo, ".git");
    const index = lockAt(join(admin, "index.lock"));
    const packed = lockAt(join(common, "packed-refs.lock"));
    queue(ledgerRow(path));

    const dry = await run({ dryRun: true });

    expect(dry).toMatchObject({ refused: null, error: null, dryRun: true });
    expect(dry.requests).toEqual([
      expect.objectContaining({ outcome: "done", reason: null, removed: 0, bytesFreed: 0, skipped: {}, wouldAct: { items: 2, bytes: 2 * LOCK_TEXT.length } }),
    ]);
    // The wait for no git ran, as it does before a run's first rename.
    expect(psReads()).toHaveLength(1);
    nothingDone(index, packed);
    expect(asideNames(admin, common)).toEqual([]);
    expect(readdirSync(actionInboxDirectory(sb.seorak))).toHaveLength(1);
    for (const written of [actionAuditPath(sb.seorak), actionRemaindersPath(sb.seorak), actionRunnerLockPath(sb.seorak), actionTakenDirectory(sb.seorak)]) {
      expect(existsSync(written)).toBe(false);
    }
    // Held to the run's item bound as a run is: every lock or none.
    expect((await run({ dryRun: true, max: { items: 1 } })).requests[0]).toMatchObject({ outcome: "bounded", reason: "item_limit" });
    nothingDone(index, packed);

    const real = await run();
    expect(real.requests).toEqual([expect.objectContaining({ outcome: "done", removed: 2 })]);
    expect(existsSync(index)).toBe(false);
    expect(existsSync(packed)).toBe(false);
  });
});

describe("clear_lock's bounds", () => {
  it("fit inside the run's whole bound after its wall bound", () => {
    expect([GIT_PROCESS_READS, GIT_PROCESS_READ_TIMEOUT_MS, GIT_PROCESS_READ_SPACING_MS]).toEqual([10, 2_000, 200]);
    expect(GIT_PROCESS_READS_MAX_MS).toBe(GIT_PROCESS_READS * GIT_PROCESS_READ_TIMEOUT_MS + (GIT_PROCESS_READS - 1) * GIT_PROCESS_READ_SPACING_MS);
    expect(CLEAR_LOCK_TAIL_MS).toBe(GIT_EVIDENCE_TIMEOUT_MS + FLAG_READ_TIMEOUT_MS + GIT_PROCESS_READS_MAX_MS);
    expect(RECLAIM_RUN_LIMITS.wallMs + CLEAR_LOCK_TAIL_MS).toBeLessThanOrEqual(RECLAIM_RUN_MAX_MS);
  });

  onDarwin("hand git its one deadline and find its own", async () => {
    const { path, admin } = linkedWorktree();
    lockAt(join(admin, "index.lock"));
    await clearOne(path);
    const gitBounds = hooks.spawned.filter((call) => basename(call.file) === "git").map((call) => call.timeoutMs);
    expect(gitBounds.length).toBeGreaterThan(0);
    for (const bound of gitBounds) expect(bound).toBeLessThanOrEqual(GIT_EVIDENCE_TIMEOUT_MS);
    expect(psReads().map((call) => [call.file, call.args, call.timeoutMs])).toEqual([[PS, [...GIT_PROCESS_READ_ARGS], GIT_PROCESS_READ_TIMEOUT_MS]]);
    expect(GIT_PROCESS_READ_ARGS).toEqual(["-axo", "uid=,ucomm="]);
  });
});
