/*
 * The local-only resource reads (ADR 011 decision 7): what the loopback plane
 * serves over `/api/v1` and `/mcp/private`. Lane 1's query module speaks local
 * ids; this layer mints the opaque refs, seals the keyset cursor, and applies a
 * credential's restrictions. Nothing it returns may carry a local id, a repo id,
 * or a location.
 */
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { CapacityReading, ResourceKind, ResourceScope } from "@seorak/types";
import { writeActionRequest, type ActionRequestFile } from "../src/actions/inbox.ts";
import { readOrCreateSalt } from "../src/git.ts";
import type { LocalIntegrationPrincipal } from "../src/local-integration-store.ts";
import {
  ensureLocalIntegrationProjectRef,
  resolveLocalIntegrationProjectRef,
} from "../src/local-integration-store.ts";
import {
  LocalResourceInputError,
  LocalResourceRestrictedError,
  leakRefFor,
  openResourceCursor,
  queryLocalCapacity,
  queryLocalFootprint,
  queryLocalLeaks,
  queryLocalResources,
  queryLocalSessionFootprint,
  resourceRefFor,
  sealResourceCursor,
  servedLeakFingerprintFor,
  servedResourceFingerprintFor,
  type LocalCapacityReader,
} from "../src/local-resource-queries.ts";
import { appendLocalEvent } from "../src/local-store.ts";
import { actionAuditPath, actionInboxDirectory, actionsDirectory } from "../src/paths.ts";
import { failClosedClassifier, ResourceQueryError } from "../src/resources/query.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { layerFor } from "../src/resources/model.ts";
import { openResourceStore, type ResourceStore } from "../src/resources/store.ts";
import { NOW, sampleGroupRecord, sampleRecord } from "./fixtures/resources/records.ts";

const REPO_A = "a".repeat(64);
const REPO_B = "b".repeat(64);
const SESSION_A = "session-in-a";
const SESSION_B = "session-in-b";
const NOW_DATE = new Date(NOW);

