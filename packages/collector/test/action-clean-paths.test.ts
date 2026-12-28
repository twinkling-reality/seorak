/*
 * `clean` on path rows (ADR 011 decision 8c, U5b1): a dependency folder, a
 * build folder, or a catalog cache, each re-checked at the moment it would be
 * removed, never on the classifier's word alone.
 *
 * Every test runs in its own sandbox (fixtures/actions/sandbox.ts). The
 * repositories are real, made with /usr/bin/git inside the sandbox with git's
 * own variables scrubbed and no system config, and the runner's git reads them
 * through its read-only reader. The process snapshot, the process table, and
 * the classifier are fakes. No real cache, repository, or process is touched.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RESOURCE_ACTION_LIMITS, type ResourceKind, type ResourceTool } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readDrains } from "../src/actions/drained.ts";
import { writeActionRequest, type ActionRequestFile } from "../src/actions/inbox.ts";
import {
  agentDataParents,
  agentDataPatterns,
  agentDataSessions,
  cacheParents,
  kindEvidence,
  pathPlan,
  setAsideFolderFor,
  trashPlan,
} from "../src/actions/kinds.ts";
import { NODE_READ_IO, type ReadIo } from "../src/actions/remove.ts";
import { RECLAIM_RUN_LIMITS, RECLAIM_RUN_MAX_MS, runReclaim, type ReclaimRunOptions, type ReclaimRunResult } from "../src/actions/runner.ts";
import { TRASH_TIMEOUT_MS } from "../src/actions/trash.ts";
import { PATH_ITEM_WALK_LIMITS } from "../src/actions/verify.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { readOrCreateSalt } from "../src/git.ts";
import { resourceRefFor, servedResourceFingerprintFor } from "../src/local-resource-queries.ts";
import { actionAuditPath, actionInboxDirectory, actionRemaindersPath, actionRunnerLockPath, actionTakenDirectory } from "../src/paths.ts";
import { GIT_EVIDENCE_TIMEOUT_MS, createGitEvidenceSources } from "../src/resources/git-evidence.ts";
import type { CatalogEntry } from "../src/resources/catalog.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { createPrivacyGuard } from "../src/resources/privacy.ts";
import type { ResourceClassifier } from "../src/resources/query.ts";
import { RESOURCE_REMEASURE_MS, openResourceStore, type ResourceRecord } from "../src/resources/store.ts";
import type { ProcessSnapshot } from "../src/resources/platform/types.ts";
import { claudeProjectFolderName } from "../src/resources/tools/agents.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";
import { manualClock, pacedGit } from "./fixtures/resources/paced-git.ts";
import { currentBytes, sampleRecord } from "./fixtures/resources/records.ts";

const DAY_MS = 24 * 60 * 60_000;
/**
 * Four days ahead of the real clock: quiet is measured on the later of mtime
 * and ctime, a test cannot set ctime back, and the longest window here
 * (dependencies) is three days.
 */
const NOW = new Date(Math.ceil(Date.now() / 1_000) * 1_000 + 4 * DAY_MS);
const STORED_FINGERPRINT = "b".repeat(64);

let sb: Sandbox;
let repo: string;
beforeEach(() => {
  sb = sandbox();
  repo = makeRepo("app");
});
afterEach(() => {
  sb.restore();
});

// ---------------------------------------------------------------------------
// The world a test builds
// ---------------------------------------------------------------------------

/** Git's variables stripped and no system config, so a fixture command acts on the sandbox alone. */
function fixtureEnv(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    HOME: sb.home,
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("/usr/bin/git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: fixtureEnv(),
    stdio: "ignore",
  });
}

/** A committed repository: a tracked npm lockfile, a Cargo.toml, and an ignore list for the usual outputs. */
function makeRepo(name: string, files: Record<string, string> = {}): string {
  const path = join(sb.home, "dev", name);
  mkdirSync(path, { recursive: true, mode: 0o755 });
  git(path, "init", "-q", "-b", "main");
  const tracked: Record<string, string> = {
    "package.json": "{}\n",
    "package-lock.json": "{}\n",
    "Cargo.toml": "[package]\n",
    ".gitignore": "node_modules/\ndist/\ntarget/\n.venv/\n",
    ...files,
  };
  for (const [file, text] of Object.entries(tracked)) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    writeFileSync(join(path, file), text);
  }
  git(path, "add", "-A");
  git(path, "commit", "-q", "-m", "fixture");
  return path;
}

/** Set every entry's times, deepest first. */
function age(path: string, ageMs: number): void {
  const stats = lstatSync(path);
  const when = new Date(NOW.getTime() - ageMs);
  if (stats.isSymbolicLink()) {
    lutimesSync(path, when, when);
    return;
  }
  if (stats.isDirectory()) for (const name of readdirSync(path)) age(join(path, name), ageMs);
  utimesSync(path, when, when);
}

