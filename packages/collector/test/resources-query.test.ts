/*
 * The read interface Lane 2 serves over MCP and /api/v1 (ADR 011 decisions 7,
 * 9, 10). Local ids in, local ids out: Lane 2 mints the opaque refs. Sizes are
 * private bytes; an unmeasured size is null, never 0, and never apparent.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ResourceKind, ResourceScope } from "@seorak/types";
import { openResourceStore, type ResourceRecord, type ResourceStore } from "../src/resources/store.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { layerFor } from "../src/resources/model.ts";
import {
  ResourceQueryError,
  buildFootprint,
  classifyNow,
  listLeaks,
  groupMembersForAction,
  SAFE_MAX_AGE_MS,
  listResources,
  resourceForAction,
  sessionFootprint,
} from "../src/resources/query.ts";
import { NOW, TEMP_ROOT, sampleGroupRecord, sampleRecord } from "./fixtures/resources/records.ts";

/** A minute after the fixtures' check time, so a stored `safe` is still served as safe. */
const SOON = new Date(Date.parse(NOW) + 60_000);

let dir: string;
let store: ResourceStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seorak-resources-query-"));
  const opened = openResourceStore({ directory: dir });
  if (!opened.ok) throw new Error(opened.reason);
  store = opened.store;
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Seed {
  path: string;
  kind?: ResourceKind;
  scope?: ResourceScope;
  repoId?: string | null;
  repoLabel?: string | null;
  tool?: string;
  privateBytes?: number | null;
  state?: "safe" | "needs_review" | "protected";
  sessionId?: string | null;
  ownerState?: "live" | "ended" | "archived" | "unknown";
  goneAt?: string | null;
}

function seed(s: Seed): string {
  const kind = s.kind ?? "dependencies";
  const scope = s.scope ?? "project";
  const resourceId = resourceIdFor(kind, { type: "path", path: s.path });
  const state = s.state ?? "needs_review";
  store.upsertResource(
    sampleRecord({
      resourceId,
      kind,
      scope,
      tool: s.tool ?? "npm",
      repoId: scope === "project" ? (s.repoId === undefined ? "repo-a" : s.repoId) : null,
      repoLabel: scope === "project" ? (s.repoLabel === undefined ? "alpha" : s.repoLabel) : null,
      location: { type: "path", path: s.path },
      label: s.path.split("/").pop()!,
      layer: layerFor(kind, scope),
      owner: {
        sessionId: s.sessionId ?? null,
        agent: s.sessionId ? "claude-code" : null,
        attribution: s.sessionId ? "recorded" : "none",
        state: s.ownerState ?? (s.sessionId ? "ended" : "unknown"),
        command: null,
      },
      bytes: {
        apparent: s.privateBytes === null ? null : (s.privateBytes ?? 100) * 3,
        private: s.privateBytes === undefined ? 100 : s.privateBytes,
        basis: s.privateBytes === null ? null : "apfs_private",
        measuredAt: s.privateBytes === null ? null : NOW,
        topMtimeMs: 1,
      },
      classification: {
        state,
        reasons:
          state === "safe"
            ? ["restores_from_lockfile"]
            : state === "protected"
              ? ["source"]
              : ["unverified"],
        checkedAt: NOW,
        fingerprint: "c".repeat(64),
      },
      fix: state === "safe" ? "clean" : null,
      goneAt: s.goneAt ?? null,
    }),
  );
  return resourceId;
}

