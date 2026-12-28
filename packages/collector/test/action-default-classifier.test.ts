/*
 * End-to-end tests for the action runner's default real classifier (ADR 011
 * item 8: `classifyResourceNow` + A2 F9 `pruneResolves` + removal of
 * `RESOURCE_ACTION_RUNNER_READY`).
 *
 * Every test omits `options.classifier` and runs `runReclaim` through the live
 * `classifyResourceNow` path against real files and sandbox git repositories.
 * All queues go through `queueResourceActionRequest` directly without any
 * `runnerReady` flag. Only process snapshots, process tables, and clear_lock's
 * `/bin/ps` check are faked so tests never depend on host processes; trash
 * uses a fake script and uv prune narrows `pruneBinaries` to the sandbox home.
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
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import type { ResourceNeedsReviewReason, ResourceTool, SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PS } from "../src/actions/locks.ts";
import { queueResourceActionRequest } from "../src/actions/request.ts";
import { runReclaim, type ReclaimRunOptions, type ReclaimRunResult } from "../src/actions/runner.ts";
import { readOrCreateSalt } from "../src/git.ts";
import { recordLocalSessionPid } from "../src/local-machine-store.ts";
import { resourceRefFor, servedResourceFingerprintFor } from "../src/local-resource-queries.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { actionAuditPath, actionTakenDirectory } from "../src/paths.ts";
import { loadRegistry } from "../src/registry.ts";
import type { CatalogPrune } from "../src/resources/catalog.ts";
import { createCaseLookup } from "../src/resources/case-folding.ts";
import { groupFingerprint } from "../src/resources/classifier.ts";
import { classifyGroupRecord, classifyResourceNow, type EvidenceSources } from "../src/resources/evidence.ts";
import { createGitEvidenceSources } from "../src/resources/git-evidence.ts";
import { STALE_LOCK_AGE_MS } from "../src/resources/git-locks.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { readKeepList } from "../src/resources/keep.ts";
import { createDarwinAdapter } from "../src/resources/platform/darwin.ts";
import type { ProcessRecord, ProcessSnapshot } from "../src/resources/platform/types.ts";
import { createPrivacyGuard } from "../src/resources/privacy.ts";
import { pruneResolver } from "../src/resources/prune-tool.ts";
import { openHistorySessions } from "../src/resources/sessions.ts";
import { openResourceStore, type ResourceRecord, type ResourceStore } from "../src/resources/store.ts";
import { learnedTempPatternsFrom, tempPatterns } from "../src/resources/tools/test-harness.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";
import { currentBytes, sampleGroupRecord, sampleRecord } from "./fixtures/resources/records.ts";

vi.mock("../src/resources/platform/exec.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/resources/platform/exec.ts")>();
  return {
    ...actual,
    runCapture: async (file: string, args: readonly string[], options: Parameters<typeof actual.runCapture>[2]) => {
      if (file === "/usr/bin/trash") {
        throw new Error("the real trash tool must never be spawned in tests");
      }
      // Avoid flakiness from unrelated git processes running on this Mac during clear_lock tests.
      if (file === PS) {
        return { status: 0, stdout: "    0 launchd\n", stderr: "" };
      }
      return actual.runCapture(file, args, options);
    },
  };
});

const DAY_MS = 24 * 60 * 60_000;
const NOW = new Date(Math.ceil(Date.now() / 1_000) * 1_000 + 8 * DAY_MS);
const UID = process.getuid!();
const PLATFORM: "darwin" | "linux" = process.platform === "darwin" ? "darwin" : "linux";
const onDarwin = it.runIf(process.platform === "darwin");

const HOME_BINARIES = (prune: CatalogPrune): readonly string[] => prune.binaries.filter((binary) => binary.startsWith("~/"));

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => {
  sb.restore();
});

function sessionEvent(sessionId: string, kind: "session.start" | "session.end", atMs: number): SessionEvent {
  return {
    kind,
    eventId: `${sessionId}-${kind}`,
    sessionId,
    at: new Date(atMs).toISOString(),
    ...(kind === "session.start" ? { repoId: "a".repeat(64), repoLabel: "app", agent: "claude-code", agentVersion: "1.0.0" } : { reason: "clear" }),
  } as SessionEvent;
}

function emptySnapshot(takenAtMs = NOW.getTime()): ProcessSnapshot {
  return { takenAtMs, processes: [], cwd: new Map(), text: new Map(), open: new Map() };
}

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

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    HOME: sb.home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("/usr/bin/git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: gitEnv(),
    stdio: "ignore",
  });
}

function makeRepo(name: string, opts: { bareRemote?: boolean } = {}): { repo: string; bare: string | null } {
  const repo = join(sb.home, "dev", name);
  mkdirSync(repo, { recursive: true, mode: 0o755 });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "package.json"), '{"name":"fixture"}\n');
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  let bare: string | null = null;
  if (opts.bareRemote) {
    bare = join(sb.root, `${name}.git`);
    mkdirSync(bare, { recursive: true, mode: 0o755 });
    git(bare, "init", "-q", "--bare", "-b", "main");
    git(repo, "remote", "add", "origin", bare);
    git(repo, "push", "-q", "-u", "origin", "main");
  }
  return { repo, bare };
}

function fakeTrashTool(): { file: string; movedDir: string; ownerUid: number } {
  const movedDir = join(sb.root, "fake-trash");
  mkdirSync(movedDir, { recursive: true, mode: 0o700 });
  const file = join(sb.root, "fake-trash-bin");
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = "-s" ]; then shift; fi\n/bin/mv "$1" '${movedDir}/'\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  return { file, movedDir, ownerUid: UID };
}

function fakeUvBinary(mode = 0o755): { file: string; argsLog: string } {
  const file = join(sb.home, ".local", "bin", "uv");
  const argsLog = join(sb.root, "uv-args.txt");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(
    file,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" > '${argsLog}'`,
      'root=""',
      'prev=""',
      'for arg in "$@"; do',
      '  if [ "$prev" = "--cache-dir" ]; then root="$arg"; fi',
      '  prev="$arg"',
      "done",
      '/bin/rm -f "$root/stale.bin"',
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(file, mode);
  return { file, argsLog };
}

/**
 * Make folders above the sandbox read as root-owned 0755 so fake trash tool
 * trust checks pass cleanly inside temp sandboxes.
 */
function sandboxIo() {
  const above = (at: string) => at !== sb.root && (at === sep || sb.root.startsWith(`${at}${sep}`));
  return {
    lstat: (at: string) => {
      const stats = lstatSync(at);
      if (!above(at)) return stats;
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { uid: 0, mode: (stats.mode & 0o170000) | 0o755 });
    },
    readdir: (at: string) => readdirSync(at),
  };
}

/** Build the scanner's EvidenceSources for a sandbox so stored rows have real fingerprints. */
function sandboxSources(
  store: ResourceStore,
  opts: {
    platform?: "darwin" | "linux";
    home?: string;
    seorakDir?: string;
    registeredCheckouts?: readonly string[];
    pruneBinaries?: typeof HOME_BINARIES;
    endedAt?: (sessionId: string) => number | null;
    history?: ReturnType<typeof openHistorySessions>;
  } = {},
): EvidenceSources {
  const platform = opts.platform ?? PLATFORM;
  const home = opts.home ?? sb.home;
  const seorakDir = opts.seorakDir ?? sb.seorak;
  const registeredCheckouts = opts.registeredCheckouts ?? [];
  const guard = createPrivacyGuard({ platform, home });
  const darwinSync = platform === "darwin" ? createDarwinAdapter({ home }) : null;
  const resolve = (p: string) => guard.resolve(p);
  const learned = learnedTempPatternsFrom(store.readState("learnedTempPatterns"));
  const repos = registeredCheckouts.map((c) => ({ repoLabel: c.split("/").pop() ?? "" }));
  return {
    adapter: {
      isPrivacyProtected: (p) => guard.isProtected(p),
      syncState: (p) => (darwinSync !== null ? darwinSync.syncState(p) : Promise.resolve({ synced: false })),
    },
    context: {
      platform,
      home,
      seorakDir,
      registeredCheckouts,
      resolved: {
        home: resolve(home),
        seorakDir: resolve(seorakDir),
        registeredCheckouts: registeredCheckouts.flatMap((c) => resolve(c) ?? []),
      },
      tempPatterns: tempPatterns({ repos, learnedTempPatterns: learned }),
      foldsCase: createCaseLookup({ platform, isPrivacyProtected: (p) => guard.isProtected(p) }),
      pruneResolves: pruneResolver(home, UID, opts.pruneBinaries ?? HOME_BINARIES),
    },
    keep: readKeepList(seorakDir, platform, resolve),
    snapshot: emptySnapshot(),
    endedAt: opts.endedAt ?? (() => null),
    now: () => NOW.getTime(),
    git: createGitEvidenceSources({ registeredCheckouts, guard, cache: null }),
    membersOwnerChecked: true,
    uid: UID,
    owners: { home, projectNames: [], history: opts.history ?? null, hosts: { live: new Set(), bound: new Set() } },
  };
}

