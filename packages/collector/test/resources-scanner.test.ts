/*
 * The resource scanner (ADR 011 decision 11): off unless asked for, a 2 s
 * budget a pass, resumable across passes, sizes measured on first sight and
 * again only when the top-level modification time changes, once a day, or
 * when the clock reads earlier than the sizing,
 * gone marking only after a whole cycle, and any throw disables it and
 * records why. Runs against a fake home, temp dir, and fixture repository in
 * a fresh temp dir this file removes, with a stand-in platform adapter.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ignoredDirectories, listWorktrees } from "../src/resources/git.ts";
import { createDarwinAdapter, OSASCRIPT } from "../src/resources/platform/darwin.ts";
import { createLinuxAdapter } from "../src/resources/platform/linux.ts";
import { parsePsTable } from "../src/resources/platform/ps.ts";
import type { ListeningPort, PlatformAdapter, ProcessRecord, ProcessSnapshot } from "../src/resources/platform/types.ts";
import { hasDeferredFolders, walkTree, type WalkResult } from "../src/resources/platform/walker.ts";
import { resourcesDatabasePath } from "../src/resources/paths.ts";
import { SAFE_MAX_AGE_MS, buildFootprint, listLeaks, listResources } from "../src/resources/query.ts";
import { groupFingerprint } from "../src/resources/classifier.ts";
import type { CatalogPrune } from "../src/resources/catalog.ts";
import {
  MEMBER_MEASURE_BATCH,
  OWNER_TABLE_MAX_AGE_MS,
  RESOURCE_PASS_BUDGET_MS,
  ResourceScanner,
  TEMP_CHUNK,
  defaultDiscoveryContext,
  gitCacheFor,
  learnedTempPatternsFrom,
  resourcesEnabled,
  resourcesPollMs,
  runScanPass,
  storedSpelling,
} from "../src/resources/scanner.ts";
import { createCaseLookup, type CaseLookup } from "../src/resources/case-folding.ts";

// The real lookup, watched: how many the scanner makes, and for which platform (re-check of 362068bc, N7).
vi.mock(import("../src/resources/case-folding.ts"), async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, createCaseLookup: vi.fn(real.createCaseLookup) };
});
import { TEMP_MEMBER_ENTRIES_MAX, TEMP_MEMBER_FLAGS, openResourceStore, type LeakRecord, type ResourceRecord, type ResourceStore } from "../src/resources/store.ts";
import type { CapacitySessionHostBinding } from "../src/capacity-processes.ts";
import { openHistorySessions, type CommandWindow, type HistorySessions, type SessionView } from "../src/resources/sessions.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { recordLocalSessionPid } from "../src/local-machine-store.ts";
import { claudeProjectFolderName, type DiscoveryContext } from "../src/resources/tools/index.ts";

const EXT4 = 0xef53;
const DAY_MS = 24 * 60 * 60 * 1000;

let base = "";
let home = "";
let temp = "";
let alpha = "";
let store: ResourceStore;
let clock = Date.parse("2026-12-06T12:00:00.000Z");
const now = () => clock;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

function touch(path: string, bytes = 100): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes, 1));
}

interface FakeAdapter extends PlatformAdapter {
  measured: string[];
  batches: number[];
  snapshot: ProcessSnapshot | null;
  ports: ListeningPort[];
}

function fakeAdapter(): FakeAdapter {
  const linux = createLinuxAdapter({ fsType: () => EXT4 });
  const adapter: FakeAdapter = {
    platform: "linux",
    bytesBasis: "allocated_unshared",
    measured: [],
    batches: [],
    snapshot: { takenAtMs: 0, processes: [], cwd: new Map(), text: new Map(), open: new Map() },
    ports: [],
    measureTree: (path, options) => linux.measureTree(path, options),
    async measureMany(items, options) {
      adapter.measured.push(...items.map((item) => item.path));
      adapter.batches.push(items.length);
      return linux.measureMany(items, options);
    },
    processSnapshot: async () => adapter.snapshot,
    listeningPorts: async () => adapter.ports,
    birthTimeMs: (path) => linux.birthTimeMs(path),
    volumeSpace: () => ({ totalBytes: 1_000_000, freeBytes: 250_000 }),
    syncState: async () => ({ synced: false }),
    isPrivacyProtected: () => false,
  };
  return adapter;
}

/**
 * A fake adapter whose ordinary spawn finds each path in `big` too big the first
 * time it walks it, as darwin's does, and keeps darwin's contract: a walk with
 * folders waiting is measured alone, and the answer stops before it otherwise.
 */
function deferringAdapter(big: ReadonlySet<string>) {
  const adapter = fakeAdapter();
  const linux = createLinuxAdapter({ fsType: () => EXT4 });
  const deferred = new Set<string>();
  const calls: Array<{ pass: number; paths: string[]; alone: boolean }> = [];
  const log = { pass: 0, calls };
  adapter.measureMany = async (items, options) => {
    const waiting = items.findIndex((item) => hasDeferredFolders(item.resume));
    if (waiting === 0) {
      calls.push({ pass: log.pass, paths: [items[0]!.path], alone: true });
      return linux.measureMany([{ path: items[0]!.path }], options);
    }
    const sent = waiting < 0 ? items : items.slice(0, waiting);
    calls.push({ pass: log.pass, paths: sent.map((item) => item.path), alone: false });
    const out: Array<WalkResult | null> = [];
    for (const item of sent) {
      if (big.has(item.path) && !deferred.has(item.path)) {
        deferred.add(item.path);
        out.push(walkTree(item.path, () => "oversize", Number.MAX_SAFE_INTEGER, () => 0, null));
        break;
      }
      out.push(((await linux.measureMany([item], options)) ?? [null])[0] ?? null);
    }
    return out;
  };
  return { adapter, log };
}

/** Each walk measured alone, and whether any measure came after it in its pass. */
function measuredAlone(calls: ReadonlyArray<{ pass: number; paths: string[]; alone: boolean }>) {
  return calls.flatMap((call, index) =>
    call.alone ? [{ path: call.paths[0]!, pass: call.pass, followed: calls.slice(index + 1).some((later) => later.pass === call.pass) }] : [],
  );
}

function context(over: Partial<DiscoveryContext> = {}): DiscoveryContext {
  return {
    platform: "linux",
    home,
    tempDir: temp,
    cacheDir: null,
    xDir: null,
    uid: process.getuid?.() ?? null,
    repos: [{ repoId: "repo-alpha", repoLabel: "alpha", toplevel: alpha }],
    learnedTempPatterns: [],
    isProtected: () => false,
    git: {
      listWorktrees: (path) => listWorktrees(path, { timeoutMs: 10_000 }),
      ignoredDirectories: (path) => ignoredDirectories(path, { timeoutMs: 10_000 }),
    },
    ...over,
  };
}

/**
 * A fake history. Its own methods are what a read answers, and a test may replace them; each step opens a fresh reader
 * over it with `open`, as the real source opens one a step.
 */
interface FakeSessions extends HistorySessions {
  opened: number;
  closed: number;
  bindings: CapacitySessionHostBinding[];
  views: Map<string, SessionView>;
  runs: CommandWindow[];
  /** The pids each `hostBindingsFor` was asked for, in order. */
  boundFor: number[][];
  /** True when every read fails, whatever it reads: each reader's `readFailed` answers it besides its own reads. */
  failed: boolean;
  /**
   * Sessions whose stored times a read cannot trust. As the real reader does, a read that names one leaves it out,
   * still answers for the others, and makes that reader's `readFailed` true.
   */
  untrusted: Set<string>;
  /** When true, a host read fails as the real one does on a throw: it answers no binding, and that reader's `readFailed` is true. */
  hostsFail: boolean;
  /** A fresh reader over this history, counted in `opened`: its own reads' failures are its own. */
  open(): HistorySessions;
}

function fakeSessions(bindings: CapacitySessionHostBinding[], views: SessionView[]): FakeSessions {
  const history: FakeSessions = {
    opened: 0,
    closed: 0,
    bindings,
    views: new Map(views.map((view) => [view.sessionId, view])),
    runs: [],
    boundFor: [],
    failed: false,
    untrusted: new Set(),
    hostsFail: false,
    boundSessionIds(ids) {
      const bound = new Set(history.bindings.map((binding) => binding.sessionId));
      return new Set(ids.filter((id) => bound.has(id)));
    },
    hostBindingsFor(pids) {
      history.boundFor.push([...pids]);
      return history.bindings.filter((binding) => pids.includes(binding.pid));
    },
    recentSessions: () => [],
    readFailed: () => history.failed,
    sessions: (ids) => new Map(ids.flatMap((id) => (history.views.has(id) ? [[id, history.views.get(id)!] as const] : []))),
    commands: () => history.runs,
    close() {
      history.closed += 1;
    },
    open() {
      history.opened += 1;
      let failed = false;
      return {
        boundSessionIds(ids) {
          if (!history.hostsFail) return history.boundSessionIds(ids);
          failed = true;
          return null;
        },
        hostBindingsFor(pids) {
          if (!history.hostsFail) return history.hostBindingsFor(pids);
          failed = true;
          return null;
        },
        recentSessions: (agent, sinceMs) => history.recentSessions(agent, sinceMs),
        sessions(ids) {
          if (ids.some((id) => history.untrusted.has(id))) failed = true;
          return history.sessions(ids.filter((id) => !history.untrusted.has(id)));
        },
        commands: (sinceMs, untilMs) => history.commands(sinceMs, untilMs),
        readFailed: () => failed || history.readFailed(),
        close: () => history.close(),
      };
    },
  };
  return history;
}

const view = (sessionId: string, lastEventAtMs: number, endedAtMs: number | null = null): SessionView => ({
  sessionId,
  agent: "claude-code",
  repoId: "r".repeat(64),
  lastEventAtMs,
  endedAtMs,
});

/** Opens the fake history as the daemon's opener would: a fresh reader each time. */
const opener = (sessions: FakeSessions) => () => sessions.open();

/** One whole cycle. A fake history opens a fresh reader each time a step asks; a function is the source itself. */
/** A tool prune's places under the home only. */
const HOME_BINARIES = (prune: CatalogPrune): readonly string[] => prune.binaries.filter((binary) => binary.startsWith("~/"));

async function fullCycle(
  adapter: PlatformAdapter,
  over: Partial<DiscoveryContext> = {},
  sessions: FakeSessions | (() => HistorySessions | null) | null = null,
  pruneBinaries: (prune: CatalogPrune) => readonly string[] = HOME_BINARIES,
) {
  for (let pass = 0; pass < 200; pass += 1) {
    const result = await runScanPass({
      store,
      adapter,
      context: context(over),
      now,
      budgetMs: 60_000,
      // A tool's prune looks only in the temp home, never at a binary installed on this machine.
      pruneBinaries,
      ...(sessions === null ? {} : { sessions: typeof sessions === "function" ? sessions : opener(sessions) }),
    });
    if (result.cycleCompleted) return result;
  }
  throw new Error("cycle did not complete");
}

function present(): ResourceRecord[] {
  const rows = store.db.prepare("SELECT resource_id FROM resource WHERE gone_at IS NULL ORDER BY resource_id").all() as Array<{ resource_id: string }>;
  return rows.map((row) => store.getResource(row.resource_id)!);
}

const byLabel = (rows: ResourceRecord[]) => new Map(rows.map((row) => [row.label, row]));

/**
 * Remove a folder and make a new one under the same name, holding the old one
 * open meanwhile: Linux reuses a freed inode at once, and an open descriptor
 * keeps the old inode allocated, so the new folder gets a different one.
 */
function replaceHeld(path: string, file: string, bytes: number): void {
  const held = openSync(path, "r");
  try {
    rmSync(path, { recursive: true, force: true });
    touch(join(path, file), bytes);
  } finally {
    closeSync(held);
  }
}

/** Every temp member the ledger holds, present or gone, by name. */
function members(): Array<{ name: string; gone: boolean; measured: boolean; inode: number; bornMs: number | null }> {
  return (
    store.db.prepare("SELECT name, gone_ms, measured_ms, inode, born_ms FROM temp_member ORDER BY name").all() as Array<{
      name: string;
      gone_ms: number | null;
      measured_ms: number | null;
      inode: number;
      born_ms: number | null;
    }>
  ).map((row) => ({ name: row.name, gone: row.gone_ms !== null, measured: row.measured_ms !== null, inode: row.inode, bornMs: row.born_ms }));
}

beforeEach(() => {
  clock = Date.parse("2026-12-06T12:00:00.000Z");
  base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-resources-scanner-")));
  home = join(base, "home");
  temp = join(base, "T");
  alpha = join(home, "dev", "alpha");
  mkdirSync(alpha, { recursive: true });
  mkdirSync(temp, { recursive: true });
  git(alpha, "init", "-q", "-b", "main");
  writeFileSync(join(alpha, ".gitignore"), "node_modules/\ndist/\n.claude/worktrees/\n");
  writeFileSync(join(alpha, "package.json"), "{}");
  writeFileSync(join(alpha, "package-lock.json"), "{}");
  git(alpha, "add", "-A");
  git(alpha, "commit", "-q", "-m", "init");
  touch(join(alpha, "node_modules", "a", "i.js"), 5_000);
  touch(join(alpha, "dist", "a.js"), 3_000);
  git(alpha, "worktree", "add", "-q", join(alpha, ".claude", "worktrees", "wt1"), "-b", "wt1");
  touch(join(home, ".cargo", "registry", "src", "idx", "c"), 2_000);
  for (const name of ["live-git-1", "live-git-2", "pytest-of-dev", "other"]) touch(join(temp, name, "f"), 1_000);
  const opened = openResourceStore({ directory: join(base, "seorak") });
  if (!opened.ok) throw new Error(opened.reason);
  store = opened.store;
});

afterEach(() => {
  store.close();
  rmSync(base, { recursive: true, force: true });
});

describe("learned temp patterns", () => {
  test("are read only when they are strings with three literal characters before the first wildcard", () => {
    expect(learnedTempPatternsFrom(["a*", "ab-*", "abc-*", "*", "$TMP/*", 7, null, "vitest-*"])).toEqual(["abc-*", "vitest-*"]);
    expect(learnedTempPatternsFrom("abc-*")).toEqual([]);
    expect(learnedTempPatternsFrom(null)).toEqual([]);
  });
});

describe("scanner settings", () => {
  test("is off unless SEORAK_RESOURCES=1, and polls every 10 minutes with a 2 minute floor", () => {
    expect(resourcesEnabled({})).toBe(false);
    expect(resourcesEnabled({ SEORAK_RESOURCES: "0" })).toBe(false);
    expect(resourcesEnabled({ SEORAK_RESOURCES: "true" })).toBe(false);
    expect(resourcesEnabled({ SEORAK_RESOURCES: "1" })).toBe(true);
    expect(resourcesPollMs({})).toBe(10 * 60_000);
    expect(resourcesPollMs({ SEORAK_RESOURCES_POLL_MS: "1000" })).toBe(2 * 60_000);
    expect(resourcesPollMs({ SEORAK_RESOURCES_POLL_MS: "300000" })).toBe(300_000);
    expect(resourcesPollMs({ SEORAK_RESOURCES_POLL_MS: "nonsense" })).toBe(10 * 60_000);
    expect(RESOURCE_PASS_BUDGET_MS).toBe(2_000);
  });
});

describe("case folding in a pass", () => {
  async function cycleWith(over: Partial<DiscoveryContext>, caseLookup?: () => CaseLookup) {
    const adapter = fakeAdapter();
    for (let pass = 0; pass < 200; pass += 1) {
      const result = await runScanPass({ store, adapter, context: context(over), now, budgetMs: 60_000, ...(caseLookup === undefined ? {} : { caseLookup }) });
      if (result.cycleCompleted) return;
    }
    throw new Error("cycle did not complete");
  }

  test("each classify step makes one case lookup, and a path row's identity check asks it about the folder its spellings differ in", async (ctx) => {
    // Home spelled in another case finds the same rows only on a volume that folds.
    const swapped = join(dirname(home), "HOME");
    if (!existsSync(swapped)) ctx.skip();
    const asked: string[] = [];
    let made = 0;
    await cycleWith({ home: swapped }, () => {
      made += 1;
      return (path) => (asked.push(path), null);
    });
    expect(made).toBeGreaterThan(0);
    expect(asked).toContain(dirname(home));
  });

  test("re-check of 362068bc, N7 (SC-PROCESS-LOOKUP): with no lookup given, every classify step makes its own for the adapter's platform", async () => {
    const made = vi.mocked(createCaseLookup);
    made.mockClear();
    let given = 0;
    await cycleWith({}, () => {
      given += 1;
      return () => null;
    });
    expect(made).not.toHaveBeenCalled();
    clock += 60_000;
    await cycleWith({});
    // As many as the steps that were handed one, so none outlives its step.
    expect(made.mock.calls.length).toBe(given);
    expect(given).toBeGreaterThan(1);
    expect(made.mock.calls.every(([options]) => options.platform === "linux")).toBe(true);
  });

  test("the probe decides: home recorded in another case is no difference where it finds the volume folds, and is where it says on Linux or where the volume keeps case", async (ctx) => {
    const swapped = join(dirname(home), "HOME");
    if (!existsSync(swapped)) ctx.skip();
    const cargo = () => byLabel(present()).get("<home>/.cargo/registry/src")!;
    await cycleWith({});
    const asRecorded = cargo().classification;
    expect(asRecorded.reasons).not.toContain("unverified");
    // The same rows found through home spelled in another case: the real probe, asked as on darwin, finds the volume
    // folds, so nothing changes.
    clock += 60_000;
    await cycleWith({ home: swapped }, () => createCaseLookup({ platform: "darwin", isPrivacyProtected: () => false }));
    expect(cargo().classification).toMatchObject({ state: asRecorded.state, reasons: asRecorded.reasons });
    // This adapter is Linux, where a folding answer is unknown (re-check of 362068bc, S4): two places, and the real place
    // is outside the root it was found under.
    clock += 60_000;
    await cycleWith({ home: swapped });
    expect(cargo().classification).toMatchObject({ state: "protected", reasons: ["outside_roots"] });
    // Told the volume keeps case, the same.
    clock += 60_000;
    await cycleWith({ home: swapped }, () => () => false);
    expect(cargo().classification).toMatchObject({ state: "protected", reasons: ["outside_roots"] });
  });

  test("the temp folder is taken in the spelling the volume stores", () => {
    const folder = join(base, "Stored");
    mkdirSync(folder);
    const swapped = join(base, "sTORED");
    expect(storedSpelling(folder)).toBe(folder);
    // Where the volume folds case, another spelling resolves to the stored one; elsewhere it is not there and stays as given.
    expect(storedSpelling(swapped)).toBe(existsSync(swapped) ? folder : swapped);
    expect(storedSpelling(join(base, "missing"))).toBe(join(base, "missing"));
  });
});

