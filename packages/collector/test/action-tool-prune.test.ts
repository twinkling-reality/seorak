/*
 * `clean` through the tool's own prune (ADR 011 A2): a catalog cache whose
 * entry prunes only through its tool and declares how (uv's cache) is checked at
 * the moment of action, then handed to the one binary Seorak trusts, with the
 * row's own folder pinned on the command line. Nothing is set aside or
 * removed by Seorak, and a prune is never a drain. pnpm's store declares no
 * prune, so it is never built: its prune also deletes in a cache folder no pin
 * reaches.
 *
 * Every run is confined to its own sandbox (fixtures/actions/sandbox.ts). The
 * tool is a script written at a declared candidate in the sandbox home; it
 * records what it was handed and removes one file from the folder it was
 * pinned to. The process snapshot, the process table and the classifier are
 * fakes. No real cache or tool is touched.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RESOURCE_ACTION_LIMITS, type ResourceTool } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDrains } from "../src/actions/drained.ts";
import { writeActionRequest, type ActionRequestFile } from "../src/actions/inbox.ts";
import { TOOL_PRUNE_TIMEOUT_MS } from "../src/actions/prune.ts";
import { RECLAIM_RUN_LIMITS, RECLAIM_RUN_MAX_MS, runReclaim, type ReclaimRunOptions, type RequestSummary } from "../src/actions/runner.ts";
import { readOrCreateSalt } from "../src/git.ts";
import { resourceRefFor, servedResourceFingerprintFor } from "../src/local-resource-queries.ts";
import { openLocalHistory } from "../src/local-store.ts";
import { actionAuditPath, actionInboxDirectory, actionRemaindersPath, actionRunnerLockPath, actionTakenDirectory } from "../src/paths.ts";
import { SEED_CATALOG, type CatalogPrune } from "../src/resources/catalog.ts";
import { catalogEntryFor, classify } from "../src/resources/classifier.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { TOOL_PATH } from "../src/resources/platform/exec.ts";
import type { ProcessSnapshot } from "../src/resources/platform/types.ts";
import { pruneResolver } from "../src/resources/prune-tool.ts";
import type { ResourceClassifier } from "../src/resources/query.ts";
import { RESOURCE_REMEASURE_MS, openResourceStore, type ResourceRecord } from "../src/resources/store.ts";
import { claudeProjectFolderName } from "../src/resources/tools/agents.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";
import { CONTEXT, goodEvidence } from "./fixtures/resources/ask.ts";
import { currentBytes, sampleRecord } from "./fixtures/resources/records.ts";

/**
 * A seam on the build check alone (offers.ts `cleanRefusal`, as kinds.ts asks it), so one test can let a pruning entry
 * past it and see what the runner's own routing does. Off, it is the real check; offers.ts's own callers never see it.
 */
const buildCheck = vi.hoisted(() => ({ letPruningEntriesThrough: false }));
vi.mock("../src/resources/offers.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/resources/offers.ts")>();
  const cleanRefusal: typeof real.cleanRefusal = (record, entry) =>
    buildCheck.letPruningEntriesThrough && real.prunesThroughTool(entry) ? null : real.cleanRefusal(record, entry);
  return { ...real, cleanRefusal };
});

const DAY_MS = 24 * 60 * 60_000;
const NOW = new Date(Math.ceil(Date.now() / 1_000) * 1_000 + 4 * DAY_MS);
const STORED_FINGERPRINT = "d".repeat(64);
const UID = process.getuid!();
const PLATFORM: "darwin" | "linux" = process.platform === "darwin" ? "darwin" : "linux";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => {
  sb.restore();
});

// ---------------------------------------------------------------------------
// The world a test builds
// ---------------------------------------------------------------------------

type Behaviour = "ok" | "fail" | "hang" | "hang_with_child" | "flood";

/** Where the tool writes what it was handed. */
const record = (name: string) => join(sb.root, `tool-${name}`);

/**
 * A tool at `relative` under the home: it writes whether the audit already
 * holds a "before" line, its arguments one a line, its working folder and its
 * environment, removes `stale.bin` from the folder it was pinned to (the
 * argument after `--cache-dir`), and then does what `behaviour` says.
 */
