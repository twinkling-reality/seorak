/*
 * The runner (ADR 011 decision 8a and 8c, U5): `clean` on a temp group's
 * members, each re-verified at the moment it is acted on.
 *
 * Every test runs in its own sandbox (fixtures/actions/sandbox.ts): HOME,
 * TMPDIR, and SEORAK_DIR point into one temp folder the test removes, and the
 * runner is handed those paths too. No real ps, lsof, git, or launchctl runs:
 * the process snapshot, the process table, and the classifier are fakes. No
 * signal is sent anywhere.
 */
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
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { basename, join } from "node:path";
import { RESOURCE_ACTION_LIMITS, type ResourceFixAction, type ResourceState, type SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPendingActionRequests, writeActionRequest, type ActionRequestFile } from "../src/actions/inbox.ts";
import {
  CLEAN_MEMBER_OPTIONS,
  MEMBER_WALK_LIMITS,
  RECLAIM_RUN_LIMITS,
  runReclaim,
  type ReclaimRunOptions,
  type ReclaimRunResult,
} from "../src/actions/runner.ts";
import { AUDIT_ROTATE_BYTES, forEachAuditLine } from "../src/actions/audit-files.ts";
import { readDrains } from "../src/actions/drained.ts";
import { resolveCollectorLifecyclePaths } from "../src/collector-lifecycle.ts";
import { readOrCreateSalt } from "../src/git.ts";
import { LOCAL_OWNER_RESOURCE_READER, queryLocalFootprint, resourceRefFor, servedResourceFingerprintFor } from "../src/local-resource-queries.ts";
import {
  actionAuditPath,
  actionInboxDirectory,
  actionRemaindersPath,
  actionRunnerLockPath,
  actionTakenDirectory,
  actionsDirectory,
  ROTATED_AUDIT_NAME,
  rotatedAuditName,
} from "../src/paths.ts";
import { recordLocalSessionPid } from "../src/local-machine-store.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { createPrivacyGuard } from "../src/resources/privacy.ts";
import { createDarwinAdapter } from "../src/resources/platform/darwin.ts";
import { finishWalk } from "../src/resources/platform/walker.ts";
import { failClosedClassifier, type ResourceClassificationNow, type ResourceClassifier } from "../src/resources/query.ts";
import { openResourceStore, type ResourceRecord } from "../src/resources/store.ts";
import type { ProcessRecord, ProcessSnapshot } from "../src/resources/platform/types.ts";
import { claudeProjectFolderName } from "../src/resources/tools/agents.ts";
import { assertConfined, sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";
import { sampleGroupRecord, sampleRecord } from "./fixtures/resources/records.ts";

const DAY_MS = 24 * 60 * 60_000;
/**
 * Three days ahead of the real clock. Quiet is measured on the later of an
 * entry's mtime and ctime, and a test can set the mtime back but never the
 * ctime: every entry made here changes "now" on the real clock, so the run's
 * now must be far enough past it.
 */
const NOW = new Date(Math.ceil(Date.now() / 1_000) * 1_000 + 3 * DAY_MS);
const STORED_FINGERPRINT = "a".repeat(64);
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

interface MemberSpec {
  /** Files inside, relative; a trailing slash makes a folder. */
  files?: string[];
  /** How long ago everything inside last changed. */
  ageMs?: number;
}

/** Set every entry's times, deepest first, so a folder's own time is not refreshed after. */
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

/** A folder in the sandbox's temp root, old enough to clean unless told otherwise. */
function makeMember(name: string, spec: MemberSpec = {}): string {
  const path = join(sb.tmp, name);
  mkdirSync(path, { mode: 0o700 });
  for (const file of spec.files ?? ["out.log"]) {
    const target = join(path, file);
    if (file.endsWith("/")) mkdirSync(target, { recursive: true, mode: 0o700 });
    else {
      mkdirSync(join(target, ".."), { recursive: true, mode: 0o700 });
      writeFileSync(target, "x".repeat(64));
    }
  }
  age(path, spec.ageMs ?? 3 * DAY_MS);
  return path;
}

interface GroupSpec {
  kind?: ResourceRecord["kind"];
  root?: string;
  /** Where the ledger recorded the members, when not the group's root. */
  memberRoot?: string;
  pattern?: string;
  device?: number;
  state?: ResourceState;
  fix?: ResourceFixAction | null;
  owner?: ResourceRecord["owner"];
  gone?: boolean;
}

/** The group row and its members, as the scanner would have recorded them. */
function ledger(members: Array<string | { name: string; inode: number }>, spec: GroupSpec = {}): string {
  const root = spec.root ?? sb.tmp;
  const memberRoot = spec.memberRoot ?? root;
  const pattern = spec.pattern ?? PATTERN;
  const location = { type: "group" as const, root, pattern };
  const group = sampleGroupRecord(pattern, {
    resourceId: resourceIdFor("temp_dir", location),
    location,
    root,
    device: spec.device ?? lstatSync(sb.tmp).dev,
    classification: { state: spec.state ?? "safe", reasons: ["unreferenced_temp"], checkedAt: NOW.toISOString(), fingerprint: STORED_FINGERPRINT },
    fix: spec.fix === undefined ? "clean" : spec.fix,
    ...(spec.owner === undefined ? {} : { owner: spec.owner }),
    ...(spec.kind === undefined ? {} : { kind: spec.kind }),
    ...(spec.gone ? { goneAt: NOW.toISOString() } : {}),
  });
  const opened = openResourceStore({ directory: sb.seorak });
  if (!opened.ok) throw new Error(opened.reason);
  try {
    opened.store.writeState("pass", { completedAt: NOW.toISOString() }, NOW.toISOString());
    opened.store.upsertResource(group);
    opened.store.recordTempMembers(
      memberRoot,
      members.map((member) => {
        const name = typeof member === "string" ? member : member.name;
        const inode = typeof member === "string" ? lstatSync(join(memberRoot, name)).ino : member.inode;
        return { name, groupId: group.resourceId, other: false, inode, bornMs: NOW.getTime() - 4 * DAY_MS, topMtimeMs: NOW.getTime() - 3 * DAY_MS };
      }),
      NOW.getTime(),
    );
  } finally {
    opened.store.close();
  }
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
    source: "http",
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

function classifier(now: Partial<ResourceClassificationNow> = {}): ResourceClassifier {
  return (_record, at) => ({
    state: "safe",
    reasons: ["unreferenced_temp"],
    fingerprint: STORED_FINGERPRINT,
    checkedAt: at.toISOString(),
    fix: "clean",
    prevent: null,
    ...now,
  });
}

function snapshot(cwd: Record<number, string> = {}): ProcessSnapshot {
  return { takenAtMs: NOW.getTime(), processes: [], cwd: new Map(Object.entries(cwd).map(([pid, path]) => [Number(pid), path])), text: new Map(), open: new Map() };
}

/** Run options a test overrides. One set to `undefined` is left out, so the runner takes its own default. */
type RunOverrides = { [K in keyof ReclaimRunOptions]?: ReclaimRunOptions[K] | undefined };

async function run(options: RunOverrides = {}): Promise<ReclaimRunResult> {
  const merged: RunOverrides = {
    directory: sb.seorak,
    home: sb.home,
    tempRoot: sb.tmp,
    configuredRoots: [sb.tmp],
    registeredCheckouts: [],
    env: {},
    pid: process.pid,
    ppid: 1,
    now: () => NOW,
    classifier: classifier(),
    snapshot: async () => snapshot(),
    processTable: async () => [],
    processAlive: async () => false,
    ...options,
  };
  return await runReclaim(Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined)) as ReclaimRunOptions);
}

/** A process table row, for the ancestor walk. */
function row(pid: number, ppid: number, startedAtMs = 0): ProcessRecord {
  return { pid, ppid, uid: 0, startedAtMs, command: "x", rssBytes: 0, shell: false, stdioMcpServer: false };
}

function journal(): string[] {
  const path = actionRemaindersPath(sb.seorak);
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
}

/**
 * A clock that runs `between` once, the first time it is read after the
 * journal records a set-aside location: the stamp of the member's "before"
 * line, after its check and before its rename.
 */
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

interface AuditLine {
  phase: string;
  requestRef?: string | null;
  outcome?: string;
  reason?: string | null;
  location?: string;
  setAside?: string | null;
  [key: string]: unknown;
}

function audit(): AuditLine[] {
  const path = actionAuditPath(sb.seorak);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as AuditLine);
}

const folder = (path: string) => (existsSync(path) ? readdirSync(path) : []);

// ---------------------------------------------------------------------------

describe("the per-run bound", () => {
  it("is its own named constant, 500 items, 200 GB, and 60 s, apart from the inbox cap", () => {
    expect(RECLAIM_RUN_LIMITS).toEqual({ itemsMax: 500, bytesMax: 200_000_000_000, wallMs: 60_000 });
    expect(RECLAIM_RUN_LIMITS).not.toBe(RESOURCE_ACTION_LIMITS as unknown);
    expect(Object.keys(RECLAIM_RUN_LIMITS).some((key) => key in RESOURCE_ACTION_LIMITS)).toBe(false);
    expect(Object.keys(RESOURCE_ACTION_LIMITS).some((key) => key in RECLAIM_RUN_LIMITS)).toBe(false);
    expect(MEMBER_WALK_LIMITS.entriesMax).toBeGreaterThan(0);
  });
});

