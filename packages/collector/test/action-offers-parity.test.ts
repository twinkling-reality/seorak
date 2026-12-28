/*
 * The runner refuses, from what a row is, exactly what offers.ts withholds
 * (U7w, U7w2). The runner reads offers.ts's facts, but in its own order and
 * beside checks of its own, so this file drives the real runner and holds it
 * to offers.ts's answers in both directions: a runner refusing more fails here
 * as surely as one refusing less.
 *
 * Each case is queued as a real request against a ledger row, and a fake
 * classifier says again what the row says, so every request reaches the
 * runner's own checks. A request offers.ts allows must get past them: a trash
 * stops at a trash tool the run cannot trust, and a clean, clear_lock or
 * remove_worktree at a run whose item limit is spent, one run each. A request
 * offers.ts withholds for what the row is must be refused `not_built` or
 * `not_offered` first. One it withholds for the row's live owner (U7w3) is
 * refused `owner_live`, past every check of what the row is. Nothing is
 * removed, and no tool starts: the one function that starts tools throws
 * here, and git is a path to nothing.
 *
 * Every run is confined to its own sandbox (fixtures/actions/sandbox.ts).
 */
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import {
  RESOURCE_ACTION_LIMITS,
  RESOURCE_NEEDS_REVIEW_REASONS,
  type ResourceKind,
  type ResourceReason,
  type ResourceTool,
} from "@seorak/types";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { writeActionRequest, type ActionRequestFile } from "../src/actions/inbox.ts";
import { agentDataPatterns } from "../src/actions/kinds.ts";
import type { ReadIo } from "../src/actions/remove.ts";
import { runReclaim, type ReclaimRunOptions, type RequestSummary } from "../src/actions/runner.ts";
import { readOrCreateSalt } from "../src/git.ts";
import { resourceRefFor, servedResourceFingerprintFor } from "../src/local-resource-queries.ts";
import { enabledRules, expandBraces } from "../src/resources/catalog.ts";
import { catalogEntryFor, classify, classifyGroup } from "../src/resources/classifier.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import type { ResourceLocation } from "../src/resources/model.ts";
import { FIX_REFUSED_REASONS, TRASH_KINDS, cleanOffered, cleanRefusal, clearLockOffered, removeWorktreeOffered, trashOffered } from "../src/resources/offers.ts";
import type { ResourceClassifier } from "../src/resources/query.ts";
import { openResourceStore, type ResourceRecord } from "../src/resources/store.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";
import { IGNORED, goodEvidence } from "./fixtures/resources/ask.ts";
import { sampleRecord } from "./fixtures/resources/records.ts";

vi.mock("../src/resources/platform/exec.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/resources/platform/exec.ts")>();
  return {
    ...actual,
    runCapture: () => {
      throw new Error("a parity run started a tool");
    },
  };
});

const DAY_MS = 24 * 60 * 60_000;
const NOW = new Date(Math.ceil(Date.now() / 1_000) * 1_000 + 8 * DAY_MS);
const STORED_FINGERPRINT = "c".repeat(64);
const LIVE_OWNER: ResourceRecord["owner"] = { sessionId: "s-live", agent: "claude-code", attribution: "lineage", state: "live", command: null };
/** Not an absolute path, so the run never trusts it and never starts it. */
const UNTRUSTED_TOOL = { file: "trash-not-absolute", ownerUid: 0 };

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => {
  sb.restore();
});

interface Case {
  name: string;
  action: "clean" | "trash" | "clear_lock" | "remove_worktree";
  kind: ResourceKind;
  tool: ResourceTool;
  /** A path under the sandbox home, made as a folder; a temp group; or a process. */
  at: string | { group: string | null } | { process: number };
  ruleId?: string;
  pattern?: string | null;
  reasons: ResourceReason[];
  /** The stored owner; the fixture's `unknown`, which holds nothing, unless a case names one. */
  owner?: ResourceRecord["owner"];
}