function tool(relative: string, behaviour: Behaviour = "ok", mode = 0o755): string {
  const path = join(sb.home, relative);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tail: Record<Behaviour, string[]> = {
    ok: ["exit 0"],
    fail: ["exit 3"],
    hang: ["exec /bin/sleep 30"],
    hang_with_child: [`/bin/sleep 30 &`, `echo $! > '${record("child")}'`, "exec /bin/sleep 30"],
    flood: ["/bin/dd if=/dev/zero bs=1048576 count=2 2>/dev/null", "exit 0"],
  };
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      `if /usr/bin/grep -q '"phase":"before"' '${actionAuditPath(sb.seorak)}' 2>/dev/null; then echo yes; else echo no; fi > '${record("before")}'`,
      `printf '%s\\n' "$@" > '${record("args")}'`,
      `pwd > '${record("cwd")}'`,
      `/usr/bin/env > '${record("env")}'`,
      'root=""',
      'previous=""',
      'for arg in "$@"; do',
      '  if [ "$previous" = "--cache-dir" ]; then root="$arg"; fi',
      '  previous="$arg"',
      "done",
      '/bin/rm -f "$root/stale.bin"',
      ...tail[behaviour],
      "",
    ].join("\n"),
  );
  chmodSync(path, mode);
  return path;
}

const UV_ARGS = (root: string) => ["cache", "prune", "--cache-dir", root, "--no-config", "--offline", "--no-progress", "--quiet"];

/** A tool prune's places under the sandbox home only: no test looks at a binary installed on this machine. */
const HOME_BINARIES = (prune: CatalogPrune): readonly string[] => prune.binaries.filter((binary) => binary.startsWith("~/"));

/** The uv cache at `~/.cache/uv` (or `relative`), holding a file the tool removes and one it keeps, old enough for any window. */
function uvCache(relative = ".cache/uv"): string {
  const path = join(sb.home, relative);
  mkdirSync(join(path, "archive-v0"), { recursive: true, mode: 0o700 });
  writeFileSync(join(path, "stale.bin"), "x".repeat(64));
  writeFileSync(join(path, "archive-v0", "kept.bin"), "y".repeat(64));
  const when = new Date(NOW.getTime() - 4 * DAY_MS);
  utimesSync(join(path, "archive-v0", "kept.bin"), when, when);
  utimesSync(join(path, "archive-v0"), when, when);
  utimesSync(path, when, when);
  return path;
}

interface RowSpec {
  path: string;
  tool?: ResourceTool;
  pattern?: string;
  bytes?: Partial<ResourceRecord["bytes"]>;
  facts?: ResourceRecord["facts"];
  owner?: ResourceRecord["owner"];
}

/** The row as the scanner would have stored it: safe, refetching from its registry, `clean` offered. */
function ledgerRow(spec: RowSpec): ResourceRecord {
  const stats = lstatSync(spec.path);
  const location = { type: "path" as const, path: spec.path };
  const row = sampleRecord({
    resourceId: resourceIdFor("cache", location),
    kind: "cache",
    tool: spec.tool ?? "uv",
    scope: "machine",
    repoId: null,
    location,
    root: spec.path,
    device: stats.dev,
    inode: stats.ino,
    ruleId: "S6",
    pattern: spec.pattern ?? "~/.cache/uv",
    // Sized at the run's clock from the item as it is now: a size the scanner's own rule (store.ts `sizeDue`) calls current.
    bytes: { ...currentBytes(stats, NOW.getTime()), private: 1_000, ...spec.bytes },
    ...(spec.facts === undefined ? {} : { facts: spec.facts }),
    ...(spec.owner === undefined ? {} : { owner: spec.owner }),
    classification: { state: "safe", reasons: ["refetches_from_registry"], checkedAt: NOW.toISOString(), fingerprint: STORED_FINGERPRINT },
    fix: "clean",
  });
  const opened = openResourceStore({ directory: sb.seorak });
  if (!opened.ok) throw new Error(opened.reason);
  try {
    opened.store.writeState("pass", { completedAt: NOW.toISOString() }, NOW.toISOString());
    opened.store.upsertResource(row);
  } finally {
    opened.store.close();
  }
  return row;
}

let requestSeq = 0;
function queue(resourceId: string, action: ActionRequestFile["action"] = "clean"): void {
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
    acknowledged: [],
  };
  writeActionRequest(sb.seorak, request);
}