describe("clean on a temp group", () => {
  it("records each member's ledger private size on its before line, and the footprint drains the smaller count (U5c)", async () => {
    const measured = makeMember("live-git-measured", { files: ["a.txt", "b/c.txt"] });
    const unmeasured = makeMember("live-git-unmeasured");
    const id = ledger(["live-git-measured", "live-git-unmeasured"]);
    const opened = openResourceStore({ directory: sb.seorak });
    if (!opened.ok) throw new Error(opened.reason);
    try {
      opened.store.storeTempMemberMeasure(sb.tmp, "live-git-measured", { privateBytes: 1_234, apparentBytes: 9_000, newestMs: NOW.getTime() - 3 * DAY_MS, flags: 0 }, NOW.getTime());
    } finally {
      opened.store.close();
    }
    queue(id);

    const result = await run();

    expect(result.error).toBeNull();
    expect(existsSync(measured)).toBe(false);
    expect(existsSync(unmeasured)).toBe(false);
    const befores = audit().filter((line) => line.phase === "before");
    expect(Object.fromEntries(befores.map((line) => [basename(line.location!), line.ledgerPrivateBytes]))).toEqual({
      "live-git-measured": 1_234,
      "live-git-unmeasured": null,
    });
    const freed = audit().find((line) => line.phase === "after" && line.location === measured)!.bytesFreed as number;
    expect(freed).toBeGreaterThan(0);
    // The unmeasured member freed bytes too, but with no ledger size it reports nothing: a floor, never a guess.
    const reading = queryLocalFootprint(LOCAL_OWNER_RESOURCE_READER, {}, { directory: sb.seorak, now: NOW, readCapacity: () => { throw new Error("no capacity here"); } });
    expect(reading.footprint!.drained).toEqual([
      { at: NOW.toISOString(), projectRef: null, layer: "temp_dir", bytesFreed: Math.min(freed, 1_234) },
    ]);
  });

  (process.platform === "darwin" ? it : it.skip)(
    "drains nothing for a member removed only in part, whose private bytes may be what stayed (U5c S1)",
    async (context) => {
      // A 4 MiB file outside the temp root, and a clone of it inside the member: removing the clone frees nothing.
      const source = join(sb.root, "source.bin");
      writeFileSync(source, randomBytes(4 * 1024 * 1024));
      const path = makeMember("live-git-clone", { files: ["out.log", "keep/"] });
      try {
        execFileSync("/bin/cp", ["-c", source, join(path, "clone.bin")], { stdio: "ignore" });
      } catch {
        context.skip();
        return;
      }
      // 1 MiB of private bytes in a subfolder, which removal will not enter.
      writeFileSync(join(path, "keep", "data.bin"), randomBytes(1024 * 1024));
      age(path, 3 * DAY_MS);
      const measured = await createDarwinAdapter({ home: sb.home }).measureTree(path, { budgetMs: 20_000 });
      const memberPrivate = measured === null ? null : finishWalk(measured.state).privateBytes;
      expect(memberPrivate).toBeGreaterThanOrEqual(1024 * 1024);

      const id = ledger(["live-git-clone"]);
      const opened = openResourceStore({ directory: sb.seorak });
      if (!opened.ok) throw new Error(opened.reason);
      try {
        opened.store.storeTempMemberMeasure(sb.tmp, "live-git-clone", { privateBytes: memberPrivate, apparentBytes: 5 * 1024 * 1024, newestMs: NOW.getTime() - 3 * DAY_MS, flags: 0 }, NOW.getTime());
      } finally {
        opened.store.close();
      }
      queue(id);
      // Between the check and the rename, a process of this user opens the subfolder to others.
      const result = await run({ now: whenOpened(() => chmodSync(join(path, "keep"), 0o777)) });
      expect(result.error).toBeNull();

      expect(audit().find((line) => line.phase === "before")!.ledgerPrivateBytes).toBe(memberPrivate);
      const after = audit().find((line) => line.phase === "after")!;
      expect(after.outcome).toBe("partial");
      // The clone's blocks count in what was unlinked, though they moved to the source and were not freed.
      expect(after.bytesFreed).toBeGreaterThan(4 * 1024 * 1024);
      const remainder = after.setAside as string;
      chmodSync(join(remainder, "keep"), 0o700);
      expect(readFileSync(join(remainder, "keep", "data.bin")).length).toBe(1024 * 1024);
      const reading = queryLocalFootprint(LOCAL_OWNER_RESOURCE_READER, {}, { directory: sb.seorak, now: NOW, readCapacity: () => { throw new Error("no capacity here"); } });
      expect(reading.footprint!.drained).toEqual([]);
    },
  );

  it("bounds no drain by a size the ledger marked due for re-measuring (U5c L2)", async () => {
    const path = makeMember("live-git-stale", { files: ["a.txt"] });
    const id = ledger(["live-git-stale"]);
    const opened = openResourceStore({ directory: sb.seorak });
    if (!opened.ok) throw new Error(opened.reason);
    try {
      opened.store.storeTempMemberMeasure(sb.tmp, "live-git-stale", { privateBytes: 1_234, apparentBytes: 9_000, newestMs: NOW.getTime() - 3 * DAY_MS, flags: 0 }, NOW.getTime());
      // A later listing sees the top level changed: the ledger marks it due but keeps the old size.
      opened.store.recordTempMembers(
        sb.tmp,
        [{ name: "live-git-stale", groupId: id, other: false, inode: lstatSync(path).ino, bornMs: NOW.getTime() - 4 * DAY_MS, topMtimeMs: NOW.getTime() - 3 * DAY_MS + 1 }],
        NOW.getTime(),
      );
      const member = opened.store.listTempMembers(id, { after: null, limit: 10 })[0]!;
      expect({ measuredMs: member.measuredMs, privateBytes: member.privateBytes }).toEqual({ measuredMs: null, privateBytes: 1_234 });
    } finally {
      opened.store.close();
    }
    queue(id);
    expect((await run()).error).toBeNull();
    expect(existsSync(path)).toBe(false);
    expect(audit().find((line) => line.phase === "before")!.ledgerPrivateBytes).toBeNull();
    const reading = queryLocalFootprint(LOCAL_OWNER_RESOURCE_READER, {}, { directory: sb.seorak, now: NOW, readCapacity: () => { throw new Error("no capacity here"); } });
    expect(reading.footprint!.drained).toEqual([]);
  });

  it("removes the old, idle members a click named, and leaves every member a check fails", async () => {
    const removed = makeMember("live-git-old", { files: ["a/b/c.txt", "d.txt"] });
    const recent = makeMember("live-git-recent", { ageMs: 60 * 60_000 });
    const checkout = makeMember("live-git-checkout", { files: ["work/.git/HEAD"] });
    const keys = makeMember("live-git-keys", { files: ["id_rsa"] });
    const busy = makeMember("live-git-busy");
    const misnamed = makeMember("other-thing");
    const id = ledger(["live-git-old", "live-git-recent", "live-git-checkout", "live-git-keys", "live-git-busy", "other-thing", { name: "live-git-gone", inode: 1 }]);
    const request = queue(id);

    const result = await run({ snapshot: async () => snapshot({ 4242: join(busy, "sub") }) });

    expect(result.refused).toBeNull();
    expect(result.error).toBeNull();
    expect(existsSync(removed)).toBe(false);
    for (const kept of [recent, checkout, keys, busy, misnamed]) expect(existsSync(kept)).toBe(true);
    expect(result.requests).toEqual([
      {
        requestRef: request.requestRef,
        outcome: "done",
        reason: null,
        removed: 1,
        partial: 0,
        bytesFreed: expect.any(Number),
        pruned: 0,
        trashed: 0,
        bytesTrashed: 0,
        skipped: { recently_active: 1, checkout_inside: 1, holds_credentials: 1, in_use: 1, name_changed: 1, gone: 1 },
        left: 0,
      },
    ]);
    expect(result.requests[0]!.bytesFreed).toBeGreaterThan(0);
    // Nothing is left set aside, and the request is used: gone from the inbox and from taken.
    expect(folder(sb.tmp).filter((name) => name.startsWith(".seorak-reclaim-"))).toEqual([]);
    expect(folder(actionInboxDirectory(sb.seorak))).toEqual([]);
    expect(folder(actionTakenDirectory(sb.seorak))).toEqual([]);
    expect(readPendingActionRequests(sb.seorak, NOW).size).toBe(0);

    // The audit: before and after the one member acted on, then the request's summary.
    const lines = audit();
    expect(lines.map((line) => `${line.phase}:${line.outcome ?? ""}`)).toEqual(["before:", "after:removed", "request:done"]);
    expect(lines[0]!.location).toBe(removed);
    // The before line names where the member goes, and the journal opens it first and closes it once it is gone.
    const setAside = lines[0]!.setAside!;
    expect(setAside).toBe(join(sb.tmp, `.seorak-reclaim-${result.runId!}-1`));
    expect(journal()).toEqual([JSON.stringify({ open: setAside }), JSON.stringify({ close: setAside })]);
    expect(lines[2]).toMatchObject({ requestRef: request.requestRef, removed: 1, skipped: { recently_active: 1 } });
    expect(lstatSync(actionAuditPath(sb.seorak)).mode & 0o777).toBe(0o600);
    expect(existsSync(actionRunnerLockPath(sb.seorak))).toBe(false);
  });

  it("acts on a member only when nothing inside changed within the temp quiet window, measured from now", async () => {
    const justOld = makeMember("live-git-a", { ageMs: 2 * DAY_MS + 1_000 });
    const justNew = makeMember("live-git-b", { ageMs: 2 * DAY_MS - 1_000 });
    // Old at the top, but one file deep inside is recent.
    const deep = makeMember("live-git-c", { files: ["x/y/z.txt"] });
    utimesSync(join(deep, "x/y/z.txt"), new Date(NOW.getTime() - 1_000), new Date(NOW.getTime() - 1_000));
    queue(ledger(["live-git-a", "live-git-b", "live-git-c"]));
    const result = await run();
    expect(existsSync(justOld)).toBe(false);
    expect(existsSync(justNew)).toBe(true);
    expect(existsSync(deep)).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ recently_active: 2 });
  });

  it("skips every member when no process snapshot can be taken", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    const result = await run({ snapshot: async () => null });
    expect(existsSync(member)).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ in_use_unknown: 1 });
  });

  it("skips a socket inside a member as in use", async () => {
    const member = makeMember("live-git-a");
    // A FIFO stands in for a socket: neither is a plain file or folder.
    execFileSync("/usr/bin/mkfifo", [join(member, "pipe")]);
    age(member, 3 * DAY_MS);
    queue(ledger(["live-git-a"]));
    const result = await run();
    expect(existsSync(member)).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ in_use: 1 });
  });

  it("acts on a request queued at this very moment and alive exactly a request's lifetime", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]), {
      queuedAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + RESOURCE_ACTION_LIMITS.requestLifetimeMs).toISOString(),
    });
    const result = await run();
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 1 });
    expect(existsSync(member)).toBe(false);
  });

  it("acts on a member exactly the quiet window old", async () => {
    const member = makeMember("live-git-a", { ageMs: 2 * DAY_MS });
    queue(ledger(["live-git-a"]));
    const result = await run();
    expect(existsSync(member)).toBe(false);
    expect(result.requests[0]!.removed).toBe(1);
  });

  it("skips a member whose walk runs out of time", async () => {
    const member = makeMember("live-git-a", { files: ["a.txt", "b.txt"] });
    queue(ledger(["live-git-a"]));
    let ms = 0;
    const result = await run({ clock: () => (ms += 1), memberWalk: { entriesMax: MEMBER_WALK_LIMITS.entriesMax, wallMs: 0 } });
    expect(existsSync(member)).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ walk_incomplete: 1 });
  });

  it("skips a member that is neither a folder nor a file", async () => {
    execFileSync("/usr/bin/mkfifo", [join(sb.tmp, "live-git-pipe")]);
    queue(ledger(["live-git-pipe"]));
    const result = await run();
    expect(lstatSync(join(sb.tmp, "live-git-pipe")).isFIFO()).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ in_use: 1 });
  });

  it("skips a name the temp catalog never touches, even when the group's pattern takes it", async () => {
    const member = makeMember("com.apple.launchd.x");
    queue(ledger(["com.apple.launchd.x"], { pattern: "com.*" }));
    const result = await run();
    expect(existsSync(member)).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ name_changed: 1 });
  });

  it("pages through every member, and counts what a bound left on later pages", async () => {
    const real = makeMember("live-git-a");
    const ghosts = Array.from({ length: 500 }, (_, i) => ({ name: `live-git-x${i.toString().padStart(3, "0")}`, inode: 1 }));
    const id = ledger(["live-git-a", ...ghosts]);
    queue(id);
    const bounded = await run({ max: { items: 1 } });
    expect(bounded.requests[0]).toMatchObject({ outcome: "bounded", removed: 1, left: 500 });
    expect(existsSync(real)).toBe(false);
    queue(id);
    const all = await run();
    expect(all.requests[0]).toMatchObject({ outcome: "done", removed: 0, skipped: { gone: 501 } });
  });

  it("skips a member holding more entries than its walk allows as too large, whole", async () => {
    const member = makeMember("live-git-a", { files: Array.from({ length: 12 }, (_, i) => `f${i}.txt`) });
    queue(ledger(["live-git-a"]));
    const result = await run({ memberWalk: { entriesMax: 5, wallMs: MEMBER_WALK_LIMITS.wallMs } });
    expect(readdirSync(member)).toHaveLength(12);
    expect(result.requests[0]).toMatchObject({ removed: 0, partial: 0, skipped: { too_large: 1 } });
    expect(audit().some((line) => line.phase === "before")).toBe(false);
  });

  it("walks each member with exactly CLEAN_MEMBER_OPTIONS, so a link into a kept folder goes with its member", async () => {
    expect(CLEAN_MEMBER_OPTIONS).toEqual({ credentialNames: "skip", checkoutNames: "refuse", keptInside: "ignore" });
    expect(Object.isFrozen(CLEAN_MEMBER_OPTIONS)).toBe(true);
    // Clean holds only the member's own path to the protected paths: the link goes, and what it leads to stays.
    mkdirSync(join(sb.home, "Documents"), { recursive: true, mode: 0o700 });
    writeFileSync(join(sb.home, "Documents", "kept.txt"), "kept\n");
    const member = makeMember("live-git-a");
    symlinkSync(join(sb.home, "Documents"), join(member, "docs"));
    age(member, 3 * DAY_MS);
    queue(ledger(["live-git-a"]));
    const result = await run();
    expect(result.requests[0]).toMatchObject({ removed: 1, skipped: {} });
    expect(existsSync(member)).toBe(false);
    expect(readFileSync(join(sb.home, "Documents", "kept.txt"), "utf8")).toBe("kept\n");
  });

  it("skips a member holding a bare repository, which no checkout name marks", async () => {
    const member = makeMember("live-git-a", { files: ["mirror/HEAD", "mirror/objects/", "out.log"] });
    const plain = makeMember("live-git-b", { files: ["mirror/HEAD", "out.log"] });
    queue(ledger(["live-git-a", "live-git-b"]));
    const result = await run();
    expect(result.requests[0]).toMatchObject({ removed: 1, skipped: { checkout_inside: 1 } });
    expect(existsSync(join(member, "mirror", "HEAD"))).toBe(true);
    expect(existsSync(plain)).toBe(false);
  });

  it("leaves a member whose recorded session ended but whose host the process table shows still running", async () => {
    openLocalHistory(sb.seorak).close();
    const startedMs = NOW.getTime() - 2 * DAY_MS;
    appendLocalEvents(
      [
        { kind: "session.start", eventId: "s-host-start", sessionId: "s-host", at: new Date(startedMs).toISOString(), repoId: "a".repeat(64), repoLabel: "app", agent: "claude-code", agentVersion: "1.0.0" } as SessionEvent,
        { kind: "session.end", eventId: "s-host-end", sessionId: "s-host", at: new Date(startedMs + 60_000).toISOString(), reason: "clear" } as SessionEvent,
      ],
      sb.seorak,
      NOW.getTime(),
    );
    recordLocalSessionPid({ sessionId: "s-host", pid: 7_001, startedAtMs: startedMs - 1_000, source: "hook" }, { directory: sb.seorak, nowMs: NOW.getTime(), replaceExisting: true });
    const member = makeMember("live-git-a");
    const transcripts = join(sb.home, ".claude", "projects", claudeProjectFolderName(member));
    mkdirSync(transcripts, { recursive: true });
    writeFileSync(join(transcripts, "s-host.jsonl"), "");
    queue(ledger(["live-git-a"]));
    const running = await run({ processTable: async () => [row(7_001, 1, startedMs - 1_000)] });
    expect(running.requests[0]).toMatchObject({ removed: 0, skipped: { owner_live: 1 } });
    queue(ledger(["live-git-a"]));
    const gone = await run({ processTable: async () => [] });
    expect(gone.requests[0]).toMatchObject({ removed: 1 });
    expect(existsSync(member)).toBe(false);
  });

  it("leaves a member a live session is recorded working in, or below, and cleans its sibling", async () => {
    // A session acting now (its last event five seconds ago), recorded by Claude Code at one member and below another.
    openLocalHistory(sb.seorak).close();
    appendLocalEvents(
      [
        {
          kind: "session.start",
          eventId: "s-live-start",
          sessionId: "s-live",
          at: new Date(NOW.getTime() - 5_000).toISOString(),
          repoId: "a".repeat(64),
          repoLabel: "app",
          agent: "claude-code",
          agentVersion: "1.0.0",
        } as SessionEvent,
      ],
      sb.seorak,
      NOW.getTime(),
    );
    const at = makeMember("live-git-a");
    const below = makeMember("live-git-b", { files: ["work/out.log"] });
    const free = makeMember("live-git-c");
    for (const folder of [at, join(below, "work")]) {
      const transcripts = join(sb.home, ".claude", "projects", claudeProjectFolderName(folder));
      mkdirSync(transcripts, { recursive: true });
      writeFileSync(join(transcripts, "s-live.jsonl"), "");
    }
    queue(ledger(["live-git-a", "live-git-b", "live-git-c"]));
    const result = await run();
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 1, skipped: { owner_live: 2 } });
    expect(existsSync(at) && existsSync(below)).toBe(true);
    expect(existsSync(free)).toBe(false);
  });

  it("leaves each member the keep list keeps, one holding a kept path, and one kept through a link's spelling", async () => {
    const kept = makeMember("live-git-a");
    const holder = makeMember("live-git-b", { files: ["notes/plan.md"] });
    const linked = makeMember("live-git-c");
    const free = makeMember("live-git-d");
    // A link to the temp root: the keep entry is written through it, and the member is checked at its real path.
    const link = join(sb.root, "tmp-link");
    symlinkSync(sb.tmp, link);
    writeFileSync(join(sb.seorak, "keep.json"), JSON.stringify({ version: 1, paths: [kept, join(holder, "notes", "plan.md"), join(link, "live-git-c")] }));
    queue(ledger(["live-git-a", "live-git-b", "live-git-c", "live-git-d"]));
    const result = await run();
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 1, skipped: { protected: 3 } });
    for (const left of [kept, holder, linked]) expect(existsSync(left)).toBe(true);
    expect(existsSync(free)).toBe(false);
  });
});

