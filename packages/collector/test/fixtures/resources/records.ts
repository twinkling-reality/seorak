/** Shared builders for resource ledger tests. Paths here are fixture strings, never real locations. */
import type { LeakRecord, ResourceRecord } from "../../../src/resources/store.ts";
import { resourceIdFor } from "../../../src/resources/ids.ts";

export const NOW = "2026-12-06T12:00:00.000Z";

export function sampleRecord(overrides: Partial<ResourceRecord> = {}): ResourceRecord {
  const path = overrides.location?.type === "path" ? overrides.location.path : "/fixture/repo/node_modules";
  return {
    resourceId: resourceIdFor("dependencies", { type: "path", path }),
    kind: "dependencies",
    tool: "npm",
    scope: "project",
    repoId: "repo-a",
    repoLabel: "alpha",
    location: { type: "path", path },
    root: "/fixture/repo",
    device: 1,
    inode: 42,
    label: "node_modules",
    layer: "sediment",
    ruleId: null,
    pattern: null,
    owner: {
      sessionId: null,
      agent: null,
      attribution: "none",
      state: "unknown",
      command: null,
    },
    bytes: {
      apparent: 2_000,
      private: 1_000,
      basis: "apfs_private",
      measuredAt: NOW,
      topMtimeMs: 1,
    },
    cloneGroup: null,
    group: null,
    firstSeenAt: NOW,
    bornAt: null,
    lastActivityAt: NOW,
    lastSeenAt: NOW,
    goneAt: null,
    classification: {
      state: "needs_review",
      reasons: ["unverified"],
      checkedAt: NOW,
      fingerprint: "a".repeat(64),
    },
    fix: null,
    prevent: null,
    facts: {},
    ...overrides,
  };
}


/**
 * The bytes the scanner stores when it sizes an item at `atMs` whose lstat gave `seen`: a size its
 * rule (store.ts `sizeDue`) reads as current at `atMs`. Takes the stats, never a path.
 */
export function currentBytes(seen: { mtimeMs: number }, atMs: number): ResourceRecord["bytes"] {
  return { apparent: 2_000, private: 1_000, basis: "apfs_private", measuredAt: new Date(atMs).toISOString(), topMtimeMs: Math.floor(seen.mtimeMs) };
}

/** The temp root group fixtures sit under. A fixture string, never a real location. */
export const TEMP_ROOT = "/fixture/T";

/** A temp group row: one catalog pattern's members under TEMP_ROOT, or (null) the other entries. */
export function sampleGroupRecord(pattern: string | null, overrides: Partial<ResourceRecord> = {}): ResourceRecord {
  const location = { type: "group" as const, root: TEMP_ROOT, pattern };
  return sampleRecord({
    resourceId: resourceIdFor("temp_dir", location),
    kind: "temp_dir",
    tool: pattern === null ? "unknown" : "test-harness",
    scope: "machine",
    repoId: null,
    repoLabel: null,
    location,
    root: TEMP_ROOT,
    inode: null,
    label: pattern === null ? "other temp entries" : `$TMP/${pattern}`,
    layer: "water",
    ruleId: pattern === null ? null : "S1",
    pattern: `$TMP/${pattern ?? "*"}`,
    owner: { sessionId: null, agent: null, attribution: pattern === null ? "none" : "pattern", state: "unknown", command: null },
    bytes: { apparent: null, private: null, basis: null, measuredAt: null, topMtimeMs: null },
    group: { members: 0, measuredMembers: 0, eligible: null, eligibleBytes: null },
    lastActivityAt: null,
    ...overrides,
  });
}

export function sampleLeak(overrides: Partial<LeakRecord> = {}): LeakRecord {
  return {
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
    ...overrides,
  };
}
