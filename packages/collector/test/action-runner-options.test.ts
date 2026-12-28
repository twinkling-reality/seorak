/*
 * A run's bounds and its dry run (ADR 011 decision 8c, items 8 and 9; U7b).
 *
 * The bounds are `RECLAIM_RUN_LIMITS` by default, tightened by `max` and
 * raised by `raise` only for a person at a terminal, never past
 * `RECLAIM_RUN_CEILING`; a bound that may not be taken refuses the run, never
 * clamps. A dry run checks every request as a run would, takes nothing, holds
 * no lock, and writes nothing.
 *
 * Every test runs in its own sandbox (fixtures/actions/sandbox.ts), on a temp
 * group the test builds: no real ps, lsof, git or launchctl runs.
 */
import { chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RESOURCE_ACTION_LIMITS, type SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { remainderJournal } from "../src/actions/audit.ts";
import { REQUEST_FILE_MAX_BYTES, writeActionRequest, type ActionRequestFile } from "../src/actions/inbox.ts";
import { setAsidePathFor, type ReadIo } from "../src/actions/remove.ts";
import * as runnerModule from "../src/actions/runner.ts";
import {
  RECLAIM_RUN_CEILING,
  RECLAIM_RUN_LIMITS,
  RECLAIM_RUN_MAX_MS,
  RECLAIM_RUN_TAIL_MS,
  readOnlyJournal,
  refusingAudit,
  resolveRunBounds,
  runReclaim,
  type ReclaimRunOptions,
  type ReclaimRunResult,
  type RunBounds,
} from "../src/actions/runner.ts";
import { readOrCreateSalt } from "../src/git.ts";
import { recordLocalSessionPid } from "../src/local-machine-store.ts";
import { LOCAL_OWNER_RESOURCE_READER, queryLocalFootprint, resourceRefFor, servedResourceFingerprintFor } from "../src/local-resource-queries.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import {
  actionAuditPath,
  actionInboxDirectory,
  actionRemaindersPath,
  actionRunnerLockPath,
  actionTakenDirectory,
  actionsDirectory,
  localHistoryDatabasePath,
} from "../src/paths.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import type { ProcessRecord, ProcessSnapshot } from "../src/resources/platform/types.ts";
import type { ResourceClassifier } from "../src/resources/query.ts";
import { openResourceStore, type ResourceRecord } from "../src/resources/store.ts";
import { HOST_BINDINGS_FOR_MAX } from "../src/resources/sessions.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";
import { currentBytes, sampleGroupRecord, sampleRecord } from "./fixtures/resources/records.ts";

const DAY_MS = 24 * 60 * 60_000;
/** Three days ahead of the real clock, so entries made now are quiet by the run's clock (as in action-runner.test.ts). */
const NOW = new Date(Math.ceil(Date.now() / 1_000) * 1_000 + 3 * DAY_MS);
const STORED_FINGERPRINT = "b".repeat(64);
const PATTERN = "live-git-*";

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

/** A folder in the sandbox's temp root holding one file of `bytes` (64 unless given), old enough to clean. */
function makeMember(name: string, bytes = 64): string {
  const path = join(sb.tmp, name);
  mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(path, "out.log"), "x".repeat(bytes));
  age(path, 3 * DAY_MS);
  return path;
}

/** The group row and its members, as the scanner would have recorded them; the fixture's owner unless one is given. */
function ledger(names: readonly string[], measured: Record<string, number> = {}, owner?: ResourceRecord["owner"]): string {
  const location = { type: "group" as const, root: sb.tmp, pattern: PATTERN };
  const group = sampleGroupRecord(PATTERN, {
    resourceId: resourceIdFor("temp_dir", location),
    location,
    root: sb.tmp,
    device: lstatSync(sb.tmp).dev,
    classification: { state: "safe", reasons: ["unreferenced_temp"], checkedAt: NOW.toISOString(), fingerprint: STORED_FINGERPRINT },
    fix: "clean",
    ...(owner === undefined ? {} : { owner }),
  });
  const opened = openResourceStore({ directory: sb.seorak });
  if (!opened.ok) throw new Error(opened.reason);
  try {
    opened.store.writeState("pass", { completedAt: NOW.toISOString() }, NOW.toISOString());
    opened.store.upsertResource(group);
    opened.store.recordTempMembers(
      sb.tmp,
      names.map((name) => ({
        name,
        groupId: group.resourceId,
        other: false,
        inode: lstatSync(join(sb.tmp, name)).ino,
        bornMs: NOW.getTime() - 4 * DAY_MS,
        topMtimeMs: NOW.getTime() - 3 * DAY_MS,
      })),
      NOW.getTime(),
    );
    for (const [name, privateBytes] of Object.entries(measured)) {
      opened.store.storeTempMemberMeasure(sb.tmp, name, { privateBytes, apparentBytes: privateBytes, newestMs: NOW.getTime() - 3 * DAY_MS, flags: 0 }, NOW.getTime());
    }
  } finally {
    opened.store.close();
  }
  return group.resourceId;
}

let requestSeq = 0;
/** A queued click on `resourceId`, written as the queue path writes one. */
function queue(resourceId: string): ActionRequestFile {
  const salt = readOrCreateSalt(sb.seorak);
  requestSeq += 1;
  const request: ActionRequestFile = {
    version: 1,
    requestRef: `req_${requestSeq.toString(16).padStart(32, "0")}`,
    queuedAt: new Date(NOW.getTime() - 1_000).toISOString(),
    expiresAt: new Date(NOW.getTime() - 1_000 + RESOURCE_ACTION_LIMITS.requestLifetimeMs).toISOString(),
    source: "terminal",
    action: "clean",
    resourceRef: resourceRefFor(salt, resourceId),
    resourceId,
    fingerprint: servedResourceFingerprintFor(salt, STORED_FINGERPRINT),
    acknowledged: [],
  };
  writeActionRequest(sb.seorak, request);
  return request;
}

/** Put `request` in place of the queued file named for `requestRef`, as a hand-edited file would be. */
function rewriteRequest(requestRef: string, request: ActionRequestFile): void {
  writeFileSync(join(actionInboxDirectory(sb.seorak), `${requestRef}.json`), JSON.stringify(request), { mode: 0o600 });
}

const classifier: ResourceClassifier = (_record, at) => ({
  state: "safe",
  reasons: ["unreferenced_temp"],
  fingerprint: STORED_FINGERPRINT,
  checkedAt: at.toISOString(),
  fix: "clean",
  prevent: null,
});

function snapshot(): ProcessSnapshot {
  return { takenAtMs: NOW.getTime(), processes: [], cwd: new Map(), text: new Map(), open: new Map() };
}

/** The options every run here is handed, but `interactive`. */
function base(): ReclaimRunOptions {
  return {
    directory: sb.seorak,
    home: sb.home,
    tempRoot: sb.tmp,
    configuredRoots: [sb.tmp],
    registeredCheckouts: [],
    env: {},
    pid: process.pid,
    ppid: 1,
    now: () => NOW,
    classifier,
    snapshot: async () => snapshot(),
    processTable: async () => [],
    processAlive: async () => false,
  };
}

async function run(options: Partial<ReclaimRunOptions> = {}): Promise<ReclaimRunResult> {
  return await runReclaim({ ...base(), interactive: false, ...options });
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

/** Every entry under `root` with its type, mode, size and modified time; empty when `root` is not there. */
function tree(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (path: string) => {
    const stats = lstatSync(path);
    out.push(`${relative(root, path) || "."} ${stats.isDirectory() ? "d" : stats.isSymbolicLink() ? "l" : "f"} ${(stats.mode & 0o7777).toString(8)} ${stats.size} ${stats.mtimeMs}`);
    if (stats.isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path, name));
  };
  walk(root);
  return out;
}

/** What a dry run must leave as it found it: the runner's own folder and the temp root. */
const world = () => ({ actions: tree(actionsDirectory(sb.seorak)), tmp: tree(sb.tmp) });

// ---------------------------------------------------------------------------