let dir: string;
let store: ResourceStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seorak-resource-reads-"));
  const opened = openResourceStore({ directory: dir });
  if (!opened.ok) throw new Error(opened.reason);
  store = opened.store;
  for (const [sessionId, repoId, label] of [
    [SESSION_A, REPO_A, "alpha"],
    [SESSION_B, REPO_B, "beta"],
  ] as const) {
    appendLocalEvent(
      {
        kind: "session.start",
        eventId: `${sessionId}-start`,
        sessionId,
        at: "2026-12-06T11:00:00.000Z",
        repoId,
        repoLabel: label,
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      dir,
    );
  }
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function principal(
  restrictions: Partial<LocalIntegrationPrincipal["restrictions"]> = {},
  credentialId = "1".repeat(32),
): LocalIntegrationPrincipal {
  return {
    credentialId,
    audience: "http://127.0.0.1:4317/api/v1",
    scopes: ["resources:read", "footprint:read"],
    expiresAt: "2027-01-01T00:00:00.000Z",
    restrictions: { repoId: null, dataNotBefore: null, dataNotAfter: null, ...restrictions },
    authorizedAt: NOW,
  };
}

interface Seed {
  path: string;
  kind?: ResourceKind;
  scope?: ResourceScope;
  repoId?: string | null;
  tool?: string;
  privateBytes?: number | null;
  state?: "safe" | "needs_review" | "protected";
  sessionId?: string | null;
  fingerprint?: string;
  checkedAt?: string;
}

function seed(s: Seed): string {
  const kind = s.kind ?? "dependencies";
  const scope = s.scope ?? "project";
  const resourceId = resourceIdFor(kind, { type: "path", path: s.path });
  const state = s.state ?? "needs_review";
  const repoId = scope === "project" ? (s.repoId === undefined ? REPO_A : s.repoId) : null;
  store.upsertResource(
    sampleRecord({
      resourceId,
      kind,
      scope,
      tool: s.tool ?? "npm",
      repoId,
      repoLabel: repoId === REPO_A ? "alpha" : repoId === REPO_B ? "beta" : null,
      location: { type: "path", path: s.path },
      label: s.path.split("/").pop()!,
      layer: layerFor(kind, scope),
      owner: {
        sessionId: s.sessionId ?? null,
        agent: s.sessionId ? "claude-code" : null,
        attribution: s.sessionId ? "recorded" : "none",
        state: s.sessionId ? "ended" : "unknown",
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
        reasons: state === "safe" ? ["restores_from_lockfile"] : ["unverified"],
        checkedAt: s.checkedAt ?? NOW,
        fingerprint: s.fingerprint ?? "c".repeat(64),
      },
      fix: state === "safe" ? "clean" : null,
    }),
  );
  return resourceId;
}

function seedLeak(repoId: string | null, sessionIds: string[]): string {
  const leakId = `leak_${(repoId ?? "m").slice(0, 1).repeat(32)}`;
  store.upsertLeak({
    leakId,
    windowDays: 7,
    pattern: "seorak-compact-sync-*",
    kind: "temp_dir",
    tool: "seorak",
    repoId,
    repoLabel: repoId === REPO_A ? "alpha" : repoId === REPO_B ? "beta" : null,
    command: "node:vitest",
    sessionIds,
    confidence: "joined",
    bornPerDay: 4,
    bytesPerDay: 1_000,
    survivalRate: 0.5,
    firstSeenAt: NOW,
    lastBornAt: NOW,
    status: "open",
    fix: null,
    fingerprint: "d".repeat(64),
    computedAt: NOW,
  });
  return leakId;
}

const options = () => ({ directory: dir, now: NOW_DATE });

/** A request file in the inbox, as the action layer writes one. */
function queued(resourceId: string, overrides: Partial<ActionRequestFile> = {}): ActionRequestFile {
  const request: ActionRequestFile = {
    version: 1,
    requestRef: `req_${createHmac("sha256", "queued").update(resourceId).update(JSON.stringify(overrides)).digest("hex").slice(0, 32)}`,
    queuedAt: NOW,
    expiresAt: new Date(NOW_DATE.getTime() + 10 * 60_000).toISOString(),
    source: "http",
    action: "clean",
    resourceRef: `rsc_${"0".repeat(32)}`,
    resourceId,
    fingerprint: "0".repeat(64),
    acknowledged: [],
    ...overrides,
  };
  writeActionRequest(dir, request);
  return request;
}

/** The same request as file text, for an inbox the module must not be used to write. */
function queuedFileText(resourceId: string): { name: string; text: string } {
  const requestRef = `req_${"c".repeat(32)}`;
  const request: ActionRequestFile = {
    version: 1,
    requestRef,
    queuedAt: NOW,
    expiresAt: new Date(NOW_DATE.getTime() + 10 * 60_000).toISOString(),
    source: "http",
    action: "clean",
    resourceRef: `rsc_${"0".repeat(32)}`,
    resourceId,
    fingerprint: "0".repeat(64),
    acknowledged: [],
  };
  return { name: `${requestRef}.json`, text: `${JSON.stringify(request)}\n` };
}

/** Every local identifier this test seeded must stay out of a served answer. */
function expectNoLocalIdentifiers(value: unknown, ids: readonly string[]): void {
  const json = JSON.stringify(value);
  // The stored fingerprints too: each is a hash of local facts, served only keyed.
  for (const id of [...ids, REPO_A, REPO_B, SESSION_A, SESSION_B, "c".repeat(64), "d".repeat(64)]) {
    expect(json, id).not.toContain(id);
  }
  expect(json).not.toContain("/f/");
}

function capacityReading(overrides: Partial<CapacityReading> = {}): CapacityReading {
  return {
    verdict: "go_reduced",
    requested: 1,
    allowedNow: 1,
    binding: "memory",
    reasons: ["memory_pressure_warn"],
    memory: { totalBytes: 16, availableBytes: 4, compressedBytes: 1, pressure: "warn" },
    swap: { usedBytes: 0, totalBytes: 0, growthBytesPerMinute: 0 },
    cpu: { load1m: 1, logicalCores: 8, saturatedSecondsLast15m: 0 },
    disk: { volumeFreeBytes: 10, volumeTotalBytes: 100, reclaimableSafeBytes: null },
    sessions: { live: 1, idle: 0, mcpServers: 0, perSessionMemoryBytes: null, idleHeldMemoryBytes: null },
    observedAt: NOW,
    stale: false,
    ...overrides,
  };
}

describe("opaque refs", () => {
  test("rsc_ and leak_ refs are the keyed recipe, domain separated, and never the local id", () => {
    const salt = readOrCreateSalt(dir);
    const localId = resourceIdFor("worktree", { type: "path", path: "/f/a/.claude/worktrees/x" });
    const expected = (label: string) =>
      createHmac("sha256", salt).update(`${label}\0${localId}`).digest("hex").slice(0, 32);

    expect(resourceRefFor(salt, localId)).toBe(`rsc_${expected("seorak.resource-ref.v1")}`);
    expect(leakRefFor(salt, localId)).toBe(`leak_${expected("seorak.leak-ref.v1")}`);
    expect(resourceRefFor(salt, localId)).not.toBe(localId);
    expect(resourceRefFor(salt, localId).slice(4)).not.toBe(leakRefFor(salt, localId).slice(5));
    // Another machine's salt mints another ref for the same item.
    expect(resourceRefFor("f".repeat(64), localId)).not.toBe(resourceRefFor(salt, localId));
  });

  test("fingerprints are served keyed, so a guessed path cannot be checked against one", () => {
    const salt = readOrCreateSalt(dir);
    const path = "/f/a/node_modules";
    const resourceId = seed({ path });
    // What the fail-closed classifier stores is an unkeyed hash of the local id,
    // itself an unkeyed hash of the path: anyone holding a guess could recompute it.
    const stored = failClosedClassifier(store.getResource(resourceId)!, NOW_DATE).fingerprint;
    seed({ path, fingerprint: stored });
    const keyed = (label: string, value: string) =>
      createHmac("sha256", salt).update(`${label}\0${value}`).digest("hex");

    const served = queryLocalResources(principal(), {}, options()).resources[0]!.fingerprint;
    expect(served).toMatch(/^[0-9a-f]{64}$/);
    expect(served).not.toBe(stored);
    expect(served).toBe(keyed("seorak.resource-fingerprint.v1", stored));
    expect(servedResourceFingerprintFor(salt, stored)).toBe(served);
    // Stable across reads, and it moves exactly when the stored one does.
    expect(queryLocalResources(principal(), {}, options()).resources[0]!.fingerprint).toBe(served);
    seed({ path, fingerprint: "e".repeat(64) });
    expect(queryLocalResources(principal(), {}, options()).resources[0]!.fingerprint)
      .toBe(keyed("seorak.resource-fingerprint.v1", "e".repeat(64)));

    seedLeak(REPO_A, [SESSION_A]);
    const finding = queryLocalLeaks(principal(), 7, options()).findings[0]!;
    expect(finding.fingerprint).toBe(keyed("seorak.leak-fingerprint.v1", "d".repeat(64)));
    expect(servedLeakFingerprintFor(salt, "d".repeat(64))).toBe(finding.fingerprint);
    // Domain separated from each other and from the refs.
    expect(servedLeakFingerprintFor(salt, stored)).not.toBe(servedResourceFingerprintFor(salt, stored));
  });
});

describe("sealed list cursor", () => {
  test("round-trips only under the same salt and binding, and hides what it carries", () => {
    const salt = readOrCreateSalt(dir);
    const inner = "eyJ2IjoxLCJwIjoxMDAsImlkIjoicnNjXzAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwIn0";
    const sealed = sealResourceCursor(salt, "binding-1", inner);

    expect(sealed).toMatch(/^rcur_[A-Za-z0-9_-]{16,512}$/);
    expect(sealed).not.toContain(inner);
    expect(openResourceCursor(salt, "binding-1", sealed)).toBe(inner);
    expect(openResourceCursor(salt, "binding-2", sealed)).toBeNull();
    expect(openResourceCursor("f".repeat(64), "binding-1", sealed)).toBeNull();

    const bytes = Buffer.from(sealed.slice(5), "base64url");
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    expect(openResourceCursor(salt, "binding-1", `rcur_${bytes.toString("base64url")}`)).toBeNull();
    expect(openResourceCursor(salt, "binding-1", "rcur_not-a-cursor")).toBeNull();
    expect(openResourceCursor(salt, "binding-1", "garbage")).toBeNull();
  });
});

describe("list_resources", () => {
  test("mints refs and keeps local ids out", () => {
    const owned = seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", sessionId: SESSION_A });
    const orphan = seed({ path: "/f/a/.claude/worktrees/y", kind: "worktree", sessionId: "not-in-history" });
    const machine = seed({ path: "/f/cache/pnpm", kind: "cache", scope: "machine", tool: "pnpm" });

    const page = queryLocalResources(principal(), {}, options());
    expect(page.apiVersion).toBe("v1");
    expect(page.availability).toEqual({ state: "available", reason: null });
    expect(page.generatedAt).toBe(NOW);
    expect(page.nextCursor).toBeNull();
    expectNoLocalIdentifiers(page, [owned, orphan, machine]);

    const salt = readOrCreateSalt(dir);
    const byRef = new Map(page.resources.map((row) => [row.resourceRef, row]));
    const ownedRow = byRef.get(resourceRefFor(salt, owned))!;
    expect(ownedRow.projectRef).toBe(ensureLocalIntegrationProjectRef(REPO_A, { directory: dir }));
    expect(ownedRow.project).toBe("alpha");
    expect(ownedRow.owner.sessionRef).toMatch(/^ses_[0-9a-f]{32}$/);
    expect(ownedRow.label).toBe("x");
    // A session history never captured has no ref to give.
    expect(byRef.get(resourceRefFor(salt, orphan))!.owner.sessionRef).toBeNull();
    const machineRow = byRef.get(resourceRefFor(salt, machine))!;
    expect(machineRow.projectRef).toBeNull();
    expect(machineRow.scope).toBe("machine");
  });

  test("a temp group row carries its member counts, and every other row carries group null", () => {
    const group = sampleGroupRecord("vitest-*", { group: { members: 5, measuredMembers: 3, eligible: null, eligibleBytes: null } });
    store.upsertResource(group);
    const single = seed({ path: "/f/a/node_modules" });

    const page = queryLocalResources(principal(), {}, options());
    const salt = readOrCreateSalt(dir);
    const byRef = new Map(page.resources.map((row) => [row.resourceRef, row]));
    expect(byRef.get(resourceRefFor(salt, group.resourceId))!.group).toEqual({ members: 5, measuredMembers: 3, eligible: null, eligibleBytes: null });
    expect(byRef.get(resourceRefFor(salt, single))!.group).toBeNull();
    expectNoLocalIdentifiers(page, [group.resourceId, single]);
  });

  test("a served group row always has four keys: the eligible count and its bytes beside safe, and null for both once that is past its bound", () => {
    const group = sampleGroupRecord("vitest-*", {
      group: { members: 5, measuredMembers: 3, eligible: 2, eligibleBytes: 640 },
      classification: { state: "safe", reasons: ["unreferenced_temp"], checkedAt: NOW, fingerprint: "c".repeat(64) },
      fix: "clean",
    });
    store.upsertResource(group);
    const salt = readOrCreateSalt(dir);
    const served = (now: Date) =>
      queryLocalResources(principal(), {}, { ...options(), now }).resources.find((row) => row.resourceRef === resourceRefFor(salt, group.resourceId))!;
    const fresh = served(NOW_DATE);
    expect(fresh).toMatchObject({ state: "safe", reasons: ["unreferenced_temp"], fix: "clean" });
    expect(fresh.group).toEqual({ members: 5, measuredMembers: 3, eligible: 2, eligibleBytes: 640 });
    expect(Object.keys(fresh.group!).sort()).toEqual(["eligible", "eligibleBytes", "measuredMembers", "members"]);
    const stale = served(new Date(Date.parse(NOW) + 60 * 60_000));
    expect(stale).toMatchObject({ state: "needs_review", reasons: ["unverified"], fix: null });
    expect(stale.group).toEqual({ members: 5, measuredMembers: 3, eligible: null, eligibleBytes: null });
    expect(Object.keys(stale.group!).sort()).toEqual(["eligible", "eligibleBytes", "measuredMembers", "members"]);
  });

  test("filters by projectRef, kinds, states, and sessionRef", () => {
    const a = seed({ path: "/f/a/node_modules" });
    seed({ path: "/f/b/node_modules", repoId: REPO_B });
    const c = seed({ path: "/f/a/dist", kind: "build_output", state: "safe" });
    const d = seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", sessionId: SESSION_A });
    const salt = readOrCreateSalt(dir);
    const refs = (input: Parameters<typeof queryLocalResources>[1]) =>
      queryLocalResources(principal(), input, options()).resources.map((row) => row.resourceRef).sort();
    const projectA = ensureLocalIntegrationProjectRef(REPO_A, { directory: dir });

    expect(refs({ projectRef: projectA })).toEqual([a, c, d].map((id) => resourceRefFor(salt, id)).sort());
    expect(refs({ kinds: ["build_output"] })).toEqual([resourceRefFor(salt, c)]);
    expect(refs({ states: ["safe"] })).toEqual([resourceRefFor(salt, c)]);
    const sessionRef = queryLocalResources(principal(), { kinds: ["worktree"] }, options()).resources[0]!.owner
      .sessionRef!;
    expect(refs({ sessionRef })).toEqual([resourceRefFor(salt, d)]);
  });

  test("pages with a sealed cursor that only the same credential and filter can use", () => {
    const ids = [1, 2, 3, 4, 5].map((n) => seed({ path: `/f/a/pkg${n}/node_modules`, privateBytes: n * 10 }));
    const first = queryLocalResources(principal(), { limit: 2 }, options());
    expect(first.resources).toHaveLength(2);
    expect(first.nextCursor).toMatch(/^rcur_/);
    expectNoLocalIdentifiers(first, ids);

    const seen = [...first.resources];
    let cursor = first.nextCursor;
    while (cursor !== null) {
      const next = queryLocalResources(principal(), { limit: 2, cursor }, options());
      seen.push(...next.resources);
      cursor = next.nextCursor;
    }
    const salt = readOrCreateSalt(dir);
    expect(seen.map((row) => row.resourceRef)).toEqual(
      [...ids].reverse().map((id) => resourceRefFor(salt, id)),
    );

    expect(() =>
      queryLocalResources(principal({}, "2".repeat(32)), { limit: 2, cursor: first.nextCursor! }, options()),
    ).toThrow(LocalResourceInputError);
    expect(() =>
      queryLocalResources(principal(), { limit: 2, kinds: ["dependencies"], cursor: first.nextCursor! }, options()),
    ).toThrow(LocalResourceInputError);
  });

  test("an unknown project is honest-empty, and a malformed input is refused", () => {
    seed({ path: "/f/a/node_modules" });
    const unknown = queryLocalResources(principal(), { projectRef: `prj_${"0".repeat(32)}` }, options());
    expect(unknown.availability).toEqual({ state: "unavailable", reason: "not-captured" });
    expect(unknown.resources).toEqual([]);

    expect(() => queryLocalResources(principal(), { projectRef: "repo-a" }, options())).toThrow(
      LocalResourceInputError,
    );
    expect(() => queryLocalResources(principal(), { sessionRef: SESSION_A }, options())).toThrow(
      LocalResourceInputError,
    );
    expect(() => queryLocalResources(principal(), { limit: 101 }, options())).toThrow(LocalResourceInputError);
    expect(() =>
      queryLocalResources(principal(), { kinds: ["nope" as ResourceKind] }, options()),
    ).toThrow(ResourceQueryError);
  });

  test("no ledger yet is unavailable, not an empty machine", () => {
    store.close();
    rmSync(join(dir, "resources.sqlite"), { force: true });
    const page = queryLocalResources(principal(), {}, options());
    expect(page.availability).toEqual({ state: "unavailable", reason: "not-yet-computed" });
    expect(page.resources).toEqual([]);
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    store = opened.store;
  });

  test("a ledger that exists but cannot be read is temporarily unavailable, not not-yet-computed", () => {
    const sessionRef = (() => {
      seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", sessionId: SESSION_A });
      return queryLocalResources(principal(), {}, options()).resources[0]!.owner.sessionRef!;
    })();
    store.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(dir, `resources.sqlite${suffix}`), { force: true });
    writeFileSync(join(dir, "resources.sqlite"), "not a sqlite database");
    const unreadable = { state: "unavailable", reason: "temporarily-unavailable" };
    expect(queryLocalResources(principal(), {}, options()).availability).toEqual(unreadable);
    expect(queryLocalFootprint(principal(), {}, options()).availability).toEqual(unreadable);
    expect(queryLocalSessionFootprint(principal(), sessionRef, options()).availability).toEqual(unreadable);
    expect(queryLocalLeaks(principal(), 7, options()).availability).toEqual(unreadable);
    rmSync(join(dir, "resources.sqlite"), { force: true });
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    store = opened.store;
  });
});