/** Store a row, classify it with the REAL classifier, and queue its offered action via queueResourceActionRequest (no runnerReady!). */
async function storeClassifyAndQueue(
  record: ResourceRecord,
  opts: {
    platform?: "darwin" | "linux";
    home?: string;
    seorakDir?: string;
    registeredCheckouts?: readonly string[];
    pruneBinaries?: typeof HOME_BINARIES;
    learnedTempPatterns?: readonly string[];
    endedAt?: (sessionId: string) => number | null;
    members?: readonly string[];
    source?: "http" | "terminal";
    overrideFix?: ResourceRecord["fix"];
  } = {},
) {
  const opened = openResourceStore({ directory: sb.seorak });
  if (!opened.ok) throw new Error(opened.reason);
  let stored: ResourceRecord;
  try {
    opened.store.writeState("pass", { completedAt: NOW.toISOString() }, NOW.toISOString());
    if (opts.learnedTempPatterns !== undefined) {
      opened.store.writeState("learnedTempPatterns", [...opts.learnedTempPatterns], NOW.toISOString());
    }
    opened.store.upsertResource(record);
    if (opts.members !== undefined && record.location.type === "group") {
      const root = record.location.root;
      opened.store.recordTempMembers(
        root,
        opts.members.map((name) => ({
          name,
          groupId: record.resourceId,
          other: false,
          inode: lstatSync(join(root, name)).ino,
          bornMs: NOW.getTime() - 4 * DAY_MS,
          topMtimeMs: NOW.getTime() - 3 * DAY_MS,
        })),
        NOW.getTime(),
      );
      for (const name of opts.members) {
        opened.store.storeTempMemberMeasure(
          root,
          name,
          { privateBytes: 64, apparentBytes: 64, newestMs: NOW.getTime() - 3 * DAY_MS, flags: 0 },
          NOW.getTime(),
        );
      }
    }
    const history = openHistorySessions(sb.seorak);
    let classified;
    try {
      const sources = sandboxSources(opened.store, { ...opts, history });
      classified =
        record.location.type === "group"
          ? classifyGroupRecord(record, sources, opened.store).result
          : (await classifyResourceNow(opened.store, record.resourceId, sources))!;
    } finally {
      history?.close();
    }
    stored = {
      ...record,
      classification: {
        state: classified.state,
        reasons: classified.reasons,
        checkedAt: classified.checkedAt,
        fingerprint: classified.fingerprint,
      },
      fix: opts.overrideFix !== undefined ? opts.overrideFix : classified.fix,
      prevent: classified.prevent,
      ...(record.location.type === "group"
        ? {
            group: {
              members: opts.members?.length ?? 0,
              measuredMembers: opts.members?.length ?? 0,
              eligible: opts.members?.length ?? 0,
              eligibleBytes: (opts.members?.length ?? 0) * 64,
            },
          }
        : {}),
    };
    opened.store.upsertResource(stored);
  } finally {
    opened.store.close();
  }

  expect(stored.fix).not.toBeNull();
  const salt = readOrCreateSalt(sb.seorak);
  const owed = stored.classification.state === "needs_review" ? (stored.classification.reasons as ResourceNeedsReviewReason[]) : [];
  const queued = queueResourceActionRequest(
    {
      action: stored.fix!,
      resourceRef: resourceRefFor(salt, stored.resourceId),
      fingerprint: servedResourceFingerprintFor(salt, stored.classification.fingerprint),
      acknowledged: owed,
    },
    { directory: sb.seorak, now: NOW, source: opts.source ?? "http" },
  );
  return { stored, queued };
}

function runDefault(overrides: Omit<ReclaimRunOptions, "classifier"> = {}): Promise<ReclaimRunResult> {
  return runReclaim({
    directory: sb.seorak,
    home: sb.home,
    tempRoot: sb.tmp,
    configuredRoots: [sb.tmp],
    registeredCheckouts: [],
    platform: PLATFORM,
    env: {},
    now: () => NOW,
    snapshot: async () => emptySnapshot(),
    processTable: async () => [],
    trashTool: null,
    pruneBinaries: HOME_BINARIES,
    ...overrides,
  });
}

function makeTempMember(name: string, extraFile?: string): string {
  const path = join(sb.tmp, name);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(path, "out.log"), "x".repeat(64));
  if (extraFile !== undefined) {
    mkdirSync(dirname(join(path, extraFile)), { recursive: true, mode: 0o700 });
    writeFileSync(join(path, extraFile), "secret");
  }
  age(path, 3 * DAY_MS);
  return path;
}

function tempGroupRecord(pattern: string): ResourceRecord {
  const location = { type: "group" as const, root: sb.tmp, pattern };
  return sampleGroupRecord(pattern, {
    resourceId: resourceIdFor("temp_dir", location),
    location,
    root: sb.tmp,
    device: lstatSync(sb.tmp).dev,
  });
}