describe("a run's bounds", () => {
  it("are ten times the defaults at most, and a run's budget is its wall bound plus one item's tail", () => {
    expect(RECLAIM_RUN_CEILING).toEqual({
      itemsMax: RECLAIM_RUN_LIMITS.itemsMax * 10,
      bytesMax: RECLAIM_RUN_LIMITS.bytesMax * 10,
      wallMs: RECLAIM_RUN_LIMITS.wallMs * 10,
    });
    expect(RECLAIM_RUN_CEILING).toEqual({ itemsMax: 5_000, bytesMax: 2_000_000_000_000, wallMs: 600_000 });
    expect(RECLAIM_RUN_MAX_MS).toBe(RECLAIM_RUN_LIMITS.wallMs + RECLAIM_RUN_TAIL_MS);
    expect(RECLAIM_RUN_TAIL_MS).toBe(82_000);
  });

  it("are the defaults unless asked, tightened by max, and never loosened by it", () => {
    const defaults = { items: 500, bytes: 200_000_000_000, wallMs: 60_000, raised: [] };
    expect(resolveRunBounds(undefined, undefined, false)).toEqual({ ok: true, bounds: defaults });
    expect(resolveRunBounds({}, {}, false)).toEqual({ ok: true, bounds: defaults });
    expect(resolveRunBounds({ items: 3, bytes: 10, wallMs: 0 }, undefined, false)).toEqual({ ok: true, bounds: { items: 3, bytes: 10, wallMs: 0, raised: [] } });
    // A looser max is no raise, at a terminal or not.
    expect(resolveRunBounds({ items: 1_000, bytes: Number.MAX_SAFE_INTEGER, wallMs: 120_000 }, undefined, true)).toEqual({ ok: true, bounds: defaults });
  });

  it("are raised only at a terminal, each to its ceiling at most, and tightened by max below a raise", () => {
    expect(resolveRunBounds(undefined, { items: 1_000 }, true)).toEqual({ ok: true, bounds: { items: 1_000, bytes: 200_000_000_000, wallMs: 60_000, raised: ["items"] } });
    expect(resolveRunBounds(undefined, { items: 5_000, bytes: 2_000_000_000_000, wallMs: 600_000 }, true)).toEqual({
      ok: true,
      bounds: { items: 5_000, bytes: 2_000_000_000_000, wallMs: 600_000, raised: ["items", "bytes", "wallMs"] },
    });
    // A raise at or below the default raises nothing, and replaces the default: it is the bound asked for.
    expect(resolveRunBounds(undefined, { items: 500, wallMs: 10 }, true)).toEqual({ ok: true, bounds: { items: 500, bytes: 200_000_000_000, wallMs: 10, raised: [] } });
    expect(resolveRunBounds({ items: 700 }, { items: 1_000 }, true)).toEqual({ ok: true, bounds: { items: 700, bytes: 200_000_000_000, wallMs: 60_000, raised: ["items"] } });
    expect(resolveRunBounds({ items: 2 }, { items: 1_000 }, true)).toEqual({ ok: true, bounds: { items: 2, bytes: 200_000_000_000, wallMs: 60_000, raised: [] } });

    expect(resolveRunBounds(undefined, { items: 1_000 }, false)).toEqual({ ok: false, error: "a run's bounds are raised only from a terminal a person is at" });
    // Even a raise to no more than the default needs a terminal: nothing but a person asks for one.
    expect(resolveRunBounds(undefined, { wallMs: 10 }, false)).toMatchObject({ ok: false });
    // Above its ceiling, a raise is refused with the bound, its ceiling and what was asked, as data a surface can say in its own units.
    expect(resolveRunBounds(undefined, { items: 5_001 }, true)).toEqual({
      ok: false,
      error: "the items bound may be raised to at most 5000, not 5001",
      aboveCeiling: { bound: "items", ceiling: 5_000, asked: 5_001 },
    });
    expect(resolveRunBounds(undefined, { bytes: 2_000_000_000_001 }, true)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^the bytes bound may be raised to at most/),
      aboveCeiling: { bound: "bytes", ceiling: 2_000_000_000_000, asked: 2_000_000_000_001 },
    });
    expect(resolveRunBounds(undefined, { wallMs: 600_001 }, true)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^the wallMs bound may be raised to at most/),
      aboveCeiling: { bound: "wallMs", ceiling: 600_000, asked: 600_001 },
    });
    // Every other refusal carries none.
    expect(resolveRunBounds(undefined, { items: 1_000 }, false)).not.toHaveProperty("aboveCeiling");
    expect(resolveRunBounds({ items: -1 }, undefined, true)).not.toHaveProperty("aboveCeiling");
  });

  it("refuses a bound that is not a finite number of at least 0, in max or raise, never clamping it", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -0.5, "5" as unknown as number, null as unknown as number]) {
      for (const key of ["items", "bytes", "wallMs"] as const) {
        const asked: RunBounds = { [key]: bad };
        expect(resolveRunBounds(asked, undefined, true)).toEqual({ ok: false, error: `the ${key} bound in max must be a finite number of at least 0` });
        expect(resolveRunBounds(undefined, asked, true)).toEqual({ ok: false, error: `the ${key} bound in raise must be a finite number of at least 0` });
      }
    }
  });
});

describe("a run refused its bounds", () => {
  it("is refused max_refused before it reads, takes or holds anything", async () => {
    const member = makeMember("live-git-a");
    const request = queue(ledger(["live-git-a"]));
    const before = world();
    for (const options of [{ raise: { items: 1_000 } }, { max: { wallMs: Number.NaN } }, { max: { items: -1 } }, { interactive: true, raise: { bytes: Number.POSITIVE_INFINITY } }, { interactive: true, raise: { items: 5_001 } }]) {
      const result = await run({ ...options, processTable: async () => { throw new Error("read the process table"); } });
      expect(result).toMatchObject({ refused: "max_refused", bounds: null, runId: null, requests: [], resolved: null, notReached: 0 });
      expect(result.error).toEqual(expect.any(String));
      expect(result.aboveCeiling).toEqual(options.raise?.items === 5_001 ? { bound: "items", ceiling: 5_000, asked: 5_001 } : null);
    }
    expect(world()).toEqual(before);
    expect(existsSync(member)).toBe(true);
    expect(readdirSync(actionInboxDirectory(sb.seorak))).toEqual([`${request.requestRef}.json`]);
    expect(existsSync(actionRunnerLockPath(sb.seorak))).toBe(false);
    expect(audit()).toEqual([]);
  });

  it("is interactive by default only when stdin and stdout are both terminals", async () => {
    const saved = [process.stdin, process.stdout].map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
    const set = (stdin: boolean, stdout: boolean) => {
      Object.defineProperty(process.stdin, "isTTY", { value: stdin, configurable: true, writable: true });
      Object.defineProperty(process.stdout, "isTTY", { value: stdout, configurable: true, writable: true });
    };
    // `interactive` left out, so the runner decides from the streams.
    const raised = async () => await runReclaim({ ...base(), raise: { items: 1_000 } });
    try {
      set(true, true);
      expect(await raised()).toMatchObject({ refused: null, bounds: { items: 1_000, raised: ["items"] } });
      set(true, false);
      expect((await raised()).refused).toBe("max_refused");
      set(false, true);
      expect((await raised()).refused).toBe("max_refused");
      // Without a raise the streams are never looked at.
      for (const stream of [process.stdin, process.stdout]) {
        Object.defineProperty(stream, "isTTY", {
          configurable: true,
          get() {
            throw new Error("read a stream");
          },
        });
      }
      expect(await runReclaim({ ...base(), max: { items: 3 } })).toMatchObject({ refused: null, error: null, bounds: { items: 3, raised: [] } });
    } finally {
      [process.stdin, process.stdout].forEach((stream, i) => {
        const descriptor = saved[i];
        if (descriptor === undefined) delete (stream as { isTTY?: boolean }).isTTY;
        else Object.defineProperty(stream, "isTTY", descriptor);
      });
    }
  });
});