describe("machine_footprint", () => {
  test("serves project refs, the machine layers, and the capacity verdict", () => {
    seed({ path: "/f/a/node_modules", state: "safe", privateBytes: 700 });
    seed({ path: "/f/b/node_modules", repoId: REPO_B, privateBytes: 300 });
    seed({ path: "/f/cache/pnpm", kind: "cache", scope: "machine", tool: "pnpm", state: "safe", privateBytes: 50 });
    const asked: Array<{ requested: number; reclaimableSafeBytes: number | null }> = [];
    const reader: LocalCapacityReader = (input) => {
      asked.push({ requested: input.requested, reclaimableSafeBytes: input.reclaimableSafeBytes });
      return capacityReading();
    };

    const dto = queryLocalFootprint(principal(), {}, { ...options(), readCapacity: reader });
    expect(dto.availability).toEqual({ state: "available", reason: null });
    const footprint = dto.footprint!;
    expect(footprint.projects.map((p) => p.project)).toEqual(["alpha", "beta"]);
    expect(footprint.projects[0]!.projectRef).toBe(ensureLocalIntegrationProjectRef(REPO_A, { directory: dir }));
    expect(footprint.projects[0]!.layers.sediment.safeBytes).toBe(700);
    expect(footprint.machine.layers).toEqual([
      expect.objectContaining({ tool: "pnpm", kind: "cache" }),
    ]);
    expect(footprint.drained).toEqual([]);
    expect(footprint.capacity).toEqual({
      verdict: "go_reduced",
      binding: "memory",
      reasons: ["memory_pressure_warn"],
    });
    expect(asked).toEqual([{ requested: 1, reclaimableSafeBytes: 750 }]);
    expectNoLocalIdentifiers(dto, []);
  });

  test("scopes to one project, and an unknown project is honest-empty", () => {
    seed({ path: "/f/a/node_modules" });
    seed({ path: "/f/b/node_modules", repoId: REPO_B });
    const projectB = ensureLocalIntegrationProjectRef(REPO_B, { directory: dir });
    const scoped = queryLocalFootprint(principal(), { projectRef: projectB }, {
      ...options(),
      readCapacity: () => capacityReading(),
    });
    expect(scoped.footprint!.projects.map((p) => p.project)).toEqual(["beta"]);

    const unknown = queryLocalFootprint(principal(), { projectRef: `prj_${"0".repeat(32)}` }, options());
    expect(unknown).toEqual({
      apiVersion: "v1",
      availability: { state: "unavailable", reason: "not-captured" },
      generatedAt: NOW,
      footprint: null,
    });
    expect(resolveLocalIntegrationProjectRef(`prj_${"0".repeat(32)}`, dir)).toBeNull();
  });

  test("a capacity reading that fails leaves capacity null, not invented", () => {
    seed({ path: "/f/a/node_modules" });
    const dto = queryLocalFootprint(principal(), {}, {
      ...options(),
      readCapacity: () => {
        throw new Error("vm_stat unavailable");
      },
    });
    expect(dto.availability.state).toBe("available");
    expect(dto.footprint!.capacity).toBeNull();
  });
});