/** A folder holding `files` (a trailing slash makes a folder), old enough for every window. */
function fill(path: string, files: string[] = ["pkg/index.js"], ageMs = 4 * DAY_MS): string {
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

const PROOF: Partial<Record<ResourceKind, string>> = {
  dependencies: "restores_from_lockfile",
  build_output: "rebuilds_from_source",
  cache: "refetches_from_registry",
};

interface RowSpec {
  kind: ResourceKind;
  tool: ResourceTool;
  path: string;
  root?: string;
  ruleId?: string | null;
  pattern?: string | null;
  owner?: ResourceRecord["owner"];
  bytes?: ResourceRecord["bytes"];
  facts?: ResourceRecord["facts"];
  repoId?: string;
}

/** A path row as the scanner would have recorded it, safe with its kind's proof and `clean` offered. */
function ledgerRow(spec: RowSpec): string {
  const stats = lstatSync(spec.path);
  const location = { type: "path" as const, path: spec.path };
  const resourceId = resourceIdFor(spec.kind, location);
  const opened = openResourceStore({ directory: sb.seorak });
  if (!opened.ok) throw new Error(opened.reason);
  try {
    opened.store.writeState("pass", { completedAt: NOW.toISOString() }, NOW.toISOString());
    opened.store.upsertResource(
      sampleRecord({
        resourceId,
        kind: spec.kind,
        tool: spec.tool,
        scope: spec.kind === "cache" ? "machine" : "project",
        repoId: spec.kind === "cache" ? null : "repo-a",
        location,
        root: spec.root ?? repo,
        device: stats.dev,
        inode: stats.ino,
        ruleId: spec.ruleId ?? null,
        pattern: spec.pattern === undefined ? `<repo>/**/${spec.path.slice(spec.path.lastIndexOf("/") + 1)}` : spec.pattern,
        ...(spec.owner === undefined ? {} : { owner: spec.owner }),
        ...(spec.repoId === undefined ? {} : { repoId: spec.repoId }),
        ...(spec.bytes === undefined ? {} : { bytes: spec.bytes }),
        ...(spec.facts === undefined ? {} : { facts: spec.facts }),
        classification: { state: "safe", reasons: [PROOF[spec.kind]!] as never, checkedAt: NOW.toISOString(), fingerprint: STORED_FINGERPRINT },
        fix: "clean",
      }),
    );
  } finally {
    opened.store.close();
  }
  return resourceId;
}

let requestSeq = 0;
function queue(resourceId: string): ActionRequestFile {
  const salt = readOrCreateSalt(sb.seorak);
  requestSeq += 1;
  const request: ActionRequestFile = {
    version: 1,
    requestRef: `req_${requestSeq.toString(16).padStart(32, "0")}`,
    queuedAt: new Date(NOW.getTime() - 1_000).toISOString(),
    expiresAt: new Date(NOW.getTime() - 1_000 + RESOURCE_ACTION_LIMITS.requestLifetimeMs).toISOString(),
    source: "http",
    action: "clean",
    resourceRef: resourceRefFor(salt, resourceId),
    resourceId,
    fingerprint: servedResourceFingerprintFor(salt, STORED_FINGERPRINT),
    acknowledged: [],
  };
  writeActionRequest(sb.seorak, request);
  return request;
}

/** Safe with the row's own proof, the stored fingerprint, and `clean`: a classifier that says yes. */
const yes: ResourceClassifier = (record, at) => ({
  state: "safe",
  reasons: record.classification.reasons,
  fingerprint: STORED_FINGERPRINT,
  checkedAt: at.toISOString(),
  fix: "clean",
  prevent: null,
});

function snapshot(cwd: Record<number, string> = {}): ProcessSnapshot {
  return { takenAtMs: NOW.getTime(), processes: [], cwd: new Map(Object.entries(cwd).map(([pid, path]) => [Number(pid), path])), text: new Map(), open: new Map() };
}

async function run(options: Partial<ReclaimRunOptions> = {}): Promise<ReclaimRunResult> {
  return await runReclaim({
    directory: sb.seorak,
    home: sb.home,
    tempRoot: sb.tmp,
    configuredRoots: [sb.tmp],
    registeredCheckouts: [repo],
    env: {},
    pid: process.pid,
    ppid: 1,
    now: () => NOW,
    classifier: yes,
    snapshot: async () => snapshot(),
    processTable: async () => [],
    processAlive: async () => false,
    ...options,
  });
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

function journal(): string[] {
  const path = actionRemaindersPath(sb.seorak);
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
}

/** A clock that runs `between` once, after the item's check and before its rename (see action-runner.test.ts). */
function whenOpened(between: () => void): () => Date {
  let done = false;
  return () => {
    if (!done && journal().length > 0) {
      done = true;
      between();
    }
    return NOW;
  };
}

/** Clean `path` as a row of `kind` and report the request's summary. */
async function cleanOne(spec: RowSpec, options: Partial<ReclaimRunOptions> = {}) {
  queue(ledgerRow(spec));
  const result = await run(options);
  expect(result.error).toBeNull();
  return result.requests.at(-1)!;
}

const nodeModules = () => fill(join(repo, "node_modules"));
const deps = (path: string, tool: ResourceTool = "npm"): RowSpec => ({ kind: "dependencies", tool, path });
const build = (path: string, tool: ResourceTool = "unknown"): RowSpec => ({ kind: "build_output", tool, path });

// ---------------------------------------------------------------------------

describe("U5c N2: a path row's ledger size bounds a drain only while the scanner's own rule calls it current", () => {
  /** The size the scanner would store sizing `path` now, at the run's clock. */
  const current = (path: string): ResourceRecord["bytes"] => currentBytes(lstatSync(path), NOW.getTime());
  /** A salted repo id, as the ledger holds one: the footprint drains only a project it can name. */
  const SALTED = "b".repeat(64);

  it("a size measured now, at the item's own top-level time, rides on the \"before\" line and bounds the drain", async () => {
    const path = nodeModules();
    expect(await cleanOne({ ...deps(path), repoId: SALTED, bytes: current(path) })).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(audit().find((line) => line.phase === "before")!.ledgerPrivateBytes).toBe(1_000);
    // The removal counted whole blocks, more than the ledger's 1,000: the drain is the smaller.
    expect(readDrains(sb.seorak, NOW)).toEqual([expect.objectContaining({ scope: "project", layer: "sediment", bytesFreed: 1_000 })]);
  });

  it("a size the classify phase flagged for re-measuring gives no ledger size and drains nothing", async () => {
    const path = nodeModules();
    expect(await cleanOne({ ...deps(path), repoId: SALTED, bytes: current(path), facts: { remeasure: true } })).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(audit().find((line) => line.phase === "before")!.ledgerPrivateBytes).toBeNull();
    expect(readDrains(sb.seorak, NOW)).toEqual([]);
  });

  it("a size measured before the item's top-level time last changed gives no ledger size and drains nothing", async () => {
    const path = nodeModules();
    const bytes = current(path);
    expect(await cleanOne({ ...deps(path), repoId: SALTED, bytes: { ...bytes, topMtimeMs: bytes.topMtimeMs! - 1_000 } })).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(audit().find((line) => line.phase === "before")!.ledgerPrivateBytes).toBeNull();
    expect(readDrains(sb.seorak, NOW)).toEqual([]);
  });

  it("a size measured a day before the run gives no ledger size and drains nothing", async () => {
    const path = nodeModules();
    const measuredAt = new Date(NOW.getTime() - RESOURCE_REMEASURE_MS).toISOString();
    expect(await cleanOne({ ...deps(path), repoId: SALTED, bytes: { ...current(path), measuredAt } })).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(audit().find((line) => line.phase === "before")!.ledgerPrivateBytes).toBeNull();
    expect(readDrains(sb.seorak, NOW)).toEqual([]);
  });

  it("a size measured at a time after the run's clock gives no ledger size and drains nothing", async () => {
    const path = nodeModules();
    const measuredAt = new Date(NOW.getTime() + 30 * RESOURCE_REMEASURE_MS).toISOString();
    expect(await cleanOne({ ...deps(path), repoId: SALTED, bytes: { ...current(path), measuredAt } })).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(audit().find((line) => line.phase === "before")!.ledgerPrivateBytes).toBeNull();
    expect(readDrains(sb.seorak, NOW)).toEqual([]);
  });

  it("holds a sub-millisecond top-level time at its floor, as the scanner stores it, so the size stays current", async () => {
    const path = nodeModules();
    // A time this test chooses, whose fraction of a millisecond rounds up: floor and round differ.
    const seconds = Math.floor((NOW.getTime() - 4 * RESOURCE_REMEASURE_MS) / 1_000) + 0.6789;
    utimesSync(path, seconds, seconds);
    const stats = lstatSync(path);
    expect(stats.mtimeMs - Math.floor(stats.mtimeMs)).toBeGreaterThanOrEqual(0.5);
    expect(current(path).topMtimeMs).toBe(Math.floor(stats.mtimeMs));
    expect(await cleanOne({ ...deps(path), repoId: SALTED, bytes: current(path) })).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(audit().find((line) => line.phase === "before")!.ledgerPrivateBytes).toBe(1_000);
    expect(readDrains(sb.seorak, NOW)).toEqual([expect.objectContaining({ scope: "project", layer: "sediment", bytesFreed: 1_000 })]);
  });
});

describe("dependencies", () => {
  it("removes an old node_modules that git ignores and that restores from a tracked lockfile, setting it aside at the checkout's top", async () => {
    const path = nodeModules();
    const summary = await cleanOne(deps(path));
    expect(summary).toMatchObject({ outcome: "done", removed: 1, partial: 0, skipped: {} });
    expect(existsSync(path)).toBe(false);
    const before = audit().find((line) => line.phase === "before")!;
    expect(before).toMatchObject({ location: path, kind: "dependencies" });
    // The fixture's size is days old, at a top-level time that is not the item's: due for re-measuring by
    // the scanner's own rule, so no ledger size rides on the "before" line to bound a drain (U5c N2).
    expect(before.ledgerPrivateBytes).toBeNull();
    expect(dirname(before.setAside!)).toBe(repo);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ outcome: "removed", setAside: null });
    expect(journal()).toEqual([JSON.stringify({ open: before.setAside }), JSON.stringify({ close: before.setAside })]);
    // Everything git tracks is still there.
    expect(readdirSync(repo).sort()).toEqual([".git", ".gitignore", "Cargo.toml", "package-lock.json", "package.json"]);
  });

  it("removes a credential name inside a dependency folder with the rest, and leaves the same name in a build folder", async () => {
    const modules = fill(join(repo, "node_modules"), ["pkg/test/fixtures/key.pem", "pkg/index.js"]);
    expect(await cleanOne(deps(modules))).toMatchObject({ removed: 1, partial: 0 });
    expect(existsSync(modules)).toBe(false);

    const dist = fill(join(repo, "dist"), ["fixtures/key.pem", "out.js"]);
    expect(await cleanOne(build(dist))).toMatchObject({ removed: 0, skipped: { holds_credentials: 1 } });
    expect(readFileSync(join(dist, "fixtures", "key.pem"), "utf8")).toBe("x".repeat(64));
  });

  it("leaves a credential written into a build folder after its check, and removes one written into a dependency folder", async () => {
    const dist = fill(join(repo, "dist"), ["out.js"]);
    const built = await cleanOne(build(dist), { now: whenOpened(() => writeFileSync(join(dist, "id_rsa"), "secret")) });
    expect(built).toMatchObject({ removed: 0, partial: 1 });
    const remainder = audit().find((line) => line.phase === "after")!.setAside!;
    expect(readdirSync(remainder)).toEqual(["id_rsa"]);

    rmSync(actionRemaindersPath(sb.seorak));
    const modules = nodeModules();
    expect(await cleanOne(deps(modules), { now: whenOpened(() => writeFileSync(join(modules, "id_rsa"), "secret")) })).toMatchObject({
      removed: 1,
      partial: 0,
    });
  });

  it("leaves a dependency folder git does not ignore", async () => {
    repo = makeRepo("unignored", { ".gitignore": "dist/\n" });
    const path = nodeModules();
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { not_reproducible: 1 } });
    expect(existsSync(path)).toBe(true);
  });

  it("leaves a dependency folder whose lockfile git does not track, and one with only a manifest for a lockfile tool", async () => {
    git(repo, "rm", "-q", "--cached", "package-lock.json");
    git(repo, "commit", "-q", "-m", "untrack");
    const path = nodeModules();
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { not_reproducible: 1 } });
    rmSync(join(repo, "package-lock.json"));
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { not_reproducible: 1 } });
    expect(existsSync(path)).toBe(true);
  });

  it("leaves a dependency folder when git cannot say whether its lockfile is tracked", async () => {
    // The item's own folder is a nested repository that ignores it; the lockfile above sits in the outer one, whose index is unreadable.
    const web = join(repo, "packages", "web");
    mkdirSync(web, { recursive: true, mode: 0o755 });
    writeFileSync(join(web, "package.json"), "{}\n");
    writeFileSync(join(web, ".gitignore"), "node_modules/\n");
    git(web, "init", "-q", "-b", "main");
    git(web, "add", "-A");
    git(web, "commit", "-q", "-m", "nested");
    const path = fill(join(web, "node_modules"));
    writeFileSync(join(repo, ".git", "index"), "not an index");
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    expect(existsSync(path)).toBe(true);
  });

  it("removes a uv environment that restores from its tracked manifest", async () => {
    repo = makeRepo("py", { "pyproject.toml": "[project]\n" });
    const venv = fill(join(repo, ".venv"), ["lib/site.py"]);
    expect(await cleanOne(deps(venv, "uv"))).toMatchObject({ removed: 1 });
    expect(existsSync(venv)).toBe(false);
  });

  it("leaves a dependency folder holding a tracked file", async () => {
    const path = nodeModules();
    writeFileSync(join(path, "vendored.js"), "x");
    git(repo, "add", "-f", "node_modules/vendored.js");
    git(repo, "commit", "-q", "-m", "vendor");
    age(path, 4 * DAY_MS);
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { tracked_inside: 1 } });
    expect(existsSync(join(path, "vendored.js"))).toBe(true);
  });

  it("leaves a dependency folder changed within three days, and removes a build folder two days quiet", async () => {
    const modules = fill(join(repo, "node_modules"), ["pkg/index.js"], 2 * DAY_MS);
    expect(await cleanOne(deps(modules))).toMatchObject({ removed: 0, skipped: { recently_active: 1 } });
    age(modules, 3 * DAY_MS);
    expect(await cleanOne(deps(modules))).toMatchObject({ removed: 1 });
    const dist = fill(join(repo, "dist"), ["out.js"], 2 * DAY_MS);
    expect(await cleanOne(build(dist))).toMatchObject({ removed: 1 });
    const fresh = fill(join(repo, "dist"), ["out.js"], DAY_MS - 60_000);
    expect(await cleanOne(build(fresh))).toMatchObject({ removed: 0, skipped: { recently_active: 1 } });
  });
});