describe("what the request must still match", () => {
  const cases: Array<[string, () => RunOverrides, Partial<GroupSpec>, Partial<ActionRequestFile>, string, string]> = [
    ["the default classifier refuses an unmeasured group with a mismatched fingerprint", () => ({ classifier: undefined }), {}, {}, "skipped", "stale_fingerprint"],
    ["a changed fingerprint", () => ({ classifier: classifier({ fingerprint: "b".repeat(64) }) }), {}, {}, "skipped", "stale_fingerprint"],
    ["a protected item now", () => ({ classifier: classifier({ state: "protected", reasons: ["source"], fix: null }) }), {}, {}, "skipped", "protected"],
    ["a changed state", () => ({ classifier: classifier({ state: "needs_review", reasons: ["unverified"], fix: "trash" }) }), {}, {}, "skipped", "state_changed"],
    ["a fix no longer offered", () => ({ classifier: classifier({ fix: null }) }), {}, {}, "skipped", "not_offered"],
    ["a new reason unacknowledged", () => ({ classifier: classifier({ state: "needs_review", reasons: ["in_use"], fix: "clean" }) }), { state: "needs_review" }, {}, "skipped", "unacknowledged"],
    ["a live owner", () => ({}), { owner: { sessionId: "s-1", agent: "claude", attribution: "recorded", state: "live", command: null } }, {}, "skipped", "owner_live"],
    ["an item gone from the ledger", () => ({}), { gone: true }, {}, "skipped", "gone"],
    ["a group of another kind", () => ({}), { kind: "build_output" }, {}, "skipped", "not_built"],
    ["trash with trashTool explicitly null", () => ({ classifier: classifier({ fix: "trash" }), trashTool: null }), {}, { action: "trash" }, "skipped", "not_built"],
    [
      "trash on linux",
      () => ({ classifier: classifier({ fix: "trash" }), platform: "linux" as const, trashTool: { file: "/nonexistent/trash", ownerUid: 0 } }),
      {},
      { action: "trash" },
      "skipped",
      "not_built",
    ],
    [
      "trash on a temp group",
      () => ({ classifier: classifier({ fix: "trash" }), trashTool: { file: "/nonexistent/trash", ownerUid: 0 } }),
      {},
      { action: "trash" },
      "skipped",
      "not_built",
    ],
    ["stop, never offered", () => ({}), {}, { action: "stop" }, "skipped", "not_offered"],
    ["an expired request", () => ({}), {}, { expiresAt: new Date(NOW.getTime()).toISOString() }, "expired", "expired"],
    ["a request queued after now", () => ({}), {}, { queuedAt: new Date(NOW.getTime() + 1).toISOString() }, "invalid", "invalid"],
    [
      "a request alive longer than a request lives",
      () => ({}),
      {},
      {
        queuedAt: new Date(NOW.getTime() - 1_000).toISOString(),
        expiresAt: new Date(NOW.getTime() - 999 + RESOURCE_ACTION_LIMITS.requestLifetimeMs).toISOString(),
      },
      "invalid",
      "invalid",
    ],
    ["a request queued in 2020 that expires in 2099", () => ({}), {}, { queuedAt: "2020-01-01T00:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" }, "invalid", "invalid"],
    ["an expiry that is no date", () => ({}), {}, { expiresAt: "2026-99-99T00:00:00.000Z" }, "invalid", "invalid"],
    ["a queued time that is no date", () => ({}), {}, { queuedAt: "2026-99-99T00:00:00.000Z" }, "invalid", "invalid"],
  ];
  for (const [label, options, group, request, outcome, reason] of cases) {
    it(`touches no member for ${label}`, async () => {
      const member = makeMember("live-git-a");
      const queued = queue(ledger(["live-git-a"], group), request);
      const result = await run(options());
      expect(existsSync(member)).toBe(true);
      expect(result.requests).toHaveLength(1);
      expect(result.requests[0]).toMatchObject({ requestRef: queued.requestRef, outcome, reason, removed: 0 });
      expect(audit().filter((line) => line.phase === "before")).toEqual([]);
      expect(folder(actionInboxDirectory(sb.seorak))).toEqual([]);
    });
  }

  // L8, answer A: the stored owner is checked before the classifier's comparisons, so a row whose owner runs says so whatever
  // else changed since the click. What the row is still comes first.
  const liveOwner = (): Partial<GroupSpec> => ({ owner: { sessionId: "s-1", agent: "claude", attribution: "recorded", state: "live", command: null } });
  const afterTheOwner = ["the default classifier refuses an unmeasured group with a mismatched fingerprint", "a changed fingerprint", "a protected item now", "a changed state", "a fix no longer offered", "a new reason unacknowledged"];
  for (const [label, options, group, request] of cases.filter(([label]) => afterTheOwner.includes(label))) {
    it(`says owner_live for a live owner beside ${label}, and touches no member (L8)`, async () => {
      const member = makeMember("live-git-a");
      const queued = queue(ledger(["live-git-a"], { ...group, ...liveOwner() }), request);
      const result = await run(options());
      expect(existsSync(member)).toBe(true);
      expect(result.requests[0]).toMatchObject({ requestRef: queued.requestRef, outcome: "skipped", reason: "owner_live", removed: 0 });
      expect(audit().filter((line) => line.phase === "before")).toEqual([]);
    });
  }
  it("still says not_built for a live owner on a group of another kind: what the row is comes before its owner (L8)", async () => {
    const member = makeMember("live-git-a");
    const queued = queue(ledger(["live-git-a"], { kind: "build_output", ...liveOwner() }));
    const result = await run();
    expect(existsSync(member)).toBe(true);
    expect(result.requests[0]).toMatchObject({ requestRef: queued.requestRef, outcome: "skipped", reason: "not_built", removed: 0 });
  });

  it("does not refuse an archived stored owner as owner_live (M26)", async () => {
    openLocalHistory(sb.seorak).close();
    const at = (agoMs: number) => new Date(NOW.getTime() - agoMs).toISOString();
    appendLocalEvents(
      [
        { kind: "session.start", eventId: "s-archived-start", sessionId: "s-archived", at: at(60 * 60_000), repoId: "a".repeat(64), repoLabel: "alpha", agent: "claude-code", agentVersion: "1.0.0" } as SessionEvent,
        { kind: "session.end", eventId: "s-archived-end", sessionId: "s-archived", at: at(30 * 60_000), reason: "clear" } as SessionEvent,
      ],
      sb.seorak,
      NOW.getTime(),
    );
    const member = makeMember("live-git-a");
    const archivedOwner: Partial<GroupSpec> = {
      owner: { sessionId: "s-archived", agent: "claude-code", attribution: "recorded", state: "archived", command: null },
    };
    const queued = queue(ledger(["live-git-a"], archivedOwner));
    const result = await run();
    expect(existsSync(member)).toBe(false);
    expect(result.requests[0]).toMatchObject({ requestRef: queued.requestRef, outcome: "done", reason: null, removed: 1 });
  });

  it("touches no member when failClosedClassifier is explicitly passed, even against a reading it stored itself: it offers no fix", async () => {
    const member = makeMember("live-git-a");
    const id = ledger(["live-git-a"], { state: "needs_review" });
    const stored = failClosedClassifier({ resourceId: id } as ResourceRecord, NOW).fingerprint;
    const salt = readOrCreateSalt(sb.seorak);
    queue(id, { fingerprint: servedResourceFingerprintFor(salt, stored), acknowledged: ["unverified"] });
    // Stored the way the scanner stores unverified readings: the fingerprint matches.
    const opened = openResourceStore({ directory: sb.seorak });
    if (!opened.ok) throw new Error(opened.reason);
    const record = opened.store.getResource(id)!;
    opened.store.upsertResource({ ...record, classification: { ...record.classification, reasons: ["unverified"], fingerprint: stored } });
    opened.store.close();
    const result = await run({ classifier: failClosedClassifier });
    expect(existsSync(member)).toBe(true);
    expect(result.requests[0]).toMatchObject({ outcome: "skipped", reason: "not_offered" });
  });

  it("touches nothing for a path row of a kind clean is not built for", async () => {
    const path = makeMember("live-git-a");
    const opened = openResourceStore({ directory: sb.seorak });
    if (!opened.ok) throw new Error(opened.reason);
    const id = resourceIdFor("agent_data", { type: "path", path });
    opened.store.upsertResource(
      sampleRecord({
        resourceId: id,
        kind: "agent_data",
        location: { type: "path", path },
        classification: { state: "safe", reasons: ["refetches_from_registry"], checkedAt: NOW.toISOString(), fingerprint: STORED_FINGERPRINT },
        fix: "clean",
      }),
    );
    opened.store.close();
    queue(id);
    const result = await run();
    expect(existsSync(path)).toBe(true);
    expect(result.requests[0]).toMatchObject({ outcome: "skipped", reason: "not_built" });
  });

  it("refuses a request file that is not exactly one the queue writes", async () => {
    const member = makeMember("live-git-a");
    const id = ledger(["live-git-a"]);
    const salt = readOrCreateSalt(sb.seorak);
    mkdirSync(actionInboxDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const good = {
      version: 1,
      requestRef: `req_${"e".repeat(32)}`,
      queuedAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
      source: "http",
      action: "clean",
      resourceRef: resourceRefFor(salt, id),
      resourceId: id,
      fingerprint: servedResourceFingerprintFor(salt, STORED_FINGERPRINT),
      acknowledged: [],
    };
    writeFileSync(join(actionInboxDirectory(sb.seorak), `req_${"e".repeat(32)}.json`), JSON.stringify({ ...good, force: true }));
    writeFileSync(join(actionInboxDirectory(sb.seorak), `req_${"f".repeat(32)}.json`), JSON.stringify(good)); // name and ref disagree
    // The ref is not the one the id gives under this machine's salt.
    const otherRef = { ...good, requestRef: `req_${"d".repeat(32)}`, resourceRef: resourceRefFor(salt, `rsc_${"0".repeat(32)}`) };
    writeFileSync(join(actionInboxDirectory(sb.seorak), `req_${"d".repeat(32)}.json`), JSON.stringify(otherRef));
    const result = await run();
    expect(existsSync(member)).toBe(true);
    expect(result.requests.map((summary) => summary.outcome)).toEqual(["invalid", "invalid", "invalid"]);
    expect(folder(actionInboxDirectory(sb.seorak))).toEqual([]);
  });

  it("answers ledger_unavailable when there is no ledger", async () => {
    const member = makeMember("live-git-a");
    queue(resourceIdFor("temp_dir", { type: "group", root: sb.tmp, pattern: PATTERN }));
    const result = await run();
    expect(existsSync(member)).toBe(true);
    expect(result.requests[0]).toMatchObject({ outcome: "skipped", reason: "ledger_unavailable" });
  });
});

describe("the path guard (lead requirement e)", () => {
  it("refuses every member of a group whose root is outside the configured roots, even with a classifier that says yes", async () => {
    const outside = join(sb.root, "outside");
    mkdirSync(outside);
    mkdirSync(join(outside, "live-git-a"));
    writeFileSync(join(outside, "live-git-a", "keep.txt"), "keep");
    age(join(outside, "live-git-a"), 3 * DAY_MS);
    queue(ledger(["live-git-a"], { root: outside, device: lstatSync(outside).dev }));
    const result = await run();
    expect(readFileSync(join(outside, "live-git-a", "keep.txt"), "utf8")).toBe("keep");
    expect(result.requests[0]!.skipped).toEqual({ outside_roots: 1 });
  });

  it("refuses every member of a configured root others may write without the sticky bit", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    chmodSync(sb.tmp, 0o777);
    const result = await run();
    expect(result.requests[0]!.skipped).toEqual({ outside_roots: 1 });
    expect(existsSync(member)).toBe(true);
    chmodSync(sb.tmp, 0o1777);
    queue(ledger(["live-git-a"]));
    expect((await run()).requests[0]).toMatchObject({ removed: 1 });
    expect(existsSync(member)).toBe(false);
  });

  it("refuses a member the ledger recorded under another root than its group's", async () => {
    const other = join(sb.root, "other");
    mkdirSync(other);
    mkdirSync(join(other, "live-git-a"));
    age(join(other, "live-git-a"), 3 * DAY_MS);
    queue(ledger(["live-git-a"], { memberRoot: other }));
    const result = await run({ configuredRoots: [sb.tmp, other] });
    expect(existsSync(join(other, "live-git-a"))).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ path_changed: 1 });
  });

  it("refuses a member whose recorded spelling is not its real path", async () => {
    const member = makeMember("live-git-a");
    if (!existsSync(join(sb.tmp, "LIVE-git-a"))) return; // Only a case-insensitive volume has two spellings.
    queue(ledger(["LIVE-git-a"], { pattern: "*-git-a" }));
    const result = await run();
    expect(existsSync(member)).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ path_changed: 1 });
  });

  it("refuses a member the privacy guard covers", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    const guard = createPrivacyGuard({ platform: process.platform, home: sb.home });
    const result = await run({ privacyGuard: { ...guard, isProtected: (path) => path === member } });
    expect(existsSync(member)).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ protected: 1 });
  });

  it("refuses a member that is a symlink, and leaves its target", async () => {
    const target = join(sb.root, "target");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "keep");
    symlinkSync(target, join(sb.tmp, "live-git-a"));
    queue(ledger([{ name: "live-git-a", inode: lstatSync(join(sb.tmp, "live-git-a")).ino }]));
    const result = await run();
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("keep");
    expect(lstatSync(join(sb.tmp, "live-git-a")).isSymbolicLink()).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ symlink: 1 });
  });

  it("refuses a configured root that resolves elsewhere: it is outside every real root", async () => {
    makeMember("live-git-a");
    const linked = join(sb.root, "linked-tmp");
    symlinkSync(sb.tmp, linked);
    queue(ledger(["live-git-a"], { root: linked }));
    const result = await run({ configuredRoots: [sb.tmp, linked] });
    expect(existsSync(join(sb.tmp, "live-git-a"))).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ outside_roots: 1 });
  });

  it("refuses a member replaced by another inode since the ledger saw it", async () => {
    const member = makeMember("live-git-a");
    queue(ledger([{ name: "live-git-a", inode: lstatSync(member).ino + 1 }]));
    const result = await run();
    expect(existsSync(member)).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ replaced: 1 });
  });

  it("refuses a member on another device than the one recorded", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"], { device: lstatSync(sb.tmp).dev + 1 }));
    const result = await run();
    expect(existsSync(member)).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ mount_point: 1 });
  });

  it("refuses a member a protected path covers", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    const result = await run({ registeredCheckouts: [member] });
    expect(existsSync(member)).toBe(true);
    expect(result.requests[0]!.skipped).toEqual({ protected: 1 });
  });

  it("unlinks a symlink inside a member without following it", async () => {
    const target = join(sb.root, "target");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "keep");
    const member = makeMember("live-git-a");
    symlinkSync(target, join(member, "link"));
    age(member, 3 * DAY_MS);
    queue(ledger(["live-git-a"]));
    const result = await run();
    expect(existsSync(member)).toBe(false);
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("keep");
    expect(result.requests[0]!.removed).toBe(1);
  });

  it("confines itself to the sandbox when given only the environment", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    // No paths and no environment given: everything comes from this process's environment, which the sandbox set.
    const result = await runReclaim({
      pid: process.pid,
      ppid: 1,
      now: () => NOW,
      classifier: classifier(),
      snapshot: async () => snapshot(),
      processAlive: async () => false,
      registeredCheckouts: [],
    });
    expect(result.resolved).not.toBeNull();
    const resolved = result.resolved!;
    for (const path of [resolved.directory, resolved.home, resolved.tempRoot, ...resolved.configuredRoots, resolved.lock, resolved.audit]) {
      expect(path.startsWith(`${sb.root}/`)).toBe(true);
      assertConfined(path);
    }
    expect(resolved.tempRoot).toBe(realpathSync(sb.tmp));
    expect(existsSync(member)).toBe(false);
  });
});