describe("listResources", () => {
  test("filters by project, kinds, states and owner session, and hides gone rows", () => {
    const a = seed({ path: "/f/a/node_modules" });
    const b = seed({ path: "/f/b/node_modules", repoId: "repo-b", repoLabel: "beta" });
    const c = seed({ path: "/f/a/dist", kind: "build_output", state: "safe" });
    const d = seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", sessionId: "s-1" });
    seed({ path: "/f/a/gone", goneAt: NOW });

    const ids = (filter: Parameters<typeof listResources>[1]) =>
      listResources(store, filter, SOON).rows.map((row) => row.resourceId).sort();

    expect(ids({})).toEqual([a, b, c, d].sort());
    expect(ids({ repoId: "repo-b" })).toEqual([b]);
    expect(ids({ kinds: ["build_output", "worktree"] })).toEqual([c, d].sort());
    expect(ids({ states: ["safe"] })).toEqual([c]);
    expect(ids({ sessionId: "s-1" })).toEqual([d]);
    expect(ids({ repoId: "repo-a", kinds: ["dependencies"] })).toEqual([a]);
  });

  test("rows carry local ids and labels, never a location", () => {
    seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", sessionId: "s-1" });
    const [row] = listResources(store, {}).rows;
    expect(row).toEqual({
      resourceId: resourceIdFor("worktree", { type: "path", path: "/f/a/.claude/worktrees/x" }),
      kind: "worktree",
      tool: "npm",
      scope: "project",
      repoId: "repo-a",
      project: "alpha",
      layer: "surface",
      label: "x",
      owner: { sessionId: "s-1", agent: "claude-code", attribution: "recorded", state: "ended" },
      bytes: { private: 100, apparent: 300, measuredAt: NOW },
      state: "needs_review",
      reasons: ["unverified"],
      fingerprint: "c".repeat(64),
      lastActivityAt: NOW,
      fix: null,
      fixVia: null,
      prevent: null,
      group: null,
    });
    expect(JSON.stringify(row)).not.toContain("/f/a");
  });

  test("orders by private bytes, largest first, unmeasured last, and pages with a cursor", () => {
    const sizes = [5, null, 50, 20, 20, null, 1];
    const seeded = sizes.map((bytes, i) => ({ id: seed({ path: `/f/p${i}`, privateBytes: bytes }), bytes }));
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = listResources(store, { limit: 3, ...(cursor === null ? {} : { cursor }) });
      expect(page.rows.length).toBeLessThanOrEqual(3);
      seen.push(...page.rows.map((row) => row.resourceId));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(sizes.length);
    expect(new Set(seen).size).toBe(sizes.length);
    const bytesInOrder = seen.map((id) => seeded.find((s) => s.id === id)!.bytes);
    expect(bytesInOrder.slice(0, 5)).toEqual([50, 20, 20, 5, 1]);
    expect(bytesInOrder.slice(5)).toEqual([null, null]);
  });

  test("limit is capped at 100 and a bad cursor is a typed error", () => {
    for (let i = 0; i < 105; i += 1) seed({ path: `/f/many/${i}` });
    expect(listResources(store, { limit: 500 }).rows).toHaveLength(100);
    expect(listResources(store, { limit: 0 }).rows).toHaveLength(1);
    expect(() => listResources(store, { cursor: "garbage" })).toThrow(ResourceQueryError);
  });
});