describe("which repository answers for an item, and what restores a dependency folder", () => {
  it("leaves a build folder in a registered checkout with no repository of its own, whatever a repository above it ignores", async () => {
    // The outer repository ignores everything, so by its word `dist` is ignored and holds nothing tracked.
    const outer = join(sb.home, "dev", "outer");
    mkdirSync(outer, { recursive: true, mode: 0o755 });
    git(outer, "init", "-q", "-b", "main");
    writeFileSync(join(outer, ".gitignore"), "*\n");
    git(outer, "add", "-f", ".gitignore");
    git(outer, "commit", "-q", "-m", "ignore everything");
    for (const own of ["no .git", "an empty .git", "a .git that names no repository"] as const) {
      const app = join(outer, `app-${own.length}`);
      mkdirSync(app, { mode: 0o755 });
      if (own === "an empty .git") mkdirSync(join(app, ".git"));
      if (own === "a .git that names no repository") writeFileSync(join(app, ".git"), `gitdir: ${join(sb.root, "nowhere")}\n`);
      const dist = fill(join(app, "dist"), ["handwritten-notes.md"]);
      const summary = await cleanOne({ ...build(dist), root: app }, { registeredCheckouts: [app] });
      expect(summary, own).toMatchObject({ outcome: "done", removed: 0, partial: 0, skipped: { unverified: 1 } });
      expect(readFileSync(join(dist, "handwritten-notes.md"), "utf8"), own).toBe("x".repeat(64));
    }
    expect(audit().some((line) => line.phase === "before")).toBe(false);
  });

  it("leaves a dependency folder under a lockfile above it unless git tracks the manifest beside it", async () => {
    const legacy = join(repo, "tools", "legacy");
    const path = fill(join(legacy, "node_modules"));
    // No manifest beside it: the tracked lockfile at the root does not say what this folder held.
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { not_reproducible: 1 } });
    // A manifest git does not track.
    writeFileSync(join(legacy, "package.json"), "{}\n");
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { not_reproducible: 1 } });
    expect(readFileSync(join(path, "pkg", "index.js"), "utf8")).toBe("x".repeat(64));
    expect(audit().some((line) => line.phase === "before")).toBe(false);
    // Tracked, it is a workspace member the lockfile above restores.
    git(repo, "add", "tools/legacy/package.json");
    git(repo, "commit", "-q", "-m", "member");
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 1 });
  });

  it("gives all of one item's questions to git one deadline between them", async () => {
    const path = nodeModules();
    const guard = createPrivacyGuard({ platform: process.platform, home: sb.home });
    const record = { kind: "dependencies" as const, tool: "npm" as const, location: { type: "path" as const, path } };
    // A git that takes a quarter second per question, on a clock only the test moves.
    const ask = async (timeoutMs: number) => {
      const clock = manualClock();
      const paced = pacedGit(clock, 250);
      const reason = await kindEvidence(record, null, {
        root: repo,
        registeredCheckouts: [repo],
        guard,
        nowMs: NOW.getTime(),
        sources: createGitEvidenceSources({ registeredCheckouts: [repo], guard, timeoutMs, cache: null, now: clock.now, run: paced.run }),
      });
      return { reason, timeouts: paced.timeouts() };
    };
    // Five answers of a quarter second each (three for the folder, two for its lockfile): inside five seconds, never
    // inside one, where the fifth question is asked of no git at all.
    expect(await ask(5_000)).toEqual({ reason: null, timeouts: [5_000, 4_750, 4_500, 4_250, 4_000] });
    expect(await ask(1_000)).toEqual({ reason: "unverified", timeouts: [1_000, 750, 500, 250] });
  });

  it("asks git after the walk, so a file git comes to track while the item is walked leaves it", async () => {
    const dist = fill(join(repo, "dist"), ["old.js", "more/a.js"]);
    let staged = false;
    const io: ReadIo = {
      lstat: (at) => NODE_READ_IO.lstat(at),
      readdir(at) {
        if (at === dist && !staged) {
          staged = true;
          git(repo, "add", "-f", "dist/old.js");
        }
        return NODE_READ_IO.readdir(at);
      },
    };
    expect(await cleanOne(build(dist), { io })).toMatchObject({ removed: 0, partial: 0, skipped: { tracked_inside: 1 } });
    expect(staged).toBe(true);
    expect(readFileSync(join(dist, "old.js"), "utf8")).toBe("x".repeat(64));
  });
});