describe("Item 8: default real classifier (classifyResourceNow) end-to-end", () => {
  it("cleans temp groups matching seed, learned, and registered repo patterns with classifier omitted, and leaves .ssh members untouched", async () => {
    const { repo } = makeRepo("myrepo");
    const seedMember = makeTempMember("live-git-a");
    const sshMember = makeTempMember("live-git-ssh", ".ssh/deploy_prod");
    const learnedMember = makeTempMember("customrun-1");
    const repoMember = makeTempMember("myrepo-tmp-1");

    const qSeed = await storeClassifyAndQueue(tempGroupRecord("live-*"), { members: ["live-git-a", "live-git-ssh"] });
    const qLearned = await storeClassifyAndQueue(tempGroupRecord("customrun-*"), {
      members: ["customrun-1"],
      learnedTempPatterns: ["customrun-*"],
    });
    const qRepo = await storeClassifyAndQueue(tempGroupRecord("myrepo-*"), {
      members: ["myrepo-tmp-1"],
      registeredCheckouts: [repo],
    });

    const result = await runDefault({ registeredCheckouts: [repo] });
    expect(result.error).toBeNull();
    expect(result.requests).toHaveLength(3);
    const byRef = new Map(result.requests.map((r) => [r.requestRef, r]));
    expect(byRef.get(qSeed.queued.requestRef)).toMatchObject({ outcome: "done", removed: 1, skipped: { holds_credentials: 1 } });
    expect(byRef.get(qLearned.queued.requestRef)).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(byRef.get(qRepo.queued.requestRef)).toMatchObject({ outcome: "done", removed: 1, skipped: {} });
    expect(existsSync(seedMember)).toBe(false);
    expect(existsSync(sshMember)).toBe(true);
    expect(existsSync(learnedMember)).toBe(false);
    expect(existsSync(repoMember)).toBe(false);
  });

  it("refuses a temp group when fresh snapshot shows a member in use or uid is unknown (-1)", async () => {
    const member = makeTempMember("live-git-busy");
    await storeClassifyAndQueue(tempGroupRecord("live-*"), { members: ["live-git-busy"] });

    // 1. uid = -1 (in dryRun before any live run writes remainders.jsonl) -> membersOwnerChecked is false -> real classifier marks unverified -> skipped.
    const noUid = await runDefault({ uid: -1, dryRun: true });
    expect(noUid.error).toBeNull();
    expect(noUid.requests[0]).toMatchObject({ outcome: "skipped", removed: 0 });
    expect(["stale_fingerprint", "state_changed"]).toContain(noUid.requests[0]!.reason);
    expect(existsSync(member)).toBe(true);

    // 2. Fresh snapshot places a process inside the member -> real classifier turns it uneligible/needs_review -> skipped.
    const busySnap: ProcessSnapshot = {
      takenAtMs: NOW.getTime(),
      processes: [{ pid: 9999, ppid: 1, uid: UID, command: "node", rssBytes: 1024, startedAtMs: NOW.getTime() - 1_000, shell: false, stdioMcpServer: false }],
      cwd: new Map([[9999, member]]),
      text: new Map(),
      open: new Map(),
    };
    const busyResult = await runDefault({ snapshot: async () => busySnap });
    expect(busyResult.error).toBeNull();
    expect(busyResult.requests[0]).toMatchObject({ outcome: "skipped", removed: 0 });
    expect(["stale_fingerprint", "state_changed"]).toContain(busyResult.requests[0]!.reason);
    expect(existsSync(member)).toBe(true);
  });

  it("refreshes host facts BEFORE classifyResourceNow on raised runs, checks wall before temp-group snapshot (L8 F2b), skips extra read at item_limit (L8 F2a), and ignores NaN clock (L8 F3)", async () => {
    // Prepare history with a session whose host starts at t = 60s.
    const hostPid = 44444;
    const hostStartedAtMs = NOW.getTime() - 60_000;
    openLocalHistory(sb.seorak).close();
    appendLocalEvents([sessionEvent("sess-group-owner", "session.start", NOW.getTime() - 2 * DAY_MS)], sb.seorak, NOW.getTime());
    recordLocalSessionPid({ sessionId: "sess-group-owner", pid: hostPid, startedAtMs: hostStartedAtMs, source: "hook" }, { directory: sb.seorak, nowMs: NOW.getTime(), replaceExisting: true });

    const member1 = makeTempMember("live-git-m1");
    const member2 = makeTempMember("live-git-m2");
    const rec = {
      ...tempGroupRecord("live-*"),
      owner: { sessionId: "sess-group-owner", agent: "claude-code", attribution: "recorded" as const, state: "ended" as const, command: null },
    };
    await storeClassifyAndQueue(rec, { members: ["live-git-m1", "live-git-m2"] });

    // Raised run: at t = 0 initial table is empty; before classifyResourceNow clock jumps to 60_000 and host appears!
    let nowTick = 0;
    let tableReads = 0;
    const liveHostRow: ProcessRecord = { pid: hostPid, ppid: 1, uid: UID, command: "claude", rssBytes: 1024, startedAtMs: hostStartedAtMs, shell: false, stdioMcpServer: false };
    const raised = await runDefault({
      interactive: true,
      raise: { wallMs: 120_000 },
      clock: () => {
        const val = nowTick;
        if (nowTick === 0) nowTick = 60_000;
        return val;
      },
      processTable: async () => {
        tableReads += 1;
        return tableReads === 1 ? [] : [liveHostRow];
      },
    });
    expect(tableReads).toBe(2);
    expect(raised.requests[0]).toMatchObject({ outcome: "skipped", removed: 0 });
    expect(["stale_fingerprint", "state_changed"]).toContain(raised.requests[0]!.reason);
    expect(existsSync(member1)).toBe(true);
    expect(existsSync(member2)).toBe(true);

    // L8 F2b: when classifyResourceNow's snapshot reaches exact max.wallMs boundary, temp group takes NO second snapshot.
    await storeClassifyAndQueue(tempGroupRecord("live-*"), { members: ["live-git-m1", "live-git-m2"] });
    let snapCount = 0;
    let wallClock = 0;
    const wallStopped = await runDefault({
      max: { wallMs: 5_000 },
      clock: () => wallClock,
      snapshot: async () => {
        snapCount += 1;
        wallClock = 5_000;
        return emptySnapshot();
      },
    });
    expect(snapCount).toBe(1);
    expect(wallStopped.requests[0]).toMatchObject({ outcome: "bounded", reason: "time_limit", removed: 0, left: 2 });
    expect(existsSync(member1)).toBe(true);

    // L8 F2a + F3: item_limit = 1 with 2 members past 60s does NOT trigger extra processTable read, and NaN clock triggers 0 spurious reads.
    await storeClassifyAndQueue(tempGroupRecord("live-*"), { members: ["live-git-m1", "live-git-m2"] });
    let f2aReads = 0;
    let f2aClockCalls = 0;
    const f2a = await runDefault({
      interactive: true,
      raise: { wallMs: 120_000 },
      max: { items: 1 },
      clock: () => {
        f2aClockCalls += 1;
        // Call 3 is pre-classify freshHostFacts -> NaN exercises F3; once member1 and its set-aside folder are gone, 65s exercises F2a.
        if (f2aClockCalls === 3) return Number.NaN;
        return readdirSync(sb.tmp).length === 1 ? 65_000 : 0;
      },
      processTable: async () => {
        f2aReads += 1;
        return [];
      },
    });
    expect(f2a.requests[0]).toMatchObject({ outcome: "bounded", reason: "item_limit", removed: 1, left: 1 });
    expect(f2aReads).toBe(1);
  });

  it("cleans catalog cache, git-ignored build_output, and lockfile-backed dependencies (using endedAt from history), refusing when fresh git or lockfile changes", async () => {
    // 1. Catalog cache (~/.cargo/registry/src, S6)
    const cargoCache = join(sb.home, ".cargo", "registry", "src");
    mkdirSync(cargoCache, { recursive: true, mode: 0o700 });
    writeFileSync(join(cargoCache, "crate.rs"), "w".repeat(64));
    age(cargoCache, 4 * DAY_MS);
    const cargoStats = lstatSync(cargoCache);
    const cargoRecord = sampleRecord({
      resourceId: resourceIdFor("cache", { type: "path", path: cargoCache }),
      kind: "cache",
      tool: "cargo",
      scope: "machine",
      repoId: null,
      location: { type: "path", path: cargoCache },
      root: cargoCache,
      device: cargoStats.dev,
      inode: cargoStats.ino,
      ruleId: "S6",
      pattern: "~/.cargo/registry/src",
      bytes: { ...currentBytes(cargoStats, NOW.getTime()), private: 64 },
      facts: { measure: { git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 } },
    });
    await storeClassifyAndQueue(cargoRecord);
    const cargoRun = await runDefault();
    expect(cargoRun.requests[0]!.skipped).toEqual({});
    expect(cargoRun.requests[0]).toMatchObject({ outcome: "done", reason: null, removed: 1 });
    expect(existsSync(cargoCache)).toBe(false);

    // 2. build_output (dist/ git-ignored) + mutation removing .gitignore
    const { repo } = makeRepo("app");
    writeFileSync(join(repo, ".gitignore"), "dist/\nnode_modules/\n");
    writeFileSync(join(repo, "package-lock.json"), "{}\n");
    git(repo, "add", ".gitignore", "package-lock.json");
    git(repo, "commit", "-q", "-m", "ignore and lockfile");

    const dist = join(repo, "dist");
    mkdirSync(dist, { mode: 0o700 });
    writeFileSync(join(dist, "bundle.js"), "console.log(1)\n");
    age(dist, 4 * DAY_MS);
    const distStats = lstatSync(dist);
    const distRecord = sampleRecord({
      resourceId: resourceIdFor("build_output", { type: "path", path: dist }),
      kind: "build_output",
      tool: "unknown",
      scope: "project",
      repoId: "repo-app",
      location: { type: "path", path: dist },
      root: repo,
      device: distStats.dev,
      inode: distStats.ino,
      ruleId: null,
      pattern: null,
      bytes: { ...currentBytes(distStats, NOW.getTime()), private: 64 },
      facts: { measure: { git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 } },
    });
    await storeClassifyAndQueue(distRecord, { registeredCheckouts: [repo] });
    // Un-ignore dist/ after queueing -> real classifier sees dirty, refuses without removing!
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    const dirtyDistRun = await runDefault({ registeredCheckouts: [repo], git: "/usr/bin/git" });
    expect(dirtyDistRun.requests[0]).toMatchObject({ outcome: "skipped", removed: 0 });
    expect(existsSync(dist)).toBe(true);

    // Re-ignore dist/ and re-queue -> a bogus custom `git` path fails git evidence closed (kills run.git forwarding mutant), while real `/usr/bin/git` proves rebuilds_from_source and removes!
    writeFileSync(join(repo, ".gitignore"), "dist/\nnode_modules/\n");
    await storeClassifyAndQueue(distRecord, { registeredCheckouts: [repo] });
    const badGitRun = await runDefault({ registeredCheckouts: [repo], git: join(sb.root, "no-such-git") });
    expect(badGitRun.requests[0]).toMatchObject({ outcome: "skipped", removed: 0 });
    expect(existsSync(dist)).toBe(true);

    await storeClassifyAndQueue(distRecord, { registeredCheckouts: [repo] });
    const cleanDistRun = await runDefault({ registeredCheckouts: [repo], git: "/usr/bin/git" });
    expect(cleanDistRun.requests[0]).toMatchObject({ outcome: "done", removed: 1 });
    expect(existsSync(dist)).toBe(false);

    // 3. dependencies (node_modules/) owned by an ENDED session in history.sqlite -> exercises endedAt!
    const endedAtMs = NOW.getTime() - 2 * DAY_MS;
    openLocalHistory(sb.seorak).close();
    appendLocalEvents(
      [sessionEvent("sess-deps-ended", "session.start", endedAtMs - 60_000), sessionEvent("sess-deps-ended", "session.end", endedAtMs)],
      sb.seorak,
      NOW.getTime(),
    );
    const nm = join(repo, "node_modules");
    mkdirSync(join(nm, "pkg"), { recursive: true, mode: 0o700 });
    writeFileSync(join(nm, "pkg", "index.js"), "export default 1;\n");
    // Aged 4 days (past 3-day unowned quiet window for verifyPathItem); because owner.state === "ended", classifyResourceNow STILL requires endedAt from history.sqlite!
    age(nm, 4 * DAY_MS);
    const nmStats = lstatSync(nm);
    const nmRecord = sampleRecord({
      resourceId: resourceIdFor("dependencies", { type: "path", path: nm }),
      kind: "dependencies",
      tool: "npm",
      scope: "project",
      repoId: "repo-app",
      location: { type: "path", path: nm },
      root: repo,
      device: nmStats.dev,
      inode: nmStats.ino,
      ruleId: null,
      pattern: null,
      owner: { sessionId: "sess-deps-ended", agent: "claude-code", attribution: "recorded", state: "ended", command: null },
      bytes: { ...currentBytes(nmStats, NOW.getTime()), private: 64 },
      facts: { measure: { git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 } },
    });
    await storeClassifyAndQueue(nmRecord, {
      registeredCheckouts: [repo],
      endedAt: (id) => (id === "sess-deps-ended" ? endedAtMs : null),
    });
    const depsRun = await runDefault({ registeredCheckouts: [repo], git: "/usr/bin/git" });
    expect(depsRun.requests[0]).toMatchObject({ outcome: "done", removed: 1 });
    expect(existsSync(nm)).toBe(false);
  });

  it("wires A2 F9 pruneResolves in default classifier: trusted uv prunes, untrusted 0775 uv refuses not_offered without spawning", async () => {
    const uvCache = join(sb.home, ".cache", "uv");
    mkdirSync(join(uvCache, "archive-v0"), { recursive: true, mode: 0o700 });
    writeFileSync(join(uvCache, "stale.bin"), "x".repeat(64));
    writeFileSync(join(uvCache, "archive-v0", "kept.bin"), "y".repeat(64));
    age(uvCache, 4 * DAY_MS);
    const uvStats = lstatSync(uvCache);
    const uvRecord = sampleRecord({
      resourceId: resourceIdFor("cache", { type: "path", path: uvCache }),
      kind: "cache",
      tool: "uv",
      scope: "machine",
      repoId: null,
      location: { type: "path", path: uvCache },
      root: uvCache,
      device: uvStats.dev,
      inode: uvStats.ino,
      ruleId: "S6",
      pattern: "~/.cache/uv",
      bytes: { ...currentBytes(uvStats, NOW.getTime()), private: 1_000 },
      facts: { measure: { git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 } },
    });

    // 1. Trusted fake uv -> classifyResourceNow sets pruneResolves=true -> offers clean -> runs fake uv prune.
    const { file: uvBin, argsLog } = fakeUvBinary(0o755);
    await storeClassifyAndQueue(uvRecord, { pruneBinaries: HOME_BINARIES });
    const pruned = await runDefault({ pruneBinaries: HOME_BINARIES });
    expect(pruned.requests[0]).toMatchObject({ outcome: "done", pruned: 1 });
    expect(existsSync(join(uvCache, "stale.bin"))).toBe(false);
    expect(existsSync(join(uvCache, "archive-v0", "kept.bin"))).toBe(true);
    expect(readFileSync(argsLog, "utf8")).toContain(uvCache);

    // 2. Loosen fake uv to 0775 (like stock Homebrew) after queueing -> A2 F9 pruneResolves=false -> refuses not_offered, zero spawn!
    writeFileSync(join(uvCache, "stale.bin"), "x".repeat(64));
    age(uvCache, 4 * DAY_MS);
    rmSync(argsLog, { force: true });
    const uvRecord2 = {
      ...uvRecord,
      bytes: { ...currentBytes(lstatSync(uvCache), NOW.getTime()), private: 1_000 },
    };
    await storeClassifyAndQueue(uvRecord2, { pruneBinaries: HOME_BINARIES });
    chmodSync(uvBin, 0o775);
    const refused = await runDefault({ pruneBinaries: HOME_BINARIES });
    expect(refused.requests[0]).toMatchObject({ outcome: "skipped", reason: "not_offered", pruned: 0 });
    expect(existsSync(argsLog)).toBe(false);
    expect(existsSync(join(uvCache, "stale.bin"))).toBe(true);
  });

  onDarwin("trashes acknowledged needs_review dependencies on macOS and refuses synced CloudStorage items via real syncState", async () => {
    const { repo } = makeRepo("trash-app");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "ignore nm");
    // No lockfile -> needs_review with not_reproducible -> offers trash!
    const nm = join(repo, "node_modules");
    mkdirSync(join(nm, "pkg"), { recursive: true, mode: 0o700 });
    writeFileSync(join(nm, "pkg", "index.js"), "1\n");
    age(nm, 4 * DAY_MS);
    const nmStats = lstatSync(nm);
    const nmRecord = sampleRecord({
      resourceId: resourceIdFor("dependencies", { type: "path", path: nm }),
      kind: "dependencies",
      tool: "npm",
      scope: "project",
      repoId: "repo-trash",
      location: { type: "path", path: nm },
      root: repo,
      device: nmStats.dev,
      inode: nmStats.ino,
      ruleId: null,
      pattern: null,
      bytes: { ...currentBytes(nmStats, NOW.getTime()), private: 64 },
      facts: { measure: { git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 } },
    });
    const trash = fakeTrashTool();
    await storeClassifyAndQueue(nmRecord, { platform: "darwin", registeredCheckouts: [repo] });
    const trashed = await runDefault({
      platform: "darwin",
      registeredCheckouts: [repo],
      trashTool: { file: trash.file, ownerUid: trash.ownerUid },
      io: sandboxIo(),
      git: "/usr/bin/git",
    });
    expect(trashed.requests[0]!.skipped).toEqual({});
    expect(trashed.requests[0]).toMatchObject({ outcome: "done", reason: null, trashed: 1 });
    expect(existsSync(nm)).toBe(false);
    expect(readdirSync(trash.movedDir)).toContain("node_modules");

    // Item under ~/Library/CloudStorage -> darwin syncState reports synced:true -> trash withheld -> never trashed!
    const cloudRepo = join(sb.home, "Library", "CloudStorage", "Drive", "proj");
    mkdirSync(cloudRepo, { recursive: true, mode: 0o755 });
    git(cloudRepo, "init", "-q", "-b", "main");
    writeFileSync(join(cloudRepo, ".gitignore"), "node_modules/\n");
    git(cloudRepo, "add", ".gitignore");
    git(cloudRepo, "commit", "-q", "-m", "init");
    const cloudNm = join(cloudRepo, "node_modules");
    mkdirSync(join(cloudNm, "pkg"), { recursive: true, mode: 0o700 });
    writeFileSync(join(cloudNm, "pkg", "index.js"), "1\n");
    age(cloudNm, 4 * DAY_MS);
    const cloudStats = lstatSync(cloudNm);
    const cloudRecord = sampleRecord({
      resourceId: resourceIdFor("dependencies", { type: "path", path: cloudNm }),
      kind: "dependencies",
      tool: "npm",
      scope: "project",
      repoId: "repo-cloud",
      location: { type: "path", path: cloudNm },
      root: cloudRepo,
      device: cloudStats.dev,
      inode: cloudStats.ino,
      ruleId: null,
      pattern: null,
      bytes: { ...currentBytes(cloudStats, NOW.getTime()), private: 64 },
      facts: { measure: { git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 } },
    });
    // Store row with the REAL unsynced fingerprint (computed as if syncState were false), then let the runner's real darwin syncState catch CloudStorage!
    const opened = openResourceStore({ directory: sb.seorak });
    if (!opened.ok) throw new Error(opened.reason);
    let fakeUnsynced: ResourceRecord;
    try {
      opened.store.upsertResource(cloudRecord);
      const unsyncedSources = sandboxSources(opened.store, { platform: "darwin", registeredCheckouts: [cloudRepo] });
      const unsyncedClassified = (await classifyResourceNow(opened.store, cloudRecord.resourceId, {
        ...unsyncedSources,
        adapter: { ...unsyncedSources.adapter, syncState: async () => ({ synced: false }) },
      }))!;
      expect(unsyncedClassified.fix).toBe("trash");
      fakeUnsynced = {
        ...cloudRecord,
        classification: {
          state: unsyncedClassified.state,
          reasons: unsyncedClassified.reasons,
          checkedAt: unsyncedClassified.checkedAt,
          fingerprint: unsyncedClassified.fingerprint,
        },
        fix: unsyncedClassified.fix,
        prevent: unsyncedClassified.prevent,
      };
      opened.store.upsertResource(fakeUnsynced);
    } finally {
      opened.store.close();
    }
    expect(fakeUnsynced.fix).toBe("trash");
    const salt = readOrCreateSalt(sb.seorak);
    queueResourceActionRequest(
      {
        action: "trash",
        resourceRef: resourceRefFor(salt, fakeUnsynced.resourceId),
        fingerprint: servedResourceFingerprintFor(salt, fakeUnsynced.classification.fingerprint),
        acknowledged: fakeUnsynced.classification.reasons as ResourceNeedsReviewReason[],
      },
      { directory: sb.seorak, now: NOW, source: "http" },
    );
    const cloudRun = await runDefault({
      platform: "darwin",
      registeredCheckouts: [cloudRepo],
      trashTool: { file: trash.file, ownerUid: trash.ownerUid },
      io: sandboxIo(),
      git: "/usr/bin/git",
    });
    expect(cloudRun.requests[0]).toMatchObject({ outcome: "skipped", trashed: 0 });
    expect(existsSync(cloudNm)).toBe(true);
  });

  onDarwin("clears stale git locks (clear_lock) and removes clean linked worktrees (remove_worktree) via default real classifier, refusing dirty ones", async () => {
    const { repo } = makeRepo("wt-app", { bareRemote: true });

    // 1. Linked worktree with stale index.lock -> clear_lock
    const lockedWt = join(sb.home, "dev", "wt-locked");
    git(repo, "worktree", "add", "-q", "-b", "feat-lock", lockedWt);
    git(lockedWt, "push", "-q", "-u", "origin", "feat-lock");
    const lockedGitDir = execFileSync("/usr/bin/git", ["-C", lockedWt, "rev-parse", "--git-dir"], { env: gitEnv(), encoding: "utf8" }).trim();
    const lockFile = join(lockedGitDir, "index.lock");
    writeFileSync(lockFile, "");
    age(lockFile, STALE_LOCK_AGE_MS + 60_000);
    age(lockedWt, 4 * DAY_MS);
    const lockStats = lstatSync(lockedWt);
    const lockedRecord = sampleRecord({
      resourceId: resourceIdFor("worktree", { type: "path", path: lockedWt }),
      kind: "worktree",
      tool: "git",
      scope: "project",
      repoId: "repo-wt",
      location: { type: "path", path: lockedWt },
      root: lockedWt,
      device: lockStats.dev,
      inode: lockStats.ino,
      bytes: { ...currentBytes(lockStats, NOW.getTime()), private: 64 },
      facts: { measure: { git: { atRoot: true, below: 0, bare: 0 }, credentialNames: 0 } },
    });
    await storeClassifyAndQueue(lockedRecord, { platform: "darwin", registeredCheckouts: [repo] });
    const cleared = await runDefault({ platform: "darwin", registeredCheckouts: [repo], git: "/usr/bin/git" });
    expect(cleared.requests[0]!.skipped).toEqual({});
    expect(cleared.requests[0]).toMatchObject({ outcome: "done", removed: 1 });
    expect(existsSync(lockFile)).toBe(false);

    // 2. Clean pushed linked worktree -> remove_worktree
    const cleanWt = join(sb.home, "dev", "wt-clean");
    git(repo, "worktree", "add", "-q", "-b", "feat-clean", cleanWt);
    git(cleanWt, "push", "-q", "-u", "origin", "feat-clean");
    age(cleanWt, 4 * DAY_MS);
    const cleanStats = lstatSync(cleanWt);
    const cleanRecord = sampleRecord({
      resourceId: resourceIdFor("worktree", { type: "path", path: cleanWt }),
      kind: "worktree",
      tool: "git",
      scope: "project",
      repoId: "repo-wt",
      location: { type: "path", path: cleanWt },
      root: cleanWt,
      device: cleanStats.dev,
      inode: cleanStats.ino,
      bytes: { ...currentBytes(cleanStats, NOW.getTime()), private: 64 },
      facts: { measure: { git: { atRoot: true, below: 0, bare: 0 }, credentialNames: 0 } },
    });
    await storeClassifyAndQueue(cleanRecord, { platform: "darwin", registeredCheckouts: [repo] });
    // Dirty it after queueing -> real classifier asks git fresh -> refuses, worktree stays!
    writeFileSync(join(cleanWt, "uncommitted.txt"), "keep me\n");
    const dirtyWtRun = await runDefault({ platform: "darwin", registeredCheckouts: [repo], git: "/usr/bin/git" });
    expect(dirtyWtRun.requests[0]).toMatchObject({ outcome: "skipped", removed: 0 });
    expect(existsSync(cleanWt)).toBe(true);

    // Clean it again and re-queue -> real classifier proves recreatable_worktree -> removes worktree!
    rmSync(join(cleanWt, "uncommitted.txt"));
    age(cleanWt, 4 * DAY_MS);
    const cleanRecord2 = {
      ...cleanRecord,
      bytes: { ...currentBytes(lstatSync(cleanWt), NOW.getTime()), private: 64 },
    };
    await storeClassifyAndQueue(cleanRecord2, { platform: "darwin", registeredCheckouts: [repo] });
    const removedWt = await runDefault({ platform: "darwin", registeredCheckouts: [repo], git: "/usr/bin/git" });
    expect(removedWt.requests[0]).toMatchObject({ outcome: "done", removed: 1 });
    expect(existsSync(cleanWt)).toBe(false);
  });

  it("refuses stored live owner before classifyResourceNow (0 snapshots) and supports dryRun with zero writes", async () => {
    const member = makeTempMember("live-git-dry");
    await storeClassifyAndQueue(tempGroupRecord("live-*"), { members: ["live-git-dry"] });

    // dryRun with default real classifier reports wouldAct and writes no audit.
    const dry = await runDefault({ dryRun: true });
    expect(dry.error).toBeNull();
    expect(dry.requests[0]).toMatchObject({ outcome: "done", removed: 0, wouldAct: { items: 1 } });
    expect(existsSync(member)).toBe(true);
    expect(existsSync(actionAuditPath(sb.seorak))).toBe(false);

    // Flip stored owner to live -> refused owner_live BEFORE classifyResourceNow runs (0 snapshot calls!).
    const opened = openResourceStore({ directory: sb.seorak });
    if (!opened.ok) throw new Error(opened.reason);
    const id = resourceIdFor("temp_dir", { type: "group", root: sb.tmp, pattern: "live-*" });
    const existing = opened.store.getResource(id)!;
    opened.store.upsertResource({
      ...existing,
      owner: { sessionId: "s-live", agent: "claude-code", attribution: "recorded", state: "live", command: null },
    });
    opened.store.close();

    let snapshots = 0;
    const liveRun = await runDefault({
      snapshot: async () => {
        snapshots += 1;
        return emptySnapshot();
      },
    });
    expect(snapshots).toBe(0);
    expect(liveRun.requests[0]).toMatchObject({ outcome: "skipped", reason: "owner_live", removed: 0 });
    expect(existsSync(member)).toBe(true);
  });

  it("wires resolved.registeredCheckouts, privacyGuard.isProtected, and skips temp-group page snapshot when max.items is 0", async () => {
    // 1. Symlinked registeredCheckout pointing at cargoCache -> resolved.registeredCheckouts protects it at classify time.
    const cargoCache = join(sb.home, ".cargo", "registry", "src");
    mkdirSync(cargoCache, { recursive: true, mode: 0o700 });
    writeFileSync(join(cargoCache, "crate.rs"), "w".repeat(64));
    age(cargoCache, 4 * DAY_MS);
    const cargoStats = lstatSync(cargoCache);
    const cargoRecord = sampleRecord({
      resourceId: resourceIdFor("cache", { type: "path", path: cargoCache }),
      kind: "cache",
      tool: "cargo",
      scope: "machine",
      repoId: null,
      location: { type: "path", path: cargoCache },
      root: cargoCache,
      device: cargoStats.dev,
      inode: cargoStats.ino,
      ruleId: "S6",
      pattern: "~/.cargo/registry/src",
      bytes: { ...currentBytes(cargoStats, NOW.getTime()), private: 64 },
      facts: { measure: { git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 } },
    });
    const symlinkCheckout = join(sb.root, "checkout-link");
    symlinkSync(cargoCache, symlinkCheckout);

    await storeClassifyAndQueue(cargoRecord);
    const protectedRun = await runDefault({ registeredCheckouts: [symlinkCheckout] });
    expect(protectedRun.requests[0]).toMatchObject({ outcome: "skipped", reason: "protected", removed: 0 });
    expect(existsSync(cargoCache)).toBe(true);

    // 2. Custom privacyGuard refusing cargoCache (while unsynced!) -> adapter.isPrivacyProtected refuses at classify time.
    await storeClassifyAndQueue(cargoRecord);
    const baseGuard = createPrivacyGuard({ platform: PLATFORM, home: sb.home });
    const blockingGuard = {
      ...baseGuard,
      isProtected: (p: string) => p === cargoCache || baseGuard.isProtected(p),
      resolve: (p: string) => (p === cargoCache ? null : baseGuard.resolve(p)),
    };
    const privRun = await runDefault({ privacyGuard: blockingGuard });
    expect(privRun.requests[0]).toMatchObject({ outcome: "skipped", removed: 0 });
    expect(existsSync(cargoCache)).toBe(true);

    // 3. max.items = 0 on a temp group takes only classifyDefault's snapshot, never a page snapshot.
    const member = makeTempMember("live-git-zero");
    await storeClassifyAndQueue(tempGroupRecord("live-*"), { members: ["live-git-zero"] });
    let snapCount = 0;
    const zeroItems = await runDefault({
      max: { items: 0 },
      snapshot: async () => {
        snapCount += 1;
        return emptySnapshot();
      },
    });
    expect(snapCount).toBe(1);
    expect(zeroItems.requests[0]).toMatchObject({ outcome: "bounded", reason: "item_limit", removed: 0, left: 1 });
    expect(existsSync(member)).toBe(true);
  });

  it("F1: fails closed when classifyDefault snapshot rejects, retiring request 1 cleanly and running request 2 (temp group and path row)", async () => {
    // 1. Temp groups: request 1's classify snapshot rejects; request 1 closes cleanly in audit, taken/ is empty, request 2 succeeds.
    const m1 = makeTempMember("live-f1-a");
    const m2 = makeTempMember("pytest-f1-b");
    const q1 = await storeClassifyAndQueue(tempGroupRecord("live-*"), { members: ["live-f1-a"] });
    const q2 = await storeClassifyAndQueue(tempGroupRecord("pytest-*"), { members: ["pytest-f1-b"] });
    const sortedRefs = [q1.queued.requestRef, q2.queued.requestRef].sort();
    const firstRef = sortedRefs[0]!;
    const secondRef = sortedRefs[1]!;
    const firstMember = firstRef === q1.queued.requestRef ? m1 : m2;
    const secondMember = secondRef === q1.queued.requestRef ? m1 : m2;

    let groupCalls = 0;
    const groupRun = await runDefault({
      snapshot: async () => {
        groupCalls += 1;
        if (groupCalls === 1) throw new Error("snapshot boom");
        return emptySnapshot();
      },
    });
    expect(groupRun.error).toBeNull();
    expect(groupRun.requests).toHaveLength(2);
    const groupByRef = new Map(groupRun.requests.map((r) => [r.requestRef, r]));
    expect(groupByRef.get(firstRef)).toMatchObject({ outcome: "skipped", removed: 0 });
    expect(["stale_fingerprint", "state_changed"]).toContain(groupByRef.get(firstRef)!.reason);
    expect(groupByRef.get(secondRef)).toMatchObject({ outcome: "done", removed: 1 });
    expect(existsSync(firstMember)).toBe(true);
    expect(existsSync(secondMember)).toBe(false);
    expect(readdirSync(actionTakenDirectory(sb.seorak))).toEqual([]);
    const groupAudit = readFileSync(actionAuditPath(sb.seorak), "utf8");
    expect(groupAudit).toContain(firstRef);
    expect(groupAudit).toContain(secondRef);

    // 2. Path row: cargo cache classify snapshot rejects; cargo cache closes cleanly and untouched while sibling temp group succeeds.
    const cargoCache = join(sb.home, ".cargo", "registry", "src");
    mkdirSync(cargoCache, { recursive: true, mode: 0o700 });
    writeFileSync(join(cargoCache, "crate.rs"), "w".repeat(64));
    age(cargoCache, 4 * DAY_MS);
    const cargoStats = lstatSync(cargoCache);
    const cargoRecord = sampleRecord({
      resourceId: resourceIdFor("cache", { type: "path", path: cargoCache }),
      kind: "cache",
      tool: "cargo",
      scope: "machine",
      repoId: null,
      location: { type: "path", path: cargoCache },
      root: cargoCache,
      device: cargoStats.dev,
      inode: cargoStats.ino,
      ruleId: "S6",
      pattern: "~/.cargo/registry/src",
      bytes: { ...currentBytes(cargoStats, NOW.getTime()), private: 64 },
      facts: { measure: { git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 } },
    });
    const m3 = makeTempMember("audit-f1-ok");
    const qPath = await storeClassifyAndQueue(cargoRecord);
    const qOther = await storeClassifyAndQueue(tempGroupRecord("audit-*"), { members: ["audit-f1-ok"] });

    const pathRun = await runDefault({
      snapshot: async (roots) => {
        if (roots.includes(cargoCache)) throw new Error("path snapshot boom");
        return emptySnapshot();
      },
    });
    expect(pathRun.error).toBeNull();
    const pathByRef = new Map(pathRun.requests.map((r) => [r.requestRef, r]));
    expect(pathByRef.get(qPath.queued.requestRef)).toMatchObject({ outcome: "skipped", removed: 0 });
    expect(["stale_fingerprint", "state_changed"]).toContain(pathByRef.get(qPath.queued.requestRef)!.reason);
    expect(pathByRef.get(qOther.queued.requestRef)).toMatchObject({ outcome: "done", removed: 1 });
    expect(existsSync(cargoCache)).toBe(true);
    expect(existsSync(m3)).toBe(false);
    expect(readdirSync(actionTakenDirectory(sb.seorak))).toEqual([]);
  });

  it("F2: ignores non-string repoLabel in repos.json and test-harness tempPatterns, falling back to basename(toplevel)", async () => {
    // Direct unit check on tempPatterns filtering non-string repoLabel values.
    const derived = tempPatterns({
      repos: [{ repoLabel: true as unknown as string }, { repoLabel: 123 as unknown as string }, { repoLabel: "realname" }],
    });
    expect(derived).not.toContain("true-*");
    expect(derived).not.toContain("123-*");
    expect(derived).toContain("realname-*");

    const realRepo = join(sb.home, "dev", "realname");
    mkdirSync(realRepo, { recursive: true, mode: 0o755 });
    writeFileSync(
      join(sb.seorak, "repos.json"),
      JSON.stringify({
        r1: { toplevel: realRepo, repoLabel: true, lastSeenAt: NOW.toISOString() },
        r2: { toplevel: join(sb.home, "dev", "numrepo"), repoLabel: 123, lastSeenAt: NOW.toISOString() },
      }),
    );

    const trueMember = makeTempMember("true-123");
    const realMember = makeTempMember("realname-123");

    // Store a pre-crafted "true-*" group row (as a corrupted scan would) and queue it.
    const trueLoc = { type: "group" as const, root: sb.tmp, pattern: "true-*" };
    const trueId = resourceIdFor("temp_dir", trueLoc);
    const trueFp = groupFingerprint({ ruleId: "S1", root: sb.tmp, pattern: "true-*", state: "safe", reasons: ["unreferenced_temp"] });
    const opened = openResourceStore({ directory: sb.seorak });
    if (!opened.ok) throw new Error(opened.reason);
    try {
      opened.store.writeState("pass", { completedAt: NOW.toISOString() }, NOW.toISOString());
      opened.store.upsertResource(
        sampleGroupRecord("true-*", {
          resourceId: trueId,
          location: trueLoc,
          root: sb.tmp,
          device: lstatSync(sb.tmp).dev,
          classification: { state: "safe", reasons: ["unreferenced_temp"], checkedAt: NOW.toISOString(), fingerprint: trueFp },
          fix: "clean",
          group: { members: 1, measuredMembers: 1, eligible: 1, eligibleBytes: 64 },
        }),
      );
      opened.store.recordTempMembers(
        sb.tmp,
        [{ name: "true-123", groupId: trueId, other: false, inode: lstatSync(trueMember).ino, bornMs: NOW.getTime() - 4 * DAY_MS, topMtimeMs: NOW.getTime() - 3 * DAY_MS }],
        NOW.getTime(),
      );
      opened.store.storeTempMemberMeasure(sb.tmp, "true-123", { privateBytes: 64, apparentBytes: 64, newestMs: NOW.getTime() - 3 * DAY_MS, flags: 0 }, NOW.getTime());
    } finally {
      opened.store.close();
    }
    const salt = readOrCreateSalt(sb.seorak);
    const qTrue = queueResourceActionRequest(
      { action: "clean", resourceRef: resourceRefFor(salt, trueId), fingerprint: servedResourceFingerprintFor(salt, trueFp), acknowledged: [] },
      { directory: sb.seorak, now: NOW, source: "http" },
    );

    // Queue fallback basename(toplevel) pattern "realname-*".
    const qReal = await storeClassifyAndQueue(tempGroupRecord("realname-*"), { members: ["realname-123"], registeredCheckouts: [realRepo] });

    // Omit registeredCheckouts so runReclaim reads sb.seorak/repos.json directly!
    const result = await runReclaim({
      directory: sb.seorak,
      home: sb.home,
      tempRoot: sb.tmp,
      configuredRoots: [sb.tmp],
      platform: PLATFORM,
      env: { SEORAK_DIR: sb.seorak, HOME: sb.home },
      now: () => NOW,
      snapshot: async () => emptySnapshot(),
      processTable: async () => [],
      trashTool: null,
      pruneBinaries: HOME_BINARIES,
    });
    expect(result.error).toBeNull();
    const byRef = new Map(result.requests.map((r) => [r.requestRef, r]));
    expect(byRef.get(qTrue.requestRef)).toMatchObject({ outcome: "skipped", removed: 0 });
    expect(existsSync(trueMember)).toBe(true);
    expect(byRef.get(qReal.queued.requestRef)).toMatchObject({ outcome: "done", removed: 1 });
    expect(existsSync(realMember)).toBe(false);
  });

  it("F3: reads repos.json from options.directory even when process.env.SEORAK_DIR points elsewhere", async () => {
    const regRepo = join(sb.home, "dev", "regonly");
    mkdirSync(regRepo, { recursive: true, mode: 0o755 });
    writeFileSync(
      join(sb.seorak, "repos.json"),
      JSON.stringify({ r1: { toplevel: regRepo, repoLabel: "regonly", lastSeenAt: NOW.toISOString() } }),
    );
    const otherSeorak = join(sb.root, "other-seorak");
    mkdirSync(otherSeorak, { recursive: true, mode: 0o700 });

    const member = makeTempMember("regonly-1");
    await storeClassifyAndQueue(tempGroupRecord("regonly-*"), { members: ["regonly-1"], registeredCheckouts: [regRepo] });

    const prevSeorakDir = process.env.SEORAK_DIR;
    process.env.SEORAK_DIR = otherSeorak;
    try {
      expect(Object.keys(loadRegistry())).toEqual([]);
      expect(loadRegistry(sb.seorak).r1?.repoLabel).toBe("regonly");

      const result = await runReclaim({
        directory: sb.seorak,
        home: sb.home,
        tempRoot: sb.tmp,
        configuredRoots: [sb.tmp],
        platform: PLATFORM,
        env: { SEORAK_DIR: sb.seorak, HOME: sb.home },
        now: () => NOW,
        snapshot: async () => emptySnapshot(),
        processTable: async () => [],
        trashTool: null,
        pruneBinaries: HOME_BINARIES,
      });
      expect(result.error).toBeNull();
      expect(result.requests[0]).toMatchObject({ outcome: "done", removed: 1 });
      expect(existsSync(member)).toBe(false);
    } finally {
      if (prevSeorakDir === undefined) delete process.env.SEORAK_DIR;
      else process.env.SEORAK_DIR = prevSeorakDir;
    }
  });

  onDarwin("F4: darwin syncState catches Library/CloudStorage when options.home is a symlink", async () => {
    const homeLink = join(sb.root, "home-link");
    symlinkSync(sb.home, homeLink);

    const cloudRepo = join(sb.home, "Library", "CloudStorage", "Drive", "proj-sym");
    mkdirSync(cloudRepo, { recursive: true, mode: 0o755 });
    git(cloudRepo, "init", "-q", "-b", "main");
    writeFileSync(join(cloudRepo, ".gitignore"), "node_modules/\n");
    git(cloudRepo, "add", ".gitignore");
    git(cloudRepo, "commit", "-q", "-m", "init");
    const cloudNm = join(cloudRepo, "node_modules");
    mkdirSync(join(cloudNm, "pkg"), { recursive: true, mode: 0o700 });
    writeFileSync(join(cloudNm, "pkg", "index.js"), "1\n");
    age(cloudNm, 4 * DAY_MS);
    const cloudStats = lstatSync(cloudNm);
    const cloudRecord = sampleRecord({
      resourceId: resourceIdFor("dependencies", { type: "path", path: cloudNm }),
      kind: "dependencies",
      tool: "npm",
      scope: "project",
      repoId: "repo-cloud-sym",
      location: { type: "path", path: cloudNm },
      root: cloudRepo,
      device: cloudStats.dev,
      inode: cloudStats.ino,
      ruleId: null,
      pattern: null,
      bytes: { ...currentBytes(cloudStats, NOW.getTime()), private: 64 },
      facts: { measure: { git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 } },
    });

    const opened = openResourceStore({ directory: sb.seorak });
    if (!opened.ok) throw new Error(opened.reason);
    let stored: ResourceRecord;
    try {
      opened.store.writeState("pass", { completedAt: NOW.toISOString() }, NOW.toISOString());
      opened.store.upsertResource(cloudRecord);
      const unsyncedSources = sandboxSources(opened.store, { platform: "darwin", home: homeLink, registeredCheckouts: [cloudRepo] });
      const unsyncedClassified = (await classifyResourceNow(opened.store, cloudRecord.resourceId, {
        ...unsyncedSources,
        adapter: { ...unsyncedSources.adapter, syncState: async () => ({ synced: false }) },
      }))!;
      expect(unsyncedClassified.fix).toBe("trash");
      stored = {
        ...cloudRecord,
        classification: {
          state: unsyncedClassified.state,
          reasons: unsyncedClassified.reasons,
          checkedAt: unsyncedClassified.checkedAt,
          fingerprint: unsyncedClassified.fingerprint,
        },
        fix: unsyncedClassified.fix,
        prevent: unsyncedClassified.prevent,
      };
      opened.store.upsertResource(stored);
    } finally {
      opened.store.close();
    }

    const salt = readOrCreateSalt(sb.seorak);
    queueResourceActionRequest(
      {
        action: "trash",
        resourceRef: resourceRefFor(salt, stored.resourceId),
        fingerprint: servedResourceFingerprintFor(salt, stored.classification.fingerprint),
        acknowledged: stored.classification.reasons as ResourceNeedsReviewReason[],
      },
      { directory: sb.seorak, now: NOW, source: "http" },
    );

    const trash = fakeTrashTool();
    const run = await runDefault({
      home: homeLink,
      platform: "darwin",
      registeredCheckouts: [cloudRepo],
      trashTool: { file: trash.file, ownerUid: trash.ownerUid },
      io: sandboxIo(),
      git: "/usr/bin/git",
    });
    expect(run.error).toBeNull();
    // Must refuse at classifyDefault as not_offered (never reaching verifyPathItem as done/skipped.protected).
    expect(run.requests[0]).toMatchObject({ outcome: "skipped", reason: "not_offered", trashed: 0 });
    expect(existsSync(cloudNm)).toBe(true);
  });

  it("F5: pins uid=-1 pruneResolves omission (IM01), custom pruneBinaries (IM02), git privacyGuard (IM05), and resolved.home / resolved.seorakDir (IM08, IM09)", async () => {
    // 1. IM01: uid = -1 omits pruneResolves even when pruneBinaries points to a root-owned 0755 binary (dryRun never spawns it).
    const uvCache = join(sb.home, ".cache", "uv");
    mkdirSync(uvCache, { recursive: true, mode: 0o700 });
    writeFileSync(join(uvCache, "stale.bin"), "x".repeat(64));
    age(uvCache, 4 * DAY_MS);
    const uvStats = lstatSync(uvCache);
    const uvRecord = sampleRecord({
      resourceId: resourceIdFor("cache", { type: "path", path: uvCache }),
      kind: "cache",
      tool: "uv",
      scope: "machine",
      repoId: null,
      location: { type: "path", path: uvCache },
      root: uvCache,
      device: uvStats.dev,
      inode: uvStats.ino,
      ruleId: "S6",
      pattern: "~/.cache/uv",
      bytes: { ...currentBytes(uvStats, NOW.getTime()), private: 1_000 },
      facts: { measure: { git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 } },
    });
    const rootOwnedBin = () => ["/usr/bin/true"];
    await storeClassifyAndQueue(uvRecord, { pruneBinaries: rootOwnedBin });
    const noUidUv = await runDefault({ uid: -1, dryRun: true, pruneBinaries: rootOwnedBin });
    expect(noUidUv.error).toBeNull();
    expect(noUidUv.requests[0]).toMatchObject({ outcome: "skipped", reason: "not_offered", pruned: 0 });

    // Retire the dryRun request by consuming it under IM02: present ~/.local/bin/uv refused at classifyDefault when pruneBinaries returns [].
    const { argsLog } = fakeUvBinary(0o755);
    const customEmptyPrune = await runDefault({ pruneBinaries: () => [] });
    expect(customEmptyPrune.error).toBeNull();
    expect(customEmptyPrune.requests[0]).toMatchObject({ outcome: "skipped", reason: "not_offered", pruned: 0 });
    expect(existsSync(argsLog)).toBe(false);

    // 2. IM05: createGitEvidenceSources receives run.verify.privacyGuard (blocking resolve on build_output refuses at classifyDefault).
    const { repo } = makeRepo("guard-app");
    writeFileSync(join(repo, ".gitignore"), "dist/\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "ignore dist");
    const dist = join(repo, "dist");
    mkdirSync(dist, { mode: 0o700 });
    writeFileSync(join(dist, "bundle.js"), "1\n");
    age(dist, 4 * DAY_MS);
    const distStats = lstatSync(dist);
    const distRecord = sampleRecord({
      resourceId: resourceIdFor("build_output", { type: "path", path: dist }),
      kind: "build_output",
      tool: "unknown",
      scope: "project",
      repoId: "repo-guard",
      location: { type: "path", path: dist },
      root: repo,
      device: distStats.dev,
      inode: distStats.ino,
      ruleId: null,
      pattern: null,
      bytes: { ...currentBytes(distStats, NOW.getTime()), private: 64 },
      facts: { measure: { git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 } },
    });
    await storeClassifyAndQueue(distRecord, { registeredCheckouts: [repo] });
    const baseGuard = createPrivacyGuard({ platform: PLATFORM, home: sb.home });
    const gitOnlyBlockingGuard = {
      ...baseGuard,
      // Let gatherEvidence proceed to askGit so ONLY createGitEvidenceSources's guard.resolve rejects dist/repo.
      isProtected: () => false,
      resolve: (p: string) => (p === dist || p === repo ? null : baseGuard.resolve(p)),
    };
    const gitGuardRun = await runDefault({ registeredCheckouts: [repo], privacyGuard: gitOnlyBlockingGuard, git: "/usr/bin/git" });
    expect(gitGuardRun.error).toBeNull();
    expect(gitGuardRun.requests[0]).toMatchObject({ outcome: "skipped", reason: "state_changed", removed: 0 });
    expect(existsSync(dist)).toBe(true);

    // 3. IM08: symlinked home resolves in context.resolved.home to protect ~/.aws as credential_home.
    const awsRoot = join(sb.home, ".aws");
    mkdirSync(awsRoot, { recursive: true, mode: 0o700 });
    const awsMember = join(awsRoot, "live-im08");
    mkdirSync(awsMember, { mode: 0o700 });
    writeFileSync(join(awsMember, "out.log"), "x".repeat(64));
    age(awsMember, 3 * DAY_MS);
    const otherHome = join(sb.root, "other-home");
    mkdirSync(otherHome, { recursive: true, mode: 0o700 });
    const awsLoc = { type: "group" as const, root: awsRoot, pattern: "live-*" };
    await storeClassifyAndQueue(
      sampleGroupRecord("live-*", { resourceId: resourceIdFor("temp_dir", awsLoc), location: awsLoc, root: awsRoot, device: lstatSync(awsRoot).dev }),
      { home: otherHome, members: ["live-im08"] },
    );
    const homeLink = join(sb.root, "im08-home-link");
    symlinkSync(sb.home, homeLink);
    const im08Run = await runDefault({ home: homeLink, tempRoot: awsRoot, configuredRoots: [awsRoot] });
    expect(im08Run.error).toBeNull();
    expect(im08Run.requests[0]).toMatchObject({ outcome: "skipped", reason: "stale_fingerprint", removed: 0 });
    expect(existsSync(awsMember)).toBe(true);

    // 4. IM09: symlinked parent of seorakDir resolves in context.resolved.seorakDir to protect subdirs of seorakDir as seorak_store.
    const seorakSub = join(sb.seorak, "subtmp");
    mkdirSync(seorakSub, { recursive: true, mode: 0o700 });
    const subMember = join(seorakSub, "live-im09");
    mkdirSync(subMember, { mode: 0o700 });
    writeFileSync(join(subMember, "out.log"), "x".repeat(64));
    age(subMember, 3 * DAY_MS);
    const otherSeorak = join(sb.root, "other-seorak-im09");
    mkdirSync(otherSeorak, { recursive: true, mode: 0o700 });
    const subLoc = { type: "group" as const, root: seorakSub, pattern: "live-*" };
    await storeClassifyAndQueue(
      sampleGroupRecord("live-*", { resourceId: resourceIdFor("temp_dir", subLoc), location: subLoc, root: seorakSub, device: lstatSync(seorakSub).dev }),
      { seorakDir: otherSeorak, members: ["live-im09"] },
    );
    const parentLink = join(sb.root, "im09-parent-link");
    symlinkSync(sb.root, parentLink);
    const im09Run = await runDefault({ directory: join(parentLink, "seorak"), tempRoot: seorakSub, configuredRoots: [seorakSub] });
    expect(im09Run.error).toBeNull();
    expect(im09Run.requests[0]).toMatchObject({ outcome: "skipped", reason: "stale_fingerprint", removed: 0 });
    expect(existsSync(subMember)).toBe(true);
  });

  onDarwin("uses real foldsCase for case-folded path spellings on case-folding APFS volumes (IM23)", async () => {
    // Probe whether this sandbox volume actually folds ASCII case; skip cleanly on case-sensitive volumes.
    const probeLower = join(sb.root, "case-probe");
    const probeUpper = join(sb.root, "CASE-PROBE");
    mkdirSync(probeLower, { mode: 0o700 });
    let folds = false;
    try {
      const a = lstatSync(probeLower);
      const b = lstatSync(probeUpper);
      folds = a.dev === b.dev && a.ino === b.ino;
    } catch {
      folds = false;
    }
    if (!folds) return;

    const { repo } = makeRepo("im23-case-app");
    writeFileSync(join(repo, ".gitignore"), "dist/\nDIST/\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "ignore dist");
    const distOnDisk = join(repo, "dist");
    const distMixed = join(repo, "DIST");
    mkdirSync(distOnDisk, { mode: 0o700 });
    writeFileSync(join(distOnDisk, "bundle.js"), "w".repeat(64));
    age(distOnDisk, 4 * DAY_MS);
    const stats = lstatSync(distOnDisk);
    const record = sampleRecord({
      resourceId: resourceIdFor("build_output", { type: "path", path: distMixed }),
      kind: "build_output",
      tool: "unknown",
      scope: "project",
      repoId: "repo-im23",
      location: { type: "path", path: distMixed },
      root: repo,
      device: stats.dev,
      inode: stats.ino,
      ruleId: null,
      pattern: null,
      bytes: { ...currentBytes(stats, NOW.getTime()), private: 64 },
      facts: { measure: { git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 } },
    });
    await storeClassifyAndQueue(record, { registeredCheckouts: [repo] });

    // With real foldsCase, classifyDefault accepts samePlace and hands off to verifyPathItem (which catches the spelling as path_changed).
    // If foldsCase were () => false, classifyDefault would refuse before dispatch with stale_fingerprint.
    const result = await runDefault({ registeredCheckouts: [repo], git: "/usr/bin/git" });
    expect(result.error).toBeNull();
    expect(result.requests[0]).toMatchObject({
      outcome: "done",
      reason: null,
      removed: 0,
      skipped: { path_changed: 1 },
    });
    expect(existsSync(distOnDisk)).toBe(true);
  });
});