/** The ledger row a case stands for, as the scan would have stored it. */
function ledgerRow(item: Case): ResourceRecord {
  let location: ResourceLocation;
  let folder: string;
  if (typeof item.at === "string") {
    folder = join(sb.home, item.at);
    location = { type: "path", path: folder };
  } else if ("group" in item.at) {
    folder = sb.tmp;
    location = { type: "group", root: sb.tmp, pattern: item.at.group };
  } else {
    folder = sb.home;
    location = { type: "process", pid: item.at.process, startedAtMs: NOW.getTime() - DAY_MS };
  }
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const stats = lstatSync(folder);
  const machine = item.kind === "cache" || item.kind === "agent_data" || item.kind === "temp_dir";
  return sampleRecord({
    resourceId: resourceIdFor(item.kind, location),
    kind: item.kind,
    tool: item.tool,
    scope: machine ? "machine" : "project",
    repoId: machine ? null : "repo-a",
    location,
    root: location.type === "group" ? sb.tmp : folder,
    device: location.type === "process" ? null : stats.dev,
    inode: location.type === "process" ? null : stats.ino,
    ruleId: item.ruleId ?? null,
    pattern: item.pattern ?? null,
    ...(item.owner === undefined ? {} : { owner: item.owner }),
    classification: {
      state: item.action === "clean" ? "safe" : "needs_review",
      reasons: item.reasons,
      checkedAt: NOW.toISOString(),
      fingerprint: STORED_FINGERPRINT,
    },
    fix: item.action,
    ...(location.type === "group" ? { group: { members: 0, measuredMembers: 0, eligible: null, eligibleBytes: null } } : {}),
  });
}

/** Say again what the row says, so the request reaches the runner's own checks. */
const sayAgain: ResourceClassifier = (record, at) => ({
  state: record.classification.state,
  reasons: record.classification.reasons,
  fingerprint: STORED_FINGERPRINT,
  checkedAt: at.toISOString(),
  fix: record.fix,
  prevent: null,
});

/**
 * The reads a run is handed: the folders above the sandbox read as root's,
 * mode 0755, as on a default macOS temp folder; everything else as it is.
 */
function sandboxIo(): ReadIo {
  const above = (at: string) => at !== sb.root && (at === sep || sb.root.startsWith(`${at}${sep}`));
  return {
    lstat: (at) => {
      const stats = lstatSync(at);
      if (!above(at)) return stats;
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { uid: 0, mode: (stats.mode & 0o170000) | 0o755 });
    },
    readdir: (at) => readdirSync(at),
  };
}

/** Every request in a file has its own ref, across runs too. */
let requestCount = 0;

/**
 * Queue every case, run once, and give each case's record and summary. With
 * `maxItems: 0`, an offered clean, clear_lock or remove_worktree stops at the
 * run's item limit, the first thing each does, and ends the run: queue one per
 * run (`runEach`). The classifier says again what the row says unless one is
 * given, and each request carries the fingerprint `fingerprintOf` gives for its
 * row, the stored one unless given.
 */