const yes: ResourceClassifier = (row, at) => ({
  state: "safe",
  reasons: row.classification.reasons,
  fingerprint: STORED_FINGERPRINT,
  checkedAt: at.toISOString(),
  fix: "clean",
  prevent: null,
});

function snapshot(cwd: Record<number, string> = {}): ProcessSnapshot {
  return { takenAtMs: NOW.getTime(), processes: [], cwd: new Map(Object.entries(cwd).map(([pid, path]) => [Number(pid), path])), text: new Map(), open: new Map() };
}

function options(extra: Partial<ReclaimRunOptions> = {}): ReclaimRunOptions {
  return {
    directory: sb.seorak,
    home: sb.home,
    tempRoot: sb.tmp,
    configuredRoots: [sb.tmp],
    registeredCheckouts: [],
    platform: PLATFORM,
    env: {},
    pid: process.pid,
    ppid: 1,
    now: () => NOW,
    classifier: yes,
    snapshot: async () => snapshot(),
    processTable: async () => [],
    processAlive: async () => false,
    pruneBinaries: HOME_BINARIES,
    ...extra,
  };
}

/** Prune `spec`'s row and report the request's summary. */
async function pruneOne(spec: RowSpec, extra: Partial<ReclaimRunOptions> = {}): Promise<RequestSummary> {
  queue(ledgerRow(spec).resourceId);
  const result = await runReclaim(options(extra));
  expect(result.error).toBeNull();
  return result.requests.at(-1)!;
}

interface AuditLine {
  phase: string;
  [key: string]: unknown;
}

function audit(): AuditLine[] {
  const path = actionAuditPath(sb.seorak);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as AuditLine);
}

const ran = () => existsSync(record("args"));
const journal = () => (existsSync(actionRemaindersPath(sb.seorak)) ? readFileSync(actionRemaindersPath(sb.seorak), "utf8") : "");

/** Whether `pid` is gone, asked for up to two seconds without signalling it. */
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 40; i += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/** A pruned item's whole "before" line: nothing set aside, the bound it counted, and the exact command. */
function expectBefore(path: string, file: string, args: string[]): void {
  const stats = lstatSync(path);
  expect(audit().filter((line) => line.phase === "before")).toEqual([
    expect.objectContaining({
      action: "clean",
      kind: "cache",
      location: path,
      setAside: path,
      inode: stats.ino,
      device: stats.dev,
      privateBytes: 1_000,
      ledgerPrivateBytes: 1_000,
      prune: { file, args },
    }),
  ]);
}

// ---------------------------------------------------------------------------

