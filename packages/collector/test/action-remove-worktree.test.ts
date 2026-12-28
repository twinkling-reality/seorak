/*
 * `remove_worktree` on a linked worktree row (ADR 011 decision 8, U5b3b):
 * git's own `worktree remove`, never forced, once the row, git's answers,
 * what git ignores, and the flags and ACLs all hold.
 *
 * Every test runs in its own sandbox (fixtures/actions/sandbox.ts) with real
 * git repositories, a bare `origin` among them. The process snapshot, the
 * process table, and the classifier are fakes; the classifier's fingerprint is
 * made here, from git's own answers, as the scan makes it. Git and
 * `/usr/bin/find` run for real; the flag and ACL read is macOS's, so every
 * test that reaches it runs on darwin only. A test that sets a BSD flag, an
 * ACL or a mount takes it off again before the sandbox goes.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RESOURCE_ACTION_LIMITS, type ResourceNeedsReviewReason, type ResourceReason, type ResourceState } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remainderJournal } from "../src/actions/audit.ts";
import { writeActionRequest } from "../src/actions/inbox.ts";
import { worktreePlan } from "../src/actions/kinds.ts";
import {
  RECLAIM_RUN_LIMITS,
  RECLAIM_RUN_MAX_MS,
  WORKTREE_CHECK_TAIL_MS,
  WORKTREE_WRITE_TAIL_MS,
  runReclaim,
  type ReclaimRunOptions,
  type ReclaimRunResult,
} from "../src/actions/runner.ts";
import { WORKTREE_FLAG_READ_TIMEOUT_MS, WORKTREE_REMOVE_TIMEOUT_MS, reflogOnly, runWorktreeRemove, worktreeRemoveArgs } from "../src/actions/worktree.ts";
import { readOrCreateSalt } from "../src/git.ts";
import { resourceRefFor, servedResourceFingerprintFor } from "../src/local-resource-queries.ts";
import { actionAuditPath, actionInboxDirectory, actionRemaindersPath, actionRunnerLockPath, actionTakenDirectory } from "../src/paths.ts";
import { resourceFingerprint, type ClassifierEvidence } from "../src/resources/classifier.ts";
import { GIT_EVIDENCE_TIMEOUT_MS, createGitEvidenceSources, gatherGitEvidence, gitCaller } from "../src/resources/git-evidence.ts";
import { EMPTY_TREE_SHA1, GIT_ENVIRONMENT, parseWorktreeList } from "../src/resources/git.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import type { CaptureResult } from "../src/resources/platform/exec.ts";
import type { ProcessRecord, ProcessSnapshot } from "../src/resources/platform/types.ts";
import { createPrivacyGuard } from "../src/resources/privacy.ts";
import { PATH_ITEM_WALK_LIMITS } from "../src/actions/verify.ts";
import { readDrains } from "../src/actions/drained.ts";
import type { ResourceClassifier } from "../src/resources/query.ts";
import { RESOURCE_REMEASURE_MS, openResourceStore, openResourceStoreReadOnly, type ResourceRecord } from "../src/resources/store.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";
import { currentBytes, sampleRecord } from "./fixtures/resources/records.ts";

/**
 * `beforeSpawn` runs just before each tool the runner starts, with its file
 * and arguments; a test that sets it decides which call it acts on. `answer`
 * may stand in for one call's answer without starting it: `{ result: null }`
 * is a tool that did not finish in time or could not start. `spawned`
 * records every tool started, with the variables it adds to the minimal
 * environment. No production seam.
 */
const hooks = vi.hoisted(() => ({
  beforeSpawn: null as ((file: string, args: readonly string[]) => void) | null,
  answer: null as ((file: string, args: readonly string[]) => { result: CaptureResult | null } | undefined) | null,
  spawned: [] as Array<{ file: string; args: string[]; timeoutMs: number; env?: Readonly<Record<string, string>> | undefined }>,
}));
vi.mock("../src/resources/platform/exec.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/resources/platform/exec.ts")>();
  return {
    ...actual,
    runCapture: async (file: string, args: readonly string[], options: Parameters<typeof actual.runCapture>[2]) => {
      hooks.spawned.push({ file, args: [...args], timeoutMs: options.timeoutMs, env: options.env });
      hooks.beforeSpawn?.(file, args);
      const replaced = hooks.answer?.(file, args);
      if (replaced !== undefined) return replaced.result;
      return await actual.runCapture(file, args, options);
    },
  };
});

/**
 * Load-proof default git-evidence deadlines in this file: `checkWorktree` and
 * `fingerprintNow` run ~9 sequential real `/usr/bin/git` spawns against the
 * 2 s default budget, which can expire under parallel vitest load and turn an
 * expected refusal into `unverified`. Preserves `GIT_EVIDENCE_TIMEOUT_MS` and
 * every explicit `timeoutMs` unchanged.
 */
vi.mock("../src/resources/git-evidence.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/resources/git-evidence.ts")>();
  return {
    ...actual,
    createGitEvidenceSources: (input: Parameters<typeof actual.createGitEvidenceSources>[0]) =>
      actual.createGitEvidenceSources({ ...input, timeoutMs: input.timeoutMs ?? 15_000 }),
  };
});

const DAY_MS = 24 * 60 * 60_000;
/** Eight days ahead of the real clock: past a worktree's three-day quiet window, measured on ctime too. */
const NOW = new Date(Math.ceil(Date.now() / 1_000) * 1_000 + 8 * DAY_MS);
const UID = process.getuid!();
const onDarwin = it.runIf(process.platform === "darwin");
/** The module's git, and Homebrew's where this machine has it. */
const GITS: readonly string[] = ["/usr/bin/git", "/opt/homebrew/bin/git"].filter((path) => existsSync(path));

let sb: Sandbox;
let origin: string;
let repo: string;
let flagged: string[];
let acled: string[];
let mounted: string[];
/** Folders a test made unreadable, opened again before the sandbox goes. */
let closed: string[];
/** The fingerprint each row's classification gives now, made from git's answers when the row is queued. */
const fingerprints = new Map<string, string>();
beforeEach(() => {
  sb = sandbox();
  hooks.beforeSpawn = null;
  hooks.answer = null;
  hooks.spawned.length = 0;
  flagged = [];
  acled = [];
  mounted = [];
  closed = [];
  fingerprints.clear();
  origin = join(sb.home, "dev", "origin.git");
  mkdirSync(origin, { recursive: true, mode: 0o755 });
  git(origin, "init", "-q", "--bare", "-b", "main");
  repo = makeRepo("app");
});
afterEach(() => {
  hooks.beforeSpawn = null;
  hooks.answer = null;
  for (const path of closed) if (existsSync(path)) chmodSync(path, 0o755);
  for (const mount of mounted) {
    try {
      execFileSync("/usr/bin/hdiutil", ["detach", "-force", mount], { stdio: "ignore" });
    } catch {
      // Already gone.
    }
  }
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

function gitWith(binary: string, cwd: string, ...args: string[]): string {
  return execFileSync(binary, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: fixtureEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function git(cwd: string, ...args: string[]): string {
  return gitWith("/usr/bin/git", cwd, ...args);
}

function makeRepo(name: string, remote = true): string {
  const path = join(sb.home, "dev", name);
  mkdirSync(path, { recursive: true, mode: 0o755 });
  git(path, "init", "-q", "-b", "main");
  writeFileSync(join(path, "package.json"), "{}\n");
  writeFileSync(join(path, "a.txt"), "a\n");
  writeFileSync(join(path, ".gitignore"), "node_modules/\ndist/\ndata/\nbuild\n*.log\n.env\n.DS_Store\nnotes.txt\n");
  git(path, "add", "-A");
  git(path, "commit", "-q", "-m", "fixture");
  if (remote) {
    git(path, "remote", "add", "origin", origin);
    git(path, "push", "-q", "origin", "main");
  }
  return path;
}

interface Worktree {
  path: string;
  admin: string;
  branch: string;
}

/** A linked worktree of `at` where Claude Code keeps them, its branch pushed; its admin folder is `.git/worktrees/<name>`. */
function linkedWorktree(name = "wt", options: { at?: string; push?: boolean; folder?: string } = {}): Worktree {
  const at = options.at ?? repo;
  const path = join(at, ".claude", options.folder ?? "worktrees", name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  const branch = `work-${name}`;
  git(at, "worktree", "add", "-q", "-b", branch, path);
  if (options.push ?? true) git(path, "push", "-q", "-u", "origin", branch);
  return { path, admin: join(at, ".git", "worktrees", name), branch };
}

function setFlag(path: string, flag: "uchg" | "uappnd"): void {
  execFileSync("/usr/bin/chflags", [flag, path]);
  flagged.push(path);
}

function setAcl(path: string, entry = "everyone deny delete"): void {
  execFileSync("/bin/chmod", ["+a", entry, path]);
  acled.push(path);
}

/** The row as the scanner would have recorded it, `remove_worktree` offered. */
function ledgerRow(
  path: string,
  state: ResourceState = "safe",
  reasons: ResourceReason[] = ["recreatable_worktree"],
  root = repo,
  overrides: Partial<ResourceRecord> = {},
): string {
  const stats = lstatSync(path);
  const location = { type: "path" as const, path };
  const resourceId = resourceIdFor("worktree", location);
  const opened = openResourceStore({ directory: sb.seorak });
  if (!opened.ok) throw new Error(opened.reason);
  try {
    opened.store.writeState("pass", { completedAt: NOW.toISOString() }, NOW.toISOString());
    opened.store.upsertResource(
      sampleRecord({
        resourceId,
        kind: "worktree",
        tool: "claude-code",
        scope: "project",
        repoId: "a".repeat(64),
        location,
        root,
        device: stats.dev,
        inode: stats.ino,
        ruleId: null,
        pattern: "<repo>/worktree",
        classification: { state, reasons, checkedAt: NOW.toISOString(), fingerprint: "d".repeat(64) },
        fix: "remove_worktree",
        ...overrides,
      }),
    );
  } finally {
    opened.store.close();
  }
  return resourceId;
}

/**
 * The fingerprint the scan makes for the row now, written out here rather
 * than taken from worktree.ts: kind, real path, the recorded device, inode,
 * bytes and newest change, and git's HEAD, upstream and status digest.
 */
async function fingerprintNow(resourceId: string, binary?: string): Promise<string> {
  const store = openResourceStoreReadOnly(sb.seorak)!;
  try {
    const record = store.getResource(resourceId)!;
    if (record.location.type !== "path") throw new Error("not a path row");
    const sources = createGitEvidenceSources({ registeredCheckouts: [repo], cache: null, ...(binary === undefined ? {} : { git: binary }) });
    const gitEvidence = await gatherGitEvidence(record.location.path, sources, snapshot(), NOW.getTime());
    if (gitEvidence === null) throw new Error("git gave no evidence for the fixture");
    const evidence: ClassifierEvidence = {
      realPath: record.location.path,
      stat: null,
      placement: null,
      keep: null,
      processInside: null,
      appRunning: null,
      credentialFiles: null,
      synced: null,
      ownerEndedAtMs: null,
      git: gitEvidence,
      checkoutInside: null,
      restore: null,
      build: null,
      siblingExists: null,
      currentVersion: null,
      appRestartedSinceStaged: null,
    };
    return resourceFingerprint(record, evidence);
  } finally {
    store.close();
  }
}

let requestSeq = 0;
function queue(resourceId: string, fingerprint: string, acknowledged: readonly ResourceNeedsReviewReason[] = [], at = NOW): void {
  const salt = readOrCreateSalt(sb.seorak);
  requestSeq += 1;
  writeActionRequest(sb.seorak, {
    version: 1,
    requestRef: `req_${requestSeq.toString(16).padStart(32, "0")}`,
    queuedAt: new Date(at.getTime() - 1_000).toISOString(),
    expiresAt: new Date(at.getTime() - 1_000 + RESOURCE_ACTION_LIMITS.requestLifetimeMs).toISOString(),
    source: "http",
    action: "remove_worktree",
    resourceRef: resourceRefFor(salt, resourceId),
    resourceId,
    fingerprint: servedResourceFingerprintFor(salt, fingerprint),
    acknowledged: [...acknowledged],
  });
}

/** The row's own state and reasons, its fingerprint now, and `remove_worktree`: what the scan said, said again. */
const offered: ResourceClassifier = (record, at) => ({
  state: record.classification.state,
  reasons: record.classification.reasons,
  fingerprint: fingerprints.get(record.resourceId) ?? "e".repeat(64),
  checkedAt: at.toISOString(),
  fix: "remove_worktree",
  prevent: null,
});

function process_(pid: number, command: string): ProcessRecord {
  return { pid, ppid: 1, uid: UID, startedAtMs: NOW.getTime() - 60_000, command, rssBytes: 1, shell: false, stdioMcpServer: false };
}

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
    snapshot: async () => snapshot(),
    processTable: async () => [],
    processAlive: async () => false,
    ...options,
  };
  return await runReclaim(Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined)) as ReclaimRunOptions);
}

interface QueueOptions {
  state?: ResourceState;
  reasons?: ResourceReason[];
  acknowledged?: ResourceNeedsReviewReason[];
  git?: string;
  root?: string;
  at?: Date;
  /** Fields of the ledger row to set, over the fixture's. */
  record?: Partial<ResourceRecord>;
}

/** Record the row, make its fingerprint from git now, and queue its removal. */
async function queueRow(path: string, options: QueueOptions = {}): Promise<string> {
  const resourceId = ledgerRow(path, options.state, options.reasons, options.root, options.record);
  fingerprints.set(resourceId, await fingerprintNow(resourceId, options.git));
  queue(resourceId, fingerprints.get(resourceId)!, options.acknowledged ?? [], options.at);
  return resourceId;
}

/** Queue `path`'s removal and run, and report the request's summary and the run. */
async function removeOne(path: string, options: QueueOptions & { run?: RunOverrides } = {}) {
  await queueRow(path, options);
  const result = await run({ ...(options.git === undefined ? {} : { git: options.git }), ...options.run });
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
  worktree?: { admin: string; head: string | null; branch: string | null };
  [key: string]: unknown;
}

function audit(): AuditLine[] {
  const path = actionAuditPath(sb.seorak);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as AuditLine);
}