describe("build folders", () => {
  it("never removes what sits in a stranded stage or set-aside folder, though git ignores it", async () => {
    for (const folder of [".seorak-trash-r-1", ".seorak-reclaim-r-5"]) {
      const dist = fill(join(repo, folder, "dist"), ["a.js"]);
      expect(await cleanOne(build(dist))).toMatchObject({ removed: 0, skipped: { outside_roots: 1 } });
      expect(readdirSync(dist)).toEqual(["a.js"]);
    }
    // The same folder anywhere else goes.
    const dist = fill(join(repo, "dist"), ["a.js"]);
    expect(await cleanOne(build(dist))).toMatchObject({ removed: 1 });
  });

  it("holds only the item's own path to the protected paths, so a link into a kept folder goes with it", async () => {
    mkdirSync(join(sb.home, "Documents"), { recursive: true, mode: 0o700 });
    writeFileSync(join(sb.home, "Documents", "kept.txt"), "kept\n");
    const dist = fill(join(repo, "dist"), ["out.js"]);
    symlinkSync(join(sb.home, "Documents"), join(dist, "docs"));
    age(dist, 4 * DAY_MS);
    expect(await cleanOne(build(dist))).toMatchObject({ removed: 1, skipped: {} });
    expect(existsSync(dist)).toBe(false);
    expect(readFileSync(join(sb.home, "Documents", "kept.txt"), "utf8")).toBe("kept\n");
  });

  it("leaves a build folder git does not ignore, and one holding a tracked file", async () => {
    const out = fill(join(repo, "out"), ["a.js"]);
    expect(await cleanOne(build(out))).toMatchObject({ removed: 0, skipped: { dirty: 1 } });
    const dist = fill(join(repo, "dist"), ["a.js"]);
    git(repo, "add", "-f", "dist/a.js");
    git(repo, "commit", "-q", "-m", "track");
    age(dist, 4 * DAY_MS);
    expect(await cleanOne(build(dist))).toMatchObject({ removed: 0, skipped: { tracked_inside: 1 } });
    expect(existsSync(out) && existsSync(dist)).toBe(true);
  });

  it("removes a cargo target beside its Cargo.toml under the catalog entry, and leaves one whose Cargo.toml is gone", async () => {
    const s3 = { tool: "cargo" as ResourceTool, ruleId: "S3", pattern: "<repo>/**/target" };
    const target = fill(join(repo, "target"), ["debug/app"]);
    expect(await cleanOne({ ...build(target), ...s3 })).toMatchObject({ removed: 1 });
    git(repo, "rm", "-q", "Cargo.toml");
    git(repo, "commit", "-q", "-m", "no cargo");
    const again = fill(join(repo, "target"), ["debug/app"]);
    expect(await cleanOne({ ...build(again), ...s3 })).toMatchObject({ removed: 0, skipped: { not_reproducible: 1 } });
    expect(existsSync(again)).toBe(true);
  });

  it("leaves a build folder when git or the sibling check cannot answer", async () => {
    // git is never asked about a name a pathspec would read as a pattern.
    const odd = fill(join(repo, "out[1]"), ["a.js"]);
    expect(await cleanOne(build(odd))).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    const s3 = { tool: "cargo" as ResourceTool, ruleId: "S3", pattern: "<repo>/**/target" };
    const target = fill(join(repo, "target"), ["debug/app"]);
    const base = createPrivacyGuard({ platform: process.platform, home: sb.home });
    const privacyGuard = { ...base, isProtected: (path: string) => path.endsWith("Cargo.toml") || base.isProtected(path) };
    expect(await cleanOne({ ...build(target), ...s3 }, { privacyGuard })).toMatchObject({ removed: 0, skipped: { unverified: 1 } });
    expect(existsSync(odd) && existsSync(target)).toBe(true);
  });
});