describe("a prune the checks allow", () => {
  it("runs the trusted binary with exactly the row's arguments, from /, in the minimal environment, and reports pruned, never freed", async () => {
    const path = uvCache();
    const file = realpathSync(tool(".local/bin/uv"));
    const saved = { UV_CACHE_DIR: process.env.UV_CACHE_DIR, npm_config_store_dir: process.env.npm_config_store_dir };
    process.env.UV_CACHE_DIR = join(sb.root, "elsewhere");
    process.env.npm_config_store_dir = join(sb.root, "elsewhere");
    let summary: RequestSummary;
    try {
      summary = await pruneOne({ path });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(summary).toMatchObject({ outcome: "done", reason: null, pruned: 1, removed: 0, partial: 0, bytesFreed: 0, trashed: 0, skipped: {} });
    // The before line was written before the tool started.
    expect(readFileSync(record("before"), "utf8")).toBe("yes\n");
    // The tool was pinned to the row's folder: it removed its file there, and Seorak removed nothing.
    expect(readFileSync(record("args"), "utf8")).toBe(`${UV_ARGS(path).join("\n")}\n`);
    expect(readFileSync(record("cwd"), "utf8")).toBe("/\n");
    expect(existsSync(join(path, "stale.bin"))).toBe(false);
    expect(readFileSync(join(path, "archive-v0", "kept.bin"), "utf8")).toBe("y".repeat(64));
    const env = new Map(
      readFileSync(record("env"), "utf8")
        .trim()
        .split("\n")
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
    );
    expect(env.get("PATH")).toBe(TOOL_PATH);
    expect(env.get("HOME")).toBe(sb.home);
    expect(env.get("LC_ALL")).toBe("C");
    expect([...env.keys()].filter((key) => /^(UV_|PNPM_|npm_config_|SEORAK_)/i.test(key))).toEqual([]);

    expectBefore(path, file, UV_ARGS(path));
    expect(audit().filter((line) => line.phase === "after")).toEqual([
      { v: 1, at: NOW.toISOString(), runId: expect.any(String), phase: "after", requestRef: expect.any(String), location: path, outcome: "pruned", reason: null, setAside: null, bytesFreed: 0, bytesTrashed: 0, exitStatus: 0, error: null },
    ]);
    // Nothing was set aside, so nothing is journalled; and a prune is never a drain.
    expect(journal()).toBe("");
    expect(readDrains(sb.seorak, NOW)).toEqual([]);
  });

  it("leaves pnpm's store unbuilt, whose prune also deletes in a cache folder no pin reaches: its standalone build never runs", async () => {
    const path = join(sb.home, "Library", "pnpm", "store");
    mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(join(path, "stale.bin"), "x");
    const when = new Date(NOW.getTime() - 4 * DAY_MS);
    utimesSync(path, when, when);
    tool("Library/pnpm/pnpm");
    const summary = await pruneOne({ path, tool: "pnpm", pattern: "~/Library/pnpm/store" });
    expect(summary).toMatchObject({ outcome: "skipped", reason: "not_built", pruned: 0 });
    expect(ran()).toBe(false);
    expect(existsSync(join(path, "stale.bin"))).toBe(true);
    expect(audit().filter((line) => line.phase === "before")).toEqual([]);
  });

  it("routes a clean on the entry asking tool_prune_only: one with no prune declared is refused, never removed, even past a build check that let it through", async () => {
    const path = join(sb.home, "Library", "pnpm", "store");
    mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(join(path, "stale.bin"), "x");
    const when = new Date(NOW.getTime() - 4 * DAY_MS);
    utimesSync(path, when, when);
    tool("Library/pnpm/pnpm");
    buildCheck.letPruningEntriesThrough = true;
    try {
      const summary = await pruneOne({ path, tool: "pnpm", pattern: "~/Library/pnpm/store" });
      expect(summary).toMatchObject({ outcome: "skipped", reason: "not_built", removed: 0, pruned: 0 });
    } finally {
      buildCheck.letPruningEntriesThrough = false;
    }
    expect(existsSync(join(path, "stale.bin"))).toBe(true);
    expect(ran()).toBe(false);
    expect(audit().filter((line) => line.phase === "before")).toEqual([]);
  });

  it("never moves a cache that prunes through its tool to the Trash: a trash request is not_built, before anything is read", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    queue(ledgerRow({ path }).resourceId, "trash");
    // Even a classifier that offers the Trash cannot make the runner build it. A trash tool is handed in, so the plan
    // is what refuses: with none the request would stop at the missing tool, and with this one, past the plan, at its trust.
    const trashing: ResourceClassifier = (row, at) => ({ ...yes(row, at), fix: "trash" });
    const result = await runReclaim(options({ classifier: trashing, trashTool: { file: "trash-not-absolute", ownerUid: 0 }, snapshot: async () => { throw new Error("read"); } }));
    expect(result.error).toBeNull();
    expect(result.requests.at(-1)).toMatchObject({ outcome: "skipped", reason: "not_built", trashed: 0, pruned: 0 });
    expect(ran()).toBe(false);
    expect(existsSync(join(path, "stale.bin"))).toBe(true);
    expect(audit().filter((line) => line.phase === "before")).toEqual([]);
  });
});

describe("what the tool answers", () => {
  it("a non-zero exit is prune_failed, with the status, and nothing else touched", async () => {
    const path = uvCache();
    tool(".local/bin/uv", "fail");
    const summary = await pruneOne({ path });
    expect(summary).toMatchObject({ outcome: "done", pruned: 0, bytesFreed: 0, skipped: { prune_failed: 1 } });
    expect(audit().filter((line) => line.phase === "after")).toEqual([
      expect.objectContaining({ outcome: "skipped", reason: "prune_failed", setAside: null, bytesFreed: 0, exitStatus: 3, error: "the tool stopped with exit status 3" }),
    ]);
    expect(existsSync(path)).toBe(true);
    expect(readDrains(sb.seorak, NOW)).toEqual([]);
  });

  it("a tool that outlives its bound is stopped with everything it started, as prune_timeout", async () => {
    const path = uvCache();
    tool(".local/bin/uv", "hang_with_child");
    const started = performance.now();
    const summary = await pruneOne({ path }, { pruneTimeoutMs: 1_000 });
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(summary).toMatchObject({ outcome: "done", pruned: 0, skipped: { prune_timeout: 1 } });
    expect(audit().filter((line) => line.phase === "after")).toEqual([
      expect.objectContaining({ outcome: "skipped", reason: "prune_timeout", exitStatus: null, error: "the tool took longer than its bound and was stopped; what it removed stays removed" }),
    ]);
    expect(await gone(Number(readFileSync(record("child"), "utf8").trim()))).toBe(true);
  });
});