function journal(): Array<{ open?: string; close?: string; worktree?: boolean }> {
  const path = actionRemaindersPath(sb.seorak);
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

const isRemove = (args: readonly string[]) => args.includes("worktree") && args.includes("remove");
const removeSpawns = () => hooks.spawned.filter((call) => isRemove(call.args));
const branchExists = (name: string) => git(repo, "branch", "--list", name).trim().length > 0;

/** Nothing of the row was touched: it, its admin folder, and git's knowledge of it are all there, and git never ran the write. */
function untouched(tree: Worktree): void {
  expect(existsSync(tree.path)).toBe(true);
  expect(existsSync(tree.admin)).toBe(true);
  expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${tree.path}\n`);
  expect(removeSpawns().filter((call) => call.args.includes(tree.path))).toEqual([]);
  expect(audit().filter((line) => line.phase === "before" && line.location === tree.path)).toEqual([]);
}

/** Make a tracked file read changed to git's stat check, so `status` must read its content. */
function staleStat(path: string): void {
  const earlier = new Date(Date.now() - 60 * 60_000);
  utimesSync(path, earlier, earlier);
}

// ---------------------------------------------------------------------------

describe("remove_worktree removes a linked worktree with git's own command", () => {
  onDarwin("removes a clean, pushed linked worktree and its admin folder, keeps the branch, and records both before git runs", async () => {
    const tree = linkedWorktree();
    const head = git(tree.path, "rev-parse", "HEAD").trim();
    const common = join(repo, ".git");
    let atWrite: { audit: AuditLine[]; journal: ReturnType<typeof journal> } | null = null;
    hooks.beforeSpawn = (_file, args) => {
      if (isRemove(args)) atWrite = { audit: audit(), journal: journal() };
    };
    const { summary } = await removeOne(tree.path);
    expect(summary).toMatchObject({ outcome: "done", reason: null, removed: 1, partial: 0, skipped: {} });
    expect(summary.bytesFreed).toBeGreaterThan(0);
    expect(existsSync(tree.path)).toBe(false);
    expect(existsSync(tree.admin)).toBe(false);
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(tree.path);
    // The branch and its commit stay with the repository.
    expect(git(repo, "rev-parse", tree.branch).trim()).toBe(head);

    // The one write, exactly: never forced, in the common dir, the reader's options and environment, no hooks.
    expect(removeSpawns()).toEqual([
      {
        file: "git",
        args: [
          `--attr-source=${EMPTY_TREE_SHA1}`,
          "-C",
          common,
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.attributesFile=/dev/null",
          "-c",
          "core.hooksPath=/dev/null",
          // git's own last check (`status`, run by `worktree remove` in the row) sees every change, whatever the repository says.
          "-c",
          "status.showUntrackedFiles=normal",
          "-c",
          "core.untrackedCache=false",
          "-c",
          "core.fileMode=true",
          "-c",
          "core.checkStat=default",
          "-c",
          "core.trustctime=true",
          "-c",
          "core.ignoreCase=false",
          "worktree",
          "remove",
          "--",
          tree.path,
        ],
        timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
        env: GIT_ENVIRONMENT,
      },
    ]);
    expect(worktreeRemoveArgs({ row: tree.path, common })).toEqual(removeSpawns()[0]!.args);
    expect(hooks.spawned.flatMap((call) => call.args)).not.toContain("--force");
    expect(hooks.spawned.flatMap((call) => call.args)).not.toContain("-f");

    // Before git ran: the "before" line naming the row, its admin folder, HEAD and branch, and both journal entries.
    // The fixture's size is days old, at a top-level time that is not the row's: due, so no ledger size (U5c N2).
    const before = { phase: "before", location: tree.path, setAside: tree.path, ledgerPrivateBytes: null, worktree: { admin: tree.admin, head, branch: tree.branch } };
    expect(atWrite!.audit.filter((line) => line.phase === "before")).toEqual([expect.objectContaining(before)]);
    expect(atWrite!.journal).toEqual([
      { open: tree.path, worktree: true },
      { open: tree.admin, worktree: true },
    ]);
    expect(audit().filter((line) => line.phase === "after")).toEqual([
      expect.objectContaining({ location: tree.path, outcome: "removed", reason: null, setAside: null, bytesFreed: summary.bytesFreed, error: null }),
    ]);
    expect(journal().slice(2)).toEqual([{ close: tree.path }, { close: tree.admin }]);
  });

  onDarwin("removes a branch with commits on no remote, which stay with the branch, when the developer acknowledged them", async () => {
    const tree = linkedWorktree("ahead");
    writeFileSync(join(tree.path, "b.txt"), "b\n");
    git(tree.path, "add", "b.txt");
    git(tree.path, "commit", "-q", "-m", "unpushed");
    const head = git(tree.path, "rev-parse", "HEAD").trim();
    const { summary } = await removeOne(tree.path, { state: "needs_review", reasons: ["unpushed"], acknowledged: ["unpushed"] });
    expect(summary).toMatchObject({ outcome: "done", removed: 1 });
    expect(existsSync(tree.path)).toBe(false);
    expect(git(repo, "rev-parse", tree.branch).trim()).toBe(head);
  });

  onDarwin("removes a worktree whose tracked files have credential names: its commits keep them", async () => {
    const tree = linkedWorktree();
    writeFileSync(join(tree.path, "server.pem"), "fixture key\n");
    git(tree.path, "add", "server.pem");
    git(tree.path, "commit", "-q", "-m", "fixture key");
    git(tree.path, "push", "-q", "origin", tree.branch);
    expect((await removeOne(tree.path, { state: "needs_review", reasons: ["holds_credentials"], acknowledged: ["holds_credentials"] })).summary).toMatchObject({ removed: 1 });
    expect(git(repo, "show", `${tree.branch}:server.pem`)).toBe("fixture key\n");
  });

  onDarwin("removes a detached HEAD only when every commit it reaches is on a remote", async () => {
    const pushed = linkedWorktree("pushed");
    git(pushed.path, "checkout", "-q", "--detach");
    const ahead = linkedWorktree("ahead");
    git(ahead.path, "checkout", "-q", "--detach");
    git(ahead.path, "commit", "-q", "--allow-empty", "-m", "on no branch");
    const lost = git(ahead.path, "rev-parse", "HEAD").trim();

    expect((await removeOne(pushed.path)).summary).toMatchObject({ outcome: "done", removed: 1 });
    expect(existsSync(pushed.path)).toBe(false);

    hooks.spawned.length = 0;
    // Acknowledging `unpushed` changes nothing: on no branch, its commits would be lost.
    const { summary } = await removeOne(ahead.path, { state: "needs_review", reasons: ["unpushed"], acknowledged: ["unpushed"] });
    expect(summary).toMatchObject({ outcome: "done", removed: 0, skipped: { detached: 1 } });
    untouched(ahead);
    expect(git(ahead.path, "rev-parse", "HEAD").trim()).toBe(lost);
  });

  onDarwin("takes what git ignores when each entry is a dependency or build folder, .DS_Store, or an untracked folder holding only those", async () => {
    const tree = linkedWorktree();
    mkdirSync(join(tree.path, "node_modules", "left-pad"), { recursive: true });
    writeFileSync(join(tree.path, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
    mkdirSync(join(tree.path, "dist"));
    writeFileSync(join(tree.path, "dist", "app.js"), "built\n");
    writeFileSync(join(tree.path, ".DS_Store"), "finder\n");
    mkdirSync(join(tree.path, "packages", "web", "node_modules", "x"), { recursive: true });
    writeFileSync(join(tree.path, "packages", "web", "node_modules", "x", "i.js"), "x\n");
    const { summary } = await removeOne(tree.path);
    expect(summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(existsSync(tree.path)).toBe(false);
  });
});

describe("remove_worktree refuses what git's answers do not hold up", () => {
  it("refuses a worktree whose git reads otherwise than the request's fingerprint", async () => {
    const tree = linkedWorktree();
    const resourceId = await queueRow(tree.path);
    // After the request: a new commit moves HEAD.
    git(tree.path, "commit", "-q", "--allow-empty", "-m", "later");
    expect(fingerprints.get(resourceId)).toBeDefined();
    const result = await run();
    expect(result.requests.at(-1)).toMatchObject({ outcome: "done", removed: 0, skipped: { git_changed: 1 } });
    untouched(tree);
  });

  it("refuses a worktree whose HEAD moves between git's status and its worktree list", async () => {
    const tree = linkedWorktree();
    hooks.beforeSpawn = (_file, args) => {
      if (args.includes("list") && args.includes("--porcelain")) {
        hooks.beforeSpawn = null;
        git(tree.path, "commit", "-q", "--allow-empty", "-m", "between");
      }
    };
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { git_changed: 1 } });
    untouched(tree);
  });

  it("refuses a worktree with changes, acknowledged or not: git would refuse it too", async () => {
    const tree = linkedWorktree();
    writeFileSync(join(tree.path, "a.txt"), "changed\n");
    const { summary } = await removeOne(tree.path, { state: "needs_review", reasons: ["dirty"], acknowledged: ["dirty"] });
    expect(summary).toMatchObject({ removed: 0, skipped: { dirty: 1 } });
    untouched(tree);
  });

  it("refuses a locked worktree with its own reason, before git runs", async () => {
    const tree = linkedWorktree();
    git(repo, "worktree", "lock", tree.path);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { worktree_locked: 1 } });
    untouched(tree);
  });

  it("refuses the main checkout and a linked worktree of a repository not registered", async () => {
    // The main checkout is a registered checkout: protected as source before git is asked.
    expect((await removeOne(repo)).summary).toMatchObject({ removed: 0, skipped: { protected: 1 } });
    const other = makeRepo("other", false);
    const tree = linkedWorktree("wt", { at: other, push: false });
    expect((await removeOne(tree.path, { root: other })).summary).toMatchObject({ removed: 0, skipped: { unpaired: 1 } });
    expect(existsSync(tree.path)).toBe(true);
    expect(removeSpawns()).toEqual([]);
  });

  it("refuses an admin folder outside `<common>/worktrees`, which git's own list still shows", async () => {
    const tree = linkedWorktree();
    // A copy of the admin folder elsewhere in the repository, and the row's `.git` pointed at it.
    const copy = join(repo, ".git", "elsewhere", "wt");
    mkdirSync(dirname(copy), { recursive: true });
    execFileSync("/bin/cp", ["-R", tree.admin, copy]);
    writeFileSync(join(tree.path, ".git"), `gitdir: ${copy}\n`);
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${tree.path}\n`);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
    expect(existsSync(tree.path)).toBe(true);
    expect(removeSpawns()).toEqual([]);
  });

  it("refuses an admin folder whose gitdir file does not name the row's `.git`, or is not a regular file", async () => {
    const tree = linkedWorktree();
    const gitdir = join(tree.admin, "gitdir");
    const written = readFileSync(gitdir, "utf8");
    // The row itself, not its `.git`: git still lists the row.
    writeFileSync(gitdir, `${tree.path}\n`);
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${tree.path}\n`);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
    // A link to a file that names it: git follows it, the runner never does.
    const named = join(sb.root, "gitdir-target");
    writeFileSync(named, written);
    unlinkSync(gitdir);
    symlinkSync(named, gitdir);
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${tree.path}\n`);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
    // A NUL after the path: no path the runner reads, and git lists the row's `.git` in the row's place.
    unlinkSync(gitdir);
    writeFileSync(gitdir, `${written.trimEnd()}\0x\n`);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
    // Empty: it names the admin folder itself.
    writeFileSync(gitdir, "\n");
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
    expect(existsSync(tree.path)).toBe(true);
    expect(removeSpawns()).toEqual([]);
  });

  it("refuses a copy of a linked worktree's folder, whose .git file still names the original's admin folder", async () => {
    const tree = linkedWorktree();
    const copy = join(repo, ".claude", "worktrees", "wt-copy");
    execFileSync("/bin/cp", ["-R", tree.path, copy]);
    expect(git(copy, "rev-parse", "--absolute-git-dir").trim()).toBe(realpathSync(tree.admin));
    expect((await removeOne(copy)).summary).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
    expect(existsSync(copy)).toBe(true);
    untouched(tree);
  });

  it("refuses a worktree whose .git is a link to the file naming its admin folder", async () => {
    const tree = linkedWorktree();
    const moved = join(sb.root, "dot-git-file");
    execFileSync("/bin/mv", [join(tree.path, ".git"), moved]);
    symlinkSync(moved, join(tree.path, ".git"));
    expect(git(tree.path, "rev-parse", "--absolute-git-dir").trim()).toBe(realpathSync(tree.admin));
    // The row walk allows the row's own `.git` only as a regular file; the ledger's reader gives no evidence
    // for it either, so no fingerprint the scan made could match, and the pairing would refuse it too.
    const resourceId = ledgerRow(tree.path);
    fingerprints.set(resourceId, "f".repeat(64));
    queue(resourceId, "f".repeat(64));
    expect((await run()).requests.at(-1)).toMatchObject({ removed: 0, skipped: { checkout_inside: 1 } });
    untouched(tree);
  });

  it("refuses a folder whose .git is a second name of a worktree's .git file", async () => {
    const tree = linkedWorktree();
    const elsewhere = join(sb.home, "dev", "elsewhere");
    mkdirSync(elsewhere, { mode: 0o755 });
    for (const name of ["package.json", "a.txt", ".gitignore"]) writeFileSync(join(elsewhere, name), readFileSync(join(tree.path, name)));
    linkSync(join(tree.path, ".git"), join(elsewhere, ".git"));
    // Git takes the folder as the worktree, with the folder as its top, clean; the admin folder's gitdir names the same file.
    expect(git(elsewhere, "rev-parse", "--show-toplevel").trim()).toBe(realpathSync(elsewhere));
    expect(git(elsewhere, "status", "--porcelain")).toBe("");
    expect((await removeOne(elsewhere)).summary).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
    expect(existsSync(elsewhere)).toBe(true);
    untouched(tree);
  });

  it("refuses a worktree git's own list does not show, though its admin folder pairs with it", async () => {
    const tree = linkedWorktree();
    await queueRow(tree.path);
    const gitdir = join(tree.admin, "gitdir");
    const written = readFileSync(gitdir, "utf8");
    // Only while git lists worktrees does the admin folder name another place; it names the row again before the pairing reads it.
    hooks.beforeSpawn = (_file, args) => {
      if (args.includes("list") && args.includes("--porcelain")) writeFileSync(gitdir, `${join(sb.root, "gone", ".git")}\n`);
      if (args.includes("--ignored")) {
        writeFileSync(gitdir, written);
        hooks.beforeSpawn = null;
      }
    };
    expect((await run()).requests.at(-1)).toMatchObject({ removed: 0, skipped: { unpaired: 1 } });
    untouched(tree);
  });

  it("refuses a worktree whose top, as git names it when the runner asks, is another folder", async () => {
    const tree = linkedWorktree();
    const elsewhere = join(sb.home, "dev", "elsewhere");
    mkdirSync(elsewhere, { mode: 0o755 });
    for (const name of ["package.json", "a.txt", ".gitignore"]) writeFileSync(join(elsewhere, name), readFileSync(join(tree.path, name)));
    git(repo, "config", "extensions.worktreeConfig", "true");
    await queueRow(tree.path);
    // The runner's own rev-parse in the row, right after the evidence's in the registered checkout: only from then on
    // does git work elsewhere.
    const real = realpathSync(tree.path);
    hooks.spawned.length = 0;
    hooks.beforeSpawn = (_file, args) => {
      const previous = hooks.spawned.at(-2)?.args ?? [];
      if (args.includes("--show-toplevel") && previous.includes("--show-toplevel") && args[args.indexOf("-C") + 1] === real) {
        hooks.beforeSpawn = null;
        git(tree.path, "config", "--worktree", "core.worktree", elsewhere);
      }
    };
    expect((await run()).requests.at(-1)).toMatchObject({ removed: 0, skipped: { path_changed: 1 } });
    expect(hooks.beforeSpawn).toBeNull();
    git(tree.path, "config", "--worktree", "--unset", "core.worktree");
    untouched(tree);
  });

  it("refuses an admin folder another user could write", async () => {
    const tree = linkedWorktree();
    chmodSync(tree.admin, 0o777);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { writable_by_others: 1 } });
    chmodSync(tree.admin, 0o755);
    untouched(tree);
  });

  it("refuses a worktree holding a stale lock, whose fix is clear_lock", async () => {
    const tree = linkedWorktree();
    writeFileSync(join(tree.admin, "index.lock"), "");
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
  });

  it("refuses a worktree whose git works in another folder (`core.worktree`)", async () => {
    const tree = linkedWorktree();
    const elsewhere = join(sb.home, "dev", "elsewhere");
    mkdirSync(elsewhere, { mode: 0o755 });
    for (const name of ["package.json", "a.txt", ".gitignore"]) writeFileSync(join(elsewhere, name), readFileSync(join(tree.path, name)));
    git(repo, "config", "extensions.worktreeConfig", "true");
    git(tree.path, "config", "--worktree", "core.worktree", elsewhere);
    expect(git(tree.path, "rev-parse", "--show-toplevel").trim()).toBe(elsewhere);
    // The ledger's reader gives no evidence for it at all, so no fingerprint the scan made could match; the run asks again.
    const resourceId = ledgerRow(tree.path);
    fingerprints.set(resourceId, "f".repeat(64));
    queue(resourceId, "f".repeat(64));
    expect((await run()).requests.at(-1)).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
  });

  it("refuses an admin folder holding what is no file or folder", async () => {
    const tree = linkedWorktree();
    execFileSync("/usr/bin/mkfifo", [join(tree.admin, "pipe")]);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { in_use: 1 } });
    untouched(tree);
  });

  it("refuses a worktree larger than what is left of the run's bytes", async () => {
    const tree = linkedWorktree();
    expect((await removeOne(tree.path, { run: { max: { bytes: 1 } } })).summary).toMatchObject({ removed: 0, skipped: { byte_limit: 1 } });
    untouched(tree);
  });

  it("refuses a worktree holding refs of its own, whose commits may be nowhere else", async () => {
    const tree = linkedWorktree();
    git(tree.path, "commit", "-q", "--allow-empty", "-m", "kept by a worktree ref");
    git(tree.path, "update-ref", "refs/worktree/keep", "HEAD");
    git(tree.path, "reset", "-q", "--hard", "HEAD~1");
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { worktree_refs: 1 } });
    untouched(tree);
  });

  onDarwin("removes a worktree whose admin folder holds only empty ref folders, as a finished rebase leaves", async () => {
    const tree = linkedWorktree();
    mkdirSync(join(tree.admin, "refs", "rewritten"), { recursive: true });
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 1 });
    expect(existsSync(tree.admin)).toBe(false);
  });

  it("refuses a worktree a process works in, and one whose snapshot could not be taken", async () => {
    const tree = linkedWorktree();
    expect((await removeOne(tree.path, { run: { snapshot: async () => snapshot([process_(4242, "vim")], { 4242: tree.path }) } })).summary).toMatchObject({
      removed: 0,
      skipped: { in_use: 1 },
    });
    expect((await removeOne(tree.path, { run: { snapshot: async () => null } })).summary).toMatchObject({ removed: 0, skipped: { in_use_unknown: 1 } });
    untouched(tree);
  });

  it("refuses a change inside the three-day window, and inside 30 s when the developer acknowledged it as recent", async () => {
    const tree = linkedWorktree();
    // The run's clock one day after the fixture was made.
    const dayLater = new Date(Math.ceil(Date.now() / 1_000) * 1_000 + DAY_MS);
    const { summary } = await removeOne(tree.path, { at: dayLater, run: { now: () => dayLater } });
    expect(summary).toMatchObject({ removed: 0, skipped: { recently_active: 1 } });
    // Ten seconds after a change: inside even the acknowledged window.
    const changed = join(tree.path, "a.txt");
    const sameTimes = lstatSync(changed);
    utimesSync(changed, sameTimes.atime, sameTimes.mtime);
    const soon = new Date(lstatSync(changed).ctimeMs + 10_000);
    const again = await removeOne(tree.path, { state: "needs_review", reasons: ["recently_active"], acknowledged: ["recently_active"], at: soon, run: { now: () => soon } });
    expect(again.summary).toMatchObject({ removed: 0, skipped: { recently_active: 1 } });
    untouched(tree);
  });

  onDarwin("removes a change older than 30 s that the developer acknowledged as recent", async () => {
    const tree = linkedWorktree();
    const dayLater = new Date(Math.ceil(Date.now() / 1_000) * 1_000 + DAY_MS);
    const { summary } = await removeOne(tree.path, { state: "needs_review", reasons: ["recently_active"], acknowledged: ["recently_active"], at: dayLater, run: { now: () => dayLater } });
    expect(summary).toMatchObject({ removed: 1 });
  });
});

describe("remove_worktree refuses what git ignores unless each entry is one it may take", () => {
  const ignoredCases: Array<[string, (row: string) => void, string]> = [
    ["an ignored credential file", (row) => writeFileSync(join(row, ".env"), "SECRET=1\n"), "holds_credentials"],
    ["an ignored file of any other name", (row) => writeFileSync(join(row, "notes.txt"), "mine\n"), "ignored_entry"],
    ["an ignored log file", (row) => writeFileSync(join(row, "debug.log"), "log\n"), "ignored_entry"],
    ["an ignored folder no rule names", (row) => (mkdirSync(join(row, "data")), writeFileSync(join(row, "data", "set.csv"), "1\n")), "ignored_entry"],
    [
      "a credential name inside a dependency folder",
      (row) => (mkdirSync(join(row, "node_modules", "pkg"), { recursive: true }), writeFileSync(join(row, "node_modules", "pkg", "server.pem"), "pem\n")),
      "holds_credentials",
    ],
    [
      "a credential name inside a build folder",
      (row) => (mkdirSync(join(row, "dist", "keys"), { recursive: true }), writeFileSync(join(row, "dist", "keys", "id_rsa"), "key\n")),
      "holds_credentials",
    ],
    [
      "a repository inside a dependency folder",
      (row) => (mkdirSync(join(row, "node_modules", "pkg", ".git"), { recursive: true }), writeFileSync(join(row, "node_modules", "pkg", ".git", "HEAD"), "ref: refs/heads/main\n")),
      "checkout_inside",
    ],
    [
      "an untracked folder holding an ignored entry beside its dependency folder",
      (row) => {
        mkdirSync(join(row, "packages", "web", "node_modules"), { recursive: true });
        writeFileSync(join(row, "packages", "web", "node_modules", "i.js"), "x\n");
        writeFileSync(join(row, "packages", "web", "build.log"), "log\n");
      },
      "ignored_entry",
    ],
    ["a build folder that is a link", (row) => symlinkSync(sb.tmp, join(row, "build")), "ignored_entry"],
  ];
  for (const [name, make, reason] of ignoredCases) {
    it(`refuses ${name}`, async () => {
      const tree = linkedWorktree();
      make(tree.path);
      expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { [reason]: 1 } });
      untouched(tree);
    });
  }
});

describe("remove_worktree reads every flag and ACL git's delete would meet", () => {
  onDarwin("refuses a flag or an ACL anywhere in the row or its admin folder, or on either parent", async () => {
    const tree = linkedWorktree();
    mkdirSync(join(tree.path, "node_modules", "deep", "er"), { recursive: true });
    const deep = join(tree.path, "node_modules", "deep", "er", "x.js");
    writeFileSync(deep, "x\n");
    const cases: Array<[string, () => void]> = [
      ["a flagged file deep in an ignored folder", () => setFlag(deep, "uchg")],
      ["an ACL on a tracked file", () => setAcl(join(tree.path, "a.txt"))],
      ["an ACL in the admin folder", () => setAcl(join(tree.admin, "HEAD"))],
      ["an ACL on the row's parent", () => setAcl(dirname(tree.path))],
      ["an ACL on the admin folder's parent", () => setAcl(dirname(tree.admin))],
    ];
    for (const [name, make] of cases) {
      make();
      expect((await removeOne(tree.path)).summary, name).toMatchObject({ removed: 0, skipped: { flagged: 1 } });
      for (const path of flagged.splice(0)) execFileSync("/usr/bin/chflags", ["nouchg,nouappnd", path]);
      for (const path of acled.splice(0)) execFileSync("/bin/chmod", ["-N", path]);
    }
    untouched(tree);
    const reads = hooks.spawned.filter((call) => call.file === "/usr/bin/find");
    expect(reads).toHaveLength(cases.length);
    expect(reads.every((call) => call.timeoutMs === WORKTREE_FLAG_READ_TIMEOUT_MS)).toBe(true);
  });

  onDarwin("reads each parent itself only, even one whose name holds find's pattern characters", async () => {
    const tree = linkedWorktree("wt", { folder: "trees[a]*?" });
    const sibling = join(dirname(tree.path), "sibling");
    mkdirSync(sibling);
    writeFileSync(join(sibling, "f"), "f\n");
    setAcl(join(sibling, "f"));
    // Another worktree's admin folder, beside this one's.
    const other = linkedWorktree("other");
    setAcl(join(other.admin, "HEAD"));
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 1 });
    expect(existsSync(tree.path)).toBe(false);
  });

  onDarwin("refuses a volume mounted inside the row: git's delete would cross into it", async (context) => {
    const tree = linkedWorktree();
    const image = join(sb.root, "volume.dmg");
    const mount = join(tree.path, "mnt");
    mkdirSync(mount);
    try {
      execFileSync("/usr/bin/hdiutil", ["create", "-quiet", "-size", "1m", "-fs", "HFS+", "-volname", "seorak-test", image], { stdio: "ignore" });
      execFileSync("/usr/bin/hdiutil", ["attach", "-quiet", "-nobrowse", "-mountpoint", mount, image], { stdio: "ignore" });
    } catch {
      context.skip();
      return;
    }
    mounted.push(mount);
    writeFileSync(join(mount, "kept.txt"), "on another device\n");
    expect(lstatSync(mount).dev).not.toBe(lstatSync(tree.path).dev);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { mount_point: 1 } });
    untouched(tree);
    expect(readFileSync(join(mount, "kept.txt"), "utf8")).toBe("on another device\n");
  });
});