async function runAll(
  cases: readonly Case[],
  platform: "darwin" | "linux",
  limits: { maxItems?: number; classifier?: ResourceClassifier; fingerprintOf?: (record: ResourceRecord) => string } = {},
): Promise<Array<{ item: Case; record: ResourceRecord; summary: RequestSummary }>> {
  const opened = openResourceStore({ directory: sb.seorak });
  if (!opened.ok) throw new Error(opened.reason);
  const records: ResourceRecord[] = [];
  try {
    opened.store.writeState("pass", { completedAt: NOW.toISOString() }, NOW.toISOString());
    for (const item of cases) {
      const record = ledgerRow(item);
      opened.store.upsertResource(record);
      records.push(record);
    }
  } finally {
    opened.store.close();
  }
  const salt = readOrCreateSalt(sb.seorak);
  const refs = cases.map((item, i) => {
    const record = records[i]!;
    const request: ActionRequestFile = {
      version: 1,
      requestRef: `req_${(requestCount + i + 1).toString(16).padStart(32, "0")}`,
      queuedAt: new Date(NOW.getTime() - 1_000).toISOString(),
      expiresAt: new Date(NOW.getTime() - 1_000 + RESOURCE_ACTION_LIMITS.requestLifetimeMs).toISOString(),
      source: "http",
      action: item.action,
      resourceRef: resourceRefFor(salt, record.resourceId),
      resourceId: record.resourceId,
      fingerprint: servedResourceFingerprintFor(salt, limits.fingerprintOf?.(record) ?? STORED_FINGERPRINT),
      acknowledged: (item.action === "clean" ? [] : item.reasons) as never,
    };
    writeActionRequest(sb.seorak, request);
    return request.requestRef;
  });
  requestCount += cases.length;
  const options: ReclaimRunOptions = {
    directory: sb.seorak,
    home: sb.home,
    tempRoot: sb.tmp,
    configuredRoots: [sb.tmp, sb.home],
    registeredCheckouts: [],
    platform,
    env: {},
    pid: process.pid,
    ppid: 1,
    now: () => NOW,
    classifier: limits.classifier ?? sayAgain,
    snapshot: async () => ({ takenAtMs: NOW.getTime(), processes: [], cwd: new Map(), text: new Map(), open: new Map() }),
    processTable: async () => [],
    processAlive: async () => false,
    io: sandboxIo(),
    trashTool: UNTRUSTED_TOOL,
    // No git runs: a fence behind the item limit.
    git: join(sb.root, "no-git-here"),
    ...(limits.maxItems === undefined ? {} : { max: { items: limits.maxItems } }),
  };
  const result = await runReclaim(options);
  expect(result.error).toBeNull();
  expect(result.refused).toBeNull();
  return cases.map((item, i) => {
    const summary = result.requests.find((one) => one.requestRef === refs[i]);
    if (summary === undefined) throw new Error(`no summary for ${item.name}`);
    return { item, record: records[i]!, summary };
  });
}

/** Each case in a run of its own, its item limit spent, so an offered one stops before anything is read or written. */
async function runEach(cases: readonly Case[], platform: "darwin" | "linux") {
  const results: Awaited<ReturnType<typeof runAll>> = [];
  for (const item of cases) results.push(...(await runAll([item], platform, { maxItems: 0 })));
  return results;
}

const stoppedPastEveryCheck = { outcome: "bounded", reason: "item_limit" };

const refusedForWhatItIs = (summary: RequestSummary) =>
  summary.outcome === "skipped" && (summary.reason === "not_built" || summary.reason === "not_offered");

/** A name the pattern's last segment matches: a wildcard stands for `x`, braces for their first spelling. */
function namedFor(pattern: string): string {
  const one = expandBraces(pattern)[0]!;
  return one.slice(one.lastIndexOf("/") + 1).replace(/[*?]/g, "x");
}