describe("bounds across a run", () => {
  it("bounds a prune by no size the scanner's own rule says is due for re-measuring: unverified, and the tool never runs", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    const now = currentBytes(lstatSync(path), NOW.getTime());
    const due: Array<[string, Pick<RowSpec, "bytes" | "facts">]> = [
      ["flagged by the classify phase", { facts: { remeasure: true } }],
      ["measured before the item's top-level time last changed", { bytes: { topMtimeMs: now.topMtimeMs! - 1_000 } }],
      ["measured a day before the run", { bytes: { measuredAt: new Date(NOW.getTime() - RESOURCE_REMEASURE_MS).toISOString() } }],
      ["measured after the run's clock", { bytes: { measuredAt: new Date(NOW.getTime() + 30 * RESOURCE_REMEASURE_MS).toISOString() } }],
    ];
    for (const [name, spec] of due) {
      expect(await pruneOne({ path, ...spec }), name).toMatchObject({ outcome: "done", pruned: 0, skipped: { unverified: 1 } });
      expect(ran(), name).toBe(false);
      expect(existsSync(join(path, "stale.bin")), name).toBe(true);
      expect(audit().filter((line) => line.phase === "before"), name).toEqual([]);
    }
    // The same item at a size measured now is pruned, bounded by that size.
    expect(await pruneOne({ path })).toMatchObject({ outcome: "done", pruned: 1, skipped: {} });
    expect(audit().find((line) => line.phase === "before")).toMatchObject({ privateBytes: 1_000, ledgerPrivateBytes: 1_000 });
  });

  it("counts each prune against the run's items and bytes by the ledger's size", async () => {
    tool(".local/bin/uv");
    const firstPath = uvCache();
    const first = ledgerRow({ path: firstPath });
    const second = ledgerRow({ path: uvCache("Library/Caches/uv"), pattern: "~/Library/Caches/uv" });
    queue(first.resourceId);
    queue(second.resourceId);
    let result = await runReclaim(options({ max: { bytes: 1_500 } }));
    expect(result.requests.map((request) => [request.pruned, request.skipped])).toEqual([
      [1, {}],
      [0, { byte_limit: 1 }],
    ]);
    // The first prune changed its folder, so its size is due until the scanner sizes it again: no bound, nothing run.
    queue(first.resourceId);
    result = await runReclaim(options());
    expect(result.requests.at(-1)).toMatchObject({ outcome: "done", pruned: 0, skipped: { unverified: 1 } });
    // Sized again, as the scanner would.
    ledgerRow({ path: firstPath });
    queue(first.resourceId);
    queue(second.resourceId);
    result = await runReclaim(options({ max: { items: 1 } }));
    expect(result.requests.map((request) => [request.outcome, request.reason, request.pruned])).toEqual([
      ["done", null, 1],
      ["bounded", "item_limit", 0],
    ]);
  });

  it("never gives a prune a longer bound than its own, whatever the run is handed", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    // A bound of five minutes would never fit what is left of the run's budget; the prune's own does.
    expect(await pruneOne({ path }, { pruneTimeoutMs: TOOL_PRUNE_TIMEOUT_MS * 10 })).toMatchObject({ outcome: "done", pruned: 1 });
  });

  it("falls back to the prune's own bound for a bound that is not a positive number", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    for (const bound of [Number.NaN, -5, 0, Number.POSITIVE_INFINITY]) {
      writeFileSync(join(path, "stale.bin"), "x".repeat(64));
      expect(await pruneOne({ path }, { pruneTimeoutMs: bound }), String(bound)).toMatchObject({ outcome: "done", pruned: 1, skipped: {} });
    }
  });

  it("stops a tool that writes past its output bound, as prune_failed with no status", async () => {
    const path = uvCache();
    tool(".local/bin/uv", "flood");
    expect(await pruneOne({ path })).toMatchObject({ outcome: "done", pruned: 0, skipped: { prune_failed: 1 } });
    expect(audit().filter((line) => line.phase === "after")).toEqual([
      expect.objectContaining({ outcome: "skipped", reason: "prune_failed", exitStatus: null, error: "the tool could not start, wrote past its output bound, or was killed before it exited" }),
    ]);
  });

  it("stops the run with nothing run when the lock is lost after the checks", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    queue(ledgerRow({ path }).resourceId);
    const lock = actionRunnerLockPath(sb.seorak);
    const result = await runReclaim(
      options({
        snapshot: async () => {
          writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAtMs: 1, token: "another run" }));
          return snapshot();
        },
      }),
    );
    expect(result.error).not.toBeNull();
    expect(result.requests[0]).toMatchObject({ outcome: "failed", reason: "lock_lost", pruned: 0 });
    expect(ran()).toBe(false);
    expect(audit().filter((line) => line.phase === "before")).toEqual([]);
  });
});