describe("no filter, monitor or hook a repository names runs", () => {
  /** A script that leaves `marker` behind when anything runs it, and passes its input through. */
  function trap(name: string, marker: string): string {
    const script = join(sb.root, `trap-${name}`);
    writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
    chmodSync(script, 0o755);
    return script;
  }

  for (const binary of GITS) {
    onDarwin(`a filter named by a tracked .gitattributes never runs, with ${binary}`, async () => {
      const marker = join(sb.root, "marker");
      writeFileSync(join(repo, ".gitattributes"), "* filter=mark\n");
      git(repo, "add", ".gitattributes");
      git(repo, "commit", "-q", "-m", "attributes");
      git(repo, "push", "-q", "origin", "main");
      const tree = linkedWorktree("filtered");
      const twin = linkedWorktree("twin");
      git(repo, "config", "filter.mark.clean", trap("clean", marker));
      git(repo, "config", "filter.mark.smudge", trap("smudge", marker));
      // The control: git's own status reads the tracked file and runs the filter.
      staleStat(join(twin.path, "a.txt"));
      gitWith(binary, twin.path, "status", "--porcelain");
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);

      const resourceId = await queueRow(tree.path, { git: binary });
      expect(fingerprints.get(resourceId)).toBeDefined();
      staleStat(join(tree.path, "a.txt"));
      const result = await run({ git: binary });
      expect(result.requests.at(-1)).toMatchObject({ removed: 1 });
      expect(removeSpawns()).toHaveLength(1);
      expect(removeSpawns()[0]!.file).toBe(binary);
      expect(existsSync(tree.path)).toBe(false);
      expect(existsSync(marker)).toBe(false);
    });

    onDarwin(`a filter named by an attributes file the repository's config names never runs, with ${binary}`, async () => {
      const marker = join(sb.root, "marker");
      const tree = linkedWorktree("filtered");
      const twin = linkedWorktree("twin");
      const attributes = join(sb.root, "attributes");
      writeFileSync(attributes, "* filter=mark\n");
      git(repo, "config", "core.attributesFile", attributes);
      git(repo, "config", "filter.mark.clean", trap("clean", marker));
      git(repo, "config", "filter.mark.smudge", trap("smudge", marker));
      staleStat(join(twin.path, "a.txt"));
      gitWith(binary, twin.path, "status", "--porcelain");
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);

      await queueRow(tree.path, { git: binary });
      staleStat(join(tree.path, "a.txt"));
      expect((await run({ git: binary })).requests.at(-1)).toMatchObject({ removed: 1 });
      expect(existsSync(tree.path)).toBe(false);
      expect(existsSync(marker)).toBe(false);
    });

    onDarwin(`a filesystem monitor the repository's config names never runs, with ${binary}`, async () => {
      const marker = join(sb.root, "marker");
      const tree = linkedWorktree("watched");
      const twin = linkedWorktree("twin");
      git(repo, "config", "core.fsmonitor", trap("fsmonitor", marker));
      staleStat(join(twin.path, "a.txt"));
      gitWith(binary, twin.path, "status", "--porcelain");
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);

      await queueRow(tree.path, { git: binary });
      staleStat(join(tree.path, "a.txt"));
      expect((await run({ git: binary })).requests.at(-1)).toMatchObject({ removed: 1 });
      expect(existsSync(tree.path)).toBe(false);
      expect(existsSync(marker)).toBe(false);
    });

    onDarwin(`no hook runs, from the repository's hooks folder or one its config names, with ${binary}`, async () => {
      const marker = join(sb.root, "marker");
      const tree = linkedWorktree("hooked");
      const twin = linkedWorktree("twin");
      const names = ["pre-commit", "post-commit", "post-checkout", "post-index-change", "reference-transaction", "post-rewrite", "pre-auto-gc", "post-merge"];
      const configured = join(sb.root, "hooks");
      mkdirSync(configured);
      for (const name of names) {
        for (const folder of [join(repo, ".git", "hooks"), configured]) {
          writeFileSync(join(folder, name), `#!/bin/sh\ntouch '${marker}'\n`);
          chmodSync(join(folder, name), 0o755);
        }
      }
      // The control: git's own commit runs them.
      gitWith(binary, twin.path, "commit", "-q", "--allow-empty", "-m", "control");
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);
      git(repo, "config", "core.hooksPath", configured);
      gitWith(binary, twin.path, "commit", "-q", "--allow-empty", "-m", "control");
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);

      await queueRow(tree.path, { git: binary });
      staleStat(join(tree.path, "a.txt"));
      expect((await run({ git: binary })).requests.at(-1)).toMatchObject({ removed: 1 });
      expect(existsSync(tree.path)).toBe(false);
      expect(existsSync(marker)).toBe(false);
    });

    onDarwin(`git never runs the write once the repository could make it run a filter, with ${binary}`, async () => {
      const marker = join(sb.root, "marker");
      const tree = linkedWorktree("late");
      git(repo, "config", "filter.mark.clean", trap("clean", marker));
      git(repo, "config", "filter.mark.smudge", trap("smudge", marker));
      await queueRow(tree.path, { git: binary });
      staleStat(join(tree.path, "a.txt"));
      // After every check and the flag read, before the precondition: info/attributes names the filter.
      hooks.beforeSpawn = (file) => {
        if (file !== "/usr/bin/find") return;
        hooks.beforeSpawn = null;
        mkdirSync(join(repo, ".git", "info"), { recursive: true });
        writeFileSync(join(repo, ".git", "info", "attributes"), "* filter=mark\n");
      };
      expect((await run({ git: binary })).requests.at(-1)).toMatchObject({ removed: 0, skipped: { unguarded: 1 } });
      untouched(tree);
      expect(existsSync(marker)).toBe(false);
    });

    onDarwin(`git never runs the write once the worktree's own git dir holds info/attributes, with ${binary}`, async () => {
      const marker = join(sb.root, "marker");
      const tree = linkedWorktree("late");
      git(repo, "config", "filter.mark.clean", trap("clean", marker));
      git(repo, "config", "filter.mark.smudge", trap("smudge", marker));
      await queueRow(tree.path, { git: binary });
      staleStat(join(tree.path, "a.txt"));
      // The precondition is asked in the row, so of its admin folder too, not only of the common dir.
      hooks.beforeSpawn = (file) => {
        if (file !== "/usr/bin/find") return;
        hooks.beforeSpawn = null;
        mkdirSync(join(tree.admin, "info"), { recursive: true });
        writeFileSync(join(tree.admin, "info", "attributes"), "* filter=mark\n");
      };
      expect((await run({ git: binary })).requests.at(-1)).toMatchObject({ removed: 0, skipped: { unguarded: 1 } });
      untouched(tree);
      expect(existsSync(marker)).toBe(false);
    });
  }
});

describe("remove_worktree's write, and what it leaves", () => {
  onDarwin("records git's refusal before it deleted anything, and closes both journal entries", async () => {
    const tree = linkedWorktree();
    hooks.beforeSpawn = (_file, args) => {
      if (isRemove(args)) git(repo, "worktree", "lock", tree.path);
    };
    const { summary } = await removeOne(tree.path);
    expect(summary).toMatchObject({ outcome: "done", removed: 0, partial: 0, skipped: { git_refused: 1 } });
    expect(existsSync(tree.path)).toBe(true);
    expect(existsSync(tree.admin)).toBe(true);
    expect(audit().filter((line) => line.phase === "after")).toEqual([expect.objectContaining({ outcome: "skipped", reason: "git_refused", setAside: null })]);
    expect(journal().slice(2)).toEqual([{ close: tree.path }, { close: tree.admin }]);
    // Nothing is left over for a later run to name.
    hooks.beforeSpawn = null;
    expect((await run()).remainders).toEqual([]);
  });

  onDarwin("names what git could not delete as a remainder, reported by every later run and never retried", async () => {
    const tree = linkedWorktree();
    const stuck = join(tree.path, "a.txt");
    hooks.beforeSpawn = (_file, args) => {
      if (isRemove(args)) setFlag(stuck, "uchg");
    };
    const { summary } = await removeOne(tree.path);
    expect(summary).toMatchObject({ outcome: "done", removed: 0, partial: 1 });
    expect(existsSync(stuck)).toBe(true);
    expect(existsSync(tree.admin)).toBe(false);
    expect(audit().filter((line) => line.phase === "after")).toEqual([
      expect.objectContaining({ outcome: "partial", setAside: tree.path, bytesFreed: 0, error: expect.stringMatching(/^git exited \d+; its admin folder is gone, and the row is still there, maybe in part$/) }),
    ]);
    expect(journal().slice(2)).toEqual([{ close: tree.admin }]);

    hooks.beforeSpawn = null;
    hooks.spawned.length = 0;
    const later = await run();
    expect(later.remainders).toEqual([tree.path]);
    expect(removeSpawns()).toEqual([]);
    expect(existsSync(stuck)).toBe(true);
  });

  onDarwin("stops before the write, touching nothing, when less than the write's bounds is left of the run's budget", async () => {
    const tree = linkedWorktree();
    let late = false;
    hooks.beforeSpawn = (file) => {
      if (file === "/usr/bin/find") late = true;
    };
    const { summary } = await removeOne(tree.path, {
      run: { clock: () => (late ? RECLAIM_RUN_MAX_MS - WORKTREE_WRITE_TAIL_MS + 1 : 0) },
    });
    expect(summary).toMatchObject({ outcome: "bounded", reason: "time_limit", left: 1, removed: 0 });
    untouched(tree);
  });

  onDarwin("reads a raised run's longer budget: the write starts where a run at the default wall bound stops", async () => {
    const tree = linkedWorktree();
    let late = false;
    hooks.beforeSpawn = (file) => {
      if (file === "/usr/bin/find") late = true;
    };
    // One more millisecond of wall bound is one more of budget, and exactly the write's bounds are left.
    const { summary, result } = await removeOne(tree.path, {
      run: { clock: () => (late ? RECLAIM_RUN_MAX_MS - WORKTREE_WRITE_TAIL_MS + 1 : 0), interactive: true, raise: { wallMs: RECLAIM_RUN_LIMITS.wallMs + 1 } },
    });
    expect(result.bounds).toMatchObject({ wallMs: RECLAIM_RUN_LIMITS.wallMs + 1, raised: ["wallMs"] });
    expect(summary).toMatchObject({ outcome: "done", removed: 1 });
    expect(existsSync(tree.path)).toBe(false);
  });

  onDarwin("checks a row in a dry run as a run would, and stops before git's write, writing nothing", async () => {
    const tree = linkedWorktree();
    await queueRow(tree.path);

    const dry = await run({ dryRun: true });

    expect(dry).toMatchObject({ refused: null, error: null, dryRun: true });
    expect(dry.requests).toEqual([expect.objectContaining({ outcome: "done", removed: 0, partial: 0, bytesFreed: 0, skipped: {}, wouldAct: { items: 1, bytes: expect.any(Number) } })]);
    expect(dry.requests[0]!.wouldAct!.bytes).toBeGreaterThan(0);
    untouched(tree);
    expect(removeSpawns()).toEqual([]);
    expect(readdirSync(actionInboxDirectory(sb.seorak))).toHaveLength(1);
    for (const written of [actionAuditPath(sb.seorak), actionRemaindersPath(sb.seorak), actionRunnerLockPath(sb.seorak), actionTakenDirectory(sb.seorak)]) {
      expect(existsSync(written)).toBe(false);
    }
    // Held to the run's budget as a run is.
    let late = false;
    hooks.beforeSpawn = (file) => {
      if (file === "/usr/bin/find") late = true;
    };
    const timed = await run({ dryRun: true, clock: () => (late ? RECLAIM_RUN_MAX_MS - WORKTREE_WRITE_TAIL_MS + 1 : 0) });
    expect(timed.requests[0]).toMatchObject({ outcome: "bounded", reason: "time_limit", left: 1 });
    expect(timed.requests[0]!.wouldAct).toBeUndefined();
    hooks.beforeSpawn = null;

    const real = await run();
    expect(real.requests).toEqual([expect.objectContaining({ outcome: "done", removed: 1 })]);
    expect(existsSync(tree.path)).toBe(false);
  });

  onDarwin("skips an unguarded linked worktree in a dry run without counting wouldAct or writing anything (U7b2 M30)", async () => {
    const marker = join(sb.root, "m30-marker");
    const tree = linkedWorktree("unguarded-dry");
    git(repo, "config", "filter.mark.clean", `touch "${marker}"`);
    git(repo, "config", "filter.mark.smudge", `touch "${marker}"`);
    await queueRow(tree.path);
    staleStat(join(tree.path, "a.txt"));
    hooks.beforeSpawn = (file) => {
      if (file !== "/usr/bin/find") return;
      hooks.beforeSpawn = null;
      mkdirSync(join(repo, ".git", "info"), { recursive: true });
      writeFileSync(join(repo, ".git", "info", "attributes"), "* filter=mark\n");
    };

    const dry = await run({ dryRun: true });

    expect(dry).toMatchObject({ refused: null, error: null, dryRun: true });
    expect(dry.requests).toEqual([
      expect.objectContaining({ outcome: "done", removed: 0, partial: 0, bytesFreed: 0, skipped: { unguarded: 1 } }),
    ]);
    expect(dry.requests[0]!.wouldAct).toBeUndefined();
    untouched(tree);
    expect(existsSync(marker)).toBe(false);
    expect(removeSpawns()).toEqual([]);
    expect(readdirSync(actionInboxDirectory(sb.seorak))).toHaveLength(1);
    for (const written of [actionAuditPath(sb.seorak), actionRemaindersPath(sb.seorak), actionRunnerLockPath(sb.seorak), actionTakenDirectory(sb.seorak)]) {
      expect(existsSync(written)).toBe(false);
    }
  });

  it("holds every bound before the write inside the run's budget, and the write's bounds after it", () => {
    expect(RECLAIM_RUN_LIMITS.wallMs + WORKTREE_CHECK_TAIL_MS).toBeLessThanOrEqual(RECLAIM_RUN_MAX_MS);
    expect(WORKTREE_WRITE_TAIL_MS).toBe(GIT_EVIDENCE_TIMEOUT_MS + WORKTREE_REMOVE_TIMEOUT_MS);
    expect(WORKTREE_REMOVE_TIMEOUT_MS).toBe(30_000);
    expect(RECLAIM_RUN_MAX_MS).toBe(142_000);
  });

  it("is built on macOS only, for a worktree row only, and never for a synced one", async () => {
    const tree = linkedWorktree();
    expect((await removeOne(tree.path, { run: { platform: "linux" } })).summary).toMatchObject({ outcome: "skipped", reason: "not_built" });
    expect((await removeOne(tree.path, { state: "needs_review", reasons: ["synced"], acknowledged: ["synced"] })).summary).toMatchObject({
      outcome: "skipped",
      reason: "not_built",
    });
    expect(worktreePlan({ kind: "dependencies", location: { type: "path", path: tree.path } })).toEqual({ ok: false, reason: "not_built" });
    expect(worktreePlan({ kind: "worktree", location: { type: "path", path: tree.path } })).toEqual({ ok: true, quietMs: 3 * DAY_MS, credentialNames: "allow" });
    untouched(tree);
  });
});