describe.each(["darwin", "linux"] as const)("clean on %s: the runner refuses exactly the rows offers.ts gives no clean", (platform) => {
  test("every catalog entry of the platform, a row with no entry, and a cache no entry names", async () => {
    const cases: Case[] = [];
    for (const rule of enabledRules(platform)) {
      rule.entries.forEach((entry, i) => {
        if (!entry.platforms.includes(platform)) return;
        const pattern = entry.roots[0]!;
        cases.push({
          name: `${rule.id} ${entry.tool} ${pattern}`,
          action: "clean",
          kind: rule.kind,
          tool: entry.tool,
          at: join("entries", `${rule.id}-${i}`, namedFor(pattern)),
          ruleId: rule.id,
          pattern,
          reasons: [entry.safeReasons[0] ?? "rebuilds_from_source"],
        });
      });
    }
    cases.push(
      { name: "dependencies, no entry", action: "clean", kind: "dependencies", tool: "npm", at: "dev/app/node_modules", pattern: "<repo>/**/node_modules", reasons: ["restores_from_lockfile"] },
      { name: "a cache no entry names", action: "clean", kind: "cache", tool: "maven", at: "unnamed/repository", reasons: ["refetches_from_registry"] },
    );
    const context = { platform, home: sb.home, seorakDir: sb.seorak, registeredCheckouts: [] };
    const results = await runEach(cases, platform);
    const both = new Set<boolean>();
    for (const { item, record, summary } of results) {
      const offered = cleanRefusal(record, catalogEntryFor(record, context)) === null;
      both.add(offered);
      if (offered) expect(summary, item.name).toMatchObject(stoppedPastEveryCheck);
      else expect(refusedForWhatItIs(summary), `${item.name}: ${summary.reason}`).toBe(true);
    }
    // Both answers occur, so neither side can pass by always saying one thing.
    expect(both).toEqual(new Set([true, false]));
  });

  test("a temp group with no pattern is offered nothing and refused; one with a pattern gets past every check of what it is, to its live owner", async () => {
    const results = await runAll(
      [
        { name: "group, no pattern", action: "clean", kind: "temp_dir", tool: "unknown", at: { group: null }, ruleId: "S1", reasons: ["unreferenced_temp"], owner: LIVE_OWNER },
        // A group with no members is done with nothing done under a spent item limit, so its live owner stops it instead.
        { name: "group, a pattern", action: "clean", kind: "temp_dir", tool: "test-harness", at: { group: "vitest-*" }, ruleId: "S1", pattern: "$TMP/vitest-*", reasons: ["unreferenced_temp"], owner: LIVE_OWNER },
      ],
      platform,
    );
    const [unnamed, named] = results;
    expect(classifyGroup(unnamed!.record, undefined as never, { platform, home: sb.home, seorakDir: sb.seorak, registeredCheckouts: [], foldsCase: () => null }, NOW).result.fix).toBeNull();
    expect(unnamed!.summary).toMatchObject({ outcome: "skipped", reason: "not_offered" });
    expect(named!.summary).toMatchObject({ outcome: "skipped", reason: "owner_live" });
  });
});