describe("which rows and entries are built", () => {
  const entry = (preconditions: CatalogEntry["preconditions"]): CatalogEntry => ({
    tool: "unknown",
    platforms: ["darwin", "linux"],
    roots: ["~/x"],
    safeReasons: ["refetches_from_registry"],
    preconditions,
  });
  const row = (kind: ResourceKind) => ({ kind, location: { type: "path" as const, path: "/x" } });

  it("builds only checks the runner makes, on kinds they mean something for", () => {
    expect(pathPlan(row("dependencies"), null)).toEqual({ ok: true, quietMs: 3 * DAY_MS, credentialNames: "allow" });
    expect(pathPlan(row("build_output"), null)).toEqual({ ok: true, quietMs: DAY_MS, credentialNames: "skip" });
    expect(pathPlan(row("cache"), entry([{ check: "no_process_inside" }, { check: "not_socket" }]))).toEqual({
      ok: true,
      quietMs: null,
      credentialNames: "skip",
    });
    expect(pathPlan(row("build_output"), entry([{ check: "lifecycle" }, { check: "ignored_by_git" }, { check: "sibling_exists", names: ["a"] }]))).toMatchObject({
      ok: true,
    });
    // A cache has no quiet window and is never asked of git.
    expect(pathPlan(row("cache"), entry([{ check: "lifecycle" }]))).toEqual({ ok: false, reason: "not_built" });
    expect(pathPlan(row("cache"), entry([{ check: "ignored_by_git" }]))).toEqual({ ok: false, reason: "not_built" });
    for (const check of [
      { check: "app_not_running", processes: ["x"] },
      { check: "tool_prune_only" },
      { check: "files_older_than", ms: 1 },
      { check: "not_active_version", active: null },
      { check: "app_restarted_since_staged", apps: {} },
      { check: "name_not", patterns: ["x"] },
    ] as const) {
      expect(pathPlan(row("cache"), entry([{ check: "no_process_inside" }, check]))).toEqual({ ok: false, reason: "not_built" });
    }
    expect(pathPlan(row("cache"), null)).toEqual({ ok: false, reason: "not_offered" });
    expect(pathPlan(row("worktree"), null)).toEqual({ ok: false, reason: "not_built" });
    expect(pathPlan({ kind: "cache", location: { type: "group", root: "/x", pattern: "x" } }, entry([]))).toEqual({ ok: false, reason: "not_built" });
  });

  it("sets a cache aside beside itself only where a literal catalog root names it", () => {
    const facts = { home: "/h", registeredCheckouts: ["/r"], cacheParents: cacheParents("darwin", "/h"), agentDataPatterns: agentDataPatterns("darwin") };
    expect(facts.cacheParents).toContain("/h/.m2");
    expect(facts.cacheParents).toContain("/h/.cargo/registry");
    expect(facts.cacheParents).not.toContain("/h/.local/share/claude/versions");
    const cache = (path: string, pattern: string, root = path) => ({ kind: "cache" as const, location: { type: "path" as const, path }, root, pattern });
    expect(setAsideFolderFor(cache("/h/.m2/repository", "~/.m2/repository"), facts)).toBe("/h/.m2");
    expect(setAsideFolderFor(cache("/h/.m2/repository", "~/.m2/repository", "/h"), facts)).toBeNull();
    expect(setAsideFolderFor(cache("/elsewhere/repository", "~/.m2/repository"), facts)).toBeNull();
    // Beside a catalog root, but not the one its pattern names; or named by a pattern no enabled entry has.
    expect(setAsideFolderFor(cache("/h/.m2/other", "~/.m2/repository"), facts)).toBeNull();
    expect(setAsideFolderFor(cache("/h/.unlisted/cache", "~/.unlisted/cache"), facts)).toBeNull();
    expect(setAsideFolderFor(cache("/h/.codex/cache", "~/.codex/{.tmp,cache}"), facts)).toBe("/h/.codex");
    const dep = (path: string, root: string | null) => ({ kind: "dependencies" as const, location: { type: "path" as const, path }, root, pattern: null });
    expect(setAsideFolderFor(dep("/r/a/node_modules", "/r"), facts)).toBe("/r");
    expect(setAsideFolderFor(dep("/r", "/r"), facts)).toBeNull();
    expect(setAsideFolderFor(dep("/rx/node_modules", "/r"), facts)).toBeNull();
    expect(setAsideFolderFor(dep("/r/node_modules", null), facts)).toBeNull();
    expect(setAsideFolderFor({ ...dep("/r/node_modules", "/r"), kind: "agent_data" }, facts)).toBeNull();
  });

  it("stages a standalone repository at its checkout's top, and agent data beside itself where an adapter's root names it", () => {
    const facts = { home: "/h", registeredCheckouts: ["/r"], cacheParents: [], agentDataPatterns: agentDataPatterns("darwin") };
    expect(facts.agentDataPatterns).toEqual(expect.arrayContaining(["~/.claude/projects/*", "~/.codex/sessions", "~/.gemini/tmp/*"]));
    expect(agentDataParents("darwin", "/h")).toEqual(expect.arrayContaining(["/h/.claude/projects", "/h/.codex", "/h/.gemini/tmp"]));
    const worktree = (path: string, root: string | null) => ({ kind: "worktree" as const, location: { type: "path" as const, path }, root, pattern: "<repo>/worktree" });
    expect(setAsideFolderFor(worktree("/r/.claude/worktrees/a", "/r"), facts)).toBe("/r");
    expect(setAsideFolderFor(worktree("/r", "/r"), facts)).toBeNull();
    expect(setAsideFolderFor(worktree("/elsewhere/a", "/r"), facts)).toBeNull();
    expect(setAsideFolderFor(worktree("/q/.claude/worktrees/a", "/q"), facts)).toBeNull();
    const agent = (path: string, pattern: string | null) => ({ kind: "agent_data" as const, location: { type: "path" as const, path }, root: "/h", pattern });
    expect(setAsideFolderFor(agent("/h/.claude/projects/-x", "~/.claude/projects/*"), facts)).toBe("/h/.claude/projects");
    expect(setAsideFolderFor(agent("/h/.claude/projects/-x/y", "~/.claude/projects/*"), facts)).toBeNull();
    expect(setAsideFolderFor(agent("/h/.claude/projects", "~/.claude/projects/*"), facts)).toBeNull();
    expect(setAsideFolderFor(agent("/h/.codex/sessions", "~/.codex/sessions"), facts)).toBe("/h/.codex");
    expect(setAsideFolderFor(agent("/h/.codex/sessions/x", "~/.codex/sessions"), facts)).toBeNull();
    expect(setAsideFolderFor(agent("/h/.claude/projects/-x", "~/.claude/elsewhere/*"), facts)).toBeNull();
    expect(setAsideFolderFor(agent("/h/.claude/projects/-x", null), facts)).toBeNull();
  });

  it("names, for trash, whose sessions may hold each agent's data, and serves no agent it cannot ask about", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const patterns = agentDataPatterns(platform);
      expect(patterns).toEqual(
        expect.arrayContaining(["~/.claude/projects/*", "~/.codex/sessions", "~/.codex/archived_sessions", "~/.local/share/opencode/storage", "~/.cursor/projects/*", "~/.gemini/tmp/*"]),
      );
      const by = Object.fromEntries(patterns.map((pattern) => [pattern, agentDataSessions(pattern)]));
      expect(by["~/.claude/projects/*"]).toEqual({ by: "transcripts" });
      expect(by["~/.codex/sessions"]).toEqual({ by: "agent", agent: "codex" });
      expect(by["~/.codex/archived_sessions"]).toEqual({ by: "agent", agent: "codex" });
      expect(by["~/.local/share/opencode/storage"]).toEqual({ by: "agent", agent: "opencode" });
      // Not served yet: Cursor, Gemini CLI, and Antigravity (whose data is app-managed and never offered).
      expect(by["~/.cursor/projects/*"]).toBeNull();
      expect(by["~/.gemini/tmp/*"]).toBeNull();
      for (const pattern of patterns.filter((pattern) => pattern.includes("antigravity"))) expect(by[pattern]).toBeNull();
    }
    expect(agentDataSessions("~/.unknown/*")).toBeNull();
    expect(agentDataSessions(null)).toBeNull();
  });

  it("never places an item below a set-aside or stage folder, which a scan may list again, and judges the item's own name when it stages", () => {
    const facts = { home: "/h", registeredCheckouts: ["/r"], cacheParents: [], agentDataPatterns: agentDataPatterns("darwin") };
    const row = (kind: ResourceKind, path: string) => ({ kind, location: { type: "path" as const, path }, root: "/r", pattern: null });
    expect(setAsideFolderFor(row("build_output", "/r/.seorak-trash-r-1/dist"), facts)).toBeNull();
    expect(setAsideFolderFor(row("dependencies", "/r/.seorak-trash-r-2/node_modules"), facts)).toBeNull();
    expect(setAsideFolderFor(row("worktree", "/r/.seorak-trash-r-3/wt"), facts)).toBeNull();
    expect(setAsideFolderFor(row("dependencies", "/r/.seorak-reclaim-r-4/react/node_modules"), facts)).toBeNull();
    expect(setAsideFolderFor(row("build_output", "/r/packages/.seorak-reclaim-r-5/dist"), facts)).toBeNull();
    // Only those two prefixes, exactly: a near name is an ordinary folder.
    expect(setAsideFolderFor(row("build_output", "/r/.seorak-trashy/dist"), facts)).toBe("/r");
    expect(setAsideFolderFor(row("build_output", "/r/seorak-trash-r-1/dist"), facts)).toBe("/r");
    // An item that is itself so named is placed; staging and the set-aside refuse it by its own name.
    expect(setAsideFolderFor(row("build_output", "/r/.seorak-trash-r-6"), facts)).toBe("/r");
  });

  it("plans trash for every path kind it serves, with the kind's quiet window and a dependency folder's own files", () => {
    const row = (kind: ResourceKind) => ({ kind, location: { type: "path" as const, path: "/r/x" } });
    expect(trashPlan(row("dependencies"), null)).toEqual({ ok: true, quietMs: 3 * DAY_MS, credentialNames: "allow" });
    expect(trashPlan(row("build_output"), null)).toEqual({ ok: true, quietMs: DAY_MS, credentialNames: "skip" });
    expect(trashPlan(row("worktree"), null)).toEqual({ ok: true, quietMs: 3 * DAY_MS, credentialNames: "skip" });
    expect(trashPlan(row("agent_data"), null)).toEqual({ ok: true, quietMs: 7 * DAY_MS, credentialNames: "skip" });
    expect(trashPlan(row("cache"), null)).toEqual({ ok: true, quietMs: DAY_MS, credentialNames: "skip" });
    for (const kind of ["temp_dir", "process", "port", "mcp_server"] as const) expect(trashPlan(row(kind), null)).toEqual({ ok: false, reason: "not_built" });
    expect(trashPlan({ kind: "worktree", location: { type: "group", root: "/x", pattern: "x" } }, null)).toEqual({ ok: false, reason: "not_built" });
  });
});