describe("a raised run", () => {
  it("names its bounds in one audit line, after it holds the lock and before anything else it writes", async () => {
    makeMember("live-git-a");
    // A remainder an earlier run left, so the run writes its remainders line too.
    const stranded = setAsidePathFor(join(sb.tmp, "live-git-old"), "0123456789abcdef", 1);
    mkdirSync(stranded, { mode: 0o700 });
    const request = queue(ledger(["live-git-a"]));
    writeFileSync(actionRemaindersPath(sb.seorak), `${JSON.stringify({ open: stranded })}\n`, { mode: 0o600 });

    const result = await run({ interactive: true, raise: { items: 1_000, wallMs: 90_000 } });

    expect(result).toMatchObject({ refused: null, error: null, dryRun: false, bounds: { items: 1_000, bytes: 200_000_000_000, wallMs: 90_000, raised: ["items", "wallMs"] } });
    expect(result.requests).toEqual([expect.objectContaining({ requestRef: request.requestRef, outcome: "done", removed: 1 })]);
    const lines = audit();
    expect(lines.map((line) => line.phase)).toEqual(["bounds", "remainders", "before", "after", "request"]);
    expect(lines[0]).toEqual({
      phase: "bounds",
      items: 1_000,
      bytes: 200_000_000_000,
      wallMs: 90_000,
      raised: ["items", "wallMs"],
      v: 1,
      runId: result.runId,
      at: NOW.toISOString(),
    });
    expect(lines.filter((line) => line.phase === "bounds")).toHaveLength(1);
  });

  it("writes no bounds line when refused the lock, and a run at the defaults writes none", async () => {
    makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    writeFileSync(actionRunnerLockPath(sb.seorak), JSON.stringify({ pid: 4242, startedAtMs: 1, token: "t" }), { mode: 0o600 });
    expect((await run({ interactive: true, raise: { items: 1_000 }, processAlive: async () => true })).refused).toBe("locked");
    expect(audit()).toEqual([]);

    const atDefaults = await run({ interactive: true, raise: { items: 500 } });
    expect(atDefaults).toMatchObject({ refused: null, error: null, bounds: { items: 500, raised: [] } });
    expect(audit().map((line) => line.phase)).toEqual(["before", "after", "request"]);
  });

  it("counts the requests its time bound left queued before it took any, as a dry run does, and none when it reached them all", async () => {
    makeMember("live-git-a");
    const id = ledger(["live-git-a"]);
    const first = queue(id);
    const second = queue(id);
    for (const dryRun of [true, false]) {
      const result = await run({ dryRun, max: { wallMs: 0 } });
      expect(result, `dryRun ${dryRun}`).toMatchObject({ refused: null, error: null, requests: [], notReached: 2 });
    }
    expect(readdirSync(actionInboxDirectory(sb.seorak)).sort()).toEqual([`${first.requestRef}.json`, `${second.requestRef}.json`].sort());
    const reached = await run({});
    expect(reached).toMatchObject({ refused: null, error: null, notReached: 0, aboveCeiling: null });
    expect(reached.requests).toHaveLength(2);
  });

  it("acts past the default wall bound when its wall bound is raised, and stops at the default without", async () => {
    makeMember("live-git-a");
    const id = ledger(["live-git-a"]);
    let ms = 0;
    const lateSnapshot = async () => {
      ms = RECLAIM_RUN_LIMITS.wallMs;
      return snapshot();
    };
    queue(id);
    expect((await run({ clock: () => ms, snapshot: lateSnapshot })).requests[0]).toMatchObject({ outcome: "bounded", reason: "time_limit", removed: 0 });
    ms = 0;
    queue(id);
    const raised = await run({ clock: () => ms, snapshot: lateSnapshot, interactive: true, raise: { wallMs: RECLAIM_RUN_LIMITS.wallMs + 1 } });
    expect(raised.requests[0]).toMatchObject({ outcome: "done", removed: 1 });
  });

  it("leaves the footprint's drained reading as it would be without its bounds line", async () => {
    makeMember("live-git-a");
    queue(ledger(["live-git-a"], { "live-git-a": 40 }));
    const result = await run({ interactive: true, raise: { items: 1_000 } });
    expect(result.error).toBeNull();
    expect(audit()[0]!.phase).toBe("bounds");
    const freed = audit().find((line) => line.phase === "after")!.bytesFreed as number;
    expect(freed).toBeGreaterThan(0);
    const reading = queryLocalFootprint(LOCAL_OWNER_RESOURCE_READER, {}, {
      directory: sb.seorak,
      now: NOW,
      readCapacity: () => {
        throw new Error("no capacity here");
      },
    });
    expect(reading.footprint!.drained).toEqual([{ at: NOW.toISOString(), projectRef: null, layer: "temp_dir", bytesFreed: Math.min(freed, 40) }]);
  });
});

