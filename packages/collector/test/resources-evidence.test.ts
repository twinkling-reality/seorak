/*
 * What the classifier is told about a row (ADR 011 decision 4), gathered fresh
 * from the filesystem, the keep list, a process snapshot, the sync state, and
 * the row's last complete walk, which counts only while it is young and the
 * item is unchanged. Runs against a fake home in a fresh temp dir this file
 * removes; nothing outside it is read.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { IDLE_THRESHOLD_MS } from "@seorak/types";
import { ownerCandidates, ownerVerdict, readProjectNames } from "../src/actions/owner.ts";
import { LIFECYCLE_QUIET_MS, groupFingerprint, type ClassifierContext } from "../src/resources/classifier.ts";
import {
  CLASSIFY_FACTS_MAX_AGE_MS,
  classifyGroupRecord,
  classifyRecord,
  classifyResourceNow,
  gatherEvidence,
  gatherGroupEvidence,
  ownerProjectNames,
  trustedRootStat,
  type EvidenceSources,
} from "../src/resources/evidence.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { matchKey } from "../src/resources/protection.ts";
import type { ProcessSnapshot } from "../src/resources/platform/types.ts";
import { TEMP_MEMBER_FLAGS, openResourceStore, type ResourceRecord, type ResourceStore, type TempMemberMeasure } from "../src/resources/store.ts";
import { claudeProjectFolderName } from "../src/resources/tools/agents.ts";
import { sampleGroupRecord, sampleRecord } from "./fixtures/resources/records.ts";

const NOW_MS = Date.parse("2026-12-08T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

let base = "";
let home = "";
let cache = "";

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-resources-evidence-")));
  home = join(base, "home");
  cache = join(home, ".cargo", "registry", "src");
  mkdirSync(join(cache, "index"), { recursive: true });
  writeFileSync(join(cache, "index", "crate.rs"), "fn main() {}\n");
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function context(): ClassifierContext {
  return { platform: "linux", home, seorakDir: join(base, "seorak"), registeredCheckouts: [], foldsCase: () => null };
}

const emptySnapshot = (): ProcessSnapshot => ({ takenAtMs: NOW_MS, processes: [], cwd: new Map(), text: new Map(), open: new Map() });

function sources(over: Partial<EvidenceSources> = {}): EvidenceSources {
  return {
    adapter: { syncState: async () => ({ synced: false }), isPrivacyProtected: () => false },
    context: context(),
    keep: { paths: [] },
    snapshot: emptySnapshot(),
    endedAt: () => null,
    now: () => NOW_MS,
    git: null,
    ...over,
  };
}

const CLEAN = { git: { atRoot: false, below: 0, bare: 0 }, credentialNames: 0 };

/** The cargo cache as the scanner records it after a complete walk `ageMs` ago. */
function cacheRow(over: { ageMs?: number; measure?: Record<string, unknown> | null; path?: string } = {}): ResourceRecord {
  const path = over.path ?? cache;
  const stat = lstatSync(path);
  return sampleRecord({
    resourceId: resourceIdFor("cache", { type: "path", path }),
    kind: "cache",
    tool: "cargo",
    scope: "machine",
    repoId: null,
    repoLabel: null,
    location: { type: "path", path },
    root: path,
    device: stat.dev,
    inode: stat.ino,
    label: "<home>/.cargo/registry/src",
    layer: "sediment",
    ruleId: "S6",
    pattern: "~/.cargo/registry/src",
    owner: { sessionId: null, agent: null, attribution: "pattern", state: "unknown", command: null },
    bytes: {
      apparent: 100,
      private: 4_096,
      basis: "allocated_unshared",
      measuredAt: iso(NOW_MS - (over.ageMs ?? 10 * 60_000)),
      topMtimeMs: Math.floor(stat.mtimeMs),
    },
    lastActivityAt: iso(NOW_MS - 30 * 24 * 60 * 60_000),
    facts: over.measure === null ? {} : { measure: { files: 1, dirs: 1, unreadableDirs: 0, ...CLEAN, ...over.measure } },
  });
}

const SAFE = { state: "safe", reasons: ["refetches_from_registry"], fix: "clean" };
const UNVERIFIED = { state: "needs_review", reasons: ["unverified"] };

describe("a row's last walk", () => {
  test("a complete walk younger than the bound, of an unchanged item, lets the row be safe", async () => {
    const { result, remeasure } = await classifyRecord(cacheRow(), sources());
    expect(result).toMatchObject(SAFE);
    expect(remeasure).toBe(false);
  });

  test("the bound is an hour: just inside it is safe, at it the row is unverified and walked again", async () => {
    expect(CLASSIFY_FACTS_MAX_AGE_MS).toBe(60 * 60_000);
    const inside = await classifyRecord(cacheRow({ ageMs: CLASSIFY_FACTS_MAX_AGE_MS - 1 }), sources());
    expect(inside.result).toMatchObject(SAFE);
    expect(inside.remeasure).toBe(false);
    const at = await classifyRecord(cacheRow({ ageMs: CLASSIFY_FACTS_MAX_AGE_MS }), sources());
    expect(at.result).toMatchObject(UNVERIFIED);
    expect(at.remeasure).toBe(true);
  });

  test("a walk from the future is not young: it is unverified and walked again", async () => {
    const { result, remeasure } = await classifyRecord(cacheRow({ ageMs: -60_000 }), sources());
    expect(result).toMatchObject(UNVERIFIED);
    expect(remeasure).toBe(true);
  });

  test("a changed top-level time, inode, or device means the walk saw another item", async () => {
    const row = cacheRow();
    const changed: ResourceRecord[] = [
      { ...row, bytes: { ...row.bytes, topMtimeMs: row.bytes.topMtimeMs! - 1_000 } },
      { ...row, inode: row.inode! + 1 },
      { ...row, device: row.device! + 1 },
    ];
    for (const record of changed) {
      const { result, remeasure } = await classifyRecord(record, sources());
      expect(result).toMatchObject(UNVERIFIED);
      expect(remeasure).toBe(true);
    }
  });

  test("a stale walk is held back, not trusted: what it found inside is unknown", async () => {
    const { evidence } = await gatherEvidence(cacheRow({ ageMs: 2 * CLASSIFY_FACTS_MAX_AGE_MS }), sources());
    expect(evidence.checkoutInside).toBeNull();
    expect(evidence.credentialFiles).toBeNull();
  });

  test("a row that would not be safe even on its old walk is not walked again for it", async () => {
    const snapshot = emptySnapshot();
    snapshot.processes.push({ pid: 9, ppid: 1, uid: 501, startedAtMs: 1, command: "node", rssBytes: 1, shell: false, stdioMcpServer: false });
    snapshot.cwd.set(9, join(cache, "index"));
    const { result, remeasure } = await classifyRecord(cacheRow({ ageMs: 2 * CLASSIFY_FACTS_MAX_AGE_MS }), sources({ snapshot }));
    expect(result.state).toBe("needs_review");
    expect(result.reasons).toContain("in_use");
    expect(remeasure).toBe(false);
  });

  test("a row never walked is unverified and left to the measure phase", async () => {
    const { result, remeasure } = await classifyRecord(cacheRow({ measure: null }), sources());
    expect(result).toMatchObject(UNVERIFIED);
    expect(remeasure).toBe(false);
  });

  test("what the walk found inside decides, and a walk that could not list everything says nothing", async () => {
    const checkout = await classifyRecord(cacheRow({ measure: { git: { atRoot: false, below: 1, bare: 0 } } }), sources());
    expect(checkout.result).toMatchObject({ state: "protected", reasons: ["source"] });
    const bare = await classifyRecord(cacheRow({ measure: { git: { atRoot: false, below: 0, bare: 1 } } }), sources());
    expect(bare.result).toMatchObject({ state: "protected", reasons: ["source"] });
    const top = await classifyRecord(cacheRow({ measure: { git: { atRoot: true, below: 0, bare: 0 } } }), sources());
    expect(top.result).toMatchObject({ state: "protected", reasons: ["source"] });
    const keys = await classifyRecord(cacheRow({ measure: { credentialNames: 2 } }), sources());
    expect(keys.result).toMatchObject({ state: "needs_review", reasons: ["holds_credentials"] });
    const partial = await classifyRecord(cacheRow({ measure: { git: null, credentialNames: null } }), sources());
    expect(partial.result).toMatchObject(UNVERIFIED);
    const older = await classifyRecord(cacheRow({ measure: { git: undefined, credentialNames: undefined } }), sources());
    expect(older.result).toMatchObject(UNVERIFIED);
  });

  test("a worktree's own `.git` at its top is not a checkout inside it; anything below is", async () => {
    const row = { ...cacheRow({ measure: { git: { atRoot: true, below: 0, bare: 0 } } }), kind: "worktree" as const };
    expect((await gatherEvidence(row, sources())).evidence.checkoutInside).toBe(false);
    const nested = { ...cacheRow({ measure: { git: { atRoot: true, below: 0, bare: 1 } } }), kind: "worktree" as const };
    expect((await gatherEvidence(nested, sources())).evidence.checkoutInside).toBe(true);
  });
});