describe("runScanPass", () => {
  test("one cycle discovers, measures, and records the volume and when it finished", async () => {
    const adapter = fakeAdapter();
    const result = await fullCycle(adapter);
    expect(result.cycleCompleted).toBe(true);
    const rows = byLabel(present());
    expect([...rows.keys()].sort()).toEqual([
      "$TMP/live-*",
      "$TMP/pytest-*",
      "<home>/.cargo/registry/src",
      "alpha/.claude/worktrees/wt1",
      "alpha/dist",
      "alpha/node_modules",
      "other temp entries",
    ]);
    const deps = rows.get("alpha/node_modules")!;
    expect(deps).toMatchObject({ kind: "dependencies", tool: "npm", scope: "project", repoId: "repo-alpha", layer: "sediment" });
    expect(deps.location).toEqual({ type: "path", path: join(alpha, "node_modules") });
    expect(deps.bytes.basis).toBe("allocated_unshared");
    expect(deps.bytes.private).toBeGreaterThan(0);
    expect(deps.bytes.measuredAt).toBe(new Date(clock).toISOString());
    // Classified from fresh evidence and git's answers (ignored, lockfile tracked): only its fresh content holds it back.
    expect(deps.classification).toMatchObject({ state: "needs_review", reasons: ["recently_active"] });
    // Temp entries are members of one row per pattern, sized as a floor over the measured ones.
    const live = rows.get("$TMP/live-*")!;
    expect(live).toMatchObject({ kind: "temp_dir", tool: "test-harness", ruleId: "S1", layer: "water", scope: "machine", pattern: "$TMP/live-*" });
    expect(live.location).toEqual({ type: "group", root: temp, pattern: "live-*" });
    // Classified from its members after the path rows: both were made a moment ago, so none is eligible yet.
    expect(live.group).toEqual({ members: 2, measuredMembers: 2, eligible: 0, eligibleBytes: 0 });
    expect(live.classification).toMatchObject({ state: "needs_review", reasons: ["recently_active"] });
    expect(live.fix).toBeNull();
    expect(live.bytes.private).toBeGreaterThanOrEqual(2_000);
    expect(live.bytes.basis).toBe("allocated_unshared");
    expect(live.bornAt).not.toBeNull();
    expect(live.lastActivityAt).not.toBeNull();
    expect(rows.get("$TMP/pytest-*")!.group).toEqual({ members: 1, measuredMembers: 1, eligible: 0, eligibleBytes: 0 });
    expect(rows.get("other temp entries")!.group).toEqual({ members: 1, measuredMembers: 1, eligible: null, eligibleBytes: null });
    expect(members().map((member) => member.name)).toEqual(["live-git-1", "live-git-2", "other", "pytest-of-dev"]);
    expect(rows.get("<home>/.cargo/registry/src")).toMatchObject({ kind: "cache", tool: "cargo", ruleId: "S6", scope: "machine" });
    expect(store.readState("volume")).toEqual({ totalBytes: 1_000_000, freeBytes: 250_000 });
    expect(store.readState("pass")).toMatchObject({ completedAt: new Date(clock).toISOString() });
  });

  test("a small budget spreads a cycle over passes and ends where one big pass would", async () => {
    const oneShot = fakeAdapter();
    await fullCycle(oneShot);
    const expected = present().map((row) => [row.resourceId, row.bytes.private, row.group]);
    const expectedMembers = members();
    store.db.exec("DELETE FROM resource; DELETE FROM scan_state; DELETE FROM temp_member; DELETE FROM temp_group; DELETE FROM temp_root;");

    const adapter = fakeAdapter();
    let passes = 0;
    let completed = false;
    while (!completed && passes < 100) {
      // Every clock read costs 400 ms, so a 2 s pass ends after a few steps.
      const ticking = () => (clock += 400);
      const result = await runScanPass({ store, adapter, context: context(), now: ticking, budgetMs: RESOURCE_PASS_BUDGET_MS });
      completed = result.cycleCompleted;
      passes += 1;
    }
    expect(completed).toBe(true);
    expect(passes).toBeGreaterThan(2);
    expect(present().map((row) => [row.resourceId, row.bytes.private, row.group])).toEqual(expected);
    expect(members().map(({ inode: _inode, ...rest }) => rest)).toEqual(expectedMembers.map(({ inode: _inode, ...rest }) => rest));
  });

  test("sizes again only when the top-level time changes or a day has passed", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    adapter.measured.length = 0;
    await fullCycle(adapter);
    expect(adapter.measured).toEqual([]);

    const later = new Date(Date.now() + 60_000);
    utimesSync(join(temp, "live-git-1"), later, later);
    await fullCycle(adapter);
    expect(adapter.measured).toEqual([join(temp, "live-git-1")]);

    adapter.measured.length = 0;
    clock += DAY_MS + 1;
    await fullCycle(adapter);
    expect(adapter.measured.length).toBe(present().filter((row) => row.location.type === "path").length);
  });

  test("sizes again every path item sized at a time after the clock, as a clock set back after running ahead leaves it", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    adapter.measured.length = 0;
    clock += 60_000;
    await fullCycle(adapter);
    expect(adapter.measured).toEqual([]);

    // The clock was an hour ahead, and is set back: every size reads as measured in the future.
    clock -= 60 * 60_000;
    await fullCycle(adapter);
    expect(adapter.measured.length).toBe(present().filter((row) => row.location.type === "path").length);
    expect(adapter.measured.length).toBeGreaterThan(0);
  });

  test("marks an item gone only after a whole cycle missed it, and brings it back when it returns", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    const before = byLabel(present()).get("alpha/dist")!;
    rmSync(join(alpha, "dist"), { recursive: true, force: true });
    clock += 60_000;
    const result = await fullCycle(adapter);
    expect(result.gone).toBe(1);
    expect(byLabel(present()).has("alpha/dist")).toBe(false);
    expect(store.getResource(before.resourceId)!.goneAt).toBe(new Date(clock).toISOString());

    touch(join(alpha, "dist", "a.js"), 1_000);
    clock += 60_000;
    await fullCycle(adapter);
    const back = store.getResource(before.resourceId)!;
    expect(back.goneAt).toBeNull();
    expect(back.firstSeenAt).toBe(before.firstSeenAt);
  });

  test("members a listing missed are gone and kept, their group's counts drop, and a group left empty is gone until one returns", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    const other = byLabel(present()).get("other temp entries")!;
    rmSync(join(temp, "other"), { recursive: true, force: true });
    rmSync(join(temp, "live-git-2"), { recursive: true, force: true });
    clock += 60_000;
    await fullCycle(adapter);
    expect(byLabel(present()).get("$TMP/live-*")!.group).toEqual({ members: 1, measuredMembers: 1, eligible: 0, eligibleBytes: 0 });
    expect(byLabel(present()).has("other temp entries")).toBe(false);
    expect(store.getResource(other.resourceId)!.goneAt).toBe(new Date(clock).toISOString());
    expect(members().filter((member) => member.gone).map((member) => member.name)).toEqual(["live-git-2", "other"]);

    touch(join(temp, "other", "f"), 1_000);
    clock += 60_000;
    await fullCycle(adapter);
    const back = store.getResource(other.resourceId)!;
    expect(back.goneAt).toBeNull();
    expect(back.firstSeenAt).toBe(other.firstSeenAt);
    expect(back.group).toEqual({ members: 1, measuredMembers: 1, eligible: null, eligibleBytes: null });
  });

  test("entries no pattern matches are one row, other temp entries, that is needs_review owner_unknown and offers nothing", async () => {
    await fullCycle(fakeAdapter());
    const other = byLabel(present()).get("other temp entries")!;
    expect(other).toMatchObject({ kind: "temp_dir", tool: "unknown", ruleId: null, pattern: "$TMP/*", layer: "water", fix: null, prevent: null });
    expect(other.location).toEqual({ type: "group", root: temp, pattern: null });
    expect(other.owner).toMatchObject({ sessionId: null, attribution: "none" });
    expect(other.classification.state).toBe("needs_review");
    expect(other.classification.reasons).toEqual(["owner_unknown"]);
    expect(other.classification.fingerprint).toBe(
      groupFingerprint({ ruleId: null, root: temp, pattern: null, state: "needs_review", reasons: ["owner_unknown"] }),
    );
    // A matched group is classified from its members; these were made a moment ago.
    expect(byLabel(present()).get("$TMP/live-*")!.classification.reasons).toEqual(["recently_active"]);
  });

  test("a matched group fails closed, with no count, from its first listing until its members are classified", async () => {
    const adapter = fakeAdapter();
    let first: ResourceRecord | undefined;
    for (let pass = 0; pass < 400 && first === undefined; pass += 1) {
      const result = await runScanPass({ store, adapter, context: context(), now, budgetMs: 0 });
      first = byLabel(present()).get("$TMP/live-*");
      if (first !== undefined) expect(result.phase).not.toBe("classify");
    }
    expect(first!.classification).toMatchObject({
      state: "needs_review",
      reasons: ["unverified"],
      fingerprint: groupFingerprint({ ruleId: "S1", root: temp, pattern: "live-*", state: "needs_review", reasons: ["unverified"] }),
    });
    expect(first!.fix).toBeNull();
    expect(first!.group).toMatchObject({ eligible: null, eligibleBytes: null });
  });

  test("a temp folder of any size is one row per pattern plus other entries, listed once a step and resumed by name across passes", async () => {
    for (let index = 0; index < TEMP_CHUNK + 5; index += 1) mkdirSync(join(temp, `live-bulk-${String(index).padStart(5, "0")}`));
    const adapter = fakeAdapter();
    const phases: string[] = [];
    for (let pass = 0; pass < 500; pass += 1) {
      // A zero budget runs exactly one step a pass, and the temp step one chunk.
      const result = await runScanPass({ store, adapter, context: context(), now, budgetMs: 0 });
      phases.push(result.phase);
      if (result.phase === "measure") break;
    }
    expect(phases.filter((phase) => phase === "temp").length).toBeGreaterThanOrEqual(2);
    const temps = present().filter((row) => row.kind === "temp_dir");
    expect(temps.map((row) => row.label).sort()).toEqual(["$TMP/live-*", "$TMP/pytest-*", "other temp entries"]);
    expect(byLabel(temps).get("$TMP/live-*")!.group!.members).toBe(TEMP_CHUNK + 7);
    expect(members().length).toBe(TEMP_CHUNK + 9);
    expect(members().every((member) => !member.gone)).toBe(true);
  });

  test("a measure keeps what its walk found inside, checkouts and credential names, as counts and never as names", async () => {
    touch(join(alpha, "dist", "vendor", ".git"), 10);
    touch(join(alpha, "dist", ".env.production"), 10);
    mkdirSync(join(temp, "live-git-1", ".git"));
    touch(join(temp, "live-git-2", "keys", "server.pem"), 10);
    // A folder the walk cannot list: what node_modules holds is then not known.
    const locked = join(alpha, "node_modules", "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      await fullCycle(fakeAdapter());
    } finally {
      chmodSync(locked, 0o755);
    }
    const rows = byLabel(present());
    const facts = (label: string) => rows.get(label)!.facts.measure as Record<string, unknown>;
    expect(facts("alpha/dist")).toMatchObject({ git: { atRoot: false, below: 1, bare: 0 }, credentialNames: 1 });
    expect(facts("alpha/.claude/worktrees/wt1")).toMatchObject({ git: { atRoot: true, below: 0, bare: 0 }, credentialNames: 0 });
    expect(facts("alpha/node_modules")).toMatchObject({ unreadableDirs: 1, git: null, credentialNames: null });
    const flags = new Map(
      (store.db.prepare("SELECT name, flags FROM temp_member").all() as Array<{ name: string; flags: number }>).map((row) => [row.name, row.flags]),
    );
    expect(flags.get("live-git-1")).toBe(TEMP_MEMBER_FLAGS.checkoutInside);
    expect(flags.get("live-git-2")).toBe(TEMP_MEMBER_FLAGS.credentialNames);
    expect(flags.get("pytest-of-dev")).toBe(0);
    const stored = JSON.stringify(store.db.prepare("SELECT facts_json FROM resource").all());
    for (const name of [".env.production", "server.pem", "vendor"]) expect(stored).not.toContain(name);
  });

  test("U4d4: a walk that met a folder on another volume keeps the mount as a count, and a temp member reads it as unreadable", async () => {
    // Every walk finds one folder on another device at its top, and lists nothing there.
    const adapter = fakeAdapter();
    const onOtherVolume = (path: string) =>
      walkTree(
        path,
        (dir) =>
          dir === path
            ? [
                {
                  name: "mounted", type: "dir" as const, inode: 7, links: 1, size: 0, allocated: 0, privateBytes: null, mtimeMs: 1_000, ctimeMs: 1_000,
                  uid: process.getuid!(), mode: 0o755, dataless: false, cloneId: null, device: 2, entryCount: null, mountPoint: false,
                },
              ]
            : null,
        Number.MAX_SAFE_INTEGER,
        () => 0,
        null,
        () => false,
        process.getuid!(),
        false,
        { device: 1, entryCount: null, inode: 1, mountPoint: false },
      );
    adapter.measureTree = async (path) => onOtherVolume(path);
    adapter.measureMany = async (items) => items.map((item) => onOtherVolume(item.path));
    await fullCycle(adapter);
    const measure = byLabel(present()).get("alpha/node_modules")!.facts.measure as Record<string, unknown>;
    expect(measure).toMatchObject({ mounts: 1, unreadableDirs: 0, git: null, credentialNames: null });
    const flags = new Map(
      (store.db.prepare("SELECT name, flags FROM temp_member").all() as Array<{ name: string; flags: number }>).map((row) => [row.name, row.flags]),
    );
    expect(flags.get("live-git-1")).toBe(TEMP_MEMBER_FLAGS.unreadable);
  });

  test.skipIf(process.platform !== "darwin" || !existsSync(OSASCRIPT))(
    "U4d fix: on darwin, a stored walk too big for a spawn to carry is finished as unknown, once, and never walked in a loop",
    async () => {
      // node_modules holds 300 folders below two folders named with 200 backslashes each, which JSON writes twice:
      // a walk stopped with them waiting is about 250 KB of JSON, and costs about 750 KB to carry.
      const wide = join(alpha, "node_modules", "\\".repeat(200), "\\".repeat(200), "wide");
      for (let i = 0; i < 300; i += 1) mkdirSync(join(wide, String(i).padStart(4, "0")), { recursive: true });
      const dir = mkdtempSync(join(base, "osascript-"));
      const log = join(dir, "roots");
      const wrapper = join(dir, "osascript");
      // Each spawn's roots are its arguments from the eleventh on.
      writeFileSync(wrapper, `#!/bin/sh\nn=0\nfor a in "$@"; do n=$((n+1)); [ $n -gt 10 ] && printf '%s\\n' "$a" >> ${JSON.stringify(log)}; done\nexec ${OSASCRIPT} "$@"\n`);
      chmodSync(wrapper, 0o755);
      // A spawn stops once it has listed 300 entries. The walk begins where a spawn may hold the default, which the
      // folders' charge fits, and is carried where one may hold 640 KB: a stored walk that outlived the cap it was made under.
      const roomy = createDarwinAdapter({ home, osascript: wrapper, entryCap: 300 });
      const tight = createDarwinAdapter({ home, osascript: wrapper, entryCap: 300, decodeCap: 640 * 1024 });
      const adapter = fakeAdapter();
      const nodeModules = join(alpha, "node_modules");
      const asked: Array<{ pass: number; carried: boolean }> = [];
      let pass = 0;
      adapter.measureTree = (path, options) => roomy.measureTree(path, options);
      adapter.measureMany = async (items, options) => {
        let carried = false;
        for (const item of items) {
          if (item.path !== nodeModules) continue;
          asked.push({ pass, carried: item.resume !== null && item.resume !== undefined });
          carried ||= item.resume !== null && item.resume !== undefined;
        }
        return (carried ? tight : roomy).measureMany(items, options);
      };
      let completed = false;
      for (pass = 0; pass < 200 && !completed; pass += 1) {
        completed = (await runScanPass({ store, adapter, context: context(), now, budgetMs: 60_000 })).cycleCompleted;
      }
      expect(completed).toBe(true);
      const spawned = readFileSync(log, "utf8").trim().split("\n").filter((root) => root === nodeModules);
      // Walked once, stopped with its folders waiting; then finished without a spawn, in the same pass.
      expect(spawned).toHaveLength(1);
      expect(asked).toEqual([{ pass: asked[0]!.pass, carried: false }, { pass: asked[0]!.pass, carried: true }]);
      const row = byLabel(present()).get("alpha/node_modules")!;
      expect(row.bytes.private).toBeNull();
      expect(row.facts.measure).toMatchObject({ git: null, credentialNames: null });
      expect((row.facts.measure as { unreadableDirs: number }).unreadableDirs).toBeGreaterThanOrEqual(300);
      expect(row.classification.state).not.toBe("safe");
    },
  );

  test("a cycle classifies every row from fresh evidence, so a cache whose walk is complete and young is safe", async () => {
    await fullCycle(fakeAdapter());
    const rows = byLabel(present());
    expect(rows.get("<home>/.cargo/registry/src")!.classification).toMatchObject({ state: "safe", reasons: ["refetches_from_registry"] });
    expect(rows.get("<home>/.cargo/registry/src")!.fix).toBe("clean");
    // Git answered for the rest: what holds each back is what it found, never an unanswered question.
    expect(rows.get("alpha/node_modules")!.classification).toMatchObject({ state: "needs_review", reasons: ["recently_active"] });
    expect(rows.get("alpha/dist")!.classification).toMatchObject({ state: "needs_review", reasons: ["recently_active"] });
    // No remote: its commits exist nowhere else.
    expect(rows.get("alpha/.claude/worktrees/wt1")!.classification).toMatchObject({
      state: "needs_review",
      reasons: ["unpushed", "only_copy", "recently_active"],
    });
    // A linked worktree of the registered repository goes through git, never the Trash, and git worktree remove is built on darwin only (U7w2): this cycle is linux's.
    expect(rows.get("alpha/.claude/worktrees/wt1")!.fix).toBeNull();
  });

  test("offers clean on a cache that prunes through its tool only while a binary Seorak trusts is at one of its entry's places (A2)", async () => {
    touch(join(home, ".cache", "uv", "archive-v0", "a"), 2_000);
    await fullCycle(fakeAdapter());
    expect(byLabel(present()).get("<home>/.cache/uv")).toMatchObject({ classification: { state: "safe", reasons: ["refetches_from_registry"] }, fix: null });

    const uv = join(home, ".local", "bin", "uv");
    mkdirSync(dirname(uv), { recursive: true, mode: 0o700 });
    writeFileSync(uv, `#!/bin/sh\ntouch '${join(base, "ran")}'\n`);
    chmodSync(uv, 0o755);
    clock += 60_000;
    await fullCycle(fakeAdapter());
    expect(byLabel(present()).get("<home>/.cache/uv")).toMatchObject({ classification: { state: "safe" }, fix: "clean" });
    // Found, never run.
    expect(existsSync(join(base, "ran"))).toBe(false);
    // Only the places the pass is handed are looked at.
    clock += 60_000;
    await fullCycle(fakeAdapter(), {}, null, () => []);
    expect(byLabel(present()).get("<home>/.cache/uv")!.fix).toBeNull();

    // Others may write it: no longer trusted, so no longer offered.
    chmodSync(uv, 0o757);
    clock += 60_000;
    await fullCycle(fakeAdapter());
    expect(byLabel(present()).get("<home>/.cache/uv")!.fix).toBeNull();
  });

  test("after a quiet month, a dependency folder git ignores, with a tracked lockfile, is safe on a fresh walk", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    const label = "alpha/node_modules";
    const modules = join(alpha, "node_modules");
    const quiet = new Date(clock - 40 * 24 * 60 * 60_000);
    for (const path of [join(modules, "a", "i.js"), join(modules, "a"), modules]) utimesSync(path, quiet, quiet);
    clock = Date.now() + 31 * 24 * 60 * 60_000;
    adapter.snapshot = { takenAtMs: clock, processes: [], cwd: new Map(), text: new Map(), open: new Map() };
    await fullCycle(adapter);
    expect(byLabel(present()).get(label)!.classification).toMatchObject({ state: "safe", reasons: ["restores_from_lockfile"] });
    // The lockfile git tracked is gone from git: the folder can no longer be restored for certain.
    git(alpha, "rm", "-q", "--cached", "package-lock.json");
    clock += 60_000;
    adapter.snapshot = { takenAtMs: clock, processes: [], cwd: new Map(), text: new Map(), open: new Map() };
    await fullCycle(adapter);
    expect(byLabel(present()).get(label)!.classification).toMatchObject({ state: "needs_review", reasons: ["not_reproducible"] });
  });

  test("a Claude Code version its launcher no longer points at is superseded; the one it points at is in use", async () => {
    const versions = join(home, ".local", "share", "claude", "versions");
    touch(join(versions, "2.0.9"), 1_000);
    touch(join(versions, "2.0.14"), 1_000);
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    symlinkSync(join(versions, "2.0.14"), join(home, ".local", "bin", "claude"));
    await fullCycle(fakeAdapter());
    const rows = byLabel(present());
    expect(rows.get("<home>/.local/share/claude/versions/2.0.9")).toMatchObject({ ruleId: "S10", classification: { state: "safe", reasons: ["superseded_version"] } });
    expect(rows.get("<home>/.local/share/claude/versions/2.0.14")!.classification).toMatchObject({ state: "needs_review", reasons: ["in_use"] });
  });

  test("git's answers are kept between cycles for one ledger, and reused while nothing they rest on changed", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    const kept = () => [...gitCacheFor(store).entries].map(([id, entry]) => [id, entry.atMs]);
    const first = kept();
    expect(first.length).toBeGreaterThan(0);
    clock += 10 * 60_000;
    adapter.snapshot = { takenAtMs: clock, processes: [], cwd: new Map(), text: new Map(), open: new Map() };
    await fullCycle(adapter);
    expect(gitCacheFor(store)).toBe(gitCacheFor(store));
    expect(kept()).toEqual(first);
  });

  test("a would-be-safe row whose walk is an hour old is walked again in the same cycle, and what that walk finds decides", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    const cargo = join(home, ".cargo", "registry", "src");
    const label = "<home>/.cargo/registry/src";
    const first = byLabel(present()).get(label)!;
    // A checkout made deep inside does not change the cache's top-level time.
    mkdirSync(join(cargo, "idx", "checkout", ".git"), { recursive: true });

    // Inside the hour the walk is trusted, and not repeated.
    clock += 30 * 60_000;
    adapter.measured.length = 0;
    await fullCycle(adapter);
    expect(adapter.measured).not.toContain(cargo);
    expect(byLabel(present()).get(label)!.classification.state).toBe("safe");

    // Past it the row is due, walked within the cycle, and the new walk finds the checkout.
    clock += 31 * 60_000;
    adapter.measured.length = 0;
    await fullCycle(adapter);
    expect(adapter.measured.filter((path) => path === cargo)).toHaveLength(1);
    const after = byLabel(present()).get(label)!;
    expect(after.bytes.measuredAt).toBe(new Date(clock).toISOString());
    expect(after.bytes.measuredAt).not.toBe(first.bytes.measuredAt);
    expect(after.facts.remeasure).toBeUndefined();
    expect(after.classification).toMatchObject({ state: "protected", reasons: ["source"] });
  });

  test.each([".pgpa\u00df", "kubecon\ufb01g", "a.tf\ufb06ate"])(
    "audit of B1 (22a1bd3b), S2: a cache whose walk, carried from a version 5 store, missed %s is served unverified once upgraded, then holds_credentials",
    async (name) => {
      const adapter = fakeAdapter();
      await fullCycle(adapter);
      const cargo = join(home, ".cargo", "registry", "src");
      const label = "<home>/.cargo/registry/src";
      // A name made deep inside after the walk does not change the cache's top-level time, so the walk is trusted for the
      // hour: the row carries facts that never saw the name, as a version 5 walk carries facts its rule did not see.
      touch(join(cargo, "idx", name), 10);
      clock += 60_000;
      await fullCycle(adapter);
      expect(byLabel(present()).get(label)!.classification).toMatchObject({ state: "safe", reasons: ["refetches_from_registry"] });
      // The file marked version 5 (whose tables are version 6's) and opened again: upgraded in place.
      store.db.exec("PRAGMA user_version = 5");
      store.close();
      const reopened = openResourceStore({ directory: join(base, "seorak") });
      if (!reopened.ok) throw new Error(reopened.reason);
      store = reopened.store;
      expect(reopened.movedAside).toBeNull();
      const id = byLabel(present()).get(label)!.resourceId;
      const served = () => listResources(store, { kinds: ["cache"], limit: 200 }, new Date(clock)).rows.find((row) => row.resourceId === id)!;
      expect(served()).toMatchObject({ state: "needs_review", reasons: ["unverified"], fix: null });
      // The next cycle walks it again before anything else is classified, and the new walk finds the name.
      clock += 60_000;
      adapter.measured.length = 0;
      await fullCycle(adapter);
      expect(adapter.measured.filter((path) => path === cargo)).toHaveLength(1);
      const after = byLabel(present()).get(label)!;
      expect(after.classification).toMatchObject({ state: "needs_review", reasons: ["holds_credentials"] });
      expect(after.facts.measure).toMatchObject({ credentialNames: 1 });
      expect(after.facts.remeasure).toBeUndefined();
      expect(served()).toMatchObject({ state: "needs_review", reasons: ["holds_credentials"] });
    },
  );

  test("a walk with folders too big for an ordinary spawn is measured alone and ends its pass, so two take two passes", async () => {
    const nodeModules = join(alpha, "node_modules");
    const member = join(temp, "live-git-1");
    const { adapter, log } = deferringAdapter(new Set([nodeModules, member]));
    let completed = false;
    for (log.pass = 0; log.pass < 400 && !completed; log.pass += 1) {
      completed = (await runScanPass({ store, adapter, context: context(), now, budgetMs: 60_000 })).cycleCompleted;
    }
    expect(completed).toBe(true);
    const alone = measuredAlone(log.calls);
    expect(alone.map((call) => call.path).sort()).toEqual([member, nodeModules].sort());
    expect(new Set(alone.map((call) => call.pass)).size).toBe(2);
    expect(alone.every((call) => !call.followed)).toBe(true);
    // Both were walked whole in the end.
    expect(byLabel(present()).get("alpha/node_modules")?.bytes.private).toBeGreaterThan(0);
    expect(members().find((row) => row.name === "live-git-1")?.measured).toBe(true);
  });

  test("a flagged row whose walk has folders waiting is walked alone in the classify phase, and that ends the pass", async () => {
    await fullCycle(fakeAdapter());
    const cargo = join(home, ".cargo", "registry", "src");
    clock += 2 * 60 * 60_000;
    const { adapter, log } = deferringAdapter(new Set([cargo]));
    const phases: string[] = [];
    let completed = false;
    for (log.pass = 0; log.pass < 400 && !completed; log.pass += 1) {
      const result = await runScanPass({ store, adapter, context: context(), now, budgetMs: 60_000 });
      phases.push(result.phase);
      completed = result.cycleCompleted;
    }
    expect(completed).toBe(true);
    const alone = measuredAlone(log.calls);
    expect(alone).toHaveLength(1);
    expect(alone[0]!.path).toBe(cargo);
    expect(alone[0]!.followed).toBe(false);
    expect(phases[alone[0]!.pass]).toBe("classify");
    expect(byLabel(present()).get("<home>/.cargo/registry/src")!.classification.state).toBe("safe");
  });

  test("a row flagged for another walk is walked on the next pass, inside that pass's budget", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    const cargo = join(home, ".cargo", "registry", "src");
    clock += 2 * 60 * 60_000;
    adapter.measured.length = 0;
    const passes: Array<{ phase: string; walked: boolean; flagged: boolean }> = [];
    for (let pass = 0; pass < 400; pass += 1) {
      const before = adapter.measured.length;
      // A tight budget: one step a pass, so each stage lands in a pass of its own.
      const result = await runScanPass({ store, adapter, context: context(), now, budgetMs: 0 });
      const row = byLabel(present()).get("<home>/.cargo/registry/src")!;
      passes.push({ phase: result.phase, walked: adapter.measured.slice(before).includes(cargo), flagged: row.facts.remeasure === true });
      if (result.cycleCompleted) break;
    }
    const flaggedAt = passes.findIndex((pass) => pass.flagged);
    expect(flaggedAt).toBeGreaterThanOrEqual(0);
    const walkedAt = passes.findIndex((pass) => pass.walked);
    expect(walkedAt).toBe(flaggedAt + 1);
    expect(passes.at(-1)!.flagged).toBe(false);
    expect(byLabel(present()).get("<home>/.cargo/registry/src")!.classification.state).toBe("safe");
  });

  test("without a process snapshot from this cycle, nothing is safe", async () => {
    const label = "<home>/.cargo/registry/src";
    const withoutSnapshot = async () => {
      for (let pass = 0; pass < 200; pass += 1) {
        const result = await runScanPass({ store, adapter: fakeAdapter(), context: context(), now, budgetMs: 60_000, processes: false });
        if (result.cycleCompleted) return;
      }
      throw new Error("cycle did not complete");
    };
    await withoutSnapshot();
    expect(byLabel(present()).get(label)!.classification).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    // A snapshot an earlier cycle took says nothing about this one.
    await fullCycle(fakeAdapter());
    expect(byLabel(present()).get(label)!.classification.state).toBe("safe");
    clock += 60_000;
    await withoutSnapshot();
    expect(byLabel(present()).get(label)!.classification).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });

  test("a snapshot more than ten minutes old by the time the classify phase reads it is never trusted; a fresh snapshot replaces it and a failed refresh stays unverified", async () => {
    // Failed refresh: stale 11-minute snapshot is discarded and never backs safe.
    const failedAdapter = fakeAdapter();
    let advanced = false;
    for (let pass = 0; pass < 400; pass += 1) {
      const result = await runScanPass({ store, adapter: failedAdapter, context: context(), now, budgetMs: 0 });
      if (!advanced && result.phase === "owners") {
        clock += 11 * 60_000;
        failedAdapter.snapshot = null;
        advanced = true;
      }
      if (result.cycleCompleted) break;
    }
    expect(advanced).toBe(true);
    expect(byLabel(present()).get("<home>/.cargo/registry/src")!.classification).toMatchObject({ state: "needs_review", reasons: ["unverified"] });

    // Successful refresh: classify replaces the stale 11-minute snapshot with a fresh one.
    clock += 60_000;
    const freshAdapter = fakeAdapter();
    let snapshots = 0;
    const originalSnap = freshAdapter.processSnapshot;
    freshAdapter.processSnapshot = async (options) => {
      snapshots += 1;
      return originalSnap(options);
    };
    advanced = false;
    for (let pass = 0; pass < 400; pass += 1) {
      const result = await runScanPass({ store, adapter: freshAdapter, context: context(), now, budgetMs: 0 });
      if (!advanced && result.phase === "owners") {
        clock += 11 * 60_000;
        advanced = true;
      }
      if (result.cycleCompleted) break;
    }
    expect(advanced).toBe(true);
    expect(snapshots).toBe(2);
    expect(byLabel(present()).get("<home>/.cargo/registry/src")!.classification.state).toBe("safe");

    // Refreshed snapshot holding a process inside the path holds the row in_use (proving fresh, not stale, was used).
    clock += 60_000;
    const busyAdapter = fakeAdapter();
    const cargoPath = join(home, ".cargo", "registry", "src");
    advanced = false;
    for (let pass = 0; pass < 400; pass += 1) {
      const result = await runScanPass({ store, adapter: busyAdapter, context: context(), now, budgetMs: 0 });
      if (!advanced && result.phase === "owners") {
        clock += 11 * 60_000;
        busyAdapter.snapshot = {
          takenAtMs: clock,
          processes: [{ pid: 9_100, ppid: 1, uid: process.getuid?.() ?? 501, startedAtMs: clock - 1_000, command: "cargo", rssBytes: 1, shell: false, stdioMcpServer: false }],
          cwd: new Map([[9_100, cargoPath]]),
          text: new Map(),
          open: new Map(),
        };
        advanced = true;
      }
      if (result.cycleCompleted) break;
    }
    expect(byLabel(present()).get("<home>/.cargo/registry/src")!.classification).toMatchObject({
      state: "needs_review",
      reasons: expect.arrayContaining(["in_use"]),
    });
  });

  test("a folder that changes under every walk is walked again once, left unverified, and never walked in a loop", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    const cargo = join(home, ".cargo", "registry", "src");
    const measureMany = adapter.measureMany.bind(adapter);
    let stamp = Date.parse("2026-12-06T13:00:00.000Z");
    adapter.measureMany = async (items, options) => {
      const answer = await measureMany(items, options);
      // Something writes at the top while the walk runs.
      if (items.some((item) => item.path === cargo)) utimesSync(cargo, new Date((stamp += 60_000)), new Date(stamp));
      return answer;
    };
    clock += 2 * 60 * 60_000;
    adapter.measured.length = 0;
    await fullCycle(adapter);
    expect(adapter.measured.filter((path) => path === cargo)).toHaveLength(1);
    const row = byLabel(present()).get("<home>/.cargo/registry/src")!;
    expect(row.classification).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    expect(row.facts.remeasure).toBeUndefined();
  });

  test("a row still flagged when a cycle ends is walked by the next cycle's measure phase", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    const cargo = join(home, ".cargo", "registry", "src");
    const row = byLabel(present()).get("<home>/.cargo/registry/src")!;
    store.upsertResource({ ...row, facts: { ...row.facts, remeasure: true } });
    clock += 60_000;
    adapter.measured.length = 0;
    const walkedIn: string[] = [];
    let phase = "repos";
    for (let pass = 0; pass < 400; pass += 1) {
      const before = adapter.measured.length;
      const result = await runScanPass({ store, adapter, context: context(), now, budgetMs: 0 });
      if (adapter.measured.slice(before).includes(cargo)) walkedIn.push(phase);
      phase = result.phase;
      if (result.cycleCompleted) break;
    }
    // A zero budget reads one folder a pass, so the walk may resume across passes: all of it in the measure phase.
    expect(walkedIn.length).toBeGreaterThan(0);
    expect(new Set(walkedIn)).toEqual(new Set(["measure"]));
    expect(byLabel(present()).get("<home>/.cargo/registry/src")!.facts.remeasure).toBeUndefined();
  });

  test("the keep list in the Seorak folder protects what it names, and one that cannot be parsed leaves rows unverified", async () => {
    const cargo = join(home, ".cargo", "registry", "src");
    writeFileSync(join(base, "seorak", "keep.json"), JSON.stringify({ version: 1, paths: [cargo] }));
    await fullCycle(fakeAdapter());
    expect(byLabel(present()).get("<home>/.cargo/registry/src")!.classification).toMatchObject({ state: "protected", reasons: ["keep_list"] });
    writeFileSync(join(base, "seorak", "keep.json"), "{");
    clock += 60_000;
    await fullCycle(fakeAdapter());
    expect(byLabel(present()).get("<home>/.cargo/registry/src")!.classification).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });

  test("a kept file deep inside a row that would be safe keeps the row from ever being offered", async () => {
    const cargo = join(home, ".cargo", "registry", "src");
    const label = "<home>/.cargo/registry/src";
    const kept = join(cargo, "idx", "deep", "er", "keep-me.rs");
    touch(kept, 2_000);
    writeFileSync(join(base, "seorak", "keep.json"), JSON.stringify({ version: 1, paths: [kept] }));
    const adapter = fakeAdapter();
    for (const step of [0, 30 * 60_000, 31 * 60_000]) {
      clock += step;
      await fullCycle(adapter);
      const row = byLabel(present()).get(label)!;
      expect(row.classification, String(step)).toMatchObject({ state: "protected", reasons: ["keep_list"] });
      // Protected on its old walk too, so another walk could never make it safe: it is not due for one.
      expect(row.facts.remeasure, String(step)).toBeUndefined();
    }
  });

  test("members are sized once, matched groups before other entries, at most a batch a spawn", async () => {
    for (let index = 0; index < MEMBER_MEASURE_BATCH + 3; index += 1) mkdirSync(join(temp, `live-bulk-${String(index).padStart(4, "0")}`));
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    const sized = adapter.measured.filter((path) => path.startsWith(temp + "/"));
    expect(sized.length).toBe(MEMBER_MEASURE_BATCH + 3 + 4);
    expect(new Set(sized).size).toBe(sized.length);
    expect(sized.at(-1)).toBe(join(temp, "other"));
    expect(Math.max(...adapter.batches)).toBeLessThanOrEqual(MEMBER_MEASURE_BATCH);
    expect(adapter.batches).toContain(MEMBER_MEASURE_BATCH);
    expect(members().every((member) => member.measured)).toBe(true);

    adapter.measured.length = 0;
    clock += 60_000;
    await fullCycle(adapter);
    expect(adapter.measured.filter((path) => path.startsWith(temp + "/"))).toEqual([]);
  });

  test("a member replaced under the same name is born again and sized again", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    const before = members().find((member) => member.name === "live-git-1")!;
    replaceHeld(join(temp, "live-git-1"), "g", 5_000);
    adapter.measured.length = 0;
    clock += 60_000;
    await fullCycle(adapter);
    const after = members().find((member) => member.name === "live-git-1")!;
    expect(after.inode).not.toBe(before.inode);
    expect(after.gone).toBe(false);
    expect(adapter.measured).toContain(join(temp, "live-git-1"));
  });

  test("a member removed or replaced after the listing is not sized as what was listed", async () => {
    const adapter = fakeAdapter();
    for (let pass = 0; pass < 500; pass += 1) {
      const result = await runScanPass({ store, adapter, context: context(), now, budgetMs: 0 });
      if (result.phase === "measure") break;
    }
    // Listed and swept; nothing sized yet.
    expect(members().some((member) => member.measured)).toBe(false);
    rmSync(join(temp, "live-git-1"), { recursive: true, force: true });
    replaceHeld(join(temp, "pytest-of-dev"), "g", 9_000);
    await fullCycle(adapter);
    expect(adapter.measured).not.toContain(join(temp, "live-git-1"));
    expect(adapter.measured).not.toContain(join(temp, "pytest-of-dev"));
    expect(members().find((member) => member.name === "live-git-1")!.gone).toBe(true);
    const groups = byLabel(present());
    expect(groups.get("$TMP/live-*")!.group).toEqual({ members: 1, measuredMembers: 1, eligible: 0, eligibleBytes: 0 });
    // Read as unmeasurable, not as the old entry's size, until the next listing records the new one.
    expect(groups.get("$TMP/pytest-*")!.group).toEqual({ members: 1, measuredMembers: 0, eligible: null, eligibleBytes: null });
    expect(groups.get("$TMP/pytest-*")!.classification).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    expect(groups.get("$TMP/pytest-*")!.bytes.private).toBeNull();

    clock += 60_000;
    await fullCycle(adapter);
    expect(adapter.measured).toContain(join(temp, "pytest-of-dev"));
    expect(byLabel(present()).get("$TMP/pytest-*")!.group).toEqual({ members: 1, measuredMembers: 1, eligible: 0, eligibleBytes: 0 });
  });

  test("a repository git cannot read this cycle keeps its rows", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    clock += 60_000;
    const failing = { listWorktrees: async () => null, ignoredDirectories: async () => null };
    await fullCycle(adapter, { git: failing });
    expect(byLabel(present()).has("alpha/node_modules")).toBe(true);
    // Why is not known, so no old git is blamed.
    expect(store.readState("pass")).toMatchObject({ oldGitRepoIds: [] });
  });

  test("a cycle keeps which repositories it skipped because git is too old, until one reads them", async () => {
    const adapter = fakeAdapter();
    const old = { listWorktrees: async () => null, ignoredDirectories: async () => null, refusesAttrSource: async () => true };
    await fullCycle(adapter, { git: old });
    expect(store.readState("pass")).toMatchObject({ oldGitRepoIds: ["repo-alpha"] });
    clock += 60_000;
    await fullCycle(adapter);
    expect(store.readState("pass")).toMatchObject({ oldGitRepoIds: [] });
  });

  test("a recreated folder at the same path is a new item: measured again and born again", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    const old = byLabel(present()).get("alpha/dist")!;
    // Hold the removed folder open while it is recreated. Linux reuses a freed
    // inode at once (CI saw the same number come back), so without this the
    // recreated folder could carry the old inode and the test would prove
    // nothing. An open descriptor keeps the old inode allocated on both
    // platforms, so the new folder must get a different one.
    const held = openSync(join(alpha, "dist"), "r");
    try {
      rmSync(join(alpha, "dist"), { recursive: true, force: true });
      touch(join(alpha, "dist", "b.js"), 9_000);
    } finally {
      closeSync(held);
    }
    // Same top-level time as before: only the new inode says it is a new item.
    const pinned = new Date(old.bytes.topMtimeMs!);
    utimesSync(join(alpha, "dist"), pinned, pinned);
    adapter.measured.length = 0;
    clock += 60_000;
    await fullCycle(adapter);
    const fresh = store.getResource(old.resourceId)!;
    expect(adapter.measured).toContain(join(alpha, "dist"));
    expect(fresh.inode).not.toBe(old.inode);
    expect(fresh.bytes.private).toBeGreaterThan(old.bytes.private!);
  });

  test("records dev servers, headless Chrome, stdio MCP servers and their ports, and lets them go when they stop", async () => {
    const adapter = fakeAdapter();
    const started = clock - 3_600_000;
    const row = (pid: number, ppid: number, command: string, extra: Partial<ProcessSnapshot["processes"][number]> = {}) => ({
      pid,
      ppid,
      uid: process.getuid?.() ?? 501,
      startedAtMs: started,
      command,
      rssBytes: 50_000_000,
      shell: false,
      stdioMcpServer: false,
      ...extra,
    });
    adapter.snapshot = {
      takenAtMs: clock,
      processes: [
        row(10, 1, "claude"), // a session host: a session, not a resource
        row(11, 10, "node:mcp-server-fetch", { stdioMcpServer: true }),
        row(12, 10, "zsh", { shell: true }),
        row(13, 12, "node:vite"),
        row(14, 1, "chrome:headless"),
        row(15, 14, "chrome:headless"),
        row(16, 1, "node"),
      ],
      cwd: new Map([
        [10, alpha],
        [12, alpha],
        [13, join(alpha, "web")],
        [16, "/elsewhere"],
      ]),
      text: new Map(),
      open: new Map(),
    };
    adapter.ports = [{ pid: 13, port: 5173, address: "127.0.0.1" }];
    const sessions = fakeSessions([{ sessionId: "session-1", pid: 10, startedAtMs: started }], [view("session-1", clock - 60_000)]);
    await fullCycle(adapter, {}, sessions);
    expect(sessions.closed).toBeGreaterThan(0);
    const loads = present().filter((r) => r.location.type === "process" || r.location.type === "port");
    expect(loads.map((r) => [r.kind, r.tool, r.label]).sort()).toEqual(
      [
        ["mcp_server", "unknown", "node:mcp-server-fetch MCP server"],
        ["port", "unknown", ":5173 node:vite"],
        ["process", "chrome", "chrome:headless"],
        ["process", "unknown", "node:vite in alpha"],
      ].sort(),
    );
    const mcp = loads.find((r) => r.kind === "mcp_server")!;
    expect(mcp.owner).toMatchObject({ sessionId: "session-1", agent: "claude-code", attribution: "lineage", state: "live" });
    expect(loads.find((r) => r.kind === "process" && r.tool === "chrome")!.owner).toMatchObject({ sessionId: null, attribution: "none", state: "unknown" });
    expect(mcp.bytes).toMatchObject({ basis: "rss", private: 50_000_000 });
    const vite = loads.find((r) => r.label === "node:vite in alpha")!;
    expect(vite).toMatchObject({ scope: "project", repoId: "repo-alpha", layer: null });
    expect(vite.owner).toMatchObject({ sessionId: "session-1", attribution: "lineage", state: "live" });
    expect(vite.location).toEqual({ type: "process", pid: 13, startedAtMs: started });

    adapter.snapshot = { takenAtMs: clock, processes: [], cwd: new Map(), text: new Map(), open: new Map() };
    adapter.ports = [];
    clock += 60_000;
    await fullCycle(adapter);
    expect(present().filter((r) => r.location.type === "process" || r.location.type === "port")).toEqual([]);
  });

  test("a worktree a Claude Code session started in is recorded as that session's, and its state follows the session", async () => {
    const worktree = join(alpha, ".claude", "worktrees", "wt1");
    const id = "22222222-aaaa-4bbb-8ccc-000000000001";
    touch(join(home, ".claude", "projects", claudeProjectFolderName(worktree), `${id}.jsonl`), 10);
    const sessions = fakeSessions([], [view(id, clock - 3_600_000, clock - 1_800_000)]);
    const adapter = fakeAdapter();
    await fullCycle(adapter, {}, sessions);
    const row = () => byLabel(present()).get("alpha/.claude/worktrees/wt1")!;
    expect(row().owner).toMatchObject({ sessionId: id, agent: "claude-code", attribution: "recorded", state: "ended" });
    // The transcript folder is the session's own record too.
    const transcripts = present().find((r) => r.kind === "agent_data" && r.location.type === "path" && r.location.path.endsWith(claudeProjectFolderName(worktree)))!;
    expect(transcripts.owner).toMatchObject({ sessionId: id, attribution: "recorded" });
    // Classified on the end the history recorded, half an hour ago: still inside its grace period, not an unknown end.
    expect(transcripts.classification).toMatchObject({ state: "needs_review", reasons: ["only_copy", "recently_active"] });
    expect(row().classification.reasons).toContain("recently_active");

    sessions.views.set(id, view(id, clock + 60_000 - 1_000));
    clock += 60_000;
    await fullCycle(adapter, {}, sessions);
    expect(row().owner).toMatchObject({ sessionId: id, attribution: "recorded", state: "live" });
  });

  test("a session's process in a temp folder is that session's; the folder stays a member of its pattern's group", async () => {
    const adapter = fakeAdapter();
    const started = clock - 600_000;
    const proc = (pid: number, ppid: number, command: string) => ({
      pid,
      ppid,
      uid: process.getuid?.() ?? 501,
      startedAtMs: started,
      command,
      rssBytes: 1,
      shell: false,
      stdioMcpServer: false,
    });
    adapter.snapshot = {
      takenAtMs: clock,
      processes: [proc(10, 1, "codex"), proc(13, 10, "node:pytest")],
      cwd: new Map([[13, join(temp, "live-git-1", "case")]]),
      text: new Map(),
      open: new Map(),
    };
    const sessions = fakeSessions([{ sessionId: "s-codex", pid: 10, startedAtMs: started }], [{ ...view("s-codex", clock - 600_000), agent: "codex" }]);
    await fullCycle(adapter, {}, sessions);
    // The process is the session's; the temp folder it works in is a member, and a group has no one session.
    const worker = present().find((row) => row.kind === "process")!;
    expect(worker).toMatchObject({ label: "node:pytest in $TMP" });
    expect(worker.owner).toMatchObject({ sessionId: "s-codex", agent: "codex", attribution: "lineage", state: "live" });
    expect(byLabel(present()).get("$TMP/live-*")!.owner).toMatchObject({ sessionId: null, attribution: "pattern", state: "unknown" });
    expect(byLabel(present()).get("other temp entries")!.owner).toMatchObject({ sessionId: null, attribution: "none", state: "unknown" });

    adapter.snapshot = { takenAtMs: clock, processes: [], cwd: new Map(), text: new Map(), open: new Map() };
    clock += 60_000;
    await fullCycle(adapter, {}, sessions);
    expect(store.getResource(worker.resourceId)!.goneAt).not.toBeNull();
  });

  test("an item born while exactly one heavy command ran is correlated with it and its project", async (ctx) => {
    clock = Date.now() + 60_000;
    const adapter = fakeAdapter();
    // Temp entries are group members, never one owner's; a path row is.
    const born = adapter.birthTimeMs(join(alpha, "dist"));
    if (born === null) ctx.skip(); // No birth times on this filesystem.
    const sessions = fakeSessions([], []);
    sessions.runs = [
      {
        commandRunId: "run-1",
        command: "node:vitest",
        repoId: "r".repeat(64),
        repoLabel: "alpha",
        sessionId: null,
        agent: null,
        startedAtMs: born! - 60_000,
        endedAtMs: born! + 60_000,
      },
    ];
    await fullCycle(adapter, {}, sessions);
    const row = byLabel(present()).get("alpha/dist")!;
    expect(row.owner).toEqual({ sessionId: null, agent: null, attribution: "correlated", state: "unknown", command: "node:vitest" });
    expect(row.facts.correlated).toEqual({ repoId: "r".repeat(64), repoLabel: "alpha" });
    // A group row is many items, so no one command owns it, however its members were born.
    expect(byLabel(present()).get("$TMP/live-*")!.owner.attribution).toBe("pattern");
  });

  test("a process snapshot that fails keeps the process rows it had", async () => {
    const adapter = fakeAdapter();
    adapter.snapshot = {
      takenAtMs: clock,
      processes: [{ pid: 14, ppid: 1, uid: process.getuid?.() ?? 501, startedAtMs: clock, command: "chrome:headless", rssBytes: 1, shell: false, stdioMcpServer: false }],
      cwd: new Map(),
      text: new Map(),
      open: new Map(),
    };
    await fullCycle(adapter);
    adapter.snapshot = null;
    clock += 60_000;
    await fullCycle(adapter);
    expect(present().filter((r) => r.kind === "process")).toHaveLength(1);
  });

  test("processes: false skips the snapshot and keeps the process rows it had", async () => {
    const adapter = fakeAdapter();
    adapter.snapshot = {
      takenAtMs: clock,
      processes: [{ pid: 14, ppid: 1, uid: process.getuid?.() ?? 501, startedAtMs: clock, command: "chrome:headless", rssBytes: 1, shell: false, stdioMcpServer: false }],
      cwd: new Map(),
      text: new Map(),
      open: new Map(),
    };
    await fullCycle(adapter);
    let snapshots = 0;
    adapter.processSnapshot = async () => {
      snapshots += 1;
      return null;
    };
    clock += 60_000;
    let completed = false;
    for (let pass = 0; pass < 50 && !completed; pass += 1) {
      completed = (await runScanPass({ store, adapter, context: context(), now, budgetMs: 60_000, processes: false })).cycleCompleted;
    }
    expect(completed).toBe(true);
    expect(snapshots).toBe(0);
    expect(present().filter((r) => r.kind === "process")).toHaveLength(1);
  });

  describe("U-B1 part 2: the processes phase reads the hosts of the table ps reads, exactly", () => {
    const uid = process.getuid?.() ?? 501;
    const pidOf = (record: ResourceRecord) => (record.location.type === "process" ? record.location.pid : null);
    const loads = () => present().filter((record) => record.location.type === "process");
    /** Sessions whose recorded hosts are not running, newest first, more than the old 1,000 cap. */
    const filler = (count: number): CapacitySessionHostBinding[] =>
      Array.from({ length: count }, (_, index) => ({ sessionId: `s-filler-${String(index).padStart(4, "0")}`, pid: 50_000 + index, startedAtMs: clock - DAY_MS }));

    /**
     * A stand-in whose snapshot is the linux adapter's own over a fake /proc,
     * with the ps table parsed by the real parser: the stdio MCP marks are made
     * as a real snapshot makes them, from the hosts the scanner answers.
     */
    function psAdapter(lines: Array<{ pid: number; ppid: number; elapsed: string; args: string; cwd?: string }>): FakeAdapter {
      const adapter = fakeAdapter();
      const proc = join(base, "proc");
      for (const line of lines) {
        mkdirSync(join(proc, String(line.pid), "fd"), { recursive: true });
        writeFileSync(join(proc, String(line.pid), "status"), `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
        if (line.cwd !== undefined) symlinkSync(line.cwd, join(proc, String(line.pid), "cwd"));
      }
      const stdout = lines.map((line) => `${line.pid} ${line.ppid} ${uid} 1000 ${line.elapsed} ${line.args}`).join("\n");
      const linux = createLinuxAdapter({
        procRoot: proc,
        uid,
        now,
        readTable: async (_timeoutMs, nowMs, _pids, hosts) => parsePsTable(stdout, new Map(), nowMs, hosts),
      });
      adapter.processSnapshot = (options) => linux.processSnapshot(options);
      return adapter;
    }

    test("a live host past the newest 1,000 bindings reads live: its stdio MCP child is marked, it is no resource itself, and its lineage holds", async () => {
      const adapter = psAdapter([
        { pid: 10, ppid: 1, elapsed: "01:00:00", args: "/usr/local/bin/claude --output-format stream-json", cwd: alpha },
        { pid: 11, ppid: 10, elapsed: "05:00", args: "node /x/node_modules/.bin/mcp-server-fetch" },
        { pid: 12, ppid: 10, elapsed: "05:00", args: "/bin/zsh -c npm run dev", cwd: alpha },
        { pid: 13, ppid: 12, elapsed: "05:00", args: "node /x/vite.js", cwd: join(alpha, "web") },
      ]);
      const sessions = fakeSessions(
        [...filler(1_000), { sessionId: "s-host", pid: 10, startedAtMs: clock - 3_600_000 }],
        // It last acted two hours ago: only its running host makes it live.
        [view("s-host", clock - 2 * 3_600_000)],
      );
      await fullCycle(adapter, {}, sessions);
      expect(loads().map((record) => [record.kind, pidOf(record)]).sort()).toEqual([
        ["mcp_server", 11],
        ["process", 13],
      ]);
      for (const record of loads()) {
        expect(record.owner, record.label).toMatchObject({ sessionId: "s-host", agent: "claude-code", attribution: "lineage", state: "live" });
      }
    });

    test("a reused pid makes no stranger a host: the MCP-shaped child of the process now holding it is not marked", async () => {
      const adapter = psAdapter([
        // pid 10 was s-old's host five days ago; a stranger started there an hour ago.
        { pid: 10, ppid: 1, elapsed: "01:00:00", args: "node /x/stranger.js", cwd: "/elsewhere" },
        { pid: 11, ppid: 10, elapsed: "05:00", args: "node /x/node_modules/.bin/mcp-server-fetch" },
      ]);
      const sessions = fakeSessions([{ sessionId: "s-old", pid: 10, startedAtMs: clock - 5 * DAY_MS }], [view("s-old", clock - 5 * DAY_MS)]);
      await fullCycle(adapter, {}, sessions);
      expect(loads()).toEqual([]);
    });

    test("bound keeps its meaning: a session whose host exited, and one past the newest 1,000 whose pid a stranger now holds, both read ended", async () => {
      git(alpha, "worktree", "add", "-q", join(alpha, ".claude", "worktrees", "wt2"), "-b", "wt2");
      const exited = "33333333-aaaa-4bbb-8ccc-000000000001";
      const far = "33333333-aaaa-4bbb-8ccc-000000000002";
      for (const [worktree, id] of [
        ["wt1", exited],
        ["wt2", far],
      ] as const) {
        touch(join(home, ".claude", "projects", claudeProjectFolderName(join(alpha, ".claude", "worktrees", worktree)), `${id}.jsonl`), 10);
      }
      const adapter = psAdapter([{ pid: 20, ppid: 1, elapsed: "01:00:00", args: "node /x/stranger.js", cwd: "/elsewhere" }]);
      const sessions = fakeSessions(
        [{ sessionId: exited, pid: 77, startedAtMs: clock - DAY_MS }, ...filler(1_000), { sessionId: far, pid: 20, startedAtMs: clock - 5 * DAY_MS }],
        // Neither recorded an end, and both last acted a day ago.
        [view(exited, clock - DAY_MS), view(far, clock - DAY_MS)],
      );
      await fullCycle(adapter, {}, sessions);
      const rows = byLabel(present());
      expect(rows.get("alpha/.claude/worktrees/wt1")!.owner).toMatchObject({ sessionId: exited, attribution: "recorded", state: "ended" });
      expect(rows.get("alpha/.claude/worktrees/wt2")!.owner).toMatchObject({ sessionId: far, attribution: "recorded", state: "ended" });
    });

    test("a host a /clear left two sessions on is its newest session's, whatever order the exact read answers in", async () => {
      const adapter = psAdapter([
        { pid: 10, ppid: 1, elapsed: "01:00:00", args: "/usr/local/bin/claude", cwd: "/elsewhere" },
        { pid: 11, ppid: 10, elapsed: "05:00", args: "node /x/node_modules/.bin/mcp-server-fetch" },
      ]);
      const sessions = fakeSessions(
        [
          { sessionId: "s-new", pid: 10, startedAtMs: clock - 3_600_000 },
          { sessionId: "s-cleared", pid: 10, startedAtMs: clock - 3_600_000 },
        ],
        [view("s-new", clock - 60_000), view("s-cleared", clock - 3_000_000, clock - 2_000_000)],
      );
      // The exact read has no order of its own: here it answers the oldest session first.
      sessions.hostBindingsFor = (pids) => {
        sessions.boundFor.push([...pids]);
        return [...sessions.bindings].reverse().filter((binding) => pids.includes(binding.pid));
      };
      await fullCycle(adapter, {}, sessions);
      expect(loads().map((record) => [record.kind, pidOf(record)])).toEqual([["mcp_server", 11]]);
      expect(loads()[0]!.owner).toMatchObject({ sessionId: "s-new", attribution: "lineage", state: "live" });
    });

    test("when hostBindingsFor returns null (past its cap, even with readFailed false), processes fails closed with no hosts", async () => {
      const adapter = psAdapter([
        { pid: 10, ppid: 1, elapsed: "01:00:00", args: "/usr/local/bin/claude", cwd: "/elsewhere" },
        { pid: 11, ppid: 10, elapsed: "05:00", args: "node /x/node_modules/.bin/mcp-server-fetch" },
        { pid: 20, ppid: 1, elapsed: "01:00:00", args: "/usr/local/bin/claude", cwd: "/elsewhere" },
        { pid: 21, ppid: 20, elapsed: "05:00", args: "node /x/context7-mcp" },
      ]);
      const sid = "33333333-aaaa-4bbb-8ccc-000000000010";
      touch(join(home, ".claude", "projects", claudeProjectFolderName(join(alpha, ".claude", "worktrees", "wt1")), `${sid}.jsonl`), 10);
      const sessions = fakeSessions(
        [{ sessionId: sid, pid: 10, startedAtMs: clock - 3_600_000 }, ...filler(999), { sessionId: "s-far", pid: 20, startedAtMs: clock - 3_600_000 }],
        [view(sid, clock - 2 * 3_600_000), view("s-far", clock - 2 * 3_600_000)],
      );
      // First establish wt1's owner as live from its running host.
      await fullCycle(adapter, {}, sessions);
      const wt1Before = byLabel(present()).get("alpha/.claude/worktrees/wt1")!;
      expect(wt1Before.owner).toMatchObject({ sessionId: sid, state: "live" });

      // Now hostBindingsFor returns null cleanly (as on HOST_BINDINGS_FOR_MAX overflow, readFailed false).
      sessions.hostBindingsFor = (pids) => {
        sessions.boundFor.push([...pids]);
        return null;
      };
      clock += 60_000;
      await fullCycle(adapter, {}, sessions);
      // Fails closed: no capped fallback claims MCP children, and cycle.hosts is null so the live owner stays live.
      expect(loads()).toEqual([]);
      expect(sessions.boundFor).toContainEqual([10, 11, 20, 21]);
      const wt1After = byLabel(present()).get("alpha/.claude/worktrees/wt1")!;
      expect(wt1After.owner).toMatchObject({ sessionId: sid, state: "live" });
      expect(wt1After.classification).toMatchObject({ state: "needs_review", reasons: expect.arrayContaining(["in_use"]) });
    });
  });

  describe("a temp group is classified from its members (decision 4, group rows)", () => {
    const group = (label: string) => byLabel(present()).get(label)!;
    const emptySnapshot = (): ProcessSnapshot => ({ takenAtMs: clock, processes: [], cwd: new Map(), text: new Map(), open: new Map() });
    /** Move the clock past the temp quiet window for everything the fixture has made so far. */
    const pastTheWindow = () => {
      clock = Date.now() + 3 * DAY_MS;
    };
    /** One step a pass until `changed` holds for the group; the row as that step left it. */
    async function stepUntil(adapter: PlatformAdapter, id: string, changed: (row: ResourceRecord) => boolean, over: Partial<DiscoveryContext> = {}) {
      for (let pass = 0; pass < 400; pass += 1) {
        const result = await runScanPass({ store, adapter, context: context(over), now, budgetMs: 0 });
        const row = store.getResource(id)!;
        if (changed(row)) return { row, phase: result.phase };
      }
      throw new Error("the change never came");
    }

    test("quiet members measured whole make it safe with their count and bytes, offered clean, under the group's fingerprint", async () => {
      const adapter = fakeAdapter();
      pastTheWindow();
      await fullCycle(adapter);
      const live = group("$TMP/live-*");
      expect(live.classification).toEqual({
        state: "safe",
        reasons: ["unreferenced_temp"],
        checkedAt: new Date(clock).toISOString(),
        fingerprint: groupFingerprint({ ruleId: "S1", root: temp, pattern: "live-*", state: "safe", reasons: ["unreferenced_temp"] }),
      });
      expect(live.fix).toBe("clean");
      expect(live.prevent).toBeNull();
      expect(live.bytes.private).toBeGreaterThanOrEqual(2_000);
      expect(live.group).toEqual({ members: 2, measuredMembers: 2, eligible: 2, eligibleBytes: live.bytes.private });
      expect(group("$TMP/pytest-*")).toMatchObject({ classification: { state: "safe" }, group: { members: 1, eligible: 1 } });
      // The other entries are never offered, however old.
      expect(group("other temp entries")).toMatchObject({
        classification: { state: "needs_review", reasons: ["owner_unknown"] },
        fix: null,
        group: { members: 1, measuredMembers: 1, eligible: null, eligibleBytes: null },
      });
      // The footprint counts what is eligible as safe, and the read layer serves the count while the answer is young.
      const totals = () => buildFootprint(store, { now: new Date(clock) }).machine.layers.find((layer) => layer.kind === "temp_dir" && layer.tool === "test-harness")!.totals;
      const pytest = group("$TMP/pytest-*").bytes.private!;
      expect(totals()).toMatchObject({ safeBytes: live.bytes.private! + pytest, needsReviewBytes: 0, items: 3, unmeasuredItems: 0 });
      const served = (at: number) => listResources(store, {}, new Date(at)).rows.find((row) => row.resourceId === live.resourceId)!;
      expect(served(clock + SAFE_MAX_AGE_MS - 1)).toMatchObject({ state: "safe", fix: "clean", group: { eligible: 2, eligibleBytes: live.bytes.private } });
      // Past the bound a stored safe is served needs_review with unverified, and no number beside it.
      expect(served(clock + SAFE_MAX_AGE_MS)).toMatchObject({ state: "needs_review", reasons: ["unverified"], fix: null });
      expect(served(clock + SAFE_MAX_AGE_MS).group).toEqual({ members: 2, measuredMembers: 2, eligible: null, eligibleBytes: null });
    });

    /** Steps until the next is a classify step. */
    async function untilClassify(adapter: PlatformAdapter, over: Partial<DiscoveryContext>) {
      // The clock stands still in these tests, so a pass with no time is one step.
      for (let pass = 0; pass < 2_000; pass += 1) {
        if ((await runScanPass({ store, adapter, context: context(over), now, budgetMs: 0 })).phase === "classify") return;
      }
      throw new Error("no classify phase");
    }
    /** Classify steps with no time at all until the cycle ends: what each counted, and the group cursor after it. */
    async function classifyWithNoTime(adapter: PlatformAdapter, over: Partial<DiscoveryContext>) {
      const counted = vi.spyOn(store, "tempGroupEligibility");
      const steps: Array<{ counted: string[]; groupAfter: string | null }> = [];
      try {
        for (let pass = 0; pass < 400; pass += 1) {
          const before = counted.mock.calls.length;
          const result = await runScanPass({ store, adapter, context: context(over), now, budgetMs: 0 });
          const cycle = store.readState("cycle") as { groupAfter?: string | null } | null;
          steps.push({ counted: counted.mock.calls.slice(before).map((call) => call[0]), groupAfter: cycle?.groupAfter ?? null });
          if (result.cycleCompleted) return steps;
        }
      } finally {
        counted.mockRestore();
      }
      throw new Error("the cycle never ended");
    }
    const LEARNED = ["gqa-*", "gqb-*", "gqc-*"];

    test("U6b3a N7: a roll-up between classifications carries the count and its bytes as they were counted", async () => {
      const adapter = fakeAdapter();
      pastTheWindow();
      await fullCycle(adapter);
      const counted = group("$TMP/live-*").group!;
      expect(counted).toMatchObject({ members: 2, measuredMembers: 2, eligible: 2 });
      expect(counted.eligibleBytes).toBeGreaterThan(counted.eligible!);
      // A new member, listed and walked: each walk's batch is rolled up in its transaction, before any classify step.
      touch(join(temp, "live-git-3", "f"), 1_000);
      clock += 60_000;
      const { row, phase } = await stepUntil(adapter, group("$TMP/live-*").resourceId, (now) => now.group!.measuredMembers === 3);
      expect(phase).not.toBe("finish");
      expect(row.group).toEqual({ members: 3, measuredMembers: 3, eligible: 2, eligibleBytes: counted.eligibleBytes });
    });

    test("U6b3a B3: groups are counted from a cursor in the cycle state, the first of a step always and the rest while it has time", async () => {
      const adapter = fakeAdapter();
      for (const pattern of LEARNED) touch(join(temp, `${pattern.slice(0, 3)}-1`, "f"), 1_000);
      pastTheWindow();
      const over = { learnedTempPatterns: LEARNED };
      await untilClassify(adapter, over);
      const steps = await classifyWithNoTime(adapter, over);
      const groups = present().filter((row) => row.location.type === "group");
      const ids = groups.map((row) => row.resourceId).sort();
      const countable = groups.filter((row) => (row.location as { pattern: string | null }).pattern !== null).map((row) => row.resourceId).sort();
      expect(countable.length).toBe(5);
      // One group a step, each counted once, in the cursor's order, and the cursor names each in turn.
      expect(Math.max(...steps.map((step) => step.counted.length))).toBe(1);
      expect(steps.flatMap((step) => step.counted)).toEqual(countable);
      expect([...new Set(steps.flatMap((step) => (step.groupAfter === null ? [] : [step.groupAfter])))]).toEqual(ids);
      for (const id of countable) expect(store.getResource(id)!.classification.state).toBe("safe");
      // With time to spare, a step counts them all, and a new cycle starts the cursor over.
      clock += 60_000;
      const counted = vi.spyOn(store, "tempGroupEligibility");
      try {
        await fullCycle(adapter, over);
        expect(counted.mock.calls.map((call) => call[0])).toEqual(countable);
      } finally {
        counted.mockRestore();
      }
    });

    test("U6b3a B3: 150,000 members with a kept one in each group are counted one group a step, each to the end of its names", { timeout: 300_000 }, async () => {
      const adapter = fakeAdapter();
      for (const pattern of LEARNED) touch(join(temp, `${pattern.slice(0, 3)}-kept`, "f"), 1_000);
      pastTheWindow();
      const over = { learnedTempPatterns: LEARNED };
      await untilClassify(adapter, over);
      // 50,000 more members a group, measured whole and quiet, as a listing and its walks would leave them.
      const old = clock - 3 * DAY_MS;
      const rows = byLabel(present());
      let inode = 1_000_000;
      for (const pattern of LEARNED) {
        const groupId = rows.get(`$TMP/${pattern}`)!.resourceId;
        const names = Array.from({ length: 50_000 }, (_, index) => `${pattern.slice(0, 3)}-${String(index).padStart(5, "0")}`);
        store.transaction(() => {
          store.recordTempMembers(temp, names.map((name) => ({ name, groupId, other: false, inode: (inode += 1), bornMs: old, topMtimeMs: old })), clock - 1_000);
          for (const name of names) store.storeTempMemberMeasure(temp, name, { privateBytes: 10, apparentBytes: 10, newestMs: old, flags: 0 }, clock - 500);
        });
      }
      // A kept path in one member of each group, the last name of each, in another case: every group reads all its names.
      writeFileSync(join(base, "seorak", "keep.json"), JSON.stringify({ version: 1, paths: LEARNED.map((pattern) => join(temp, `${pattern.slice(0, 3).toUpperCase()}-49999`, "x")) }));
      const steps = await classifyWithNoTime(adapter, over);
      expect(Math.max(...steps.map((step) => step.counted.length))).toBe(1);
      for (const pattern of LEARNED) {
        expect(group(`$TMP/${pattern}`), pattern).toMatchObject({
          classification: { state: "safe", reasons: ["unreferenced_temp"] },
          group: { members: 50_001, measuredMembers: 50_001, eligible: 50_000 },
        });
      }
    });

    test("U6b3a N1: a registered checkout spelled through a link into a temp member protects the group, as it resolves", async () => {
      const adapter = fakeAdapter();
      const checkout = join(temp, "live-git-1", "checkout");
      mkdirSync(checkout, { recursive: true });
      git(checkout, "init", "-q", "-b", "main");
      const link = join(base, "T-link");
      symlinkSync(temp, link);
      pastTheWindow();
      const repos = [...context().repos, { repoId: "repo-beta", repoLabel: "beta", toplevel: join(link, "live-git-1", "checkout") }];
      await fullCycle(adapter, { repos });
      expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "protected", reasons: ["source"] }, fix: null, group: { eligible: null } });
    });

    test("a process inside a member and a kept member are left out of the count, and a group with every member held says why", async () => {
      const adapter = fakeAdapter();
      pastTheWindow();
      adapter.snapshot = { ...emptySnapshot(), cwd: new Map([[4_242, join(temp, "live-git-1", "deep")]]) };
      await fullCycle(adapter);
      const one = group("$TMP/live-*");
      expect(one.classification).toMatchObject({ state: "safe", reasons: ["unreferenced_temp"] });
      expect(one.group).toMatchObject({ members: 2, measuredMembers: 2, eligible: 1 });
      expect(one.group!.eligibleBytes).toBeLessThan(one.bytes.private!);
      expect(one.group!.eligibleBytes).toBeGreaterThanOrEqual(1_000);

      adapter.snapshot = { ...emptySnapshot(), cwd: new Map([[4_242, join(temp, "live-git-1")]]), open: new Map([[4_243, [join(temp, "live-git-2", "f")]]]) };
      clock += 60_000;
      await fullCycle(adapter);
      expect(group("$TMP/live-*")).toMatchObject({
        classification: { state: "needs_review", reasons: ["in_use"] },
        fix: null,
        group: { members: 2, measuredMembers: 2, eligible: 0, eligibleBytes: 0 },
      });

      // The developer keeps one member: the other is still eligible.
      adapter.snapshot = emptySnapshot();
      writeFileSync(join(base, "seorak", "keep.json"), JSON.stringify({ version: 1, paths: [join(temp, "live-git-2", "f")] }));
      clock += 60_000;
      await fullCycle(adapter);
      expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "safe" }, group: { eligible: 1 } });
      // Keeping the temp root protects every group in it.
      writeFileSync(join(base, "seorak", "keep.json"), JSON.stringify({ version: 1, paths: [temp] }));
      clock += 60_000;
      await fullCycle(adapter);
      expect(group("$TMP/live-*")).toMatchObject({
        classification: { state: "protected", reasons: ["keep_list"] },
        fix: null,
        group: { members: 2, eligible: null, eligibleBytes: null },
      });
      // No snapshot this cycle: nothing is counted.
      rmSync(join(base, "seorak", "keep.json"));
      adapter.snapshot = null;
      clock += 60_000;
      await fullCycle(adapter);
      expect(group("$TMP/live-*")).toMatchObject({
        classification: { state: "needs_review", reasons: ["unverified"] },
        fix: null,
        group: { members: 2, eligible: null, eligibleBytes: null },
      });
    });

    test("re-check of 344c033c, B1: a member the runner's owner check holds is left out, from facts read once a step at the count's clock", async () => {
      const adapter = fakeAdapter();
      pastTheWindow();
      // A Claude Code session recorded at live-git-1, its transcript long since written, its host running now.
      const SESSION = "0f3c9a52-7d1e-4b8a-9c3d-2e5f6a7b8c9d";
      const folder = join(home, ".claude", "projects", claudeProjectFolderName(join(temp, "live-git-1")));
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, `${SESSION}.jsonl`), "{}\n");
      const long = new Date(clock - 60 * DAY_MS);
      utimesSync(join(folder, `${SESSION}.jsonl`), long, long);
      const started = clock - 60 * DAY_MS;
      const host = { pid: 4_300, ppid: 1, uid: process.getuid!(), startedAtMs: started, command: "node", rssBytes: 1, shell: false, stdioMcpServer: false };
      adapter.snapshot = { ...emptySnapshot(), processes: [host] };
      const sessions = fakeSessions([{ sessionId: SESSION, pid: 4_300, startedAtMs: started }], [view(SESSION, clock - 60 * DAY_MS)]);
      await fullCycle(adapter, {}, sessions);
      expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "safe" }, group: { members: 2, eligible: 1 } });
      // The hosts are bound from the step's own snapshot, and every history a step opened was closed.
      expect(sessions.boundFor.length).toBeGreaterThan(0);
      for (const pids of sessions.boundFor) expect(pids).toContain(4_300);
      expect(sessions.closed).toBe(sessions.opened);

      // The host gone and the session long idle: nothing holds the member.
      adapter.snapshot = emptySnapshot();
      clock += 60_000;
      await fullCycle(adapter, {}, sessions);
      expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "safe" }, group: { eligible: 2 } });
      // A history whose read failed, or no history, cannot rule out the recorded session.
      sessions.failed = true;
      clock += 60_000;
      await fullCycle(adapter, {}, sessions);
      expect(group("$TMP/live-*")).toMatchObject({ group: { eligible: 1 } });
      clock += 60_000;
      await fullCycle(adapter);
      expect(group("$TMP/live-*")).toMatchObject({ group: { eligible: 1 } });
      expect(sessions.closed).toBe(sessions.opened);
    });

    describe("audit of B1 (22a1bd3b), S3: a group step reads the hosts at its own clock, as the runner reads them", () => {
      const SESSION = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
      type TableRead = (timeoutMs: number) => Promise<readonly ProcessRecord[] | null>;

      /**
       * A Claude Code session recorded at live-git-1 and resumed just after the cycle's snapshot: its transcript and its
       * last event long since written, its host started 1 ms after the snapshot. The snapshot holds no process.
       */
      function resumedAfterSnapshot() {
        const folder = join(home, ".claude", "projects", claudeProjectFolderName(join(temp, "live-git-1")));
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, `${SESSION}.jsonl`), "{}\n");
        const long = new Date(clock - 60 * DAY_MS);
        utimesSync(join(folder, `${SESSION}.jsonl`), long, long);
        const host: ProcessRecord = { pid: 4_301, ppid: 1, uid: process.getuid!(), startedAtMs: clock + 1, command: "node", rssBytes: 1, shell: false, stdioMcpServer: false };
        const sessions = fakeSessions([{ sessionId: SESSION, pid: 4_301, startedAtMs: host.startedAtMs }], [view(SESSION, clock - 60 * DAY_MS)]);
        const reads: number[] = [];
        const table = (answer: () => Promise<readonly ProcessRecord[] | null>): TableRead => async (timeoutMs) => {
          reads.push(timeoutMs);
          return answer();
        };
        return { host, sessions, reads, table };
      }

      /**
       * One cycle whose snapshot is read at the clock as it is, and whose later steps run `laterMs` on, as a cycle spread
       * over passes runs. Each pass up to the snapshot's has no budget, so that pass ends there; the rest have a whole one,
       * so one group step counts every group.
       */
      async function cycleAfterSnapshot(adapter: FakeAdapter, laterMs: number, sessions: FakeSessions, processTable?: TableRead, laterBudgetMs = 60_000) {
        const read = adapter.processSnapshot;
        let snapped = false;
        adapter.processSnapshot = async (options) => {
          snapped = true;
          return read(options);
        };
        let moved = false;
        try {
          for (let pass = 0; pass < 400; pass += 1) {
            const result = await runScanPass({
              store,
              adapter,
              context: context(),
              now,
              budgetMs: moved ? laterBudgetMs : 0,
              sessions: opener(sessions),
              ...(processTable === undefined ? {} : { processTable }),
            });
            if (snapped && !moved) {
              expect(result.phase, "the snapshot's pass ended before the classify phase").not.toBe("classify");
              clock += laterMs;
              moved = true;
            }
            if (result.cycleCompleted) return;
          }
        } finally {
          adapter.processSnapshot = read;
        }
        throw new Error("cycle did not complete");
      }

      test("A1: a host started after the cycle's snapshot holds its member, from the table read again at the step", async () => {
        const adapter = fakeAdapter();
        pastTheWindow();
        adapter.snapshot = emptySnapshot();
        const { host, sessions, reads, table } = resumedAfterSnapshot();
        await cycleAfterSnapshot(adapter, 5 * 60_000, sessions, table(async () => [host]));
        expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "safe" }, group: { members: 2, eligible: 1 } });
        // Read once, for the one group step, with the time that step has left (its whole budget, on this clock); the hosts
        // were bound from that table.
        expect(reads).toEqual([60_000]);
        expect(sessions.boundFor.some((pids) => pids.includes(4_301))).toBe(true);
        expect(sessions.closed).toBe(sessions.opened);
      });

      test("a table that cannot be read, a read that throws, or no reader at all holds every member back", async () => {
        const failing: Array<[string, TableRead | undefined]> = [
          ["null", async () => null],
          ["throws", async () => {
            throw new Error("ps failed");
          }],
          ["absent", undefined],
        ];
        for (const [label, processTable] of failing) {
          const adapter = fakeAdapter();
          pastTheWindow();
          adapter.snapshot = emptySnapshot();
          const { sessions } = resumedAfterSnapshot();
          await cycleAfterSnapshot(adapter, 5 * 60_000, sessions, processTable);
          expect(group("$TMP/live-*"), label).toMatchObject({ classification: { state: "needs_review", reasons: ["unverified"] }, group: { members: 2, eligible: null } });
          expect(sessions.closed, label).toBe(sessions.opened);
          clock += 60_000;
        }
      });

      test(`a snapshot at most ${OWNER_TABLE_MAX_AGE_MS} ms older than the step is the step's table; from 1 ms more the table is read again`, async () => {
        expect(OWNER_TABLE_MAX_AGE_MS).toBe(5_000);
        const adapter = fakeAdapter();
        pastTheWindow();
        adapter.snapshot = emptySnapshot();
        const first = resumedAfterSnapshot();
        await cycleAfterSnapshot(adapter, OWNER_TABLE_MAX_AGE_MS, first.sessions, first.table(async () => [first.host]));
        // Inside the bound the snapshot stands, and a host it does not hold is not seen: the gap the bound states.
        expect(first.reads).toHaveLength(0);
        expect(group("$TMP/live-*")).toMatchObject({ group: { eligible: 2 } });
        clock += 60_000;
        adapter.snapshot = emptySnapshot();
        const second = resumedAfterSnapshot();
        await cycleAfterSnapshot(adapter, OWNER_TABLE_MAX_AGE_MS + 1, second.sessions, second.table(async () => [second.host]));
        expect(second.reads).toHaveLength(1);
        expect(group("$TMP/live-*")).toMatchObject({ group: { eligible: 1 } });
      });

      test("ResourceScanner hands its group steps the table reader it is given", async () => {
        const adapter = fakeAdapter();
        pastTheWindow();
        adapter.snapshot = emptySnapshot();
        const { host, sessions, reads, table } = resumedAfterSnapshot();
        const read = adapter.processSnapshot;
        let snapped = false;
        adapter.processSnapshot = async (options) => {
          snapped = true;
          return read(options);
        };
        const directory = join(base, "scanner-dir");
        const scanner = new ResourceScanner({ directory, adapter, context: () => context(), now, budgetMs: 0, sessions: opener(sessions), processTable: table(async () => [host]) });
        let moved = false;
        let result: Awaited<ReturnType<ResourceScanner["tick"]>> = null;
        for (let tick = 0; tick < 400; tick += 1) {
          result = await scanner.tick();
          if (snapped && !moved) {
            clock += 5 * 60_000;
            moved = true;
          }
          if (result === null || result.cycleCompleted) break;
        }
        scanner.close();
        expect(result?.cycleCompleted).toBe(true);
        expect(reads.length).toBeGreaterThan(0);
        const opened = openResourceStore({ directory });
        if (!opened.ok) throw new Error(opened.reason);
        const ids = opened.store.db.prepare("SELECT resource_id FROM resource WHERE gone_at IS NULL").all() as Array<{ resource_id: string }>;
        const live = ids.map((row) => opened.store.getResource(row.resource_id)!).find((row) => row.label === "$TMP/live-*");
        opened.store.close();
        expect(live).toMatchObject({ classification: { state: "safe" }, group: { members: 2, eligible: 1 } });
      });

      describe("re-check of 4c25a319..55320165, R1, R2 and R4: the snapshot's age, a reader that misbehaves, the 1 s floor", () => {
        /** The stand-in snapshot answers `tookMs` after it was asked, as darwin's ps and then lsof take their time. */
        function slowSnapshot(adapter: FakeAdapter, tookMs: number) {
          adapter.processSnapshot = async () => {
            const snapshot = emptySnapshot();
            clock += tookMs;
            return snapshot;
          };
        }

        test(`R1: the snapshot's age is counted from when it was asked, so a step ${OWNER_TABLE_MAX_AGE_MS} ms after it answered can be too late`, async () => {
          const adapter = fakeAdapter();
          pastTheWindow();
          // [the step, how long the snapshot took, how long after it answered the step runs, the reads it makes]
          const cases: Array<[string, number, number, number]> = [
            ["A1s: 5,000 ms after it answered, 9,000 ms after it was asked", 4_000, OWNER_TABLE_MAX_AGE_MS, 1],
            ["5,000 ms after it was asked", 4_000, OWNER_TABLE_MAX_AGE_MS - 4_000, 0],
            ["5,001 ms after it was asked", 4_000, OWNER_TABLE_MAX_AGE_MS - 4_000 + 1, 1],
          ];
          for (const [label, tookMs, laterMs, readCount] of cases) {
            slowSnapshot(adapter, tookMs);
            const { host, sessions, reads, table } = resumedAfterSnapshot();
            await cycleAfterSnapshot(adapter, laterMs, sessions, table(async () => [host]));
            expect(reads, label).toHaveLength(readCount);
            // Read again, the host holds its member; inside the bound, the snapshot stands and does not see it.
            expect(group("$TMP/live-*").group, label).toMatchObject({ members: 2, eligible: readCount === 1 ? 1 : 2 });
            clock += 60_000;
          }
        });

        test("R2: a reader that throws synchronously, rejects, or answers anything but an array holds every member back", async () => {
          const bad: Array<[string, TableRead]> = [
            [
              "throws synchronously",
              () => {
                throw new Error("ps failed");
              },
            ],
            ["rejects", () => Promise.reject(new Error("ps failed"))],
            ["answers {}", async () => ({}) as unknown as readonly ProcessRecord[]],
            ["answers a string", async () => "PID PPID" as unknown as readonly ProcessRecord[]],
            ["answers undefined", async () => undefined as unknown as readonly ProcessRecord[]],
          ];
          const adapter = fakeAdapter();
          pastTheWindow();
          for (const [label, read] of bad) {
            adapter.snapshot = emptySnapshot();
            const { sessions } = resumedAfterSnapshot();
            const reads: number[] = [];
            const recorded: TableRead = (timeoutMs) => {
              reads.push(timeoutMs);
              return read(timeoutMs);
            };
            await cycleAfterSnapshot(adapter, 5 * 60_000, sessions, recorded);
            expect(reads, label).toEqual([60_000]);
            expect(group("$TMP/live-*"), label).toMatchObject({ classification: { state: "needs_review", reasons: ["unverified"] }, group: { members: 2, eligible: null } });
            expect(sessions.closed, label).toBe(sessions.opened);
            clock += 60_000;
          }
        });

        test("R2: ResourceScanner stays on through a reader that answers anything but an array, and its next cycle runs", async () => {
          const adapter = fakeAdapter();
          pastTheWindow();
          adapter.snapshot = emptySnapshot();
          const { sessions } = resumedAfterSnapshot();
          const read = adapter.processSnapshot;
          let snapshots = 0;
          adapter.processSnapshot = async (options) => {
            snapshots += 1;
            return read(options);
          };
          const reads: number[] = [];
          const processTable: TableRead = async (timeoutMs) => {
            reads.push(timeoutMs);
            return {} as unknown as readonly ProcessRecord[];
          };
          const scanner = new ResourceScanner({ directory: join(base, "scanner-dir"), adapter, context: () => context(), now, budgetMs: 0, sessions: opener(sessions), processTable });
          let cycles = 0;
          for (let tick = 0; tick < 800 && cycles < 2; tick += 1) {
            const before = snapshots;
            const result = await scanner.tick();
            expect(result, `tick ${tick}: ${scanner.disabledReason}`).not.toBeNull();
            if (snapshots > before) clock += 5 * 60_000;
            if (result?.cycleCompleted) cycles += 1;
          }
          scanner.close();
          expect(cycles).toBe(2);
          expect(scanner.disabledReason).toBeNull();
          expect(reads.length).toBeGreaterThanOrEqual(2);
        });

        test("R2: a reader that never settles loses to a timer of its own timeout; the group is held back and the cycle ends", async () => {
          const adapter = fakeAdapter();
          pastTheWindow();
          adapter.snapshot = emptySnapshot();
          const { sessions, reads, table } = resumedAfterSnapshot();
          const started = performance.now();
          let guard: ReturnType<typeof setTimeout> | undefined;
          const hung = new Promise<never>((_, reject) => {
            guard = setTimeout(() => reject(new Error("the pass hung on a reader that never settles")), 15_000);
          });
          try {
            await Promise.race([cycleAfterSnapshot(adapter, 5 * 60_000, sessions, table(() => new Promise(() => {})), 400), hung]);
          } finally {
            clearTimeout(guard);
          }
          // Under 1 s left, the reader is asked with the 1 s floor, and the step waits that long for it, no less.
          expect(reads).toEqual([1_000]);
          expect(performance.now() - started).toBeGreaterThanOrEqual(990);
          expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "needs_review", reasons: ["unverified"] }, group: { members: 2, eligible: null } });
          expect(sessions.closed).toBe(sessions.opened);
        });

        test("R4: a group step that starts with under 1 s left asks its reader with 1,000 ms", async () => {
          const adapter = fakeAdapter();
          pastTheWindow();
          adapter.snapshot = emptySnapshot();
          const { host, sessions, reads, table } = resumedAfterSnapshot();
          await cycleAfterSnapshot(adapter, 5 * 60_000, sessions, table(async () => [host]), 400);
          expect(reads).toEqual([1_000]);
          expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "safe" }, group: { members: 2, eligible: 1 } });
        });
      });
    });

    describe("audit of B1 (22a1bd3b), L1: the count's own exact host read", () => {
      const SESSION = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
      /** A Claude Code session recorded at live-git-1, its transcript and last event long since written, its host (pid 4,302) running. */
      function ownedByARunningHost(adapter: FakeAdapter, bindingsBefore: CapacitySessionHostBinding[]) {
        const folder = join(home, ".claude", "projects", claudeProjectFolderName(join(temp, "live-git-1")));
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, `${SESSION}.jsonl`), "{}\n");
        const long = new Date(clock - 60 * DAY_MS);
        utimesSync(join(folder, `${SESSION}.jsonl`), long, long);
        const started = clock - 60 * DAY_MS;
        adapter.snapshot = { ...emptySnapshot(), processes: [{ pid: 4_302, ppid: 1, uid: process.getuid!(), startedAtMs: started, command: "node", rssBytes: 1, shell: false, stdioMcpServer: false }] };
        const sessions = fakeSessions([...bindingsBefore, { sessionId: SESSION, pid: 4_302, startedAtMs: started }], [view(SESSION, clock - 60 * DAY_MS)]);
        return sessions;
      }

      test("an owner whose host is past the newest 1,000 bindings reads live, so its member is held", async () => {
        const adapter = fakeAdapter();
        pastTheWindow();
        // A thousand newer sessions whose hosts do not run.
        const newer = Array.from({ length: 1_000 }, (_, index) => ({ sessionId: `s-newer-${String(index).padStart(4, "0")}`, pid: 60_000 + index, startedAtMs: clock - DAY_MS }));
        const sessions = ownedByARunningHost(adapter, newer);
        await fullCycle(adapter, {}, sessions);
        expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "safe" }, group: { members: 2, eligible: 1 } });
      });

      test("an exact read past its bound (null) leaves no hosts, and holds every member back", async () => {
        const adapter = fakeAdapter();
        pastTheWindow();
        const sessions = ownedByARunningHost(adapter, []);
        sessions.hostBindingsFor = (pids) => {
          sessions.boundFor.push([...pids]);
          return null;
        };
        await fullCycle(adapter, {}, sessions);
        expect(sessions.boundFor.length).toBeGreaterThan(0);
        expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "needs_review", reasons: ["unverified"] }, group: { members: 2, eligible: null } });
      });
    });

    test("a count the members can no longer hold is dropped before the next classification, and a group that comes back starts unverified", async () => {
      const adapter = fakeAdapter();
      pastTheWindow();
      await fullCycle(adapter);
      const id = group("$TMP/live-*").resourceId;
      expect(store.getResource(id)!.group).toMatchObject({ eligible: 2 });

      // Nothing changed: the stored answer stands through the listing, the sweep and the measure, to the next classification.
      clock += 60_000;
      let seen = 0;
      for (let pass = 0; pass < 400; pass += 1) {
        const result = await runScanPass({ store, adapter, context: context(), now, budgetMs: 0 });
        if (result.phase === "classify" || result.cycleCompleted) break;
        expect(store.getResource(id)).toMatchObject({ classification: { state: "safe" }, fix: "clean", group: { eligible: 2 } });
        seen += 1;
      }
      expect(seen).toBeGreaterThan(3);
      await fullCycle(adapter);

      // One member goes: two eligible cannot stand beside one measured.
      rmSync(join(temp, "live-git-2"), { recursive: true, force: true });
      clock += 60_000;
      const dropped = await stepUntil(adapter, id, (row) => row.group!.members === 1);
      expect(dropped.phase).not.toBe("classify");
      expect(dropped.row.classification).toEqual({
        state: "needs_review",
        reasons: ["unverified"],
        checkedAt: new Date(clock).toISOString(),
        fingerprint: groupFingerprint({ ruleId: "S1", root: temp, pattern: "live-*", state: "needs_review", reasons: ["unverified"] }),
      });
      expect(dropped.row.fix).toBeNull();
      expect(dropped.row.group).toEqual({ members: 1, measuredMembers: 1, eligible: null, eligibleBytes: null });
      await fullCycle(adapter);
      expect(store.getResource(id)).toMatchObject({ classification: { state: "safe" }, fix: "clean", group: { members: 1, eligible: 1 } });

      // The member is measured again and holds less than the count says: the count is dropped where the measure lands.
      const held = store.getResource(id)!.group!.eligibleBytes!;
      rmSync(join(temp, "live-git-1", "f"));
      writeFileSync(join(temp, "live-git-1", "g"), "");
      clock += 60_000;
      const shrunk = await stepUntil(adapter, id, (row) => row.bytes.private !== null && row.bytes.private < held);
      expect(shrunk.phase).not.toBe("classify");
      expect(shrunk.row).toMatchObject({ classification: { state: "needs_review", reasons: ["unverified"] }, fix: null });
      expect(shrunk.row.group).toEqual({ members: 1, measuredMembers: 1, eligible: null, eligibleBytes: null });
      await fullCycle(adapter);
      expect(store.getResource(id)).toMatchObject({ classification: { state: "safe" }, group: { eligible: 1, eligibleBytes: shrunk.row.bytes.private } });

      // The last member goes, and the group with it; a new member brings the row back with nothing claimed.
      rmSync(join(temp, "live-git-1"), { recursive: true, force: true });
      clock += 60_000;
      await fullCycle(adapter);
      expect(store.getResource(id)!.goneAt).not.toBeNull();
      touch(join(temp, "live-git-3", "f"), 1_000);
      clock += 60_000;
      const back = await stepUntil(adapter, id, (row) => row.goneAt === null);
      expect(back.phase).not.toBe("classify");
      expect(back.row).toMatchObject({ classification: { state: "needs_review", reasons: ["unverified"] }, fix: null });
      expect(back.row.group).toMatchObject({ eligible: null, eligibleBytes: null });
    });

    test("a member holding nothing that goes takes its count with it, though every byte the count claims is still there", async () => {
      const adapter = fakeAdapter();
      touch(join(temp, "live-empty", "f"), 0);
      pastTheWindow();
      await fullCycle(adapter);
      const id = group("$TMP/live-*").resourceId;
      const before = store.getResource(id)!;
      expect(before).toMatchObject({ classification: { state: "safe" }, group: { members: 3, measuredMembers: 3, eligible: 3, eligibleBytes: before.bytes.private } });

      rmSync(join(temp, "live-empty"), { recursive: true, force: true });
      clock += 60_000;
      const dropped = await stepUntil(adapter, id, (row) => row.group!.members === 2);
      expect(dropped.phase).not.toBe("classify");
      // Its bytes did not move: only the count says the answer no longer holds.
      expect(dropped.row.bytes.private).toBe(before.bytes.private);
      expect(dropped.row).toMatchObject({ classification: { state: "needs_review", reasons: ["unverified"] }, fix: null });
      expect(dropped.row.group).toEqual({ members: 2, measuredMembers: 2, eligible: null, eligibleBytes: null });
      await fullCycle(adapter);
      expect(store.getResource(id)).toMatchObject({ classification: { state: "safe" }, group: { members: 2, eligible: 2 } });
    });

    test("a group that went while safe and comes back with the same member, its measure kept, starts unverified", async () => {
      const adapter = fakeAdapter();
      rmSync(join(temp, "live-git-2"), { recursive: true, force: true });
      pastTheWindow();
      await fullCycle(adapter);
      const id = group("$TMP/live-*").resourceId;
      expect(store.getResource(id)).toMatchObject({ classification: { state: "safe" }, group: { members: 1, eligible: 1 } });

      // Moved under a name that is never a resource, in the same folder, and put back: the same folder with its own times.
      renameSync(join(temp, "live-git-1"), join(temp, ".parked"));
      clock += 60_000;
      await fullCycle(adapter);
      const went = store.getResource(id)!;
      expect(went.goneAt).not.toBeNull();
      // It went with its answer still safe, so only the return can say otherwise.
      expect(went).toMatchObject({ classification: { state: "safe" }, group: { eligible: 1 } });

      renameSync(join(temp, ".parked"), join(temp, "live-git-1"));
      clock += 60_000;
      const back = await stepUntil(adapter, id, (row) => row.goneAt === null);
      expect(back.phase).not.toBe("classify");
      // The member kept its measure, so the counts could hold the old answer; the row starts unverified all the same.
      expect(back.row.group).toEqual({ members: 1, measuredMembers: 1, eligible: null, eligibleBytes: null });
      expect(back.row).toMatchObject({ classification: { state: "needs_review", reasons: ["unverified"] }, fix: null });
      await fullCycle(adapter);
      expect(store.getResource(id)).toMatchObject({ classification: { state: "safe" }, group: { eligible: 1 } });
    });

    test("a member holding a credential-named file at any depth is not eligible and its bytes are not counted", async () => {
      const adapter = fakeAdapter();
      touch(join(temp, "live-git-1", "deep", "er", "server.pem"), 10);
      pastTheWindow();
      await fullCycle(adapter);
      const live = group("$TMP/live-*");
      const members = new Map(store.listTempMembers(live.resourceId, { limit: 10 }).map((member) => [member.name, member]));
      // The measure walk found the name; the other member holds none.
      expect(members.get("live-git-1")!.flags & TEMP_MEMBER_FLAGS.credentialNames).toBe(TEMP_MEMBER_FLAGS.credentialNames);
      expect(members.get("live-git-2")!.flags & TEMP_MEMBER_FLAGS.credentialNames).toBe(0);
      expect(live).toMatchObject({
        classification: { state: "safe", reasons: ["unreferenced_temp"] },
        fix: "clean",
        group: { members: 2, measuredMembers: 2, eligible: 1, eligibleBytes: members.get("live-git-2")!.privateBytes },
      });
      expect(live.group!.eligibleBytes).toBeLessThan(live.bytes.private!);

      // Every member holding one: none is eligible, and nothing that names a reason holds them, so no number stands.
      touch(join(temp, "live-git-2", ".netrc"), 10);
      clock += 60_000;
      await fullCycle(adapter);
      expect(group("$TMP/live-*")).toMatchObject({
        classification: { state: "needs_review", reasons: ["unverified"] },
        fix: null,
        group: { members: 2, measuredMembers: 2, eligible: null, eligibleBytes: null },
      });
    });

    test("a socket, a link, and another user's entry that match a pattern never become members, and a member replaced by one is gone at the next listing", async () => {
      const elsewhere = join(base, "elsewhere");
      touch(join(elsewhere, "f"), 10);
      symlinkSync(elsewhere, join(temp, "live-link"));
      const server = createServer();
      // Bound by a name relative to the temp folder, since a socket's path may hold only 103 bytes on macOS and a
      // sandboxed TMPDIR is longer than that. The bind is made before listen returns, so the folder is put back at once.
      const folder = process.cwd();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        process.chdir(temp);
        try {
          server.listen("live-s", resolve);
        } finally {
          process.chdir(folder);
        }
      });
      try {
        expect(lstatSync(join(temp, "live-s")).isSocket()).toBe(true);
        expect(lstatSync(join(temp, "live-link")).isSymbolicLink()).toBe(true);
        const adapter = fakeAdapter();
        pastTheWindow();
        await fullCycle(adapter);
        expect(members().map((member) => member.name)).toEqual(["live-git-1", "live-git-2", "other", "pytest-of-dev"]);
        expect(group("$TMP/live-*").group).toMatchObject({ members: 2, measuredMembers: 2, eligible: 2 });
        expect(adapter.measured.filter((path) => path.includes("live-s") || path.includes("live-link") || path.startsWith(elsewhere))).toEqual([]);

        // A link takes a member's name: the member is gone, and the link is not one.
        rmSync(join(temp, "live-git-2"), { recursive: true, force: true });
        symlinkSync(elsewhere, join(temp, "live-git-2"));
        clock += 60_000;
        await fullCycle(adapter);
        expect(members().filter((member) => member.gone).map((member) => member.name)).toEqual(["live-git-2"]);
        expect(group("$TMP/live-*").group).toMatchObject({ members: 1, measuredMembers: 1, eligible: 1 });

        // Read as another user would own them, no entry is a member: every one is gone, and no group is left.
        clock += 60_000;
        await fullCycle(adapter, { uid: (process.getuid?.() ?? 0) + 1 });
        expect(members().every((member) => member.gone)).toBe(true);
        expect(present().filter((row) => row.location.type === "group")).toEqual([]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    describe("U6b3a B1: the count refuses what the runner's member check refuses, from what the scan reads", () => {
      const flagsOf = (name: string) => (store.db.prepare("SELECT flags FROM temp_member WHERE name = ?").get(name) as { flags: number }).flags;

      test.skipIf(process.platform !== "darwin")("(a) a member set back in time is quiet only once each ctime is a window old, as the runner reads it", async () => {
        // Every time in live-git-1 set back a month: on darwin that moves its birth back too, and moves each ctime to now.
        const old = new Date(Date.now() - 30 * DAY_MS);
        for (const path of [join(temp, "live-git-1", "f"), join(temp, "live-git-1")]) utimesSync(path, old, old);
        const top = lstatSync(join(temp, "live-git-1"));
        expect(top.birthtimeMs).toBeLessThan(Date.now() - 29 * DAY_MS);
        expect(top.ctimeMs).toBeGreaterThan(Date.now() - DAY_MS);
        const adapter = fakeAdapter();
        clock = Date.now() + 60_000;
        await fullCycle(adapter);
        const member = store.listTempMembers(group("$TMP/live-*").resourceId, { limit: 10 }).find((entry) => entry.name === "live-git-1")!;
        expect(member.topMtimeMs).toBe(Math.floor(Math.max(top.mtimeMs, top.ctimeMs)));
        expect(member.newestMs).toBe(Math.floor(lstatSync(join(temp, "live-git-1", "f")).ctimeMs));
        expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "needs_review", reasons: ["recently_active"] }, group: { eligible: 0 } });
        pastTheWindow();
        await fullCycle(adapter);
        expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "safe" }, group: { eligible: 2 } });
      });

      test("(b) a member holding a socket is never eligible", async () => {
        const server = createServer();
        // Bound by a name relative to the member, as a socket's path may hold only 103 bytes on macOS.
        const folder = process.cwd();
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          process.chdir(join(temp, "live-git-1"));
          try {
            server.listen("s", resolve);
          } finally {
            process.chdir(folder);
          }
        });
        try {
          expect(lstatSync(join(temp, "live-git-1", "s")).isSocket()).toBe(true);
          pastTheWindow();
          await fullCycle(fakeAdapter());
          expect(flagsOf("live-git-1")).toBe(TEMP_MEMBER_FLAGS.specialInside);
          expect(flagsOf("live-git-2")).toBe(0);
          expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "safe" }, group: { eligible: 1 } });
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      });

      test("(c) a member whose walk listed more entries than one removal visits is never eligible; one at the bound is", async () => {
        for (const [entries, flags, eligible] of [
          [TEMP_MEMBER_ENTRIES_MAX, 0, 2],
          [TEMP_MEMBER_ENTRIES_MAX + 1, TEMP_MEMBER_FLAGS.tooLarge, 1],
        ] as const) {
          const adapter = fakeAdapter();
          const measure = adapter.measureMany.bind(adapter);
          // The walk's own count, as a member that large would give it.
          adapter.measureMany = async (items, options) =>
            (await measure(items, options))?.map((answer, index) =>
              answer !== null && items[index]!.path === join(temp, "live-git-1") ? { ...answer, state: { ...answer.state, entries } } : answer,
            ) ?? null;
          store.db.prepare("UPDATE temp_member SET measured_ms = NULL").run();
          pastTheWindow();
          await fullCycle(adapter);
          expect(flagsOf("live-git-1"), String(entries)).toBe(flags);
          expect(group("$TMP/live-*").group, String(entries)).toMatchObject({ eligible });
        }
        expect(TEMP_MEMBER_ENTRIES_MAX).toBe(100_000);
      });

      test("(d) a member folder its group or others may write is never eligible", async () => {
        chmodSync(join(temp, "live-git-1"), 0o770);
        chmodSync(join(temp, "live-git-2"), 0o757);
        pastTheWindow();
        await fullCycle(fakeAdapter());
        expect([flagsOf("live-git-1"), flagsOf("live-git-2")]).toEqual([TEMP_MEMBER_FLAGS.notPrivate, TEMP_MEMBER_FLAGS.notPrivate]);
        expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "needs_review", reasons: ["unverified"] }, group: { eligible: null } });
        // The sticky bit does not make a member the runner's to remove: only the root is held to that rule.
        chmodSync(join(temp, "live-git-1"), 0o1777);
        chmodSync(join(temp, "live-git-2"), 0o755);
        pastTheWindow();
        await fullCycle(fakeAdapter());
        expect([flagsOf("live-git-1"), flagsOf("live-git-2")]).toEqual([TEMP_MEMBER_FLAGS.notPrivate, 0]);
        expect(group("$TMP/live-*").group).toMatchObject({ eligible: 1 });
      });

      test("(e) a member holding a folder others may write, or one whose walk read another owner, is never eligible", async () => {
        mkdirSync(join(temp, "live-git-1", "shared"));
        chmodSync(join(temp, "live-git-1", "shared"), 0o777);
        const adapter = fakeAdapter();
        const measure = adapter.measureMany.bind(adapter);
        // Another user's folder cannot be made without root: live-git-2's walk is read as having found one.
        adapter.measureMany = async (items, options) =>
          (await measure(items, options))?.map((answer, index) =>
            answer !== null && items[index]!.path === join(temp, "live-git-2") ? { ...answer, state: { ...answer.state, foreignDirs: 1 } } : answer,
          ) ?? null;
        pastTheWindow();
        await fullCycle(adapter);
        expect([flagsOf("live-git-1"), flagsOf("live-git-2")]).toEqual([TEMP_MEMBER_FLAGS.notPrivate, TEMP_MEMBER_FLAGS.notPrivate]);
        expect(group("$TMP/live-*").group).toMatchObject({ eligible: null });
      });

      test("(a) a walk that could not read an entry's ctime, owner or mode is never counted", async () => {
        const adapter = fakeAdapter();
        const measure = adapter.measureMany.bind(adapter);
        adapter.measureMany = async (items, options) =>
          (await measure(items, options))?.map((answer, index) =>
            answer !== null && items[index]!.path === join(temp, "live-git-1") ? { ...answer, state: { ...answer.state, factsUnknown: 1 } } : answer,
          ) ?? null;
        pastTheWindow();
        await fullCycle(adapter);
        expect(flagsOf("live-git-1")).toBe(TEMP_MEMBER_FLAGS.factsUnknown);
        expect(group("$TMP/live-*").group).toMatchObject({ eligible: 1 });
      });

      test("(f) a temp root another user may swap folders in leaves every group unverified; the sticky bit makes it one the runner acts in", async () => {
        const mode = lstatSync(temp).mode & 0o7777;
        try {
          chmodSync(temp, 0o777);
          pastTheWindow();
          await fullCycle(fakeAdapter());
          expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "needs_review", reasons: ["unverified"] }, group: { eligible: null } });
          chmodSync(temp, 0o1777);
          clock += 60_000;
          await fullCycle(fakeAdapter());
          expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "safe" }, group: { eligible: 2 } });
        } finally {
          chmodSync(temp, mode);
        }
      });
    });

    test("when the user is not known no listing checked whose the members are, so nothing is eligible", async () => {
      const adapter = fakeAdapter();
      pastTheWindow();
      await fullCycle(adapter, { uid: null });
      for (const label of ["$TMP/live-*", "$TMP/pytest-*"]) {
        expect(group(label), label).toMatchObject({ classification: { state: "needs_review", reasons: ["unverified"] }, fix: null, prevent: null });
        expect(group(label).group, label).toMatchObject({ eligible: null, eligibleBytes: null });
      }
      expect(group("$TMP/live-*").group).toMatchObject({ members: 2, measuredMembers: 2 });
      // U6b3a B1: walked while the user was not known, no member is known to be this user's alone, and that stays with
      // its walk: known again, the same members count for nothing until they are walked again.
      const flags = () => (store.db.prepare("SELECT flags FROM temp_member WHERE name GLOB 'live-*'").all() as Array<{ flags: number }>).map((row) => row.flags);
      expect(flags().every((bits) => (bits & TEMP_MEMBER_FLAGS.notPrivate) !== 0)).toBe(true);
      clock += 60_000;
      await fullCycle(adapter);
      expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "needs_review", reasons: ["unverified"] }, group: { eligible: null } });
      // Due again (as a changed top level would make them), they are walked with the user known, and counted.
      store.db.prepare("UPDATE temp_member SET measured_ms = NULL").run();
      clock += 60_000;
      await fullCycle(adapter);
      expect(flags().some((bits) => (bits & TEMP_MEMBER_FLAGS.notPrivate) !== 0)).toBe(false);
      expect(group("$TMP/live-*")).toMatchObject({ classification: { state: "safe" }, group: { eligible: 2 } });
    });
  });

  describe("a stored classification no longer rests on what changed (U6b audit 4)", () => {
    const UNVERIFIED = { state: "needs_review", reasons: ["unverified"] };

    /** Store `safe` on a row, as a classify phase that found it safe would. */
    function storeSafe(id: string, reason: "recreatable_worktree" | "refetches_from_registry"): void {
      const row = store.getResource(id)!;
      store.upsertResource({
        ...row,
        classification: { state: "safe", reasons: [reason], checkedAt: new Date(clock).toISOString(), fingerprint: "f".repeat(64) },
        fix: reason === "recreatable_worktree" ? "remove_worktree" : "clean",
      });
    }

    /** One step a pass, until `changed` holds for the row; the row as that step left it, before any classify step. */
    async function stepUntil(adapter: PlatformAdapter, id: string, changed: (row: ResourceRecord) => boolean, sessions: FakeSessions | null = null) {
      for (let pass = 0; pass < 400; pass += 1) {
        const result = await runScanPass({ store, adapter, context: context(), now, budgetMs: 0, ...(sessions === null ? {} : { sessions: opener(sessions) }) });
        const row = store.getResource(id)!;
        if (changed(row)) return { row, phase: result.phase };
      }
      throw new Error("the change never came");
    }

    test("an owner that went live", async () => {
      const worktree = join(alpha, ".claude", "worktrees", "wt1");
      const id = "22222222-aaaa-4bbb-8ccc-000000000002";
      touch(join(home, ".claude", "projects", claudeProjectFolderName(worktree), `${id}.jsonl`), 10);
      const sessions = fakeSessions([], [view(id, clock - 3_600_000, clock - 1_800_000)]);
      const adapter = fakeAdapter();
      await fullCycle(adapter, {}, sessions);
      const rowId = byLabel(present()).get("alpha/.claude/worktrees/wt1")!.resourceId;
      storeSafe(rowId, "recreatable_worktree");
      sessions.views.set(id, view(id, clock + 60_000 - 1_000));
      clock += 60_000;
      const { row, phase } = await stepUntil(adapter, rowId, (candidate) => candidate.owner.state === "live", sessions);
      expect(phase).not.toBe("classify");
      expect(row.classification).toMatchObject(UNVERIFIED);
      expect(row.fix).not.toBe("remove_worktree");
    });

    test("an owner a session's process lent it", async () => {
      const adapter = fakeAdapter();
      const sessions = fakeSessions([{ sessionId: "s-codex", pid: 10, startedAtMs: clock - 600_000 }], [{ ...view("s-codex", clock - 600_000), agent: "codex" }]);
      await fullCycle(adapter, {}, sessions);
      const rowId = byLabel(present()).get("<home>/.cargo/registry/src")!.resourceId;
      expect(store.getResource(rowId)!.classification.state).toBe("safe");
      const proc = (pid: number, ppid: number, command: string) => ({
        pid,
        ppid,
        uid: process.getuid?.() ?? 501,
        startedAtMs: clock - 600_000,
        command,
        rssBytes: 1,
        shell: false,
        stdioMcpServer: false,
      });
      adapter.snapshot = {
        takenAtMs: clock,
        processes: [proc(10, 1, "codex"), proc(13, 10, "cargo")],
        cwd: new Map([[13, join(home, ".cargo", "registry", "src", "idx")]]),
        text: new Map(),
        open: new Map(),
      };
      clock += 60_000;
      const { row, phase } = await stepUntil(adapter, rowId, (candidate) => candidate.owner.attribution === "lineage", sessions);
      expect(phase).not.toBe("classify");
      expect(row.classification).toMatchObject(UNVERIFIED);
      expect(row.fix).toBeNull();
    });

    /** The adapter with every walk's newest change set to `ms`, as a walk of a tree whose times did not move would read. */
    function pinnedNewest(adapter: FakeAdapter, ms: number): FakeAdapter {
      const measure = adapter.measureMany.bind(adapter);
      adapter.measureMany = async (items, options) =>
        (await measure(items, options))?.map((result) => (result === null ? null : { ...result, state: { ...result.state, newestMtimeMs: ms } })) ?? null;
      return adapter;
    }

    test("a walk that found a credential name", async () => {
      const adapter = fakeAdapter();
      await fullCycle(adapter);
      const rowId = byLabel(present()).get("<home>/.cargo/registry/src")!.resourceId;
      storeSafe(rowId, "refetches_from_registry");
      touch(join(home, ".cargo", "registry", "src", "credentials.json"), 10);
      clock += 60_000;
      const found = (candidate: ResourceRecord) => ((candidate.facts.measure as { credentialNames?: number } | undefined)?.credentialNames ?? 0) > 0;
      const { row, phase } = await stepUntil(adapter, rowId, found);
      expect(phase).not.toBe("classify");
      expect(row.classification).toMatchObject(UNVERIFIED);
    });

    test("U6b fix 2: a walk that found only another size", async () => {
      // A write moves the file's status change time, which the walk reads (U6b3a B1 (a)): the walk's newest change is
      // pinned instead, so only the size differs.
      const file = join(home, ".cargo", "registry", "src", "idx", "c");
      const pinned = new Date(Math.floor(clock / 1_000) * 1_000 - 3_600_000);
      utimesSync(file, pinned, pinned);
      const adapter = pinnedNewest(fakeAdapter(), pinned.getTime());
      await fullCycle(adapter);
      const rowId = byLabel(present()).get("<home>/.cargo/registry/src")!.resourceId;
      const before = store.getResource(rowId)!;
      expect(before.classification.state).toBe("safe");
      // The same file grows; its time, and so the newest change the walk reads, stays as it was.
      writeFileSync(file, Buffer.alloc(200_000, 1));
      utimesSync(file, pinned, pinned);
      clock += DAY_MS;
      const { row, phase } = await stepUntil(adapter, rowId, (candidate) => candidate.bytes.measuredAt === new Date(clock).toISOString());
      expect(phase).not.toBe("classify");
      expect(row.bytes.private).not.toBe(before.bytes.private);
      expect(row.lastActivityAt).toBe(before.lastActivityAt);
      expect(row.facts.measure).toEqual(before.facts.measure);
      expect(row.classification).toMatchObject(UNVERIFIED);
    });

    test("U6b fix 2: a walk that found only another private size", async () => {
      const file = join(home, ".cargo", "registry", "src", "idx", "c");
      const pinned = new Date(Math.floor(clock / 1_000) * 1_000 - 3_600_000);
      utimesSync(file, pinned, pinned);
      const adapter = pinnedNewest(fakeAdapter(), pinned.getTime());
      await fullCycle(adapter);
      const rowId = byLabel(present()).get("<home>/.cargo/registry/src")!.resourceId;
      const before = store.getResource(rowId)!;
      expect(before.classification.state).toBe("safe");
      // The same length with no blocks written, in place so its folder is untouched: what it reads as stays, what it takes drops.
      truncateSync(file, 0);
      truncateSync(file, 2_000);
      utimesSync(file, pinned, pinned);
      clock += DAY_MS;
      const { row, phase } = await stepUntil(adapter, rowId, (candidate) => candidate.bytes.measuredAt === new Date(clock).toISOString());
      expect(phase).not.toBe("classify");
      expect(row.bytes.apparent).toBe(before.bytes.apparent);
      expect(row.bytes.private).not.toBe(before.bytes.private);
      expect(row.lastActivityAt).toBe(before.lastActivityAt);
      expect(row.facts.measure).toEqual(before.facts.measure);
      expect(row.classification).toMatchObject(UNVERIFIED);
    });

    test("U6b fix 2: a walk that found only another apparent size", async () => {
      const file = join(home, ".cargo", "registry", "src", "idx", "c");
      const pinned = new Date(Math.floor(clock / 1_000) * 1_000 - 3_600_000);
      utimesSync(file, pinned, pinned);
      const adapter = pinnedNewest(fakeAdapter(), pinned.getTime());
      await fullCycle(adapter);
      const rowId = byLabel(present()).get("<home>/.cargo/registry/src")!.resourceId;
      const before = store.getResource(rowId)!;
      expect(before.classification.state).toBe("safe");
      // A few more bytes in the block the file already holds: what it reads as grows, what it takes does not.
      writeFileSync(file, Buffer.alloc(3_000, 1));
      utimesSync(file, pinned, pinned);
      clock += DAY_MS;
      const { row, phase } = await stepUntil(adapter, rowId, (candidate) => candidate.bytes.measuredAt === new Date(clock).toISOString());
      expect(phase).not.toBe("classify");
      expect(row.bytes.apparent).not.toBe(before.bytes.apparent);
      expect(row.bytes.private).toBe(before.bytes.private);
      expect(row.lastActivityAt).toBe(before.lastActivityAt);
      expect(row.classification).toMatchObject(UNVERIFIED);
    });

    test("U6b fix 2: a walk that found a size and a newest change where none was known", async () => {
      const adapter = fakeAdapter();
      await fullCycle(adapter);
      const rowId = byLabel(present()).get("<home>/.cargo/registry/src")!.resourceId;
      const known = store.getResource(rowId)!;
      // As stored by a walk that could say nothing of them, with the same facts the next walk finds.
      store.upsertResource({ ...known, bytes: { ...known.bytes, apparent: null, private: null }, lastActivityAt: null });
      storeSafe(rowId, "refetches_from_registry");
      clock += DAY_MS;
      const { row, phase } = await stepUntil(adapter, rowId, (candidate) => candidate.bytes.measuredAt === new Date(clock).toISOString());
      expect(phase).not.toBe("classify");
      expect(row.facts.measure).toEqual(known.facts.measure);
      expect(row.bytes.private).toBe(known.bytes.private);
      expect(row.lastActivityAt).toBe(known.lastActivityAt);
      expect(row.classification).toMatchObject(UNVERIFIED);
    });

    test("U6b fix 2: a walk that found only a newer change", async () => {
      const adapter = fakeAdapter();
      await fullCycle(adapter);
      const rowId = byLabel(present()).get("<home>/.cargo/registry/src")!.resourceId;
      const before = store.getResource(rowId)!;
      expect(before.classification.state).toBe("safe");
      // The same bytes, written again later: only the newest change moves.
      const file = join(home, ".cargo", "registry", "src", "idx", "c");
      const later = new Date(Date.parse(before.lastActivityAt!) + 3_600_000);
      utimesSync(file, later, later);
      clock += DAY_MS;
      const { row, phase } = await stepUntil(adapter, rowId, (candidate) => candidate.bytes.measuredAt === new Date(clock).toISOString());
      expect(phase).not.toBe("classify");
      expect(row.bytes.private).toBe(before.bytes.private);
      expect(row.bytes.apparent).toBe(before.bytes.apparent);
      expect(row.lastActivityAt).not.toBe(before.lastActivityAt);
      expect(row.classification).toMatchObject(UNVERIFIED);
    });

    test("an unchanged owner and the same facts keep what was stored", async () => {
      const adapter = fakeAdapter();
      await fullCycle(adapter);
      const rowId = byLabel(present()).get("<home>/.cargo/registry/src")!.resourceId;
      const before = store.getResource(rowId)!.classification;
      expect(before.state).toBe("safe");
      // A day on, the same item is walked again and finds the same; its owner is unchanged.
      clock += DAY_MS;
      const { row } = await stepUntil(adapter, rowId, (candidate) => candidate.bytes.measuredAt === new Date(clock).toISOString());
      expect(row.classification).toEqual(before);
    });

    test("the same facts stored in another key order are the same facts", async () => {
      const adapter = fakeAdapter();
      await fullCycle(adapter);
      const rowId = byLabel(present()).get("<home>/.cargo/registry/src")!.resourceId;
      // As an older writer may have left them: every object's keys in reverse.
      const reversed = (value: unknown): unknown =>
        value !== null && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value as Record<string, unknown>).reverse().map(([key, inner]) => [key, reversed(inner)]))
          : value;
      const stored = store.getResource(rowId)!;
      store.upsertResource({ ...stored, facts: reversed(stored.facts) as ResourceRecord["facts"] });
      const before = store.getResource(rowId)!.classification;
      expect(before.state).toBe("safe");
      expect(JSON.stringify(store.getResource(rowId)!.facts)).not.toBe(JSON.stringify(stored.facts));
      clock += DAY_MS;
      const { row } = await stepUntil(adapter, rowId, (candidate) => candidate.bytes.measuredAt === new Date(clock).toISOString());
      expect(row.classification).toEqual(before);
    });

    test("a process row whose owner changed", async () => {
      const adapter = fakeAdapter();
      const started = clock - 600_000;
      const proc = (pid: number, ppid: number, command: string) => ({
        pid,
        ppid,
        uid: process.getuid?.() ?? 501,
        startedAtMs: started,
        command,
        rssBytes: 1,
        shell: false,
        stdioMcpServer: false,
      });
      const sessions = fakeSessions([{ sessionId: "s-codex", pid: 10, startedAtMs: started }], [{ ...view("s-codex", clock - 600_000), agent: "codex" }]);
      // Its parent is not in the first snapshot, so nothing lends it an owner yet.
      const cwd = () => new Map([[13, join(temp, "live-git-1", "case")]]);
      adapter.snapshot = { takenAtMs: clock, processes: [proc(13, 10, "node:pytest")], cwd: cwd(), text: new Map(), open: new Map() };
      await fullCycle(adapter, {}, sessions);
      const worker = present().find((row) => row.kind === "process")!;
      expect(worker.owner.sessionId).toBeNull();
      storeSafe(worker.resourceId, "refetches_from_registry");
      clock += 60_000;
      adapter.snapshot = { takenAtMs: clock, processes: [proc(10, 1, "codex"), proc(13, 10, "node:pytest")], cwd: cwd(), text: new Map(), open: new Map() };
      const { row, phase } = await stepUntil(adapter, worker.resourceId, (candidate) => candidate.owner.sessionId === "s-codex", sessions);
      expect(phase).not.toBe("classify");
      expect(row.classification).toMatchObject(UNVERIFIED);
      expect(row.fix).toBeNull();
    });

    test("a flagged row whose folder went between the sweep and its walk", async () => {
      const adapter = fakeAdapter();
      await fullCycle(adapter);
      const cargo = join(home, ".cargo", "registry", "src");
      const rowId = byLabel(present()).get("<home>/.cargo/registry/src")!.resourceId;
      clock += 60_000;
      // Step a fresh cycle past its sweep, so the row is still present when the folder goes.
      for (let pass = 0; pass < 400; pass += 1) {
        const result = await runScanPass({ store, adapter, context: context(), now, budgetMs: 0 });
        if (result.phase === "classify") break;
      }
      storeSafe(rowId, "refetches_from_registry");
      const row = store.getResource(rowId)!;
      store.upsertResource({ ...row, facts: { ...row.facts, remeasure: true } });
      rmSync(cargo, { recursive: true, force: true });
      const result = await runScanPass({ store, adapter, context: context(), now, budgetMs: 0 });
      expect(result.phase).toBe("classify");
      const after = store.getResource(rowId)!;
      expect(after.goneAt).toBeNull();
      expect(after.facts.remeasure).toBeUndefined();
      expect(after.classification).toMatchObject(UNVERIFIED);
    });
  });

  test("a keep list entry written through a symlink keeps the folder it names", async () => {
    const cargo = join(home, ".cargo", "registry", "src");
    const link = join(base, "kept-link");
    symlinkSync(cargo, link);
    writeFileSync(join(base, "seorak", "keep.json"), JSON.stringify({ version: 1, paths: [link] }));
    await fullCycle(fakeAdapter());
    expect(byLabel(present()).get("<home>/.cargo/registry/src")!.classification).toMatchObject({ state: "protected", reasons: ["keep_list"] });
  });

  test("never removes, moves, or renames anything it scans", async () => {
    const before = readdirSync(temp).sort();
    await fullCycle(fakeAdapter());
    expect(readdirSync(temp).sort()).toEqual(before);
    expect(existsSync(join(alpha, "node_modules", "a", "i.js"))).toBe(true);
    expect(existsSync(join(alpha, ".claude", "worktrees", "wt1", "package.json"))).toBe(true);
  });

  describe("audit of R2 (266eaefa), L3: an owner the history no longer answers for keeps the row from reading safe", () => {
    const OWNER = "33333333-aaaa-4bbb-8ccc-000000000003";
    const CARGO = "<home>/.cargo/registry/src";
    const HOST = { pid: 4401, startedAtMs: 0 };

    /** The fake snapshot with the owner's host running, or with no process at all. */
    function snapshotWith(running: boolean): ProcessSnapshot {
      const processes = running
        ? [{ pid: HOST.pid, ppid: 1, uid: process.getuid?.() ?? 501, startedAtMs: HOST.startedAtMs, command: "claude", rssBytes: 1, shell: false, stdioMcpServer: false }]
        : [];
      return { takenAtMs: clock, processes, cwd: new Map(), text: new Map(), open: new Map() };
    }

    /**
     * The cargo row, safe from a first cycle, then owned by a session recorded live, as an earlier owners phase
     * left it, and a cycle with the session's view and host running confirming that.
     */
    async function ownedLive(adapter: FakeAdapter): Promise<{ sessions: FakeSessions; rowId: string }> {
      HOST.startedAtMs = clock - 3_600_000;
      const sessions = fakeSessions([{ sessionId: OWNER, pid: HOST.pid, startedAtMs: HOST.startedAtMs }], [view(OWNER, clock - 60 * 86_400_000)]);
      await fullCycle(adapter, {}, sessions);
      const row = byLabel(present()).get(CARGO)!;
      expect(row.classification.state).toBe("safe");
      store.upsertResource({ ...row, owner: { sessionId: OWNER, agent: "claude-code", attribution: "recorded", state: "live", command: null } });
      adapter.snapshot = snapshotWith(true);
      clock += 60_000;
      await fullCycle(adapter, {}, sessions);
      const confirmed = store.getResource(row.resourceId)!;
      expect(confirmed.owner).toMatchObject({ sessionId: OWNER, state: "live" });
      expect(confirmed.classification).toMatchObject({ state: "needs_review", reasons: expect.arrayContaining(["in_use"]) });
      return { sessions, rowId: row.resourceId };
    }

    test("(a) its view is gone while its host runs: live, and the row is held in_use", async () => {
      const adapter = fakeAdapter();
      const { sessions, rowId } = await ownedLive(adapter);
      sessions.views.delete(OWNER);
      clock += 60_000;
      await fullCycle(adapter, {}, sessions);
      const row = store.getResource(rowId)!;
      expect(row.owner.state).toBe("live");
      expect(row.classification.state).not.toBe("safe");
      expect(row.classification).toMatchObject({ state: "needs_review", reasons: expect.arrayContaining(["in_use"]) });
      expect(row.fix).not.toBe("clean");
    });

    test("(b) a read that failed, no host running for it: the live state is kept, and the row is held in_use", async () => {
      const adapter = fakeAdapter();
      const { sessions, rowId } = await ownedLive(adapter);
      // As the real reader fails: during the read that meets the session's stored time, so readFailed is asked after it.
      sessions.untrusted.add(OWNER);
      adapter.snapshot = snapshotWith(false);
      clock += 60_000;
      await fullCycle(adapter, {}, sessions);
      const row = store.getResource(rowId)!;
      expect(row.owner.state).toBe("live");
      expect(row.classification.state).not.toBe("safe");
      expect(row.classification).toMatchObject({ state: "needs_review", reasons: expect.arrayContaining(["in_use"]) });
      expect(row.fix).not.toBe("clean");
    });

    test("(b) a read that failed in a cycle with no process snapshot: the live state is kept", async () => {
      const adapter = fakeAdapter();
      const { sessions, rowId } = await ownedLive(adapter);
      sessions.untrusted.add(OWNER);
      adapter.snapshot = null;
      clock += 60_000;
      await fullCycle(adapter, {}, sessions);
      expect(store.getResource(rowId)!.owner.state).toBe("live");
    });

    test("(d) a read that failed keeps an ended owner ended: a lifecycle row with no readable end is held unverified, not safe", async () => {
      // Every temp entry the scanner keeps is a group row, which has no owner; alpha/dist is a path row of a lifecycle kind.
      // A month on, as the quiet-month test runs: a birth time cannot be set back, so the clock moves past it.
      const dist = join(alpha, "dist");
      const written = new Date(clock - 40 * 86_400_000);
      for (const path of [join(dist, "a.js"), dist]) utimesSync(path, written, written);
      clock = Date.now() + 31 * 86_400_000;
      const adapter = fakeAdapter();
      const sessions = fakeSessions([], [view(OWNER, clock - 2 * 86_400_000, clock - 2 * 86_400_000)]);
      await fullCycle(adapter, {}, sessions);
      const found = byLabel(present()).get("alpha/dist")!;
      expect(found.classification).toMatchObject({ state: "safe", reasons: ["rebuilds_from_source"] });
      store.upsertResource({ ...found, owner: { sessionId: OWNER, agent: "claude-code", attribution: "recorded", state: "ended", command: null } });
      clock += 60_000;
      await fullCycle(adapter, {}, sessions);
      // Its owner ended two days ago and nothing inside is newer: the owned path opens it.
      const ended = store.getResource(found.resourceId)!;
      expect(ended.owner.state).toBe("ended");
      expect(ended.classification).toMatchObject({ state: "safe", reasons: ["rebuilds_from_source"] });
      // The history still holds the session, but no read can trust its times: the classify step's read gives no end either.
      sessions.untrusted.add(OWNER);
      clock += 60_000;
      await fullCycle(adapter, {}, sessions);
      const row = store.getResource(found.resourceId)!;
      expect(row.owner.state).toBe("ended");
      expect(row.classification).toMatchObject({ state: "needs_review", reasons: expect.arrayContaining(["unverified"]) });
      expect(row.fix).not.toBe("clean");
    });

    test("(e) control: a read that failed elsewhere still answers for a session it holds, and that view moves the state", async () => {
      const adapter = fakeAdapter();
      const { sessions, rowId } = await ownedLive(adapter);
      sessions.views.set(OWNER, view(OWNER, clock - 2 * 86_400_000, clock - 2 * 86_400_000));
      const OTHER = "88888888-aaaa-4bbb-8ccc-000000000008";
      const dist = byLabel(present()).get("alpha/dist")!;
      store.upsertResource({ ...dist, owner: { sessionId: OTHER, agent: "claude-code", attribution: "recorded", state: "live", command: null } });
      sessions.untrusted.add(OTHER);
      adapter.snapshot = snapshotWith(false);
      clock += 60_000;
      await fullCycle(adapter, {}, sessions);
      expect(store.getResource(rowId)!.owner.state).toBe("ended");
    });

    test("(f) a read that failed, an owner recorded ended, its host running again: live, and the row is held in_use", async () => {
      const adapter = fakeAdapter();
      const { sessions, rowId } = await ownedLive(adapter);
      store.upsertResource({ ...store.getResource(rowId)!, owner: { sessionId: OWNER, agent: "claude-code", attribution: "recorded", state: "ended", command: null } });
      sessions.untrusted.add(OWNER);
      clock += 60_000;
      await fullCycle(adapter, {}, sessions);
      const row = store.getResource(rowId)!;
      expect(row.owner.state).toBe("live");
      expect(row.classification).toMatchObject({ state: "needs_review", reasons: expect.arrayContaining(["in_use"]) });
    });

    test("(c) control: a read that did not fail and holds no such session, no host running, reads unknown", async () => {
      const adapter = fakeAdapter();
      const { sessions, rowId } = await ownedLive(adapter);
      sessions.views.delete(OWNER);
      adapter.snapshot = snapshotWith(false);
      clock += 60_000;
      await fullCycle(adapter, {}, sessions);
      expect(store.getResource(rowId)!.owner.state).toBe("unknown");
    });

    describe("re-audit of 20796620: a failed host read, a source that cannot say, and the real reader's shapes", () => {
      const H = 3_600_000;
      const D = 24 * H;
      const SID = "44444444-aaaa-4bbb-8ccc-000000000004";
      const BAD = "55555555-aaaa-4bbb-8ccc-000000000005";
      const LIVE = "77777777-aaaa-4bbb-8ccc-000000000007";
      const iso = (ms: number) => new Date(ms).toISOString();

      /** Readers with no readFailed, as a caller outside the typecheck (a script) may pass. */
      function cannotSay(sessions: FakeSessions): () => HistorySessions {
        return () => {
          const reader: Partial<HistorySessions> = sessions.open();
          delete reader.readFailed;
          return reader as HistorySessions;
        };
      }

      test("F2, probe R4b: the processes phase's host read fails while the host runs, the owners step's read works: live, and the row is held in_use", async () => {
        const adapter = fakeAdapter();
        const { sessions, rowId } = await ownedLive(adapter);
        // The host still runs, and the history holds the owner idle with no end; only the host read fails.
        sessions.hostsFail = true;
        clock += 60_000;
        await fullCycle(adapter, {}, sessions);
        const row = store.getResource(rowId)!;
        expect(row.owner.state).toBe("live");
        expect(row.classification).toMatchObject({ state: "needs_review", reasons: expect.arrayContaining(["in_use"]) });
        expect(row.fix).not.toBe("clean");
      });

      test("F2: the processes phase opens no reader and the owners step opens one: no hosts to go by, so the live owner stays live, held in_use", async () => {
        const adapter = fakeAdapter();
        const { sessions, rowId } = await ownedLive(adapter);
        // A cycle's first open is the processes phase's: as when the history is busy at that open and not at the next.
        let opens = 0;
        clock += 60_000;
        await fullCycle(adapter, {}, () => (++opens === 1 ? null : sessions.open()));
        expect(opens).toBeGreaterThan(1);
        const row = store.getResource(rowId)!;
        expect(row.owner.state).toBe("live");
        expect(row.classification).toMatchObject({ state: "needs_review", reasons: expect.arrayContaining(["in_use"]) });
      });

      test("F4: a source with no readFailed counts as a read that failed: an owner the history does not answer for keeps its live state, held in_use", async () => {
        const adapter = fakeAdapter();
        const { sessions, rowId } = await ownedLive(adapter);
        sessions.views.delete(OWNER);
        adapter.snapshot = snapshotWith(false);
        clock += 60_000;
        await fullCycle(adapter, {}, cannotSay(sessions));
        const row = store.getResource(rowId)!;
        expect(row.owner.state).toBe("live");
        expect(row.classification).toMatchObject({ state: "needs_review", reasons: expect.arrayContaining(["in_use"]) });
      });

      test("F4: nor is such a source's host read taken as read: an idle owner the history holds, its host gone, stays live, held in_use", async () => {
        const adapter = fakeAdapter();
        const { sessions, rowId } = await ownedLive(adapter);
        adapter.snapshot = snapshotWith(false);
        clock += 60_000;
        await fullCycle(adapter, {}, cannotSay(sessions));
        const row = store.getResource(rowId)!;
        expect(row.owner.state).toBe("live");
        expect(row.classification).toMatchObject({ state: "needs_review", reasons: expect.arrayContaining(["in_use"]) });
      });

      test("F4 control: the same with a source that says: the host read works, sees the host bound and gone, and the owner reads ended", async () => {
        const adapter = fakeAdapter();
        const { sessions, rowId } = await ownedLive(adapter);
        adapter.snapshot = snapshotWith(false);
        clock += 60_000;
        await fullCycle(adapter, {}, sessions);
        expect(store.getResource(rowId)!.owner.state).toBe("ended");
      });

      /** Cargo's and alpha/dist's rows, a month on so alpha/dist reads safe with no owner. */
      async function rows() {
        clock = Date.now() + 3 * D;
        const dist = join(alpha, "dist");
        const written = new Date(clock - 40 * D);
        for (const path of [join(dist, "a.js"), dist]) utimesSync(path, written, written);
        const adapter = fakeAdapter();
        await fullCycle(adapter, {}, null);
        const found = byLabel(present());
        return { adapter, cargoId: found.get(CARGO)!.resourceId, distId: found.get("alpha/dist")!.resourceId };
      }
      const setOwner = (id: string, owner: ResourceRecord["owner"]) => store.upsertResource({ ...store.getResource(id)!, owner });
      const recorded = (sessionId: string | null, state: ResourceRecord["owner"]["state"]): ResourceRecord["owner"] => ({
        sessionId,
        agent: "claude-code",
        attribution: "recorded",
        state,
        command: null,
      });
      async function cycle(adapter: PlatformAdapter, sessions: FakeSessions | (() => HistorySessions | null)) {
        clock += 60_000;
        await fullCycle(adapter, {}, sessions);
      }
      /** A real history under the test's folder: BAD, with a recorded host and a stored time no reader can trust, and LIVE, readable. */
      function realHistory(): string {
        const dir = join(base, "history");
        mkdirSync(dir, { recursive: true });
        openLocalHistory(dir).close();
        const start = (sessionId: string, atMs: number) =>
          ({ kind: "session.start", eventId: `${sessionId}-start`, sessionId, at: iso(atMs), repoId: "a".repeat(64), repoLabel: "alpha", agent: "claude-code", agentVersion: "1.0.0" }) as never;
        appendLocalEvents([start(BAD, clock - 4 * H), start(LIVE, clock - 4 * H)], dir, clock);
        recordLocalSessionPid({ sessionId: BAD, pid: 4601, startedAtMs: clock - 5 * H, source: "hook" }, { directory: dir, nowMs: clock, replaceExisting: true });
        const writer = openLocalHistory(dir);
        try {
          writer.prepare("UPDATE local_session SET last_event_at = ? WHERE session_id = ?").run("garbage", BAD);
        } finally {
          writer.close();
        }
        return dir;
      }

      test("F6, K1: after a read that failed, an owner with no session id is unknown, whatever it was", async () => {
        const { adapter, cargoId, distId } = await rows();
        setOwner(cargoId, recorded(null, "live"));
        // The read fails for the session another row on the page names, which keeps that row's owner as it was.
        setOwner(distId, recorded(SID, "live"));
        const sessions = fakeSessions([], []);
        sessions.untrusted.add(SID);
        await cycle(adapter, sessions);
        expect(store.getResource(cargoId)!.owner.state).toBe("unknown");
        expect(store.getResource(distId)!.owner.state).toBe("live");
      });

      test("F6, K2: a read that fails yet returns another session's view still keeps the owner it left out (the real reader)", async () => {
        const { adapter, cargoId, distId } = await rows();
        const dir = realHistory();
        setOwner(cargoId, recorded(BAD, "live"));
        setOwner(distId, recorded(LIVE, "ended"));
        await cycle(adapter, () => openHistorySessions(dir));
        const cargo = store.getResource(cargoId)!;
        expect(cargo.owner.state).toBe("live");
        expect(cargo.classification).toMatchObject({ state: "needs_review", reasons: expect.arrayContaining(["in_use"]) });
        // LIVE's view came back from that read, idle with no end and no host recorded: it moves its owner, so the answer was not empty.
        expect(store.getResource(distId)!.owner.state).toBe("unknown");
      });

      test("F6, K3: a read that did not fail, no process snapshot, the session absent: unknown, not kept", async () => {
        const { adapter, cargoId } = await rows();
        setOwner(cargoId, recorded(SID, "live"));
        adapter.snapshot = null;
        await cycle(adapter, fakeSessions([], []));
        expect(store.getResource(cargoId)!.owner.state).toBe("unknown");
      });

      test("F6, K4: a read that failed keeps archived as it keeps ended", async () => {
        const { adapter, cargoId } = await rows();
        setOwner(cargoId, recorded(SID, "archived"));
        const sessions = fakeSessions([], []);
        sessions.untrusted.add(SID);
        await cycle(adapter, sessions);
        expect(store.getResource(cargoId)!.owner.state).toBe("archived");
      });

      test("F6, K5: a read that failed keeps a lineage owner's ended, so its row is unverified, not safe (the real reader)", async () => {
        const { adapter, distId } = await rows();
        const dir = realHistory();
        setOwner(distId, { sessionId: BAD, agent: "claude-code", attribution: "lineage", state: "ended", command: null });
        await cycle(adapter, () => openHistorySessions(dir));
        const row = store.getResource(distId)!;
        expect(row.owner.state).toBe("ended");
        expect(row.classification).toMatchObject({ state: "needs_review", reasons: expect.arrayContaining(["unverified"]) });
      });

      test("F6, K6 (RF1): the exact host read fails alone and the capped read misses the owner's binding: no hosts are taken, so the idle owner stays live, held in_use", async () => {
        const { adapter, cargoId } = await rows();
        const startedAtMs = clock - 5 * H;
        const filler = Array.from({ length: 1_000 }, (_, i) => ({ sessionId: `s-filler-${String(i).padStart(4, "0")}`, pid: 50_000 + i, startedAtMs: clock - D }));
        const sessions = fakeSessions([...filler, { sessionId: SID, pid: 4_801, startedAtMs }], [view(SID, clock - 4 * H)]);
        setOwner(cargoId, recorded(SID, "live"));
        const host: ProcessRecord = { pid: 4_801, ppid: 1, uid: process.getuid?.() ?? 501, startedAtMs, command: "claude", rssBytes: 1, shell: false, stdioMcpServer: false };
        adapter.snapshot = { takenAtMs: clock, processes: [host], cwd: new Map(), text: new Map(), open: new Map() };
        // Each reader's exact read fails, and says so; its capped read works.
        const exactFails = (): HistorySessions => {
          const reader = sessions.open();
          let failed = false;
          return {
            ...reader,
            hostBindingsFor: () => {
              failed = true;
              return null;
            },
            readFailed: () => failed || reader.readFailed(),
          };
        };
        await cycle(adapter, exactFails);
        const cargo = store.getResource(cargoId)!;
        expect(cargo.owner.state).toBe("live");
        expect(cargo.classification).toMatchObject({ state: "needs_review", reasons: expect.arrayContaining(["in_use"]) });
      });
    });
  });
});

