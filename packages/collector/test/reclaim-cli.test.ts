/*
 * `seorak reclaim plan`, `log` and `run` (ADR 011 decision 8d; U7c): what each
 * says, in words and never in codes, the exit codes, and that plan and log
 * change nothing.
 *
 * Every test runs in its own sandbox (fixtures/actions/sandbox.ts). A run is
 * handed the sandbox's process table, snapshot, clock and classifier through
 * the CLI's runner seam, so no real ps, lsof or git runs; the real `seorak`
 * entry point is driven only for what the runner refuses before it reads a
 * process.
 */
import { chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FIX_LABELS, fixLabel, formatBytes, groupLine, lastOutcomeWords, REASON_WORDS, RESOURCE_ACTION_LIMITS, rowSize, STATE_WORDS } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { writeActionRequest, type ActionRequestFile } from "../src/actions/inbox.ts";
import { RECLAIM_RUN_LIMITS, runReclaim, type ReclaimRunOptions, type ReclaimRunResult } from "../src/actions/runner.ts";
import { run as runCli } from "../src/cli.ts";
import { readOrCreateSalt } from "../src/git.ts";
import { firstPartyResources, LOCAL_OWNER_RESOURCE_READER, queryLocalFootprint, resourceRefFor, servedResourceFingerprintFor } from "../src/local-resource-queries.ts";
import { appendLocalEvent } from "../src/local-store.ts";
import { actionAuditPath, actionInboxDirectory, actionRunnerLockPath, actionTakenDirectory, actionsDirectory, LAUNCHD_LABEL, rotatedAuditName } from "../src/paths.ts";
import { cmdReclaim, formatRun, parseMaxFlag, type ReclaimCliDeps } from "../src/reclaim-cli.ts";
import {
  DOCTOR_POINTER,
  DRY_RUN_COPY,
  DRY_RUN_OUTCOME_WORDS,
  GIT_RUNNING_COPY,
  JOURNAL_PRUNED_COPY,
  LIVE_RUN_DRY_COPY,
  LOCKED_NOT_LIVE,
  LOG_POINTER,
  MEMBER_OUTCOME_WORDS,
  MEMBER_SKIP_WORDS,
  REFUSED_WORDS,
  REMAINDERS_COPY,
  REQUEST_OUTCOME_WORDS,
  REQUEST_REASON_WORDS,
  STILL_QUEUED_MANY,
  STILL_QUEUED_ONE,
  TIME_BOUND_FIRST,
  TIME_BOUND_REACHED,
} from "../src/reclaim-words.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { layerFor } from "../src/resources/model.ts";
import type { ProcessSnapshot } from "../src/resources/platform/types.ts";
import type { ResourceClassifier } from "../src/resources/query.ts";
import { resourcesDatabasePath } from "../src/resources/paths.ts";
import { openResourceStore, type ResourceRecord } from "../src/resources/store.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";
import { sampleGroupRecord, sampleRecord } from "./fixtures/resources/records.ts";

/**
 * A capacity reading samples this machine: the real process table and the home
 * volume. Nothing in this file may take one, plan included, so every reading
 * that reaches the real reader is counted, and refused before it samples.
 */
const capacity = vi.hoisted(() => ({ reads: 0 }));
vi.mock("../src/capacity-observation.ts", async (actual) => ({
  ...(await actual<typeof import("../src/capacity-observation.ts")>()),
  readCapacity: () => {
    capacity.reads += 1;
    throw new Error("a test reached the machine's capacity reader");
  },
}));

/** The tests' own footprint reads take no capacity either. */
const NO_CAPACITY = { readCapacity: () => { throw new Error("no capacity in these tests"); } };

const DAY_MS = 24 * 60 * 60_000;
/** Three days ahead of the real clock, so entries made now are quiet by the run's clock (as in action-runner.test.ts). */
const NOW = new Date(Math.ceil(Date.now() / 1_000) * 1_000 + 3 * DAY_MS);
const STORED_FINGERPRINT = "b".repeat(64);
const PATTERN = "live-git-*";
/** A minute before the real clock: plan reads as the plane does, by the real clock, and a safe row checked later than now is not served as safe. */
const PLAN_AT = new Date(Math.floor(Date.now() / 1_000) * 1_000 - 60_000).toISOString();
const REPO_A = "a".repeat(64);
const REPO_B = "b".repeat(64);
const REPO_C = "c".repeat(64);