describe("the remainder journal keeps a worktree's entries wherever they are", () => {
  it("opens, reads back, keeps through a rewrite, and closes a worktree or admin folder in no root", () => {
    const path = join(sb.seorak, "remainders.jsonl");
    const row = join(sb.home, "dev", "app", ".claude", "worktrees", "wt");
    const admin = join(sb.home, "dev", "app", ".git", "worktrees", "wt");
    const first = remainderJournal(path, UID, [sb.tmp]);
    first.open(row, { worktree: true });
    first.open(admin, { worktree: true });
    expect(() => first.open(join(sb.home, "elsewhere"))).toThrow();
    expect(() => first.open("relative/path", { worktree: true })).toThrow();
    expect(() => first.open("/", { worktree: true })).toThrow();
    first.close(admin);

    const second = remainderJournal(path, UID, [sb.tmp]);
    expect(second.read()).toEqual([row]);
    expect(second.inRoots(row)).toBe(true);
    second.rewrite([row]);
    expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify({ open: row, worktree: true })}\n`);
    const third = remainderJournal(path, UID, [sb.tmp]);
    expect(third.read()).toEqual([row]);
    third.close(row);
    expect(remainderJournal(path, UID, [sb.tmp]).read()).toEqual([]);
    // A worktree line that is no absolute, normalized path is no entry.
    const unnormalized = join(row, "..") + "/../wt";
    writeFileSync(path, [{ open: "relative/wt", worktree: true }, { open: unnormalized, worktree: true }].map((line) => JSON.stringify(line) + "\n").join(""));
    expect(remainderJournal(path, UID, [sb.tmp]).read()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The U5b3b audit's fix round (F1, F2, F3, F6, F8, and the tests its mutants asked for)
// ---------------------------------------------------------------------------

function commitFile(tree: Worktree, name: string, text: string, message: string, binary = "/usr/bin/git"): void {
  writeFileSync(join(tree.path, name), text);
  gitWith(binary, tree.path, "add", name);
  gitWith(binary, tree.path, "commit", "-q", "-m", message);
}

/** A sequence editor for `rebase -i`, as a script in the sandbox. */
function sequenceEditor(script: string): string {
  const path = join(sb.root, `sequence-${(requestSeq += 1)}`);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

function gitEditing(cwd: string, env: Record<string, string>, ...args: string[]): string {
  return execFileSync("/usr/bin/git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: { ...fixtureEnv(), ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** `main` moves on, pushed. */
function advanceMain(): void {
  writeFileSync(join(repo, "main.txt"), `main ${(requestSeq += 1)}\n`);
  git(repo, "add", "main.txt");
  git(repo, "commit", "-q", "-m", "main moves");
  git(repo, "push", "-q", "origin", "main");
}

describe("F1: a repository nested anywhere in the row refuses, but the row's own .git file", () => {
  for (const binary of GITS) {
    onDarwin(`refuses a repository nested in a tracked folder, whose own history is found nowhere else, with ${binary}`, async () => {
      mkdirSync(join(repo, "lib"));
      writeFileSync(join(repo, "lib", "x.txt"), "x\n");
      git(repo, "add", "lib/x.txt");
      git(repo, "commit", "-q", "-m", "lib");
      git(repo, "push", "-q", "origin", "main");
      const tree = linkedWorktree();
      const lib = join(tree.path, "lib");
      // A repository in `lib` whose working files are exactly what the outer one tracks there, with a commit of its own.
      gitWith(binary, lib, "init", "-q", "-b", "main");
      gitWith(binary, lib, "add", "x.txt");
      gitWith(binary, lib, "commit", "-q", "-m", "inner");
      gitWith(binary, lib, "checkout", "-q", "-b", "feature");
      writeFileSync(join(lib, "z.txt"), "z\n");
      gitWith(binary, lib, "add", "z.txt");
      gitWith(binary, lib, "commit", "-q", "-m", "only here");
      gitWith(binary, lib, "checkout", "-q", "main");
      const only = gitWith(binary, lib, "rev-parse", "feature").trim();
      // git sees nothing: it never lists a `.git` inside a tracked folder.
      expect(gitWith(binary, tree.path, "status", "--porcelain", "--untracked-files=all", "--ignored")).toBe("");

      const { summary } = await removeOne(tree.path, { git: binary });
      expect(summary).toMatchObject({ outcome: "done", removed: 0, skipped: { checkout_inside: 1 } });
      untouched(tree);
      expect(gitWith(binary, lib, "cat-file", "-t", only).trim()).toBe("commit");
    });
  }

  onDarwin("refuses a linked worktree nested in the row, even one git ignores", async () => {
    const tree = linkedWorktree();
    // git reads info/exclude from the common dir: the row's `.claude/` is ignored, not untracked.
    writeFileSync(join(repo, ".git", "info", "exclude"), ".claude/\n", { flag: "a" });
    const inner = join(tree.path, ".claude", "worktrees", "inner");
    mkdirSync(dirname(inner), { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", "inner", inner);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { checkout_inside: 1 } });
    untouched(tree);
    expect(existsSync(join(inner, ".git"))).toBe(true);
  });

  onDarwin("refuses a .git name of any case below the row, and a bare repository's shape", async () => {
    const tree = linkedWorktree();
    mkdirSync(join(tree.path, "vendor", "x", ".GIT"), { recursive: true });
    writeFileSync(join(tree.path, "vendor", "x", ".GIT", "HEAD"), "ref: refs/heads/main\n");
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { checkout_inside: 1 } });
    untouched(tree);

    const bare = linkedWorktree("bare");
    git(bare.path, "init", "-q", "--bare", join(bare.path, "store"));
    expect((await removeOne(bare.path)).summary).toMatchObject({ removed: 0, skipped: { checkout_inside: 1 } });
    untouched(bare);
  });
});

describe("F8: a row git lists more than once refuses", () => {
  for (const locked of [true, false]) {
    onDarwin(`refuses a row its worktree list names twice, the second entry ${locked ? "locked" : "unlocked"}`, async () => {
      const tree = linkedWorktree();
      const copy = join(dirname(tree.admin), "wt-copy");
      cpSync(tree.admin, copy, { recursive: true });
      if (locked) writeFileSync(join(copy, "locked"), "kept\n");
      expect(git(repo, "worktree", "list", "--porcelain").split(`worktree ${tree.path}\n`).length - 1).toBe(2);
      expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unpaired: 1 } });
      untouched(tree);
      expect(existsSync(copy)).toBe(true);
    });
  }
});

describe("F3: git's own last check sees every change, whatever the repository's config says", () => {
  for (const binary of GITS) {
    onDarwin(`an untracked file written as git starts stops it under status.showUntrackedFiles=no, with ${binary}`, async () => {
      const tree = linkedWorktree();
      git(repo, "config", "status.showUntrackedFiles", "no");
      const late = join(tree.path, "late-work.txt");
      hooks.beforeSpawn = (_file, args) => {
        if (isRemove(args)) writeFileSync(late, "mine\n");
      };
      const { summary } = await removeOne(tree.path, { git: binary });
      expect(summary).toMatchObject({ removed: 0, partial: 0, skipped: { git_refused: 1 } });
      expect(readFileSync(late, "utf8")).toBe("mine\n");
      expect(existsSync(tree.admin)).toBe(true);
    });

    onDarwin(`a changed file mode stops it under core.fileMode=false, which hides it from the ledger too, with ${binary}`, async () => {
      const tree = linkedWorktree();
      git(repo, "config", "core.fileMode", "false");
      chmodSync(join(tree.path, "a.txt"), 0o755);
      expect(gitWith(binary, tree.path, "status", "--porcelain")).toBe("");
      const { summary } = await removeOne(tree.path, { git: binary });
      expect(summary).toMatchObject({ removed: 0, partial: 0, skipped: { git_refused: 1 } });
      expect(statSync(join(tree.path, "a.txt")).mode & 0o111).not.toBe(0);
    });

    for (const [key, value] of [
      ["core.checkStat", "minimal"],
      ["core.trustctime", "false"],
    ] as const) {
      onDarwin(`an edit of the same size with its time put back is never deleted under ${key}=${value}, with ${binary}`, async () => {
        const tree = linkedWorktree();
        git(repo, "config", key, value);
        const file = join(tree.path, "a.txt");
        // The index holds a time well before its own, so git trusts the stat fields it is told to compare and reads no content.
        const past = new Date("2020-01-01T00:00:00Z");
        utimesSync(file, past, past);
        gitWith(binary, tree.path, "update-index", "--refresh");
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        writeFileSync(file, "b\n");
        utimesSync(file, past, past);
        expect(gitWith(binary, tree.path, "status", "--porcelain")).toBe("");
        const { summary } = await removeOne(tree.path, { git: binary });
        expect(summary).toMatchObject({ removed: 0, partial: 0, skipped: { git_refused: 1 } });
        expect(readFileSync(file, "utf8")).toBe("b\n");
      });
    }
  }
});

/** Whether a folder tells two names apart by case alone, as Linux and a case-sensitive APFS volume do. */
function caseSensitive(folder: string): boolean {
  const probe = join(folder, "case-probe");
  writeFileSync(probe, "");
  try {
    return !existsSync(join(folder, "CASE-PROBE"));
  } finally {
    unlinkSync(probe);
  }
}

describe("RC1: git's own last check sees an untracked name that differs from a tracked one only in case", () => {
  const INSENSITIVE = "the temp folder is case-insensitive (a default macOS volume), so no untracked A.TXT can sit beside the tracked a.txt";

  /** A pushed linked worktree in a repository whose config says core.ignoreCase=true, holding an untracked A.TXT git's status does not list. */
  function caseShadowed(binary: string): { tree: Worktree; file: string } {
    const tree = linkedWorktree();
    git(repo, "config", "core.ignoreCase", "true");
    const file = join(tree.path, "A.TXT");
    writeFileSync(file, "mine\n");
    expect(readFileSync(join(tree.path, "a.txt"), "utf8")).not.toBe("mine\n");
    expect(gitWith(binary, tree.path, "status", "--porcelain", "--untracked-files=all")).toBe("");
    return { tree, file };
  }

  it("the write pins core.ignoreCase=false for git's last check, on every platform", () => {
    const args = worktreeRemoveArgs({ row: join(repo, ".claude", "worktrees", "wt"), common: join(repo, ".git") });
    const pinned = args.flatMap((arg, index) => (args[index - 1] === "-c" ? [arg] : []));
    expect(pinned).toContain("core.ignoreCase=false");
    expect(pinned.filter((value) => value.toLowerCase().startsWith("core.ignorecase="))).toEqual(["core.ignoreCase=false"]);
    expect(args.indexOf("core.ignoreCase=false")).toBeLessThan(args.indexOf("worktree"));
  });

  for (const binary of GITS) {
    // The write alone: the runner refuses `remove_worktree` off darwin (`not_built`), so this is the test CI's linux runs.
    it(`the write refuses and keeps an untracked A.TXT beside a tracked a.txt under core.ignoreCase=true, with ${binary}`, async (context) => {
      if (!caseSensitive(repo)) context.skip(INSENSITIVE);
      const { tree, file } = caseShadowed(binary);
      const result = await runWorktreeRemove({ row: tree.path, common: join(repo, ".git") }, { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS, git: binary });
      expect(result?.status).toBe(128);
      expect(readFileSync(file, "utf8")).toBe("mine\n");
      expect(existsSync(tree.admin)).toBe(true);
    });

    onDarwin(`through the runner: an untracked A.TXT beside a tracked a.txt is never deleted under core.ignoreCase=true, with ${binary}`, async (context) => {
      if (!caseSensitive(repo)) context.skip(INSENSITIVE);
      const { tree, file } = caseShadowed(binary);
      const { summary } = await removeOne(tree.path, { git: binary });
      expect(summary).toMatchObject({ removed: 0, partial: 0, skipped: { git_refused: 1 } });
      expect(readFileSync(file, "utf8")).toBe("mine\n");
      expect(existsSync(tree.admin)).toBe(true);
    });
  }
});

describe("F2: a commit only this worktree's HEAD reflog names refuses", () => {
  const scenarios: Array<[string, (tree: Worktree) => void, "refuse" | "remove"]> = [
    ["commits on the branch, pushed", (t) => (commitFile(t, "b.txt", "b\n", "b"), commitFile(t, "c.txt", "c\n", "c"), git(t.path, "push", "-q", "origin", t.branch)), "remove"],
    [
      "an amend, twice, force-pushed",
      (t) => {
        commitFile(t, "b.txt", "b\n", "b");
        git(t.path, "push", "-q", "origin", t.branch);
        writeFileSync(join(t.path, "b.txt"), "b2\n");
        git(t.path, "commit", "-q", "-a", "--amend", "-m", "b amended");
        writeFileSync(join(t.path, "b.txt"), "b3\n");
        git(t.path, "commit", "-q", "-a", "--amend", "-m", "b amended again");
        git(t.path, "push", "-q", "-f", "origin", t.branch);
      },
      "remove",
    ],
    [
      "a linear rebase onto a moved main, force-pushed",
      (t) => {
        commitFile(t, "b.txt", "b\n", "b");
        commitFile(t, "c.txt", "c\n", "c");
        git(t.path, "push", "-q", "origin", t.branch);
        advanceMain();
        git(t.path, "rebase", "-q", "main");
        git(t.path, "push", "-q", "-f", "origin", t.branch);
      },
      "remove",
    ],
    [
      "a fixup in an interactive rebase, force-pushed",
      (t) => {
        commitFile(t, "b.txt", "b\n", "b");
        commitFile(t, "c.txt", "c\n", "c");
        commitFile(t, "d.txt", "d\n", "d");
        git(t.path, "push", "-q", "origin", t.branch);
        advanceMain();
        gitEditing(t.path, { GIT_SEQUENCE_EDITOR: sequenceEditor(`sed -i '' '2s/^pick/fixup/' "$1"`) }, "rebase", "-q", "-i", "main");
        git(t.path, "push", "-q", "-f", "origin", t.branch);
      },
      "remove",
    ],
    [
      "a rebase stopped to edit, amended, continued, force-pushed",
      (t) => {
        commitFile(t, "b.txt", "b\n", "b");
        commitFile(t, "c.txt", "c\n", "c");
        git(t.path, "push", "-q", "origin", t.branch);
        gitEditing(t.path, { GIT_SEQUENCE_EDITOR: sequenceEditor(`sed -i '' '1s/^pick/edit/' "$1"`) }, "rebase", "-q", "-i", "main");
        writeFileSync(join(t.path, "b.txt"), "b edited\n");
        git(t.path, "commit", "-q", "-a", "--amend", "-m", "b edited");
        gitEditing(t.path, { GIT_EDITOR: "true" }, "rebase", "--continue");
        git(t.path, "push", "-q", "-f", "origin", t.branch);
      },
      "remove",
    ],
    [
      "a squash and a reword, force-pushed",
      (t) => {
        commitFile(t, "b.txt", "b\n", "b");
        commitFile(t, "c.txt", "c\n", "c");
        commitFile(t, "d.txt", "d\n", "d");
        git(t.path, "push", "-q", "origin", t.branch);
        gitEditing(t.path, { GIT_SEQUENCE_EDITOR: sequenceEditor(`sed -i '' -e '2s/^pick/squash/' -e '3s/^pick/reword/' "$1"`), GIT_EDITOR: "true" }, "rebase", "-q", "-i", "main");
        git(t.path, "push", "-q", "-f", "origin", t.branch);
      },
      "remove",
    ],
    [
      "a reset --hard and a new commit, force-pushed",
      (t) => {
        commitFile(t, "b.txt", "b\n", "b");
        git(t.path, "push", "-q", "origin", t.branch);
        git(t.path, "reset", "-q", "--hard", "HEAD~1");
        commitFile(t, "c.txt", "c\n", "c");
        git(t.path, "push", "-q", "-f", "origin", t.branch);
      },
      "remove",
    ],
    [
      "a pull --rebase over a commit pushed from elsewhere",
      (t) => {
        commitFile(t, "b.txt", "b\n", "b");
        git(t.path, "push", "-q", "origin", t.branch);
        const clone = join(sb.home, "dev", "clone");
        git(sb.home, "clone", "-q", "-b", t.branch, origin, clone);
        writeFileSync(join(clone, "x.txt"), "x\n");
        git(clone, "add", "x.txt");
        git(clone, "commit", "-q", "-m", "from elsewhere");
        git(clone, "push", "-q", "origin", t.branch);
        commitFile(t, "c.txt", "c\n", "c");
        git(t.path, "pull", "-q", "--rebase", "origin", t.branch);
        git(t.path, "push", "-q", "origin", t.branch);
      },
      "remove",
    ],
    [
      "a cherry-pick from another branch, pushed",
      (t) => {
        git(repo, "branch", "picked", "main");
        git(t.path, "switch", "-q", "picked");
        commitFile(t, "p.txt", "p\n", "p");
        const picked = git(t.path, "rev-parse", "HEAD").trim();
        git(t.path, "push", "-q", "origin", "picked");
        git(t.path, "switch", "-q", t.branch);
        git(t.path, "cherry-pick", picked);
        git(t.path, "push", "-q", "origin", t.branch);
      },
      "remove",
    ],
    [
      "a merge of main into the branch, pushed",
      (t) => {
        commitFile(t, "b.txt", "b\n", "b");
        advanceMain();
        git(t.path, "merge", "-q", "--no-edit", "main");
        git(t.path, "push", "-q", "origin", t.branch);
      },
      "remove",
    ],
    [
      "a rebase started and aborted",
      (t) => {
        commitFile(t, "b.txt", "b\n", "b");
        git(t.path, "push", "-q", "origin", t.branch);
        advanceMain();
        gitEditing(t.path, { GIT_SEQUENCE_EDITOR: sequenceEditor(`sed -i '' '1s/^pick/edit/' "$1"`) }, "rebase", "-q", "-i", "main");
        git(t.path, "rebase", "--abort");
      },
      "remove",
    ],
    [
      "a rebase with a conflict resolved, force-pushed",
      (t) => {
        commitFile(t, "main.txt", "branch side\n", "touches main.txt");
        git(t.path, "push", "-q", "origin", t.branch);
        advanceMain();
        try {
          git(t.path, "rebase", "-q", "main");
        } catch {
          writeFileSync(join(t.path, "main.txt"), "resolved\n");
          git(t.path, "add", "main.txt");
          gitEditing(t.path, { GIT_EDITOR: "true" }, "rebase", "--continue");
        }
        git(t.path, "push", "-q", "-f", "origin", t.branch);
      },
      "remove",
    ],
    [
      "a switch to another branch and back",
      (t) => {
        git(t.path, "switch", "-q", "-c", "other");
        commitFile(t, "o.txt", "o\n", "o");
        git(t.path, "push", "-q", "origin", "other");
        git(t.path, "switch", "-q", t.branch);
      },
      "remove",
    ],
    ["a detached HEAD at the remote branch, with no commit, and back", (t) => (git(t.path, "checkout", "-q", `origin/${t.branch}`), git(t.path, "checkout", "-q", t.branch)), "remove"],
    [
      "a detached commit then kept on a new branch",
      (t) => {
        git(t.path, "checkout", "-q", "--detach");
        commitFile(t, "d.txt", "d\n", "detached");
        git(t.path, "switch", "-q", "-c", "keep");
        git(t.path, "switch", "-q", t.branch);
      },
      "remove",
    ],
    [
      "a detached commit pushed by hand to a remote branch",
      (t) => {
        git(t.path, "checkout", "-q", "--detach");
        commitFile(t, "d.txt", "d\n", "detached");
        git(t.path, "push", "-q", "origin", "HEAD:refs/heads/saved");
        git(t.path, "fetch", "-q", "origin");
        git(t.path, "checkout", "-q", t.branch);
      },
      "remove",
    ],
    [
      "a detached commit another worktree has since checked out",
      (t) => {
        git(t.path, "checkout", "-q", "--detach");
        commitFile(t, "d.txt", "d\n", "detached");
        const d = git(t.path, "rev-parse", "HEAD").trim();
        git(t.path, "checkout", "-q", t.branch);
        const other = join(sb.home, "dev", "app", ".claude", "worktrees", "holder");
        git(repo, "worktree", "add", "-q", "--detach", other, d);
      },
      "remove",
    ],
    [
      "a commit on a detached HEAD, left by a checkout",
      (t) => {
        git(t.path, "checkout", "-q", "--detach");
        commitFile(t, "d.txt", "d\n", "detached");
        git(t.path, "checkout", "-q", t.branch);
      },
      "refuse",
    ],
    [
      "a detached commit cherry-picked onto the pushed branch",
      (t) => {
        git(t.path, "checkout", "-q", "--detach");
        commitFile(t, "d.txt", "d\n", "detached");
        const d = git(t.path, "rev-parse", "HEAD").trim();
        git(t.path, "checkout", "-q", t.branch);
        git(t.path, "cherry-pick", "-x", d);
        git(t.path, "push", "-q", "origin", t.branch);
      },
      "refuse",
    ],
    [
      "a merge made on a detached HEAD, left by a checkout",
      (t) => {
        advanceMain();
        git(t.path, "checkout", "-q", "--detach");
        commitFile(t, "d.txt", "d\n", "detached");
        git(t.path, "push", "-q", "origin", "HEAD:refs/heads/saved");
        git(t.path, "fetch", "-q", "origin");
        git(t.path, "merge", "-q", "--no-edit", "main");
        git(t.path, "checkout", "-q", t.branch);
      },
      "refuse",
    ],
  ];
  for (const [name, make, expected] of scenarios) {
    onDarwin(`${expected === "refuse" ? "refuses" : "removes"} a worktree after ${name}`, async () => {
      const tree = linkedWorktree();
      make(tree);
      const { summary } = await removeOne(tree.path);
      if (expected === "refuse") {
        expect(summary).toMatchObject({ outcome: "done", removed: 0, skipped: { reflog_only: 1 } });
        untouched(tree);
      } else {
        expect(summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
        expect(existsSync(tree.path)).toBe(false);
      }
    });
  }

  onDarwin("counts a commit a branch reflog names only as where it moved from, as an expiry leaves its first line", async () => {
    const tree = linkedWorktree();
    commitFile(tree, "b.txt", "b\n", "b");
    commitFile(tree, "c.txt", "c\n", "c");
    // The branch's reflog keeps only its last line: b is named there only as the old value.
    const branchLog = join(repo, ".git", "logs", "refs", "heads", tree.branch);
    const lines = readFileSync(branchLog, "utf8").trimEnd().split("\n");
    writeFileSync(branchLog, `${lines.at(-1)}\n`);
    // Unpushed and acknowledged: b and c stay with the branch, so nothing is only in this worktree's reflog.
    const { summary } = await removeOne(tree.path, { state: "needs_review", reasons: ["unpushed"], acknowledged: ["unpushed"] });
    expect(summary).toMatchObject({ removed: 1, skipped: {} });
    expect(existsSync(tree.path)).toBe(false);
  });

  onDarwin("reads around another reflog it cannot trust, which only adds questions", async () => {
    const garbled = linkedWorktree("garbled");
    writeFileSync(join(garbled.admin, "logs", "HEAD"), "not a reflog line\n", { flag: "a" });
    const tree = linkedWorktree();
    const branchLog = join(repo, ".git", "logs", "refs", "heads", tree.branch);
    writeFileSync(`${branchLog}.real`, readFileSync(branchLog));
    rmSync(branchLog);
    symlinkSync(`${branchLog}.real`, branchLog);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 1, skipped: {} });
    expect(existsSync(tree.path)).toBe(false);
  });

  onDarwin("refuses a repository whose refs are in a reftable, where no reflog file is there to read", async () => {
    const tree = linkedWorktree();
    mkdirSync(join(repo, ".git", "reftable"));
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
  });

  onDarwin("refuses its own reflog with a line it cannot read, and no whole answer from git", async () => {
    const garbled = linkedWorktree("garbled");
    writeFileSync(join(garbled.admin, "logs", "HEAD"), "not a reflog line\n", { flag: "a" });
    expect((await removeOne(garbled.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(garbled);

    const answers = [null, { status: 128, stdout: "", stderr: "fatal\n" } as CaptureResult, { status: 0, stdout: "many\n", stderr: "" } as CaptureResult];
    for (const [index, result] of answers.entries()) {
      const asked = linkedWorktree(`asked${index}`);
      git(asked.path, "checkout", "-q", "--detach");
      // A commit of its own: the same commit made in another worktree would be named by that one's reflog.
      commitFile(asked, "d.txt", `d ${index}\n`, "detached");
      const d = git(asked.path, "rev-parse", "HEAD").trim();
      // On a remote, so git's own answer would let it go, but named by no reflog that stays, so git is asked about it.
      git(asked.path, "-c", "core.logAllRefUpdates=false", "push", "-q", "origin", `HEAD:refs/heads/saved-${asked.branch}`);
      git(asked.path, "checkout", "-q", asked.branch);
      hooks.answer = (_file, args) => (args.includes("rev-list") && args.includes(d) ? { result } : undefined);
      expect((await removeOne(asked.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
      expect(hooks.spawned.some((spawn) => spawn.args.includes("rev-list") && spawn.args.includes(d))).toBe(true);
      hooks.answer = null;
      untouched(asked);
    }
  });

  onDarwin("refuses a reflog it cannot read, and more candidates than it asks git about", async () => {
    const linked = linkedWorktree("linked");
    const own = join(linked.admin, "logs", "HEAD");
    writeFileSync(join(linked.admin, "logs", "HEAD.real"), readFileSync(own));
    rmSync(own);
    symlinkSync(join(linked.admin, "logs", "HEAD.real"), own);
    expect((await removeOne(linked.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(linked);

    const many = linkedWorktree("many");
    git(many.path, "checkout", "-q", "--detach");
    for (let i = 0; i < 65; i += 1) git(many.path, "commit", "-q", "--allow-empty", "-m", `detached ${i}`);
    git(many.path, "checkout", "-q", many.branch);
    expect((await removeOne(many.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(many);
  });
});

describe("U5b3c: check X counts as kept only the refs a worktree's removal leaves in place", () => {
  const ACKNOWLEDGED = { state: "needs_review", reasons: ["unpushed"], acknowledged: ["unpushed"] } satisfies QueueOptions;

  /** Check X alone, for `tree`, as the runner asks it. */
  async function checkX(tree: Worktree, uid = UID): Promise<boolean | null> {
    const call = gitCaller(createGitEvidenceSources({ registeredCheckouts: [repo], cache: null }));
    const worktrees = parseWorktreeList(git(repo, "worktree", "list", "--porcelain", "-z"))!;
    return await reflogOnly(tree.path, { path: tree.admin, stats: lstatSync(tree.admin) }, join(repo, ".git"), uid, call, worktrees);
  }

  /** A commit of the worktree's own on a detached HEAD, on no branch, tag or remote; HEAD is left there. */
  function detachedCommit(tree: Worktree, label: string): string {
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, `${label}.txt`, `${label}\n`, label);
    return git(tree.path, "rev-parse", "HEAD").trim();
  }

  /** How `rev-list --not --all` counts `oid` from the row: 0 is a commit it would call kept. */
  const countNotAll = (tree: Worktree, oid: string): string => git(tree.path, "rev-list", "--count", oid, "--not", "--all").trim();

  // What a removal takes with the row: its own HEAD, refs/worktree and refs/bisect. `--all` keeps each; check X keeps none.
  onDarwin("counts a commit only the row's own detached HEAD reaches as unsafe, which rev-list --all would call kept", async () => {
    const tree = linkedWorktree();
    const c = detachedCommit(tree, "c");
    expect(countNotAll(tree, c)).toBe("0");
    expect(await checkX(tree)).toBe(true);
    // Through the runner, the detached rule refuses it first.
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { detached: 1 } });
    untouched(tree);
  });

  for (const ref of ["refs/worktree/keep", "refs/bisect/bad"]) {
    onDarwin(`counts a commit only the row's own ${ref} keeps as unsafe, which rev-list --all would call kept`, async () => {
      const tree = linkedWorktree();
      const d = detachedCommit(tree, "d");
      git(tree.path, "update-ref", ref, d);
      git(tree.path, "checkout", "-q", tree.branch);
      expect(countNotAll(tree, d)).toBe("0");
      expect(await checkX(tree)).toBe(true);
      // Check X refuses it before the admin folder's own refs are read.
      expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { reflog_only: 1 } });
      untouched(tree);
    });
  }

  onDarwin("refuses a commit only the stash keeps: the narrower question costs a refusal there, never a loss", async () => {
    const tree = linkedWorktree();
    const x = detachedCommit(tree, "x");
    writeFileSync(join(tree.path, "a.txt"), "stashed\n");
    git(tree.path, "stash", "-q");
    git(tree.path, "checkout", "-q", tree.branch);
    expect(countNotAll(tree, x)).toBe("0");
    expect(await checkX(tree)).toBe(true);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { reflog_only: 1 } });
    untouched(tree);
  });

  onDarwin("removes a worktree whose detached commit a tag keeps", async () => {
    const tree = linkedWorktree();
    const kept = detachedCommit(tree, "t");
    git(tree.path, "tag", "kept", kept);
    git(tree.path, "checkout", "-q", tree.branch);
    expect(await checkX(tree)).toBe(false);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 1, skipped: {} });
    expect(git(repo, "rev-parse", "--verify", "-q", "refs/tags/kept").trim()).toBe(kept);
  });

  onDarwin("removes a worktree whose detached commit only a remote branch holds, named by no reflog that stays", async () => {
    const tree = linkedWorktree();
    const pushed = detachedCommit(tree, "r");
    git(tree.path, "-c", "core.logAllRefUpdates=false", "push", "-q", "origin", `HEAD:refs/heads/saved-${tree.branch}`);
    git(tree.path, "checkout", "-q", tree.branch);
    expect(await checkX(tree)).toBe(false);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 1, skipped: {} });
    expect(hooks.spawned.some((spawn) => spawn.args.includes("rev-list") && spawn.args.includes(pushed))).toBe(true);
  });

  // RC2: commits a rewrite or a merge left on the worktree's own branch, which stays, are not lost with the row.
  const branchKept: Array<[string, (t: Worktree) => void]> = [
    [
      "a pull --rebase replaying two local commits onto a moved main",
      (t) => {
        commitFile(t, "b.txt", "b\n", "b");
        commitFile(t, "c.txt", "c\n", "c");
        advanceMain();
        git(t.path, "pull", "-q", "--rebase", "origin", "main");
      },
    ],
    [
      "an amend at a rebase stop that is not the last",
      (t) => {
        commitFile(t, "b.txt", "b\n", "b");
        commitFile(t, "c.txt", "c\n", "c");
        gitEditing(t.path, { GIT_SEQUENCE_EDITOR: sequenceEditor(`sed -i '' '1s/^pick/edit/' "$1"`) }, "rebase", "-q", "-i", "main");
        writeFileSync(join(t.path, "b.txt"), "b edited\n");
        git(t.path, "commit", "-q", "-a", "--amend", "-m", "b edited");
        gitEditing(t.path, { GIT_EDITOR: "true" }, "rebase", "--continue");
      },
    ],
    [
      "a local topic branch merged with --no-ff and then deleted",
      (t) => {
        git(t.path, "switch", "-q", "-c", "topic");
        commitFile(t, "t1.txt", "t1\n", "t1");
        commitFile(t, "t2.txt", "t2\n", "t2");
        git(t.path, "switch", "-q", t.branch);
        git(t.path, "merge", "-q", "--no-ff", "--no-edit", "topic");
        git(t.path, "branch", "-q", "-d", "topic");
      },
    ],
  ];
  for (const [name, make] of branchKept) {
    onDarwin(`removes an acknowledged unpushed branch after ${name}: its commits stay with the branch`, async () => {
      const tree = linkedWorktree();
      make(tree);
      expect(git(tree.path, "status", "--porcelain")).toBe("");
      const tip = git(tree.path, "rev-parse", "HEAD").trim();
      expect(await checkX(tree)).toBe(false);
      expect((await removeOne(tree.path, ACKNOWLEDGED)).summary).toMatchObject({ removed: 1, skipped: {} });
      expect(existsSync(tree.path)).toBe(false);
      expect(git(repo, "rev-parse", "--verify", "-q", `refs/heads/${tree.branch}`).trim()).toBe(tip);
    });
  }

  onDarwin("refuses a pushed worktree that held a topic branch squash-merged and deleted: the topic's commits are on no branch, tag or remote (RC3)", async () => {
    const tree = linkedWorktree();
    git(tree.path, "switch", "-q", "-c", "topic");
    commitFile(tree, "t1.txt", "t1\n", "t1");
    commitFile(tree, "t2.txt", "t2\n", "t2");
    git(tree.path, "push", "-q", "origin", "topic");
    git(tree.path, "switch", "-q", tree.branch);
    git(repo, "merge", "-q", "--squash", "topic");
    git(repo, "commit", "-q", "-m", "topic, squashed");
    git(repo, "push", "-q", "origin", "main");
    git(repo, "push", "-q", "origin", "--delete", "topic");
    git(repo, "fetch", "-q", "--prune", "origin");
    git(repo, "branch", "-q", "-D", "topic");
    expect(await checkX(tree)).toBe(true);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { reflog_only: 1 } });
    untouched(tree);
  });

  onDarwin("refuses a detached commit its own reflog names only as where HEAD moved from, once its own entry was deleted by hand (RC4)", async () => {
    const tree = linkedWorktree();
    const d = detachedCommit(tree, "d");
    git(tree.path, "checkout", "-q", tree.branch);
    git(tree.path, "reflog", "delete", "HEAD@{1}");
    const lines = readFileSync(join(tree.admin, "logs", "HEAD"), "utf8").trim().split("\n").map((line) => line.split(" "));
    expect(lines.some((fields) => fields[1] === d)).toBe(false);
    expect(lines.some((fields) => fields[0] === d)).toBe(true);
    expect(await checkX(tree)).toBe(true);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { reflog_only: 1 } });
    untouched(tree);
  });

  onDarwin("refuses an amend made on a detached HEAD at a pushed commit, then left: only its `commit (amend)` entry names it (Q16)", async () => {
    const tree = linkedWorktree();
    git(tree.path, "checkout", "-q", "--detach");
    git(tree.path, "commit", "-q", "--amend", "-m", "amended");
    expect(readFileSync(join(tree.admin, "logs", "HEAD"), "utf8")).toContain("\tcommit (amend): amended\n");
    // Still there, only the amend entry names it: check X asks about it, though the detached rule would refuse first.
    expect(await checkX(tree)).toBe(true);
    git(tree.path, "checkout", "-q", tree.branch);
    expect(await checkX(tree)).toBe(true);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { reflog_only: 1 } });
    untouched(tree);
  });

  onDarwin("asks git about no zero object id, even where no reflog that stays names one to take it off the list", async () => {
    const tree = linkedWorktree();
    // Every reflog that stays loses its lines naming the zero id, as an expiry can leave them; this worktree's own keeps its first.
    const zero = /^0+ /;
    const surviving = [join(repo, ".git", "logs", "HEAD")];
    const walk = (folder: string): void => {
      for (const name of readdirSync(folder)) {
        const path = join(folder, name);
        if (lstatSync(path).isDirectory()) walk(path);
        else surviving.push(path);
      }
    };
    walk(join(repo, ".git", "logs", "refs"));
    for (const path of surviving) {
      const kept = readFileSync(path, "utf8").split("\n").filter((line) => line !== "" && !zero.test(line) && !/^[0-9a-f]+ 0+ /.test(line));
      writeFileSync(path, kept.length === 0 ? "" : `${kept.join("\n")}\n`);
    }
    expect(readFileSync(join(tree.admin, "logs", "HEAD"), "utf8")).toMatch(/^0+ /);
    expect(await checkX(tree)).toBe(false);
    expect(hooks.spawned.some((spawn) => spawn.args.includes("rev-list") && spawn.args.some((arg) => /^0+$/.test(arg)))).toBe(false);
  });

  onDarwin("reads its own reflog only when this user owns it (Q11)", async () => {
    const tree = linkedWorktree();
    expect(await checkX(tree)).toBe(false);
    expect(await checkX(tree, UID + 1)).toBeNull();
  });
});