describe("buildFootprint", () => {
  test("totals each layer from private bytes only, and splits safe from needs_review", () => {
    seed({ path: "/f/a/node_modules", privateBytes: 1_000, state: "safe" });
    seed({ path: "/f/a/dist", kind: "build_output", privateBytes: 300, state: "needs_review" });
    seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", privateBytes: 40, sessionId: "s-1", ownerState: "live" });
    seed({ path: "/f/a/.claude/worktrees/y", kind: "worktree", privateBytes: null, sessionId: "s-2", ownerState: "ended" });
    seed({ path: "/f/tmp/live-git-1", kind: "temp_dir", privateBytes: 7, state: "safe" });
    store.writeBedrock({ repoId: "repo-a", repoLabel: "alpha", privateBytes: 9_000, measuredAt: NOW });
    store.writeState("pass", { completedAt: NOW }, NOW);
    store.writeState("volume", { totalBytes: 1_000_000, freeBytes: 250_000 }, NOW);

    const footprint = buildFootprint(store, { now: SOON });
    expect(footprint.observedAt).toBe(NOW);
    expect(footprint.volume).toEqual({ totalBytes: 1_000_000, freeBytes: 250_000 });
    expect(footprint.projects).toHaveLength(1);
    const [alpha] = footprint.projects;
    expect(alpha!.repoId).toBe("repo-a");
    expect(alpha!.project).toBe("alpha");
    expect(alpha!.layers.bedrock).toEqual({
      privateBytes: 9_000,
      safeBytes: 0,
      needsReviewBytes: 0,
      items: 0,
      unmeasuredItems: 0,
      approvedItems: 0,
    });
    expect(alpha!.layers.sediment).toEqual({
      privateBytes: 1_300,
      safeBytes: 1_000,
      needsReviewBytes: 300,
      items: 2,
      unmeasuredItems: 0,
      approvedItems: 0,
    });
    // One worktree is unmeasured: it adds nothing, is never sized by apparent
    // bytes, and is disclosed, so the total reads as "at least 40".
    expect(alpha!.layers.surface).toEqual({
      privateBytes: 40,
      safeBytes: 0,
      needsReviewBytes: 40,
      items: 2,
      unmeasuredItems: 1,
      approvedItems: 0,
    });
    expect(alpha!.layers.water.privateBytes).toBe(7);
    expect(alpha!.sessions).toEqual({ live: 1, ended: 1 });
  });

  test("a layer with items and nothing measured is null, an empty layer is 0", () => {
    seed({ path: "/f/a/.claude/worktrees/y", kind: "worktree", privateBytes: null });
    const [alpha] = buildFootprint(store, { now: SOON }).projects;
    expect(alpha!.layers.surface.privateBytes).toBeNull();
    // Nothing in it is safe, which is known; the one needs_review item is unmeasured.
    expect(alpha!.layers.surface.safeBytes).toBe(0);
    expect(alpha!.layers.surface.needsReviewBytes).toBeNull();
    expect(alpha!.layers.surface.items).toBe(1);
    expect(alpha!.layers.surface.unmeasuredItems).toBe(1);
    expect(alpha!.layers.sediment).toEqual({
      privateBytes: 0,
      safeBytes: 0,
      needsReviewBytes: 0,
      items: 0,
      unmeasuredItems: 0,
      approvedItems: 0,
    });
    expect(alpha!.layers.bedrock.privateBytes).toBeNull();
  });

  test("approved items are counted from the ids the caller passes", () => {
    const a = seed({ path: "/f/a/node_modules", state: "safe" });
    seed({ path: "/f/a/dist", kind: "build_output" });
    const [alpha] = buildFootprint(store, { approvedResourceIds: new Set([a, "rsc_unknown"]) }).projects;
    expect(alpha!.layers.sediment.approvedItems).toBe(1);
  });

  test("machine caches and unowned agent data group by tool and kind", () => {
    seed({ path: "/f/cache/pnpm", kind: "cache", scope: "machine", tool: "pnpm", privateBytes: 10 });
    seed({ path: "/f/cache/pnpm-2", kind: "cache", scope: "machine", tool: "pnpm", privateBytes: 5 });
    seed({ path: "/f/cache/uv", kind: "cache", scope: "machine", tool: "uv", privateBytes: 3 });
    seed({ path: "/f/cache/uv-2", kind: "cache", scope: "machine", tool: "uv", privateBytes: null });
    seed({ path: "/f/agent/brain", kind: "agent_data", scope: "machine", tool: "antigravity", privateBytes: 99, state: "protected" });
    seed({ path: "/f/proc", kind: "process", scope: "machine", tool: "chrome" });
    const footprint = buildFootprint(store);
    expect(footprint.projects).toEqual([]);
    const layers = footprint.machine.layers.map((layer) => [layer.tool, layer.kind, layer.totals.privateBytes, layer.totals.items]);
    expect(layers).toEqual([
      ["antigravity", "agent_data", 99, 1],
      ["pnpm", "cache", 15, 2],
      ["uv", "cache", 3, 2],
    ]);
    const brain = footprint.machine.layers[0]!.totals;
    expect(brain.safeBytes).toBe(0);
    expect(brain.needsReviewBytes).toBe(0);
    expect(brain.unmeasuredItems).toBe(0);
    expect(footprint.machine.layers[2]!.totals.unmeasuredItems).toBe(1);
  });

  test("temp groups no project owns are in the machine group, counted by member, measured or not", () => {
    store.upsertResource(
      sampleGroupRecord("live-git-*", {
        group: { members: 31_511, measuredMembers: 15_577, eligible: null, eligibleBytes: null },
        bytes: { apparent: 900, private: 700, basis: "apfs_private", measuredAt: NOW, topMtimeMs: null },
      }),
    );
    store.upsertResource(sampleGroupRecord(null, { group: { members: 2_400, measuredMembers: 0, eligible: null, eligibleBytes: null } }));
    seed({ path: "/f/cache/uv", kind: "cache", scope: "machine", tool: "uv", privateBytes: 3 });
    const layers = buildFootprint(store).machine.layers;
    const temp = layers.filter((layer) => layer.kind === "temp_dir");
    expect(temp.map((layer) => [layer.tool, layer.totals.privateBytes, layer.totals.items, layer.totals.unmeasuredItems])).toEqual([
      ["test-harness", 700, 31_511, 15_934],
      ["unknown", null, 2_400, 2_400],
    ]);
    expect(layers.find((layer) => layer.kind === "cache")?.totals.items).toBe(1);
  });

  test("a group row reads with its member counts and no location", () => {
    const group = sampleGroupRecord("live-git-*", { group: { members: 3, measuredMembers: 1, eligible: null, eligibleBytes: null } });
    store.upsertResource(group);
    const [row] = listResources(store, {}).rows;
    expect(row).toMatchObject({ resourceId: group.resourceId, label: "$TMP/live-git-*" });
    expect(row!.group).toEqual({ members: 3, measuredMembers: 1, eligible: null, eligibleBytes: null });
    expect(JSON.stringify(row)).not.toContain(TEMP_ROOT);
  });

  describe("a temp group classified from its members", () => {
    const bytes = { apparent: 900, private: 700, basis: "apfs_private" as const, measuredAt: NOW, topMtimeMs: null };
    const SAFE = { state: "safe" as const, reasons: ["unreferenced_temp" as const], checkedAt: NOW, fingerprint: "c".repeat(64) };
    const REVIEW = { state: "needs_review" as const, reasons: ["recently_active" as const], checkedAt: NOW, fingerprint: "d".repeat(64) };
    const at = (ms: number) => new Date(Date.parse(NOW) + ms);
    const safeGroup = (over: Partial<Parameters<typeof sampleGroupRecord>[1] & object> = {}, pattern = "live-*") =>
      sampleGroupRecord(pattern, { group: { members: 10, measuredMembers: 6, eligible: 4, eligibleBytes: 300 }, bytes, classification: SAFE, fix: "clean", ...over });
    const temp = (now: Date = SOON, tool = "test-harness") =>
      buildFootprint(store, { now }).machine.layers.find((layer) => layer.kind === "temp_dir" && layer.tool === tool)!.totals;

    test("served safe, it counts its eligible members and their bytes as safe and every other member and byte as needs_review", () => {
      store.upsertResource(safeGroup());
      expect(temp()).toEqual({ privateBytes: 700, safeBytes: 300, needsReviewBytes: 400, items: 10, unmeasuredItems: 4, approvedItems: 0 });
      // With every member eligible nothing is left to review, and the part with no items says 0, not unmeasured.
      store.upsertResource(safeGroup({ group: { members: 4, measuredMembers: 4, eligible: 4, eligibleBytes: 700 } }));
      expect(temp()).toEqual({ privateBytes: 700, safeBytes: 700, needsReviewBytes: 0, items: 4, unmeasuredItems: 0, approvedItems: 0 });
      // Eligible members that hold nothing free nothing: 0 is a measured 0.
      store.upsertResource(safeGroup({ group: { members: 3, measuredMembers: 2, eligible: 1, eligibleBytes: 0 } }));
      expect(temp()).toEqual({ privateBytes: 700, safeBytes: 0, needsReviewBytes: 700, items: 3, unmeasuredItems: 1, approvedItems: 0 });
      // The members left over are all unmeasured: what they hold is not known, never 0.
      store.upsertResource(safeGroup({ group: { members: 5, measuredMembers: 2, eligible: 2, eligibleBytes: 700 } }));
      expect(temp()).toEqual({ privateBytes: 700, safeBytes: 700, needsReviewBytes: null, items: 5, unmeasuredItems: 3, approvedItems: 0 });
    });

    test("a layer's items, unmeasured items and floor are the same with and without the split", () => {
      const other = sampleGroupRecord("pytest-*", { group: { members: 7, measuredMembers: 2, eligible: 0, eligibleBytes: 0 }, bytes: { ...bytes, private: 60 }, classification: REVIEW });
      store.upsertResource(other);
      const single = sampleRecord({
        resourceId: resourceIdFor("temp_dir", { type: "path", path: "/f/T/one" }),
        kind: "temp_dir",
        tool: "test-harness",
        scope: "machine",
        repoId: null,
        repoLabel: null,
        location: { type: "path", path: "/f/T/one" },
        layer: "water",
        bytes: { ...bytes, private: 50 },
        classification: SAFE,
      });
      store.upsertResource(single);
      store.upsertResource(safeGroup());
      const split = temp();
      expect(split).toEqual({ privateBytes: 810, safeBytes: 350, needsReviewBytes: 460, items: 18, unmeasuredItems: 9, approvedItems: 0 });
      // The same group stored as needs_review, so no split is made.
      store.upsertResource(safeGroup({ group: { members: 10, measuredMembers: 6, eligible: 0, eligibleBytes: 0 }, classification: REVIEW, fix: null }));
      const whole = temp();
      expect(whole).toEqual({ privateBytes: 810, safeBytes: 50, needsReviewBytes: 760, items: 18, unmeasuredItems: 9, approvedItems: 0 });
      for (const key of ["privateBytes", "items", "unmeasuredItems"] as const) expect(split[key], key).toBe(whole[key]);
      expect(split.safeBytes! + split.needsReviewBytes!).toBe(whole.safeBytes! + whole.needsReviewBytes!);
    });

    test("a safe group past its bound, or with no count that can stand behind it, is needs_review whole", () => {
      store.upsertResource(safeGroup());
      const whole = { privateBytes: 700, safeBytes: 0, needsReviewBytes: 700, items: 10, unmeasuredItems: 4, approvedItems: 0 };
      expect(temp(at(SAFE_MAX_AGE_MS - 1)).safeBytes).toBe(300);
      for (const stale of [at(SAFE_MAX_AGE_MS), at(-1)]) expect(temp(stale)).toEqual(whole);
      // No count, more eligible bytes than the group holds: nothing is counted as safe.
      for (const group of [
        { members: 10, measuredMembers: 6, eligible: null, eligibleBytes: null },
        { members: 10, measuredMembers: 6, eligible: 4, eligibleBytes: 701 },
      ]) {
        store.upsertResource(safeGroup({ group }));
        expect(temp(), JSON.stringify(group)).toEqual(whole);
      }
      store.db.prepare("UPDATE resource SET group_eligible = 4, group_eligible_bytes = 300, bytes_private = NULL WHERE location_type = 'group'").run();
      expect(temp()).toEqual({ ...whole, privateBytes: 0, needsReviewBytes: 0 });
    });

    test("a project's group splits in its own layer, a repoId narrows to it, and one in no drawn layer is left out", () => {
      const mine = safeGroup({ scope: "project", repoId: "repo-a", repoLabel: "alpha" });
      store.upsertResource(mine);
      store.upsertResource(safeGroup({ scope: "project", repoId: "repo-b", repoLabel: "beta", group: { members: 2, measuredMembers: 2, eligible: 1, eligibleBytes: 10 } }, "pytest-*"));
      const water = (repoId?: string) => buildFootprint(store, { now: SOON, ...(repoId === undefined ? {} : { repoId }) }).projects.map((p) => [p.repoId, p.layers.water]);
      expect(water()).toEqual([
        ["repo-a", { privateBytes: 700, safeBytes: 300, needsReviewBytes: 400, items: 10, unmeasuredItems: 4, approvedItems: 0 }],
        ["repo-b", { privateBytes: 700, safeBytes: 10, needsReviewBytes: 690, items: 2, unmeasuredItems: 0, approvedItems: 0 }],
      ]);
      expect(water("repo-b").map(([repoId]) => repoId)).toEqual(["repo-b"]);
      expect(buildFootprint(store, { now: SOON }).machine.layers).toEqual([]);
      expect(buildFootprint(store, { now: SOON, repoId: "repo-a" }).machine.layers).toEqual([]);
      store.upsertResource({ ...mine, layer: null });
      expect(water().map(([repoId]) => repoId)).toEqual(["repo-b"]);
    });

    test("a served row carries the count as stored, and none beside unverified", () => {
      const group = safeGroup();
      store.upsertResource(group);
      const served = (now: Date) => listResources(store, {}, now).rows.find((row) => row.resourceId === group.resourceId)!;
      expect(served(SOON)).toMatchObject({ state: "safe", reasons: ["unreferenced_temp"], fix: "clean" });
      expect(served(SOON).group).toEqual({ members: 10, measuredMembers: 6, eligible: 4, eligibleBytes: 300 });
      // Past its bound it is served needs_review with unverified, and no number stands beside that.
      const stale = served(at(SAFE_MAX_AGE_MS));
      expect(stale).toMatchObject({ state: "needs_review", reasons: ["unverified"], fix: null });
      expect(stale.group).toEqual({ members: 10, measuredMembers: 6, eligible: null, eligibleBytes: null });
      // A zero the classifier stored beside what holds the members back is served, at any age.
      store.upsertResource(safeGroup({ group: { members: 10, measuredMembers: 6, eligible: 0, eligibleBytes: 0 }, classification: REVIEW, fix: null }));
      expect(served(at(SAFE_MAX_AGE_MS)).group).toEqual({ members: 10, measuredMembers: 6, eligible: 0, eligibleBytes: 0 });
      // A number stored beside unverified is never served, whatever wrote it.
      store.upsertResource(safeGroup({ classification: { ...REVIEW, reasons: ["in_use", "unverified"] }, fix: null }));
      expect(served(SOON).group).toEqual({ members: 10, measuredMembers: 6, eligible: null, eligibleBytes: null });
    });
  });

  test("projects are largest first, capped at 64, and a repoId narrows to one", () => {
    for (let i = 0; i < 70; i += 1) {
      seed({ path: `/f/r${i}/node_modules`, repoId: `repo-${i}`, repoLabel: `r${i}`, privateBytes: i + 1 });
    }
    const all = buildFootprint(store).projects;
    expect(all).toHaveLength(64);
    expect(all[0]!.repoId).toBe("repo-69");
    expect(all[63]!.repoId).toBe("repo-6");
    const one = buildFootprint(store, { repoId: "repo-3" });
    expect(one.projects.map((p) => p.repoId)).toEqual(["repo-3"]);
    expect(one.machine.layers).toEqual([]);
  });

  test("an empty store is honest-empty", () => {
    expect(buildFootprint(store)).toEqual({
      observedAt: null,
      volume: null,
      projects: [],
      machine: { layers: [] },
    });
  });
});