describe("ResourceScanner", () => {
  test("opens its own store in the Seorak folder and runs passes", async () => {
    const directory = join(base, "scanner-dir");
    const scanner = new ResourceScanner({ directory, adapter: fakeAdapter(), context: () => context(), now, budgetMs: 60_000 });
    let result = await scanner.tick();
    for (let i = 0; i < 20 && result !== null && !result.cycleCompleted; i += 1) result = await scanner.tick();
    expect(result?.cycleCompleted).toBe(true);
    expect(existsSync(resourcesDatabasePath(directory))).toBe(true);
    expect(scanner.disabledReason).toBeNull();
    scanner.close();
  });

  test("any throw disables it, records why, and later ticks do nothing", async () => {
    const directory = join(base, "scanner-dir");
    const adapter = fakeAdapter();
    adapter.measureMany = async () => {
      throw new Error("adapter exploded");
    };
    const scanner = new ResourceScanner({ directory, adapter, context: () => context(), now, budgetMs: 60_000 });
    let result = await scanner.tick();
    for (let i = 0; i < 20 && result !== null; i += 1) result = await scanner.tick();
    expect(result).toBeNull();
    expect(scanner.disabledReason).toContain("adapter exploded");
    expect(await scanner.tick()).toBeNull();
    scanner.close();
    const reopened = openResourceStore({ directory });
    if (!reopened.ok) throw new Error(reopened.reason);
    expect(reopened.store.readState("scanner")).toMatchObject({ status: "disabled", reason: expect.stringContaining("adapter exploded") });
    reopened.store.close();
  });

  test("a platform with no adapter is disabled with a reason, not a crash", async () => {
    const scanner = new ResourceScanner({ directory: join(base, "scanner-dir"), adapter: null, context: () => context(), now });
    expect(await scanner.tick()).toBeNull();
    expect(scanner.disabledReason).toMatch(/no platform adapter/);
    scanner.close();
  });

  test("F2 + F3: defaultDiscoveryContext reads repos.json from the store directory and ignores non-string repoLabel", () => {
    const storeDir = dirname(store.path);
    const otherDir = join(base, "other-seorak-dir");
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(
      join(storeDir, "repos.json"),
      JSON.stringify({
        r1: { toplevel: join(base, "repo-alpha"), repoLabel: true, lastSeenAt: "2026-12-06T12:00:00.000Z" },
        r2: { toplevel: join(base, "repo-beta"), repoLabel: "", lastSeenAt: "2026-12-06T12:00:00.000Z" },
        r3: { toplevel: join(base, "repo-gamma"), repoLabel: "custom-gamma", lastSeenAt: "2026-12-06T12:00:00.000Z" },
      }),
    );
    const prev = process.env.SEORAK_DIR;
    process.env.SEORAK_DIR = otherDir;
    try {
      const ctx = defaultDiscoveryContext(fakeAdapter(), store);
      expect(ctx.repos).toEqual([
        { repoId: "r1", repoLabel: "repo-alpha", toplevel: join(base, "repo-alpha") },
        { repoId: "r2", repoLabel: "repo-beta", toplevel: join(base, "repo-beta") },
        { repoId: "r3", repoLabel: "custom-gamma", toplevel: join(base, "repo-gamma") },
      ]);
    } finally {
      if (prev === undefined) delete process.env.SEORAK_DIR;
      else process.env.SEORAK_DIR = prev;
    }
  });
});