describe("capacity_check", () => {
  test("passes the session count and the reclaimable safe bytes to the reading", () => {
    seed({ path: "/f/a/dist", kind: "build_output", state: "safe", privateBytes: 40 });
    seed({ path: "/f/a/node_modules", privateBytes: 60 });
    const asked: Array<{ requested: number; reclaimableSafeBytes: number | null }> = [];
    const dto = queryLocalCapacity(principal(), { sessions: 3 }, {
      ...options(),
      readCapacity: (input) => {
        asked.push({ requested: input.requested, reclaimableSafeBytes: input.reclaimableSafeBytes });
        return capacityReading({ requested: input.requested });
      },
    });
    expect(asked).toEqual([{ requested: 3, reclaimableSafeBytes: 40 }]);
    expect(dto.availability).toEqual({ state: "available", reason: null });
    expect(dto.reading!.requested).toBe(3);
  });

  test("with no ledger the reclaimable bytes are unknown, not zero", () => {
    store.close();
    rmSync(join(dir, "resources.sqlite"), { force: true });
    const asked: Array<number | null> = [];
    queryLocalCapacity(principal(), {}, {
      ...options(),
      readCapacity: (input) => {
        asked.push(input.reclaimableSafeBytes);
        return capacityReading();
      },
    });
    expect(asked).toEqual([null]);
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    store = opened.store;
  });

  test("a session count outside 1..32 is refused", () => {
    for (const sessions of [0, 33, 1.5]) {
      expect(() => queryLocalCapacity(principal(), { sessions }, options())).toThrow(LocalResourceInputError);
    }
  });
});