describe("caches", () => {
  const m2 = () => fill(join(sb.home, ".m2", "repository"), ["org/lib/1.0/lib.jar"]);
  const maven = (path: string): RowSpec => ({ kind: "cache", tool: "maven", path, root: path, ruleId: "S6", pattern: "~/.m2/repository" });

  it("removes a catalog cache whose entry still offers its proof, setting it aside beside itself", async () => {
    const path = m2();
    expect(await cleanOne(maven(path))).toMatchObject({ removed: 1 });
    expect(existsSync(path)).toBe(false);
    expect(dirname(audit().find((line) => line.phase === "before")!.setAside!)).toBe(join(sb.home, ".m2"));
  });

  it("offers nothing for a cache no catalog entry names, or whose entry does not offer the proof", async () => {
    const path = m2();
    expect(await cleanOne({ ...maven(path), ruleId: null })).toMatchObject({ outcome: "skipped", reason: "not_offered" });
    expect(
      await cleanOne(maven(path), {
        classifier: (record, at) => ({ ...yes(record, at), reasons: ["superseded_version"] }),
      }),
    ).toMatchObject({ outcome: "skipped", reason: "not_offered" });
    expect(existsSync(path)).toBe(true);
  });

  it("offers nothing for a cache whose fresh classification gives no reason at all", async () => {
    const path = m2();
    expect(await cleanOne(maven(path), { classifier: (record, at) => ({ ...yes(record, at), reasons: [] }) })).toMatchObject({
      outcome: "skipped",
      reason: "not_offered",
      removed: 0,
    });
    expect(readdirSync(path)).toEqual(["org"]);
  });

  it("does not build entries that wait on an app, or need version or restart evidence", async () => {
    // A cache that prunes through its tool and declares how (uv's) is built, and pnpm's store, which declares none, is not (A2): action-tool-prune.test.ts.
    const cases: RowSpec[] = [
      { kind: "cache", tool: "codex", path: fill(join(sb.home, ".codex", "cache")), ruleId: "S9", pattern: "~/.codex/{.tmp,cache}" },
      {
        kind: "cache",
        tool: "claude-code",
        path: fill(join(sb.home, "Library", "Caches", "claude-cli-nodejs")),
        ruleId: "S10",
        pattern: "~/Library/Caches/claude-cli-nodejs",
      },
    ];
    for (const spec of cases) {
      if (process.platform !== "darwin" && spec.pattern!.includes("Library")) continue;
      expect(await cleanOne({ ...spec, root: spec.path })).toMatchObject({ outcome: "skipped", reason: "not_built" });
      expect(existsSync(spec.path)).toBe(true);
    }
  });

  it("does not build clean on a kind it has no checks for", async () => {
    const path = fill(join(sb.home, ".claude", "projects", "x"));
    expect(await cleanOne({ kind: "agent_data", tool: "claude-code", path, root: dirname(path) })).toMatchObject({
      outcome: "skipped",
      reason: "not_built",
    });
    expect(existsSync(path)).toBe(true);
  });
});