describe("the rest of a path row's evidence", () => {
  test("a kept path, or one inside or holding it, is protected; a keep list that could not be read leaves it unverified", async () => {
    // The last is a file deep inside a row that is otherwise safe: removing the row would remove it.
    for (const kept of [cache, dirname(cache), join(cache, "index"), join(cache, "index", "a", "b", "c.rs")]) {
      const { result } = await classifyRecord(cacheRow(), sources({ keep: { paths: [matchKey(kept)] } }));
      expect(result, kept).toMatchObject({ state: "protected", reasons: ["keep_list"] });
    }
    expect((await classifyRecord(cacheRow(), sources({ keep: null }))).result).toMatchObject(UNVERIFIED);
  });

  test("a process inside makes it in use; without a snapshot it is unverified", async () => {
    const snapshot = emptySnapshot();
    snapshot.processes.push({ pid: 9, ppid: 1, uid: 501, startedAtMs: 1, command: "node", rssBytes: 1, shell: false, stdioMcpServer: false });
    snapshot.open.set(9, [join(cache, "index", "crate.rs")]);
    expect((await classifyRecord(cacheRow(), sources({ snapshot }))).result).toMatchObject({ state: "needs_review", reasons: ["in_use"] });
    expect((await classifyRecord(cacheRow(), sources({ snapshot: null }))).result).toMatchObject(UNVERIFIED);
  });

  test("a synced folder is never safe, and a sync state that is unknown or throws is unverified", async () => {
    const synced = sources({ adapter: { syncState: async () => ({ synced: true }), isPrivacyProtected: () => false } });
    expect((await classifyRecord(cacheRow(), synced)).result).toMatchObject({ state: "needs_review", reasons: ["synced"] });
    const unknown = sources({ adapter: { syncState: async () => ({ synced: null }), isPrivacyProtected: () => false } });
    expect((await classifyRecord(cacheRow(), unknown)).result).toMatchObject(UNVERIFIED);
    const throws = sources({
      adapter: {
        syncState: async () => {
          throw new Error("boom");
        },
        isPrivacyProtected: () => false,
      },
    });
    expect((await classifyRecord(cacheRow(), throws)).result).toMatchObject(UNVERIFIED);
  });

  test("a path the privacy guard refuses has no real path, so it is unverified", async () => {
    const guarded = sources({ adapter: { syncState: async () => ({ synced: false }), isPrivacyProtected: () => true } });
    const { evidence, result } = await classifyRecord(cacheRow(), guarded).then(async (classified) => ({
      ...classified,
      evidence: (await gatherEvidence(cacheRow(), guarded)).evidence,
    }));
    expect(evidence.realPath).toBeNull();
    expect(result).toMatchObject(UNVERIFIED);
  });

  test("a row whose real place is outside its root, or not under its declared root, is outside_roots", async () => {
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere);
    const link = join(home, ".cargo", "registry", "linked");
    symlinkSync(elsewhere, link);
    const linked = cacheRow({ path: link });
    expect((await classifyRecord({ ...linked, pattern: "~/.cargo/registry/linked" }, sources())).result.reasons).toContain("outside_roots");
    const { evidence } = await gatherEvidence({ ...cacheRow(), root: elsewhere }, sources());
    expect(evidence.placement).toEqual({ underRoot: false, sameDevice: true, mountPoint: false });
  });

  test("a real path and its root's real path are compared exactly unless every volume involved folds, and the lookup is asked about both", async () => {
    const asked: string[] = [];
    for (const answer of [true, false, null]) {
      const foldsCase = (path: string) => (asked.push(path), answer);
      const { evidence } = await gatherEvidence(cacheRow(), sources({ context: { ...context(), foldsCase } }));
      // Both spelled by realpath, so alike here: no answer changes the placement, and nothing is asked.
      expect(evidence.placement, String(answer)).toMatchObject({ underRoot: true });
    }
    expect(asked).toEqual([]);
  });

  test("re-check of 362068bc, N7 (EV-PLACE-UNKNOWN): a root whose real spelling differs in case holds the row only when the step's lookup says its folder folds", async () => {
    // As a volume could spell them: the root's real path read back in another case, which no folding volume here gives.
    const root = join(home, ".cargo", "registry");
    const realpath = (path: string) => (path === root ? join(home, ".cargo", "REGISTRY") : realpathSync.native(path));
    const row = { ...cacheRow(), root };
    const asked: string[] = [];
    for (const answer of [true, false, null]) {
      const foldsCase = (path: string) => (asked.push(path), answer);
      const { evidence } = await gatherEvidence(row, sources({ context: { ...context(), foldsCase }, realpath }));
      expect(evidence.placement, String(answer)).toMatchObject({ underRoot: answer === true });
    }
    expect(new Set(asked)).toEqual(new Set([realpathSync.native(join(home, ".cargo"))]));
  });

  test("on a volume that keeps case, a root's case twin is another folder, under which nothing lies unless every volume is said to fold", async (ctx) => {
    mkdirSync(join(base, "Twin", "inside"), { recursive: true });
    // Only a volume that keeps case can hold both spellings.
    try {
      mkdirSync(join(base, "tWIN"));
    } catch {
      ctx.skip();
    }
    const row = { ...cacheRow({ path: join(base, "Twin", "inside") }), root: join(base, "tWIN") };
    const placed = async (answer: boolean | null) =>
      (await gatherEvidence(row, sources({ context: { ...context(), foldsCase: () => answer } }))).evidence.placement;
    expect(await placed(false)).toMatchObject({ underRoot: false });
    expect(await placed(null)).toMatchObject({ underRoot: false });
    expect(await placed(true)).toMatchObject({ underRoot: true });
  });

  test("a row that is gone has no evidence and is unverified, without throwing", async () => {
    const row = cacheRow();
    rmSync(cache, { recursive: true });
    const { evidence } = await gatherEvidence(row, sources());
    expect(evidence).toMatchObject({ realPath: null, stat: null, placement: null, checkoutInside: null, credentialFiles: null });
    expect((await classifyRecord(row, sources())).result).toMatchObject(UNVERIFIED);
  });

  test("an owned row's end time comes from its session; checks this unit does not make stay null", async () => {
    const owned = { ...cacheRow(), owner: { sessionId: "s-1", agent: "claude-code", attribution: "lineage" as const, state: "ended" as const, command: null } };
    const { evidence } = await gatherEvidence(owned, sources({ endedAt: (id) => (id === "s-1" ? NOW_MS - 5_000 : null) }));
    expect(evidence.ownerEndedAtMs).toBe(NOW_MS - 5_000);
    expect(evidence).toMatchObject({ git: null, restore: null, build: null, siblingExists: null, currentVersion: null, appRunning: null, appRestartedSinceStaged: null });
  });

  test("a row that is not a path is classified without a path's evidence, and never safe", async () => {
    const process = sampleRecord({
      resourceId: resourceIdFor("process", { type: "process", pid: 7, startedAtMs: 9 }),
      kind: "process",
      tool: "chrome",
      scope: "machine",
      repoId: null,
      repoLabel: null,
      location: { type: "process", pid: 7, startedAtMs: 9 },
      root: null,
      device: null,
      inode: null,
      layer: null,
    });
    const { result, remeasure } = await classifyRecord(process, sources());
    expect(result.state).toBe("needs_review");
    expect(remeasure).toBe(false);
  });
});