describe("a dry run", () => {
  it("checks each request as a run would and says what it would act on, taking, holding and writing nothing", async () => {
    const members = [makeMember("live-git-a"), makeMember("live-git-b")];
    const request = queue(ledger(["live-git-a", "live-git-b"]));
    const before = world();

    const dry = await run({ dryRun: true, processAlive: async () => { throw new Error("a dry run checks no lock"); } });

    expect(dry).toMatchObject({ refused: null, error: null, dryRun: true, remainders: [], bounds: { items: 500, raised: [] } });
    expect(dry.requests).toEqual([expect.objectContaining({ requestRef: request.requestRef, outcome: "done", removed: 0, partial: 0, bytesFreed: 0, wouldAct: { items: 2, bytes: expect.any(Number) } })]);
    expect(dry.requests[0]!.wouldAct!.bytes).toBeGreaterThanOrEqual(2 * 64);
    expect(world()).toEqual(before);
    for (const member of members) expect(existsSync(member)).toBe(true);
    expect(readdirSync(actionInboxDirectory(sb.seorak))).toEqual([`${request.requestRef}.json`]);
    expect(existsSync(actionTakenDirectory(sb.seorak))).toBe(false);
    expect(existsSync(actionAuditPath(sb.seorak))).toBe(false);
    expect(existsSync(actionRemaindersPath(sb.seorak))).toBe(false);
    expect(existsSync(actionRunnerLockPath(sb.seorak))).toBe(false);

    // The same request, run for real, is acted on exactly as the dry run said.
    const real = await run();
    expect(real.requests).toEqual([expect.objectContaining({ requestRef: request.requestRef, outcome: "done", removed: 2 })]);
    expect(real.requests[0]!.wouldAct).toBeUndefined();
    for (const member of members) expect(existsSync(member)).toBe(false);
  });

  it("counts what it would act on against the run's bounds, as a run counts what it acts on", async () => {
    makeMember("live-git-a");
    makeMember("live-git-b");
    queue(ledger(["live-git-a", "live-git-b"]));
    expect((await run({ dryRun: true, max: { items: 1 } })).requests[0]).toMatchObject({ outcome: "bounded", reason: "item_limit", wouldAct: { items: 1 }, left: 1 });
    // A member too large for what is left is skipped, as in a run, and counts nothing.
    const bytes = (await run({ dryRun: true, max: { bytes: 0 } })).requests[0]!;
    expect(bytes).toMatchObject({ outcome: "done", skipped: { byte_limit: 2 } });
    expect(bytes.wouldAct).toBeUndefined();
    expect((await run({ dryRun: true, interactive: true, raise: { items: 1_000 } })).requests[0]).toMatchObject({ outcome: "done", wouldAct: { items: 2 } });
    expect(audit()).toEqual([]);
  });

  it("names remainders and abandoned requests as a run would, and rewrites and retires neither", async () => {
    const stranded = setAsidePathFor(join(sb.tmp, "live-git-old"), "0123456789abcdef", 1);
    const gone = setAsidePathFor(join(sb.tmp, "live-git-older"), "0123456789abcdef", 2);
    mkdirSync(stranded, { mode: 0o700 });
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const journalText = `${JSON.stringify({ open: stranded })}\n${JSON.stringify({ open: gone })}\n`;
    writeFileSync(actionRemaindersPath(sb.seorak), journalText, { mode: 0o600 });
    // A request a stopped run took and never closed out.
    makeMember("live-git-a");
    const taken = queue(ledger(["live-git-a"]));
    mkdirSync(actionTakenDirectory(sb.seorak), { mode: 0o700 });
    renameSync(join(actionInboxDirectory(sb.seorak), `${taken.requestRef}.json`), join(actionTakenDirectory(sb.seorak), `${taken.requestRef}.json`));
    const before = world();

    const dry = await run({ dryRun: true });

    expect(dry).toMatchObject({ refused: null, error: null, remainders: [stranded] });
    expect(dry.requests).toEqual([expect.objectContaining({ requestRef: taken.requestRef, outcome: "abandoned" })]);
    expect(readFileSync(actionRemaindersPath(sb.seorak), "utf8")).toBe(journalText);
    expect(world()).toEqual(before);
    expect(audit()).toEqual([]);

    // A run then does both.
    const real = await run();
    expect(real).toMatchObject({ remainders: [stranded], requests: [expect.objectContaining({ outcome: "abandoned" })] });
    expect(readFileSync(actionRemaindersPath(sb.seorak), "utf8")).toBe(`${JSON.stringify({ open: stranded })}\n`);
    expect(readdirSync(actionTakenDirectory(sb.seorak))).toEqual([]);
  });

  it("creates no runner folder and narrows none, and refuses the folders a run refuses", async () => {
    const dry = await run({ dryRun: true });
    expect(dry).toMatchObject({ refused: null, error: null, requests: [] });
    expect(existsSync(actionsDirectory(sb.seorak))).toBe(false);

    makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    chmodSync(actionInboxDirectory(sb.seorak), 0o755);
    expect((await run({ dryRun: true })).requests).toHaveLength(1);
    expect(lstatSync(actionInboxDirectory(sb.seorak)).mode & 0o777).toBe(0o755);
    expect(existsSync(actionTakenDirectory(sb.seorak))).toBe(false);

    const inbox = actionInboxDirectory(sb.seorak);
    renameSync(inbox, join(sb.root, "inbox-elsewhere"));
    symlinkSync(join(sb.root, "inbox-elsewhere"), inbox);
    const refusedDry = await run({ dryRun: true });
    const refusedReal = await run();
    expect(refusedDry).toMatchObject({ refused: "actions_unavailable", error: `${inbox} is not a folder this collector owns` });
    expect(refusedReal).toMatchObject({ refused: "actions_unavailable", error: refusedDry.error });
    expect(lstatSync(inbox).isSymbolicLink()).toBe(true);
  });

  it("holds no lock, so it runs beside a run that holds one, and leaves that lock as it was", async () => {
    makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const lock = actionRunnerLockPath(sb.seorak);
    const held = JSON.stringify({ pid: 4242, startedAtMs: 1, token: "theirs" });
    writeFileSync(lock, held, { mode: 0o600 });
    expect((await run({ processAlive: async () => true })).refused).toBe("locked");
    const dry = await run({ dryRun: true, processAlive: async () => true });
    expect(dry).toMatchObject({ refused: null, error: null, requests: [expect.objectContaining({ outcome: "done", wouldAct: { items: 1, bytes: expect.any(Number) } })] });
    expect(readFileSync(lock, "utf8")).toBe(held);
  });

  it("does not check that the audit can be written, since that check may create it (D5)", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    const elsewhere = join(sb.root, "elsewhere.jsonl");
    writeFileSync(elsewhere, "");
    symlinkSync(elsewhere, actionAuditPath(sb.seorak));
    const dry = await run({ dryRun: true });
    expect(dry).toMatchObject({ error: null, requests: [expect.objectContaining({ outcome: "done", wouldAct: { items: 1, bytes: expect.any(Number) } })] });
    const real = await run();
    expect(real.error).not.toBeNull();
    expect(existsSync(member)).toBe(true);
    expect(readFileSync(elsewhere, "utf8")).toBe("");
  });

  it("is refused a raise where no person is at a terminal, like a run (D1)", async () => {
    expect((await run({ dryRun: true, raise: { items: 1_000 } })).refused).toBe("max_refused");
    expect((await run({ dryRun: true, interactive: true, raise: { items: 1_000 } })).refused).toBeNull();
    expect(audit()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The U7b audit's follow-ups (U7b2)
// ---------------------------------------------------------------------------

describe("a run's bounds, as asked for (U7b2)", () => {
  it("reads each bound once, so no value can pass its check and then be something else (L1)", async () => {
    // Good on its first two reads and NaN on its third: U7b read a raise three times, and took the NaN.
    let reads = 0;
    const flipping = {
      get items() {
        reads += 1;
        return reads < 3 ? 1_000 : Number.NaN;
      },
    };
    expect(resolveRunBounds(undefined, flipping as RunBounds, true)).toEqual({ ok: true, bounds: { items: 1_000, bytes: 200_000_000_000, wallMs: 60_000, raised: ["items"] } });
    expect(reads).toBe(1);
    // A raise that hides on its second read is still a raise: refused where no person is at a terminal.
    let seen = 0;
    const hiding = {
      get items() {
        seen += 1;
        return seen === 2 ? undefined : 5_000;
      },
    };
    expect(await run({ raise: hiding as RunBounds })).toMatchObject({ refused: "max_refused", bounds: null, resolved: null });
    expect(seen).toBe(1);
    expect(audit()).toEqual([]);
  });

  it("refuses a max or raise that is not a plain object of items, bytes and wallMs, never running at the defaults (L2)", async () => {
    class Asked {
      items = 3;
    }
    const malformed: Array<["max" | "raise", unknown]> = [
      ["max", 5],
      ["max", "100"],
      ["max", null],
      ["max", new Asked()],
      ["max", { [Symbol("items")]: 3 }],
      ["max", { items: 3, wall: 5 }],
      ["raise", 5_000],
      ["raise", "5000"],
      ["raise", [5_000]],
      ["raise", { itemsMax: 5_000 }],
    ];
    for (const [name, value] of malformed) {
      const asked = name === "max" ? resolveRunBounds(value as RunBounds, undefined, true) : resolveRunBounds(undefined, value as RunBounds, true);
      expect(asked, `${name} ${typeof value}`).toMatchObject({ ok: false, error: expect.stringMatching(new RegExp(`^${name} `)) });
    }
    // One that throws as it is read is refused, never thrown.
    const throwing = {
      get wallMs(): number {
        throw new Error("read wallMs");
      },
    };
    expect(resolveRunBounds(throwing, undefined, true)).toEqual({ ok: false, error: "max cannot be read: read wallMs" });
    expect(resolveRunBounds(undefined, throwing, true)).toEqual({ ok: false, error: "raise cannot be read: read wallMs" });
    // An object with no prototype is plain.
    expect(resolveRunBounds(Object.assign(Object.create(null) as RunBounds, { items: 3 }), undefined, false)).toMatchObject({ ok: true, bounds: { items: 3 } });
    // Through a run: refused before anything is read.
    const refused = await run({ max: 5 as unknown as RunBounds, processTable: async () => { throw new Error("read the process table"); } });
    expect(refused).toMatchObject({ refused: "max_refused", bounds: null, resolved: null });
    expect(refused.error).toMatch(/^max /);
  });

  it("reads no bound through Object.prototype, so a polluted prototype neither raises a run nor skips the terminal check (S1)", async () => {
    makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    let asked = 0;
    const atTerminal = () => {
      asked += 1;
      return false;
    };
    const inherited = { items: 4_000, bytes: 1_000_000_000_000, wallMs: 600_000 };
    try {
      for (const [key, value] of Object.entries(inherited)) Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
      expect(({} as RunBounds).wallMs).toBe(600_000);
      const defaults = { items: 500, bytes: 200_000_000_000, wallMs: 60_000, raised: [] };
      expect(resolveRunBounds(undefined, undefined, atTerminal)).toEqual({ ok: true, bounds: defaults });
      expect(resolveRunBounds({}, {}, atTerminal)).toEqual({ ok: true, bounds: defaults });
      expect(resolveRunBounds({ items: 3 }, undefined, atTerminal)).toEqual({ ok: true, bounds: { ...defaults, items: 3 } });
      expect(asked).toBe(0);
      // A raise asked for still asks the terminal, and an inherited bound fills in none it left out.
      expect(resolveRunBounds(undefined, { items: 1_000 }, atTerminal)).toMatchObject({ ok: false });
      expect(asked).toBe(1);
      const result = await run();
      expect(result).toMatchObject({ refused: null, error: null, bounds: defaults, requests: [expect.objectContaining({ outcome: "done" })] });
    } finally {
      for (const key of Object.keys(inherited)) delete (Object.prototype as Record<string, unknown>)[key];
    }
    expect(({} as RunBounds).wallMs).toBeUndefined();
    expect(audit().some((line) => line.phase === "bounds")).toBe(false);
  });

  it("refuses a bound that throws anything, an Error or not, with a reason that cannot itself throw (L10)", async () => {
    const throwing = (thrown: () => unknown) => ({
      get items(): number {
        throw thrown();
      },
    });
    const unreadable = Object.defineProperty(new Error("hidden"), "message", {
      get() {
        throw new Error("read the message");
      },
    });
    const fixed = (name: string) => `${name} cannot be read: it threw something that is not an Error with a message`;
    const cases: Array<[string, () => unknown, string]> = [
      ["null", () => null, fixed("max")],
      ["undefined", () => undefined, fixed("max")],
      ["a string", () => "boom", fixed("max")],
      ["a Symbol", () => Symbol("boom"), fixed("max")],
      ["an object whose message throws", () => ({ get message() { throw new Error("read the message"); } }), fixed("max")],
      ["an object whose message is a Symbol", () => ({ message: Symbol("boom") }), fixed("max")],
      ["an Error whose message throws", () => unreadable, fixed("max")],
      ["an Error whose message is a Symbol", () => Object.assign(new Error("hidden"), { message: Symbol("boom") }), fixed("max")],
      ["an Error", () => new Error("read items"), "max cannot be read: read items"],
    ];
    for (const [what, thrown, error] of cases) {
      expect(resolveRunBounds(throwing(thrown) as RunBounds, undefined, true), what).toEqual({ ok: false, error });
      expect(resolveRunBounds(undefined, throwing(thrown) as RunBounds, true), what).toEqual({ ok: false, error: error.replace(/^max/, "raise") });
    }
    // A Proxy whose trap throws null, and through a run: refused max_refused, never thrown out of it.
    const trap = new Proxy({}, {
      ownKeys() {
        throw null;
      },
    });
    expect(resolveRunBounds(trap as RunBounds, undefined, true)).toEqual({ ok: false, error: fixed("max") });
    for (const [, thrown, error] of cases) {
      expect(await run({ max: throwing(thrown) as RunBounds })).toMatchObject({ refused: "max_refused", error, bounds: null, resolved: null });
    }
    expect(audit()).toEqual([]);
  });

  it("takes only a whole number of items; bytes and milliseconds are compared, never counted, so a fraction of either is taken (L3)", () => {
    for (const items of [0.5, 1.5, 4_999.5, Number.MAX_SAFE_INTEGER + 2]) {
      expect(resolveRunBounds({ items }, undefined, true)).toEqual({ ok: false, error: "the items bound in max must be a whole number of at least 0" });
      expect(resolveRunBounds(undefined, { items }, true)).toEqual({ ok: false, error: "the items bound in raise must be a whole number of at least 0" });
    }
    expect(resolveRunBounds({ items: 0 }, undefined, false)).toMatchObject({ ok: true, bounds: { items: 0 } });
    expect(resolveRunBounds({ items: 2 }, undefined, false)).toMatchObject({ ok: true, bounds: { items: 2 } });
    expect(resolveRunBounds({ bytes: 0.5, wallMs: 0.5 }, undefined, false)).toMatchObject({ ok: true, bounds: { bytes: 0.5, wallMs: 0.5 } });
  });

  it("asks nothing of an empty raise, and takes only true as a person at a terminal (L4)", async () => {
    let asked = 0;
    const atTerminal = () => {
      asked += 1;
      return true;
    };
    // `{ items: undefined }` names no bound, as from a caller that spreads an option it was not given.
    for (const raise of [undefined, {}, { items: undefined } as unknown as RunBounds]) expect(resolveRunBounds(undefined, raise, atTerminal)).toMatchObject({ ok: true, bounds: { raised: [] } });
    expect(asked).toBe(0);
    expect(resolveRunBounds(undefined, { items: 1_000 }, atTerminal)).toMatchObject({ ok: true, bounds: { raised: ["items"] } });
    expect(asked).toBe(1);
    for (const truthy of ["yes", 1, {}]) {
      expect(resolveRunBounds(undefined, { items: 1_000 }, truthy as unknown as boolean)).toMatchObject({ ok: false });
      expect(resolveRunBounds(undefined, { items: 1_000 }, (() => truthy) as unknown as () => boolean)).toMatchObject({ ok: false });
    }

    // Through a run: an empty raise reads neither stream, and an `interactive` that is not true is no terminal.
    const saved = [process.stdin, process.stdout].map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
    try {
      for (const stream of [process.stdin, process.stdout]) {
        Object.defineProperty(stream, "isTTY", {
          configurable: true,
          get() {
            throw new Error("read a stream");
          },
        });
      }
      expect(await runReclaim({ ...base(), raise: {} })).toMatchObject({ refused: null, error: null, bounds: { raised: [] } });
      expect(await runReclaim({ ...base(), raise: { items: undefined } as unknown as RunBounds })).toMatchObject({ refused: null, error: null });
      expect((await run({ interactive: "yes" as unknown as boolean, raise: { items: 1_000 } })).refused).toBe("max_refused");
    } finally {
      [process.stdin, process.stdout].forEach((stream, i) => {
        const descriptor = saved[i];
        if (descriptor === undefined) delete (stream as { isTTY?: boolean }).isTTY;
        else Object.defineProperty(stream, "isTTY", descriptor);
      });
    }
  });
});

describe("a dry run, as the audit found it (U7b2)", () => {
  it("is refused actions_unavailable on a state directory that is not there, as a run is, and creates nothing (L7)", async () => {
    rmSync(sb.seorak, { recursive: true, force: true });
    const before = tree(sb.root);
    const dry = await run({ dryRun: true });
    const real = await run();
    expect(dry).toMatchObject({ refused: "actions_unavailable", dryRun: true, requests: [] });
    expect(dry.error).toEqual(expect.any(String));
    expect(real).toMatchObject({ refused: "actions_unavailable", error: dry.error, requests: [] });
    expect(existsSync(sb.seorak)).toBe(false);
    expect(tree(sb.root)).toEqual(before);
  });

  it("reports a request a live run holds as in flight, not abandoned, and says a run is live (L9, D3)", async () => {
    makeMember("live-git-a");
    const taken = queue(ledger(["live-git-a"]));
    mkdirSync(actionTakenDirectory(sb.seorak), { mode: 0o700 });
    renameSync(join(actionInboxDirectory(sb.seorak), `${taken.requestRef}.json`), join(actionTakenDirectory(sb.seorak), `${taken.requestRef}.json`));
    const lock = actionRunnerLockPath(sb.seorak);
    const held = JSON.stringify({ pid: 4242, startedAtMs: 1, token: "theirs" });
    writeFileSync(lock, held, { mode: 0o600 });
    const before = world();

    expect(await run({ processAlive: async () => true })).toMatchObject({ refused: "locked", liveRun: true });
    const dry = await run({ dryRun: true, processAlive: async () => true });
    expect(dry).toMatchObject({ refused: null, error: null, liveRun: true });
    expect(dry.requests).toEqual([expect.objectContaining({ requestRef: taken.requestRef, outcome: "in_flight" })]);
    expect(world()).toEqual(before);

    // The lock's run gone: the same request is abandoned, and no run is live.
    const gone = await run({ dryRun: true, processAlive: async () => false });
    expect(gone).toMatchObject({ refused: null, liveRun: false });
    expect(gone.requests).toEqual([expect.objectContaining({ requestRef: taken.requestRef, outcome: "abandoned" })]);
    expect(readFileSync(lock, "utf8")).toBe(held);
    expect(world()).toEqual(before);
  });

  it("says no run is live when the lock is one it cannot replace and no live run holds, though a run is refused locked (L11)", async () => {
    makeMember("live-git-a");
    const taken = queue(ledger(["live-git-a"]));
    mkdirSync(actionTakenDirectory(sb.seorak), { mode: 0o700 });
    renameSync(join(actionInboxDirectory(sb.seorak), `${taken.requestRef}.json`), join(actionTakenDirectory(sb.seorak), `${taken.requestRef}.json`));
    // A folder in the lock's place, written long ago: no live run's, and no unlink removes it.
    const lock = actionRunnerLockPath(sb.seorak);
    mkdirSync(lock, { mode: 0o700 });
    age(lock, 3 * DAY_MS);
    const before = world();
    let asked = 0;
    const processAlive = async () => {
      asked += 1;
      return true;
    };

    expect(await run({ processAlive })).toMatchObject({ refused: "locked", liveRun: false });
    const dry = await run({ dryRun: true, processAlive });
    expect(dry).toMatchObject({ refused: null, error: null, liveRun: false });
    expect(dry.requests).toEqual([expect.objectContaining({ requestRef: taken.requestRef, outcome: "abandoned" })]);
    // No record names a process, so none was asked about.
    expect(asked).toBe(0);
    expect(world()).toEqual(before);
    expect(audit()).toEqual([]);
  });

  it("describes each request by its fix, its row's kind and label, and its checked ref, for a run and a dry run alike (U7c)", async () => {
    makeMember("live-git-a");
    const resourceId = ledger(["live-git-a"]);
    const salt = readOrCreateSalt(sb.seorak);
    const good = queue(resourceId);
    // A ref that is not this resource's: the request is invalid, and its ref is never named.
    const forged = queue(resourceId);
    rewriteRequest(forged.requestRef, { ...forged, resourceRef: `rsc_${"0".repeat(32)}` });
    // One a stopped run took: never checked, so its fix and ref are named, and no ledger row.
    const taken = queue(resourceId);
    mkdirSync(actionTakenDirectory(sb.seorak), { mode: 0o700 });
    renameSync(join(actionInboxDirectory(sb.seorak), `${taken.requestRef}.json`), join(actionTakenDirectory(sb.seorak), `${taken.requestRef}.json`));
    const expected = {
      [good.requestRef]: { action: "clean", kind: "temp_dir", label: `$TMP/${PATTERN}`, resourceRef: resourceRefFor(salt, resourceId) },
      [forged.requestRef]: { action: "clean", kind: null, label: null, resourceRef: null },
      [taken.requestRef]: { action: "clean", kind: null, label: null, resourceRef: taken.resourceRef },
    };

    const dry = await run({ dryRun: true });
    expect(dry.described).toEqual(expected);
    const ran = await run();
    expect(ran.requests.map((request) => request.outcome).sort()).toEqual(["abandoned", "done", "invalid"]);
    expect(ran.described).toEqual(expected);
    // The audit's request lines are as before: no description in them.
    for (const line of audit().filter((entry) => entry.phase === "request")) expect(line).not.toHaveProperty("label");
    // Refused before any request: nothing described.
    expect((await run({ max: { items: -1 } })).described).toEqual({});
  });

  it("names a taken request's ref only when it is the one its resource has", async () => {
    makeMember("live-git-a");
    const resourceId = ledger(["live-git-a"]);
    const taken = queue(resourceId);
    rewriteRequest(taken.requestRef, { ...taken, resourceRef: `rsc_${"0".repeat(32)}` });
    mkdirSync(actionTakenDirectory(sb.seorak), { mode: 0o700 });
    renameSync(join(actionInboxDirectory(sb.seorak), `${taken.requestRef}.json`), join(actionTakenDirectory(sb.seorak), `${taken.requestRef}.json`));
    expect((await run({ dryRun: true })).described).toEqual({ [taken.requestRef]: { action: "clean", kind: null, label: null, resourceRef: null } });
  });

  it("counts the bytes it would act on against the byte bound, as a run counts what it removes (M32, the audit's P13)", async () => {
    for (const name of ["live-git-a", "live-git-b", "live-git-c"]) makeMember(name, 4_000);
    queue(ledger(["live-git-a", "live-git-b", "live-git-c"]));
    // The bound comes from what this file system measures, never a literal: a folder's own blocks count, and they are
    // 0 on APFS and 4,096 bytes on ext4. An unbounded dry run measures the three alike members.
    const unbounded = await run({ dryRun: true });
    expect(unbounded.requests[0]).toMatchObject({ outcome: "done", wouldAct: { items: 3 } });
    const measured = unbounded.requests[0]!.wouldAct!.bytes;
    expect(measured).toBeGreaterThan(0);
    // Two and a half members' worth: two fit, the third does not.
    const bytes = Math.floor((measured * 5) / 6);

    const dry = (await run({ dryRun: true, max: { bytes } })).requests[0]!;
    const real = (await run({ max: { bytes } })).requests[0]!;
    // First that the dry run counted as the run did, so a difference shows as one, then that the bound held.
    expect({ items: dry.wouldAct?.items, bytes: dry.wouldAct?.bytes, skipped: dry.skipped }).toEqual({
      items: real.removed,
      bytes: real.bytesFreed,
      skipped: real.skipped,
    });
    expect(dry.outcome).toBe("done");
    expect(real).toMatchObject({ outcome: "done", removed: 2, skipped: { byte_limit: 1 } });
    expect(real.bytesFreed).toBeLessThanOrEqual(bytes);
  });

  it("reports an inbox entry that is a link or too large as invalid, as a run does, and never as gone (M45)", async () => {
    const inbox = actionInboxDirectory(sb.seorak);
    mkdirSync(inbox, { recursive: true, mode: 0o700 });
    const large = `req_${"1".repeat(32)}`;
    const linked = `req_${"2".repeat(32)}`;
    writeFileSync(join(inbox, `${large}.json`), "x".repeat(REQUEST_FILE_MAX_BYTES + 1), { mode: 0o600 });
    const elsewhere = join(sb.root, "elsewhere.json");
    writeFileSync(elsewhere, "{}", { mode: 0o600 });
    symlinkSync(elsewhere, join(inbox, `${linked}.json`));
    const outcomes = (result: ReclaimRunResult) => result.requests.map((request) => [request.requestRef, request.outcome]);
    const dry = await run({ dryRun: true });
    expect(outcomes(dry)).toEqual([
      [large, "invalid"],
      [linked, "invalid"],
    ]);
    expect(outcomes(await run())).toEqual(outcomes(dry));
  });

  it("stops at its audit and its journal even past every gate, writing nothing, and still reads the journal (M43, M44)", () => {
    const auditPath = actionAuditPath(sb.seorak);
    const dryAudit = refusingAudit(auditPath);
    expect(dryAudit.path).toBe(auditPath);
    expect(() => dryAudit.append({ phase: "remainders", locations: [] })).toThrow("a dry run reached an audit write");
    expect(existsSync(auditPath)).toBe(false);

    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const journalPath = actionRemaindersPath(sb.seorak);
    const kept = setAsidePathFor(join(sb.tmp, "live-git-old"), "0123456789abcdef", 1);
    const text = `${JSON.stringify({ open: kept })}\n`;
    writeFileSync(journalPath, text, { mode: 0o600 });
    const journal = remainderJournal(journalPath, process.getuid!(), [sb.tmp]);
    const dryJournal = readOnlyJournal(journal);
    expect(dryJournal.path).toBe(journalPath);
    expect(dryJournal.read()).toEqual(journal.read());
    expect(dryJournal.read()).toEqual([kept]);
    expect(dryJournal.inRoots(kept)).toBe(true);
    expect(dryJournal.inRoots("/elsewhere/live-git-old")).toBe(false);
    const another = setAsidePathFor(join(sb.tmp, "live-git-new"), "0123456789abcdef", 2);
    expect(() => dryJournal.open(another)).toThrow("a dry run reached a journal write");
    expect(() => dryJournal.close(kept)).toThrow("a dry run reached a journal write");
    expect(() => dryJournal.rewrite([])).toThrow("a dry run reached a journal write");
    expect(readFileSync(journalPath, "utf8")).toBe(text);
  });
});

// ---------------------------------------------------------------------------
// L8: the host facts an item's owner check reads are read again once they are a default wall bound old
// ---------------------------------------------------------------------------

describe("the host facts an item's owner check reads (L8)", () => {
  const AGE = RECLAIM_RUN_LIMITS.wallMs;
  const RAISED = { interactive: true, raise: { wallMs: RECLAIM_RUN_CEILING.wallMs } };
  const HOST_SESSION = "s-host";
  const HOST_PID = 4242;
  const HOST_STARTED = NOW.getTime() - 61 * 60_000;
  /** Stored ended, as the owners pass last saw it: the runner's own check of the stored owner lets it through. */
  const OWNER: ResourceRecord["owner"] = { sessionId: HOST_SESSION, agent: "claude-code", attribution: "recorded", state: "ended", command: null };
  const hostRow = (): ProcessRecord => ({ pid: HOST_PID, ppid: 1, uid: 0, startedAtMs: HOST_STARTED, command: "claude", rssBytes: 0, shell: false, stdioMcpServer: false });

  /** The row's owner session: started an hour ago, ended half an hour ago, with its host recorded. */
  function history(): void {
    openLocalHistory(sb.seorak).close();
    const at = (agoMs: number) => new Date(NOW.getTime() - agoMs).toISOString();
    appendLocalEvents(
      [
        { kind: "session.start", eventId: `${HOST_SESSION}-start`, sessionId: HOST_SESSION, at: at(60 * 60_000), repoId: "a".repeat(64), repoLabel: "alpha", agent: "claude-code", agentVersion: "1.0.0" } as SessionEvent,
        { kind: "session.end", eventId: `${HOST_SESSION}-end`, sessionId: HOST_SESSION, at: at(30 * 60_000), reason: "clear" } as SessionEvent,
      ],
      sb.seorak,
      NOW.getTime(),
    );
    recordLocalSessionPid({ sessionId: HOST_SESSION, pid: HOST_PID, startedAtMs: HOST_STARTED, source: "hook" }, { directory: sb.seorak, nowMs: NOW.getTime(), replaceExisting: true });
  }

  /** The process table, read through `read`: the clock at each read in `at`, and `answers[n]` as the nth answer (the last repeats). */
  function tables(clock: () => number, answers: ReadonlyArray<readonly ProcessRecord[] | null | Error>, after?: (reads: number) => void) {
    const at: number[] = [];
    const read = async (): Promise<readonly ProcessRecord[] | null> => {
      at.push(clock());
      const answer = answers[Math.min(at.length - 1, answers.length - 1)]!;
      after?.(at.length);
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return { at, read };
  }

  /**
   * A monotonic clock that moves only between members: `steps[n]` once `n` of the members are gone from the temp root
   * entirely, a set-aside copy counted as still there (every entry in the temp root is a member or one set aside). `jump`
   * moves it on at once, as a read that takes that long would.
   */
  function betweenMembers(members: number, steps: readonly number[]) {
    let ms = steps[0]!;
    let jumped = 0;
    const clock = () => {
      const gone = members - readdirSync(sb.tmp).length;
      ms = Math.max(ms, jumped, steps[Math.min(Math.max(gone, 0), steps.length - 1)]!);
      return ms;
    };
    return { clock, jump: (to: number) => void (jumped = to) };
  }

  it("are re-read once they are a default run's wall bound old", () => {
    expect(runnerModule.HOST_FACTS_MAX_AGE_MS).toBe(RECLAIM_RUN_LIMITS.wallMs);
  });

  it("are re-read before each member 60 s or more after the last read, in a raised run whose clock passes 200 s (P6 measured one read)", async () => {
    const names = ["live-git-a", "live-git-b", "live-git-c", "live-git-d"];
    for (const name of names) makeMember(name);
    queue(ledger(names));
    const { clock } = betweenMembers(names.length, [0, 70_000, 100_000, 200_000]);
    const table = tables(clock, [[]]);
    const result = await run({ ...RAISED, clock, processTable: table.read });
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 4 });
    // The first read; before b, 70 s after it; before d, 130 s after the read before b. c came 30 s after a read.
    expect(table.at).toEqual([0, 70_000, 200_000]);
  });

  it("see a session host that starts between two reads: the member after the next read is left for its live owner, the one before it removed", async () => {
    history();
    const names = ["live-git-a", "live-git-b"];
    const [a, b] = names.map((name) => makeMember(name));
    queue(ledger(names, {}, OWNER));
    const { clock } = betweenMembers(names.length, [0, AGE]);
    const table = tables(clock, [[], [hostRow()]]);
    const result = await run({ ...RAISED, clock, processTable: table.read });
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 1, skipped: { owner_live: 1 } });
    expect(existsSync(a!)).toBe(false);
    expect(existsSync(b!)).toBe(true);
    expect(table.at).toEqual([0, AGE]);
  });

  it("are not re-read a millisecond short of their age, so a host that started since is not seen until they are", async () => {
    history();
    const names = ["live-git-a", "live-git-b"];
    for (const name of names) makeMember(name);
    queue(ledger(names, {}, OWNER));
    const { clock } = betweenMembers(names.length, [0, AGE - 1]);
    const table = tables(clock, [[], [hostRow()]]);
    const result = await run({ ...RAISED, clock, processTable: table.read });
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 2, skipped: {} });
    expect(table.at).toEqual([0]);
  });

  for (const [label, second] of [
    ["throws", new Error("the process table could not be read")],
    ["gives no table", null],
  ] as const) {
    it(`leave the next member in_use_unknown when a re-read ${label}, never keeping the old facts`, async () => {
      const names = ["live-git-a", "live-git-b"];
      const [a, b] = names.map((name) => makeMember(name));
      queue(ledger(names));
      const { clock } = betweenMembers(names.length, [0, AGE]);
      const table = tables(clock, [[], second]);
      const result = await run({ ...RAISED, clock, processTable: table.read });
      expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 1, skipped: { in_use_unknown: 1 } });
      expect(existsSync(a!)).toBe(false);
      expect(existsSync(b!)).toBe(true);
      expect(table.at).toEqual([0, AGE]);
    });
  }

  it("count their first age from the run's start: a run whose clock starts at 1,000 s reads once over its first minute", async () => {
    const names = ["live-git-a", "live-git-b"];
    for (const name of names) makeMember(name);
    queue(ledger(names));
    const START = 1_000_000;
    const { clock } = betweenMembers(names.length, [START, START + 30_000]);
    const table = tables(clock, [[]]);
    const result = await run({ ...RAISED, clock, processTable: table.read });
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 2 });
    expect(table.at).toEqual([START]);
  });

  it("are read once in a run at the default bounds, whose clock never reaches 60 s inside its wall", async () => {
    const names = ["live-git-a", "live-git-b", "live-git-c"];
    for (const name of names) makeMember(name);
    queue(ledger(names));
    const { clock } = betweenMembers(names.length, [0, 30_000, AGE - 100]);
    const table = tables(clock, [[]]);
    const result = await run({ clock, processTable: table.read });
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 3 });
    expect(table.at).toEqual([0]);
  });

  it("are not re-read for a member past the wall, which is bounded time_limit before it reads anything", async () => {
    const names = ["live-git-a", "live-git-b"];
    const [a, b] = names.map((name) => makeMember(name));
    queue(ledger(names));
    const { clock } = betweenMembers(names.length, [0, AGE]);
    const table = tables(clock, [[]]);
    const result = await run({ clock, processTable: table.read });
    expect(result.requests[0]).toMatchObject({ outcome: "bounded", reason: "time_limit", removed: 1, left: 1 });
    expect(existsSync(a!)).toBe(false);
    expect(existsSync(b!)).toBe(true);
    expect(table.at).toEqual([0]);
  });

  it("count a re-read's age from when it began, so a slow read is never taken for newer than it is", async () => {
    const names = ["live-git-a", "live-git-b", "live-git-c"];
    for (const name of names) makeMember(name);
    queue(ledger(names));
    const driver = betweenMembers(names.length, [0, AGE, 2 * AGE + 10_000]);
    // The read before b takes 30 s; c comes 70 s after it began, 40 s after it ended.
    const table = tables(driver.clock, [[]], (reads) => {
      if (reads === 2) driver.jump(AGE + 30_000);
    });
    const result = await run({ ...RAISED, clock: driver.clock, processTable: table.read });
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 3 });
    expect(table.at).toEqual([0, AGE, 2 * AGE + 10_000]);
  });

  it("leave a member time_limit, untouched, when its re-read takes the run past its wall", async () => {
    const names = ["live-git-a", "live-git-b"];
    const [a, b] = names.map((name) => makeMember(name));
    queue(ledger(names));
    const driver = betweenMembers(names.length, [0, AGE]);
    const table = tables(driver.clock, [[]], (reads) => {
      if (reads === 2) driver.jump(2 * AGE);
    });
    const result = await run({ interactive: true, raise: { wallMs: 2 * AGE }, clock: driver.clock, processTable: table.read });
    expect(result.requests[0]).toMatchObject({ outcome: "bounded", reason: "time_limit", removed: 1, left: 1 });
    expect(existsSync(a!)).toBe(false);
    expect(existsSync(b!)).toBe(true);
    expect(table.at).toEqual([0, AGE]);
  });

  it("are re-read after a request's checks, before its fix is dispatched, whether or not the row has members", async () => {
    queue(ledger([]));
    let ms = 0;
    const table = tables(() => ms, [[]]);
    const slow: ResourceClassifier = (record, at) => {
      ms = 70_000;
      return classifier(record, at);
    };
    const result = await run({ ...RAISED, clock: () => ms, classifier: slow, processTable: table.read });
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 0 });
    expect(table.at).toEqual([0, 70_000]);
  });

  it("re-reads host facts before path-row dispatch when the classifier takes the clock past 60 s (M23)", async () => {
    history();
    const cargoCache = join(sb.home, ".cargo", "registry", "src");
    mkdirSync(cargoCache, { recursive: true, mode: 0o700 });
    writeFileSync(join(cargoCache, "crate.rs"), "x".repeat(64));
    age(cargoCache, 4 * DAY_MS);
    const stats = lstatSync(cargoCache);
    const id = resourceIdFor("cache", { type: "path", path: cargoCache });
    const row = sampleRecord({
      resourceId: id,
      kind: "cache",
      tool: "cargo",
      scope: "machine",
      repoId: null,
      location: { type: "path", path: cargoCache },
      root: cargoCache,
      device: stats.dev,
      inode: stats.ino,
      ruleId: "S6",
      pattern: "~/.cargo/registry/src",
      bytes: { ...currentBytes(stats, NOW.getTime()), private: 64 },
      classification: { state: "safe", reasons: ["refetches_from_registry"], checkedAt: NOW.toISOString(), fingerprint: STORED_FINGERPRINT },
      fix: "clean",
      owner: OWNER,
    });
    const opened = openResourceStore({ directory: sb.seorak });
    if (!opened.ok) throw new Error(opened.reason);
    try {
      opened.store.writeState("pass", { completedAt: NOW.toISOString() }, NOW.toISOString());
      opened.store.upsertResource(row);
    } finally {
      opened.store.close();
    }
    queue(id);

    const above = (at: string) => at !== sb.root && (at === sep || sb.root.startsWith(`${at}${sep}`));
    const io: ReadIo = {
      lstat: (at) => {
        const s = lstatSync(at);
        if (!above(at)) return s;
        return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { uid: 0, mode: (s.mode & 0o170000) | 0o755 });
      },
      readdir: (at) => readdirSync(at),
    };
    let ms = 0;
    const table = tables(() => ms, [[], [hostRow()]]);
    const slow: ResourceClassifier = (_record, at) => {
      ms = AGE;
      return {
        state: "safe",
        reasons: ["refetches_from_registry"],
        fingerprint: STORED_FINGERPRINT,
        checkedAt: at.toISOString(),
        fix: "clean",
        prevent: null,
      };
    };
    const result = await run({ ...RAISED, clock: () => ms, classifier: slow, io, processTable: table.read });
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 0, skipped: { owner_live: 1 } });
    expect(existsSync(cargoCache)).toBe(true);
    expect(table.at).toEqual([0, AGE]);
  });

  it("leaves a member in_use_unknown when hostBindingsFor returns null, never treating hosts as empty (M18)", async () => {
    history();
    // Exceed HOST_BINDINGS_FOR_MAX for HOST_PID so hostBindingsFor returns null cleanly (with readFailed() === false).
    const db = new DatabaseSync(localHistoryDatabasePath(sb.seorak));
    try {
      db.exec("BEGIN");
      const insert = db.prepare(
        "INSERT INTO local_session_pid (session_id, pid, process_started_at_ms, source, recorded_at) VALUES (?, ?, ?, 'hook', ?)",
      );
      const recordedAt = NOW.toISOString();
      for (let i = 0; i < HOST_BINDINGS_FOR_MAX; i += 1) {
        insert.run(`s-cap-${i}`, HOST_PID, HOST_STARTED, recordedAt);
      }
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"], {}, OWNER));
    const table = tables(() => 0, [[hostRow()]]);
    const result = await run({ processTable: table.read });
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 0, skipped: { in_use_unknown: 1 } });
    expect(existsSync(member)).toBe(true);
    expect(table.at).toEqual([0]);
  });

  it("does not retry a throwing host re-read before another 60 s pass, then recovers on the next window (M24)", async () => {
    const names = ["live-git-a", "live-git-b", "live-git-c", "live-git-d"];
    const members = names.map((name) => makeMember(name));
    queue(ledger(names));
    let ms = 0;
    let visits = 0;
    // Member 0 runs at t = 0; each member's lstat(sb.tmp) advances the clock for the NEXT member's freshHostFacts check.
    const steps = [AGE, AGE + 30_000, 2 * AGE];
    const io: ReadIo = {
      lstat: (at) => {
        if (at === sb.tmp) {
          ms = steps[Math.min(visits, steps.length - 1)]!;
          visits += 1;
        }
        return lstatSync(at);
      },
      readdir: (at) => readdirSync(at),
    };
    const table = tables(() => ms, [[], new Error("the process table could not be read"), []]);
    const result = await run({ ...RAISED, clock: () => ms, io, processTable: table.read });
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 2, skipped: { in_use_unknown: 2 } });
    expect(existsSync(members[0]!)).toBe(false);
    expect(existsSync(members[1]!)).toBe(true);
    expect(existsSync(members[2]!)).toBe(true);
    expect(existsSync(members[3]!)).toBe(false);
    expect(table.at).toEqual([0, AGE, 2 * AGE]);
  });

  it("are re-read in a dry run as in a run, though it takes and removes nothing", async () => {
    const names = ["live-git-a", "live-git-b", "live-git-c", "live-git-d"];
    const members = names.map((name) => makeMember(name));
    queue(ledger(names));
    // A dry run removes nothing, so its clock moves on at each member's look at the temp root, before the member's walk.
    let ms = 0;
    let looked = 0;
    const steps = [70_000, 100_000, 200_000];
    const io: ReadIo = {
      lstat: (at) => {
        if (at === sb.tmp) {
          looked += 1;
          ms = Math.max(ms, steps[Math.min(looked - 1, steps.length - 1)]!);
        }
        return lstatSync(at);
      },
      readdir: (at) => readdirSync(at),
    };
    const table = tables(() => ms, [[]]);
    const result = await run({ ...RAISED, dryRun: true, clock: () => ms, io, processTable: table.read });
    expect(result.requests[0]).toMatchObject({ wouldAct: { items: 4 } });
    for (const member of members) expect(existsSync(member)).toBe(true);
    expect(table.at).toEqual([0, 70_000, 200_000]);
  });
});