describe("pending: a queued click on its row", () => {
  test("shows on the row it names, and on no other row, until it lapses", () => {
    const owned = seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", sessionId: SESSION_A });
    const lapsed = seed({ path: "/f/a/.claude/worktrees/y", kind: "worktree", sessionId: SESSION_A });
    const untouched = seed({ path: "/f/cache/pnpm", kind: "cache", scope: "machine", tool: "pnpm" });
    const request = queued(owned);
    queued(lapsed, { expiresAt: NOW });
    // A file the runner could not have written: skipped, never fatal.
    writeFileSync(join(actionInboxDirectory(dir), `req_${"e".repeat(32)}.json`), "not json", { mode: 0o600 });

    const salt = readOrCreateSalt(dir);
    const rows = new Map(queryLocalResources(principal(), {}, options()).resources.map((row) => [row.resourceRef, row]));
    expect(rows.get(resourceRefFor(salt, owned))!.pending).toEqual({ requestRef: request.requestRef, queuedAt: NOW });
    expect(rows.get(resourceRefFor(salt, lapsed))!.pending).toBeNull();
    expect(rows.get(resourceRefFor(salt, untouched))!.pending).toBeNull();
    expectNoLocalIdentifiers([...rows.values()], [owned, lapsed, untouched]);

    // One row shape everywhere: the session read shows it too.
    const sessionRef = rows.get(resourceRefFor(salt, owned))!.owner.sessionRef!;
    const session = new Map(
      queryLocalSessionFootprint(principal(), sessionRef, options()).resources.map((row) => [row.resourceRef, row]),
    );
    expect(session.get(resourceRefFor(salt, owned))!.pending).toEqual({ requestRef: request.requestRef, queuedAt: NOW });
    expect(session.get(resourceRefFor(salt, lapsed))!.pending).toBeNull();

    // A minute before it lapses it still shows; at its expiry it does not.
    const later = (ms: number) => ({ ...options(), now: new Date(Date.parse(request.expiresAt) + ms) });
    const at = (ms: number) =>
      queryLocalResources(principal(), {}, later(ms)).resources.find((row) => row.resourceRef === resourceRefFor(salt, owned))!.pending;
    expect(at(-60_000)).not.toBeNull();
    expect(at(0)).toBeNull();
  });

  test("an absent inbox reads as nothing pending, and the read creates no folder", () => {
    seed({ path: "/f/a/node_modules" });
    const page = queryLocalResources(principal(), {}, options());
    expect(page.resources.map((row) => row.pending)).toEqual([null]);
    expect(existsSync(actionsDirectory(dir))).toBe(false);
  });

  test("an inbox reached through a symlink reads as empty and is left as it is", () => {
    const id = seed({ path: "/f/a/node_modules" });
    const elsewhere = mkdtempSync(join(tmpdir(), "seorak-resource-reads-elsewhere-"));
    try {
      // A whole, valid request under the link's target: still not read through it.
      const target = join(elsewhere, "inbox");
      mkdirSync(target, { mode: 0o700 });
      const file = queuedFileText(id);
      writeFileSync(join(target, file.name), file.text, { mode: 0o600 });
      symlinkSync(elsewhere, actionsDirectory(dir));
      expect(queryLocalResources(principal(), {}, options()).resources.map((row) => row.pending)).toEqual([null]);
      expect(readdirSync(target)).toEqual([file.name]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test("a restricted credential is refused before the inbox is read", () => {
    const owned = seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", sessionId: SESSION_A });
    queued(owned);
    const sessionRef = queryLocalResources(principal(), {}, options()).resources[0]!.owner.sessionRef!;
    const reads: string[] = [];
    const withInbox = {
      ...options(),
      readPendingActions: () => {
        reads.push("inbox");
        throw new Error("a restricted credential must not read the action inbox");
      },
    };
    for (const restrictions of [
      { repoId: REPO_A },
      { dataNotBefore: "2025-12-01T00:00:00.000Z" },
      { dataNotAfter: "2026-01-01T00:00:00.000Z" },
    ]) {
      const restricted = principal(restrictions);
      expect(() => queryLocalResources(restricted, {}, withInbox)).toThrow(LocalResourceRestrictedError);
      expect(() => queryLocalSessionFootprint(restricted, sessionRef, withInbox)).toThrow(LocalResourceRestrictedError);
    }
    expect(reads).toEqual([]);
    // The same reader is the one an unrestricted read uses.
    expect(() => queryLocalResources(principal(), {}, withInbox)).toThrow(/must not read the action inbox/);
    expect(reads).toEqual(["inbox"]);
  });
});

describe("lastOutcome: how its last fix request ended", () => {
  /** One line the runner writes when a request ends, `minutes` before now. */
  const ended = (resourceId: string | null, minutes: number, overrides: object = {}) => ({
    v: 1,
    at: new Date(NOW_DATE.getTime() - minutes * 60_000).toISOString(),
    runId: "run-1",
    phase: "request",
    requestRef: `req_${"d".repeat(32)}`,
    resourceId,
    kind: "worktree",
    scope: "project",
    repoId: REPO_A,
    action: "clear_lock",
    source: "web",
    outcome: "skipped",
    reason: null,
    removed: 0,
    partial: 0,
    bytesFreed: 0,
    pruned: 0,
    trashed: 0,
    bytesTrashed: 0,
    skipped: { git_running: 1 },
    left: 1,
    ...overrides,
  });
  const writeAudit = (...lines: object[]) => {
    mkdirSync(actionsDirectory(dir), { recursive: true, mode: 0o700 });
    writeFileSync(actionAuditPath(dir), lines.map((line) => `${JSON.stringify(line)}\n`).join(""), { mode: 0o600 });
  };

  test("shows its codes on the row the audit names, on no other, in both row answers", () => {
    const owned = seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", sessionId: SESSION_A });
    const untouched = seed({ path: "/f/cache/pnpm", kind: "cache", scope: "machine", tool: "pnpm" });
    writeAudit(ended(owned, 10));
    const served = { at: new Date(NOW_DATE.getTime() - 10 * 60_000).toISOString(), outcome: "skipped", reason: null, left: ["git_running"] };

    const salt = readOrCreateSalt(dir);
    const rows = new Map(queryLocalResources(principal(), {}, options()).resources.map((row) => [row.resourceRef, row]));
    expect(rows.get(resourceRefFor(salt, owned))!.lastOutcome).toEqual(served);
    expect(rows.get(resourceRefFor(salt, untouched))!.lastOutcome).toBeNull();
    expectNoLocalIdentifiers([...rows.values()], [owned, untouched]);

    const sessionRef = rows.get(resourceRefFor(salt, owned))!.owner.sessionRef!;
    const session = queryLocalSessionFootprint(principal(), sessionRef, options()).resources;
    expect(session.find((row) => row.resourceRef === resourceRefFor(salt, owned))!.lastOutcome).toEqual(served);
  });

  test("reads the audit once per answer, never per row", () => {
    seed({ path: "/f/a/node_modules" });
    seed({ path: "/f/a/dist", kind: "build_output" });
    seed({ path: "/f/cache/pnpm", kind: "cache", scope: "machine", tool: "pnpm" });
    const reads: string[] = [];
    const counting = { ...options(), readLastOutcomes: () => (reads.push("audit"), new Map()) };
    expect(queryLocalResources(principal(), {}, counting).resources).toHaveLength(3);
    expect(reads).toEqual(["audit"]);
  });

  test("an absent audit reads as none recorded, and the read creates no folder", () => {
    seed({ path: "/f/a/node_modules" });
    expect(queryLocalResources(principal(), {}, options()).resources.map((row) => row.lastOutcome)).toEqual([null]);
    expect(existsSync(actionsDirectory(dir))).toBe(false);
  });

  test("a restricted credential is refused before the audit is read", () => {
    seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", sessionId: SESSION_A });
    const sessionRef = queryLocalResources(principal(), {}, options()).resources[0]!.owner.sessionRef!;
    const reads: string[] = [];
    const withAudit = {
      ...options(),
      readLastOutcomes: () => {
        reads.push("audit");
        throw new Error("a restricted credential must not read the audit");
      },
    };
    for (const restrictions of [{ repoId: REPO_A }, { dataNotBefore: "2025-12-01T00:00:00.000Z" }, { dataNotAfter: "2026-01-01T00:00:00.000Z" }]) {
      const restricted = principal(restrictions);
      expect(() => queryLocalResources(restricted, {}, withAudit)).toThrow(LocalResourceRestrictedError);
      expect(() => queryLocalSessionFootprint(restricted, sessionRef, withAudit)).toThrow(LocalResourceRestrictedError);
    }
    expect(reads).toEqual([]);
    expect(() => queryLocalResources(principal(), {}, withAudit)).toThrow(/must not read the audit/);
    expect(reads).toEqual(["audit"]);
  });
});

describe("session_footprint", () => {
  test("returns what one session made, by ref", () => {
    const mine = seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", sessionId: SESSION_A });
    seed({ path: "/f/b/.claude/worktrees/y", kind: "worktree", repoId: REPO_B, sessionId: SESSION_B });
    const sessionRef = queryLocalResources(principal(), { kinds: ["worktree"], projectRef: ensureLocalIntegrationProjectRef(REPO_A, { directory: dir }) }, options())
      .resources[0]!.owner.sessionRef!;

    const dto = queryLocalSessionFootprint(principal(), sessionRef, options());
    expect(dto.availability).toEqual({ state: "available", reason: null });
    expect(dto.sessionRef).toBe(sessionRef);
    expect(dto.resources.map((row) => row.resourceRef)).toEqual([resourceRefFor(readOrCreateSalt(dir), mine)]);
    expectNoLocalIdentifiers(dto, [mine]);
  });

  test("an unknown session is honest-empty, and a malformed ref is refused", () => {
    seed({ path: "/f/b/.claude/worktrees/y", kind: "worktree", repoId: REPO_B, sessionId: SESSION_B });
    const unknown = queryLocalSessionFootprint(principal(), `ses_${"0".repeat(32)}`, options());
    expect(unknown.availability).toEqual({ state: "unavailable", reason: "not-captured" });
    expect(unknown.resources).toEqual([]);

    expect(() => queryLocalSessionFootprint(principal(), SESSION_A, options())).toThrow(LocalResourceInputError);
  });
});

describe("a stored safe checked longer ago than its bound, by the read's own clock, serves fail-closed", () => {
  const TWO_HOURS_BEFORE = new Date(NOW_DATE.getTime() - 2 * 60 * 60_000).toISOString();
  const FAIL_CLOSED = { state: "needs_review", reasons: ["unverified"], fix: null };

  test("in the list and its state filter", () => {
    const fresh = seed({ path: "/f/a/node_modules", state: "safe" });
    const stale = seed({ path: "/f/b/node_modules", repoId: REPO_B, state: "safe", checkedAt: TWO_HOURS_BEFORE });
    const salt = readOrCreateSalt(dir);
    const byRef = new Map(queryLocalResources(principal(), {}, options()).resources.map((row) => [row.resourceRef, row]));
    expect(byRef.get(resourceRefFor(salt, fresh))).toMatchObject({ state: "safe", fix: "clean" });
    expect(byRef.get(resourceRefFor(salt, stale))).toMatchObject(FAIL_CLOSED);
    expect(queryLocalResources(principal(), { states: ["safe"] }, options()).resources.map((row) => row.resourceRef)).toEqual([resourceRefFor(salt, fresh)]);
  });

  test("in the footprint totals and the reclaimable bytes its capacity reading is given", () => {
    seed({ path: "/f/a/node_modules", state: "safe", privateBytes: 700 });
    seed({ path: "/f/a/pkg/node_modules", state: "safe", privateBytes: 300, checkedAt: TWO_HOURS_BEFORE });
    seed({ path: "/f/cache/pnpm", kind: "cache", scope: "machine", tool: "pnpm", state: "safe", privateBytes: 50, checkedAt: TWO_HOURS_BEFORE });
    const asked: Array<number | null> = [];
    const dto = queryLocalFootprint(principal(), {}, {
      ...options(),
      readCapacity: (input) => {
        asked.push(input.reclaimableSafeBytes);
        return capacityReading();
      },
    });
    const footprint = dto.footprint!;
    expect(footprint.projects[0]!.layers.sediment.safeBytes).toBe(700);
    expect(footprint.machine.layers.map((layer) => layer.totals.safeBytes)).toEqual([0]);
    expect(asked).toEqual([700]);
  });

  test("in the reclaimable bytes the capacity check is given", () => {
    seed({ path: "/f/a/dist", kind: "build_output", state: "safe", privateBytes: 40 });
    seed({ path: "/f/b/dist", kind: "build_output", repoId: REPO_B, state: "safe", privateBytes: 60, checkedAt: TWO_HOURS_BEFORE });
    const asked: Array<number | null> = [];
    queryLocalCapacity(principal(), { sessions: 1 }, {
      ...options(),
      readCapacity: (input) => {
        asked.push(input.reclaimableSafeBytes);
        return capacityReading({ requested: input.requested });
      },
    });
    expect(asked).toEqual([40]);
  });

  test("in a session's footprint", () => {
    const fresh = seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", sessionId: SESSION_A, state: "safe" });
    const stale = seed({ path: "/f/a/.claude/worktrees/y", kind: "worktree", sessionId: SESSION_A, state: "safe", checkedAt: TWO_HOURS_BEFORE });
    const salt = readOrCreateSalt(dir);
    const sessionRef = queryLocalResources(principal(), { kinds: ["worktree"] }, options()).resources[0]!.owner.sessionRef!;
    const byRef = new Map(queryLocalSessionFootprint(principal(), sessionRef, options()).resources.map((row) => [row.resourceRef, row]));
    expect(byRef.get(resourceRefFor(salt, fresh))).toMatchObject({ state: "safe" });
    expect(byRef.get(resourceRefFor(salt, stale))).toMatchObject(FAIL_CLOSED);
  });
});

describe("leak_report", () => {
  test("mints leak refs and traces to project and session refs", () => {
    const leakA = seedLeak(REPO_A, [SESSION_A, "not-in-history"]);
    const dto = queryLocalLeaks(principal(), 7, options());
    expect(dto.availability).toEqual({ state: "available", reason: null });
    expect(dto.rangeDays).toBe(7);
    const [finding] = dto.findings;
    expect(finding!.leakRef).toBe(leakRefFor(readOrCreateSalt(dir), leakA));
    expect(finding!.tracedTo.projectRef).toBe(ensureLocalIntegrationProjectRef(REPO_A, { directory: dir }));
    expect(finding!.tracedTo.sessionRefs).toHaveLength(1);
    expect(finding!.tracedTo.sessionRefs[0]).toMatch(/^ses_[0-9a-f]{32}$/);
    // An open finding, and no Prevent is built: nothing is offered (offers.ts leakPrevent).
    expect(finding!.status).toBe("open");
    expect(finding!.prevent).toBeNull();
    expectNoLocalIdentifiers(dto, [leakA]);
  });

  test("only 7 and 30 days are windows", () => {
    expect(() => queryLocalLeaks(principal(), 14 as 7, options())).toThrow(LocalResourceInputError);
  });
});

test("mints refs under the salt of the directory it reads, not the one SEORAK_DIR names", () => {
  const given = "ab".repeat(32);
  writeFileSync(join(dir, "repo-salt"), given, "utf8");
  const id = seed({ path: "/f/a/node_modules" });
  const [row] = queryLocalResources(principal(), {}, options()).resources;
  expect(row!.resourceRef).toBe(resourceRefFor(given, id));
  expect(readOrCreateSalt()).not.toBe(given);
});

test("every read refuses a credential limited to a project or dates, before any read or input check", () => {
  seed({ path: "/f/a/.claude/worktrees/x", kind: "worktree", sessionId: SESSION_A });
  seedLeak(REPO_A, []);
  const reader: LocalCapacityReader = () => {
    throw new Error("a restricted credential must not read the machine");
  };
  const withReader = { ...options(), readCapacity: reader };
  for (const restrictions of [
    { repoId: REPO_A },
    { dataNotBefore: "2025-12-01T00:00:00.000Z", dataNotAfter: "2026-01-01T00:00:00.000Z" },
  ]) {
    const restricted = principal(restrictions);
    const reads: Array<[string, () => unknown]> = [
      ["capacity_check", () => queryLocalCapacity(restricted, { sessions: 0 }, withReader)],
      ["machine_footprint", () => queryLocalFootprint(restricted, { projectRef: "repo-a" }, withReader)],
      ["list_resources", () => queryLocalResources(restricted, { limit: 0 }, withReader)],
      ["session_footprint", () => queryLocalSessionFootprint(restricted, "not-a-ref", withReader)],
      ["leak_report", () => queryLocalLeaks(restricted, 14 as 7, withReader)],
    ];
    for (const [name, read] of reads) {
      expect(read, `${name} ${JSON.stringify(restrictions)}`).toThrow(LocalResourceRestrictedError);
    }
  }
});

test("reads never create a ledger", () => {
  store.close();
  rmSync(join(dir, "resources.sqlite"), { force: true });
  queryLocalLeaks(principal(), 7, options());
  queryLocalResources(principal(), {}, options());
  queryLocalFootprint(principal(), {}, { ...options(), readCapacity: () => capacityReading() });
  queryLocalCapacity(principal(), {}, { ...options(), readCapacity: () => capacityReading() });
  expect(existsSync(join(dir, "resources.sqlite"))).toBe(false);
  const opened = openResourceStore({ directory: dir });
  if (!opened.ok) throw new Error(opened.reason);
  store = opened.store;
});

describe("a scan that skipped repositories because git is too old", () => {
  const PARTIAL = { state: "partial", reason: "not-captured" };
  const FULL = { state: "available", reason: null };

  test("marks the footprint and the rows of what it skipped as partial, and of nothing else", () => {
    seed({ path: "/w/alpha/node_modules" });
    seed({ path: "/w/beta/node_modules", repoId: REPO_B });
    store.writeState("pass", { completedAt: NOW, oldGitRepoIds: [REPO_A] }, NOW);
    const [alpha, beta] = [REPO_A, REPO_B].map((id) => ensureLocalIntegrationProjectRef(id, { directory: dir })) as [string, string];
    const footprint = (projectRef?: string) =>
      queryLocalFootprint(principal(), projectRef === undefined ? {} : { projectRef }, options()).availability;
    const rows = (input: Parameters<typeof queryLocalResources>[1]) => queryLocalResources(principal(), input, options()).availability;
    expect([footprint(), footprint(alpha), footprint(beta)]).toEqual([PARTIAL, PARTIAL, FULL]);
    expect([rows({}), rows({ projectRef: alpha }), rows({ projectRef: beta })]).toEqual([PARTIAL, PARTIAL, FULL]);
    expect([rows({ kinds: ["worktree", "temp_dir"] }), rows({ kinds: ["temp_dir"] })]).toEqual([PARTIAL, FULL]);
  });
});