describe("sessionFootprint, listLeaks, resourceForAction, classifyNow", () => {
  test("a session's footprint is what it owns now", () => {
    const mine = seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", sessionId: "s-1" });
    seed({ path: "/f/a/.claude/worktrees/y", kind: "worktree", sessionId: "s-2" });
    seed({ path: "/f/a/.claude/worktrees/z", kind: "worktree", sessionId: "s-1", goneAt: NOW });
    expect(sessionFootprint(store, "s-1").map((row) => row.resourceId)).toEqual([mine]);
    expect(sessionFootprint(store, "nobody")).toEqual([]);
  });

  test("leaks are read per window", () => {
    store.upsertLeak({
      leakId: "leak_" + "1".repeat(32),
      windowDays: 7,
      pattern: "live-git-*",
      kind: "temp_dir",
      tool: "test-harness",
      repoId: "repo-a",
      repoLabel: "alpha",
      command: "node:vitest",
      sessionIds: ["s-1"],
      confidence: "correlated",
      bornPerDay: 120,
      bytesPerDay: null,
      survivalRate: 0.97,
      firstSeenAt: NOW,
      lastBornAt: NOW,
      status: "open",
      fix: null,
      fingerprint: "d".repeat(64),
      computedAt: NOW,
    });
    expect(listLeaks(store, 30)).toEqual([]);
    const [leak] = listLeaks(store, 7);
    expect(leak).toEqual({
      leakId: "leak_" + "1".repeat(32),
      fingerprint: "d".repeat(64),
      pattern: "live-git-*",
      kind: "temp_dir",
      tool: "test-harness",
      tracedTo: {
        repoId: "repo-a",
        project: "alpha",
        command: "node:vitest",
        sessionIds: ["s-1"],
        confidence: "correlated",
      },
      bornPerDay: 120,
      bytesPerDay: null,
      survivalRate: 0.97,
      firstSeenAt: NOW,
      lastBornAt: NOW,
      status: "open",
      // No Prevent is built, so an open finding offers none (offers.ts leakPrevent).
      prevent: null,
      fix: null,
    });
  });

  test("resourceForAction gives the runner the local location and what the decision rested on", () => {
    const id = seed({ path: "/f/a/node_modules", state: "safe" });
    const target = resourceForAction(store, id);
    expect(target).not.toBeNull();
    expect(target!.location).toEqual({ type: "path", path: "/f/a/node_modules" });
    expect(target!.root).toBe("/fixture/repo");
    expect(target!.device).toBe(1);
    expect(target!.inode).toBe(42);
    expect(target!.classification).toEqual({
      state: "safe",
      reasons: ["restores_from_lockfile"],
      checkedAt: NOW,
      fingerprint: "c".repeat(64),
    });
    expect(target!.fix).toBe("clean");
    expect(resourceForAction(store, "rsc_" + "0".repeat(32))).toBeNull();
  });

  test("classifyNow fails closed until a classifier can prove anything", () => {
    const id = seed({ path: "/f/a/node_modules", state: "safe" });
    const now = classifyNow(store, id);
    expect(now).not.toBeNull();
    expect(now!.state).toBe("needs_review");
    expect(now!.reasons).toEqual(["unverified"]);
    expect(now!.fix).toBeNull();
    expect(now!.fingerprint).not.toBe("c".repeat(64));
    expect(classifyNow(store, "rsc_" + "0".repeat(32))).toBeNull();
  });
});