describe("before it starts", () => {
  it("does nothing when SEORAK_ACTIONS=0", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    const result = await run({ env: { SEORAK_ACTIONS: "0" } });
    expect(result).toMatchObject({ refused: "disabled", requests: [] });
    expect(existsSync(member)).toBe(true);
    expect(folder(actionInboxDirectory(sb.seorak))).toHaveLength(1);
    expect(existsSync(actionRunnerLockPath(sb.seorak))).toBe(false);
  });

  it("refuses to run as the collector daemon or as its child", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    expect((await run({ env: { XPC_SERVICE_NAME: "app.seorak.collector" } })).refused).toBe("daemon");
    const lease = resolveCollectorLifecyclePaths(sb.seorak, { homeDir: sb.home }).daemonOwner;
    writeFileSync(lease, JSON.stringify({ pid: 4242, token: "t", claimVersion: 1 }));
    expect((await run({ ppid: 4242 })).refused).toBe("daemon");
    expect((await run({ pid: 4242 })).refused).toBe("daemon");
    expect(existsSync(member)).toBe(true);
    expect(folder(actionInboxDirectory(sb.seorak))).toHaveLength(1);
  });

  it("refuses to run anywhere below the collector daemon, with any environment, on either platform", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    const lease = resolveCollectorLifecyclePaths(sb.seorak, { homeDir: sb.home }).daemonOwner;
    writeFileSync(lease, JSON.stringify({ pid: 4242, token: "t", claimVersion: 1 }));
    // A grandchild whose parent cleared the environment.
    const below = [row(process.pid, 900), row(900, 4242), row(4242, 1)];
    for (const platform of ["darwin", "linux"] as const) {
      expect((await run({ platform, processTable: async () => below })).refused).toBe("daemon");
    }
    const unread = await run({ processTable: async () => null });
    expect(unread).toMatchObject({ refused: "actions_unavailable", error: expect.stringMatching(/process table/) });
    const failed = await run({
      processTable: async () => {
        throw new Error("ps failed");
      },
    });
    expect(failed.refused).toBe("actions_unavailable");
    expect(existsSync(member)).toBe(true);

    // A table with a loop in it ends the walk; a run that is not below the daemon goes ahead.
    const looped = await run({ processTable: async () => [row(process.pid, 900), row(900, 901), row(901, 900)] });
    expect(looped.refused).toBeNull();
    expect(existsSync(member)).toBe(false);
  });

  it("refuses when a daemon lease is there but cannot be read for a pid, without waiting on it", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    const lease = resolveCollectorLifecyclePaths(sb.seorak, { homeDir: sb.home }).daemonOwner;
    const refusedFor = async (make: () => void) => {
      rmSync(lease, { recursive: true, force: true });
      make();
      let read = false;
      const result = await run({
        processTable: async () => {
          read = true;
          return [];
        },
      });
      expect(result).toMatchObject({ refused: "actions_unavailable", error: expect.stringMatching(/daemon lease/) });
      expect(read).toBe(false);
    };
    await refusedFor(() => writeFileSync(lease, "{"));
    await refusedFor(() => writeFileSync(lease, JSON.stringify({ pid: "4242" })));
    await refusedFor(() => writeFileSync(lease, JSON.stringify({ pid: 0 })));
    await refusedFor(() => writeFileSync(lease, JSON.stringify({ pid: 4242, pad: "x".repeat(5_000) })));
    await refusedFor(() => mkdirSync(lease));
    await refusedFor(() => {
      writeFileSync(join(sb.root, "lease"), JSON.stringify({ pid: 4242 }));
      symlinkSync(join(sb.root, "lease"), lease);
    });
    await refusedFor(() => execFileSync("/usr/bin/mkfifo", [lease]));
    expect(existsSync(member)).toBe(true);
    expect(folder(actionInboxDirectory(sb.seorak))).toHaveLength(1);
  });

  it("refuses, never throws, when the lock's holder cannot be checked", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    writeFileSync(actionRunnerLockPath(sb.seorak), JSON.stringify({ pid: 4242, startedAtMs: 1, token: "t" }), { mode: 0o600 });
    const result = await run({
      processAlive: async () => {
        throw new Error("ps failed");
      },
    });
    expect(result).toMatchObject({ refused: "actions_unavailable", error: expect.stringMatching(/run lock cannot be taken: ps failed/) });
    expect(existsSync(member)).toBe(true);
  });

  it("treats a FIFO in the lock's place as a lock being written, without waiting on it", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const lock = actionRunnerLockPath(sb.seorak);
    execFileSync("/usr/bin/mkfifo", [lock]);
    utimesSync(lock, new Date(NOW.getTime() - 5_000), new Date(NOW.getTime() - 5_000));
    expect((await run()).refused).toBe("locked");
    expect(existsSync(member)).toBe(true);
    utimesSync(lock, new Date(NOW.getTime() - 10_000), new Date(NOW.getTime() - 10_000));
    expect((await run()).refused).toBeNull();
    expect(existsSync(member)).toBe(false);
  });

  it("reads the process table once per run, with or without a daemon lease, and runs without one", async () => {
    const member = makeMember("live-git-a");
    const other = makeMember("live-git-b");
    queue(ledger(["live-git-a", "live-git-b"]));
    let reads = 0;
    const result = await run({
      processTable: async () => {
        reads += 1;
        return null;
      },
    });
    // No lease, so the run goes ahead; with no table, no session can be ruled out, and every member is left.
    expect(result.refused).toBeNull();
    expect(reads).toBe(1);
    expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 0, skipped: { in_use_unknown: 2 } });
    expect(existsSync(member) && existsSync(other)).toBe(true);
    expect(audit().some((line) => line.phase === "before")).toBe(false);
  });

  it("leaves a member with no process table even when the history shows every session long ended", async () => {
    openLocalHistory(sb.seorak).close();
    const startedMs = NOW.getTime() - 2 * DAY_MS;
    appendLocalEvents(
      [
        { kind: "session.start", eventId: "s-old-start", sessionId: "s-old", at: new Date(startedMs).toISOString(), repoId: "a".repeat(64), repoLabel: "app", agent: "claude-code", agentVersion: "1.0.0" } as SessionEvent,
        { kind: "session.end", eventId: "s-old-end", sessionId: "s-old", at: new Date(startedMs + 60_000).toISOString(), reason: "clear" } as SessionEvent,
      ],
      sb.seorak,
      NOW.getTime(),
    );
    const member = makeMember("live-git-a");
    const owner = { sessionId: "s-old", agent: "claude", attribution: "recorded" as const, state: "ended" as const, command: null };
    queue(ledger(["live-git-a"], { owner }));
    const unread = await run({ processTable: async () => null });
    expect(unread.requests[0]).toMatchObject({ removed: 0, skipped: { in_use_unknown: 1 } });
    expect(existsSync(member)).toBe(true);
    queue(ledger(["live-git-a"], { owner }));
    expect((await run()).requests[0]).toMatchObject({ removed: 1 });
  });

  it("refuses a state directory that is a symbolic link, creating nothing behind it", async () => {
    const real = join(sb.root, "real-seorak");
    mkdirSync(real, { mode: 0o700 });
    const linked = join(sb.root, "linked-seorak");
    symlinkSync(real, linked);
    const result = await run({ directory: linked });
    // The runner's own refusal, before anything else reads the directory.
    expect(result).toMatchObject({ refused: "actions_unavailable", error: "the state directory must not be a symbolic link" });
    expect(readdirSync(real)).toEqual([]);
  });

  it("treats a lock it cannot read as held while it may still be being written", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const lock = actionRunnerLockPath(sb.seorak);
    writeFileSync(lock, "{", { mode: 0o600 });
    utimesSync(lock, new Date(NOW.getTime() - 5_000), new Date(NOW.getTime() - 5_000));
    expect((await run()).refused).toBe("locked");
    expect(existsSync(member)).toBe(true);
    // Whole JSON without the fields a lock holds is no lock record either.
    for (const partial of [{ pid: 4242 }, { pid: 4242, startedAtMs: 1 }, { startedAtMs: 1, token: "t" }]) {
      writeFileSync(lock, JSON.stringify(partial), { mode: 0o600 });
      utimesSync(lock, new Date(NOW.getTime() - 5_000), new Date(NOW.getTime() - 5_000));
      expect((await run()).refused).toBe("locked");
    }
    expect(existsSync(member)).toBe(true);
    utimesSync(lock, new Date(NOW.getTime() - 10_000), new Date(NOW.getTime() - 10_000));
    expect((await run()).refused).toBeNull();
    expect(existsSync(member)).toBe(false);
  });

  it("stops before the next member once another run holds its lock", async () => {
    const first = makeMember("live-git-a");
    const second = makeMember("live-git-b");
    queue(ledger(["live-git-a", "live-git-b"]));
    const lock = actionRunnerLockPath(sb.seorak);
    const other = JSON.stringify({ pid: 4242, startedAtMs: 1, token: "other" });
    let replaced = false;
    const result = await run({
      now: () => {
        if (!replaced && !existsSync(first)) {
          replaced = true;
          writeFileSync(lock, other);
        }
        return NOW;
      },
    });
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(true);
    expect(result.error).toBe("the run no longer holds its lock");
    expect(result.requests[0]).toMatchObject({ outcome: "failed", reason: "lock_lost", removed: 1 });
    expect(audit().filter((line) => line.phase === "before")).toHaveLength(1);
    // The other run's lock is left as it is.
    expect(readFileSync(lock, "utf8")).toBe(other);
  });

  it("runs one at a time: a live lock refuses, a stale one is replaced", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    writeFileSync(actionRunnerLockPath(sb.seorak), JSON.stringify({ pid: 4242, startedAtMs: 1, token: "other" }), { mode: 0o600 });
    const locked = await run({ processAlive: async () => true });
    expect(locked.refused).toBe("locked");
    expect(existsSync(member)).toBe(true);
    expect(folder(actionInboxDirectory(sb.seorak))).toHaveLength(1);

    const stale = await run({ processAlive: async () => false });
    expect(stale.refused).toBeNull();
    expect(existsSync(member)).toBe(false);
    expect(existsSync(actionRunnerLockPath(sb.seorak))).toBe(false);
  });
});