let sb: Sandbox;
let out: string[] = [];
let err: string[] = [];
beforeEach(() => {
  capacity.reads = 0;
  sb = sandbox();
  out = [];
  err = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  sb.restore();
  // Last, so a failure here still leaves the sandbox removed.
  expect(capacity.reads, "readings that reached the machine's capacity reader").toBe(0);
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

/** A folder in the sandbox's temp root holding one file, old enough to clean. */
function makeMember(name: string, bytes = 64): string {
  const path = join(sb.tmp, name);
  mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(path, "out.log"), "x".repeat(bytes));
  age(path, 3 * DAY_MS);
  return path;
}

/** Open the sandbox's ledger, hand it to `write`, and close it. */
function withLedger(write: (store: ReturnType<typeof openStore>) => void): void {
  const store = openStore();
  try {
    write(store);
  } finally {
    store.close();
  }
}

function openStore() {
  const opened = openResourceStore({ directory: sb.seorak });
  if (!opened.ok) throw new Error(opened.reason);
  return opened.store;
}

/** The temp group row and its members, as the scanner would have recorded them. */
function ledger(names: readonly string[]): string {
  const location = { type: "group" as const, root: sb.tmp, pattern: PATTERN };
  const group = sampleGroupRecord(PATTERN, {
    resourceId: resourceIdFor("temp_dir", location),
    location,
    root: sb.tmp,
    device: lstatSync(sb.tmp).dev,
    classification: { state: "safe", reasons: ["unreferenced_temp"], checkedAt: NOW.toISOString(), fingerprint: STORED_FINGERPRINT },
    fix: "clean",
  });
  withLedger((store) => {
    store.writeState("pass", { completedAt: NOW.toISOString() }, NOW.toISOString());
    store.upsertResource(group);
    store.recordTempMembers(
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
  });
  return group.resourceId;
}

let requestSeq = 0;
/** A queued click on `resourceId`, written as the queue path writes one. */
function queue(resourceId: string, overrides: Partial<ActionRequestFile> = {}): ActionRequestFile {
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
    ...overrides,
  };
  writeActionRequest(sb.seorak, request);
  return request;
}

/** Move a queued request to taken/, as a run that took it and stopped leaves it. */
function take(request: ActionRequestFile): void {
  mkdirSync(actionTakenDirectory(sb.seorak), { recursive: true, mode: 0o700 });
  renameSync(join(actionInboxDirectory(sb.seorak), `${request.requestRef}.json`), join(actionTakenDirectory(sb.seorak), `${request.requestRef}.json`));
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

/** Every option a run is handed, as the CLI passed them. */
let passed: ReclaimRunOptions[] = [];
let processAlive = async (_pid: number, _startedAtMs: number) => false;

/** The CLI's seams, pointed at the sandbox: the runner gets the sandbox's processes, never this machine's. */
function deps(overrides: Partial<ReclaimCliDeps> = {}): ReclaimCliDeps {
  return {
    env: { HOME: sb.home, SEORAK_DIR: sb.seorak, TMPDIR: sb.tmp },
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    uid: process.getuid!(),
    runReclaim: async (options) => {
      passed.push(options);
      return await runReclaim({
        ...options,
        tempRoot: sb.tmp,
        configuredRoots: [sb.tmp],
        registeredCheckouts: [],
        pid: process.pid,
        ppid: 1,
        now: () => NOW,
        classifier,
        snapshot: async () => snapshot(),
        processTable: async () => [],
        processAlive: (pid, startedAtMs) => processAlive(pid, startedAtMs),
      });
    },
    ...overrides,
  };
}

beforeEach(() => {
  passed = [];
  processAlive = async () => false;
});

async function reclaim(argv: readonly string[], flags: Record<string, string | boolean> = {}, overrides: Partial<ReclaimCliDeps> = {}): Promise<number> {
  return await cmdReclaim(argv, flags, deps(overrides));
}

const printed = () => out.join("");
const refusedWith = () => err.join("");

/** Every entry under `root` with its type, mode, size and modified time; empty when `root` is not there. */
function tree(root: string): string[] {
  if (!existsSync(root)) return [];
  const rows: string[] = [];
  const walk = (path: string) => {
    const stats = lstatSync(path);
    rows.push(`${path} ${stats.isDirectory() ? "d" : "f"} ${(stats.mode & 0o7777).toString(8)} ${stats.size} ${stats.mtimeMs}`);
    if (stats.isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path, name));
  };
  walk(root);
  return rows;
}

// ---------------------------------------------------------------------------
// plan
// ---------------------------------------------------------------------------

/** Two projects' sessions, so the plane mints their refs; a third shares alpha's label. */
function projects(): void {
  for (const [sessionId, repoId, label] of [
    ["session-a", REPO_A, "alpha"],
    ["session-b", REPO_B, "beta"],
    ["session-c", REPO_C, "alpha"],
  ] as const) {
    appendLocalEvent(
      { kind: "session.start", eventId: `${sessionId}-start`, sessionId, at: PLAN_AT, repoId, repoLabel: label, agent: "claude-code", agentVersion: "1.0.0" },
      sb.seorak,
    );
  }
}

/** A path row as the scanner records one. */
function row(path: string, overrides: Partial<ResourceRecord> = {}): ResourceRecord {
  const kind = overrides.kind ?? "dependencies";
  const scope = overrides.scope ?? "project";
  return sampleRecord({
    resourceId: resourceIdFor(kind, { type: "path", path }),
    location: { type: "path", path },
    label: path.split("/").pop()!,
    layer: layerFor(kind, scope),
    lastSeenAt: PLAN_AT,
    ...overrides,
  });
}

/** A measured ledger: a reclaimable row in alpha, one in review in beta, a protected cache, one in the other alpha. */
function seedPlan(): { safe: ResourceRecord; review: ResourceRecord; kept: ResourceRecord; other: ResourceRecord } {
  projects();
  const safe = row("/fixture/alpha/node_modules", {
    repoId: REPO_A,
    repoLabel: "alpha",
    bytes: { apparent: 3_000_000_000, private: 1_250_000_000, basis: "apfs_private", measuredAt: PLAN_AT, topMtimeMs: 1 },
    classification: { state: "safe", reasons: ["restores_from_lockfile"], checkedAt: PLAN_AT, fingerprint: STORED_FINGERPRINT },
    fix: "clean",
  });
  const review = row("/fixture/beta/.claude/worktrees/x", {
    kind: "worktree",
    tool: "git",
    repoId: REPO_B,
    repoLabel: "beta",
    bytes: { apparent: null, private: null, basis: null, measuredAt: null, topMtimeMs: null },
    classification: { state: "needs_review", reasons: ["unmerged", "dirty"], checkedAt: PLAN_AT, fingerprint: STORED_FINGERPRINT },
    fix: null,
  });
  const kept = row("/fixture/home/Library/Caches/thing", {
    kind: "cache",
    tool: "unknown",
    scope: "machine",
    repoId: null,
    repoLabel: null,
    classification: { state: "protected", reasons: ["keep_list"], checkedAt: PLAN_AT, fingerprint: STORED_FINGERPRINT },
    fix: null,
  });
  const other = row("/fixture/alpha-two/dist", {
    kind: "build_output",
    repoId: REPO_C,
    repoLabel: "alpha",
    classification: { state: "needs_review", reasons: ["unverified"], checkedAt: PLAN_AT, fingerprint: STORED_FINGERPRINT },
    fix: null,
  });
  withLedger((store) => {
    store.writeState("pass", { completedAt: PLAN_AT }, PLAN_AT);
    for (const record of [safe, review, kept, other]) store.upsertResource(record);
  });
  return { safe, review, kept, other };
}

/** The ref of the project labelled `label` whose rows include one labelled `holds`; two projects may share a label. */
function projectRefOf(label: string, holds: string): string {
  const footprint = queryLocalFootprint(LOCAL_OWNER_RESOURCE_READER, {}, { directory: sb.seorak, ...NO_CAPACITY }).footprint!;
  for (const project of footprint.projects.filter((candidate) => candidate.project === label)) {
    const page = firstPartyResources(new URL(`http://plane/resources?projectRef=${project.projectRef}`), { directory: sb.seorak })!;
    if (page.resources.some((served) => served.label === holds)) return project.projectRef;
  }
  throw new Error(`no project labelled ${label} holds ${holds}`);
}

describe("seorak reclaim plan", () => {
  it("says each row in the web's words, with its size, its fix and the ref the queue verbs take, and is what bare reclaim runs", async () => {
    const { safe, review, kept } = seedPlan();
    const salt = readOrCreateSalt(sb.seorak);
    const pending = queue(safe.resourceId, {
      queuedAt: PLAN_AT,
      expiresAt: new Date(Date.parse(PLAN_AT) + RESOURCE_ACTION_LIMITS.requestLifetimeMs).toISOString(),
      fingerprint: servedResourceFingerprintFor(salt, STORED_FINGERPRINT),
    });

    expect(await reclaim([])).toBe(0);
    const text = printed();
    expect(text.split("\n")[0]).toBe("seorak reclaim plan: what can be fixed, as the footprint shows it; takes and removes nothing");
    // Sizes read as the web's Footprint section says them: one formatter, binary units labelled GB and MB.
    expect(text).toContain(`  ${STATE_WORDS.safe}  alpha: node_modules  1.2 GB`);
    expect(formatBytes(1_250_000_000)).toBe("1.2 GB");
    expect(text).toContain(`    ${REASON_WORDS.restores_from_lockfile}`);
    expect(text).toContain(`    Fix: ${FIX_LABELS.clean} (${resourceRefFor(salt, safe.resourceId)})`);
    expect(text).toContain(`    Queued as ${pending.requestRef} at ${pending.queuedAt}`);
    expect(text).toContain(`  ${STATE_WORDS.needs_review}  beta: x  not measured`);
    expect(text).toContain(`    ${REASON_WORDS.unmerged}. ${REASON_WORDS.dirty}`);
    expect(text).toContain(`    No fix offered (${resourceRefFor(salt, review.resourceId)})`);
    expect(text).toContain(`  ${STATE_WORDS.protected}  machine: thing  <0.1 MB`);
    expect(text).toContain(`    ${REASON_WORDS.keep_list}`);
    expect(text).toContain(`(${resourceRefFor(salt, kept.resourceId)})`);
    // Words, never codes.
    for (const code of ["needs_review", "restores_from_lockfile", "keep_list", "\"clean\""]) expect(text).not.toContain(code);
    expect(err).toEqual([]);

    out = [];
    expect(await reclaim(["plan"])).toBe(0);
    expect(printed()).toBe(text);
  });

  it("says a partly measured temp group as the web does: at least its floor, and its entries, measured and reclaimable", async () => {
    const group = (pattern: string, private_: number, counts: ResourceRecord["group"]) => {
      const location = { type: "group" as const, root: sb.tmp, pattern };
      return sampleGroupRecord(pattern, {
        resourceId: resourceIdFor("temp_dir", location),
        location,
        root: sb.tmp,
        device: lstatSync(sb.tmp).dev,
        lastSeenAt: PLAN_AT,
        bytes: { apparent: private_, private: private_, basis: "apfs_private", measuredAt: PLAN_AT, topMtimeMs: 1 },
        group: counts,
        classification: { state: "safe", reasons: ["unreferenced_temp"], checkedAt: PLAN_AT, fingerprint: STORED_FINGERPRINT },
        fix: "clean",
      });
    };
    withLedger((store) => {
      store.writeState("pass", { completedAt: PLAN_AT }, PLAN_AT);
      store.upsertResource(group(PATTERN, 5_000_000_000, { members: 10, measuredMembers: 3, eligible: 2, eligibleBytes: 1_000_000_000 }));
      store.upsertResource(group("whole-*", 4 * 1024 ** 2, { members: 4, measuredMembers: 4, eligible: 0, eligibleBytes: 0 }));
    });

    expect(await reclaim(["plan"])).toBe(0);
    const text = printed();
    // 3 of 10 entries measured: the size is a floor, and the line under it says how little is reclaimable.
    expect(text).toContain(`  ${STATE_WORDS.safe}  machine: $TMP/${PATTERN}  at least 4.7 GB\n    10 entries, 3 measured, 2 reclaimable (954 MB)\n`);
    expect(text).toContain(`  ${STATE_WORDS.safe}  machine: $TMP/whole-*  4 MB\n    4 entries, 4 measured, none reclaimable\n`);
    // The same words the web's Footprint list says for the same served rows: one function each, from @seorak/types.
    const served = firstPartyResources(new URL("http://plane/resources"), { directory: sb.seorak })!.resources;
    expect(served).toHaveLength(2);
    for (const one of served) expect(text).toContain(`machine: ${one.label}  ${rowSize(one)}\n    ${groupLine(one, { count: (count) => count.toLocaleString("en-US") })}\n`);
  });

  it("says how a row's last fix request ended, in the words the web says, while nothing is queued for it", async () => {
    const lock = row("/fixture/repo/.git/index.lock", { classification: { state: "safe", reasons: ["stale_lock"], checkedAt: PLAN_AT, fingerprint: STORED_FINGERPRINT }, fix: "clear_lock" });
    const queued = row("/fixture/repo/node_modules", { fix: "clean" });
    withLedger((store) => {
      store.writeState("pass", { completedAt: PLAN_AT }, PLAN_AT);
      store.upsertResource(lock);
      store.upsertResource(queued);
    });
    const at = new Date(Date.now() - 10 * 60_000).toISOString();
    const ended = (resourceId: string) => ({ ...requestLine(RUN_A, at, REQ_A), resourceId, outcome: "skipped", removed: 0, bytesFreed: 0, skipped: { git_running: 1 } });
    writeAudit([ended(lock.resourceId), ended(queued.resourceId)]);
    const salt = readOrCreateSalt(sb.seorak);
    queue(queued.resourceId, { fingerprint: servedResourceFingerprintFor(salt, STORED_FINGERPRINT) });
    const served = firstPartyResources(new URL("http://plane/resources"), { directory: sb.seorak })!.resources;
    const lockRow = served.find((candidate) => candidate.label === "index.lock")!;
    expect(lockRow.lastOutcome).toEqual({ at, outcome: "skipped", reason: null, left: ["git_running"] });

    expect(await reclaim(["plan"])).toBe(0);
    const text = printed();
    // Equal surfaces: the line is the one the web's actions cell says, with the time the run recorded.
    expect(text).toContain(`    Last outcome at ${at}: ${lastOutcomeWords(lockRow)}\n`);
    expect(lastOutcomeWords(lockRow)).toBe(
      "Skipped. A git process was running, so the lock was left in place. Git runs often while an agent runs its tests; run this again when none is.",
    );
    // A newer queued request replaces what the last one met.
    expect(text.split("Last outcome at")).toHaveLength(2);
  });

  it("names a clean the tool's own prune carries out for its tool, as the web's button does", async () => {
    const uv = row("/fixture/home/.cache/uv", {
      kind: "cache",
      tool: "uv",
      scope: "machine",
      repoId: null,
      repoLabel: null,
      ruleId: "S6",
      pattern: "~/.cache/uv",
      classification: { state: "safe", reasons: ["refetches_from_registry"], checkedAt: PLAN_AT, fingerprint: STORED_FINGERPRINT },
      fix: "clean",
    });
    withLedger((store) => {
      store.writeState("pass", { completedAt: PLAN_AT }, PLAN_AT);
      store.upsertResource(uv);
    });
    const served = firstPartyResources(new URL("http://plane/resources"), { directory: sb.seorak })!.resources;
    expect(served).toHaveLength(1);
    expect(served[0]).toMatchObject({ fix: "clean", fixVia: "tool_prune" });

    expect(await reclaim(["plan"])).toBe(0);
    const text = printed();
    expect(text).toContain(`    Fix: Prune with uv (${served[0]!.resourceRef})\n`);
    expect(text).toContain(`    Fix: ${fixLabel(served[0]!)} (`);
    expect(text).not.toContain(`Fix: ${FIX_LABELS.clean}`);
  });

  it("says a group's counts in en-US like every other count it prints, whatever locale the shell is in", async () => {
    withLedger((store) => {
      store.writeState("pass", { completedAt: PLAN_AT }, PLAN_AT);
      const location = { type: "group" as const, root: sb.tmp, pattern: PATTERN };
      store.upsertResource(
        sampleGroupRecord(PATTERN, {
          resourceId: resourceIdFor("temp_dir", location),
          location,
          root: sb.tmp,
          device: lstatSync(sb.tmp).dev,
          lastSeenAt: PLAN_AT,
          bytes: { apparent: 5_000_000_000, private: 5_000_000_000, basis: "apfs_private", measuredAt: PLAN_AT, topMtimeMs: 1 },
          group: { members: 31_511, measuredMembers: 15_577, eligible: 12_040, eligibleBytes: 17_287_091_814 },
          classification: { state: "safe", reasons: ["unreferenced_temp"], checkedAt: PLAN_AT, fingerprint: STORED_FINGERPRINT },
          fix: "clean",
        }),
      );
    });
    // A shell in de_DE: a count formatted with no locale named reads "31.511", beside a size's decimal point.
    const plain = Number.prototype.toLocaleString;
    const spy = vi.spyOn(Number.prototype, "toLocaleString").mockImplementation(function (this: number, locales?: Intl.LocalesArgument, options?: Intl.NumberFormatOptions) {
      return plain.call(this, locales ?? "de-DE", options);
    });
    onTestFinished(() => spy.mockRestore());
    expect((31_511).toLocaleString()).toBe("31.511");

    expect(await reclaim(["plan"])).toBe(0);
    expect(printed()).toContain("\n    31,511 entries, 15,577 measured, 12,040 reclaimable (16.1 GB)\n");
  });

  it("says a local history it cannot open in words, and exits 1 with no stack trace", async () => {
    seedPlan();
    rmSync(join(sb.seorak, "history.sqlite-wal"), { force: true });
    rmSync(join(sb.seorak, "history.sqlite-shm"), { force: true });
    writeFileSync(join(sb.seorak, "history.sqlite"), "not a database\n");
    expect(await reclaim(["plan"])).toBe(1);
    expect(out).toEqual([]);
    expect(refusedWith()).toBe("✘ reclaim plan: Seorak's local records cannot be read\n  file is not a database\n");
  });

  it("takes and removes nothing: no actions folder, the ledger untouched, and nothing at all before the first scan", async () => {
    // Before any scan: not measured, never nothing to reclaim, and nothing written.
    expect(await reclaim(["plan"])).toBe(0);
    expect(printed()).toBe("seorak reclaim plan: what can be fixed, as the footprint shows it; takes and removes nothing\n\nNot measured yet.\n");
    expect(readdirSync(sb.seorak)).toEqual([]);
    out = [];
    expect(await reclaim(["plan"], { json: true })).toBe(0);
    expect(JSON.parse(printed())).toEqual({ observedAt: null, resources: [] });
    expect(readdirSync(sb.seorak)).toEqual([]);

    // A ledger no scan has finished in: still not measured, and nothing written beside it but the read-only open's own
    // SQLite sidecar files, as every plane read leaves them.
    withLedger(() => undefined);
    const besides = () => readdirSync(sb.seorak).filter((name) => !/^resources\.sqlite-(?:wal|shm)$/.test(name));
    const unscanned = besides();
    out = [];
    expect(await reclaim(["plan"])).toBe(0);
    expect(printed()).toBe("seorak reclaim plan: what can be fixed, as the footprint shows it; takes and removes nothing\n\nNot measured yet.\n");
    expect(besides()).toEqual(unscanned);

    seedPlan();
    readOrCreateSalt(sb.seorak);
    const ledgerBefore = tree(resourcesDatabasePath(sb.seorak));
    expect(await reclaim(["plan"])).toBe(0);
    expect(await reclaim(["plan"], { json: true })).toBe(0);
    expect(existsSync(actionsDirectory(sb.seorak))).toBe(false);
    expect(tree(resourcesDatabasePath(sb.seorak))).toEqual(ledgerBefore);
  });

  it("says a measured ledger with nothing to show found nothing, and with a filter found nothing that matches", async () => {
    withLedger((store) => store.writeState("pass", { completedAt: PLAN_AT }, PLAN_AT));
    expect(await reclaim(["plan"])).toBe(0);
    expect(printed()).toContain("\nThe last scan found nothing.\n");
    out = [];
    expect(await reclaim(["plan"], { kind: "cache" })).toBe(0);
    expect(printed()).toContain("\nThe last scan found nothing that matches.\n");
    expect(printed()).not.toContain("skipped");
  });

  it("says that a scan skipped repositories, with rows and without, and leaves the JSON as it is", async () => {
    const skipped = { completedAt: PLAN_AT, oldGitRepoIds: [REPO_A, REPO_B] };
    withLedger((store) => store.writeState("pass", skipped, PLAN_AT));
    expect(await reclaim(["plan"])).toBe(0);
    expect(printed()).toContain("\nThe last scan found nothing.\n\nThe last resource scan skipped 2 repositories,");
    out = [];
    expect(await reclaim(["plan"], { json: true })).toBe(0);
    expect(JSON.parse(printed())).toEqual({ observedAt: PLAN_AT, resources: [] });
    seedPlan();
    withLedger((store) => store.writeState("pass", skipped, PLAN_AT));
    out = [];
    expect(await reclaim(["plan"])).toBe(0);
    expect(printed()).toMatch(/\n\nThe last resource scan skipped 2 repositories,[^\n]*\n$/);
  });

  it("takes --project as an exact label or a prj_ ref, refuses a label two projects share naming both refs, and checks --kind", async () => {
    seedPlan();
    const beta = projectRefOf("beta", "x");
    const alphaOne = projectRefOf("alpha", "node_modules");
    const alphaTwo = projectRefOf("alpha", "dist");

    expect(await reclaim(["plan"], { project: "beta" })).toBe(0);
    expect(printed()).toContain("beta: x");
    expect(printed()).not.toContain("node_modules");
    out = [];
    expect(await reclaim(["plan"], { project: beta })).toBe(0);
    expect(printed()).toContain("beta: x");
    out = [];
    expect(await reclaim(["plan"], { project: alphaTwo })).toBe(0);
    expect(printed()).toContain("alpha: dist");
    expect(printed()).not.toContain("node_modules");
    out = [];

    expect(await reclaim(["plan"], { project: "alpha" })).toBe(1);
    expect(await reclaim(["plan"], { project: "Beta" })).toBe(1);
    expect(await reclaim(["plan"], { project: "prj_nothex" })).toBe(1);
    expect(await reclaim(["plan"], { project: `prj_${"0".repeat(32)}` })).toBe(1);
    expect(await reclaim(["plan"], { kind: "dependencies" })).toBe(0);
    expect(printed()).toContain("alpha: node_modules");
    expect(printed()).not.toContain("beta: x");
    expect(await reclaim(["plan"], { kind: "sludge" })).toBe(1);
    const refusals = refusedWith();
    expect(refusals).toContain("✘ two projects are labelled alpha: ");
    expect(refusals).toContain(alphaOne);
    expect(refusals).toContain(alphaTwo);
    expect(refusals).toContain("pass one of their refs to --project");
    expect(refusals).toContain("✘ no project is labelled Beta\n");
    expect(refusals).toContain("✘ reclaim plan: projectRef must be an opaque project reference\n");
    expect(refusals).toContain(`✘ no project has the ref prj_${"0".repeat(32)}\n`);
    expect(refusals).toContain("✘ unknown kind: sludge. Kinds: ");
  });

  it("--json prints the served rows exactly as the plane serves them for the same filter", async () => {
    seedPlan();
    const beta = projectRefOf("beta", "x");
    const served = (query: string) => firstPartyResources(new URL(`http://plane/resources?${query}`), { directory: sb.seorak })!;

    expect(await reclaim(["plan"], { json: true })).toBe(0);
    const all = JSON.parse(printed()) as { observedAt: string; resources: unknown[] };
    expect(all.resources).toEqual(served("").resources);
    expect(all.resources).toHaveLength(4);
    expect(all.observedAt).toBe(queryLocalFootprint(LOCAL_OWNER_RESOURCE_READER, {}, { directory: sb.seorak, ...NO_CAPACITY }).footprint!.observedAt);
    out = [];
    expect(await reclaim(["plan"], { json: true, project: "beta", kind: "worktree" })).toBe(0);
    expect((JSON.parse(printed()) as { resources: unknown[] }).resources).toEqual(served(`projectRef=${beta}&kinds=worktree`).resources);
  });

  it("reads every page of rows, not only the first", async () => {
    projects();
    withLedger((store) => {
      store.writeState("pass", { completedAt: PLAN_AT }, PLAN_AT);
      for (let i = 0; i < 120; i += 1) store.upsertResource(row(`/fixture/alpha/pkg-${String(i).padStart(3, "0")}/node_modules`, { repoId: REPO_A, repoLabel: "alpha", label: `pkg-${String(i).padStart(3, "0")}/node_modules` }));
    });
    expect(await reclaim(["plan"], { json: true })).toBe(0);
    expect((JSON.parse(printed()) as { resources: unknown[] }).resources).toHaveLength(120);
  });

  it("exits 1 when the ledger is there and cannot be read", async () => {
    writeFileSync(resourcesDatabasePath(sb.seorak), "not a database");
    expect(await reclaim(["plan"])).toBe(1);
    expect(refusedWith()).toBe("✘ reclaim plan: the footprint's ledger is there and cannot be read\n");
    expect(out).toEqual([]);
  });

  it("refuses an unknown flag, a flag given no value or a value it does not take, and an argument", async () => {
    expect(await reclaim(["plan"], { fix: true })).toBe(1);
    expect(await reclaim(["plan"], { json: "yes" })).toBe(1);
    expect(await reclaim(["plan"], { project: true })).toBe(1);
    expect(await reclaim(["plan"], { kind: true })).toBe(1);
    // An empty value, as --project= gives, is no value.
    expect(await reclaim(["plan"], { project: "" })).toBe(1);
    expect(await reclaim(["plan"], { kind: "" })).toBe(1);
    expect(await reclaim(["plan", "extra"])).toBe(1);
    expect(err).toEqual([
      "✘ unknown reclaim plan flag: --fix\n",
      "✘ --json does not take a value\n",
      "✘ --project needs a project's label or its prj_ ref\n",
      "✘ --kind needs a kind\n",
      "✘ --project needs a project's label or its prj_ ref\n",
      "✘ --kind needs a kind\n",
      "✘ unexpected reclaim plan argument: extra\n",
    ]);
    expect(out).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

describe("seorak reclaim run", () => {
  it("says each request's outcome in words, what it was, and what it removed and freed, and exits 0", async () => {
    makeMember("live-git-a");
    const resourceId = ledger(["live-git-a"]);
    const request = queue(resourceId);
    const salt = readOrCreateSalt(sb.seorak);

    expect(await reclaim(["run"])).toBe(0);
    const text = printed();
    expect(text.split("\n")[0]).toBe("seorak reclaim run: 1 request");
    expect(text).toContain(`  ${REQUEST_OUTCOME_WORDS.done}.\n`);
    expect(text).toContain(`    ${FIX_LABELS.clean}: $TMP/${PATTERN} (${resourceRefFor(salt, resourceId)}), request ${request.requestRef}\n`);
    // Freed is what the removal counted: allocated blocks, so a 64-byte file frees a block.
    expect(text).toContain("\n    Removed 1. Freed <0.1 MB.\n");
    expect(text).not.toContain(DRY_RUN_COPY);
    expect(existsSync(join(sb.tmp, "live-git-a"))).toBe(false);
    expect(err).toEqual([]);
    // What the CLI asked of the runner: no bound, no terminal answer, never a configured root or a trash tool.
    expect(passed).toEqual([{ env: deps().env, dryRun: false }]);
  });

  it("says nothing is queued when nothing is", async () => {
    expect(await reclaim(["run"])).toBe(0);
    expect(printed()).toBe("seorak reclaim run: 0 requests\n\nNothing is queued.\n");
  });

  it("says how many requests are still queued when the run reaches a bound first, and never that nothing is queued", async () => {
    makeMember("live-git-a");
    const request = queue(ledger(["live-git-a"]));
    const waiting = join(actionInboxDirectory(sb.seorak), `${request.requestRef}.json`);
    for (const dryRun of [true, false]) {
      out = [];
      expect(await reclaim(["run"], { max: "time=0s", ...(dryRun ? { "dry-run": true } : {}) })).toBe(0);
      const text = printed();
      expect(text).toContain(`seorak reclaim run${dryRun ? " --dry-run" : ""}: 0 requests\n`);
      expect(text).toContain(`\n\n${TIME_BOUND_FIRST}\n${STILL_QUEUED_ONE}\n`);
      expect(text).not.toContain("Nothing is queued.");
      expect(existsSync(waiting)).toBe(true);
    }
    expect(TIME_BOUND_FIRST).toBe("The run reached its time bound before any request.");
    expect(STILL_QUEUED_ONE).toBe("1 request was not reached and is still queued.");
    expect(existsSync(join(sb.tmp, "live-git-a"))).toBe(true);
  });

  it("says the time bound stopped a run that closed out an earlier run's request and reached no queued one", async () => {
    makeMember("live-git-a");
    makeMember("live-git-b");
    take(queue(ledger(["live-git-a"])));
    const request = queue(ledger(["live-git-b"]));
    const waiting = join(actionInboxDirectory(sb.seorak), `${request.requestRef}.json`);
    for (const dryRun of [true, false]) {
      out = [];
      expect(await reclaim(["run"], { max: "time=0s", ...(dryRun ? { "dry-run": true } : {}) })).toBe(0);
      const text = printed();
      expect(text).toContain(`seorak reclaim run${dryRun ? " --dry-run" : ""}: 1 request\n`);
      expect(text).toContain(`  ${(dryRun ? DRY_RUN_OUTCOME_WORDS : REQUEST_OUTCOME_WORDS).abandoned}.\n`);
      expect(text).toContain(`\n\n${TIME_BOUND_REACHED}\n${STILL_QUEUED_ONE}\n`);
      expect(text).not.toContain(TIME_BOUND_FIRST);
      expect(existsSync(waiting)).toBe(true);
    }
    expect(TIME_BOUND_REACHED).toBe("The run reached its time bound.");
  });

  it("closes out a request an earlier run stopped during as not acted on by this run, never as never acted on, and points at the log", async () => {
    const first = makeMember("live-git-a");
    const second = makeMember("live-git-b");
    queue(ledger(["live-git-a", "live-git-b"]));
    // An earlier run removes one member, then loses its lock to another run, and leaves the request taken.
    const lock = actionRunnerLockPath(sb.seorak);
    let replaced = false;
    const stopped = await runReclaim({
      env: deps().env,
      dryRun: false,
      tempRoot: sb.tmp,
      configuredRoots: [sb.tmp],
      registeredCheckouts: [],
      pid: process.pid,
      ppid: 1,
      now: () => {
        if (!replaced && !existsSync(first)) {
          replaced = true;
          writeFileSync(lock, JSON.stringify({ pid: 4242, startedAtMs: 1, token: "other" }));
        }
        return NOW;
      },
      classifier,
      snapshot: async () => snapshot(),
      processTable: async () => [],
      processAlive: async () => false,
    });
    expect(stopped.requests[0]).toMatchObject({ outcome: "failed", reason: "lock_lost", removed: 1 });
    expect(readdirSync(actionTakenDirectory(sb.seorak))).toHaveLength(1);
    rmSync(lock);

    expect(await reclaim(["run"])).toBe(0);
    const text = printed();
    expect(text).toContain(`  ${REQUEST_OUTCOME_WORDS.abandoned}.\n`);
    expect(text).toContain(`\n${LOG_POINTER}\n`);
    expect(text).not.toMatch(/never acted on|unacted/);
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(true);
    expect(REQUEST_OUTCOME_WORDS.abandoned).toBe("Closed out without acting on it: an earlier run took it and stopped before finishing");
    expect(LOG_POINTER).toBe("seorak reclaim log shows what an earlier run did before it stopped.");

    // The log says the earlier run's removal and this run's close-out, and points nowhere: it is the log.
    out = [];
    expect(await reclaim(["log"])).toBe(0);
    const log = printed();
    expect(log).toContain(`${REQUEST_OUTCOME_WORDS.abandoned}.`);
    expect(log).toContain("live-git-a");
    expect(log).not.toContain(LOG_POINTER);
    expect(log).not.toMatch(/never acted on/);
  });

  it("says a skip and an expired request in words, never in codes", async () => {
    makeMember("live-git-a");
    const resourceId = ledger(["live-git-a"]);
    queue(resourceId, { fingerprint: servedResourceFingerprintFor(readOrCreateSalt(sb.seorak), "c".repeat(64)) });
    queue(resourceId, {
      queuedAt: new Date(NOW.getTime() - RESOURCE_ACTION_LIMITS.requestLifetimeMs - 2_000).toISOString(),
      expiresAt: new Date(NOW.getTime() - 2_000).toISOString(),
    });

    expect(await reclaim(["run"])).toBe(0);
    const text = printed();
    expect(text).toContain(`  ${REQUEST_OUTCOME_WORDS.skipped}. ${REQUEST_REASON_WORDS.stale_fingerprint}.\n`);
    expect(text).toContain(`  ${REQUEST_OUTCOME_WORDS.expired}. ${REQUEST_REASON_WORDS.expired}.\n`);
    for (const code of ["stale_fingerprint", "skipped", "expired\n"]) expect(text).not.toContain(code);
  });

  it("prints every dry run with the dry-run copy and what each request would act on, and takes and changes nothing", async () => {
    makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    const before = { actions: tree(actionsDirectory(sb.seorak)), tmp: tree(sb.tmp) };

    expect(await reclaim(["run"], { "dry-run": true })).toBe(0);
    const text = printed();
    expect(text.split("\n").slice(0, 2)).toEqual(["seorak reclaim run --dry-run: 1 request", DRY_RUN_COPY]);
    expect(DRY_RUN_COPY).toBe(
      "Dry run: nothing was taken from the queue and nothing changed. Each request is counted as if no earlier one had acted, so these counts are at most what a run would do. It did not check that the audit can be written, so a real run may still stop there.",
    );
    expect(text).toContain("\n    Would act on 1 item, <0.1 MB.\n");
    // What a run would do, never that it was done.
    expect(text).toContain(`  ${DRY_RUN_OUTCOME_WORDS.done}.\n`);
    expect(text).not.toContain(`  ${REQUEST_OUTCOME_WORDS.done}.\n`);
    expect(text).not.toContain("Removed");
    expect({ actions: tree(actionsDirectory(sb.seorak)), tmp: tree(sb.tmp) }).toEqual(before);
    expect(passed[0]).toMatchObject({ dryRun: true });

    // Nothing queued: still a dry run, and still said.
    out = [];
    mkdirSync(join(sb.root, "empty"), { mode: 0o700 });
    expect(await cmdReclaim(["run"], { "dry-run": true }, deps({ env: { HOME: sb.home, SEORAK_DIR: join(sb.root, "empty"), TMPDIR: sb.tmp } }))).toBe(0);
    expect(printed()).toContain(`${DRY_RUN_COPY}\n`);
  });

  it("says a run is in progress beside a live run's lock, shows its taken request as in progress, and is refused with the live words", async () => {
    makeMember("live-git-a");
    const taken = queue(ledger(["live-git-a"]));
    take(taken);
    writeFileSync(actionRunnerLockPath(sb.seorak), JSON.stringify({ pid: 4242, startedAtMs: 1, token: "theirs" }), { mode: 0o600 });
    processAlive = async () => true;

    expect(await reclaim(["run"], { "dry-run": true })).toBe(0);
    const text = printed();
    expect(LIVE_RUN_DRY_COPY).toBe(
      "A run is in progress now: a run started now would be refused. Requests it took are shown as in progress, and queued ones may be taken by it first.",
    );
    expect(text.split("\n").slice(0, 3)).toEqual(["seorak reclaim run --dry-run: 1 request", DRY_RUN_COPY, LIVE_RUN_DRY_COPY]);
    expect(text).toContain(`  ${REQUEST_OUTCOME_WORDS.in_flight}.\n`);
    expect(REQUEST_OUTCOME_WORDS.in_flight).toBe("A run in progress holds this request. A run started now would be refused");
    // A taken request is never checked, so it names its fix and ref, and no ledger row.
    expect(text).toContain(`    ${FIX_LABELS.clean} (${taken.resourceRef}), request ${taken.requestRef}\n`);

    out = [];
    expect(await reclaim(["run"])).toBe(1);
    expect(REFUSED_WORDS.locked).toBe("Another run is in progress, so this one did not start.");
    expect(refusedWith()).toBe(`✘ ${REFUSED_WORDS.locked}\n`);
    expect(out).toEqual([]);
  });

  it("says the lock could not be replaced, never that a run is in progress, when no live run holds it", async () => {
    // A folder in the lock's place, written long ago: no live run's, and no unlink removes it.
    const lock = actionRunnerLockPath(sb.seorak);
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    mkdirSync(lock, { mode: 0o700 });
    age(lock, 3 * DAY_MS);

    expect(await reclaim(["run"])).toBe(1);
    expect(LOCKED_NOT_LIVE).toBe(
      "The run lock is there, no live run holds it, and it could not be replaced, so this run did not start. Nothing was removed.",
    );
    expect(refusedWith()).toBe(`✘ ${LOCKED_NOT_LIVE}\n`);
    // The run made its own folders before it met the lock, so it never claims that nothing changed.
    expect(existsSync(actionInboxDirectory(sb.seorak))).toBe(true);
    expect(existsSync(actionTakenDirectory(sb.seorak))).toBe(true);
    expect(refusedWith()).not.toContain("Nothing was changed");
    expect(refusedWith()).not.toContain(REFUSED_WORDS.locked);
    out = [];
    expect(await reclaim(["run"], { "dry-run": true })).toBe(0);
    expect(printed()).not.toContain(LIVE_RUN_DRY_COPY);
  });

  it("splits --max into a tightened max and a raise, leaves the terminal to the runner, and reads the streams only for a raise", async () => {
    const reads = { stdin: 0, stdout: 0 };
    let tty = false;
    for (const name of ["stdin", "stdout"] as const) {
      const stream = process[name];
      const own = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", {
        configurable: true,
        get() {
          reads[name] += 1;
          return tty;
        },
      });
      onTestFinished(() => {
        if (own === undefined) delete (stream as { isTTY?: boolean }).isTTY;
        else Object.defineProperty(stream, "isTTY", own);
      });
    }

    // A tightened bound is no raise: the streams are not read.
    expect(await reclaim(["run"], { max: "items=3,bytes=50GB,time=1m" })).toBe(0);
    expect(passed.at(-1)).toMatchObject({ max: { items: 3, bytes: 50 * 1024 ** 3, wallMs: 60_000 } });
    expect(passed.at(-1)).not.toHaveProperty("raise");
    expect(passed.at(-1)).not.toHaveProperty("interactive");
    expect(reads).toEqual({ stdin: 0, stdout: 0 });

    // A raise from a script: refused with the runner's own words.
    expect(await reclaim(["run"], { max: "items=1000" })).toBe(1);
    expect(passed.at(-1)).toMatchObject({ raise: { items: 1_000 } });
    expect(passed.at(-1)).not.toHaveProperty("max");
    expect(passed.at(-1)).not.toHaveProperty("interactive");
    expect(reads.stdin).toBeGreaterThan(0);
    expect(refusedWith()).toBe(`✘ ${REFUSED_WORDS.max_refused}\n  a run's bounds are raised only from a terminal a person is at\n`);

    // At both terminals: taken, and said.
    err = [];
    out = [];
    tty = true;
    expect(await reclaim(["run"], { max: "items=1000,time=90s" })).toBe(0);
    expect(printed()).toContain("Bounds raised: items 1,000, default 500; time 90 s, default 60 s\n");

    // Above the ceiling: refused by the runner, and said in the CLI's words and units, never the runner's names.
    for (const [max, words] of [
      ["items=6000", "the items bound may be raised to at most 5,000, not 6,000"],
      ["time=15m", "the time bound may be raised to at most 600 s, not 900 s"],
      ["bytes=1863GB", "the bytes bound may be raised to at most 1862.6 GB (2,000,000,000,000 bytes), not 1863 GB (2,000,381,018,112 bytes)"],
    ] as const) {
      err = [];
      expect(await reclaim(["run"], { max }), max).toBe(1);
      expect(refusedWith(), max).toBe(`✘ ${REFUSED_WORDS.max_refused}\n  ${words}\n`);
      expect(refusedWith(), max).not.toMatch(/wallMs|000000/);
    }
  });

  it("refuses an unknown, repeated or malformed bound with its reason before the runner is called", async () => {
    const cases: Array<[string | true, string]> = [
      [true, "--max needs items=N, bytes=SIZE or time=DURATION, separated by commas"],
      ["", "--max needs items=N, bytes=SIZE or time=DURATION, separated by commas"],
      ["files=3", "--max: unknown bound files; the bounds are items, bytes and time"],
      ["items=3,items=4", "--max: items is given twice"],
      ["items", "--max: items needs a value, as items=N"],
      ["items=3.5", "--max: items must be a whole number, not 3.5"],
      ["items=-3", "--max: items must be a whole number, not -3"],
      ["items=99999999999999999", "--max: items must be a whole number, not 99999999999999999"],
      ["bytes=lots", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not lots"],
      // Only the units sizes are printed in: MB and GB, binary as the web says them, or a whole number of bytes.
      ["bytes=50GiB", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 50GiB"],
      ["bytes=750kb", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 750kb"],
      ["bytes=1.5TB", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 1.5TB"],
      ["bytes=5B", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 5B"],
      ["bytes=0.5", "--max: a size with no unit is a number of bytes, and must be whole, not 0.5"],
      // Past what a safe integer holds, an exponent, words for numbers and digits other than ASCII: refused, never read.
      ["bytes=9007199254740992", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 9007199254740992"],
      ["bytes=9007199254740995", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 9007199254740995"],
      ["bytes=8388608GB", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 8388608GB"],
      ["bytes=8796093022208MB", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 8796093022208MB"],
      ["bytes=1e3", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 1e3"],
      ["bytes=1E3GB", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 1E3GB"],
      ["bytes=NaN", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not NaN"],
      ["bytes=Infinity", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not Infinity"],
      ["bytes=\u0661\u0662GB", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not \u0661\u0662GB"],
      ["bytes=\uff11\uff12GB", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not \uff11\uff12GB"],
      // One space before the unit, as sizes are printed; never two, and never one at either end.
      ["bytes=12  GB", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 12  GB"],
      ["bytes= 12GB", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not  12GB"],
      ["bytes=12GB ", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 12GB "],
      ["bytes=12 ", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 12 "],
      // The one space is an ASCII space: never a tab, a no-break space or a newline.
      ["bytes=12\tGB", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 12\tGB"],
      ["bytes=12\u00a0GB", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 12\u00a0GB"],
      ["bytes=12\nGB", "--max: bytes must be a size such as 500MB or 50GB (1 GB is 1,073,741,824 bytes), not 12\nGB"],
      ["time=90\ts", "--max: time must be a duration such as 90s or 5m, not 90\ts"],
      ["time=90\u00a0s", "--max: time must be a duration such as 90s or 5m, not 90\u00a0s"],
      ["time=90\ns", "--max: time must be a duration such as 90s or 5m, not 90\ns"],
      // A count as it is printed, with commas, splits into bounds at them: refused with what to write instead, never read.
      ["items=1,000", "--max: 000 is not a bound; write a number without commas, as items=1000"],
      ["bytes=2,000,000,000,000", "--max: 000 is not a bound; write a number without commas, as items=1000"],
      ["items=5,001,time=90s", "--max: 001 is not a bound; write a number without commas, as items=1000"],
      ["time=90", "--max: time must be a duration such as 90s or 5m, not 90"],
      ["time=1h", "--max: time must be a duration such as 90s or 5m, not 1h"],
      ["time=0.0001s", "--max: time must come to a whole number of milliseconds, not 0.0001s"],
      ["items=3,", "--max: an empty bound; separate items=N, bytes=SIZE and time=DURATION with single commas"],
    ];
    for (const [value, reason] of cases) {
      err = [];
      expect(await reclaim(["run"], { max: value }), String(value)).toBe(1);
      expect(refusedWith(), String(value)).toBe(`✘ ${reason}\n`);
      expect(parseMaxFlag(value), String(value)).toEqual({ ok: false, error: reason });
    }
    expect(passed).toEqual([]);
  });

  it("reads sizes in the units it prints them in and durations in seconds or minutes, and gives a bound above its default to raise", () => {
    expect(parseMaxFlag("items=500,bytes=50GB,time=60s")).toEqual({ ok: true, max: { items: 500, bytes: 50 * 1024 ** 3, wallMs: 60_000 }, raise: {} });
    expect(parseMaxFlag("items=501")).toEqual({ ok: true, max: {}, raise: { items: 501 } });
    expect(parseMaxFlag("bytes=1862GB")).toEqual({ ok: true, max: {}, raise: { bytes: 1862 * 1024 ** 3 } });
    expect(parseMaxFlag("bytes=500")).toEqual({ ok: true, max: { bytes: 500 }, raise: {} });
    expect(parseMaxFlag("bytes=12mb,time=2.5m")).toEqual({ ok: true, max: { bytes: 12 * 1024 ** 2 }, raise: { wallMs: 150_000 } });
    expect(parseMaxFlag("time=0s,items=0")).toEqual({ ok: true, max: { wallMs: 0, items: 0 }, raise: {} });
    // A tenth of a GB is rarely a whole number of bytes: what is left of a byte is dropped, never rounded up past what was written.
    expect(parseMaxFlag("bytes=1.3GB")).toEqual({ ok: true, max: { bytes: 1_395_864_371 }, raise: {} });
    expect(parseMaxFlag("bytes=186.2GB")).toEqual({ ok: true, max: { bytes: 199_930_727_628 }, raise: {} });
    // The default to the byte, as a number of bytes, is the default and no raise.
    expect(parseMaxFlag("bytes=200000000000")).toEqual({ ok: true, max: { bytes: RECLAIM_RUN_LIMITS.bytesMax }, raise: {} });
    expect(parseMaxFlag("bytes=200000000001")).toEqual({ ok: true, max: {}, raise: { bytes: 200_000_000_001 } });
    // The largest whole number of bytes a safe integer holds is read exactly, not a byte off.
    expect(parseMaxFlag("bytes=9007199254740991")).toEqual({ ok: true, max: {}, raise: { bytes: Number.MAX_SAFE_INTEGER } });
    // A size as it is printed, one space before its unit.
    expect(parseMaxFlag("bytes=12 GB")).toEqual({ ok: true, max: { bytes: 12 * 1024 ** 3 }, raise: {} });
    expect(parseMaxFlag("bytes=2.5 MB,time=1m")).toEqual({ ok: true, max: { bytes: 2_621_440, wallMs: 60_000 }, raise: {} });
    // A duration as it is printed, "90 s", reads back too; never with two spaces.
    expect(parseMaxFlag("time=90 s")).toEqual({ ok: true, max: {}, raise: { wallMs: 90_000 } });
    expect(parseMaxFlag("time=90  s")).toEqual({ ok: false, error: "--max: time must be a duration such as 90s or 5m, not 90  s" });
    // The default as printed, 186.3 GB, reads back as 38 MB more than the default: a raise, shown with the exact default beside it.
    expect(formatBytes(RECLAIM_RUN_LIMITS.bytesMax)).toBe("186.3 GB");
    expect(parseMaxFlag("bytes=186.3GB")).toEqual({ ok: true, max: {}, raise: { bytes: 200_038_101_811 } });
  });

  it("never rounds a size up: what is read is at most what was written, and less only by part of a byte", () => {
    const units = { MB: 1024n ** 2n, GB: 1024n ** 3n } as const;
    let checked = 0;
    for (const [unit, size] of Object.entries(units)) {
      for (let whole = 0; whole <= 2_000; whole += 13) {
        for (const fraction of ["", "1", "05", "3", "99", "123456789", "999999999999"]) {
          const digits = fraction === "" ? String(whole) : `${whole}.${fraction}`;
          const read = parseMaxFlag(`bytes=${digits}${unit}`);
          if (!read.ok) throw new Error(`${digits}${unit}: ${read.error}`);
          const value = BigInt((read.max.bytes ?? read.raise.bytes)!);
          // value <= written < value + 1, in exact integers: written is digits times the unit over 10^(its decimals).
          const scale = 10n ** BigInt(fraction.length);
          const written = BigInt(`${whole}${fraction}`) * size;
          expect(value * scale <= written && written < (value + 1n) * scale, `${digits}${unit} read as ${value}`).toBe(true);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(2_000);
  });

  it("reads back every size it prints as a size that prints the same", () => {
    const sizes: number[] = [];
    for (let bytes = 104_858; bytes < 2_100_000_000_000; bytes = Math.ceil(bytes * 1.013) + 7) sizes.push(bytes);
    sizes.push(RECLAIM_RUN_LIMITS.bytesMax, 1024 ** 3, 10 * 1024 ** 2);
    let checked = 0;
    for (const bytes of sizes) {
      const printed = formatBytes(bytes);
      // 1024 MB is a GB less a fraction of a MB; read back, it is exactly one GB, and prints as one.
      if (printed === "1024 MB") continue;
      // As printed, with its space: passed back quoted, it reads.
      const read = parseMaxFlag(`bytes=${printed}`);
      expect(read.ok, printed).toBe(true);
      const value = read.ok ? (read.max.bytes ?? read.raise.bytes)! : 0;
      expect([printed, formatBytes(value)]).toEqual([printed, printed]);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(1_000);
  });

  it("says a refusal in words and exits 1: through the real entry point, the daemon's tree and actions turned off", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      err.push(String(chunk));
      return true;
    });
    // Through the real entry point, a run with no raise asks neither stream whether it is a terminal.
    let reads = 0;
    for (const stream of [process.stdin, process.stdout]) {
      const own = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", {
        configurable: true,
        get() {
          reads += 1;
          return false;
        },
      });
      onTestFinished(() => {
        if (own === undefined) delete (stream as { isTTY?: boolean }).isTTY;
        else Object.defineProperty(stream, "isTTY", own);
      });
    }
    vi.stubEnv("XPC_SERVICE_NAME", LAUNCHD_LABEL);
    expect(await runCli(["reclaim", "run"])).toBe(1);
    expect(refusedWith()).toBe(`✘ ${REFUSED_WORDS.daemon}\n`);
    err = [];
    vi.stubEnv("XPC_SERVICE_NAME", "");
    vi.stubEnv("SEORAK_ACTIONS", "0");
    expect(await runCli(["reclaim", "run", "--dry-run"])).toBe(1);
    expect(refusedWith()).toBe(`✘ ${REFUSED_WORDS.disabled}\n`);
    expect(REFUSED_WORDS.disabled).toBe("Actions are turned off in this shell's environment, so nothing ran.");
    expect(out).toEqual([]);
    // --json says the refusal as data, and still exits 1.
    err = [];
    expect(await runCli(["reclaim", "run", "--json"])).toBe(1);
    expect(JSON.parse(out.join(""))).toMatchObject({ refused: "disabled", requests: [] });
    expect(err).toEqual([]);
    expect(reads).toBe(0);
    expect(existsSync(actionsDirectory(sb.seorak))).toBe(false);
  });

  it("exits 1 when the run stops on an error, after saying what it did", async () => {
    makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    // A folder where the audit goes: the run cannot write it, so it takes nothing.
    mkdirSync(actionAuditPath(sb.seorak));
    expect(await reclaim(["run"])).toBe(1);
    // Never "Nothing is queued": one is, and the run stopped before taking it.
    expect(printed()).toBe("seorak reclaim run: 0 requests\n");
    expect(refusedWith()).toMatch(/^✘ the action audit cannot be opened: EISDIR/);
    expect(existsSync(join(sb.tmp, "live-git-a"))).toBe(true);
  });

  it("--json prints the run's result as the runner returns it", async () => {
    makeMember("live-git-a");
    const resourceId = ledger(["live-git-a"]);
    const request = queue(resourceId);
    expect(await reclaim(["run"], { json: true })).toBe(0);
    const result = JSON.parse(printed()) as ReclaimRunResult;
    expect(result).toMatchObject({ refused: null, dryRun: false, error: null, requests: [expect.objectContaining({ requestRef: request.requestRef, outcome: "done", removed: 1 })] });
    expect(result.described[request.requestRef]).toEqual({ action: "clean", kind: "temp_dir", label: `$TMP/${PATTERN}`, resourceRef: request.resourceRef });
  });

  it("refuses an unknown flag, a value its switches do not take, and an argument", async () => {
    expect(await reclaim(["run"], { force: true })).toBe(1);
    expect(await reclaim(["run"], { "dry-run": "yes" })).toBe(1);
    expect(await reclaim(["run"], { json: "yes" })).toBe(1);
    expect(await reclaim(["run", "now"])).toBe(1);
    expect(err).toEqual([
      "✘ unknown reclaim run flag: --force\n",
      "✘ --dry-run does not take a value\n",
      "✘ --json does not take a value\n",
      "✘ unexpected reclaim run argument: now\n",
    ]);
    expect(passed).toEqual([]);
  });
});

describe("a run's words", () => {
  const summary = (overrides: Partial<ReclaimRunResult["requests"][number]>): ReclaimRunResult["requests"][number] => ({
    requestRef: `req_${"1".repeat(32)}`,
    outcome: "done",
    reason: null,
    removed: 0,
    partial: 0,
    bytesFreed: 0,
    pruned: 0,
    trashed: 0,
    bytesTrashed: 0,
    skipped: {},
    left: 0,
    ...overrides,
  });
  const result = (overrides: Partial<ReclaimRunResult>): ReclaimRunResult => ({
    refused: null,
    dryRun: false,
    bounds: { items: 500, bytes: 200_000_000_000, wallMs: 60_000, raised: [] },
    runId: "0".repeat(16),
    requests: [],
    described: {},
    liveRun: false,
    remainders: [],
    notReached: 0,
    aboveCeiling: null,
    error: null,
    resolved: null,
    ...overrides,
  });

  it("says what a dry run would do for every outcome, never what a run did", () => {
    const outcomes = Object.keys(REQUEST_OUTCOME_WORDS) as Array<keyof typeof REQUEST_OUTCOME_WORDS>;
    expect(Object.keys(DRY_RUN_OUTCOME_WORDS).sort()).toEqual([...outcomes].sort());
    for (const outcome of outcomes) {
      const dry = formatRun(result({ dryRun: true, requests: [summary({ outcome })] }));
      const real = formatRun(result({ requests: [summary({ outcome })] }));
      expect(dry, outcome).toContain(`\n  ${DRY_RUN_OUTCOME_WORDS[outcome]}.\n`);
      expect(real, outcome).toContain(`\n  ${REQUEST_OUTCOME_WORDS[outcome]}.\n`);
      // Only in_flight is already said as what holds now; every other outcome a dry run says differently.
      if (outcome !== "in_flight") expect(dry, outcome).not.toContain(`\n  ${REQUEST_OUTCOME_WORDS[outcome]}.\n`);
    }
    for (const claim of ["Done", "Closed out"]) expect(Object.values(DRY_RUN_OUTCOME_WORDS).some((words) => words.startsWith(claim))).toBe(false);
  });

  it("says how many requests are still queued, and that nothing is only when nothing is", () => {
    expect(formatRun(result({}))).toBe("seorak reclaim run: 0 requests\n\nNothing is queued.\n");
    // Before any request, only the time bound stops a run, and the line says so.
    expect(formatRun(result({ notReached: 1 }))).toBe(`seorak reclaim run: 0 requests\n\n${TIME_BOUND_FIRST}\n${STILL_QUEUED_ONE}\n`);
    expect(formatRun(result({ notReached: 1_234 }))).toBe(`seorak reclaim run: 0 requests\n\n${TIME_BOUND_FIRST}\n1,234 requests were not reached and are still queued.\n`);
    expect(STILL_QUEUED_MANY).toBe("{count} requests were not reached and are still queued.");
    // After a request that stopped at a bound, that request's own words say which, and the count follows.
    const after = formatRun(result({ requests: [summary({ outcome: "bounded", reason: "time_limit" })], notReached: 2 }));
    expect(after).toContain(`\n\n2 requests were not reached and are still queued.\n`);
    expect(after).not.toContain(TIME_BOUND_FIRST);
    // Its reason already says the time bound, so no line of its own does.
    expect(after).not.toContain(`\n${TIME_BOUND_REACHED}\n`);
    expect(after).not.toContain("Nothing is queued.");
    // After a request that did not stop at a bound, only the time bound can have stopped the run, and the line says so.
    for (const ended of [summary({ outcome: "abandoned" }), summary({ outcome: "invalid", reason: "stale_fingerprint" }), summary({ outcome: "done" })]) {
      for (const dryRun of [false, true]) {
        const timed = formatRun(result({ dryRun, requests: [ended], notReached: 2 }));
        expect(timed, `${ended.outcome} ${dryRun}`).toContain(`\n\n${TIME_BOUND_REACHED}\n2 requests were not reached and are still queued.\n`);
        expect(timed, `${ended.outcome} ${dryRun}`).not.toContain(TIME_BOUND_FIRST);
      }
    }
    // The last request reached is the one that matters: one that ended bounded says its own bound.
    expect(formatRun(result({ requests: [summary({ outcome: "done" }), summary({ outcome: "bounded", reason: "time_limit" })], notReached: 1 }))).not.toContain(`\n${TIME_BOUND_REACHED}\n`);
    expect(formatRun(result({ requests: [summary({ outcome: "bounded", reason: "time_limit" }), summary({ outcome: "done" })], notReached: 1 }))).toContain(`\n\n${TIME_BOUND_REACHED}\n${STILL_QUEUED_ONE}\n`);
    // With nothing left queued, no time line.
    expect(formatRun(result({ requests: [summary({ outcome: "done" })] }))).not.toContain(`\n${TIME_BOUND_REACHED}\n`);
    // A run that stopped on an error says so through its error, never as an empty queue.
    expect(formatRun(result({ error: "the run stopped: boom" }))).toBe("seorak reclaim run: 0 requests\n");
  });

  it("names each skip with its words and count, says the census copy for a running git, and points at the doctor for a flag", () => {
    const text = formatRun(result({ requests: [summary({ outcome: "skipped", reason: null, skipped: { git_running: 2, flagged: 1, in_use: 3 } })] }));
    expect(text).toContain(`    Left as it was:\n      ${MEMBER_SKIP_WORDS.git_running} (2)\n      ${MEMBER_SKIP_WORDS.flagged} (1)\n      ${MEMBER_SKIP_WORDS.in_use} (3)\n`);
    expect(text).toContain(`\n${GIT_RUNNING_COPY}\n`);
    expect(GIT_RUNNING_COPY).toBe("A git process was running, so the locks were left in place. Git runs often while an agent runs its tests; run this again when none is.");
    expect(text).toContain(`\n${DOCTOR_POINTER}\n`);
    expect(DOCTOR_POINTER).toBe("seorak reclaim doctor shows which folders can stop the runner.");
    expect(text.indexOf(GIT_RUNNING_COPY)).toBe(text.lastIndexOf(GIT_RUNNING_COPY));

    // A failed set-aside points at the doctor too, and nothing else does.
    expect(formatRun(result({ requests: [summary({ skipped: { set_aside_failed: 1 } })] }))).toContain(DOCTOR_POINTER);
    const quiet = formatRun(result({ requests: [summary({ skipped: { in_use: 1 } })] }));
    expect(quiet).not.toContain(DOCTOR_POINTER);
    expect(quiet).not.toContain(GIT_RUNNING_COPY);
    // One running git is enough for the census copy.
    expect(formatRun(result({ requests: [summary({ skipped: { git_running: 1 } })] }))).toContain(`\n${GIT_RUNNING_COPY}\n`);
  });

  it("says what a request removed, left part of, pruned, trashed and did not reach", () => {
    const text = formatRun(
      result({ requests: [summary({ outcome: "bounded", reason: "item_limit", removed: 2, partial: 1, bytesFreed: 2_500_000, pruned: 1, trashed: 3, bytesTrashed: 4_000_000_000, left: 7 })] }),
    );
    expect(text).toContain(`  ${REQUEST_OUTCOME_WORDS.bounded}. ${REQUEST_REASON_WORDS.item_limit}.\n`);
    expect(text).toContain("    Removed 2. Partly removed 1. Freed 2.4 MB. Pruned 1. Moved to the Trash 3, holding 3.7 GB; nothing is freed until the Trash is emptied. Not reached 7.\n");
    // What partly removed items freed is said even when nothing was removed whole.
    expect(formatRun(result({ requests: [summary({ partial: 1, bytesFreed: 3 * 1024 ** 2 })] }))).toContain("    Partly removed 1. Freed 3 MB.\n");
    expect(formatRun(result({ requests: [summary({ removed: 1 })] }))).toContain("    Removed 1.\n");
  });

  it("names the remainders as set aside by earlier runs that could not finish removing them, and a request with no ledger row by its ref", () => {
    const text = formatRun(result({ remainders: ["/T/.seorak-aside-1", "/T/.seorak-aside-2"], requests: [summary({ outcome: "abandoned" })], described: {} }));
    expect(REMAINDERS_COPY).toBe(
      "Set aside by earlier runs that could not finish removing them. This run did not touch them, and Seorak does not remove them automatically:",
    );
    expect(text).toContain(`\n${REMAINDERS_COPY}\n  /T/.seorak-aside-1\n  /T/.seorak-aside-2\n`);
    expect(text).toContain(`  ${REQUEST_OUTCOME_WORDS.abandoned}.\n    Request req_${"1".repeat(32)}\n`);
    // A real run that closed one out points at the log once, after the requests; a dry run closed out nothing, and no other outcome points there.
    expect(text).toContain(`\n\n${LOG_POINTER}\n`);
    expect(text.indexOf(LOG_POINTER)).toBe(text.lastIndexOf(LOG_POINTER));
    expect(formatRun(result({ requests: [summary({ outcome: "abandoned" }), summary({ outcome: "abandoned", requestRef: `req_${"2".repeat(32)}` })] })).split(LOG_POINTER)).toHaveLength(2);
    expect(formatRun(result({ dryRun: true, requests: [summary({ outcome: "abandoned" })] }))).not.toContain(LOG_POINTER);
    for (const outcome of Object.keys(REQUEST_OUTCOME_WORDS).filter((one) => one !== "abandoned") as Array<keyof typeof REQUEST_OUTCOME_WORDS>) {
      expect(formatRun(result({ requests: [summary({ outcome })] })), outcome).not.toContain(LOG_POINTER);
    }
  });

  it("says a raised bound with its default, and every member outcome has words", () => {
    expect(formatRun(result({ bounds: { items: 500, bytes: 2_000_000_000_000, wallMs: 60_000, raised: ["bytes"] } }))).toContain(
      // The default is shown to the byte too: printed in GB it is a tenth's floor away from what reads back.
      "Bounds raised: bytes 1862.6 GB (2,000,000,000,000 bytes), default 186.3 GB (200,000,000,000 bytes)\n",
    );
    expect(Object.keys(MEMBER_OUTCOME_WORDS).sort()).toEqual(["partial", "pruned", "removed", "skipped", "trashed"]);
  });

  it("pins what each outcome and refusal says, so no word change can claim an action, and no table says an internal name", () => {
    expect(REQUEST_OUTCOME_WORDS).toEqual({
      done: "Done",
      skipped: "Skipped",
      expired: "Expired",
      invalid: "Refused",
      bounded: "Stopped at a run bound, and what it did not reach is left as it was",
      abandoned: "Closed out without acting on it: an earlier run took it and stopped before finishing",
      failed: "Failed",
      in_flight: "A run in progress holds this request. A run started now would be refused",
    });
    expect(DRY_RUN_OUTCOME_WORDS).toEqual({
      done: "A run would carry this out",
      skipped: "A run would skip this",
      expired: "Expired, so a run would close it out unacted on",
      invalid: "A run would refuse this",
      bounded: "A run would stop here at a run bound, and leave what it did not reach as it was",
      abandoned: "A run would close this out unacted on: an earlier run took it and stopped",
      failed: "The dry run could not finish checking this",
      in_flight: "A run in progress holds this request. A run started now would be refused",
    });
    expect(REFUSED_WORDS).toEqual({
      disabled: "Actions are turned off in this shell's environment, so nothing ran.",
      daemon: "A run cannot start inside the collector's background service, so nothing ran.",
      locked: "Another run is in progress, so this one did not start.",
      actions_unavailable: "The runner's folders or records cannot be used, so nothing ran.",
      max_refused: "A bound asked for is not one this run may take, so nothing ran.",
    });
    expect(MEMBER_OUTCOME_WORDS).toEqual({
      removed: "Removed",
      partial: "Partly removed",
      trashed: "Moved to the Trash",
      pruned: "Pruned by the tool's own command",
      skipped: "Left as it was",
    });
    for (const table of [REQUEST_OUTCOME_WORDS, DRY_RUN_OUTCOME_WORDS, REQUEST_REASON_WORDS, MEMBER_OUTCOME_WORDS, MEMBER_SKIP_WORDS, REFUSED_WORDS]) {
      for (const [code, words] of Object.entries(table)) {
        expect(words, code).not.toContain("_");
      }
    }
    for (const copy of [LOCKED_NOT_LIVE, DRY_RUN_COPY, LIVE_RUN_DRY_COPY, GIT_RUNNING_COPY, REMAINDERS_COPY, DOCTOR_POINTER, LOG_POINTER, TIME_BOUND_FIRST, TIME_BOUND_REACHED, STILL_QUEUED_ONE, STILL_QUEUED_MANY]) {
      expect(copy).not.toContain("_");
    }
  });
});

// ---------------------------------------------------------------------------
// log
// ---------------------------------------------------------------------------

/** Write the audit as the runner does: one JSON line each, a regular file this user owns at 0600. */
function writeAudit(lines: readonly object[]): string {
  mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
  const path = actionAuditPath(sb.seorak);
  writeFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), { mode: 0o600 });
  return path;
}

/** Write a rotated audit as the runner leaves one: renamed aside at `at`, a regular file this user owns at 0600. */
function writeRotated(at: Date, lines: readonly object[], mode = 0o600): string {
  mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
  const path = join(actionsDirectory(sb.seorak), rotatedAuditName(at));
  writeFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), { mode });
  chmodSync(path, mode);
  return path;
}

const RUN_A = "a".repeat(16);
const RUN_B = "b".repeat(16);
const RUN_C = "c".repeat(16);
const REQ_A = `req_${"a".repeat(32)}`;
const REQ_B = `req_${"b".repeat(32)}`;
const REQ_C = `req_${"c".repeat(32)}`;
const context = (requestRef: string) => ({ requestRef, resourceId: "local-id", kind: "temp_dir", scope: "machine", repoId: null, action: "clean", source: "terminal" });
const requestLine = (runId: string, at: string, requestRef: string, overrides: object = {}) => ({
  v: 1,
  at,
  runId,
  phase: "request",
  ...context(requestRef),
  outcome: "done",
  reason: null,
  removed: 1,
  partial: 0,
  bytesFreed: 64,
  pruned: 0,
  trashed: 0,
  bytesTrashed: 0,
  skipped: {},
  left: 0,
  ...overrides,
});
const afterLine = (runId: string, at: string, requestRef: string, location: string, overrides: object = {}) => ({
  v: 1,
  at,
  runId,
  phase: "after",
  requestRef,
  location,
  outcome: "removed",
  reason: null,
  setAside: `${location}.aside`,
  bytesFreed: 64,
  bytesTrashed: 0,
  error: null,
  ...overrides,
});

function sampleAudit(): object[] {
  const atA = "2026-12-09T10:00:00.000Z";
  const atB = "2026-12-10T10:00:00.000Z";
  const atC = "2026-12-10T11:00:00.000Z";
  return [
    { v: 1, at: atA, runId: RUN_A, phase: "bounds", items: 1_000, bytes: 200_000_000_000, wallMs: 60_000, raised: ["items"] },
    { v: 1, at: atA, runId: RUN_A, phase: "before", ...context(REQ_A), location: "/T/live-git-a", setAside: "/T/live-git-a.aside", inode: 1, device: 1, privateBytes: 64, ledgerPrivateBytes: 64 },
    afterLine(RUN_A, atA, REQ_A, "/T/live-git-a"),
    requestLine(RUN_A, atA, REQ_A),
    { v: 1, at: atB, runId: RUN_B, phase: "remainders", locations: ["/T/.seorak-aside-old"] },
    afterLine(RUN_B, atB, REQ_B, "/T/live-git-b", { outcome: "skipped", reason: "in_use", setAside: null, bytesFreed: 0 }),
    requestLine(RUN_B, atB, REQ_B, { outcome: "skipped", reason: "owner_live", removed: 0, bytesFreed: 0, skipped: { in_use: 1 } }),
    // A run that stopped during its request: an item, and no request line.
    afterLine(RUN_C, atC, REQ_C, "/T/live-git-c"),
  ];
}

describe("seorak reclaim log", () => {
  it("prints each run newest first: its time, raised bounds, each request and item with its path, and the remainders", async () => {
    writeAudit(sampleAudit());
    expect(await reclaim(["log"])).toBe(0);
    const text = printed();
    expect(text.split("\n")[0]).toBe("seorak reclaim log: what each run did, newest first, from the audit and every file rotated from it");
    const runC = text.indexOf(`Run ${RUN_C} at 2026-12-10T11:00:00.000Z`);
    const runB = text.indexOf(`Run ${RUN_B} at 2026-12-10T10:00:00.000Z`);
    const runA = text.indexOf(`Run ${RUN_A} at 2026-12-09T10:00:00.000Z`);
    expect(runC).toBeGreaterThan(0);
    expect(runB).toBeGreaterThan(runC);
    expect(runA).toBeGreaterThan(runB);
    expect(text).toContain(`  Bounds raised: items 1,000, default 500\n`);
    expect(text).toContain(`  Request ${REQ_A}, ${FIX_LABELS.clean}: ${REQUEST_OUTCOME_WORDS.done}.\n    Removed 1. Freed <0.1 MB.\n    ${MEMBER_OUTCOME_WORDS.removed}: /T/live-git-a, freed <0.1 MB\n`);
    expect(text).toContain(`  Request ${REQ_B}, ${FIX_LABELS.clean}: ${REQUEST_OUTCOME_WORDS.skipped}. ${REQUEST_REASON_WORDS.owner_live}.\n`);
    expect(text).toContain(`    ${MEMBER_OUTCOME_WORDS.skipped}: /T/live-git-b (${MEMBER_SKIP_WORDS.in_use})\n`);
    expect(text).toContain(`  ${REMAINDERS_COPY}\n    /T/.seorak-aside-old\n`);
    expect(text).toContain(`  Request ${REQ_C}: no summary line; the run stopped during it\n    ${MEMBER_OUTCOME_WORDS.removed}: /T/live-git-c, freed <0.1 MB\n`);
    for (const code of ["owner_live", "in_use", "\"phase\""]) expect(text).not.toContain(code);
  });

  it("--json prints the audit's lines grouped by run, newest first", async () => {
    const lines = sampleAudit();
    writeAudit(lines);
    expect(await reclaim(["log"], { json: true })).toBe(0);
    const runs = (JSON.parse(printed()) as { runs: Array<{ runId: string; lines: object[] }> }).runs;
    expect(runs.map((run) => run.runId)).toEqual([RUN_C, RUN_B, RUN_A]);
    expect(runs[2]!.lines).toEqual(lines.slice(0, 4));
    expect(runs[1]!.lines).toEqual(lines.slice(4, 7));
  });

  it("says no run has been recorded when there is no audit, and changes nothing", async () => {
    expect(await reclaim(["log"])).toBe(0);
    expect(printed()).toBe("seorak reclaim log: what each run did, newest first, from the audit and every file rotated from it\n\nNo run has been recorded yet.\n");
    out = [];
    expect(await reclaim(["log"], { json: true })).toBe(0);
    expect(JSON.parse(printed())).toEqual({ runs: [], unreadableFiles: 0 });
    expect(readdirSync(sb.seorak)).toEqual([]);
  });

  it("does not read an audit reached through a link, one that is not a regular file, or one others may write, and exits 1", async () => {
    const real = join(sb.root, "elsewhere.jsonl");
    writeFileSync(real, `${JSON.stringify(requestLine(RUN_A, "2026-12-09T10:00:00.000Z", REQ_A))}\n`, { mode: 0o600 });
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    symlinkSync(real, actionAuditPath(sb.seorak));
    expect(await reclaim(["log"])).toBe(1);
    expect(refusedWith()).toBe("✘ reclaim log: the audit cannot be read: it is not a regular file this user owns and only this user may write\n");
    expect(out).toEqual([]);

    for (const make of [
      () => mkdirSync(actionAuditPath(sb.seorak)),
      // Writable by others: not a file the runner wrote, so not read.
      () => {
        writeAudit(sampleAudit());
        chmodSync(actionAuditPath(sb.seorak), 0o666);
      },
    ]) {
      err = [];
      rmSync(actionAuditPath(sb.seorak), { recursive: true, force: true });
      make();
      expect(await reclaim(["log"])).toBe(1);
      expect(refusedWith()).toBe("✘ reclaim log: the audit cannot be read: it is not a regular file this user owns and only this user may write\n");
    }
    expect(refusedWith()).toContain("✘ reclaim log: the audit cannot be read");
    expect(out).toEqual([]);

    // An actions folder that is a link: nothing in it is read.
    err = [];
    const elsewhere = join(sb.root, "elsewhere-actions");
    mkdirSync(elsewhere, { mode: 0o700 });
    writeFileSync(join(elsewhere, "audit.jsonl"), `${JSON.stringify(requestLine(RUN_A, "2026-12-09T10:00:00.000Z", REQ_A))}\n`, { mode: 0o600 });
    rmSync(actionsDirectory(sb.seorak), { recursive: true, force: true });
    symlinkSync(elsewhere, actionsDirectory(sb.seorak));
    expect(await reclaim(["log"])).toBe(1);
    expect(refusedWith()).toBe("✘ reclaim log: the audit cannot be read: it is not a regular file this user owns and only this user may write\n");
    expect(out).toEqual([]);

    // The same with no current file behind the link, only a rotated one: refused, never "no run" with a count of unread files.
    err = [];
    rmSync(join(elsewhere, "audit.jsonl"));
    writeFileSync(join(elsewhere, rotatedAuditName(new Date("2026-12-08T12:00:00.000Z"))), `${JSON.stringify(requestLine(RUN_A, "2026-12-08T10:00:00.000Z", REQ_A))}\n`, { mode: 0o600 });
    expect(await reclaim(["log"])).toBe(1);
    expect(refusedWith()).toBe("✘ reclaim log: the audit cannot be read: it is not a regular file this user owns and only this user may write\n");
    expect(out).toEqual([]);
  });

  it("reads every audit file, rotated ones first, so a run in a file rotated aside is still shown, newest run first", async () => {
    const atA = "2026-12-08T10:00:00.000Z";
    const atB = "2026-12-09T10:00:00.000Z";
    const atC = "2026-12-10T10:00:00.000Z";
    writeRotated(new Date("2026-12-08T12:00:00.000Z"), [requestLine(RUN_A, atA, REQ_A)]);
    writeRotated(new Date("2026-12-09T12:00:00.000Z"), [requestLine(RUN_B, atB, REQ_B)]);
    writeAudit([requestLine(RUN_C, atC, REQ_C)]);
    expect(await reclaim(["log"])).toBe(0);
    const text = printed();
    const at = [RUN_C, RUN_B, RUN_A].map((run) => text.indexOf(`Run ${run} at `));
    expect(at[0]).toBeGreaterThan(0);
    expect(at[1]).toBeGreaterThan(at[0]!);
    expect(at[2]).toBeGreaterThan(at[1]!);
    expect(text).not.toContain("could not be read");

    out = [];
    expect(await reclaim(["log"], { json: true })).toBe(0);
    const json = JSON.parse(printed()) as { runs: Array<{ runId: string }>; unreadableFiles: number };
    expect(json.runs.map((run) => run.runId)).toEqual([RUN_C, RUN_B, RUN_A]);
    expect(json.unreadableFiles).toBe(0);

    // With no current file, as after a rotation whose run wrote nothing yet, the rotated runs are still the log.
    rmSync(actionAuditPath(sb.seorak));
    out = [];
    expect(await reclaim(["log"])).toBe(0);
    expect(printed()).toContain(`Run ${RUN_B} at `);
    expect(printed()).not.toContain("No run has been recorded yet.");
  });

  it("says how many rotated audit files it could not read, and shows the runs in the rest", async () => {
    writeRotated(new Date("2026-12-08T12:00:00.000Z"), [requestLine(RUN_A, "2026-12-08T10:00:00.000Z", REQ_A)], 0o620);
    writeAudit([requestLine(RUN_C, "2026-12-10T10:00:00.000Z", REQ_C)]);
    expect(await reclaim(["log"])).toBe(0);
    const text = printed();
    expect(text).toContain(`Run ${RUN_C} at `);
    expect(text).not.toContain(`Run ${RUN_A} at `);
    expect(text).toContain("\n1 earlier audit file could not be read, so its runs are not shown.\n");
    out = [];
    expect(await reclaim(["log"], { json: true })).toBe(0);
    expect((JSON.parse(printed()) as { unreadableFiles: number }).unreadableFiles).toBe(1);

    writeRotated(new Date("2026-12-09T12:00:00.000Z"), [requestLine(RUN_B, "2026-12-09T10:00:00.000Z", REQ_B)], 0o602);
    out = [];
    expect(await reclaim(["log"])).toBe(0);
    expect(printed()).toContain("\n2 earlier audit files could not be read, so their runs are not shown.\n");
    // Nothing about unread files when there are none.
    rmSync(actionsDirectory(sb.seorak), { recursive: true, force: true });
    writeAudit([requestLine(RUN_C, "2026-12-10T10:00:00.000Z", REQ_C)]);
    out = [];
    expect(await reclaim(["log"])).toBe(0);
    expect(printed()).not.toContain("could not be read");
  });

  it("says no run can be shown, never that none was recorded, when the only runs are in files it could not read (U7c R1)", async () => {
    writeRotated(new Date("2026-12-08T12:00:00.000Z"), [requestLine(RUN_A, "2026-12-08T10:00:00.000Z", REQ_A)], 0o620);
    expect(await reclaim(["log"])).toBe(0);
    expect(printed()).toBe(
      "seorak reclaim log: what each run did, newest first, from the audit and every file rotated from it\n\nNo run can be shown.\n\n1 earlier audit file could not be read, so its runs are not shown.\n",
    );
    out = [];
    expect(await reclaim(["log"], { json: true })).toBe(0);
    expect(JSON.parse(printed())).toEqual({ runs: [], unreadableFiles: 1 });
    // With a run to show beside an unread file, neither sentence about no run.
    writeAudit([requestLine(RUN_C, "2026-12-10T10:00:00.000Z", REQ_C)]);
    out = [];
    expect(await reclaim(["log"])).toBe(0);
    expect(printed()).not.toMatch(/No run (can be shown|has been recorded yet)/);
    // An actions folder with nothing in it, unread or not, is a log with no run recorded.
    rmSync(actionsDirectory(sb.seorak), { recursive: true, force: true });
    mkdirSync(actionsDirectory(sb.seorak), { mode: 0o700 });
    out = [];
    expect(await reclaim(["log"])).toBe(0);
    expect(printed()).toContain("\nNo run has been recorded yet.\n");
    expect(printed()).not.toContain("No run can be shown.");
  });

  it("refuses when the actions folder cannot be listed, so a rotated file's runs never vanish without a word (U7c R2)", async () => {
    writeRotated(new Date("2026-12-08T12:00:00.000Z"), [requestLine(RUN_A, "2026-12-08T10:00:00.000Z", REQ_A)]);
    writeRotated(new Date("2026-12-09T12:00:00.000Z"), [requestLine(RUN_B, "2026-12-09T10:00:00.000Z", REQ_B)]);
    writeAudit([requestLine(RUN_C, "2026-12-10T10:00:00.000Z", REQ_C)]);
    chmodSync(actionsDirectory(sb.seorak), 0o300);
    try {
      for (const flags of [{}, { json: true }]) {
        out = [];
        err = [];
        expect(await reclaim(["log"], flags)).toBe(1);
        expect(refusedWith()).toBe("✘ reclaim log: the audit cannot be read: the folder that holds it cannot be listed, so the files rotated from it cannot be found\n");
        expect(out).toEqual([]);
      }
    } finally {
      chmodSync(actionsDirectory(sb.seorak), 0o700);
    }
    // A file where the folder should be is refused as before, as an audit it cannot read: only a real folder is "cannot be listed".
    rmSync(actionsDirectory(sb.seorak), { recursive: true, force: true });
    writeFileSync(actionsDirectory(sb.seorak), "", { mode: 0o600 });
    out = [];
    err = [];
    expect(await reclaim(["log"])).toBe(1);
    expect(refusedWith()).toBe("✘ reclaim log: the audit cannot be read: it is not a regular file this user owns and only this user may write\n");
    expect(out).toEqual([]);
  });

  it("says a run's journal_pruned lines as leaving the list of set-aside locations, once per location, under the newest run that named it", async () => {
    const atA = "2026-12-08T10:00:00.000Z";
    const atB = "2026-12-09T10:00:00.000Z";
    const pruned = (runId: string, at: string, locations: string[]) => ({ v: 1, at, runId, phase: "journal_pruned", count: locations.length, locations });
    const lines = [
      // An older run named /R/x and /R/y; its rewrite failed, so the next run named /R/x again (U7a F5).
      pruned(RUN_A, atA, ["/R/x", "/R/y"]),
      requestLine(RUN_A, atA, REQ_A),
      // A run whose drop took two lines, each with its own count, and one location twice.
      pruned(RUN_B, atB, ["/R/x", "/R/z"]),
      pruned(RUN_B, atB, ["/R/w", "/R/z"]),
      { v: 1, at: atB, runId: RUN_B, phase: "remainders", locations: ["/T/.seorak-aside-old"] },
    ];
    // The oldest run, in a rotated file, named only /R/w, which a later run named again: nothing of it is said.
    writeRotated(new Date("2026-12-07T12:00:00.000Z"), [pruned(RUN_C, "2026-12-07T10:00:00.000Z", ["/R/w"]), requestLine(RUN_C, "2026-12-07T10:00:00.000Z", REQ_C)]);
    writeAudit(lines);
    expect(await reclaim(["log"])).toBe(0);
    const text = printed();
    expect(JOURNAL_PRUNED_COPY).toBe("Leaving the list of set-aside locations:");
    const runB = text.slice(text.indexOf(`Run ${RUN_B} at `), text.indexOf(`Run ${RUN_A} at `));
    const runA = text.slice(text.indexOf(`Run ${RUN_A} at `), text.indexOf(`Run ${RUN_C} at `));
    const runC = text.slice(text.indexOf(`Run ${RUN_C} at `));
    // One block per run, in the order the run wrote it, each location once.
    expect(runB).toContain(`  ${JOURNAL_PRUNED_COPY}\n    /R/x\n    /R/z\n    /R/w\n  ${REMAINDERS_COPY}\n`);
    expect(runB.split(JOURNAL_PRUNED_COPY)).toHaveLength(2);
    // The older run's /R/x is the newer run's now: only /R/y is said under it.
    expect(runA).toContain(`  ${JOURNAL_PRUNED_COPY}\n    /R/y\n  Request`);
    expect(runA).not.toContain("/R/x");
    // Everything the oldest run named, a newer run named again: no block at all.
    expect(runC).not.toContain(JOURNAL_PRUNED_COPY);
    expect(runC).not.toContain("/R/w");
    // Never said as gone, removed or deleted: the line records an intent (U7a F5, F6).
    for (const word of [/\bgone\b/i, /\bremoved\b/i, /\bdeleted\b/i]) expect(JOURNAL_PRUNED_COPY).not.toMatch(word);
    expect(text).not.toContain("journal_pruned");

    // --json keeps the audit's own lines, every one.
    out = [];
    expect(await reclaim(["log"], { json: true })).toBe(0);
    const runs = (JSON.parse(printed()) as { runs: Array<{ runId: string; lines: object[] }> }).runs;
    expect(runs.find((run) => run.runId === RUN_B)!.lines).toEqual(lines.slice(2));
  });

  it("leaves out a line that is not a JSON object naming its run, and keeps the lines beside it", async () => {
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    writeFileSync(
      actionAuditPath(sb.seorak),
      [
        "not json",
        JSON.stringify([1, 2]),
        JSON.stringify({ phase: "request", outcome: "done" }),
        JSON.stringify({ runId: "", phase: "request" }),
        JSON.stringify(requestLine(RUN_A, "2026-12-09T10:00:00.000Z", REQ_A)),
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    expect(await reclaim(["log"], { json: true })).toBe(0);
    expect((JSON.parse(printed()) as { runs: Array<{ runId: string; lines: object[] }> }).runs).toEqual([
      { runId: RUN_A, lines: [requestLine(RUN_A, "2026-12-09T10:00:00.000Z", REQ_A)] },
    ]);
  });

  it("refuses an unknown flag and an argument", async () => {
    expect(await reclaim(["log"], { all: true })).toBe(1);
    expect(await reclaim(["log", "restore"])).toBe(1);
    expect(err).toEqual(["✘ unknown reclaim log flag: --all\n", "✘ unexpected reclaim log argument: restore\n"]);
  });
});

describe("seorak reclaim", () => {
  it("names every command it supports when given none it knows", async () => {
    expect(await reclaim(["sweep"])).toBe(1);
    expect(refusedWith()).toBe("✘ unknown reclaim command: sweep. Supported: plan, clean, trash, remove-worktree, clear-lock, doctor, log, run\n");
  });
});