describe("the path guard", () => {
  it("refuses a row whose root is not a registered checkout, or whose path is outside its root", async () => {
    const other = makeRepo("other");
    const path = fill(join(other, "node_modules"));
    expect(await cleanOne({ ...deps(path), root: other })).toMatchObject({ skipped: { outside_roots: 1 } });
    expect(await cleanOne({ ...deps(path), root: repo })).toMatchObject({ skipped: { outside_roots: 1 } });
    expect(existsSync(path)).toBe(true);
  });

  it("refuses a row inside a linked worktree: only a registered checkout's own top is a root", async () => {
    const linked = join(sb.home, "dev", "app-linked");
    git(repo, "worktree", "add", "-q", linked, "-b", "side");
    const path = fill(join(linked, "node_modules"));
    expect(await cleanOne({ ...deps(path), root: linked })).toMatchObject({ skipped: { outside_roots: 1 } });
    expect(existsSync(path)).toBe(true);
  });

  it("refuses a row when any folder above it could be changed by another user", async () => {
    // A workspace member: its manifest is tracked beside it, under the root's lockfile.
    repo = makeRepo("workspace", { "packages/web/package.json": "{}\n" });
    const nested = fill(join(repo, "packages", "web", "node_modules"));
    chmodSync(join(repo, "packages"), 0o777);
    expect(await cleanOne(deps(nested))).toMatchObject({ skipped: { outside_roots: 1 } });
    chmodSync(join(repo, "packages"), 0o1777);
    expect(await cleanOne(deps(nested))).toMatchObject({ removed: 1 });
  });

  it("sets a nested item aside at its checkout's top, and leaves its remainder there", async () => {
    const dist = fill(join(repo, "packages", "web", "dist"), ["out.js"]);
    const summary = await cleanOne(build(dist), { now: whenOpened(() => writeFileSync(join(dist, "id_rsa"), "secret")) });
    expect(summary).toMatchObject({ partial: 1 });
    const before = audit().find((line) => line.phase === "before")!;
    const after = audit().find((line) => line.phase === "after")!;
    expect(dirname(before.setAside!)).toBe(repo);
    expect(after.setAside).toBe(before.setAside);
    expect(readdirSync(after.setAside!)).toEqual(["id_rsa"]);
    expect(readdirSync(join(repo, "packages", "web"))).toEqual([]);
  });

  it("refuses an item on another device than its parent or the folder it is set aside in", async () => {
    const path = nodeModules();
    const elsewhere: ReadIo = {
      lstat(at) {
        const stats = NODE_READ_IO.lstat(at);
        return at === repo ? Object.assign(Object.create(Object.getPrototypeOf(stats) as object) as typeof stats, stats, { dev: stats.dev + 1 }) : stats;
      },
      readdir: (at) => NODE_READ_IO.readdir(at),
    };
    expect(await cleanOne(deps(path), { io: elsewhere })).toMatchObject({ skipped: { mount_point: 1 } });
    expect(existsSync(path)).toBe(true);
  });

  it.runIf(process.platform === "darwin")("refuses a checkout registered under another spelling of its real path", async () => {
    const spelled = join(dirname(repo), "APP");
    const path = join(spelled, "node_modules");
    fill(join(repo, "node_modules"));
    expect(await cleanOne({ ...deps(path), root: spelled }, { registeredCheckouts: [spelled] })).toMatchObject({ skipped: { outside_roots: 1 } });
    expect(existsSync(path)).toBe(true);
  });

  it("refuses a symlink, a replaced folder, a protected path, and a kept one", async () => {
    const real = fill(join(sb.root, "elsewhere"));
    const link = join(repo, "node_modules");
    symlinkSync(real, link);
    const linkId = ledgerRow({ ...deps(link) });
    queue(linkId);
    expect((await run()).requests[0]).toMatchObject({ skipped: { symlink: 1 } });
    expect(readdirSync(real)).toEqual(["pkg"]);
    rmSync(link);

    const path = nodeModules();
    const id = ledgerRow(deps(path));
    renameSync(path, join(repo, "moved"));
    fill(path);
    queue(id);
    expect((await run()).requests.at(-1)).toMatchObject({ skipped: { replaced: 1 } });

    writeFileSync(join(sb.seorak, "keep.json"), JSON.stringify({ version: 1, paths: [path] }));
    expect(await cleanOne(deps(path))).toMatchObject({ skipped: { protected: 1 } });
    writeFileSync(join(sb.seorak, "keep.json"), "not json");
    expect(await cleanOne(deps(path))).toMatchObject({ skipped: { in_use_unknown: 1 } });
    expect(existsSync(path)).toBe(true);
  });

  it("keeps an item a keep entry names through a link, whether or not the entry's own end exists yet", async () => {
    const path = nodeModules();
    const alias = join(sb.root, "alias");
    symlinkSync(dirname(repo), alias);
    const keep = (...paths: string[]) => writeFileSync(join(sb.seorak, "keep.json"), JSON.stringify({ version: 1, paths }));
    keep(join(alias, "app", "node_modules", "pkg"));
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { protected: 1 } });
    keep(join(alias, "app"));
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { protected: 1 } });
    keep(join(alias, "app", "node_modules", "not-there-yet", "file"));
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { protected: 1 } });
    expect(readdirSync(path)).toEqual(["pkg"]);
    // The same link to a folder beside the item keeps nothing of it.
    keep(join(alias, "app", "dist"), join(alias, "other"));
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 1 });
  });

  it.runIf(realpathSync(tmpdir()).startsWith("/private/"))("keeps a /private/var item a keep entry names as /var", async () => {
    const path = nodeModules();
    expect(path.startsWith("/private/")).toBe(true);
    writeFileSync(join(sb.seorak, "keep.json"), JSON.stringify({ version: 1, paths: [path.slice("/private".length)] }));
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { protected: 1 } });
    expect(readdirSync(path)).toEqual(["pkg"]);
  });

  it("refuses an item a process is in, or with no snapshot to say", async () => {
    const path = nodeModules();
    expect(await cleanOne(deps(path), { snapshot: async () => snapshot({ 4242: join(path, "pkg") }) })).toMatchObject({ skipped: { in_use: 1 } });
    expect(await cleanOne(deps(path), { snapshot: async () => null })).toMatchObject({ skipped: { in_use_unknown: 1 } });
    expect(existsSync(path)).toBe(true);
  });

  it("refuses an item holding a checkout", async () => {
    const path = fill(join(repo, "node_modules"), ["dep/.git/HEAD", "dep/index.js"]);
    expect(await cleanOne(deps(path))).toMatchObject({ skipped: { checkout_inside: 1 } });
    expect(existsSync(path)).toBe(true);
  });

  it("refuses an item holding a bare repository, and one shaped like a bare repository itself", async () => {
    const dist = fill(join(repo, "dist"), ["mirror/HEAD", "mirror/objects/pack/p.pack", "mirror/refs/", "out.js"]);
    expect(await cleanOne(build(dist))).toMatchObject({ removed: 0, skipped: { checkout_inside: 1 } });
    expect(readFileSync(join(dist, "mirror", "objects", "pack", "p.pack"), "utf8")).toBe("x".repeat(64));
    const modules = fill(join(repo, "node_modules"), ["HEAD", "objects/", "pkg/index.js"]);
    expect(await cleanOne(deps(modules))).toMatchObject({ removed: 0, skipped: { checkout_inside: 1 } });
    expect(existsSync(join(modules, "HEAD"))).toBe(true);
    expect(audit().some((line) => line.phase === "before")).toBe(false);
  });

  it("refuses an item while a transcript recorded in it is being written, by a session the history never held or by a subagent", async () => {
    // A history that holds no session at all: the transcripts' own times are what says work is going on.
    openLocalHistory(sb.seorak).close();
    const path = nodeModules();
    const project = join(sb.home, ".claude", "projects", claudeProjectFolderName(join(path, "pkg")));
    const main = join(project, "never-recorded.jsonl");
    const subagent = join(project, "never-recorded", "subagents", "agent-a.jsonl");
    mkdirSync(dirname(subagent), { recursive: true });
    const write = (file: string, ageMs: number) => {
      writeFileSync(file, "");
      utimesSync(file, new Date(NOW.getTime() - ageMs), new Date(NOW.getTime() - ageMs));
    };
    write(main, 1_000);
    write(subagent, DAY_MS);
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { owner_live: 1 } });
    write(main, DAY_MS);
    write(subagent, 1_000);
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { owner_live: 1 } });
    expect(readdirSync(path)).toEqual(["pkg"]);
    write(subagent, DAY_MS);
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 1, skipped: {} });
  });

  it("refuses a long item while a transcript is written in the folder Claude Code names for it by its first 200 characters", async () => {
    openLocalHistory(sb.seorak).close();
    const prefix = join(sb.home, "dev", "workspace", "packages");
    const member = "m".repeat(215 - `${prefix}//node_modules`.length);
    repo = makeRepo("workspace", { [`packages/${member}/package.json`]: "{}\n" });
    const path = fill(join(repo, "packages", member, "node_modules"));
    expect(path).toHaveLength(215);
    // Claude Code 2.1.300 keeps 200 characters of a longer name, then a dash and a base-36 hash of the path.
    const transcript = join(sb.home, ".claude", "projects", `${claudeProjectFolderName(path).slice(0, 200)}-2f8kq1`, "never-recorded.jsonl");
    mkdirSync(dirname(transcript), { recursive: true });
    const write = (ageMs: number) => {
      writeFileSync(transcript, "");
      utimesSync(transcript, new Date(NOW.getTime() - ageMs), new Date(NOW.getTime() - ageMs));
    };
    write(1_000);
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 0, skipped: { owner_live: 1 } });
    expect(readdirSync(path)).toEqual(["pkg"]);
    write(DAY_MS);
    expect(await cleanOne(deps(path))).toMatchObject({ removed: 1, skipped: {} });
  });

  it("refuses an item when the process table cannot be read: no session can be ruled out", async () => {
    const path = nodeModules();
    expect(await cleanOne(deps(path), { processTable: async () => null })).toMatchObject({ removed: 0, skipped: { in_use_unknown: 1 } });
    expect(readdirSync(path)).toEqual(["pkg"]);
    expect(audit().some((line) => line.phase === "before")).toBe(false);
  });

  it("refuses an item its recorded owner, or a session recorded in it, is acting in now", async () => {
    openLocalHistory(sb.seorak).close();
    appendLocalEvents(
      [{ kind: "session.start", eventId: "s-start", sessionId: "s", at: new Date(NOW.getTime() - 5_000).toISOString(), repoId: "a".repeat(64), repoLabel: "app", agent: "claude-code", agentVersion: "1" } as never],
      sb.seorak,
      NOW.getTime(),
    );
    const path = nodeModules();
    const owner = { sessionId: "s", agent: "claude-code", attribution: "recorded" as const, state: "unknown" as const, command: null };
    expect(await cleanOne({ ...deps(path), owner })).toMatchObject({ skipped: { owner_live: 1 } });
    const folder = join(sb.home, ".claude", "projects", claudeProjectFolderName(join(path, "pkg")));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "s.jsonl"), "");
    expect(await cleanOne(deps(path))).toMatchObject({ skipped: { owner_live: 1 } });
    expect(existsSync(path)).toBe(true);
  });

  it("touches nothing when its audit line cannot be written", async () => {
    const path = nodeModules();
    queue(ledgerRow(deps(path)));
    const result = await run({
      snapshot: async () => {
        chmodSync(actionAuditPath(sb.seorak), 0o400);
        return snapshot();
      },
    });
    chmodSync(actionAuditPath(sb.seorak), 0o600);
    expect(result.error).toMatch(/audit/);
    expect(readdirSync(path)).toEqual(["pkg"]);
  });
});