describe("U5b3c F1: a symbolic ref that resolves per worktree leaves check X no answer", () => {
  /** Check X alone, for `tree`, with `binary` as the runner's git. */
  async function checkX(tree: Worktree, binary: string): Promise<boolean | null> {
    const call = gitCaller(createGitEvidenceSources({ registeredCheckouts: [repo], cache: null, git: binary }));
    // The listing checkWorktree reads before step 4, as it reads it.
    const worktrees = parseWorktreeList(git(repo, "worktree", "list", "--porcelain", "-z"))!;
    return await reflogOnly(tree.path, { path: tree.admin, stats: lstatSync(tree.admin) }, join(repo, ".git"), UID, call, worktrees);
  }

  /**
   * A commit `d` of the row's own, made on a detached HEAD and left, that only the row's ORIG_HEAD still names:
   * a pushed, clean worktree back on its branch, with nothing else keeping `d`.
   */
  function origHeadOnly(tree: Worktree): string {
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, "d.txt", "d\n", "d");
    const d = git(tree.path, "rev-parse", "HEAD").trim();
    git(tree.path, "reset", "-q", "--hard", tree.branch);
    git(tree.path, "checkout", "-q", tree.branch);
    expect(git(tree.path, "rev-parse", "ORIG_HEAD").trim()).toBe(d);
    return d;
  }

  /** `d` is still in the repository: the refusal lost nothing. */
  const kept = (d: string): void => {
    expect(git(repo, "cat-file", "-t", d).trim()).toBe("commit");
  };

  const SPACES = ["refs/heads/alias", "refs/tags/alias", "refs/remotes/origin/alias"];
  for (const binary of GITS) {
    for (const ref of SPACES) {
      for (const target of ["ORIG_HEAD", "worktrees/wt/ORIG_HEAD"]) {
        onDarwin(`refuses unverified while ${ref} names ${target}, which reads as the row's own commit, with ${binary}`, async () => {
          const tree = linkedWorktree();
          const d = origHeadOnly(tree);
          // No reflog for the alias, so nothing that stays would keep d.
          git(repo, "-c", "core.logAllRefUpdates=false", "symbolic-ref", ref, target);
          // Counted from the row, the alias resolves to d: the narrower question alone would call d kept.
          expect(gitWith(binary, tree.path, "rev-list", "--count", d, "--not", "--branches", "--tags", "--remotes").trim()).toBe("0");
          expect(await checkX(tree, binary)).toBeNull();
          expect((await removeOne(tree.path, { git: binary })).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
          untouched(tree);
          kept(d);
        });
      }
    }
  }

  onDarwin("refuses unverified while a loose ref is a link, which git may follow to a per-worktree file", async () => {
    const tree = linkedWorktree();
    const d = origHeadOnly(tree);
    symlinkSync("../../worktrees/wt/ORIG_HEAD", join(repo, ".git", "refs", "heads", "alias"));
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
    kept(d);
  });

  onDarwin("refuses unverified while a loose ref is past the read's bound, as a symbolic ref git trims and resolves", async () => {
    const tree = linkedWorktree();
    const d = origHeadOnly(tree);
    // git trims the trailing blanks and reads `ref: ORIG_HEAD`; Seorak reads no more than 4 KiB of a loose ref.
    writeFileSync(join(repo, ".git", "refs", "heads", "alias"), `ref: ORIG_HEAD${" ".repeat(8_192)}\n`);
    expect(git(tree.path, "rev-list", "--count", d, "--not", "--branches", "--tags", "--remotes").trim()).toBe("0");
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
    kept(d);
  });

  onDarwin("refuses unverified while a symbolic ref's target climbs out of the three namespaces by its segments", async () => {
    const tree = linkedWorktree();
    const d = origHeadOnly(tree);
    writeFileSync(join(repo, ".git", "refs", "heads", "alias"), "ref: refs/heads/../../ORIG_HEAD\n");
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
    kept(d);
  });

  onDarwin("refuses unverified a detached row whose own commit a remote alias of its ORIG_HEAD made read as pushed (step 3's form)", async () => {
    const tree = linkedWorktree();
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, "d.txt", "d\n", "d");
    const d = git(tree.path, "rev-parse", "HEAD").trim();
    git(tree.path, "reset", "-q", "--hard", "HEAD");
    git(repo, "-c", "core.logAllRefUpdates=false", "symbolic-ref", "refs/remotes/origin/alias", "ORIG_HEAD");
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
    kept(d);
  });

  /** The row's own HEAD reflog names nothing: absent or empty. */
  const ownReflogEmpty = (tree: Worktree): boolean => {
    const path = join(tree.admin, "logs", "HEAD");
    return !existsSync(path) || readFileSync(path, "utf8") === "";
  };

  // R1: each way a row's own HEAD reflog can give nothing to ask, before and after the detached commit.
  const EMPTY_REFLOG: ReadonlyArray<readonly [string, (tree: Worktree) => void, (tree: Worktree) => void]> = [
    ["expired", () => {}, (tree) => git(tree.path, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all")],
    ["deleted", () => {}, (tree) => rmSync(join(tree.admin, "logs", "HEAD"))],
    [
      "never written, core.logAllRefUpdates=false",
      (tree) => {
        git(repo, "config", "core.logAllRefUpdates", "false");
        rmSync(join(tree.admin, "logs", "HEAD"));
      },
      () => {},
    ],
  ];
  for (const binary of GITS) {
    for (const [way, before, after] of EMPTY_REFLOG) {
      for (const target of ["ORIG_HEAD", "HEAD"]) {
        onDarwin(`refuses unverified a detached row a remote alias of its ${target} made read as pushed, its own reflog ${way}, with ${binary}`, async () => {
          const tree = linkedWorktree();
          before(tree);
          git(tree.path, "checkout", "-q", "--detach");
          commitFile(tree, "d.txt", "d\n", "d");
          const d = git(tree.path, "rev-parse", "HEAD").trim();
          git(tree.path, "reset", "-q", "--hard", "HEAD");
          git(repo, "-c", "core.logAllRefUpdates=false", "symbolic-ref", "refs/remotes/origin/alias", target);
          after(tree);
          expect(ownReflogEmpty(tree)).toBe(true);
          // From the row the alias is d, so d reads as on a remote and step 3 passes it.
          expect(gitWith(binary, tree.path, "rev-list", "--count", d, "--not", "--remotes").trim()).toBe("0");
          expect(await checkX(tree, binary)).toBeNull();
          expect((await removeOne(tree.path, { git: binary })).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
          untouched(tree);
          kept(d);
        });
      }
    }
  }

  // R2: git's own ref storage made a link into what the removal deletes, holding the only ref that keeps the row's commit.
  const STORAGE: ReadonlyArray<readonly [string, string]> = [
    ["refs", "refs/tags/keep"],
    ["refs/heads", "refs/heads/keep"],
    ["refs/tags", "refs/tags/keep"],
    ["refs/remotes", "refs/remotes/origin/keep"],
    ["packed-refs", "refs/tags/keep"],
  ];
  const INSIDE: ReadonlyArray<readonly [string, (tree: Worktree) => string]> = [
    ["the row's admin folder", (tree) => join(tree.admin, "kept")],
    ["the row's ignored node_modules", (tree) => join(tree.path, "node_modules", "kept")],
  ];
  for (const [storage, keep] of STORAGE) {
    for (const [inside, place] of INSIDE) {
      onDarwin(`refuses unverified while ${storage} is a link into ${inside}, which goes with the row`, async () => {
        const tree = linkedWorktree();
        const d = origHeadOnly(tree);
        git(repo, "-c", "core.logAllRefUpdates=false", "update-ref", keep, d);
        if (storage === "packed-refs") git(repo, "pack-refs", "--all", "--prune");
        const from = join(repo, ".git", storage);
        const to = place(tree);
        mkdirSync(dirname(to), { recursive: true });
        cpSync(from, to, { recursive: true });
        rmSync(from, { recursive: true, force: true });
        symlinkSync(to, from);
        expect(lstatSync(from).isSymbolicLink()).toBe(true);
        // Read through the link, the ref keeps d: the count alone would call d kept.
        expect(git(tree.path, "rev-list", "--count", d, "--not", "--branches", "--tags", "--remotes").trim()).toBe("0");
        expect(await checkX(tree, "/usr/bin/git")).toBeNull();
        expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
        untouched(tree);
        kept(d);
      });
    }
  }

  // The logs follow-up: a reflog that stays is read only to take commits off the list, so one read through a link may go with the row.
  /** A reflog line naming `d`, as a checkout to it would write. */
  const reflogLine = (d: string): string => `${"0".repeat(40)} ${d} T <t@example.com> 1700000000 +0000\tcheckout: moving to ${d}\n`;
  /** The row's own commit `d`, also named by a line of `main`'s reflog: a reflog that stays takes it off the list. */
  function namedByMainsReflog(tree: Worktree): string {
    const d = origHeadOnly(tree);
    const log = join(repo, ".git", "logs", "refs", "heads", "main");
    expect(existsSync(log)).toBe(true);
    writeFileSync(log, reflogLine(d), { flag: "a" });
    return d;
  }
  /** Moves `from` to `to`, leaving a link to it where it was. */
  function linkAway(from: string, to: string): void {
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true });
    rmSync(from, { recursive: true, force: true });
    symlinkSync(to, from);
    expect(lstatSync(from).isSymbolicLink()).toBe(true);
  }
  /** `d` is still reached, through a ref or a reflog. */
  const reached = (d: string): void => {
    expect(git(repo, "rev-list", "--all", "--reflog").split("\n")).toContain(d);
  };

  for (const storage of ["logs", "logs/refs", "logs/refs/heads"]) {
    for (const [inside, place] of INSIDE) {
      onDarwin(`refuses unverified while ${storage} is a link into ${inside}, where a reflog that names the row's commit goes with it`, async () => {
        const tree = linkedWorktree();
        const d = namedByMainsReflog(tree);
        linkAway(join(repo, ".git", storage), place(tree));
        expect(await checkX(tree, "/usr/bin/git")).toBeNull();
        expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
        untouched(tree);
        reached(d);
      });
    }
  }

  onDarwin("refuses unverified while a folder deeper below logs/refs is a link into the row's admin folder", async () => {
    const tree = linkedWorktree();
    const d = origHeadOnly(tree);
    // A reflog two folders below logs/refs, as a branch named team/x keeps one.
    const team = join(repo, ".git", "logs", "refs", "heads", "team");
    mkdirSync(team);
    writeFileSync(join(team, "x"), reflogLine(d));
    linkAway(team, join(tree.admin, "kept"));
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
    reached(d);
  });

  onDarwin("refuses unverified while another worktree's logs folder is a link into the row's admin folder", async () => {
    const other = linkedWorktree("other");
    const tree = linkedWorktree();
    const d = origHeadOnly(tree);
    writeFileSync(join(other.admin, "logs", "HEAD"), reflogLine(d), { flag: "a" });
    linkAway(join(other.admin, "logs"), join(tree.admin, "kept"));
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
    reached(d);
  });

  onDarwin("still removes a row whose commit a reflog in a regular logs folder names, which stays", async () => {
    const tree = linkedWorktree();
    const d = namedByMainsReflog(tree);
    expect(lstatSync(join(repo, ".git", "logs")).isDirectory()).toBe(true);
    expect(await checkX(tree, "/usr/bin/git")).toBe(false);
    expect((await removeOne(tree.path)).summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(existsSync(tree.path)).toBe(false);
    reached(d);
  });

  // B2: the object store must be where it seems. Through a link, or through an alternates entry, the objects a branch keeps may
  // sit in what goes, and go with it: a commit check X counts as kept would then be lost.
  /** A commit `s` on a local branch `side`, never pushed, made in the main checkout, which is left back on main. */
  function sideBranch(): string {
    git(repo, "checkout", "-q", "-b", "side");
    writeFileSync(join(repo, "s.txt"), "s\n");
    git(repo, "add", "s.txt");
    git(repo, "commit", "-q", "-m", "s");
    const s = git(repo, "rev-parse", "HEAD").trim();
    git(repo, "checkout", "-q", "main");
    return s;
  }
  /** Moves the loose objects only `s` holds (its commit, tree and blob) to an object folder at `store`, named in alternates. */
  function alternateStore(s: string, store: string): void {
    const objects = join(repo, ".git", "objects");
    const own = git(repo, "rev-list", "--objects", s, "--not", "main").split("\n").map((line) => line.split(" ")[0]!).filter((oid) => oid !== "");
    expect(own.length).toBe(3);
    for (const oid of own) {
      const from = join(objects, oid.slice(0, 2), oid.slice(2));
      expect(existsSync(from)).toBe(true);
      mkdirSync(join(store, oid.slice(0, 2)), { recursive: true });
      renameSync(from, join(store, oid.slice(0, 2), oid.slice(2)));
    }
    writeFileSync(join(objects, "info", "alternates"), `${store}\n`);
    // git still reaches s, through the alternate store alone.
    expect(existsSync(join(objects, s.slice(0, 2), s.slice(2)))).toBe(false);
    expect(git(repo, "cat-file", "-t", s).trim()).toBe("commit");
  }

  for (const [inside, place] of INSIDE) {
    onDarwin(`refuses unverified while the object store is a link into ${inside}, which would take the whole repository with the row`, async () => {
      const tree = linkedWorktree();
      const s = sideBranch();
      linkAway(join(repo, ".git", "objects"), place(tree));
      expect(await checkX(tree, "/usr/bin/git")).toBeNull();
      expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
      untouched(tree);
      kept(s);
    });

    onDarwin(`refuses unverified while alternates names an object folder in ${inside}, where a branch's commit is stored`, async () => {
      const tree = linkedWorktree();
      const s = sideBranch();
      alternateStore(s, place(tree));
      expect(await checkX(tree, "/usr/bin/git")).toBeNull();
      expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
      untouched(tree);
      kept(s);
    });
  }

  onDarwin("refuses unverified while the object store is a link into the row's admin folder, even when the row's own reflog names nothing", async () => {
    const tree = linkedWorktree();
    const s = sideBranch();
    rmSync(join(tree.admin, "logs", "HEAD"));
    linkAway(join(repo, ".git", "objects"), join(tree.admin, "kept"));
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
    kept(s);
  });

  onDarwin("refuses unverified while alternates exists at all, wherever it points: what it names is not read", async () => {
    const tree = linkedWorktree();
    const s = sideBranch();
    alternateStore(s, join(sb.root, "elsewhere-objects"));
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
    kept(s);
  });

  onDarwin("still removes a row whose repository keeps its objects in a real folder, with no alternates, and every branch's commit stays", async () => {
    const tree = linkedWorktree();
    const s = sideBranch();
    expect(lstatSync(join(repo, ".git", "objects")).isDirectory()).toBe(true);
    expect(existsSync(join(repo, ".git", "objects", "info", "alternates"))).toBe(false);
    expect(await checkX(tree, "/usr/bin/git")).toBe(false);
    expect((await removeOne(tree.path)).summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(existsSync(tree.path)).toBe(false);
    kept(s);
  });

  // U5b3d B3: a worktree git lists as prunable goes at the user's next `git worktree prune`, so its reflog does not stay.
  /** Another worktree whose HEAD reflog also names `d`: it checks `d` out and goes back to its branch. */
  function otherNames(d: string): Worktree {
    const other = linkedWorktree("other");
    git(other.path, "checkout", "-q", "--detach", d);
    git(other.path, "checkout", "-q", other.branch);
    return other;
  }

  onDarwin("refuses a commit only a prunable worktree's reflog also names: its folder deleted by hand, so git lists it prunable (B3)", async () => {
    const tree = linkedWorktree();
    const d = origHeadOnly(tree);
    const other = otherNames(d);
    rmSync(other.path, { recursive: true, force: true });
    expect(parseWorktreeList(git(repo, "worktree", "list", "--porcelain", "-z"))!.find((entry) => entry.path.endsWith("/other"))?.prunable).toBe(true);
    expect(await checkX(tree, "/usr/bin/git")).toBe(true);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { reflog_only: 1 } });
    untouched(tree);
    kept(d);
  });

  onDarwin("still removes a row whose commit another worktree's reflog names while that worktree's folder is in place (B3 control)", async () => {
    const tree = linkedWorktree();
    const d = origHeadOnly(tree);
    otherNames(d);
    expect(await checkX(tree, "/usr/bin/git")).toBe(false);
    expect((await removeOne(tree.path)).summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    kept(d);
  });

  onDarwin("refuses a commit another admin folder's reflog names when its gitdir file names no worktree git lists (B3)", async () => {
    const tree = linkedWorktree();
    const d = origHeadOnly(tree);
    const other = otherNames(d);
    // Its gitdir names a folder git does not list: the reflog is not read, so it takes nothing off.
    writeFileSync(join(other.admin, "gitdir"), `${join(sb.root, "nowhere", ".git")}\n`);
    expect(await checkX(tree, "/usr/bin/git")).toBe(true);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { reflog_only: 1 } });
    untouched(tree);
    kept(d);
  });

  // U5b3d B4: a per-worktree ref's reflog, left when its ref is deleted by hand, still keeps a commit gc honours; it goes with the admin folder.
  onDarwin("refuses worktree_refs while a per-worktree ref's reflog is left under the admin folder, its ref deleted by hand (B4)", async () => {
    const tree = linkedWorktree();
    const parent = git(tree.path, "rev-parse", "HEAD").trim();
    const e = git(tree.path, "commit-tree", `${parent}^{tree}`, "-p", parent, "-m", "e").trim();
    git(tree.path, "-c", "core.logAllRefUpdates=always", "update-ref", "refs/worktree/keep", e);
    expect(existsSync(join(tree.admin, "logs", "refs", "worktree", "keep"))).toBe(true);
    rmSync(join(tree.admin, "refs"), { recursive: true, force: true });
    expect(git(repo, "rev-list", "--all", "--reflog").split("\n")).toContain(e);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { worktree_refs: 1 } });
    untouched(tree);
    kept(e);
  });

  // U5b3d: the object store one level down. Through a link at objects/<entry> or one below it, a kept commit's objects may sit in what goes.
  /** `s`'s loose commit object, moved to `to`, with a link to it where it was. */
  function linkLooseObject(s: string, to: string): void {
    const from = join(repo, ".git", "objects", s.slice(0, 2), s.slice(2));
    expect(existsSync(from)).toBe(true);
    linkAway(from, to);
  }
  const DEEPER: ReadonlyArray<readonly [string, (s: string, place: string) => void]> = [
    [
      "objects/pack, holding a branch's commit",
      (_s, place) => {
        git(repo, "repack", "-q", "-a", "-d");
        linkAway(join(repo, ".git", "objects", "pack"), place);
      },
    ],
    ["a fan-out folder objects/<xx>", (s, place) => linkAway(join(repo, ".git", "objects", s.slice(0, 2)), place)],
    ["a loose object file", (s, place) => linkLooseObject(s, place)],
  ];
  for (const [form, link] of DEEPER) {
    for (const [inside, place] of INSIDE) {
      onDarwin(`refuses unverified while ${form} is a link into ${inside}`, async () => {
        const tree = linkedWorktree();
        const s = sideBranch();
        link(s, place(tree));
        kept(s);
        expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
        untouched(tree);
        kept(s);
      });
    }
  }

  onDarwin("refuses unverified while objects/info is a link, though what it holds may only be caches", async () => {
    const tree = linkedWorktree();
    const s = sideBranch();
    linkAway(join(repo, ".git", "objects", "info"), join(tree.admin, "kept"));
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
    kept(s);
  });

  // U5b3d: an entry check X cannot read is no answer, never "not there".
  /** Makes this user's own folder unreadable; afterEach gives it back. */
  function close(path: string): void {
    chmodSync(path, 0o000);
    closed.push(path);
  }

  onDarwin("refuses unverified while objects/info cannot be read, where an alternates file may name another store", async () => {
    const tree = linkedWorktree();
    const s = sideBranch();
    writeFileSync(join(repo, ".git", "objects", "info", "alternates"), `${join(sb.root, "elsewhere-objects")}\n`);
    mkdirSync(join(sb.root, "elsewhere-objects"), { recursive: true });
    close(join(repo, ".git", "objects", "info"));
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
  });

  onDarwin("refuses unverified while objects/pack cannot be read", async () => {
    const tree = linkedWorktree();
    sideBranch();
    close(join(repo, ".git", "objects", "pack"));
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
  });

  onDarwin("refuses unverified while the common logs folder cannot be read, where a reflog that stays may be", async () => {
    const tree = linkedWorktree();
    close(join(repo, ".git", "logs"));
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
  });

  onDarwin("refuses unverified while a folder below logs/refs cannot be read", async () => {
    const tree = linkedWorktree();
    close(join(repo, ".git", "logs", "refs", "heads"));
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
  });

  onDarwin("refuses unverified while a folder below logs/refs can be listed but its entries cannot be looked at", async () => {
    const tree = linkedWorktree();
    origHeadOnly(tree);
    // Read but not search: its names list, and each lstat below it fails.
    const heads = join(repo, ".git", "logs", "refs", "heads");
    chmodSync(heads, 0o444);
    closed.push(heads);
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
  });

  onDarwin("refuses unverified while a link below logs/refs names a place that cannot be looked at", async () => {
    const tree = linkedWorktree();
    origHeadOnly(tree);
    const shut = join(sb.root, "shut");
    mkdirSync(join(shut, "inside"), { recursive: true });
    symlinkSync(join(shut, "inside"), join(repo, ".git", "logs", "refs", "heads", "away"));
    close(shut);
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
  });

  onDarwin("refuses unverified while another worktree's logs folder cannot be read", async () => {
    const tree = linkedWorktree();
    const other = linkedWorktree("other");
    close(join(other.admin, "logs"));
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
  });

  onDarwin("refuses unverified while the common HEAD reflog cannot be read", async () => {
    const tree = linkedWorktree();
    origHeadOnly(tree);
    close(join(repo, ".git", "logs", "HEAD"));
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
  });

  onDarwin("refuses unverified while another worktree's gitdir file cannot be read", async () => {
    const tree = linkedWorktree();
    const d = origHeadOnly(tree);
    const other = otherNames(d);
    close(join(other.admin, "gitdir"));
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
  });

  onDarwin("refuses unverified while another worktree's admin folder cannot be looked into", async () => {
    const tree = linkedWorktree();
    const d = origHeadOnly(tree);
    const other = otherNames(d);
    close(other.admin);
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
  });

  onDarwin("refuses unverified while the worktrees folder can be searched but not listed, where another worktree's reflog may be", async () => {
    const tree = linkedWorktree();
    const d = origHeadOnly(tree);
    otherNames(d);
    const worktrees = parseWorktreeList(git(repo, "worktree", "list", "--porcelain", "-z"))!;
    const call = gitCaller(createGitEvidenceSources({ registeredCheckouts: [repo], cache: null, git: "/usr/bin/git" }));
    // Search only: the row's own admin folder is still read, and the listing of the others is not.
    const folder = join(repo, ".git", "worktrees");
    chmodSync(folder, 0o100);
    closed.push(folder);
    expect(await reflogOnly(tree.path, { path: tree.admin, stats: lstatSync(tree.admin) }, join(repo, ".git"), UID, call, worktrees)).toBeNull();
  });

  onDarwin("refuses unverified while a loose ref names ORIG_HEAD with no blank after `ref:`, which git still resolves", async () => {
    const tree = linkedWorktree();
    const d = origHeadOnly(tree);
    writeFileSync(join(repo, ".git", "refs", "heads", "alias"), "ref:ORIG_HEAD\n");
    expect(git(tree.path, "rev-parse", "--verify", "-q", "refs/heads/alias").trim()).toBe(d);
    expect(git(tree.path, "rev-list", "--count", d, "--not", "--branches", "--tags", "--remotes").trim()).toBe("0");
    expect(await checkX(tree, "/usr/bin/git")).toBeNull();
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    untouched(tree);
    kept(d);
  });

  onDarwin("refuses unverified while a chain runs through a folder git can enter but Seorak cannot list", async () => {
    const tree = linkedWorktree();
    const d = origHeadOnly(tree);
    const sub = join(repo, ".git", "refs", "heads", "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "alias"), "ref: ORIG_HEAD\n");
    writeFileSync(join(repo, ".git", "refs", "heads", "a"), "ref: refs/heads/sub/alias\n");
    chmodSync(sub, 0o111);
    try {
      expect(git(tree.path, "rev-parse", "--verify", "-q", "refs/heads/a").trim()).toBe(d);
      expect(git(tree.path, "rev-list", "--count", d, "--not", "--branches", "--tags", "--remotes").trim()).toBe("0");
      expect(await checkX(tree, "/usr/bin/git")).toBeNull();
      expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    } finally {
      chmodSync(sub, 0o755);
    }
    untouched(tree);
    kept(d);
  });

  onDarwin("still removes a pushed worktree when a namespace has no folder at all, which holds no loose ref", async () => {
    const tree = linkedWorktree();
    // git init makes it empty; nothing here is a tag.
    expect(readdirSync(join(repo, ".git", "refs", "tags"))).toEqual([]);
    rmSync(join(repo, ".git", "refs", "tags"), { recursive: true });
    expect(existsSync(join(repo, ".git", "refs", "tags"))).toBe(false);
    expect(await checkX(tree, "/usr/bin/git")).toBe(false);
    expect((await removeOne(tree.path)).summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
  });

  onDarwin("still removes a pushed worktree once git has packed its refs, a regular packed-refs file", async () => {
    const tree = linkedWorktree();
    git(repo, "pack-refs", "--all", "--prune");
    expect(lstatSync(join(repo, ".git", "packed-refs")).isFile()).toBe(true);
    expect(await checkX(tree, "/usr/bin/git")).toBe(false);
    expect((await removeOne(tree.path)).summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(existsSync(tree.path)).toBe(false);
  });

  onDarwin("still removes a pushed worktree beside a clone's own origin/HEAD, a symbolic ref that stays among the remote branches", async () => {
    const tree = linkedWorktree();
    git(repo, "remote", "set-head", "origin", "main");
    expect(readFileSync(join(repo, ".git", "refs", "remotes", "origin", "HEAD"), "utf8")).toBe("ref: refs/remotes/origin/main\n");
    expect(await checkX(tree, "/usr/bin/git")).toBe(false);
    expect((await removeOne(tree.path)).summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(existsSync(tree.path)).toBe(false);
  });
});

describe("U5c N2: a worktree row's ledger size bounds a drain only while the scanner's own rule calls it current", () => {
  /** The size the scanner would store sizing `path` now, at the run's clock. */
  const current = (path: string): ResourceRecord["bytes"] => currentBytes(lstatSync(path), NOW.getTime());
  const before = () => audit().find((line) => line.phase === "before")!;

  onDarwin("a size measured now, at the row's own top-level time, rides on the \"before\" line and bounds the drain", async () => {
    const tree = linkedWorktree();
    const { summary } = await removeOne(tree.path, { record: { bytes: current(tree.path) } });
    expect(summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(before().ledgerPrivateBytes).toBe(1_000);
    // The removal counted whole blocks, more than the ledger's 1,000: the drain is the smaller.
    expect(summary.bytesFreed).toBeGreaterThan(1_000);
    expect(readDrains(sb.seorak, NOW)).toEqual([expect.objectContaining({ scope: "project", layer: "surface", bytesFreed: 1_000 })]);
  });

  onDarwin("a size the classify phase flagged for re-measuring gives no ledger size and drains nothing", async () => {
    const tree = linkedWorktree();
    const { summary } = await removeOne(tree.path, { record: { bytes: current(tree.path), facts: { remeasure: true } } });
    expect(summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(before().ledgerPrivateBytes).toBeNull();
    expect(readDrains(sb.seorak, NOW)).toEqual([]);
  });

  onDarwin("a size measured a day before the run gives no ledger size and drains nothing", async () => {
    const tree = linkedWorktree();
    const measuredAt = new Date(NOW.getTime() - RESOURCE_REMEASURE_MS).toISOString();
    const { summary } = await removeOne(tree.path, { record: { bytes: { ...current(tree.path), measuredAt } } });
    expect(summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(before().ledgerPrivateBytes).toBeNull();
    expect(readDrains(sb.seorak, NOW)).toEqual([]);
  });

  onDarwin("a size measured at a time after the run's clock gives no ledger size and drains nothing", async () => {
    const tree = linkedWorktree();
    const measuredAt = new Date(NOW.getTime() + 30 * RESOURCE_REMEASURE_MS).toISOString();
    const { summary } = await removeOne(tree.path, { record: { bytes: { ...current(tree.path), measuredAt } } });
    expect(summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(before().ledgerPrivateBytes).toBeNull();
    expect(readDrains(sb.seorak, NOW)).toEqual([]);
  });

  onDarwin("a size measured before the row's top-level time moved gives no ledger size and drains nothing", async () => {
    const tree = linkedWorktree();
    const bytes = current(tree.path);
    // Another old time, still quiet: only the row's own lstat, never the ledger's, says it moved.
    const when = new Date(NOW.getTime() - 6 * RESOURCE_REMEASURE_MS);
    utimesSync(tree.path, when, when);
    expect(Math.floor(lstatSync(tree.path).mtimeMs)).not.toBe(bytes.topMtimeMs);
    const { summary } = await removeOne(tree.path, { record: { bytes } });
    expect(summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(before().ledgerPrivateBytes).toBeNull();
    expect(readDrains(sb.seorak, NOW)).toEqual([]);
  });
});

describe("the write's answer, said as it is (F6), and what each check before it holds", () => {
  onDarwin("names a write that did not finish as a remainder, saying the row and its admin folder are still there", async () => {
    const tree = linkedWorktree();
    hooks.answer = (_file, args) => (isRemove(args) ? { result: null } : undefined);
    const { summary } = await removeOne(tree.path);
    expect(summary).toMatchObject({ outcome: "done", removed: 0, partial: 1, skipped: {} });
    expect(existsSync(tree.path)).toBe(true);
    expect(existsSync(tree.admin)).toBe(true);
    expect(audit().filter((line) => line.phase === "after")).toEqual([
      expect.objectContaining({
        outcome: "partial",
        setAside: tree.path,
        error: "git did not finish in time, or could not start; the row and its admin folder are both still there, and may be whole",
      }),
    ]);
    // Both stay open: git killed at its deadline may have emptied part of the row.
    expect(journal().slice(2)).toEqual([]);
    hooks.answer = null;
    expect((await run()).remainders.sort()).toEqual([tree.admin, tree.path].sort());
  });

  onDarwin("says so when git refused a row swapped at the write, and keeps both named", async () => {
    const tree = linkedWorktree();
    const moved = join(sb.root, "moved-row");
    hooks.beforeSpawn = (_file, args) => {
      if (isRemove(args)) {
        execFileSync("/bin/mv", [tree.path, moved]);
        symlinkSync(repo, tree.path);
      }
    };
    const { summary } = await removeOne(tree.path);
    expect(summary).toMatchObject({ outcome: "done", removed: 0, partial: 1, skipped: {} });
    expect(audit().filter((line) => line.phase === "after")).toEqual([
      expect.objectContaining({
        outcome: "partial",
        setAside: tree.path,
        error: "git exited 128, as it does when it stops before deleting anything; the row and its admin folder are both still there, and at least one is no longer the folder checked",
      }),
    ]);
    expect(journal().slice(2)).toEqual([]);
    expect(existsSync(join(moved, "a.txt"))).toBe(true);
    expect(existsSync(join(repo, ".git", "HEAD"))).toBe(true);
    expect(existsSync(tree.admin)).toBe(true);
  });

  onDarwin("names an admin folder git left behind once the row was gone", async () => {
    const tree = linkedWorktree();
    hooks.beforeSpawn = (_file, args) => {
      if (isRemove(args)) setFlag(join(tree.admin, "gitdir"), "uchg");
    };
    const { summary } = await removeOne(tree.path);
    expect(summary).toMatchObject({ outcome: "done", removed: 0, partial: 1 });
    expect(existsSync(tree.path)).toBe(false);
    expect(existsSync(tree.admin)).toBe(true);
    expect(audit().filter((line) => line.phase === "after")).toEqual([
      expect.objectContaining({ outcome: "partial", setAside: tree.admin, error: expect.stringMatching(/; the row is gone, and its admin folder is still there$/) }),
    ]);
    expect(journal().slice(2)).toEqual([{ close: tree.path }]);
  });

  onDarwin("refuses when the flag and ACL read gives no whole answer", async () => {
    for (const result of [null, { status: 1, stdout: "", stderr: "find: denied\n" } as CaptureResult]) {
      const tree = linkedWorktree(`f${result === null ? "none" : "failed"}`);
      hooks.answer = (file) => (file === "/usr/bin/find" ? { result } : undefined);
      expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { flagged: 1 } });
      untouched(tree);
    }
  });

  it("refuses while a git process works in the repository's common dir or the worktree's admin folder", async () => {
    for (const [name, where] of [
      ["common", () => join(repo, ".git")],
      ["admin", () => join(repo, ".git", "worktrees", "admin")],
    ] as const) {
      const tree = linkedWorktree(name);
      const busy = snapshot([process_(4242, "git")], { 4242: where() });
      expect((await removeOne(tree.path, { run: { snapshot: async () => busy } })).summary).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
      untouched(tree);
    }
  });

  it("refuses when the shared walk window is spent before the admin folder is walked", async () => {
    const tree = linkedWorktree();
    let offset = 0;
    hooks.beforeSpawn = (_file, args) => {
      if (args.includes("ls-files") && args.includes("--ignored")) offset += PATH_ITEM_WALK_LIMITS.wallMs + 1;
    };
    const start = performance.now();
    const { summary } = await removeOne(tree.path, { run: { clock: () => performance.now() - start + offset } });
    expect(summary).toMatchObject({ removed: 0, skipped: { walk_incomplete: 1 } });
    untouched(tree);
  });

  it("refuses an admin folder it cannot walk whole", async () => {
    const tree = linkedWorktree();
    const extra = join(tree.admin, "extra");
    mkdirSync(extra);
    chmodSync(extra, 0o000);
    closed.push(extra);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 0, skipped: { walk_incomplete: 1 } });
    chmodSync(extra, 0o755);
    untouched(tree);
  });

  onDarwin("stops, touching nothing, when another run takes the lock before the write", async () => {
    const tree = linkedWorktree();
    hooks.beforeSpawn = (file) => {
      if (file === "/usr/bin/find") writeFileSync(actionRunnerLockPath(sb.seorak), JSON.stringify({ pid: process.pid, startedAtMs: NOW.getTime(), token: "another run" }));
    };
    await queueRow(tree.path);
    const result = await run();
    expect(result.error).toMatch(/lock/);
    untouched(tree);
  });

  onDarwin("counts a removed worktree against the run's item bound", async () => {
    const first = linkedWorktree("first");
    const second = linkedWorktree("second");
    await queueRow(first.path);
    await queueRow(second.path);
    const result = await run({ max: { items: 1 } });
    expect(result.error).toBeNull();
    expect(result.requests.map((request) => [request.removed, request.outcome, request.reason])).toEqual([
      [1, "done", null],
      [0, "bounded", "item_limit"],
    ]);
    expect(existsSync(first.path)).toBe(false);
    untouched(second);
  });

  it("refuses a row whose parent folder others may write", async () => {
    const tree = linkedWorktree();
    chmodSync(dirname(tree.path), 0o777);
    const { summary } = await removeOne(tree.path);
    expect(summary.removed).toBe(0);
    expect(summary.skipped).toEqual({ outside_roots: 1 });
    chmodSync(dirname(tree.path), 0o755);
    untouched(tree);
  });

  onDarwin("removes a row whose parent folder is a volume of its own: the row is held to its parent's device, not its grandparent's", async (context) => {
    const parent = join(repo, ".claude", "vol");
    mkdirSync(parent, { recursive: true });
    const image = join(sb.root, "parent.dmg");
    try {
      execFileSync("/usr/bin/hdiutil", ["create", "-quiet", "-size", "8m", "-fs", "HFS+", "-volname", "seorak-parent", image], { stdio: "ignore" });
      execFileSync("/usr/bin/hdiutil", ["attach", "-quiet", "-nobrowse", "-mountpoint", parent, image], { stdio: "ignore" });
    } catch {
      context.skip();
      return;
    }
    mounted.push(parent);
    chmodSync(parent, 0o755);
    const tree = linkedWorktree("onvolume", { folder: "vol" });
    expect(lstatSync(tree.path).dev).toBe(lstatSync(parent).dev);
    expect(lstatSync(parent).dev).not.toBe(lstatSync(dirname(parent)).dev);
    expect((await removeOne(tree.path)).summary).toMatchObject({ removed: 1, skipped: {} });
    expect(existsSync(tree.path)).toBe(false);
  });

  it("refuses a row holding a path the privacy guard keeps", async () => {
    const tree = linkedWorktree();
    const real = createPrivacyGuard({ platform: "darwin", home: sb.home });
    const kept = join(tree.path, "a.txt");
    const privacyGuard = { ...real, isProtected: (at: string) => at === kept || real.isProtected(at) };
    expect((await removeOne(tree.path, { run: { privacyGuard } })).summary).toMatchObject({ removed: 0, skipped: { protected: 1 } });
    untouched(tree);
  });
});

describe("U5b3d F2 and F3: the rebase `pull` runs is a rebase, and an old value is asked only where the reflog breaks", () => {
  const head = (cwd: string): string => git(cwd, "rev-parse", "HEAD").trim();
  /** Whether any ref or reflog of any worktree still reaches `oid`: what gc would keep. */
  const reachable = (oid: string): boolean => git(repo, "rev-list", "--all", "--reflog").split("\n").includes(oid);
  const ACK = { state: "needs_review" as const, reasons: ["unpushed" as const], acknowledged: ["unpushed" as const] };

  /** Two commits b and c, then `pull` with `args` twice while main moves; the first pull's rewritten b, kept only through a later commit. */
  function pullTwice(t: Worktree, args: string[]): string {
    commitFile(t, "b.txt", "b\n", "b");
    commitFile(t, "c.txt", "c\n", "c");
    advanceMain();
    git(t.path, "pull", "-q", ...args, "origin", "main");
    const first = git(t.path, "rev-parse", "HEAD~1").trim();
    advanceMain();
    git(t.path, "pull", "-q", ...args, "origin", "main");
    return first;
  }

  /**
   * Two commits, main moved, `rebase -i main` stopping to edit the first, which is amended (or split, git's documented way),
   * then continued. Answers the stop's copy, the rebase's own intermediate, and the user's own commits as made before it.
   */
  function editStop(t: Worktree, push: boolean, split: boolean): { stop: string; originals: string[] } {
    if (split) {
      writeFileSync(join(t.path, "x.txt"), "x\n");
      writeFileSync(join(t.path, "y.txt"), "y\n");
      git(t.path, "add", "x.txt", "y.txt");
      git(t.path, "commit", "-q", "-m", "x and y");
    } else commitFile(t, "b.txt", "b\n", "b");
    const first = head(t.path);
    commitFile(t, "c.txt", "c\n", "c");
    const originals = [first, head(t.path)];
    if (push) git(t.path, "push", "-q", "origin", t.branch);
    advanceMain();
    gitEditing(t.path, { GIT_SEQUENCE_EDITOR: sequenceEditor(`sed -i '' '1s/^pick/edit/' "$1"`) }, "rebase", "-q", "-i", "main");
    const stop = head(t.path);
    if (split) {
      git(t.path, "reset", "-q", "HEAD~");
      git(t.path, "add", "x.txt");
      git(t.path, "commit", "-q", "-m", "x");
      git(t.path, "add", "y.txt");
      git(t.path, "commit", "-q", "-m", "y");
    } else {
      writeFileSync(join(t.path, "b.txt"), "b edited\n");
      git(t.path, "commit", "-q", "-a", "--amend", "-m", "b edited");
    }
    gitEditing(t.path, { GIT_EDITOR: "true" }, "rebase", "--continue");
    if (push) git(t.path, "push", "-q", "-f", "origin", t.branch);
    return { stop, originals };
  }

  // F2: the rebase steps `pull` writes are a rebase's own, so a commit a branch's reflog keeps only through a later one is not asked.
  const PULLS: Array<[string, (t: Worktree) => string, QueueOptions]> = [
    ["pull --rebase twice while main moved (P1x2)", (t) => pullTwice(t, ["--rebase"]), ACK],
    [
      "pull --rebase twice while main moved, then force-pushed (P1x2f)",
      (t) => {
        const first = pullTwice(t, ["--rebase"]);
        git(t.path, "push", "-q", "-f", "origin", t.branch);
        return first;
      },
      {},
    ],
    [
      "pull.rebase=true and a plain pull twice (P1cfg)",
      (t) => {
        git(t.path, "config", "pull.rebase", "true");
        return pullTwice(t, []);
      },
      ACK,
    ],
  ];
  for (const binary of GITS) {
    for (const [name, make, options] of PULLS) {
      onDarwin(`removes a worktree after ${name}, and what the branch's reflog keeps stays, with ${binary}`, async () => {
        const tree = linkedWorktree();
        const first = make(tree);
        const { summary } = await removeOne(tree.path, { ...options, git: binary });
        expect(summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
        expect(existsSync(tree.path)).toBe(false);
        expect(reachable(first)).toBe(true);
      });
    }
  }

  // F3, and the residual: a commit a rebase itself wrote and then replaced is let go; the user's own commits as made before it are
  // still asked, and here a branch's reflog keeps them.
  const STOPS: Array<[string, (t: Worktree) => { stop: string; originals: string[] }, QueueOptions]> = [
    ["an amend at an edit stop after main moved (P2m)", (t) => editStop(t, false, false), ACK],
    ["an amend at an edit stop after main moved, force-pushed (P2mf)", (t) => editStop(t, true, false), {}],
    ["a split at an edit stop after main moved, force-pushed (SPLIT)", (t) => editStop(t, true, true), {}],
  ];
  for (const binary of GITS) {
    for (const [name, make, options] of STOPS) {
      onDarwin(`removes a worktree after ${name}: only the stop's copy goes, with ${binary}`, async () => {
        const tree = linkedWorktree();
        const { stop, originals } = make(tree);
        const { summary } = await removeOne(tree.path, { ...options, git: binary });
        expect(summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
        for (const original of originals) expect(reachable(original)).toBe(true);
        // The residual, pinned: the copy the rebase wrote at the stop and then replaced.
        expect(reachable(stop)).toBe(false);
      });
    }
  }

  onDarwin("removes a worktree after a pull --rebase stopped at a conflict and aborted: only the rebase's pick goes (P1ab)", async () => {
    const tree = linkedWorktree();
    commitFile(tree, "b.txt", "b\n", "b");
    const b = head(tree.path);
    commitFile(tree, "main.txt", "mine\n", "c touches main.txt");
    const c = head(tree.path);
    git(tree.path, "push", "-q", "origin", tree.branch);
    advanceMain();
    expect(() => git(tree.path, "pull", "-q", "--rebase", "origin", "main")).toThrow();
    const picked = head(tree.path);
    expect(picked).not.toBe(b);
    gitEditing(tree.path, { GIT_EDITOR: "true" }, "rebase", "--abort");
    expect((await removeOne(tree.path)).summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(reachable(b)).toBe(true);
    expect(reachable(c)).toBe(true);
    expect(reachable(picked)).toBe(false);
  });

  onDarwin("removes a worktree after a detached copy of the branch was rebased onto a moved main and left: only the rebased copy goes (DRB)", async () => {
    const tree = linkedWorktree();
    commitFile(tree, "b.txt", "b\n", "b");
    const b = head(tree.path);
    git(tree.path, "push", "-q", "origin", tree.branch);
    advanceMain();
    git(tree.path, "checkout", "-q", "--detach");
    git(tree.path, "rebase", "-q", "main");
    const copy = head(tree.path);
    git(tree.path, "checkout", "-q", tree.branch);
    expect((await removeOne(tree.path)).summary).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(reachable(b)).toBe(true);
    expect(reachable(copy)).toBe(false);
  });

  onDarwin("refuses a merge `pull` made on a detached HEAD and left: only a rebase's own steps are skipped, never every `pull` (U8b)", async () => {
    const tree = linkedWorktree();
    advanceMain();
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, "d.txt", "d\n", "detached");
    // d is kept by a remote branch, so only the merge the pull made is this worktree's alone.
    git(tree.path, "push", "-q", "origin", "HEAD:refs/heads/saved");
    git(tree.path, "fetch", "-q", "origin");
    git(tree.path, "pull", "-q", "--no-rebase", "--no-edit", "origin", "main");
    const merge = head(tree.path);
    expect(git(tree.path, "rev-list", "--parents", "-n", "1", merge).trim().split(" ")).toHaveLength(3);
    git(tree.path, "checkout", "-q", tree.branch);
    const own = readFileSync(join(tree.admin, "logs", "HEAD"), "utf8");
    expect(own).toMatch(/\tpull -q --no-rebase --no-edit origin main: Merge made by/);
    expect((await removeOne(tree.path)).summary).toMatchObject({ outcome: "done", removed: 0, skipped: { reflog_only: 1 } });
    untouched(tree);
    expect(reachable(merge)).toBe(true);
  });
});

describe("U5b3d re-check: only a rebase's steps that write a commit are skipped, and a path git marks prunable once never stays", () => {
  const head = (cwd: string): string => git(cwd, "rev-parse", "HEAD").trim();
  /** Whether any ref or reflog of any worktree still reaches `oid`: what gc would keep. */
  const reachable = (oid: string): boolean => git(repo, "rev-list", "--all", "--reflog").split("\n").includes(oid);
  const refusedReflogOnly = { outcome: "done", removed: 0, skipped: { reflog_only: 1 } };

  for (const binary of GITS) {
    // F1, PB1: a branch made in another worktree since removed; `rebase main <branch>` in the row finds it up to date and only
    // checks it out (`rebase: checkout <branch>`, a step that writes nothing); the row goes back and the branch is deleted.
    onDarwin(`refuses after an up-to-date two-argument rebase of a branch made in a removed worktree, the branch then deleted (PB1), with ${binary}`, async () => {
      const tree = linkedWorktree();
      const bee = linkedWorktree("bee", { push: false });
      commitFile(bee, "t.txt", "t\n", "T1");
      const t1 = head(bee.path);
      git(repo, "worktree", "remove", bee.path);
      git(tree.path, "rebase", "-q", "main", bee.branch);
      git(tree.path, "checkout", "-q", tree.branch);
      git(repo, "branch", "-q", "-D", bee.branch);
      expect(reachable(t1)).toBe(true);
      expect((await removeOne(tree.path, { git: binary })).summary).toMatchObject(refusedReflogOnly);
      untouched(tree);
      expect(reachable(t1)).toBe(true);
    });

    // F1, PB2: the same with main moved first, so the rebase writes T1', the only copy left once the branch is deleted. Its
    // finish names T1' and is asked.
    onDarwin(`refuses after a two-argument rebase onto a moved main of a branch made in a removed worktree, the branch then deleted (PB2), with ${binary}`, async () => {
      const tree = linkedWorktree();
      const bee = linkedWorktree("bee", { push: false });
      commitFile(bee, "t.txt", "t\n", "T1");
      git(repo, "worktree", "remove", bee.path);
      advanceMain();
      git(tree.path, "rebase", "-q", "main", bee.branch);
      const t1p = head(tree.path);
      git(tree.path, "checkout", "-q", tree.branch);
      git(repo, "branch", "-q", "-D", bee.branch);
      expect((await removeOne(tree.path, { git: binary })).summary).toMatchObject(refusedReflogOnly);
      untouched(tree);
      expect(reachable(t1p)).toBe(true);
    });
  }

  // PB4, the other edge: detached commits rebased onto a moved main and left. The rebase's last copy may go (DRB), but the user's
  // own commits, made by entries of this reflog, are asked.
  onDarwin("refuses after detached commits were rebased onto a moved main and left: the user's originals are asked (PB4)", async () => {
    const tree = linkedWorktree();
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, "d1.txt", "d1\n", "D1");
    const d1 = head(tree.path);
    commitFile(tree, "d2.txt", "d2\n", "D2");
    const d2 = head(tree.path);
    advanceMain();
    git(tree.path, "rebase", "-q", "main");
    git(tree.path, "checkout", "-q", tree.branch);
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    expect(reachable(d1)).toBe(true);
    expect(reachable(d2)).toBe(true);
  });

  // F6, PB23: a merge `pull` of a branch named like a rebase step logs `pull ... origin (pick): Merge made by ...`: asked.
  onDarwin("refuses a merge `pull` of a branch named (pick), made on a detached HEAD and left (PB23)", async () => {
    const tree = linkedWorktree();
    git(repo, "branch", "-q", "(pick)", "main");
    git(repo, "checkout", "-q", "(pick)");
    writeFileSync(join(repo, "p.txt"), "p\n");
    git(repo, "add", "p.txt");
    git(repo, "commit", "-q", "-m", "on (pick)");
    git(repo, "push", "-q", "origin", "(pick)");
    git(repo, "checkout", "-q", "main");
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, "d.txt", "d\n", "detached");
    git(tree.path, "push", "-q", "origin", "HEAD:refs/heads/saved");
    git(tree.path, "fetch", "-q", "origin");
    git(tree.path, "pull", "-q", "--no-rebase", "--no-edit", "origin", "(pick)");
    const merge = head(tree.path);
    git(tree.path, "checkout", "-q", tree.branch);
    expect(readFileSync(join(tree.admin, "logs", "HEAD"), "utf8")).toMatch(/\tpull -q --no-rebase --no-edit origin \(pick\): Merge made by/);
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    expect(reachable(merge)).toBe(true);
  });

  // F3, PB13b: git lists one path twice, prunable through one admin folder and locked through a copy made by hand. The prunable
  // one goes at the user's next `git worktree prune`, with the only reflog that names d.
  onDarwin("refuses when the only other reflog naming a commit is a prunable admin folder whose path a locked copy also names (PB13b)", async () => {
    const tree = linkedWorktree();
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, "d.txt", "d\n", "d");
    const d = head(tree.path);
    git(tree.path, "checkout", "-q", tree.branch);
    const other = linkedWorktree("dup", { push: false });
    cpSync(other.admin, `${other.admin}2`, { recursive: true });
    writeFileSync(join(`${other.admin}2`, "locked"), "copied by hand\n");
    git(other.path, "checkout", "-q", "--detach", d);
    git(other.path, "checkout", "-q", "--detach", "main");
    rmSync(other.path, { recursive: true, force: true });
    const listing = git(repo, "worktree", "list", "--porcelain");
    expect(listing.split(`worktree ${other.path}\n`)).toHaveLength(3);
    expect(listing).toMatch(/\nprunable /);
    expect(listing).toMatch(/\nlocked copied by hand/);
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    git(repo, "worktree", "prune");
    expect(reachable(d)).toBe(true);
  });

  // F4, PB22: `objects` searchable but not listable. Git still opens objects by name, so it runs; the step cannot list what is
  // in `objects`, and the only pack, linked into the admin folder, would go with it.
  onDarwin("refuses unverified when objects can be searched but not listed, and the only pack is linked into the admin folder (PB22)", async () => {
    const tree = linkedWorktree();
    git(tree.path, "checkout", "-q", "-b", "side3");
    commitFile(tree, "s.txt", "s\n", "S");
    const s = head(tree.path);
    git(tree.path, "checkout", "-q", tree.branch);
    git(repo, "repack", "-q", "-a", "-d");
    const pack = join(repo, ".git", "objects", "pack");
    const away = join(tree.admin, "kept-pack");
    renameSync(pack, away);
    symlinkSync(away, pack);
    const objects = join(repo, ".git", "objects");
    chmodSync(objects, 0o100);
    closed.push(objects);
    expect(git(repo, "cat-file", "-t", s).trim()).toBe("commit");
    expect((await removeOne(tree.path)).summary).toMatchObject({ outcome: "done", removed: 0, skipped: { unverified: 1 } });
    chmodSync(objects, 0o755);
    untouched(tree);
    expect(git(repo, "cat-file", "-t", s).trim()).toBe("commit");
  });

  // F4, PB25: the row's oldest reflog lines deleted (gc's expiry drops them from the oldest end too), so the first line left
  // moves from a detached commit nothing else keeps. The first line's old value is asked.
  onDarwin("refuses when the reflog's first line left moves from a detached commit nothing else keeps (PB25)", async () => {
    const tree = linkedWorktree();
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, "d.txt", "d\n", "d");
    const d = head(tree.path);
    git(tree.path, "checkout", "-q", tree.branch);
    const path = join(tree.admin, "logs", "HEAD");
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    writeFileSync(path, `${lines.slice(lines.findIndex((line) => line.startsWith(`${d} `))).join("\n")}\n`);
    expect(readFileSync(path, "utf8").split("\n")[0]).toMatch(new RegExp(`^${d} `));
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    expect(reachable(d)).toBe(true);
  });
});

describe("U5b3d re-check round 2: In-index merge, duplicate admin folders, rebase start/abort, fast-forward pull and anchor", () => {
  const head = (cwd: string): string => git(cwd, "rev-parse", "HEAD").trim();
  /** Whether any ref or reflog of any worktree still reaches `oid`: what gc would keep. */
  const reachable = (oid: string): boolean => git(repo, "rev-list", "--all", "--reflog").split("\n").includes(oid);
  const refusedReflogOnly = { outcome: "done", removed: 0, skipped: { reflog_only: 1 } };

  // R1, RP1: `pull --no-rebase -s resolve` of `(pick)` logs `... origin (pick): In-index merge`, which is a merge pull, not a rebase step.
  onDarwin("refuses a `-s resolve` merge `pull` of a branch named (pick) logging In-index merge on a detached HEAD (RP1)", async () => {
    const tree = linkedWorktree();
    git(repo, "branch", "-q", "(pick)", "main");
    git(repo, "checkout", "-q", "(pick)");
    writeFileSync(join(repo, "p.txt"), "p\n");
    git(repo, "add", "p.txt");
    git(repo, "commit", "-q", "-m", "on (pick)");
    git(repo, "push", "-q", "origin", "(pick)");
    git(repo, "checkout", "-q", "main");
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, "d.txt", "d\n", "detached");
    git(tree.path, "push", "-q", "origin", "HEAD:refs/heads/saved");
    git(tree.path, "fetch", "-q", "origin");
    git(tree.path, "pull", "-q", "--no-rebase", "--no-edit", "-s", "resolve", "origin", "(pick)");
    const merge = head(tree.path);
    git(tree.path, "checkout", "-q", tree.branch);
    expect(readFileSync(join(tree.admin, "logs", "HEAD"), "utf8")).toMatch(/\tpull -q --no-rebase --no-edit -s resolve origin \(pick\): In-index merge\n/);
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    expect(reachable(merge)).toBe(true);
  });

  // R1, RP1c: a branch named `foo(pick)` has no space before `(`, and `-s resolve` logs `In-index merge`: refused and kept.
  onDarwin("refuses a `-s resolve` merge `pull` of a branch named foo(pick) on a detached HEAD (RP1c)", async () => {
    const tree = linkedWorktree();
    git(repo, "branch", "-q", "foo(pick)", "main");
    git(repo, "checkout", "-q", "foo(pick)");
    writeFileSync(join(repo, "p.txt"), "p\n");
    git(repo, "add", "p.txt");
    git(repo, "commit", "-q", "-m", "on foo(pick)");
    git(repo, "push", "-q", "origin", "foo(pick)");
    git(repo, "checkout", "-q", "main");
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, "d.txt", "d\n", "detached");
    git(tree.path, "push", "-q", "origin", "HEAD:refs/heads/saved");
    git(tree.path, "fetch", "-q", "origin");
    git(tree.path, "pull", "-q", "--no-rebase", "--no-edit", "-s", "resolve", "origin", "foo(pick)");
    const merge = head(tree.path);
    git(tree.path, "checkout", "-q", tree.branch);
    expect(readFileSync(join(tree.admin, "logs", "HEAD"), "utf8")).toMatch(/\tpull -q --no-rebase --no-edit -s resolve origin foo\(pick\): In-index merge\n/);
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    expect(reachable(merge)).toBe(true);
  });

  // R1, space before `(` pin: even when the suffix is not a known merge-pull message, a missing space before `(` never matches `REBASE_STEP`.
  onDarwin("refuses a reflog entry whose `(pick): ` has no space before `(` regardless of suffix (RP1c-space)", async () => {
    const tree = linkedWorktree();
    git(tree.path, "checkout", "-q", "--detach");
    writeFileSync(join(tree.path, "d.txt"), "d\n");
    git(tree.path, "add", "d.txt");
    gitEditing(tree.path, { GIT_REFLOG_ACTION: "pull origin foo(pick)" }, "commit", "-q", "-m", "detached");
    const d = head(tree.path);
    git(tree.path, "checkout", "-q", tree.branch);
    expect(readFileSync(join(tree.admin, "logs", "HEAD"), "utf8")).toMatch(/\tpull origin foo\(pick\): detached\n/);
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    expect(reachable(d)).toBe(true);
  });

  // R2, RP3: a hand-copied admin folder `dup2` while `dup` stays on disk; `worktree list` lists `dup` twice, neither prunable,
  // and `git worktree prune` deletes `dup2` as a duplicate entry.
  onDarwin("refuses when the only other reflog naming a commit is a duplicate non-prunable admin folder on disk (RP3)", async () => {
    const tree = linkedWorktree();
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, "d.txt", "d\n", "d");
    const d = head(tree.path);
    git(tree.path, "checkout", "-q", tree.branch);
    const other = linkedWorktree("dup", { push: false });
    cpSync(other.admin, `${other.admin}2`, { recursive: true });
    writeFileSync(join(other.path, ".git"), `gitdir: ${other.admin}2\n`);
    git(other.path, "checkout", "-q", "--detach", d);
    git(other.path, "checkout", "-q", "--detach", "main");
    const listing = git(repo, "worktree", "list", "--porcelain");
    expect(listing.split(`worktree ${other.path}\n`)).toHaveLength(3);
    expect(listing).not.toMatch(/\nprunable /);
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    git(repo, "worktree", "prune");
    expect(reachable(d)).toBe(true);
  });

  // R2, RP3b: an admin folder whose `gitdir` points at the main checkout `<repo>/.git`; `worktree list` lists `<repo>` twice
  // (main + linked, neither prunable), and `git worktree prune` deletes the linked admin folder as a duplicate entry.
  onDarwin("refuses when the only other reflog naming a commit is an admin folder pointing to the main checkout (RP3b)", async () => {
    const tree = linkedWorktree();
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, "d.txt", "d\n", "d");
    const d = head(tree.path);
    git(tree.path, "checkout", "-q", tree.branch);
    const other = linkedWorktree("dup", { push: false });
    git(other.path, "checkout", "-q", "--detach", d);
    git(other.path, "checkout", "-q", "--detach", "main");
    const realRepo = realpathSync(repo);
    writeFileSync(join(other.admin, "gitdir"), `${realRepo}/.git\n`);
    rmSync(other.path, { recursive: true, force: true });
    const listing = git(repo, "worktree", "list", "--porcelain");
    expect(listing.split(`worktree ${realRepo}\n`)).toHaveLength(3);
    expect(listing).not.toMatch(/\nprunable /);
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    git(repo, "worktree", "prune");
    expect(reachable(d)).toBe(true);
  });

  // R2, RP3d-case: on a case-folding volume, `dup` and uppercase `DUP` share one folder `(dev, ino)` while `worktree list`
  // prints two distinct strings, neither prunable, and `git worktree prune` deletes `dup2` as a duplicate entry.
  onDarwin("refuses when the only other reflog naming a commit is a case-folded duplicate admin folder on disk (RP3d-case)", async (context) => {
    if (caseSensitive(repo)) context.skip("the temp folder is case-sensitive, so uppercase DUP does not share dup's folder");
    const tree = linkedWorktree();
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, "d.txt", "d\n", "d");
    const d = head(tree.path);
    git(tree.path, "checkout", "-q", tree.branch);
    const other = linkedWorktree("dup", { push: false });
    cpSync(other.admin, `${other.admin}2`, { recursive: true });
    writeFileSync(join(other.path, ".git"), `gitdir: ${other.admin}2\n`);
    git(other.path, "checkout", "-q", "--detach", d);
    git(other.path, "checkout", "-q", "--detach", "main");
    const upper = join(dirname(other.path), "DUP");
    writeFileSync(join(`${other.admin}2`, "gitdir"), `${upper}/.git\n`);
    const listing = git(repo, "worktree", "list", "--porcelain");
    expect(listing).toContain(`worktree ${other.path}\n`);
    expect(listing).toContain(`worktree ${upper}\n`);
    expect(listing).not.toMatch(/\nprunable /);
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    git(repo, "worktree", "prune");
    expect(reachable(d)).toBe(true);
  });

  // R3, RP10-start (kills M3: `start` in `REBASE_STEP`): `rebase --onto <branch-from-removed-wt> main` hits conflict, aborts,
  // and the branch is deleted. `rebase (start)` is the only entry naming T1 as new, chained to `rebase (abort)`.
  onDarwin("refuses after `rebase --onto` a branch from a removed worktree hits conflict and aborts, branch then deleted (RP10-start)", async () => {
    const tree = linkedWorktree();
    commitFile(tree, "a.txt", "from wt\n", "WT change");
    git(tree.path, "push", "-q", "origin", tree.branch);
    const bee = linkedWorktree("bee", { push: false });
    commitFile(bee, "a.txt", "from bee\n", "T1 onto");
    const t1 = head(bee.path);
    git(repo, "worktree", "remove", bee.path);
    expect(() => git(tree.path, "rebase", "-q", "--onto", bee.branch, "main")).toThrow();
    git(tree.path, "rebase", "--abort");
    git(repo, "branch", "-q", "-D", bee.branch);
    expect(readFileSync(join(tree.admin, "logs", "HEAD"), "utf8")).toMatch(new RegExp(`\trebase \\(start\\): checkout ${bee.branch}\n`));
    expect(reachable(t1)).toBe(true);
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    expect(reachable(t1)).toBe(true);
  });

  // R3, RP9-abort (kills M4: `abort` in `REBASE_STEP`): `rebase main <branch-from-removed-wt>` hits conflict, aborts,
  // checks out `tree.branch`, and deletes the branch. `rebase (abort)` is the only entry naming T1 as new, chained to `checkout`.
  onDarwin("refuses after a two-argument rebase of a branch from a removed worktree hits conflict and aborts, branch then deleted (RP9-abort)", async () => {
    const tree = linkedWorktree();
    const bee = linkedWorktree("bee", { push: false });
    commitFile(bee, "a.txt", "from bee\n", "T1 conflict");
    const t1 = head(bee.path);
    git(repo, "worktree", "remove", bee.path);
    writeFileSync(join(repo, "a.txt"), "from main\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-q", "-m", "main conflict");
    expect(() => git(tree.path, "rebase", "-q", "main", bee.branch)).toThrow();
    git(tree.path, "rebase", "--abort");
    git(tree.path, "checkout", "-q", tree.branch);
    git(repo, "branch", "-q", "-D", bee.branch);
    expect(readFileSync(join(tree.admin, "logs", "HEAD"), "utf8")).toMatch(new RegExp(`\trebase \\(abort\\): returning to refs/heads/${bee.branch}\n`));
    expect(reachable(t1)).toBe(true);
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    expect(reachable(t1)).toBe(true);
  });

  // R3, RP2 (kills M11: `Fast-forward$` dropped from lookahead): a fast-forward `pull --ff-only` of `(pick)` from a local bare
  // repo on detached HEAD logs `pull -q --ff-only ... (pick): Fast-forward`.
  onDarwin("refuses a fast-forward `pull --ff-only` of a branch named (pick) on a detached HEAD, left behind (RP2)", async () => {
    const tree = linkedWorktree();
    const extra = join(sb.home, "dev", "extra.git");
    mkdirSync(extra, { recursive: true, mode: 0o755 });
    git(extra, "init", "-q", "--bare", "-b", "main");
    git(repo, "push", "-q", extra, "main");
    const tmp = linkedWorktree("tmp", { push: false });
    git(tmp.path, "checkout", "-q", "-b", "(pick)", "main");
    commitFile(tmp, "ff.txt", "ff\n", "FF commit");
    const ffc = head(tmp.path);
    git(tmp.path, "push", "-q", extra, "(pick)");
    git(repo, "worktree", "remove", tmp.path);
    git(repo, "branch", "-q", "-D", "(pick)");
    git(repo, "branch", "-q", "-D", tmp.branch);
    git(tree.path, "checkout", "-q", "--detach", "main");
    git(tree.path, "pull", "-q", "--ff-only", extra, "(pick)");
    expect(head(tree.path)).toBe(ffc);
    git(tree.path, "checkout", "-q", tree.branch);
    expect(readFileSync(join(tree.admin, "logs", "HEAD"), "utf8")).toMatch(/\tpull -q --ff-only .+ \(pick\): Fast-forward\n/);
    expect(reachable(ffc)).toBe(true);
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    expect(reachable(ffc)).toBe(true);
  });

  // R4 + N11 (kills M14/x10: unanchored `REBASE_STEP`): detached commits whose subjects contain `pull (pick): ` and
  // `rebase (pick): `, left by checkout, must never be matched inside `commit: ...`.
  onDarwin("refuses detached commits whose subjects contain pull (pick): or rebase (pick):, left by checkout (RP6a-clean)", async () => {
    const tree = linkedWorktree();
    git(tree.path, "checkout", "-q", "--detach");
    commitFile(tree, "s1.txt", "1\n", "fix pull (pick): something");
    const c1 = head(tree.path);
    commitFile(tree, "s2.txt", "2\n", "fix rebase (pick): something");
    const c2 = head(tree.path);
    git(tree.path, "checkout", "-q", tree.branch);
    const own = readFileSync(join(tree.admin, "logs", "HEAD"), "utf8");
    expect(own).toMatch(/\tcommit: fix pull \(pick\): something\n/);
    expect(own).toMatch(/\tcommit: fix rebase \(pick\): something\n/);
    expect((await removeOne(tree.path)).summary).toMatchObject(refusedReflogOnly);
    untouched(tree);
    expect(reachable(c1)).toBe(true);
    expect(reachable(c2)).toBe(true);
  });
});