describe("Step 3 Part 2 (refreshLeaks in finish) and B1 re-check R3 (classify snapshot refresh)", () => {
  const HOUR_MS = 60 * 60_000;

  function pastQuietWindow(): void {
    clock = Date.now() + 3 * DAY_MS;
  }

  function groupByLabel(label: string): ResourceRecord {
    const found = byLabel(present()).get(label);
    if (found === undefined) throw new Error(`missing group ${label}`);
    return found;
  }

  test("finish persists 7d leak findings, derives learnedTempPatterns, and promotes the pattern on the next cycle", async () => {
    const adapter = fakeAdapter();
    for (let i = 0; i < 360; i += 1) {
      touch(join(temp, `acme-e2e-${String(i).padStart(4, "0")}`, "f"), 100);
    }
    // Pin birth window so both macOS (birthtime) and Linux (firstSeenMs) sit 3 hours before finish.
    const birthBase = Date.now();
    clock = birthBase;
    await fullCycle(adapter);

    const cmdStart = birthBase - 60_000;
    const cmdEnd = birthBase + 60_000;
    store.db.prepare("UPDATE temp_member SET born_ms = ? WHERE name LIKE 'acme-e2e-%'").run(birthBase);
    const commands: CommandWindow[] = [
      {
        commandRunId: "cmd-leak-1",
        command: "node:vitest",
        repoId: "r".repeat(64),
        repoLabel: "alpha",
        sessionId: "ses-leak-1",
        agent: "claude-code",
        startedAtMs: cmdStart,
        endedAtMs: cmdEnd,
      },
    ];
    const sessions = fakeSessions([], []);
    sessions.runs = commands;
    clock = birthBase + 3 * HOUR_MS;
    await fullCycle(adapter, {}, sessions);

    expect(sessions.closed).toBe(sessions.opened);
    const leaks = listLeaks(store, 7);
    const acme = leaks.find((finding) => finding.pattern === "acme-e2e-*");
    expect(acme).toBeDefined();
    expect(acme!.tracedTo).toEqual({
      repoId: "r".repeat(64),
      project: "alpha",
      command: "node:vitest",
      sessionIds: ["ses-leak-1"],
      confidence: "joined",
    });

    const learned = learnedTempPatternsFrom(store.readState("learnedTempPatterns"));
    expect(learned).toContain("acme-e2e-*");

    // Next cycle loads learnedTempPatterns and promotes acme-e2e-* out of "other temp entries".
    clock += 60_000;
    await fullCycle(adapter, { learnedTempPatterns: learned }, sessions);
    expect(byLabel(present()).get("$TMP/acme-e2e-*")).toMatchObject({
      kind: "temp_dir",
      tool: "test-harness",
      group: { members: 360 },
    });
  });

  test("Q1 Option A: finish skips refreshLeaks when history.sqlite reports readFailed, keeping existing findings intact", async () => {
    const adapter = fakeAdapter();
    for (let i = 0; i < 360; i += 1) {
      touch(join(temp, `acme-e2e-${String(i).padStart(4, "0")}`, "f"), 100);
    }
    const birthBase = Date.now();
    clock = birthBase;
    await fullCycle(adapter);
    store.db.prepare("UPDATE temp_member SET born_ms = ? WHERE name LIKE 'acme-e2e-%'").run(birthBase);

    const existing: LeakRecord = {
      leakId: `leak_${"1".repeat(32)}`,
      windowDays: 7,
      pattern: "acme-e2e-*",
      kind: "temp_dir",
      tool: "test-harness",
      repoId: "r".repeat(64),
      repoLabel: "alpha",
      command: "node:vitest",
      sessionIds: ["ses-keep-1"],
      confidence: "joined",
      bornPerDay: 60,
      bytesPerDay: 1_000_000,
      survivalRate: 1,
      firstSeenAt: new Date(birthBase - DAY_MS).toISOString(),
      lastBornAt: new Date(birthBase).toISOString(),
      status: "open",
      fix: null,
      fingerprint: "a".repeat(64),
      computedAt: new Date(birthBase + HOUR_MS).toISOString(),
    };
    store.upsertLeak(existing);

    const sessions = fakeSessions([], []);
    const failingCommandsOpener = (): HistorySessions => {
      const reader = sessions.open();
      let failed = false;
      return {
        ...reader,
        commands: () => {
          failed = true;
          return [];
        },
        readFailed: () => failed || reader.readFailed(),
      };
    };

    clock = birthBase + 3 * HOUR_MS;
    await fullCycle(adapter, {}, failingCommandsOpener);

    expect(sessions.closed).toBe(sessions.opened);
    const leaks = store.listLeakRecords(7);
    expect(leaks).toEqual([existing]);
  });

  test("finish runs refreshLeaks with empty commands when sessions is absent", async () => {
    const adapter = fakeAdapter();
    for (let i = 0; i < 360; i += 1) {
      touch(join(temp, `solo-leak-${String(i).padStart(4, "0")}`, "f"), 100);
    }
    const birthBase = Date.now();
    clock = birthBase;
    await fullCycle(adapter);
    store.db.prepare("UPDATE temp_member SET born_ms = ? WHERE name LIKE 'solo-leak-%'").run(birthBase);
    clock = birthBase + 3 * HOUR_MS;
    await fullCycle(adapter, {}, null);

    const leaks = listLeaks(store, 7);
    expect(leaks.find((finding) => finding.pattern === "solo-leak-*")).toMatchObject({
      tracedTo: { repoId: null, command: null, confidence: "pattern" },
    });
    expect(learnedTempPatternsFrom(store.readState("learnedTempPatterns"))).toContain("solo-leak-*");
  });

  test("fault isolation: an error inside refreshLeaks never disables the scanner or blocks cycle completion", async () => {
    const adapter = fakeAdapter();
    for (let i = 0; i < 360; i += 1) {
      touch(join(temp, `boom-leak-${String(i).padStart(4, "0")}`, "f"), 100);
    }
    const birthBase = Date.now();
    clock = birthBase;
    await fullCycle(adapter);
    store.db.prepare("UPDATE temp_member SET born_ms = ? WHERE name LIKE 'boom-leak-%'").run(birthBase);

    const originalUpsertLeak = store.upsertLeak.bind(store);
    const upsertSpy = vi.spyOn(store, "upsertLeak").mockImplementation(() => {
      throw new Error("simulated leak write failure");
    });
    try {
      clock = birthBase + 3 * HOUR_MS;
      const done = await fullCycle(adapter);
      expect(done.cycleCompleted).toBe(true);
      expect(upsertSpy).toHaveBeenCalled();
      expect(store.readState("pass")).toMatchObject({ completedAt: new Date(clock).toISOString() });
    } finally {
      upsertSpy.mockImplementation(originalUpsertLeak);
    }
  });

  test("R3: after an 11-minute gap between processes and classifyGroups, classify refreshes the snapshot and counts eligible members", async () => {
    const adapter = fakeAdapter();
    pastQuietWindow();
    const emptyHome = join(base, "empty-home");
    mkdirSync(emptyHome, { recursive: true });
    const groupOnly = context({ home: emptyHome, repos: [] });
    let snapshots = 0;
    const origSnap = adapter.processSnapshot;
    adapter.processSnapshot = async (options) => {
      snapshots += 1;
      return origSnap(options);
    };

    let advanced = false;
    for (let pass = 0; pass < 400; pass += 1) {
      const result = await runScanPass({ store, adapter, context: groupOnly, now, budgetMs: 0 });
      if (!advanced && result.phase === "owners") {
        clock += 11 * 60_000;
        advanced = true;
      }
      if (result.cycleCompleted) break;
    }
    expect(advanced).toBe(true);
    expect(snapshots).toBe(2);
    expect(groupByLabel("$TMP/live-*")).toMatchObject({
      classification: { state: "safe" },
      group: { members: 2, eligible: 2 },
    });
  });

  test("R3: refreshed snapshot in classifyGroups sees a process newly holding a temp member", async () => {
    const adapter = fakeAdapter();
    pastQuietWindow();
    const emptyHome = join(base, "empty-home-busy");
    mkdirSync(emptyHome, { recursive: true });
    const groupOnly = context({ home: emptyHome, repos: [] });
    let advanced = false;
    for (let pass = 0; pass < 400; pass += 1) {
      const result = await runScanPass({ store, adapter, context: groupOnly, now, budgetMs: 0 });
      if (!advanced && result.phase === "owners") {
        clock += 11 * 60_000;
        adapter.snapshot = {
          takenAtMs: clock,
          processes: [{ pid: 9_200, ppid: 1, uid: process.getuid?.() ?? 501, startedAtMs: clock - 1_000, command: "node", rssBytes: 1, shell: false, stdioMcpServer: false }],
          cwd: new Map([[9_200, join(temp, "live-git-1")]]),
          text: new Map(),
          open: new Map(),
        };
        advanced = true;
      }
      if (result.cycleCompleted) break;
    }
    expect(groupByLabel("$TMP/live-*")).toMatchObject({
      classification: { state: "safe" },
      group: { members: 2, eligible: 1 },
    });
  });

  test("R3: a null, throwing, or timed-out refresh snapshot fails closed without throwing", async () => {
    const modes: Array<[string, () => Promise<ProcessSnapshot | null>]> = [
      ["returns null", async () => null],
      ["throws", async () => { throw new Error("lsof exploded"); }],
      ["hangs past timeout", () => new Promise<ProcessSnapshot | null>(() => {})],
    ];
    for (const [label, failingRefresh] of modes) {
      const adapter = fakeAdapter();
      pastQuietWindow();
      const origSnap = adapter.processSnapshot;
      let calls = 0;
      adapter.processSnapshot = async (options) => {
        calls += 1;
        return calls === 1 ? origSnap(options) : failingRefresh();
      };
      let advanced = false;
      let completed = false;
      for (let pass = 0; pass < 400; pass += 1) {
        const result = await runScanPass({ store, adapter, context: context(), now, budgetMs: 0 });
        if (!advanced && result.phase === "classify" && store.readState("cycle") !== null) {
          const cycleState = store.readState("cycle") as { classifyAfter?: string | null };
          if (cycleState.classifyAfter !== null && cycleState.classifyAfter !== undefined) {
            clock += 11 * 60_000;
            advanced = true;
          }
        }
        if (result.cycleCompleted) {
          completed = true;
          break;
        }
      }
      expect(advanced, label).toBe(true);
      expect(completed, label).toBe(true);
      expect(groupByLabel("$TMP/live-*"), label).toMatchObject({
        classification: { state: "needs_review", reasons: ["unverified"] },
        group: { members: 2, eligible: null },
      });
      clock += 60_000;
    }
  });

  test("R3: never calls processSnapshot during classify when processes: false", async () => {
    const adapter = fakeAdapter();
    pastQuietWindow();
    let calls = 0;
    adapter.processSnapshot = async () => {
      calls += 1;
      return adapter.snapshot;
    };
    let completed = false;
    for (let pass = 0; pass < 400; pass += 1) {
      const result = await runScanPass({ store, adapter, context: context(), now, budgetMs: 0, processes: false });
      if (result.cycleCompleted) {
        completed = true;
        break;
      }
    }
    expect(completed).toBe(true);
    expect(calls).toBe(0);
    expect(groupByLabel("$TMP/live-*")).toMatchObject({
      classification: { state: "needs_review", reasons: ["unverified"] },
      group: { members: 2, eligible: null },
    });
  });

  test("R3: refresh enforces the 1_000 ms timeout floor and counts R1 age from askedAtMs before processSnapshot starts", async () => {
    const runRefresh = async (refreshDurationMs: number) => {
      const adapter = fakeAdapter();
      pastQuietWindow();
      const timeouts: number[] = [];
      let calls = 0;
      const origSnap = adapter.processSnapshot;
      adapter.processSnapshot = async (options) => {
        calls += 1;
        timeouts.push(options.timeoutMs);
        const snap = await origSnap(options);
        if (calls >= 2) clock += refreshDurationMs;
        return snap;
      };
      const tableReads: number[] = [];
      let advanced = false;
      for (let pass = 0; pass < 400; pass += 1) {
        const result = await runScanPass({
          store,
          adapter,
          context: context(),
          now,
          budgetMs: 0,
          processTable: async (timeoutMs) => {
            tableReads.push(timeoutMs);
            return [];
          },
        });
        if (!advanced && result.phase === "classify") {
          const cycleState = store.readState("cycle") as { classifyAfter?: string | null } | null;
          if (cycleState?.classifyAfter !== null && cycleState?.classifyAfter !== undefined) {
            clock += 11 * 60_000;
            advanced = true;
          }
        }
        if (result.cycleCompleted) break;
      }
      return { calls, timeouts, tableReads };
    };

    const fast = await runRefresh(1_000);
    expect(fast.calls).toBe(2);
    expect(fast.timeouts[1]).toBe(1_000);
    expect(fast.tableReads).toHaveLength(0);

    clock += 60_000;
    const slow = await runRefresh(OWNER_TABLE_MAX_AGE_MS + 1);
    expect(slow.calls).toBe(2);
    expect(slow.timeouts[1]).toBe(1_000);
    expect(slow.tableReads.length).toBeGreaterThanOrEqual(1);
    expect(slow.tableReads.every((ms) => ms === 1_000)).toBe(true);
  });
});