describe("what refuses before the tool starts", () => {
  it("an item the keep list names is protected, and one that cannot be trusted keeps everything; nothing runs", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    writeFileSync(join(sb.seorak, "keep.json"), JSON.stringify({ version: 1, paths: [path] }));
    expect(await pruneOne({ path })).toMatchObject({ pruned: 0, skipped: { protected: 1 } });
    writeFileSync(join(sb.seorak, "keep.json"), "not json");
    expect(await pruneOne({ path })).toMatchObject({ pruned: 0, skipped: { in_use_unknown: 1 } });
    expect(ran()).toBe(false);
  });

  it("an item a session is working in now is owner_live, and nothing runs", async () => {
    openLocalHistory(sb.seorak).close();
    const path = uvCache();
    tool(".local/bin/uv");
    const transcript = join(sb.home, ".claude", "projects", claudeProjectFolderName(join(path, "archive-v0")), "s.jsonl");
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, "");
    utimesSync(transcript, new Date(NOW.getTime() - 1_000), new Date(NOW.getTime() - 1_000));
    expect(await pruneOne({ path })).toMatchObject({ pruned: 0, skipped: { owner_live: 1 } });
    expect(ran()).toBe(false);
  });

  it("no binary Seorak trusts at any declared place is tool_unavailable, before any process is read, and nothing runs", async () => {
    const path = uvCache();
    let snapshots = 0;
    const counted = async () => {
      snapshots += 1;
      return snapshot();
    };
    expect(await pruneOne({ path }, { snapshot: counted })).toMatchObject({ outcome: "done", pruned: 0, skipped: { tool_unavailable: 1 } });
    expect(snapshots).toBe(0);
    // One group can write it: not trusted either.
    tool(".local/bin/uv", "ok", 0o775);
    expect(await pruneOne({ path })).toMatchObject({ outcome: "done", pruned: 0, skipped: { tool_unavailable: 1 } });
    expect(ran()).toBe(false);
    expect(audit().filter((line) => line.phase === "before")).toEqual([]);
  });

  it("a cache that is not where its entry's root names it is outside_roots, and nothing runs", async () => {
    tool(".local/bin/uv");
    const path = uvCache("elsewhere/uv");
    expect(await pruneOne({ path, pattern: "~/.cache/uv" })).toMatchObject({ outcome: "done", pruned: 0, skipped: { outside_roots: 1 } });
    expect(ran()).toBe(false);
    expect(existsSync(join(path, "stale.bin"))).toBe(true);
  });

  it("a process inside is in_use, and nothing runs", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    const summary = await pruneOne({ path }, { snapshot: async () => snapshot({ 4_242: join(path, "archive-v0") }) });
    expect(summary).toMatchObject({ outcome: "done", pruned: 0, skipped: { in_use: 1 } });
    expect(ran()).toBe(false);
  });

  it("no process snapshot is in_use_unknown, and nothing runs", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    expect(await pruneOne({ path }, { snapshot: async () => null })).toMatchObject({ skipped: { in_use_unknown: 1 } });
    expect(ran()).toBe(false);
  });

  it("an item replaced since the ledger read it, or a link in its place, is refused, and nothing runs", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    const row = ledgerRow({ path });
    renameSync(path, `${path}-old`);
    uvCache();
    queue(row.resourceId);
    expect((await runReclaim(options())).requests.at(-1)).toMatchObject({ skipped: { replaced: 1 } });
    expect(ran()).toBe(false);
  });

  it("a row the ledger never measured is unverified: no bound to hold it to, and nothing runs", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    expect(await pruneOne({ path, bytes: { private: null } })).toMatchObject({ outcome: "done", pruned: 0, skipped: { unverified: 1 } });
    expect(ran()).toBe(false);
  });

  it("the ledger's size past what the run may still act on is byte_limit, and nothing runs", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    expect(await pruneOne({ path }, { max: { bytes: 999 } })).toMatchObject({ outcome: "done", pruned: 0, skipped: { byte_limit: 1 } });
    expect(ran()).toBe(false);
    expect(await pruneOne({ path }, { max: { bytes: 1_000 } })).toMatchObject({ pruned: 1 });
  });

  it("a spent item limit stops the request before anything is read", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    expect(await pruneOne({ path }, { max: { items: 0 } })).toMatchObject({ outcome: "bounded", reason: "item_limit", left: 1, pruned: 0 });
    expect(ran()).toBe(false);
  });

  it("starts the tool only with its whole bound still left of the run's budget, and otherwise stops as time_limit", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    let late = false;
    const lateSnapshot = async () => {
      late = true;
      return snapshot();
    };
    const atLeft = (left: number) => () => (late ? RECLAIM_RUN_MAX_MS - left : 0);
    expect(await pruneOne({ path }, { snapshot: lateSnapshot, clock: atLeft(TOOL_PRUNE_TIMEOUT_MS - 1) })).toMatchObject({
      outcome: "bounded",
      reason: "time_limit",
      left: 1,
      pruned: 0,
    });
    expect(ran()).toBe(false);
    expect(audit().filter((line) => line.phase === "before")).toEqual([]);
    late = false;
    expect(await pruneOne({ path }, { snapshot: lateSnapshot, clock: atLeft(TOOL_PRUNE_TIMEOUT_MS) })).toMatchObject({ outcome: "done", pruned: 1 });
  });

  it("reads a raised run's longer budget: the tool starts where a run at the default wall bound stops", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    let late = false;
    const lateSnapshot = async () => {
      late = true;
      return snapshot();
    };
    // One more millisecond of wall bound is one more of budget, and exactly the prune's bound is left.
    const clock = () => (late ? RECLAIM_RUN_MAX_MS - TOOL_PRUNE_TIMEOUT_MS + 1 : 0);
    expect(await pruneOne({ path }, { snapshot: lateSnapshot, clock })).toMatchObject({ outcome: "bounded", reason: "time_limit", pruned: 0 });
    expect(ran()).toBe(false);
    late = false;
    expect(await pruneOne({ path }, { snapshot: lateSnapshot, clock, interactive: true, raise: { wallMs: RECLAIM_RUN_LIMITS.wallMs + 1 } })).toMatchObject({
      outcome: "done",
      pruned: 1,
    });
    expect(ran()).toBe(true);
  });

  it("checks a prune in a dry run as a run would, counting the ledger's size, and never starts the tool or writes anything", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    queue(ledgerRow({ path }).resourceId);
    const dry = await runReclaim(options({ dryRun: true }));
    expect(dry).toMatchObject({ refused: null, error: null, dryRun: true });
    expect(dry.requests).toEqual([expect.objectContaining({ outcome: "done", pruned: 0, skipped: {}, wouldAct: { items: 1, bytes: 1_000 } })]);
    expect(ran()).toBe(false);
    expect(readdirSync(actionInboxDirectory(sb.seorak))).toHaveLength(1);
    for (const written of [actionAuditPath(sb.seorak), actionRemaindersPath(sb.seorak), actionRunnerLockPath(sb.seorak), actionTakenDirectory(sb.seorak)]) {
      expect(existsSync(written)).toBe(false);
    }
    // No binary it trusts is refused in a dry run as in a run.
    expect((await runReclaim(options({ dryRun: true, pruneBinaries: () => [] }))).requests[0]).toMatchObject({ skipped: { tool_unavailable: 1 } });

    const real = await runReclaim(options());
    expect(real.requests).toEqual([expect.objectContaining({ outcome: "done", pruned: 1 })]);
    expect(ran()).toBe(true);
  });

  it("reads a tightened run's shorter budget: the tool stops where a run at the default wall bound starts (U7b2, M20)", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    let late = false;
    const lateSnapshot = async () => {
      late = true;
      return snapshot();
    };
    // Exactly the prune's bound is left of the default budget; a wall bound one millisecond tighter leaves one millisecond less.
    const clock = () => (late ? RECLAIM_RUN_MAX_MS - TOOL_PRUNE_TIMEOUT_MS : 0);
    expect(await pruneOne({ path }, { snapshot: lateSnapshot, clock, max: { wallMs: RECLAIM_RUN_LIMITS.wallMs - 1 } })).toMatchObject({
      outcome: "bounded",
      reason: "time_limit",
      left: 1,
      pruned: 0,
    });
    expect(ran()).toBe(false);
    late = false;
    expect(await pruneOne({ path }, { snapshot: lateSnapshot, clock })).toMatchObject({ outcome: "done", pruned: 1 });
    expect(ran()).toBe(true);
  });

  it("stops a dry run's prune as time_limit where a run stops, counting nothing (U7b2, M24)", async () => {
    const path = uvCache();
    tool(".local/bin/uv");
    let late = false;
    const lateSnapshot = async () => {
      late = true;
      return snapshot();
    };
    const clock = () => (late ? RECLAIM_RUN_MAX_MS - (TOOL_PRUNE_TIMEOUT_MS - 1) : 0);
    const dry = await pruneOne({ path }, { snapshot: lateSnapshot, clock, dryRun: true });
    expect(dry).toMatchObject({ outcome: "bounded", reason: "time_limit", left: 1, pruned: 0 });
    expect(dry.wouldAct).toBeUndefined();
    expect(ran()).toBe(false);
    late = false;
    expect(await pruneOne({ path }, { snapshot: lateSnapshot, clock })).toMatchObject({ outcome: "bounded", reason: "time_limit", left: 1, pruned: 0 });
  });

  it("holds the prune's bound inside the run's budget", () => {
    expect(RECLAIM_RUN_LIMITS.wallMs + 2 * 10_000 + TOOL_PRUNE_TIMEOUT_MS).toBeLessThanOrEqual(RECLAIM_RUN_MAX_MS);
    expect(RECLAIM_RUN_MAX_MS).toBe(142_000);
    expect(TOOL_PRUNE_TIMEOUT_MS).toBe(30_000);
  });
});