describe("bounds", () => {
  it("pins the most one run can take: the wall bound, then one item's snapshot (two reads on darwin), walk, and git and removal or trash", () => {
    expect(PATH_ITEM_WALK_LIMITS).toEqual({ entriesMax: 125_000, wallMs: 30_000 });
    expect(RECLAIM_RUN_MAX_MS).toBe(
      RECLAIM_RUN_LIMITS.wallMs + 2 * 10_000 + PATH_ITEM_WALK_LIMITS.wallMs + Math.max(GIT_EVIDENCE_TIMEOUT_MS + PATH_ITEM_WALK_LIMITS.wallMs, TRASH_TIMEOUT_MS),
    );
    expect(RECLAIM_RUN_MAX_MS).toBe(142_000);
  });

  it("checks an item in a dry run as a run would, and stops before its rename, writing nothing", async () => {
    const path = nodeModules();
    const request = queue(ledgerRow(deps(path)));
    const dry = await run({ dryRun: true });
    expect(dry).toMatchObject({ refused: null, error: null, dryRun: true });
    expect(dry.requests).toEqual([
      expect.objectContaining({ requestRef: request.requestRef, outcome: "done", removed: 0, bytesFreed: 0, skipped: {}, wouldAct: { items: 1, bytes: expect.any(Number) } }),
    ]);
    expect(dry.requests[0]!.wouldAct!.bytes).toBeGreaterThan(0);
    expect(readdirSync(path)).toEqual(["pkg"]);
    expect(readdirSync(repo).sort()).toEqual([".git", ".gitignore", "Cargo.toml", "node_modules", "package-lock.json", "package.json"]);
    expect(readdirSync(actionInboxDirectory(sb.seorak))).toEqual([`${request.requestRef}.json`]);
    for (const written of [actionAuditPath(sb.seorak), actionRemaindersPath(sb.seorak), actionRunnerLockPath(sb.seorak), actionTakenDirectory(sb.seorak)]) {
      expect(existsSync(written)).toBe(false);
    }
    // A check that fails stops the dry run where it stops a run: an item a process works in is not counted.
    const busy = await run({ dryRun: true, snapshot: async () => snapshot({ 4242: path }) });
    expect(busy.requests[0]).toMatchObject({ outcome: "done", skipped: { in_use: 1 } });
    expect(busy.requests[0]!.wouldAct).toBeUndefined();

    const real = await run();
    expect(real.requests).toEqual([expect.objectContaining({ requestRef: request.requestRef, outcome: "done", removed: 1 })]);
    expect(existsSync(path)).toBe(false);
  });

  /** Reads that show `extra` more files in `folder` than it holds, each with the stats of `like`; every other read is real. */
  function crowded(folder: string, extra: number, like: string): ReadIo {
    const ghosts = Array.from({ length: extra }, (_, i) => `ghost-${i}`);
    const stats = NODE_READ_IO.lstat(like);
    return {
      lstat: (at) => (at.startsWith(`${folder}/ghost-`) ? stats : NODE_READ_IO.lstat(at)),
      readdir: (at) => (at === folder ? [...NODE_READ_IO.readdir(at), ...ghosts] : NODE_READ_IO.readdir(at)),
    };
  }

  it("leaves an item holding more entries than a removal is sure to finish as too large, whole, and removes one exactly at the bound", async () => {
    const path = fill(join(repo, "node_modules"), ["index.js"]);
    const like = join(path, "index.js");
    const over = await cleanOne(deps(path), { io: crowded(path, PATH_ITEM_WALK_LIMITS.entriesMax, like) });
    expect(over).toMatchObject({ outcome: "done", removed: 0, partial: 0, skipped: { too_large: 1 } });
    expect(readdirSync(path)).toEqual(["index.js"]);
    expect(audit().some((line) => line.phase === "before")).toBe(false);
    expect(journal()).toEqual([]);
    expect(readdirSync(repo).filter((name) => name.startsWith(".seorak-reclaim-"))).toEqual([]);
    const at = await cleanOne(deps(path), { io: crowded(path, PATH_ITEM_WALK_LIMITS.entriesMax - 1, like) });
    expect(at).toMatchObject({ removed: 1, partial: 0, skipped: {} });
    expect(existsSync(path)).toBe(false);
  });

  it("skips an item larger than what the run has left, untouched, and removes one that fits exactly", async () => {
    const path = nodeModules();
    const bytes = [path, join(path, "pkg"), join(path, "pkg", "index.js")].reduce((sum, entry) => sum + lstatSync(entry).blocks * 512, 0);
    expect(bytes).toBeGreaterThan(0);
    expect(await cleanOne(deps(path), { max: { bytes: bytes - 1 } })).toMatchObject({ outcome: "done", removed: 0, partial: 0, skipped: { byte_limit: 1 } });
    expect(readdirSync(path)).toEqual(["pkg"]);
    expect(audit().some((line) => line.phase === "before")).toBe(false);
    expect(await cleanOne(deps(path), { max: { bytes } })).toMatchObject({ removed: 1, skipped: {} });
  });

  it("lets one item started inside the wall bound run past it by its own bounds, never more, and starts no other", async () => {
    // A clock this test moves: the snapshot takes its whole timeout, each walk read a second, each removal read two.
    let ms = 0;
    // Only reads inside the item (the walk) and inside its set-aside name (removal) are slow.
    const slow: ReadIo = {
      lstat(path) {
        if (path.includes(".seorak-reclaim-")) ms += 2_000;
        else if (path.startsWith(`${first}/`)) ms += 1_000;
        return NODE_READ_IO.lstat(path);
      },
      readdir: (path) => NODE_READ_IO.readdir(path),
    };
    const first = fill(join(repo, "node_modules"), Array.from({ length: 20 }, (_, i) => `f${i}.js`));
    const second = fill(join(repo, "dist"), ["out.js"]);
    queue(ledgerRow(deps(first)));
    queue(ledgerRow(build(second)));
    const result = await run({
      clock: () => ms,
      io: slow,
      snapshot: async () => {
        // The item is started just inside the wall bound, and its snapshot's two reads take all of their time.
        ms = RECLAIM_RUN_LIMITS.wallMs - 1 + 2 * 10_000;
        return snapshot();
      },
    });
    expect(result.requests[0]).toMatchObject({ partial: 1 });
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ error: "the removal reached its time bound" });
    // The next request is not even taken: it waits in the inbox for the next run.
    expect(result.requests).toHaveLength(1);
    expect(readdirSync(actionInboxDirectory(sb.seorak))).toHaveLength(1);
    expect(existsSync(second)).toBe(true);
    expect(ms).toBeGreaterThan(RECLAIM_RUN_LIMITS.wallMs + 2 * 10_000);
    expect(ms).toBeLessThanOrEqual(RECLAIM_RUN_MAX_MS);
  });

  it("stops at the run's item and time bounds before an item is touched, leaving it for the next run", async () => {
    const path = nodeModules();
    expect(await cleanOne(deps(path), { max: { items: 0 } })).toMatchObject({ outcome: "bounded", reason: "item_limit", left: 1 });
    // The clock moves one step per read: past the bound between taking the request and reaching the item.
    let ms = 0;
    expect(await cleanOne(deps(path), { clock: () => (ms += 1), max: { wallMs: 2 } })).toMatchObject({
      outcome: "bounded",
      reason: "time_limit",
      left: 1,
    });
    expect(existsSync(path)).toBe(true);
  });

  it("leaves an item whose walk runs past its bound", async () => {
    let ms = 0;
    const path = fill(join(repo, "node_modules"), Array.from({ length: 20 }, (_, i) => `f${i}.js`));
    const slow: ReadIo = {
      lstat(at) {
        if (at.startsWith(`${path}/`)) ms += 2_000;
        return NODE_READ_IO.lstat(at);
      },
      readdir: (at) => NODE_READ_IO.readdir(at),
    };
    expect(await cleanOne(deps(path), { clock: () => ms, io: slow })).toMatchObject({ skipped: { walk_incomplete: 1 } });
    expect(existsSync(path)).toBe(true);
  });
});