describe("exact boundSessionIds in ownersStep and legacy CycleState.hosts", () => {
  const H = 60 * 60_000;
  const OLD_SESSION = "88888888-aaaa-4bbb-8ccc-000000000001";
  const LIVE_SESSION = "88888888-aaaa-4bbb-8ccc-000000000002";
  const UNKNOWN_SESSION = "88888888-aaaa-4bbb-8ccc-000000000003";
  const ENDED_SESSION = "88888888-aaaa-4bbb-8ccc-000000000004";
  const MISSING_VIEW_SESSION = "88888888-aaaa-4bbb-8ccc-000000000005";

  test("real history.sqlite: an older session past row 1,000 whose host exited (pid absent from ps) still reads ended", async () => {
    const historyDir = join(base, "real-history-1050");
    mkdirSync(historyDir, { recursive: true });
    const repoId = "a".repeat(64);
    const oldAt = new Date(clock - 10 * DAY_MS).toISOString();
    const startEvent = (sessionId: string, at: string) => ({
      kind: "session.start" as const,
      eventId: `${sessionId}-start`,
      sessionId,
      at,
      repoId,
      repoLabel: "alpha",
      agent: "claude-code" as const,
      agentVersion: "1.0.0",
    });
    const events = [
      startEvent(OLD_SESSION, oldAt),
      ...Array.from({ length: 1_050 }, (_, i) =>
        startEvent(`newer-session-${String(i).padStart(4, "0")}`, new Date(clock - DAY_MS - i * 1_000).toISOString()),
      ),
    ];
    appendLocalEvents(events, historyDir, clock);
    const db = openLocalHistory(historyDir);
    try {
      db.exec("BEGIN");
      const insertPid = db.prepare(
        "INSERT INTO local_session_pid (session_id, pid, process_started_at_ms, source, recorded_at) VALUES (?, ?, ?, 'hook', ?)",
      );
      insertPid.run(OLD_SESSION, 9_100, clock - 10 * DAY_MS, oldAt);
      for (let i = 0; i < 1_050; i += 1) {
        insertPid.run(`newer-session-${String(i).padStart(4, "0")}`, 20_000 + i, clock - DAY_MS, new Date(clock - DAY_MS - i * 1_000).toISOString());
      }
      db.exec("COMMIT");
    } finally {
      db.close();
    }

    touch(join(home, ".claude", "projects", claudeProjectFolderName(join(alpha, ".claude", "worktrees", "wt1")), `${OLD_SESSION}.jsonl`), 10);
    const adapter = fakeAdapter();
    // Empty ps table: OLD_SESSION's pid 9_100 exited and is completely gone from ps.
    adapter.snapshot = { takenAtMs: clock, processes: [], cwd: new Map(), text: new Map(), open: new Map() };
    await fullCycle(adapter, {}, () => openHistorySessions(historyDir));
    const wt1 = byLabel(present()).get("alpha/.claude/worktrees/wt1")!;
    expect(wt1.owner).toMatchObject({ sessionId: OLD_SESSION, attribution: "recorded", state: "ended" });
  });

  test("ownersStep when boundSessionIds returns null fails closed: preserves live host, preserves previous live, keeps unknown unknown, and still marks endedAtMs ended", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    const rows = byLabel(present());
    const wt1 = rows.get("alpha/.claude/worktrees/wt1")!;
    const dist = rows.get("alpha/dist")!;
    const cargo = rows.get("<home>/.cargo/registry/src")!;
    const nodeModules = rows.get("alpha/node_modules")!;

    // Seed four distinct owner states before the failing boundSessionIds cycle.
    const setOwner = (record: ResourceRecord, sessionId: string, state: ResourceRecord["owner"]["state"]) => {
      store.upsertResource({ ...record, owner: { sessionId, agent: "claude-code", attribution: "recorded", state, command: null } });
    };
    // 1. Live host running now (in cycle.hosts.live), previous state unknown -> must read live!
    setOwner(wt1, LIVE_SESSION, "unknown");
    // 2. Idle owner with previous state live, host NOT running -> must stay live (never downgraded)!
    setOwner(dist, OLD_SESSION, "live");
    // 3. Idle owner with previous state unknown and endedAtMs === null -> must stay unknown (never ended)!
    setOwner(cargo, UNKNOWN_SESSION, "unknown");
    // 4. Idle owner with previous state unknown and endedAtMs !== null -> still transitions to ended!
    setOwner(nodeModules, ENDED_SESSION, "unknown");

    const hostStart = clock - 5 * H;
    adapter.snapshot = {
      takenAtMs: clock,
      processes: [{ pid: 7_700, ppid: 1, uid: process.getuid?.() ?? 501, startedAtMs: hostStart, command: "claude", rssBytes: 1, shell: false, stdioMcpServer: false }],
      cwd: new Map(),
      text: new Map(),
      open: new Map(),
    };
    const sessions = fakeSessions(
      [
        { sessionId: LIVE_SESSION, pid: 7_700, startedAtMs: hostStart },
        { sessionId: OLD_SESSION, pid: 7_701, startedAtMs: hostStart },
        { sessionId: UNKNOWN_SESSION, pid: 7_702, startedAtMs: hostStart },
        { sessionId: ENDED_SESSION, pid: 7_703, startedAtMs: hostStart },
      ],
      [
        view(LIVE_SESSION, clock - 4 * H, null),
        view(OLD_SESSION, clock - 4 * H, null),
        view(UNKNOWN_SESSION, clock - 4 * H, null),
        view(ENDED_SESSION, clock - 4 * H, clock - 3 * H),
      ],
    );
    // Stub returns null from boundSessionIds WITHOUT flipping readFailed (also checks independent fail-closed handling).
    sessions.boundSessionIds = () => null;

    clock += 60_000;
    await fullCycle(adapter, {}, sessions);

    expect(store.getResource(wt1.resourceId)!.owner.state).toBe("live");
    expect(store.getResource(dist.resourceId)!.owner.state).toBe("live");
    expect(store.getResource(cargo.resourceId)!.owner.state).toBe("unknown");
    expect(store.getResource(nodeModules.resourceId)!.owner.state).toBe("ended");

    // 5. Missing view with previous state live also stays live when boundSessionIds returns null (even with readFailed false).
    setOwner(dist, MISSING_VIEW_SESSION, "live");
    clock += 60_000;
    await fullCycle(adapter, {}, sessions);
    expect(store.getResource(dist.resourceId)!.owner.state).toBe("live");
  });

  test("readCycle accepts legacy persisted { live, bound } hosts cleanly without resetting the cycle", async () => {
    const adapter = fakeAdapter();
    await fullCycle(adapter);
    const cargo = byLabel(present()).get("<home>/.cargo/registry/src")!;
    store.upsertResource({ ...cargo, owner: { sessionId: LIVE_SESSION, agent: "claude-code", attribution: "recorded", state: "unknown", command: null } });

    // Persist a legacy cycle state in owners phase carrying `{ live, bound }` (pre-change format).
    store.writeState(
      "cycle",
      {
        v: 1,
        startedAt: new Date(clock).toISOString(),
        phase: "owners",
        repoAfter: null,
        skippedRepoIds: [],
        tempAfter: null,
        tempRead: false,
        measureStage: "rows",
        processesRead: true,
        portsRead: true,
        hosts: { live: [LIVE_SESSION], bound: [LIVE_SESSION, OLD_SESSION] },
        ownersAfter: null,
        classifyAfter: null,
        groupAfter: null,
        classifyStartedAt: null,
        classifyWalks: true,
      },
      new Date(clock).toISOString(),
    );
    const sessions = fakeSessions([], [view(LIVE_SESSION, clock - 4 * H, null)]);
    // One owners step resumes from the legacy persisted state (never resetting to repos) and honors hosts.live.
    const step = await runScanPass({ store, adapter, context: context(), now, budgetMs: 0, sessions: opener(sessions) });
    expect(step.phase).toBe("sweep");
    expect(store.getResource(cargo.resourceId)!.owner.state).toBe("live");
  });
});