describe("classifyResourceNow", () => {
  test("classifies a stored row from fresh evidence, and is null for one the ledger does not hold", async () => {
    const opened = openResourceStore({ directory: join(base, "seorak") });
    if (!opened.ok) throw new Error(opened.reason);
    const { store } = opened;
    try {
      const row = cacheRow();
      store.upsertResource(row);
      expect(await classifyResourceNow(store, row.resourceId, sources())).toMatchObject(SAFE);
      expect(await classifyResourceNow(store, resourceIdFor("cache", { type: "path", path: join(base, "nope") }), sources())).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe("a catalog entry's app and version checks", () => {
  /** A machine cache row under a catalog entry, freshly and cleanly walked. */
  function entryRow(path: string, tool: ResourceRecord["tool"], ruleId: string, pattern: string): ResourceRecord {
    const stat = lstatSync(path);
    return sampleRecord({
      resourceId: resourceIdFor("cache", { type: "path", path }),
      kind: "cache",
      tool,
      scope: "machine",
      repoId: null,
      repoLabel: null,
      location: { type: "path", path },
      root: path,
      device: stat.dev,
      inode: stat.ino,
      label: "<home>/x",
      layer: "sediment",
      ruleId,
      pattern,
      owner: { sessionId: null, agent: null, attribution: "pattern", state: "unknown", command: null },
      bytes: { apparent: 100, private: 4_096, basis: "allocated_unshared", measuredAt: iso(NOW_MS - 10 * 60_000), topMtimeMs: Math.floor(stat.mtimeMs) },
      lastActivityAt: iso(NOW_MS - 30 * 24 * 60 * 60_000),
      facts: { measure: { files: 1, dirs: 1, unreadableDirs: 0, ...CLEAN } },
    });
  }
  const running = (command: string, startedAtMs: number): ProcessSnapshot => ({
    ...emptySnapshot(),
    processes: [{ pid: 7, ppid: 1, uid: 501, startedAtMs, command, rssBytes: 0, shell: false, stdioMcpServer: false }],
  });

  test("a Claude Code version its launcher no longer points at is superseded; the one it points at is in use", async () => {
    const versions = join(home, ".local", "share", "claude", "versions");
    for (const version of ["2.0.9", "2.0.14"]) {
      mkdirSync(versions, { recursive: true });
      writeFileSync(join(versions, version), "#!/bin/sh\n");
    }
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    symlinkSync(join(versions, "2.0.14"), join(home, ".local", "bin", "claude"));
    const row = (version: string) => entryRow(join(versions, version), "claude-code", "S10", "~/.local/share/claude/versions/*");
    expect((await gatherEvidence(row("2.0.9"), sources())).evidence.currentVersion).toBe(false);
    expect((await classifyRecord(row("2.0.9"), sources())).result).toMatchObject({ state: "safe", reasons: ["superseded_version"] });
    expect((await classifyRecord(row("2.0.14"), sources())).result).toMatchObject({ state: "needs_review", reasons: ["in_use"] });
  });

  test("re-check of 362068bc, N7 (EV-APPCTX): a launcher whose link names the versions folder in another case is read through the step's lookup", async (ctx) => {
    const versions = join(home, ".local", "share", "claude", "versions");
    for (const version of ["2.0.9", "2.0.14"]) {
      mkdirSync(versions, { recursive: true });
      writeFileSync(join(versions, version), "#!/bin/sh\n");
    }
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    // The link's own text spells the folder VERSIONS; only a volume that folds finds the version through it.
    const written = join(home, ".local", "share", "claude", "VERSIONS", "2.0.14");
    if (!existsSync(written)) ctx.skip();
    symlinkSync(written, join(home, ".local", "bin", "claude"));
    const row = entryRow(join(versions, "2.0.9"), "claude-code", "S10", "~/.local/share/claude/versions/*");
    const asked: string[] = [];
    const current = async (answer: boolean | null) => {
      const foldsCase = (path: string) => (asked.push(path), answer);
      return (await gatherEvidence(row, sources({ context: { ...context(), foldsCase } }))).evidence.currentVersion;
    };
    expect(await current(true)).toBe(false);
    expect(await current(false)).toBeNull();
    expect(await current(null)).toBeNull();
    expect(new Set(asked)).toEqual(new Set([join(home, ".local", "share", "claude")]));
  });

  test("a staged Cursor update is superseded once Cursor has restarted after it was staged", async () => {
    const update = join(home, "Library", "Caches", "com.todesktop.230313mzl4w4u92.ShipIt", "update.Xq3b9");
    mkdirSync(update, { recursive: true });
    const darwin = { ...context(), platform: "darwin" as const };
    const row = entryRow(update, "electron", "S11", "~/Library/Caches/*.ShipIt/update.*");
    const after = await classifyRecord(row, sources({ context: darwin, snapshot: running("cursor", Date.now() + 60_000) }));
    expect(after.result).toMatchObject({ state: "safe", reasons: ["superseded_version"] });
    const before = await classifyRecord(row, sources({ context: darwin, snapshot: running("cursor", Date.now() - 60 * 60_000) }));
    expect(before.result).toMatchObject({ state: "needs_review", reasons: ["in_use"] });
    const notRunning = await classifyRecord(row, sources({ context: darwin }));
    expect(notRunning.result).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
  });

  test("a staged update is walked only for a row that walk could make safe", async () => {
    const update = join(home, "Library", "Caches", "com.todesktop.230313mzl4w4u92.ShipIt", "update.Xq3b9");
    mkdirSync(join(update, "Cursor.app", "Contents"), { recursive: true });
    writeFileSync(join(update, "Cursor.app", "Contents", "Info.plist"), "x");
    const darwin = { ...context(), platform: "darwin" as const };
    const row = entryRow(update, "electron", "S11", "~/Library/Caches/*.ShipIt/update.*");
    const asked: string[] = [];
    const adapter = {
      syncState: async () => ({ synced: false }),
      isPrivacyProtected: (path: string) => {
        asked.push(path);
        return false;
      },
    };
    const inside = join(update, "Cursor.app", "Contents", "Info.plist");
    const restarted = running("cursor", Date.now() + 60_000);
    // A candidate: everything else passed, so the walk is what decides.
    expect((await classifyRecord(row, sources({ context: darwin, snapshot: restarted, adapter }))).result).toMatchObject({ state: "safe" });
    expect(asked).toContain(inside);
    // Kept, or with a process inside, nothing the walk says could make it safe: it is never walked.
    // The keep list holds paths as the platform compares them.
    for (const over of [{ keep: { paths: [matchKey(update)] } }, { snapshot: { ...restarted, cwd: new Map([[7, update]]) } }]) {
      asked.length = 0;
      const result = (await classifyRecord(row, sources({ context: darwin, snapshot: restarted, adapter, ...over }))).result;
      expect(result.state, JSON.stringify(Object.keys(over))).not.toBe("safe");
      expect(asked).not.toContain(inside);
    }
    // A walk too old to stand on asks for another walk, and the staged update is not what holds the row back.
    const old = { ...row, bytes: { ...row.bytes, measuredAt: iso(NOW_MS - 2 * CLASSIFY_FACTS_MAX_AGE_MS) } };
    asked.length = 0;
    const stale = await classifyRecord(old, sources({ context: darwin, snapshot: restarted, adapter }));
    expect(stale.result).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    expect(stale.remeasure).toBe(true);
    expect(asked).not.toContain(inside);
  });
});

describe("the U6b audit's survivors", () => {
  test("E8: a process working under the real path of a row recorded through a symlink is inside it", async () => {
    symlinkSync(cache, join(base, "cache-link"));
    const snapshot = emptySnapshot();
    snapshot.processes.push({ pid: 7, ppid: 1, uid: 501, startedAtMs: NOW_MS - 60_000, command: "cargo", rssBytes: 0, shell: false, stdioMcpServer: false });
    snapshot.cwd.set(7, join(cache, "index"));
    const row = cacheRow({ path: join(base, "cache-link") });
    expect((await gatherEvidence(row, sources({ snapshot }))).evidence.processInside).toBe(true);
    expect((await gatherEvidence(row, sources())).evidence.processInside).toBe(false);
  });

  test("E9: a row on another device than its parent folder is a mount point", async () => {
    // /dev is its own filesystem on darwin and linux alike; only lstat touches it.
    expect(lstatSync("/dev").dev).not.toBe(lstatSync("/").dev);
    const evidence = (await gatherEvidence(cacheRow({ path: "/dev" }), sources())).evidence;
    expect(evidence.placement).toMatchObject({ mountPoint: true });
    expect((await gatherEvidence(cacheRow(), sources())).evidence.placement).toMatchObject({ mountPoint: false });
  });

  test("E10: a keep entry naming the real path keeps a row recorded through a symlink", async () => {
    symlinkSync(cache, join(base, "cache-link"));
    const row = cacheRow({ path: join(base, "cache-link") });
    expect((await gatherEvidence(row, sources({ keep: { paths: [matchKey(cache)] } }))).evidence.keep).toBe(true);
    expect((await gatherEvidence(row, sources({ keep: { paths: [matchKey(join(base, "elsewhere"))] } }))).evidence.keep).toBe(false);
  });
});

describe("a temp group's evidence (decision 4, group rows)", () => {
  const DAY = 24 * 60 * 60_000;
  const QUIET = LIFECYCLE_QUIET_MS.temp_dir!;
  const OLD = NOW_MS - 3 * DAY;
  let temp = "";
  let store: ResourceStore;

  beforeEach(() => {
    temp = join(base, "T");
    mkdirSync(temp);
    const opened = openResourceStore({ directory: join(base, "seorak") });
    if (!opened.ok) throw new Error(opened.reason);
    store = opened.store;
  });
  afterEach(() => store.close());

  /** A group row of `root`; its members are recorded, never made on disk: only the root is ever read. */
  function group(pattern: string | null = "live-*", root = temp): ResourceRecord {
    const location = { type: "group" as const, root, pattern };
    const row = sampleGroupRecord(pattern, { resourceId: resourceIdFor("temp_dir", location), location, root, pattern: `$TMP/${pattern ?? "*"}` });
    store.upsertResource(row);
    return row;
  }
  let inode = 100;
  /** One member, measured whole three days ago unless told otherwise. */
  function member(row: ResourceRecord, name: string, over: { bornMs?: number | null; topMtimeMs?: number; measure?: Partial<TempMemberMeasure> | null } = {}): void {
    const root = (row.location as { root: string }).root;
    inode += 1;
    store.recordTempMembers(root, [{ name, groupId: row.resourceId, other: false, inode, bornMs: over.bornMs === undefined ? OLD : over.bornMs, topMtimeMs: over.topMtimeMs ?? OLD }], NOW_MS - 1_000);
    if (over.measure !== null) {
      store.storeTempMemberMeasure(root, name, { privateBytes: 100, apparentBytes: 120, newestMs: OLD, flags: 0, ...over.measure }, NOW_MS - 500);
    }
  }
  /** Owner facts under which no member has a recorded session: no project folders, no hosts running, no history. */
  const noOwners = (): NonNullable<EvidenceSources["owners"]> => ({ home, projectNames: [], history: null, hosts: { live: new Set(), bound: new Set() } });
  const groupSources = (over: Partial<EvidenceSources> = {}) => sources({ membersOwnerChecked: true, uid: process.getuid!(), owners: noOwners(), ...over });
  const snapshot = (over: Partial<ProcessSnapshot>): ProcessSnapshot => ({ ...emptySnapshot(), ...over });

  test("counts the members measured whole and quiet, with their bytes, and says what holds the others back", () => {
    const row = group();
    member(row, "live-a");
    member(row, "live-b", { measure: { privateBytes: 50 } });
    member(row, "live-recent", { measure: { newestMs: NOW_MS - DAY } });
    member(row, "live-unsized", { measure: null });
    expect(gatherGroupEvidence(row, groupSources(), store)).toEqual({
      rootReal: temp,
      rootTrusted: true,
      keep: false,
      ownerChecked: true,
      tally: { eligible: 2, eligibleBytes: 150, recent: 1, inUse: 0 },
    });
    const verdict = classifyGroupRecord(row, groupSources(), store);
    expect(verdict).toMatchObject({ result: { state: "safe", reasons: ["unreferenced_temp"], fix: "clean", prevent: null }, eligible: 2, eligibleBytes: 150 });
    expect(verdict.result.checkedAt).toBe(iso(NOW_MS));
  });

  test("a member is quiet once its newest change is a whole window old, to the millisecond, by birth, content, or its own top level", () => {
    const row = group();
    member(row, "live-edge", { bornMs: NOW_MS - QUIET, topMtimeMs: NOW_MS - QUIET, measure: { newestMs: NOW_MS - QUIET } });
    expect(gatherGroupEvidence(row, groupSources(), store).tally).toMatchObject({ eligible: 1, recent: 0 });
    for (const [name, over] of [
      ["live-born", { bornMs: NOW_MS - QUIET + 1 }],
      ["live-top", { topMtimeMs: NOW_MS - QUIET + 1 }],
      ["live-newest", { measure: { newestMs: NOW_MS - QUIET + 1 } }],
    ] as const) {
      member(row, name, over);
    }
    expect(gatherGroupEvidence(row, groupSources(), store).tally).toMatchObject({ eligible: 1, recent: 3 });
    // A time no one knows is never quiet, and is not what the window holds back either.
    member(row, "live-unborn", { bornMs: null });
    member(row, "live-empty", { measure: { newestMs: null } });
    expect(gatherGroupEvidence(row, groupSources(), store).tally).toMatchObject({ eligible: 1, recent: 3 });
    // A minute later the window has passed for all three.
    expect(gatherGroupEvidence(row, groupSources({ now: () => NOW_MS + 60_000 }), store).tally).toMatchObject({ eligible: 4, recent: 0 });
  });

  test("a member whose top level changed since its walk is not eligible until it is measured again", () => {
    const row = group();
    member(row, "live-a");
    expect(gatherGroupEvidence(row, groupSources(), store).tally).toMatchObject({ eligible: 1, eligibleBytes: 100 });
    // The next listing sees another top-level time, still older than the window: the old walk no longer describes it.
    store.recordTempMembers(temp, [{ name: "live-a", groupId: row.resourceId, other: false, inode, bornMs: OLD, topMtimeMs: OLD + 5 }], NOW_MS - 400);
    expect(store.listTempMembers(row.resourceId, { limit: 5 })[0]).toMatchObject({ measuredMs: null, privateBytes: 100 });
    expect(gatherGroupEvidence(row, groupSources(), store).tally).toEqual({ eligible: 0, eligibleBytes: 0, recent: 0, inUse: 0 });
    expect(classifyGroupRecord(row, groupSources(), store)).toMatchObject({ result: { state: "needs_review", reasons: ["unverified"] }, eligible: null, eligibleBytes: null });
    store.storeTempMemberMeasure(temp, "live-a", { privateBytes: 70, apparentBytes: 80, newestMs: OLD, flags: 0 }, NOW_MS - 300);
    expect(gatherGroupEvidence(row, groupSources(), store).tally).toMatchObject({ eligible: 1, eligibleBytes: 70 });
    // Another item under the name is unsized too.
    store.recordTempMembers(temp, [{ name: "live-a", groupId: row.resourceId, other: false, inode: inode + 1_000, bornMs: OLD, topMtimeMs: OLD + 5 }], NOW_MS - 200);
    expect(gatherGroupEvidence(row, groupSources(), store).tally).toMatchObject({ eligible: 0 });
  });

  test("what a walk found inside disqualifies a member where it could not list a folder, found a checkout, or found a credential name", () => {
    const row = group();
    const flag = TEMP_MEMBER_FLAGS;
    member(row, "live-credentials", { measure: { flags: flag.credentialNames, privateBytes: 3 } });
    member(row, "live-shared", { measure: { flags: flag.sharedHardLinks, privateBytes: 4 } });
    for (const [name, bit] of [["live-unreadable", flag.unreadable], ["live-dataless", flag.dataless], ["live-checkout", flag.checkoutInside]] as const) {
      member(row, name, { measure: { flags: bit } });
    }
    member(row, "live-unknown-size", { measure: { privateBytes: null } });
    // Only the member whose links are shared with files outside: its private bytes are its own to free.
    expect(gatherGroupEvidence(row, groupSources(), store).tally).toEqual({ eligible: 1, eligibleBytes: 4, recent: 0, inUse: 0 });
  });

  test("a process with its working directory, program, or an open file in a member holds that member and no other", () => {
    const row = group();
    for (const name of ["live-cwd", "live-text", "live-open", "live-self", "live-free", "live-free-2"]) member(row, name);
    const held = snapshot({
      // A sibling of the root whose name runs on into a member's name holds no member.
      cwd: new Map([[1, join(temp, "live-cwd", "deep", "er")], [2, temp], [3, join(base, "live-free")], [4, `${temp}-other/live-free`], [9, `${temp}-live-free`]]),
      text: new Map([[5, [join(temp, "live-text", "bin", "tool"), "/usr/bin/node"]]]),
      open: new Map([[6, [join(temp, "live-open", "log.txt")]], [7, [join(temp, "live-self")]], [8, [join(temp, "live-fre")]]]),
    });
    expect(gatherGroupEvidence(row, groupSources({ snapshot: held }), store).tally).toEqual({ eligible: 2, eligibleBytes: 200, recent: 0, inUse: 4 });
    // Re-check of e5c4a4b1, B2: a working directory lsof printed ambiguously holds the member any reading of it is in.
    const read = snapshot({ cwd: new Map([[1, join(temp, "live-free^A")]]), cwdAlso: new Map([[1, [join(temp, "live-free", "x")]]]) });
    expect(gatherGroupEvidence(row, groupSources({ snapshot: read }), store).tally).toEqual({ eligible: 5, eligibleBytes: 500, recent: 0, inUse: 1 });
    // Without a snapshot nothing is counted at all.
    expect(gatherGroupEvidence(row, groupSources({ snapshot: null }), store)).toEqual({ rootReal: temp, rootTrusted: true, keep: false, ownerChecked: true, tally: null });
    expect(classifyGroupRecord(row, groupSources({ snapshot: null }), store)).toMatchObject({ result: { reasons: ["unverified"] }, eligible: null });
    // Every member in use: in_use, and zero.
    const all = snapshot({ cwd: new Map(["live-cwd", "live-text", "live-open", "live-self", "live-free", "live-free-2"].map((name, pid) => [pid + 1, join(temp, name)])) });
    expect(classifyGroupRecord(row, groupSources({ snapshot: all }), store)).toMatchObject({
      result: { state: "needs_review", reasons: ["in_use"], fix: null },
      eligible: 0,
      eligibleBytes: 0,
    });
  });

  test("a temp root recorded through a link is unverified, and a process under either spelling still holds its member", () => {
    const link = join(base, "T-link");
    symlinkSync(temp, link);
    const row = group("live-*", link);
    member(row, "live-a");
    member(row, "live-b");
    const evidence = gatherGroupEvidence(row, groupSources({ snapshot: snapshot({ cwd: new Map([[1, join(temp, "live-a")], [2, join(link, "live-b")]]) }) }), store);
    // The root's trust is read from the link itself (lstat). Linux gives every link mode 0777, so a root recorded
    // through a link is never trusted there; macOS keeps the link's own mode. Either way the group is unverified
    // below, because its root resolves elsewhere.
    const linkTrusted = (lstatSync(link).mode & 0o022) === 0;
    if (process.platform === "linux") expect(linkTrusted).toBe(false);
    expect(evidence).toEqual({ rootReal: temp, rootTrusted: linkTrusted, keep: false, ownerChecked: true, tally: { eligible: 0, eligibleBytes: 0, recent: 0, inUse: 2 } });
    expect(gatherGroupEvidence(row, groupSources(), store).tally).toMatchObject({ eligible: 2 });
    expect(classifyGroupRecord(row, groupSources(), store)).toMatchObject({ result: { state: "needs_review", reasons: ["unverified"] }, eligible: null });
    // A root that is gone, or that the privacy guard covers, does not resolve.
    const gone = group("live-*", join(base, "T-gone"));
    expect(gatherGroupEvidence(gone, groupSources(), store).rootReal).toBeNull();
    const guarded = groupSources({ adapter: { syncState: async () => ({ synced: false }), isPrivacyProtected: () => true } });
    expect(gatherGroupEvidence(group(), guarded, store).rootReal).toBeNull();
  });

  test("the keep list sets aside the member a kept path is or lies in, and a kept root keeps the whole group", () => {
    const row = group();
    for (const name of ["live-a", "live-b", "live-c"]) member(row, name);
    const kept = (...paths: string[]) => groupSources({ keep: { paths: paths.map((path) => matchKey(path)) } });
    expect(gatherGroupEvidence(row, kept(join(temp, "live-a", "deep", "keep-me.txt"), join(temp, "live-b"), join(base, "elsewhere")), store)).toMatchObject({
      keep: false,
      tally: { eligible: 1, eligibleBytes: 100, recent: 0, inUse: 0 },
    });
    // Kept, not in use: with every member kept, nothing names what holds them, and no number stands.
    const all = kept(join(temp, "live-a"), join(temp, "live-b"), join(temp, "live-c", "x"));
    expect(gatherGroupEvidence(row, all, store).tally).toEqual({ eligible: 0, eligibleBytes: 0, recent: 0, inUse: 0 });
    expect(classifyGroupRecord(row, all, store)).toMatchObject({ result: { state: "needs_review", reasons: ["unverified"] }, eligible: null });
    // The root itself, or a folder holding it.
    for (const path of [temp, base, "/"]) {
      expect(gatherGroupEvidence(row, kept(path), store), path).toEqual({ rootReal: temp, rootTrusted: true, keep: true, ownerChecked: true, tally: null });
      expect(classifyGroupRecord(row, kept(path), store), path).toMatchObject({ result: { state: "protected", reasons: ["keep_list"], fix: null }, eligible: null });
    }
    // A sibling whose name starts like the root keeps nothing here.
    expect(gatherGroupEvidence(row, kept(`${temp}-other`, `${temp}-other/live-a`, `${temp}-live-a`), store)).toMatchObject({ keep: false, tally: { eligible: 3 } });
    // Nor does a kept path the root's name merely starts with.
    const longer = join(base, "Tmp-root");
    mkdirSync(longer);
    const other = group("live-*", longer);
    member(other, "live-a");
    expect(gatherGroupEvidence(other, kept(join(base, "Tmp"), join(base, "Tmp-roo")), store)).toMatchObject({ rootReal: longer, keep: false, tally: { eligible: 1 } });
    // A list that could not be trusted says nothing, so nothing is counted.
    expect(gatherGroupEvidence(row, groupSources({ keep: null }), store)).toEqual({ rootReal: temp, rootTrusted: true, keep: null, ownerChecked: true, tally: null });
    expect(classifyGroupRecord(row, groupSources({ keep: null }), store)).toMatchObject({ result: { reasons: ["unverified"] }, eligible: null });
  });

  test("a kept path names a member compared folded on every platform and volume, found among any number of members", () => {
    const row = group();
    // More members than one page of names, the kept one last.
    store.recordTempMembers(
      temp,
      Array.from({ length: 5_001 }, (_, index) => ({ name: `live-${String(index).padStart(5, "0")}`, groupId: row.resourceId, other: false, inode: 10_000 + index, bornMs: OLD, topMtimeMs: OLD })),
      NOW_MS - 1_000,
    );
    member(row, "live-a");
    member(row, "live-Zed");
    // Even where the volume is known to keep case: keeping a case twin too only leaves it alone.
    for (const platform of ["darwin", "linux"] as const) {
      const keeping = (path: string) => groupSources({ context: { ...context(), platform, foldsCase: () => false }, keep: { paths: [matchKey(path)] } });
      expect(gatherGroupEvidence(row, keeping(join(temp, "LIVE-ZED", "notes")), store).tally, platform).toMatchObject({ eligible: 1, eligibleBytes: 100 });
      expect(gatherGroupEvidence(row, keeping(join(temp.toUpperCase(), "live-zed")), store).tally, platform).toMatchObject({ eligible: 1 });
      expect(gatherGroupEvidence(row, keeping(join(temp, "live-Ze")), store).tally, platform).toMatchObject({ eligible: 2 });
    }
  });

  test("a member that holds the Seorak folder, a registered checkout, or the home folder is set aside", () => {
    const row = group();
    for (const name of ["live-store", "live-repo", "live-home", "live-free"]) member(row, name);
    const placed: ClassifierContext = {
      platform: "linux",
      home: join(temp, "live-home", "user"),
      seorakDir: join(temp, "live-store", ".seorak"),
      registeredCheckouts: [join(temp, "live-repo", "checkout"), join(base, "dev", "alpha")],
      foldsCase: () => false,
    };
    expect(gatherGroupEvidence(row, groupSources({ context: placed }), store).tally).toEqual({ eligible: 1, eligibleBytes: 100, recent: 0, inUse: 0 });
    expect(gatherGroupEvidence(row, groupSources(), store).tally).toMatchObject({ eligible: 4 });
    // Spelled in another case or Unicode form, on a volume known to keep case: still set aside.
    const recased: ClassifierContext = {
      ...placed,
      home: join(temp, "LIVE-HOME", "user"),
      seorakDir: join(temp.toUpperCase(), "live-store", ".seorak"),
      registeredCheckouts: [join(temp, "Live-Repo", "checkout")],
    };
    expect(gatherGroupEvidence(row, groupSources({ context: recased }), store).tally).toEqual({ eligible: 1, eligibleBytes: 100, recent: 0, inUse: 0 });
  });

  test("U6b3a N1: a member that holds the Seorak folder, a registered checkout or home as it resolves is set aside, and the group is protected", () => {
    const row = group();
    for (const name of ["live-store", "live-repo", "live-home", "live-free"]) member(row, name);
    // Each written through a link into the temp root, as /tmp is to /private/tmp.
    const link = join(base, "T-link");
    symlinkSync(temp, link);
    const written: ClassifierContext = {
      platform: "darwin",
      home: join(link, "live-home", "user"),
      seorakDir: join(link, "live-store", ".seorak"),
      registeredCheckouts: [join(link, "live-repo", "checkout")],
      foldsCase: () => false,
    };
    // As written only, nothing names a member here.
    expect(gatherGroupEvidence(row, groupSources({ context: written }), store).tally).toMatchObject({ eligible: 4 });
    const resolved: ClassifierContext = {
      ...written,
      resolved: { home: join(temp, "live-home", "user"), seorakDir: join(temp, "live-store", ".seorak"), registeredCheckouts: [join(temp, "live-repo", "checkout")] },
    };
    expect(gatherGroupEvidence(row, groupSources({ context: resolved }), store).tally).toEqual({ eligible: 1, eligibleBytes: 100, recent: 0, inUse: 0 });
    // The root holds them all: the group is protected, for each one alone too.
    expect(classifyGroupRecord(row, groupSources({ context: resolved }), store)).toMatchObject({
      result: { state: "protected", reasons: ["source", "seorak_store", "credential_home"] },
      eligible: null,
    });
    const storeOnly: ClassifierContext = { ...written, resolved: { home: null, seorakDir: join(temp, "live-store", ".seorak"), registeredCheckouts: [] } };
    expect(classifyGroupRecord(row, groupSources({ context: storeOnly }), store)).toMatchObject({ result: { state: "protected", reasons: ["seorak_store"] } });
  });

  test("a process inside a member in another case or Unicode form holds it, on every platform and volume, among any number of members", () => {
    const row = group();
    store.recordTempMembers(
      temp,
      Array.from({ length: 5_001 }, (_, index) => ({ name: `live-${String(index).padStart(5, "0")}`, groupId: row.resourceId, other: false, inode: 20_000 + index, bornMs: OLD, topMtimeMs: OLD })),
      NOW_MS - 1_000,
    );
    for (const name of ["live-a", "live-caf\u00e9", "live-Zed", "live-free"]) member(row, name);
    const held = snapshot({
      cwd: new Map([[1, join(temp, "LIVE-A", "deep")]]),
      text: new Map([[2, [join(temp, "live-cafe\u0301", "bin")]]]),
      open: new Map([[3, [join(temp.toUpperCase(), "live-zed", "log.txt")]], [4, [join(temp, "live-fre")]]]),
    });
    for (const platform of ["darwin", "linux"] as const) {
      const sources = groupSources({ context: { ...context(), platform, foldsCase: () => false }, snapshot: held });
      expect(gatherGroupEvidence(row, sources, store).tally, platform).toEqual({ eligible: 1, eligibleBytes: 100, recent: 0, inUse: 3 });
    }
  });

  test("U6b3a B1 (f): a temp root counts only when the runner may act in it, by owner and mode, and never when the user is unknown", () => {
    const me = process.getuid!();
    const folder = (uid: number, mode: number) => ({ uid, mode: 0o040000 | mode });
    expect(trustedRootStat(folder(me, 0o700), me)).toBe(true);
    expect(trustedRootStat(folder(0, 0o755), me)).toBe(true);
    expect(trustedRootStat(folder(0, 0o1777), me)).toBe(true);
    expect(trustedRootStat(folder(me + 1, 0o700), me)).toBe(false);
    for (const mode of [0o777, 0o775, 0o757, 0o720, 0o702]) expect(trustedRootStat(folder(me, mode), me), mode.toString(8)).toBe(false);
    expect(trustedRootStat(folder(me, 0o1777), me)).toBe(true);
    expect(trustedRootStat(folder(me, 0o700), null)).toBe(false);
    const row = group();
    member(row, "live-a");
    const mode = lstatSync(temp).mode & 0o7777;
    try {
      chmodSync(temp, 0o777);
      expect(gatherGroupEvidence(row, groupSources(), store)).toMatchObject({ rootTrusted: false, tally: { eligible: 1 } });
      expect(classifyGroupRecord(row, groupSources(), store)).toMatchObject({ result: { state: "needs_review", reasons: ["unverified"] }, eligible: null });
      chmodSync(temp, mode);
      expect(gatherGroupEvidence(row, groupSources({ uid: null }), store)).toMatchObject({ rootTrusted: false });
      expect(gatherGroupEvidence(row, groupSources({ uid: me + 1 }), store)).toMatchObject({ rootTrusted: false });
      expect(classifyGroupRecord(row, groupSources(), store)).toMatchObject({ result: { state: "safe" }, eligible: 1 });
    } finally {
      chmodSync(temp, mode);
    }
  });

  test("an owner no listing checked, the other entries, and a count that cannot be read are never counted as eligible", () => {
    const row = group();
    member(row, "live-a");
    // The discovery context did not know the user: absent or false, the members' owner was never checked.
    for (const over of [{}, { membersOwnerChecked: false }]) {
      const unchecked = sources({ owners: noOwners(), ...over });
      expect(gatherGroupEvidence(row, unchecked, store)).toMatchObject({ ownerChecked: false, tally: { eligible: 1 } });
      expect(classifyGroupRecord(row, unchecked, store)).toMatchObject({ result: { state: "needs_review", reasons: ["unverified"], fix: null }, eligible: null, eligibleBytes: null });
    }
    const other = group(null);
    member(other, "random-thing");
    expect(gatherGroupEvidence(other, groupSources(), store)).toEqual({ rootReal: temp, rootTrusted: true, keep: false, ownerChecked: true, tally: null });
    expect(classifyGroupRecord(other, groupSources(), store)).toMatchObject({ result: { state: "needs_review", reasons: ["owner_unknown"], fix: null }, eligible: null });
    const failing = { listTempMembers: store.listTempMembers.bind(store), tempGroupEligibility: () => { throw new Error("busy"); } };
    expect(gatherGroupEvidence(row, groupSources(), failing)).toEqual({ rootReal: temp, rootTrusted: true, keep: false, ownerChecked: true, tally: null });
    // A row that is no group has no group evidence, and its classification is refused.
    expect(gatherGroupEvidence(cacheRow(), groupSources(), store)).toEqual({ rootReal: null, rootTrusted: false, keep: null, ownerChecked: true, tally: null });
    expect(() => classifyGroupRecord(cacheRow(), groupSources(), store)).toThrow();
  });

  test("classifyResourceNow answers for a group row from its members, with the group's fingerprint", async () => {
    const row = group();
    member(row, "live-a");
    const answer = await classifyResourceNow(store, row.resourceId, groupSources());
    expect(answer).toEqual({
      state: "safe",
      reasons: ["unreferenced_temp"],
      fingerprint: groupFingerprint({ ruleId: "S1", root: temp, pattern: "live-*", state: "safe", reasons: ["unreferenced_temp"] }),
      checkedAt: iso(NOW_MS),
      fix: "clean",
      prevent: null,
    });
    expect(await classifyResourceNow(store, row.resourceId, sources())).toMatchObject({ state: "needs_review", reasons: ["unverified"], fix: null });
  });

  describe("re-check of 344c033c, B1: the runner's owner check, asked of each member at the count's clock", () => {
    const SESSION = "0f3c9a52-7d1e-4b8a-9c3d-2e5f6a7b8c9d";
    const projects = () => join(home, ".claude", "projects");
    const open = { isProtected: () => false };
    /** A Claude Code project folder for `path`, holding one transcript `id` last written at `atMs`. */
    function transcript(path: string, atMs: number, id = SESSION, folderName = claudeProjectFolderName(path)): void {
      const folder = join(projects(), folderName);
      mkdirSync(folder, { recursive: true });
      const file = join(folder, `${id}.jsonl`);
      writeFileSync(file, "{}\n");
      utimesSync(file, new Date(atMs), new Date(atMs));
    }
    /** A history that was read and holds no session: a recorded session that is no longer fresh is then not live. */
    const history = { sessions: () => new Map(), recentSessions: () => [], readFailed: () => false };
    const facts = (over: Partial<NonNullable<EvidenceSources["owners"]>> = {}): NonNullable<EvidenceSources["owners"]> => ({
      ...noOwners(),
      projectNames: readProjectNames(home, open),
      history,
      ...over,
    });

    test("a member a live session owns is held and adds in_use, one the check cannot rule out is held and adds nothing, each as ownerVerdict answers", () => {
      const row = group();
      const names = ["live-own", "live-link", "live-ok"];
      for (const name of names) member(row, name);
      transcript(join(temp, "live-own"), NOW_MS - 5_000);
      // A matching project folder that is a link is never listed through, so the check cannot rule out an owner.
      mkdirSync(join(base, "elsewhere"));
      symlinkSync(join(base, "elsewhere"), join(projects(), claudeProjectFolderName(join(temp, "live-link"))));
      const owners = facts();
      // The runner's own answers, asked of the path, owner and agent it gives a group member.
      const runner = Object.fromEntries(names.map((name) => [name, ownerVerdict(join(temp, name), row.owner, { ...owners, nowMs: NOW_MS }, null)]));
      expect(runner).toEqual({ "live-own": "owner_live", "live-link": "in_use_unknown", "live-ok": null });
      expect(gatherGroupEvidence(row, groupSources({ owners }), store).tally).toEqual({ eligible: 1, eligibleBytes: 100, recent: 0, inUse: 1 });
      expect(classifyGroupRecord(row, groupSources({ owners }), store)).toMatchObject({ result: { state: "safe", reasons: ["unreferenced_temp"] }, eligible: 1 });
      // At the count's own clock: once the transcript is no longer fresh, nothing holds that member.
      const later = () => NOW_MS + IDLE_THRESHOLD_MS;
      expect(ownerVerdict(join(temp, "live-own"), row.owner, { ...owners, nowMs: later() }, null)).toBeNull();
      expect(gatherGroupEvidence(row, groupSources({ owners, now: later }), store).tally).toEqual({ eligible: 2, eligibleBytes: 200, recent: 0, inUse: 0 });
    });

    test("a group whose only quiet member a live session owns is in use; one whose owners cannot be ruled out is unverified", () => {
      const row = group();
      member(row, "live-own");
      transcript(join(temp, "live-own"), NOW_MS - 5_000);
      expect(classifyGroupRecord(row, groupSources({ owners: facts() }), store)).toMatchObject({
        result: { state: "needs_review", reasons: ["in_use"] },
        eligible: 0,
        eligibleBytes: 0,
      });
      // A projects folder that could not be read, no process table, or no facts at all: no member's owner is ruled out.
      const { owners: _absent, ...withoutOwners } = groupSources();
      for (const held of [groupSources({ owners: facts({ projectNames: null }) }), groupSources({ owners: facts({ hosts: null }) }), withoutOwners]) {
        expect(gatherGroupEvidence(row, held, store).tally).toEqual({ eligible: 0, eligibleBytes: 0, recent: 0, inUse: 0 });
        expect(classifyGroupRecord(row, held, store)).toMatchObject({ result: { reasons: ["unverified"] }, eligible: null });
      }
      // The group's own recorded session, its host running, holds every member, as the runner's check passes it.
      const owned = { ...row, owner: { ...row.owner, sessionId: SESSION, state: "unknown" as const } };
      member(owned, "live-other");
      const hosts = { live: new Set([SESSION]), bound: new Set([SESSION]) };
      expect(ownerVerdict(join(temp, "live-other"), owned.owner, { ...facts({ hosts }), nowMs: NOW_MS }, null)).toBe("owner_live");
      expect(gatherGroupEvidence(owned, groupSources({ owners: facts({ hosts }) }), store).tally).toEqual({ eligible: 0, eligibleBytes: 0, recent: 0, inUse: 2 });
    });

    test("the project names narrowed to a root are every name ownerVerdict could match for a member of it, over case, the sharp s, Unicode form and past 200 characters", () => {
      // The last root is given in NFC, and its NFD spelling encodes differently (audit of B1, L2).
      const roots = [temp, join(base, "Tmp-Root"), join(base, "Stra\u00dfe-\u1e9e"), join(base, "L".repeat(180), "Deep"), join(base, "Caf\u00e9-\u00c5")];
      const members = ["live-a", "LIVE-B", "live-\u00df", "live-\u1e9e", `live-${"x".repeat(150)}`];
      // Claude Code keeps 200 characters of a longer encoding, then a dash and a hash.
      const cut = (encoded: string) => (encoded.length > 200 ? `${encoded.slice(0, 200)}-h${encoded.length}` : encoded);
      const kinds: Record<string, (encoded: string) => string> = {
        as: (e) => e,
        // Each spelling differs from the others in more than case, so a volume that ignores case keeps them apart.
        upper: (e) => `${e.toUpperCase()}-U`,
        sibling: (e) => `${e}2`,
        sharp: (e) => `${e}\u00df`,
        capitalSharp: (e) => `${e}-\u1e9e`,
        shorter: (e) => e.slice(0, -1),
        before: (e) => `\u1e9e${e}`,
      };
      const kindOf = new Map<string, string>();
      // One folder for names a volume that ignores case and Unicode form would take for one.
      const seen = new Set<string>();
      const add = (folder: string, kind: string) => {
        const key = folder.normalize("NFC").toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        kindOf.set(folder, kind);
      };
      let id = 0;
      // Folders encoded from each Unicode form of each root, as Claude Code encodes the path its process was given.
      const otherForm = new Set<string>();
      for (const given of roots) {
        for (const root of new Set([given, given.normalize("NFC"), given.normalize("NFD")])) {
          const before = kindOf.size;
          for (const kind of ["as", "upper"]) add(cut(kinds[kind]!(claudeProjectFolderName(root))), `root-${kind}`);
          for (const name of members) {
            for (const [kind, spell] of Object.entries(kinds)) add(cut(spell(claudeProjectFolderName(join(root, name)))), kind);
          }
          if (root !== given) for (const folder of [...kindOf.keys()].slice(before)) otherForm.add(folder);
        }
      }
      for (const folder of kindOf.keys()) {
        id += 1;
        transcript("", NOW_MS - 60 * DAY, `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`, folder);
      }
      const all = readProjectNames(home, open)!;
      expect(all.length).toBe(kindOf.size);
      expect(ownerProjectNames(temp, null)).toBeNull();
      const matchedKinds = new Set<string>();
      let matchedCut = false;
      let matchedOtherForm = false;
      for (const root of roots) {
        const narrowed = ownerProjectNames(root, all)!;
        expect(narrowed.length, root).toBeLessThan(all.length);
        for (const name of members) {
          const path = join(root, name);
          for (const folder of all) {
            const one = ownerCandidates(path, home, [folder], NOW_MS);
            if (one === null || one.ids.length === 0) continue;
            matchedKinds.add(kindOf.get(folder)!);
            if (folder.length > 200) matchedCut = true;
            if (otherForm.has(folder)) matchedOtherForm = true;
            expect(narrowed, `${folder} for ${path}`).toContain(folder);
          }
          expect(ownerCandidates(path, home, narrowed, NOW_MS), path).toEqual(ownerCandidates(path, home, all, NOW_MS));
        }
      }
      // Each spelling that can match did, so the checks above are not empty: case, a longer sibling, both sharp s spellings,
      // and a name cut past 200 characters. A name that starts with anything else never matched.
      for (const kind of ["as", "upper", "sibling", "sharp", "capitalSharp"]) expect(matchedKinds, kind).toContain(kind);
      expect(matchedKinds.has("before")).toBe(false);
      expect(matchedCut).toBe(true);
      expect(otherForm.size).toBeGreaterThan(0);
      expect(matchedOtherForm).toBe(true);
    });
  });
});