describe("groupMembersForAction", () => {
  test("pages through every present member, measured or not, with the local location the runner re-verifies", () => {
    const group = sampleGroupRecord("live-git-*", { device: 9 });
    const other = sampleGroupRecord(null);
    store.upsertResource(group);
    store.upsertResource(other);
    const sight = (name: string, groupId: string) => ({ name, groupId, other: groupId === other.resourceId, inode: name.length, bornMs: 1_000, topMtimeMs: 2_000 });
    store.recordTempMembers(TEMP_ROOT, ["live-git-b", "live-git-a", "live-git-c", "live-git-gone"].map((name) => sight(name, group.resourceId)), 5_000);
    store.recordTempMembers(TEMP_ROOT, [sight("TemporaryItems", other.resourceId)], 5_000);
    store.storeTempMemberMeasure(TEMP_ROOT, "live-git-b", { privateBytes: 10, apparentBytes: 12, newestMs: 4_000, flags: 0 }, 6_000);
    store.markTempMemberGone(TEMP_ROOT, "live-git-gone", 7_000);

    const first = groupMembersForAction(store, group.resourceId, { limit: 2 })!;
    expect(first.members).toEqual([
      { path: `${TEMP_ROOT}/live-git-a`, inode: 10, device: 9, bornAt: new Date(1_000).toISOString(), lastActivityAt: null, privateBytes: null, measuredAt: null },
      {
        path: `${TEMP_ROOT}/live-git-b`,
        inode: 10,
        device: 9,
        bornAt: new Date(1_000).toISOString(),
        lastActivityAt: new Date(4_000).toISOString(),
        privateBytes: 10,
        measuredAt: new Date(6_000).toISOString(),
      },
    ]);
    const second = groupMembersForAction(store, group.resourceId, { after: first.next, limit: 2 })!;
    expect(second.members.map((member) => member.path)).toEqual([`${TEMP_ROOT}/live-git-c`]);
    expect(second.next).toBeNull();
    expect(groupMembersForAction(store, other.resourceId)!.members.map((member) => member.path)).toEqual([`${TEMP_ROOT}/TemporaryItems`]);
  });

  test("answers null for a row that is not a group, or no row at all", () => {
    const id = seed({ path: "/f/a/node_modules" });
    expect(groupMembersForAction(store, id)).toBeNull();
    expect(groupMembersForAction(store, "rsc_" + "0".repeat(32))).toBeNull();
  });
});