describe("bounds, partial failures, and used-once requests", () => {
  it("stops at the run's item bound, reports what is left, and leaves later requests queued", async () => {
    for (const name of ["live-git-a", "live-git-b", "live-git-c"]) makeMember(name);
    const id = ledger(["live-git-a", "live-git-b", "live-git-c"]);
    const first = queue(id);
    const second = queue(id);
    const result = await run({ max: { items: 2 } });
    expect(result.requests).toEqual([
      expect.objectContaining({ requestRef: first.requestRef, outcome: "bounded", reason: "item_limit", removed: 2, left: 1 }),
    ]);
    expect(folder(sb.tmp).filter((name) => name.startsWith("live-git-"))).toHaveLength(1);
    expect(folder(actionInboxDirectory(sb.seorak))).toEqual([`${second.requestRef}.json`]);
    // The request after the stop is counted as not reached, so no surface says that nothing is queued.
    expect(result.notReached).toBe(1);
  });

  it("skips a member too large for what the run has left, and goes on to the ones that fit", async () => {
    const big = makeMember("live-git-a");
    writeFileSync(join(big, "big.bin"), Buffer.alloc(1024 * 1024, 1));
    age(big, 3 * DAY_MS);
    const small = makeMember("live-git-b");
    queue(ledger(["live-git-a", "live-git-b"]));
    const result = await run({ max: { bytes: 512 * 1024 } });
    expect(result.requests[0]).toMatchObject({ outcome: "done", reason: null, removed: 1, skipped: { byte_limit: 1 }, left: 0 });
    expect(existsSync(big)).toBe(true);
    expect(existsSync(small)).toBe(false);
  });

  it("counts a file linked from outside a member against the byte bound", async () => {
    const outside = join(sb.root, "outside.bin");
    writeFileSync(outside, Buffer.alloc(1024 * 1024, 1));
    const member = makeMember("live-git-a", { files: [] });
    const { linkSync } = await import("node:fs");
    linkSync(outside, join(member, "in.bin"));
    age(member, 3 * DAY_MS);
    queue(ledger(["live-git-a"]));
    const result = await run({ max: { bytes: 512 * 1024 } });
    expect(result.requests[0]!.skipped).toEqual({ byte_limit: 1 });
    expect(existsSync(join(member, "in.bin"))).toBe(true);
  });

  it("removes a member holding exactly the entry bound the walk allows", async () => {
    const member = makeMember("live-git-a", { files: ["a.txt", "b/", "b/c.txt"] });
    queue(ledger(["live-git-a"]));
    const result = await run({ memberWalk: { entriesMax: 3, wallMs: MEMBER_WALK_LIMITS.wallMs } });
    expect(result.requests[0]).toMatchObject({ removed: 1, partial: 0 });
    expect(existsSync(member)).toBe(false);
  });

  it("hands the walk's entry bound to removal, which leaves what was added after the check", async () => {
    const member = makeMember("live-git-a", { files: ["a.txt", "b.txt", "c.txt"] });
    queue(ledger(["live-git-a"]));
    // Between the check and the rename: two more files, past the bound the walk held to.
    const result = await run({
      memberWalk: { entriesMax: 3, wallMs: MEMBER_WALK_LIMITS.wallMs },
      now: whenOpened(() => {
        writeFileSync(join(member, "d.txt"), "x");
        writeFileSync(join(member, "e.txt"), "x");
      }),
    });
    expect(result.requests[0]).toMatchObject({ removed: 0, partial: 1 });
    const after = audit().find((line) => line.phase === "after")!;
    expect(after).toMatchObject({ outcome: "partial", error: "the removal reached its entry bound" });
    expect(readdirSync(after.setAside!)).toHaveLength(2);
  });

  it("leaves a credential written into a member after its check inside the set-aside remainder, untouched", async () => {
    const member = makeMember("live-git-a", { files: ["a.txt", "sub/b.txt"] });
    queue(ledger(["live-git-a"]));
    const result = await run({
      now: whenOpened(() => writeFileSync(join(member, "sub", "id_rsa"), "secret")),
    });
    expect(result.requests[0]).toMatchObject({ removed: 0, partial: 1 });
    const after = audit().find((line) => line.phase === "after")!;
    expect(after).toMatchObject({ outcome: "partial", error: "a checkout or credential name was left in place" });
    // The credential and the folders holding it stay, under the set-aside name; everything else is gone.
    expect(readdirSync(after.setAside!)).toEqual(["sub"]);
    expect(readdirSync(join(after.setAside!, "sub"))).toEqual(["id_rsa"]);
    expect(readFileSync(join(after.setAside!, "sub", "id_rsa"), "utf8")).toBe("secret");
    expect((await run()).remainders).toEqual([after.setAside]);
  });

  it("leaves an entry that took a member's place where the rename put it, and names it every run", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    const result = await run({
      now: whenOpened(() => {
        renameSync(member, join(sb.root, "moved"));
        mkdirSync(member);
        writeFileSync(join(member, "theirs.txt"), "theirs");
      }),
    });
    expect(result.requests[0]!.skipped).toEqual({ replaced: 1 });
    const after = audit().find((line) => line.phase === "after")!;
    expect(after).toMatchObject({ outcome: "skipped", reason: "replaced" });
    const stranded = after.setAside!;
    expect(stranded).toMatch(/\.seorak-reclaim-/);
    // Never renamed back: a rename back would replace whatever took the old name meanwhile.
    expect(existsSync(member)).toBe(false);
    expect(readFileSync(join(stranded, "theirs.txt"), "utf8")).toBe("theirs");
    expect(journal()).toEqual([JSON.stringify({ open: stranded })]);
    expect((await run()).remainders).toEqual([stranded]);
    expect((await run()).remainders).toEqual([stranded]);
    expect(readFileSync(join(stranded, "theirs.txt"), "utf8")).toBe("theirs");
  });

  it("stops at the run's wall bound", async () => {
    for (const name of ["live-git-a", "live-git-b"]) makeMember(name);
    queue(ledger(["live-git-a", "live-git-b"]));
    // Time passes while the process snapshot is taken, which happens after the request is taken.
    let ms = 0;
    const result = await run({
      clock: () => ms,
      snapshot: async () => {
        ms = RECLAIM_RUN_LIMITS.wallMs;
        return snapshot();
      },
    });
    expect(result.requests[0]).toMatchObject({ outcome: "bounded", reason: "time_limit", removed: 0, left: 2 });
    expect(folder(sb.tmp).filter((name) => name.startsWith("live-git-"))).toHaveLength(2);
  });

  it("leaves a partly removed member set aside, reports it, and never acts on it again", async () => {
    const member = makeMember("live-git-a", { files: ["locked/inner.txt"] });
    chmodSync(join(member, "locked"), 0o500);
    age(member, 3 * DAY_MS);
    const request = queue(ledger(["live-git-a"]));
    const result = await run();
    expect(result.requests[0]).toMatchObject({ requestRef: request.requestRef, outcome: "done", removed: 0, partial: 1 });
    const aside = folder(sb.tmp).filter((name) => name.startsWith(".seorak-reclaim-"));
    expect(aside).toHaveLength(1);
    const remainder = join(sb.tmp, aside[0]!);
    expect(audit().find((line) => line.phase === "after")).toMatchObject({ outcome: "partial", setAside: remainder });

    // The next run names it and leaves it.
    const next = await run();
    expect(next.remainders).toEqual([remainder]);
    expect(existsSync(join(remainder, "locked", "inner.txt"))).toBe(true);
    expect(audit().at(-1)).toMatchObject({ phase: "remainders", locations: [remainder] });

    expect(journal()).toEqual([JSON.stringify({ open: remainder })]);

    // Once it is gone, it is no longer named, and the journal is cut to nothing.
    chmodSync(join(remainder, "locked"), 0o700);
    rmSync(remainder, { recursive: true });
    const after = await run();
    expect(after.remainders).toEqual([]);
    expect(journal()).toEqual([]);
  });

  it("names a member set aside by a run that stopped before its after line", async () => {
    const member = makeMember("live-git-a", { files: ["locked/inner.txt"] });
    chmodSync(join(member, "locked"), 0o500);
    age(member, 3 * DAY_MS);
    const request = queue(ledger(["live-git-a"]));
    // The clock fails the first time it is read after the rename: the "after" line is never written.
    const crashed = await run({
      now: () => {
        if (!existsSync(member)) throw new Error("stopped between the rename and the after line");
        return NOW;
      },
    });
    expect(crashed.error).toMatch(/stopped between the rename and the after line/);
    const lines = audit();
    expect(lines.map((line) => line.phase)).toEqual(["before"]);
    const setAside = lines[0]!.setAside!;
    expect(existsSync(setAside)).toBe(true);

    const next = await run();
    expect(next.remainders).toEqual([setAside]);
    expect(next.requests).toEqual([expect.objectContaining({ requestRef: request.requestRef, outcome: "abandoned" })]);
    expect(audit().find((line) => line.phase === "remainders")).toMatchObject({ locations: [setAside] });
    expect(existsSync(join(setAside, "locked", "inner.txt"))).toBe(true);
  });

  it("forgets a recorded set-aside location that never came to be", async () => {
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const never = join(sb.tmp, ".seorak-reclaim-0000000000000000-1");
    writeFileSync(actionRemaindersPath(sb.seorak), `${JSON.stringify({ open: never })}\n`, { mode: 0o600 });
    const result = await run();
    expect(result.remainders).toEqual([]);
    expect(journal()).toEqual([]);
    expect(audit().filter((line) => line.phase === "remainders")).toEqual([]);
  });

  it("names only remainders in its own roots, cuts those gone, and keeps the rest unchecked for a run with their root", async () => {
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const outside = join(sb.root, ".seorak-reclaim-0000000000000000-1");
    const inside = join(sb.tmp, ".seorak-reclaim-0000000000000000-2");
    const gone = join(sb.tmp, ".seorak-reclaim-0000000000000000-3");
    const outsideGone = join(sb.root, ".seorak-reclaim-0000000000000000-4");
    mkdirSync(outside);
    mkdirSync(inside);
    writeFileSync(
      actionRemaindersPath(sb.seorak),
      [outside, inside, gone, outsideGone, join(sb.tmp, "live-git-a")].map((at) => `${JSON.stringify({ open: at })}\n`).join(""),
      { mode: 0o600 },
    );
    const result = await run();
    expect(result.remainders).toEqual([inside]);
    // One outside the roots that is itself gone leaves nothing to name, so it leaves the journal, and the audit says so.
    expect(journal()).toEqual([outside, inside].map((at) => JSON.stringify({ open: at })));
    expect(audit().filter((line) => line.phase === "journal_pruned")).toEqual([expect.objectContaining({ count: 1, locations: [outsideGone] })]);
    expect(existsSync(outside)).toBe(true);
  });

  it("drops an entry outside its roots that is gone or whose folder is gone, records it first, and keeps one it cannot look at", async () => {
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const there = join(sb.root, ".seorak-reclaim-0000000000000000-1");
    const entryGone = join(sb.root, ".seorak-reclaim-0000000000000000-2");
    const parentGone = join(sb.root, "tmp-gone", ".seorak-reclaim-0000000000000000-3");
    const parentFile = join(sb.root, "plain-file", ".seorak-reclaim-0000000000000000-4");
    const shut = join(sb.root, "shut");
    const unseen = join(shut, ".seorak-reclaim-0000000000000000-5");
    const insideGone = join(sb.tmp, ".seorak-reclaim-0000000000000000-6");
    mkdirSync(there);
    writeFileSync(join(sb.root, "plain-file"), "");
    mkdirSync(unseen, { recursive: true });
    const opened = [there, entryGone, parentGone, parentFile, unseen, insideGone];
    const written = opened.map((at) => `${JSON.stringify({ open: at })}\n`).join("");
    writeFileSync(actionRemaindersPath(sb.seorak), written, { mode: 0o600 });
    chmodSync(shut, 0o000);
    try {
      // A dry run says the same and changes nothing.
      const dry = await run({ dryRun: true });
      expect(dry.error).toBeNull();
      expect(dry.remainders).toEqual([]);
      expect(readFileSync(actionRemaindersPath(sb.seorak), "utf8")).toBe(written);
      expect(audit()).toEqual([]);

      const result = await run();
      expect(result.error).toBeNull();
      expect(result.remainders).toEqual([]);
      // Searching a folder this user cannot enter fails with EACCES, which is no proof the entry is gone.
      expect(journal()).toEqual([there, unseen].map((at) => JSON.stringify({ open: at })));
      const lines = audit();
      expect(lines.filter((line) => line.phase === "journal_pruned")).toEqual([
        expect.objectContaining({ runId: result.runId, count: 3, locations: [entryGone, parentGone, parentFile] }),
      ]);
      // An entry in the roots that is gone is cut as before, and names nothing.
      expect(JSON.stringify(lines)).not.toContain(insideGone);
    } finally {
      chmodSync(shut, 0o700);
    }
    expect(existsSync(there)).toBe(true);
    expect(existsSync(unseen)).toBe(true);
  });

  it("splits what it drops across lines every reader takes: 800 locations, none over 64 KiB, all named once in order (F4)", async () => {
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    // A folder gone with its entries in it: each entry's own lstat fails ENOENT.
    const gone = Array.from({ length: 800 }, (_, n) => join(sb.root, "var-folders-gone", "T", `.seorak-reclaim-0123456789abcdef-${n}`));
    writeFileSync(actionRemaindersPath(sb.seorak), gone.map((at) => `${JSON.stringify({ open: at })}\n`).join(""), { mode: 0o600 });
    const result = await run();
    expect(result.error).toBeNull();
    expect(journal()).toEqual([]);
    const raw = readFileSync(actionAuditPath(sb.seorak), "utf8").split("\n").filter(Boolean);
    const pruned = raw.filter((line) => line.includes('"phase":"journal_pruned"'));
    // As one line it would be over 64 KiB, which every reader drops.
    expect(gone.reduce((sum, at) => sum + Buffer.byteLength(JSON.stringify(at)) + 1, 0)).toBeGreaterThan(64 * 1024);
    expect(pruned.length).toBeGreaterThan(1);
    for (const line of pruned) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(64 * 1024);
    // Each line is one run's, says its own count, and the reader every audit goes through takes every one.
    const read: AuditLine[] = [];
    expect(forEachAuditLine(sb.seorak, process.getuid!(), (line) => read.push(JSON.parse(line) as AuditLine))).toBe(true);
    const records = read.filter((line) => line.phase === "journal_pruned");
    expect(records).toHaveLength(pruned.length);
    for (const record of records) {
      expect(record.runId).toBe(result.runId);
      expect(record.count).toBe((record.locations as string[]).length);
    }
    expect(records.flatMap((record) => record.locations as string[])).toEqual(gone);
  });

  it("records what it drops from the journal before the rewrite, so one that fails keeps the record and the next run records again", async () => {
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const gone = join(sb.root, ".seorak-reclaim-0000000000000000-7");
    writeFileSync(actionRemaindersPath(sb.seorak), `${JSON.stringify({ open: gone })}\n`, { mode: 0o600 });
    mkdirSync(`${actionRemaindersPath(sb.seorak)}.next`);
    const failed = await run();
    expect(failed.error).toMatch(/remainders\.jsonl\.next is a folder/);
    expect(journal()).toEqual([JSON.stringify({ open: gone })]);
    expect(audit().filter((line) => line.phase === "journal_pruned")).toEqual([expect.objectContaining({ count: 1, locations: [gone] })]);
    rmSync(`${actionRemaindersPath(sb.seorak)}.next`, { recursive: true });
    expect((await run()).error).toBeNull();
    expect(journal()).toEqual([]);
    expect(audit().filter((line) => line.phase === "journal_pruned")).toHaveLength(2);
  });

  it("names a remainder again when a run has its root back after one that did not", async () => {
    // A shell's TMPDIR and the LaunchAgent's differ: roots [A], then [B], then [A].
    const a = sb.tmp;
    const b = join(sb.root, "tmp-b");
    mkdirSync(b, { mode: 0o700 });
    const member = makeMember("live-git-a", { files: ["pkg/index.js"] });
    queue(ledger(["live-git-a"]));
    // A credential name written after the member's check stays behind, set aside in A.
    const first = await run({ now: whenOpened(() => writeFileSync(join(member, "pkg", "id_rsa"), "secret")) });
    expect(first.requests[0]).toMatchObject({ partial: 1 });
    const remainder = readdirSync(a).find((name) => name.startsWith(".seorak-reclaim-"))!;
    expect(remainder).toBeDefined();

    const elsewhere = await run({ tempRoot: b, configuredRoots: [b] });
    expect(elsewhere.remainders).toEqual([]);
    const back = await run({ tempRoot: a, configuredRoots: [a] });
    expect(back.remainders).toEqual([join(a, remainder)]);
  });

  it("takes nothing when the journal's next file is a folder, and says so", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    mkdirSync(`${actionRemaindersPath(sb.seorak)}.next`, { recursive: true });
    const result = await run();
    expect(result.error).toMatch(/remainders\.jsonl\.next is a folder/);
    expect(result.requests).toEqual([]);
    expect(existsSync(member)).toBe(true);
  });

  it("closes out a FIFO in a taken request's place without waiting on it", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    mkdirSync(actionTakenDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const name = `req_${"f".repeat(32)}.json`;
    execFileSync("/usr/bin/mkfifo", [join(actionTakenDirectory(sb.seorak), name)]);
    const result = await run();
    expect(result.requests[0]).toMatchObject({ requestRef: `req_${"f".repeat(32)}`, outcome: "abandoned" });
    expect(audit().find((line) => line.phase === "request" && line.outcome === "abandoned")).toMatchObject({ resourceId: null, action: null });
    expect(folder(actionTakenDirectory(sb.seorak))).toEqual([]);
    expect(existsSync(member)).toBe(false);
  });

  it("takes nothing when the remainder journal cannot be read", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    mkdirSync(actionRemaindersPath(sb.seorak), { recursive: true });
    const result = await run();
    expect(existsSync(member)).toBe(true);
    expect(result.error).toMatch(/remainder journal/);
    expect(result.requests).toEqual([]);
    expect(folder(actionInboxDirectory(sb.seorak))).toHaveLength(1);
  });

  it("keeps running with an audit larger than any bound a read once had", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    writeFileSync(actionAuditPath(sb.seorak), "", { mode: 0o600 });
    truncateSync(actionAuditPath(sb.seorak), 100 * 1024 * 1024);
    const result = await run();
    expect(result.error).toBeNull();
    expect(existsSync(member)).toBe(false);
  });

  it("rotates an audit of 4 MiB or more aside before its first line, and writes the whole run to a new file", async () => {
    const member = makeMember("live-git-a");
    const request = queue(ledger(["live-git-a"]));
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    writeFileSync(actionAuditPath(sb.seorak), "", { mode: 0o600 });
    truncateSync(actionAuditPath(sb.seorak), AUDIT_ROTATE_BYTES);
    const result = await run();
    expect(result.error).toBeNull();
    expect(existsSync(member)).toBe(false);
    const aside = join(actionsDirectory(sb.seorak), rotatedAuditName(NOW));
    expect(lstatSync(aside)).toMatchObject({ size: AUDIT_ROTATE_BYTES, nlink: 1 });
    expect(readFileSync(aside).every((byte) => byte === 0)).toBe(true);
    const lines = audit();
    expect(lines.filter((line) => line.requestRef === request.requestRef).map((line) => line.phase)).toEqual(["before", "after", "request"]);
    expect(lines.every((line) => line.runId === result.runId)).toBe(true);
  });

  it("rotates no audit group or others may write: the run tightens it first, the next run rotates it, and every line is read throughout (F1)", async () => {
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const path = actionAuditPath(sb.seorak);
    const at = new Date(NOW.getTime() - 60 * 60_000).toISOString();
    const runId = "0123456789abcdef";
    const location = join(sb.tmp, "item-1");
    const before = { v: 1, at, runId, phase: "before", requestRef: `req_${"1".padStart(32, "0")}`, resourceId: "rsc_local_1", kind: "temp_dir", scope: "machine", repoId: null, action: "clean", source: "http", location, setAside: join(sb.tmp, `.seorak-reclaim-${runId}-1`), inode: 1, device: 1, privateBytes: 777, ledgerPrivateBytes: 777 };
    const after = { v: 1, at, runId, phase: "after", requestRef: before.requestRef, location, outcome: "removed", reason: null, setAside: null, bytesFreed: 777, bytesTrashed: 0, error: null };
    // The last run's drain an hour ago, at the end of a 4 MiB audit someone has since made group-writable.
    const text = `\n${JSON.stringify(before)}\n${JSON.stringify(after)}\n`;
    writeFileSync(path, "", { mode: 0o600 });
    truncateSync(path, AUDIT_ROTATE_BYTES - Buffer.byteLength(text));
    writeFileSync(path, text, { flag: "a" });
    chmodSync(path, 0o620);
    const uid = process.getuid!();
    const readAll = () => {
      const phases: string[] = [];
      expect(forEachAuditLine(sb.seorak, uid, (line) => phases.push((JSON.parse(line) as AuditLine).phase))).toBe(true);
      return { phases, drained: readDrains(sb.seorak, NOW, { uid }).map((drain) => drain.bytesFreed) };
    };
    // While group-writable, no reader takes it, before U7a as after.
    expect(readAll()).toEqual({ phases: [], drained: [] });

    // Rotation comes before the run's own check: this run leaves the file where it is, and that check tightens it.
    expect((await run()).error).toBeNull();
    expect(folder(actionsDirectory(sb.seorak)).filter((name) => ROTATED_AUDIT_NAME.test(name))).toEqual([]);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(readAll()).toEqual({ phases: ["before", "after"], drained: [777] });

    // The next run finds it tight and rotates it, and every reader still takes every line.
    expect((await run()).error).toBeNull();
    const aside = join(actionsDirectory(sb.seorak), rotatedAuditName(NOW));
    expect(lstatSync(aside)).toMatchObject({ size: AUDIT_ROTATE_BYTES, nlink: 1 });
    expect(lstatSync(aside).mode & 0o777).toBe(0o600);
    expect(readAll()).toEqual({ phases: ["before", "after"], drained: [777] });
  });

  it("heals a rotated audit loosened after rotation so its drains remain readable (Probe R1b)", async () => {
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    const path = actionAuditPath(sb.seorak);
    const at = new Date(NOW.getTime() - 60 * 60_000).toISOString();
    const runId1 = "0123456789abcdef";
    const runId2 = "fedcba9876543210";
    const loc1 = join(sb.tmp, "item-r1b-1");
    const loc2 = join(sb.tmp, "item-r1b-2");
    const before1 = { v: 1, at, runId: runId1, phase: "before", requestRef: `req_${"1".padStart(32, "0")}`, resourceId: "rsc_local_1", kind: "temp_dir", scope: "machine", repoId: null, action: "clean", source: "http", location: loc1, setAside: join(sb.tmp, `.seorak-reclaim-${runId1}-1`), inode: 1, device: 1, privateBytes: 777, ledgerPrivateBytes: 777 };
    const after1 = { v: 1, at, runId: runId1, phase: "after", requestRef: before1.requestRef, location: loc1, outcome: "removed", reason: null, setAside: null, bytesFreed: 777, bytesTrashed: 0, error: null };
    const text1 = `\n${JSON.stringify(before1)}\n${JSON.stringify(after1)}\n`;
    writeFileSync(path, "", { mode: 0o600 });
    truncateSync(path, AUDIT_ROTATE_BYTES - Buffer.byteLength(text1));
    writeFileSync(path, text1, { flag: "a" });

    // Run 1 rotates the tight 4 MiB audit containing drain 777.
    expect((await run()).error).toBeNull();
    const aside = join(actionsDirectory(sb.seorak), rotatedAuditName(NOW));
    expect(lstatSync(aside).mode & 0o777).toBe(0o600);

    // Append drain 888 to the new current audit, then loosen both rotated and current to 0620.
    const before2 = { v: 1, at, runId: runId2, phase: "before", requestRef: `req_${"2".padStart(32, "0")}`, resourceId: "rsc_local_2", kind: "temp_dir", scope: "machine", repoId: null, action: "clean", source: "http", location: loc2, setAside: join(sb.tmp, `.seorak-reclaim-${runId2}-1`), inode: 2, device: 1, privateBytes: 888, ledgerPrivateBytes: 888 };
    const after2 = { v: 1, at, runId: runId2, phase: "after", requestRef: before2.requestRef, location: loc2, outcome: "removed", reason: null, setAside: null, bytesFreed: 888, bytesTrashed: 0, error: null };
    writeFileSync(path, `${JSON.stringify(before2)}\n${JSON.stringify(after2)}\n`, { mode: 0o600 });
    chmodSync(aside, 0o620);
    chmodSync(path, 0o620);

    const uid = process.getuid!();
    const readAll = () => {
      const phases: string[] = [];
      expect(forEachAuditLine(sb.seorak, uid, (line) => phases.push((JSON.parse(line) as AuditLine).phase))).toBe(true);
      return { phases, drained: readDrains(sb.seorak, NOW, { uid }).map((drain) => drain.bytesFreed) };
    };
    expect(readAll()).toEqual({ phases: [], drained: [] });

    // A dry run or locked run must not modify file modes.
    const lock = actionRunnerLockPath(sb.seorak);
    writeFileSync(lock, "{", { mode: 0o600 });
    utimesSync(lock, new Date(NOW.getTime() - 5_000), new Date(NOW.getTime() - 5_000));
    expect((await run()).refused).toBe("locked");
    rmSync(lock);
    expect((await run({ dryRun: true })).refused).toBeNull();
    expect(lstatSync(aside).mode & 0o777).toBe(0o620);
    expect(lstatSync(path).mode & 0o777).toBe(0o620);

    // Next real run heals both the rotated file and current audit back to 0600.
    expect((await run()).error).toBeNull();
    expect(lstatSync(aside).mode & 0o777).toBe(0o600);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(readAll()).toEqual({ phases: ["before", "after", "before", "after"], drained: [777, 888] });
  });

  it("rotates nothing in a run refused as locked or in a dry run", async () => {
    makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    writeFileSync(actionAuditPath(sb.seorak), "", { mode: 0o600 });
    truncateSync(actionAuditPath(sb.seorak), AUDIT_ROTATE_BYTES);
    const lock = actionRunnerLockPath(sb.seorak);
    writeFileSync(lock, "{", { mode: 0o600 });
    utimesSync(lock, new Date(NOW.getTime() - 5_000), new Date(NOW.getTime() - 5_000));
    expect((await run()).refused).toBe("locked");
    rmSync(lock);
    expect((await run({ dryRun: true })).refused).toBeNull();
    expect(folder(actionsDirectory(sb.seorak)).filter((name) => ROTATED_AUDIT_NAME.test(name))).toEqual([]);
    expect(lstatSync(actionAuditPath(sb.seorak))).toMatchObject({ size: AUDIT_ROTATE_BYTES, nlink: 1 });
  });

  it("goes on when the audit cannot be rotated, appending to it, and leaves every rotated file as it was", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    writeFileSync(actionAuditPath(sb.seorak), "", { mode: 0o600 });
    truncateSync(actionAuditPath(sb.seorak), AUDIT_ROTATE_BYTES);
    const taken = Array.from({ length: 10 }, (_, suffix) => join(actionsDirectory(sb.seorak), rotatedAuditName(NOW, suffix)));
    for (const path of taken) writeFileSync(path, `${basename(path)}\n`, { mode: 0o600 });
    const result = await run();
    expect(result.error).toBeNull();
    expect(existsSync(member)).toBe(false);
    expect(lstatSync(actionAuditPath(sb.seorak)).size).toBeGreaterThan(AUDIT_ROTATE_BYTES);
    for (const path of taken) expect(readFileSync(path, "utf8")).toBe(`${basename(path)}\n`);
  });

  it("passes over a request another run took between the listing and the take", async () => {
    makeMember("live-git-a");
    const id = ledger(["live-git-a"]);
    const first = queue(id);
    const second = queue(id);
    const result = await run({
      snapshot: async () => {
        rmSync(join(actionInboxDirectory(sb.seorak), `${second.requestRef}.json`), { force: true });
        return snapshot();
      },
    });
    expect(result.requests).toEqual([expect.objectContaining({ requestRef: first.requestRef, outcome: "done" })]);
    expect(audit().filter((line) => line.requestRef === second.requestRef)).toEqual([]);
  });

  it("closes out a request a crashed run took, without acting on it", async () => {
    const member = makeMember("live-git-a");
    const request = queue(ledger(["live-git-a"]));
    mkdirSync(actionTakenDirectory(sb.seorak), { mode: 0o700 });
    const inbox = join(actionInboxDirectory(sb.seorak), `${request.requestRef}.json`);
    writeFileSync(join(actionTakenDirectory(sb.seorak), `${request.requestRef}.json`), readFileSync(inbox));
    rmSync(inbox);
    const result = await run();
    expect(result.requests).toEqual([expect.objectContaining({ requestRef: request.requestRef, outcome: "abandoned" })]);
    expect(existsSync(member)).toBe(true);
    expect(folder(actionTakenDirectory(sb.seorak))).toEqual([]);
  });

  it("touches no member when its audit line cannot be written, and stops the run", async () => {
    const member = makeMember("live-git-a");
    const second = makeMember("live-git-b");
    const request = queue(ledger(["live-git-a", "live-git-b"]));
    // Writable when the run starts; made read-only once the request is taken, so the member's "before" line fails.
    const result = await run({
      snapshot: async () => {
        chmodSync(actionAuditPath(sb.seorak), 0o400);
        return snapshot();
      },
    });
    expect(existsSync(member)).toBe(true);
    expect(existsSync(second)).toBe(true);
    expect(folder(sb.tmp).filter((name) => name.startsWith(".seorak-reclaim-"))).toEqual([]);
    expect(result.error).not.toBeNull();
    expect(result.requests).toEqual([expect.objectContaining({ requestRef: request.requestRef, outcome: "failed", reason: "audit_unavailable", removed: 0 })]);
    // Taken and not closed out: the next run that can write the audit closes it out as abandoned.
    expect(folder(actionTakenDirectory(sb.seorak))).toEqual([`${request.requestRef}.json`]);
    expect(existsSync(actionRunnerLockPath(sb.seorak))).toBe(false);
  });

  it("stops on an unexpected failure, reporting the request failed and leaving it taken", async () => {
    const member = makeMember("live-git-a");
    const request = queue(ledger(["live-git-a"]));
    const later = queue(ledger(["live-git-a"]));
    const result = await run({
      snapshot: async () => {
        throw new Error("the process table could not be read");
      },
    });
    expect(existsSync(member)).toBe(true);
    expect(result.error).toMatch(/the process table could not be read/);
    expect(result.requests).toEqual([expect.objectContaining({ requestRef: request.requestRef, outcome: "failed", reason: "error" })]);
    expect(folder(actionTakenDirectory(sb.seorak))).toEqual([`${request.requestRef}.json`]);
    expect(folder(actionInboxDirectory(sb.seorak))).toEqual([`${later.requestRef}.json`]);
    expect(existsSync(actionRunnerLockPath(sb.seorak))).toBe(false);
  });

  it("takes nothing when the audit cannot be opened at the start", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    mkdirSync(actionAuditPath(sb.seorak));
    const result = await run();
    expect(existsSync(member)).toBe(true);
    expect(result.error).not.toBeNull();
    expect(result.requests).toEqual([]);
    expect(folder(actionInboxDirectory(sb.seorak))).toHaveLength(1);
  });

  it("never acts on more than the run bound, whatever a caller asks", async () => {
    const names = Array.from({ length: RECLAIM_RUN_LIMITS.itemsMax + 1 }, (_, i) => `live-git-${i.toString().padStart(3, "0")}`);
    for (const name of names) {
      mkdirSync(join(sb.tmp, name));
      age(join(sb.tmp, name), 3 * DAY_MS);
    }
    queue(ledger(names));
    // A looser max is no raise, and a raise needs a person at a terminal; a dry run is held alike, and touches nothing.
    const looser = { items: RECLAIM_RUN_LIMITS.itemsMax * 2, wallMs: RECLAIM_RUN_LIMITS.wallMs * 2 };
    const dry = await run({ dryRun: true, max: looser, interactive: true });
    expect(dry.requests[0]).toMatchObject({ outcome: "bounded", reason: "item_limit", removed: 0, wouldAct: { items: RECLAIM_RUN_LIMITS.itemsMax }, left: 1 });
    expect(await run({ raise: looser, interactive: false })).toMatchObject({ refused: "max_refused", requests: [] });
    expect((await run({ dryRun: true, raise: { items: names.length }, interactive: true })).requests[0]).toMatchObject({ outcome: "done", wouldAct: { items: names.length }, left: 0 });
    for (const name of names) expect(existsSync(join(sb.tmp, name))).toBe(true);
    const result = await run({ max: looser, interactive: true });
    expect(result.requests[0]).toMatchObject({ outcome: "bounded", reason: "item_limit", removed: RECLAIM_RUN_LIMITS.itemsMax, left: 1 });

    // And the wall bound holds against a looser one asked for.
    let ms = 0;
    queue(ledger(names.slice(-1)));
    const timed = await run({
      max: { wallMs: RECLAIM_RUN_LIMITS.wallMs * 10 },
      clock: () => ms,
      snapshot: async () => {
        ms = RECLAIM_RUN_LIMITS.wallMs;
        return snapshot();
      },
    });
    // The ledger still lists the members removed above until the next scan, so all 501 are left.
    expect(timed.requests[0]).toMatchObject({ outcome: "bounded", reason: "time_limit", removed: 0, left: names.length });
  });

  it("refuses an audit file reached through a symlink", async () => {
    const member = makeMember("live-git-a");
    queue(ledger(["live-git-a"]));
    const elsewhere = join(sb.root, "elsewhere.jsonl");
    writeFileSync(elsewhere, "");
    mkdirSync(actionsDirectory(sb.seorak), { recursive: true, mode: 0o700 });
    symlinkSync(elsewhere, actionAuditPath(sb.seorak));
    const result = await run();
    expect(existsSync(member)).toBe(true);
    expect(readFileSync(elsewhere, "utf8")).toBe("");
    expect(result.error).not.toBeNull();
  });
});