describe("the offer and the runner refuse alike", () => {
  it("clean is offered exactly where the runner finds a binary it trusts, and the runner stops short of it otherwise", async () => {
    const path = uvCache();
    const context = { ...CONTEXT, platform: PLATFORM, home: sb.home, seorakDir: sb.seorak, registeredCheckouts: [] };
    const answers: Array<[boolean, unknown]> = [];
    for (const placed of [false, true]) {
      rmSync(join(sb.home, ".local"), { recursive: true, force: true });
      if (placed) tool(".local/bin/uv");
      const row = ledgerRow({ path });
      expect(catalogEntryFor(row, context)?.tool).toBe("uv");
      // The classifier as the scanner hands it, each step anew: pruneResolver says whether a binary Seorak trusts is at the entry's places.
      const verdict = classify(row, goodEvidence(path, { stat: { uid: UID, socket: false } }), { ...context, pruneResolves: pruneResolver(sb.home, UID, HOME_BINARIES) }, NOW);
      expect(verdict.state).toBe("safe");
      const offered = verdict.fix === "clean";
      queue(row.resourceId);
      // No snapshot: a request that gets past the binary stops at the processes, before anything runs.
      const summary = (await runReclaim(options({ snapshot: async () => null }))).requests.at(-1)!;
      answers.push([offered, summary.skipped]);
    }
    expect(answers).toEqual([
      [false, { tool_unavailable: 1 }],
      [true, { in_use_unknown: 1 }],
    ]);
    expect(ran()).toBe(false);
  });

  it("the seed's pruning entries are built for clean on this platform", () => {
    const pruning = SEED_CATALOG.flatMap((rule) => rule.entries).filter((entry) => entry.prune !== undefined);
    expect(pruning.map((entry) => entry.tool).sort()).toEqual(["uv"]);
  });
});