describe("a stored safe past its bound (U6b audit 4)", () => {
  const at = (offsetMs: number) => new Date(Date.parse(NOW) + offsetMs);
  const STALE = { state: "needs_review", reasons: ["unverified"], fix: null, prevent: null };

  test("is served as needs_review, unverified, in every read: rows, the state filter, and the footprint's totals", () => {
    expect(SAFE_MAX_AGE_MS).toBe(60 * 60_000);
    const safe = seed({ path: "/f/a/dist", kind: "build_output", state: "safe", privateBytes: 1_000 });
    const review = seed({ path: "/f/a/node_modules", privateBytes: 300 });
    const cache = seed({ path: "/m/cache", kind: "cache", scope: "machine", tool: "cargo", state: "safe", privateBytes: 700 });
    const row = (now: Date) => listResources(store, {}, now).rows.find((candidate) => candidate.resourceId === safe)!;
    const safeIds = (now: Date) => listResources(store, { states: ["safe"] }, now).rows.map((candidate) => candidate.resourceId);
    const reviewIds = (now: Date) => listResources(store, { states: ["needs_review"] }, now).rows.map((candidate) => candidate.resourceId).sort();
    const sediment = (now: Date) => buildFootprint(store, { now }).projects[0]!.layers;
    const machine = (now: Date) => buildFootprint(store, { now }).machine.layers[0]!.totals;

    // Just inside the hour: as stored.
    const inside = at(SAFE_MAX_AGE_MS - 1);
    expect(row(inside)).toMatchObject({ state: "safe", reasons: ["restores_from_lockfile"], fix: "clean" });
    expect(safeIds(inside)).toContain(safe);
    expect(machine(inside)).toMatchObject({ safeBytes: 700, needsReviewBytes: 0 });

    // At the bound, and from the future: fail closed everywhere.
    for (const stale of [at(SAFE_MAX_AGE_MS), at(-1)]) {
      expect(row(stale)).toMatchObject(STALE);
      expect(row(stale).fingerprint).not.toBe("c".repeat(64));
      expect(safeIds(stale)).toEqual([]);
      expect(reviewIds(stale)).toEqual([safe, review, cache].sort());
      const layers = sediment(stale);
      const safeTotal = Object.values(layers).reduce((sum, layer) => sum + (layer.safeBytes ?? 0), 0);
      expect(safeTotal).toBe(0);
      expect(machine(stale)).toMatchObject({ safeBytes: 0, needsReviewBytes: 700 });
    }
  });

  test("other states are served as stored, however old", () => {
    const review = seed({ path: "/f/a/node_modules" });
    const kept = seed({ path: "/f/a/src", state: "protected" });
    const rows = listResources(store, {}, at(30 * 24 * 60 * 60_000)).rows;
    expect(rows.find((row) => row.resourceId === review)).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    expect(rows.find((row) => row.resourceId === kept)).toMatchObject({ state: "protected", reasons: ["source"] });
  });

  test("a session's footprint fails closed the same way", () => {
    const mine = seed({ path: "/f/a/.claude/worktrees/x/node_modules", state: "safe", sessionId: "s-1" });
    expect(sessionFootprint(store, "s-1", at(60_000)).find((row) => row.resourceId === mine)).toMatchObject({ state: "safe" });
    expect(sessionFootprint(store, "s-1", at(SAFE_MAX_AGE_MS)).find((row) => row.resourceId === mine)).toMatchObject(STALE);
  });
});