describe("trash: the runner refuses exactly the rows offers.ts gives no trash", () => {
  const trashCases = (): Case[] => [
    { name: "dependencies", action: "trash", kind: "dependencies", tool: "npm", at: "dev/app/node_modules", pattern: "<repo>/**/node_modules", reasons: ["not_reproducible"] },
    { name: "dependencies, synced", action: "trash", kind: "dependencies", tool: "npm", at: "dev/synced/node_modules", pattern: "<repo>/**/node_modules", reasons: ["not_reproducible", "synced"] },
    // One row per review reason, so the runner refusing any reason offers.ts allows fails here.
    ...RESOURCE_NEEDS_REVIEW_REASONS.map(
      (reason): Case => ({ name: `dependencies, only ${reason}`, action: "trash", kind: "dependencies", tool: "npm", at: `dev/reason-${reason}/node_modules`, pattern: "<repo>/**/node_modules", reasons: [reason] }),
    ),
    { name: "a cache", action: "trash", kind: "cache", tool: "maven", at: ".m2/repository", ruleId: "S6", pattern: "~/.m2/repository", reasons: ["unverified"] },
    { name: "a cache holding credentials", action: "trash", kind: "cache", tool: "maven", at: "creds/repository", reasons: ["holds_credentials", "unverified"] },
    { name: "a build folder", action: "trash", kind: "build_output", tool: "unknown", at: "dev/app/dist", pattern: "<repo>/**/dist", reasons: ["dirty"] },
    { name: "a standalone worktree", action: "trash", kind: "worktree", tool: "claude-code", at: "dev/app/.claude/worktrees/wt", pattern: "<repo>/worktree", reasons: ["unverified"] },
    { name: "a temp path row", action: "trash", kind: "temp_dir", tool: "test-harness", at: "tmp-row/vitest-a", reasons: ["unverified"] },
    { name: "agent data with no pattern", action: "trash", kind: "agent_data", tool: "claude-code", at: "agent/none", reasons: ["only_copy"] },
    ...agentDataPatterns("darwin").map(
      (pattern): Case => ({
        name: `agent data ${pattern}`,
        action: "trash",
        kind: "agent_data",
        tool: "unknown",
        at: join("agents", pattern.replace(/^~\//, "").replace(/\*/g, "x")),
        pattern,
        reasons: ["only_copy"],
      }),
    ),
  ];

  test("on darwin", async () => {
    const results = await runAll(trashCases(), "darwin");
    const both = new Set<boolean>();
    const offeredKinds = new Set<ResourceKind>();
    const offeredReasons = new Set<ResourceReason>();
    for (const { item, record, summary } of results) {
      const offered = trashOffered(record, record.classification.reasons, "darwin", catalogEntryFor(record, { platform: "darwin" }));
      both.add(offered);
      if (offered) {
        offeredKinds.add(record.kind);
        for (const reason of record.classification.reasons) offeredReasons.add(reason);
        expect(summary, item.name).toMatchObject({ outcome: "skipped", reason: "trash_unavailable" });
      } else expect(refusedForWhatItIs(summary), `${item.name}: ${summary.reason}`).toBe(true);
    }
    expect(both).toEqual(new Set([true, false]));
    // Every kind and every review reason offers.ts allows a trash for is asked of the runner here.
    expect([...TRASH_KINDS].filter((kind) => !offeredKinds.has(kind))).toEqual([]);
    expect(RESOURCE_NEEDS_REVIEW_REASONS.filter((reason) => !(FIX_REFUSED_REASONS.trash as readonly string[]).includes(reason) && !offeredReasons.has(reason))).toEqual([]);
  });

  test("on linux, where nothing is offered and everything is refused", async () => {
    const results = await runAll(trashCases(), "linux");
    for (const { item, record, summary } of results) {
      expect(trashOffered(record, record.classification.reasons, "linux", catalogEntryFor(record, { platform: "linux" })), item.name).toBe(false);
      expect(refusedForWhatItIs(summary), `${item.name}: ${summary.reason}`).toBe(true);
    }
  });
});

describe("clear_lock and remove_worktree: the runner refuses exactly the rows offers.ts gives neither", () => {
  const worktree = (name: string, action: Case["action"], reasons: ResourceReason[], at: Case["at"] = `dev/app/.claude/worktrees/${name}`): Case => ({
    name,
    action,
    kind: "worktree",
    tool: "claude-code",
    at,
    pattern: "<repo>/worktree",
    reasons,
  });

  test("clear_lock, on darwin: a worktree path row only; never one at another location, which no longer reads done with nothing done", async () => {
    const results = await runEach(
      [
        worktree("locked", "clear_lock", ["stale_lock"]),
        worktree("at a process", "clear_lock", ["stale_lock"], { process: 4_321 }),
        { name: "a dependency folder", action: "clear_lock", kind: "dependencies", tool: "npm", at: "dev/app/node_modules", pattern: "<repo>/**/node_modules", reasons: ["stale_lock"] },
        { name: "a temp group", action: "clear_lock", kind: "temp_dir", tool: "test-harness", at: { group: "vitest-*" }, ruleId: "S1", pattern: "$TMP/vitest-*", reasons: ["stale_lock"] },
      ],
      "darwin",
    );
    for (const { item, record, summary } of results) {
      if (clearLockOffered(record, "darwin")) expect(summary, item.name).toMatchObject(stoppedPastEveryCheck);
      else expect(refusedForWhatItIs(summary), `${item.name}: ${summary.outcome} ${summary.reason}`).toBe(true);
    }
    expect(results.map(({ record }) => clearLockOffered(record, "darwin"))).toEqual([true, false, false, false]);
    expect(results[1]!.summary).toMatchObject({ outcome: "skipped", reason: "not_built" });
  });

  test("clear_lock, on darwin: a locked worktree with each review reason beside its lock, none of which refuses it", async () => {
    const results = await runEach(
      RESOURCE_NEEDS_REVIEW_REASONS.map((reason) => worktree(`locked and ${reason}`, "clear_lock", reason === "stale_lock" ? ["stale_lock"] : ["stale_lock", reason])),
      "darwin",
    );
    // clear_lock is refused over no reason, so offers.ts holds no list for it.
    expect(Object.keys(FIX_REFUSED_REASONS)).not.toContain("clear_lock");
    for (const { item, record, summary } of results) {
      expect(clearLockOffered(record, "darwin"), item.name).toBe(true);
      expect(summary, item.name).toMatchObject(stoppedPastEveryCheck);
    }
  });

  test("remove_worktree, on darwin: one row per review reason, never over a synced one, and only a worktree path row", async () => {
    const results = await runEach(
      [
        ...RESOURCE_NEEDS_REVIEW_REASONS.map((reason) => worktree(`only ${reason}`, "remove_worktree", [reason])),
        worktree("at a process", "remove_worktree", ["unverified"], { process: 4_321 }),
        { name: "a dependency folder", action: "remove_worktree", kind: "dependencies", tool: "npm", at: "dev/app/node_modules", pattern: "<repo>/**/node_modules", reasons: ["unverified"] },
      ],
      "darwin",
    );
    const offeredReasons = new Set<ResourceReason>();
    const both = new Set<boolean>();
    for (const { item, record, summary } of results) {
      const offered = removeWorktreeOffered(record, record.classification.reasons, "darwin");
      both.add(offered);
      if (offered) {
        for (const reason of record.classification.reasons) offeredReasons.add(reason);
        expect(summary, item.name).toMatchObject(stoppedPastEveryCheck);
      } else expect(refusedForWhatItIs(summary), `${item.name}: ${summary.outcome} ${summary.reason}`).toBe(true);
    }
    expect(both).toEqual(new Set([true, false]));
    // Every review reason offers.ts allows a remove_worktree over is asked of the runner here.
    expect(RESOURCE_NEEDS_REVIEW_REASONS.filter((reason) => !(FIX_REFUSED_REASONS.remove_worktree as readonly string[]).includes(reason) && !offeredReasons.has(reason))).toEqual([]);
  });

  test("on linux, where neither is offered and both are refused", async () => {
    const results = await runEach([worktree("locked", "clear_lock", ["stale_lock"]), worktree("plain", "remove_worktree", ["unverified"])], "linux");
    for (const { item, record, summary } of results) {
      expect(item.action === "clear_lock" ? clearLockOffered(record, "linux") : removeWorktreeOffered(record, record.classification.reasons, "linux"), item.name).toBe(false);
      expect(refusedForWhatItIs(summary), `${item.name}: ${summary.outcome} ${summary.reason}`).toBe(true);
    }
  });
});

describe("a live owner: offers.ts withholds every fix, and the runner refuses each owner_live past every check of what the row is (U7w3)", () => {
  const cases = (owner: ResourceRecord["owner"] | undefined): Case[] => [
    { name: "clean", action: "clean", kind: "dependencies", tool: "npm", at: "dev/app/node_modules", pattern: "<repo>/**/node_modules", reasons: ["restores_from_lockfile"], ...(owner === undefined ? {} : { owner }) },
    { name: "trash", action: "trash", kind: "dependencies", tool: "npm", at: "dev/trash/node_modules", pattern: "<repo>/**/node_modules", reasons: ["unverified"], ...(owner === undefined ? {} : { owner }) },
    { name: "clear_lock", action: "clear_lock", kind: "worktree", tool: "claude-code", at: "dev/app/.claude/worktrees/locked", pattern: "<repo>/worktree", reasons: ["stale_lock"], ...(owner === undefined ? {} : { owner }) },
    { name: "remove_worktree", action: "remove_worktree", kind: "worktree", tool: "claude-code", at: "dev/app/.claude/worktrees/plain", pattern: "<repo>/worktree", reasons: ["unverified"], ...(owner === undefined ? {} : { owner }) },
  ];
  const offered = (record: ResourceRecord, action: Case["action"], platform: "darwin" | "linux") => {
    const entry = catalogEntryFor(record, { platform });
    const reasons = record.classification.reasons;
    if (action === "clean") return cleanOffered(record, entry, platform);
    if (action === "trash") return trashOffered(record, reasons, platform, entry);
    if (action === "clear_lock") return clearLockOffered(record, platform);
    return removeWorktreeOffered(record, reasons, platform);
  };

  test("on darwin, each fix: offered to the row while its owner is not live, withheld and refused owner_live while it is", async () => {
    // With the fixture's owner, each is offered and stops past every check: a trash at the untrusted tool, the rest at the spent item limit.
    for (const { item, record, summary } of await runEach(cases(undefined), "darwin")) {
      expect(offered(record, item.action, "darwin"), item.name).toBe(true);
      expect(summary, item.name).toMatchObject(item.action === "trash" ? { outcome: "skipped", reason: "trash_unavailable" } : stoppedPastEveryCheck);
    }
    // The same rows with a live owner, all in one run: none stops the run, as each is refused before it acts.
    for (const { item, record, summary } of await runAll(cases(LIVE_OWNER), "darwin")) {
      expect(offered(record, item.action, "darwin"), item.name).toBe(false);
      expect(summary, item.name).toMatchObject({ outcome: "skipped", reason: "owner_live" });
    }
  });

  test("on linux, a clean: offered while its owner is not live, withheld and refused owner_live while it is", async () => {
    const [clean] = cases(undefined);
    const [unowned] = await runEach([clean!], "linux");
    expect(offered(unowned!.record, "clean", "linux")).toBe(true);
    expect(unowned!.summary).toMatchObject(stoppedPastEveryCheck);
    const [live] = await runAll([{ ...clean!, owner: LIVE_OWNER }], "linux");
    expect(offered(live!.record, "clean", "linux")).toBe(false);
    expect(live!.summary).toMatchObject({ outcome: "skipped", reason: "owner_live" });
  });
});

describe("under the real classifier, a row whose owner went live after the click is refused owner_live, never not_offered or state_changed (L8, answer A)", () => {
  /** Every check ran and passed; the lockfile is tracked for the safe folder and not for the one to review. */
  const evidenceFor = (record: ResourceRecord) => {
    const path = record.location.type === "path" ? record.location.path : "";
    return goodEvidence(path, { restore: { source: "lockfile", tracked: path.includes(`${sep}safe${sep}`) }, build: IGNORED });
  };
  /** classify() itself, the classifier's own decision, over that evidence. */
  const real: ResourceClassifier = (record, at) =>
    classify(record, evidenceFor(record), { platform: "darwin", home: sb.home, seorakDir: sb.seorak, registeredCheckouts: [], foldsCase: () => null }, at);
  const cases = (owner: ResourceRecord["owner"] | undefined): Case[] => [
    { name: "a safe dependency folder, offered clean", action: "clean", kind: "dependencies", tool: "npm", at: "dev/safe/node_modules", pattern: "<repo>/**/node_modules", reasons: ["restores_from_lockfile"], ...(owner === undefined ? {} : { owner }) },
    { name: "a dependency folder to review, offered trash", action: "trash", kind: "dependencies", tool: "npm", at: "dev/review/node_modules", pattern: "<repo>/**/node_modules", reasons: ["not_reproducible"], ...(owner === undefined ? {} : { owner }) },
  ];

  test("each is queued with the fingerprint the click saw; its owner goes live, which leaves that fingerprint as it was; each is refused owner_live", async () => {
    // What the person saw: each offered, its stored owner the fixture's `unknown`.
    const seen = cases(undefined).map((item) => real(ledgerRow(item), NOW));
    expect(seen.map((verdict) => [verdict.state, verdict.reasons, verdict.fix])).toEqual([
      ["safe", ["restores_from_lockfile"], "clean"],
      ["needs_review", ["not_reproducible"], "trash"],
    ]);
    // The owners pass then stores the owner live: the classifier now offers nothing, under the same fingerprint, since the
    // fingerprint excludes the owner.
    const live = cases(LIVE_OWNER).map((item) => real(ledgerRow(item), NOW));
    expect(live.map((verdict) => [verdict.state, verdict.fix])).toEqual([
      ["needs_review", null],
      ["needs_review", null],
    ]);
    for (const verdict of live) expect(verdict.reasons).toContain("in_use");
    expect(live.map((verdict) => verdict.fingerprint)).toEqual(seen.map((verdict) => verdict.fingerprint));

    // Without the owner check first, the safe row would be refused state_changed and the other not_offered.
    const results = await runAll(cases(LIVE_OWNER), "darwin", { classifier: real, fingerprintOf: (record) => real(record, NOW).fingerprint });
    expect(results.map(({ summary }) => [summary.outcome, summary.reason])).toEqual([
      ["skipped", "owner_live"],
      ["skipped", "owner_live"],
    ]);
  });
});