describe("how a fix is carried out (A2)", () => {
  const at = (offsetMs: number) => new Date(Date.parse(NOW) + offsetMs);
  /** A machine cache row under S6, safe with `clean` unless `over` says otherwise. */
  function cache(path: string, tool: string, pattern: string | null, over: Partial<ResourceRecord> = {}): string {
    const location = { type: "path" as const, path };
    const resourceId = resourceIdFor("cache", location);
    store.upsertResource(
      sampleRecord({
        resourceId,
        kind: "cache",
        scope: "machine",
        tool: tool as ResourceRecord["tool"],
        repoId: null,
        repoLabel: null,
        location,
        label: path.split("/").pop()!,
        layer: layerFor("cache", "machine"),
        ruleId: pattern === null ? null : "S6",
        pattern,
        classification: { state: "safe", reasons: ["refetches_from_registry"], checkedAt: NOW, fingerprint: "c".repeat(64) },
        fix: "clean",
        ...over,
      }),
    );
    return resourceId;
  }

  test("a clean under an entry that prunes through its tool is served as tool_prune; every other fix and row as null", () => {
    const uv = cache("/m/.cache/uv", "uv", "~/.cache/uv");
    const pnpm = cache("/m/Library/pnpm/store", "pnpm", "~/Library/pnpm/store");
    const cargo = cache("/m/.cargo/registry/src", "cargo", "~/.cargo/registry/src");
    const busy = cache("/m/Library/Caches/uv", "uv", "~/Library/Caches/uv", {
      classification: { state: "needs_review", reasons: ["in_use"], checkedAt: NOW, fingerprint: "c".repeat(64) },
      fix: "trash",
    });
    const unnamed = cache("/m/elsewhere/uv", "uv", null);
    const served = (now: Date) => new Map(listResources(store, {}, now).rows.map((row) => [row.resourceId, row]));
    const rows = served(at(0));
    expect(rows.get(uv)).toMatchObject({ fix: "clean", fixVia: "tool_prune" });
    // pnpm's entry prunes only through its tool but declares no prune: no way the runner would prune it.
    expect(rows.get(pnpm)).toMatchObject({ fix: "clean", fixVia: null });
    expect(rows.get(cargo)).toMatchObject({ fix: "clean", fixVia: null });
    expect(rows.get(busy)).toMatchObject({ fix: "trash", fixVia: null });
    // No entry names it: no way the runner would prune it.
    expect(rows.get(unnamed)).toMatchObject({ fix: "clean", fixVia: null });
    // A stored safe past its bound serves no fix, so no way of carrying one out.
    expect(served(at(SAFE_MAX_AGE_MS)).get(uv)).toMatchObject({ fix: null, fixVia: null });
  });
});
