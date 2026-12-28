/*
 * The footprint's `drained` (ADR 011 decisions 8a and 9, U5c): what the
 * reclaim runner freed in the last 24 hours, read from its local audit and
 * served content-free. One entry per request; a member counts when its
 * "after" line says it was removed whole and its "before" line names what it
 * was. What it freed is the smaller of what the removal counted
 * and the ledger's private size, so a clone never reads as freed space. A
 * line that cannot be read reports nothing; nothing is guessed.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ResourceFixAction, ResourceKind, ResourceScope } from "@seorak/types";
import { AUDIT_TAIL_BYTES, DRAINED_MAX, readDrains } from "../src/actions/drained.ts";
import { ensureLocalIntegrationProjectRef, type LocalIntegrationPrincipal } from "../src/local-integration-store.ts";
import {
  LOCAL_OWNER_RESOURCE_READER,
  firstPartyFootprint,
  queryLocalFootprint,
} from "../src/local-resource-queries.ts";
import { appendLocalEvent, openLocalHistory } from "../src/local-store.ts";
import { actionAuditPath, actionsDirectory, rotatedAuditName } from "../src/paths.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { layerFor } from "../src/resources/model.ts";
import { openResourceStore, type ResourceStore } from "../src/resources/store.ts";
import { NOW, sampleRecord } from "./fixtures/resources/records.ts";

/**
 * `afterFstat` runs once right after the read's `fstat`, so a test can shorten
 * the file between the two; `afterReaddir` runs once right after a listing;
 * `reads` counts `readSync` calls while not null,
 * and stops a read that would spin. No production seam.
 */
const hooks = vi.hoisted(() => ({ afterFstat: null as (() => void) | null, afterReaddir: null as (() => void) | null, reads: null as number | null }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    fstatSync: ((...args: Parameters<typeof actual.fstatSync>) => {
      const stats = actual.fstatSync(...args);
      const after = hooks.afterFstat;
      hooks.afterFstat = null;
      after?.();
      return stats;
    }) as typeof actual.fstatSync,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      const names = actual.readdirSync(...args);
      const after = hooks.afterReaddir;
      hooks.afterReaddir = null;
      after?.();
      return names;
    }) as typeof actual.readdirSync,
    readSync: ((...args: Parameters<typeof actual.readSync>) => {
      if (hooks.reads !== null) {
        hooks.reads += 1;
        if (hooks.reads > 100) throw new Error("the read did not stop");
      }
      return actual.readSync(...args);
    }) as typeof actual.readSync,
  };
});

const REPO_A = "a".repeat(64);
const REPO_B = "b".repeat(64);
const REPO_C = "c".repeat(64);
const NOW_DATE = new Date(NOW);
const NOW_MS = NOW_DATE.getTime();
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

let dir: string;
let store: ResourceStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seorak-drained-"));
  const opened = openResourceStore({ directory: dir });
  if (!opened.ok) throw new Error(opened.reason);
  store = opened.store;
  for (const [repoId, label] of [
    [REPO_A, "alpha"],
    [REPO_B, "beta"],
  ] as const) {
    appendLocalEvent(
      {
        kind: "session.start",
        eventId: `${label}-start`,
        sessionId: `session-${label}`,
        at: "2026-12-06T11:00:00.000Z",
        repoId,
        repoLabel: label,
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      dir,
    );
  }
  mkdirSync(actionsDirectory(dir), { recursive: true, mode: 0o700 });
});

afterEach(() => {
  hooks.afterFstat = null;
  hooks.afterReaddir = null;
  hooks.reads = null;
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function principal(): LocalIntegrationPrincipal {
  return {
    credentialId: "1".repeat(32),
    audience: "http://127.0.0.1:4317/api/v1",
    scopes: ["resources:read", "footprint:read"],
    expiresAt: "2027-01-01T00:00:00.000Z",
    restrictions: { repoId: null, dataNotBefore: null, dataNotAfter: null },
    authorizedAt: NOW,
  };
}

const options = () => ({ directory: dir, now: NOW_DATE, readCapacity: () => { throw new Error("no capacity in these tests"); } });

const footprint = (input: { projectRef?: string } = {}) => queryLocalFootprint(principal(), input, options()).footprint!;

/** A ledger row, so a project has a place in the footprint. */
function seedRow(path: string, repoId: string, label: string): void {
  store.upsertResource(
    sampleRecord({
      resourceId: resourceIdFor("dependencies", { type: "path", path }),
      kind: "dependencies",
      scope: "project",
      repoId,
      repoLabel: label,
      location: { type: "path", path },
      label: "node_modules",
      layer: layerFor("dependencies", "project"),
    }),
  );
}

interface Member {
  runId?: string;
  requestRef?: string;
  location?: string;
  kind?: ResourceKind;
  scope?: ResourceScope;
  repoId?: string | null;
  action?: ResourceFixAction;
  outcome?: "removed" | "partial" | "trashed" | "pruned" | "skipped";
  bytesFreed?: number;
  /** Absent leaves the field off the "before" line. */
  ledgerPrivateBytes?: number | null | "absent";
  /** The "after" line's time. */
  at?: string;
}

let seq = 0;
const hex = (n: number) => n.toString(16).padStart(32, "0");

/** One member's "before" and "after" lines, as the runner writes them. */
function member(m: Member = {}): Array<Record<string, unknown>> {
  seq += 1;
  const runId = m.runId ?? "0123456789abcdef";
  const requestRef = m.requestRef ?? `req_${hex(seq)}`;
  const location = m.location ?? `/f/secret/item-${seq}`;
  const scope = m.scope ?? "machine";
  const repoId = m.repoId === undefined ? (scope === "project" ? REPO_A : null) : m.repoId;
  const at = m.at ?? new Date(NOW_MS - HOUR_MS).toISOString();
  const before: Record<string, unknown> = {
    v: 1,
    at,
    runId,
    phase: "before",
    requestRef,
    resourceId: `rsc_local_${hex(seq)}`,
    kind: m.kind ?? "temp_dir",
    scope,
    repoId,
    action: m.action ?? "clean",
    source: "http",
    location,
    setAside: `/f/secret/.seorak-reclaim-${runId}-${seq}`,
    inode: 1_000 + seq,
    device: 7,
    privateBytes: 999_999_999,
  };
  if (m.ledgerPrivateBytes !== "absent") before.ledgerPrivateBytes = m.ledgerPrivateBytes === undefined ? 1_000_000 : m.ledgerPrivateBytes;
  const outcome = m.outcome ?? "removed";
  const after = {
    v: 1,
    at,
    runId,
    phase: "after",
    requestRef,
    location,
    outcome,
    reason: outcome === "skipped" ? "in_use" : null,
    setAside: outcome === "partial" ? before.setAside : null,
    bytesFreed: m.bytesFreed ?? 4_096,
    bytesTrashed: outcome === "trashed" ? 4_096 : 0,
    error: outcome === "partial" ? "stopped" : null,
  };
  return [before, after];
}

function writeAudit(...lines: Array<Record<string, unknown> | string>): void {
  appendFileSync(
    actionAuditPath(dir),
    lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n",
    { mode: 0o600 },
  );
}

const minutesAgo = (n: number) => new Date(NOW_MS - n * 60_000).toISOString();

describe("which audit lines drain which layer", () => {
  test("each removed kind drains the layer the footprint draws it in, newest first", () => {
    const refA = ensureLocalIntegrationProjectRef(REPO_A, { directory: dir });
    writeAudit(
      ...member({ kind: "temp_dir", scope: "machine", bytesFreed: 500, ledgerPrivateBytes: 400, at: minutesAgo(90) }),
      ...member({ kind: "temp_dir", scope: "project", bytesFreed: 300, at: minutesAgo(80) }),
      ...member({ kind: "dependencies", scope: "project", bytesFreed: 301, at: minutesAgo(70) }),
      ...member({ kind: "build_output", scope: "project", bytesFreed: 302, at: minutesAgo(60) }),
      ...member({ kind: "cache", scope: "machine", bytesFreed: 303, at: minutesAgo(50) }),
      ...member({ kind: "agent_data", scope: "machine", action: "clean", bytesFreed: 304, at: minutesAgo(40) }),
      ...member({ kind: "agent_data", scope: "project", bytesFreed: 305, at: minutesAgo(30) }),
      ...member({ kind: "worktree", scope: "project", action: "remove_worktree", bytesFreed: 306, at: minutesAgo(20) }),
    );
    expect(footprint().drained).toEqual([
      { at: minutesAgo(20), projectRef: refA, layer: "surface", bytesFreed: 306 },
      { at: minutesAgo(30), projectRef: refA, layer: "surface", bytesFreed: 305 },
      { at: minutesAgo(40), projectRef: null, layer: "agent_data", bytesFreed: 304 },
      { at: minutesAgo(50), projectRef: null, layer: "cache", bytesFreed: 303 },
      { at: minutesAgo(60), projectRef: refA, layer: "sediment", bytesFreed: 302 },
      { at: minutesAgo(70), projectRef: refA, layer: "sediment", bytesFreed: 301 },
      { at: minutesAgo(80), projectRef: refA, layer: "water", bytesFreed: 300 },
      { at: minutesAgo(90), projectRef: null, layer: "temp_dir", bytesFreed: 400 },
    ]);
  });

  test("trash, clear_lock, a prune, a worktree partial, skips, remainders, request lines and a before with no after drain nothing", () => {
    const [orphanBefore] = member({ bytesFreed: 9 });
    writeAudit(
      // Trash frees nothing until the developer empties the Trash.
      ...member({ action: "trash", kind: "dependencies", scope: "project", outcome: "trashed", bytesFreed: 50 }),
      ...member({ action: "trash", kind: "dependencies", scope: "project", outcome: "removed", bytesFreed: 51 }),
      // clear_lock frees a lock in the git dir: bedrock, no layer. Left out by action, whatever the bound says.
      ...member({ action: "clear_lock", kind: "worktree", scope: "project", outcome: "removed", bytesFreed: 41, ledgerPrivateBytes: 1_000 }),
      // git does not say what a partial worktree removal deleted.
      ...member({ action: "remove_worktree", kind: "worktree", scope: "project", outcome: "partial", bytesFreed: 52 }),
      // A tool's own prune frees part of an item, and nothing says how much of it was private (A2).
      ...member({ action: "clean", kind: "cache", scope: "machine", outcome: "pruned", bytesFreed: 0, ledgerPrivateBytes: 1_000 }),
      ...member({ action: "clean", kind: "cache", scope: "machine", outcome: "pruned", bytesFreed: 900, ledgerPrivateBytes: 1_000 }),
      // A skipped member freed nothing, whatever a hand-written count says.
      ...member({ outcome: "skipped", bytesFreed: 777 }),
      { v: 1, at: minutesAgo(5), runId: "0123456789abcdef", phase: "remainders", locations: ["/f/secret/.seorak-reclaim-x-1"] },
      // A request line alone is a summary, not a source.
      {
        v: 1, at: minutesAgo(5), runId: "0123456789abcdef", phase: "request", requestRef: `req_${hex(9_999)}`,
        resourceId: "rsc_local", kind: "temp_dir", scope: "machine", repoId: null, action: "clean", source: "http",
        outcome: "done", reason: null, removed: 1, partial: 0, bytesFreed: 5_000, trashed: 0, bytesTrashed: 0, skipped: {}, left: 0,
      },
      // A clean the runner never says it finished: outcomes it does not write.
    ...member({ outcome: "trashed", bytesFreed: 53 }),
    // A run killed mid-member: a "before" with no "after".
      orphanBefore!,
    );
    expect(footprint().drained).toEqual([]);
  });

  test("a removal that stopped part way reports nothing: the private bytes it is bounded by may be what stayed", () => {
    writeAudit(...member({ outcome: "partial", bytesFreed: 300, ledgerPrivateBytes: 1_000 }), ...member({ outcome: "partial", bytesFreed: 5_000, ledgerPrivateBytes: 1_000 }));
    expect(readDrains(dir, NOW_DATE)).toEqual([]);
    expect(footprint().drained).toEqual([]);
  });
});

describe("what a drain freed is a floor", () => {
  test("the smaller of what the removal counted and the ledger's private size", () => {
    writeAudit(
      ...member({ bytesFreed: 1_000, ledgerPrivateBytes: 250, at: minutesAgo(10) }),
      ...member({ bytesFreed: 250, ledgerPrivateBytes: 1_000, at: minutesAgo(20) }),
    );
    expect(footprint().drained.map((d) => d.bytesFreed)).toEqual([250, 250]);
  });

  test("a ledger size that is null, absent or not a byte count reports nothing for its member", () => {
    const bad: Array<number | null | "absent"> = [null, "absent", -1, 1.5, Number.MAX_SAFE_INTEGER + 1];
    bad.forEach((ledgerPrivateBytes, i) => {
      const requestRef = `req_${hex(6_000 + i)}`;
      writeAudit(...member({ requestRef, bytesFreed: 100 }), ...member({ requestRef, bytesFreed: 4_096, ledgerPrivateBytes }));
    });
    expect(footprint().drained.map((d) => d.bytesFreed)).toEqual(bad.map(() => 100));
  });

  test("a member whose floor is zero adds nothing, and a request that freed nothing is no entry", () => {
    writeAudit(...member({ bytesFreed: 4_096, ledgerPrivateBytes: 0 }), ...member({ outcome: "removed", bytesFreed: 0 }));
    expect(footprint().drained).toEqual([]);
  });
});

describe("one entry per request", () => {
  test("members of one request sum into one entry at its newest member's time", () => {
    const requestRef = `req_${hex(4_242)}`;
    writeAudit(
      ...member({ requestRef, bytesFreed: 200, at: minutesAgo(29) }),
      ...member({ requestRef, bytesFreed: 100, at: minutesAgo(30) }),
      ...member({ requestRef, outcome: "skipped", bytesFreed: 0, at: minutesAgo(28) }),
    );
    expect(footprint().drained).toEqual([{ at: minutesAgo(29), projectRef: null, layer: "temp_dir", bytesFreed: 300 }]);
  });

  test("a member with no ledger size cannot move its request's time", () => {
    const requestRef = `req_${hex(4_245)}`;
    writeAudit(...member({ requestRef, bytesFreed: 100, at: minutesAgo(30) }), ...member({ requestRef, bytesFreed: 50, ledgerPrivateBytes: null, at: minutesAgo(10) }));
    expect(footprint().drained).toEqual([{ at: minutesAgo(30), projectRef: null, layer: "temp_dir", bytesFreed: 100 }]);
  });

  test("a request whose sum is past a safe integer reports nothing", () => {
    const requestRef = `req_${hex(4_244)}`;
    const huge = Number.MAX_SAFE_INTEGER;
    writeAudit(
      ...member({ requestRef, bytesFreed: huge, ledgerPrivateBytes: huge }),
      ...member({ requestRef, bytesFreed: huge, ledgerPrivateBytes: huge }),
      ...member({ bytesFreed: 42 }),
    );
    expect(footprint().drained.map((d) => d.bytesFreed)).toEqual([42]);
  });

  test("a second after line for one member counts once", () => {
    const [before, after] = member({ bytesFreed: 10 });
    writeAudit(before!, after!, after!);
    expect(footprint().drained.map((d) => d.bytesFreed)).toEqual([10]);
  });

  test("the same request ref in two runs is two requests", () => {
    const requestRef = `req_${hex(4_243)}`;
    writeAudit(
      ...member({ requestRef, runId: "1".repeat(16), bytesFreed: 100, at: minutesAgo(30) }),
      ...member({ requestRef, runId: "2".repeat(16), bytesFreed: 200, at: minutesAgo(20) }),
    );
    expect(footprint().drained.map((d) => d.bytesFreed)).toEqual([200, 100]);
  });

  test(`at most ${DRAINED_MAX}, the newest`, () => {
    expect(DRAINED_MAX).toBe(100);
    const lines: Array<Record<string, unknown>> = [];
    for (let i = 0; i < DRAINED_MAX + 1; i += 1) lines.push(...member({ bytesFreed: i + 1, at: new Date(NOW_MS - (i + 1) * 60_000).toISOString() }));
    writeAudit(...lines);
    const drained = footprint().drained;
    expect(drained).toHaveLength(DRAINED_MAX);
    expect(drained[0]!.bytesFreed).toBe(1);
    expect(drained.at(-1)!.bytesFreed).toBe(DRAINED_MAX);
  });
});

describe("the 24 hour window, on the read's own clock", () => {
  test("after now minus 24 hours, and not after now", () => {
    writeAudit(
      ...member({ bytesFreed: 1, at: new Date(NOW_MS - DAY_MS).toISOString() }),
      ...member({ bytesFreed: 2, at: new Date(NOW_MS - DAY_MS + 1).toISOString() }),
      ...member({ bytesFreed: 3, at: NOW }),
      ...member({ bytesFreed: 4, at: new Date(NOW_MS + 1).toISOString() }),
      ...member({ bytesFreed: 5, at: "yesterday" }),
      ...member({ bytesFreed: 6, at: "2026-12-06" }),
    );
    expect(footprint().drained.map((d) => d.bytesFreed)).toEqual([3, 2]);
  });

  test("a clock that is no instant bounds no window, and reports nothing", () => {
    writeAudit(...member({ bytesFreed: 1, at: minutesAgo(30) }));
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([1]);
    expect(readDrains(dir, new Date(Number.NaN))).toEqual([]);
  });

  test("non-existent ISO calendar date rollovers are never counted as drains, even when rolled into the 24 h window (L4)", () => {
    const cases: Array<{ now: string; valid: string; rollover: string }> = [
      { now: "2026-03-02T12:00:00.000Z", valid: "2026-03-02T01:00:00Z", rollover: "2026-02-30T00:00:00Z" },
      { now: "2026-05-01T18:00:00.000Z", valid: "2026-05-01T10:00:00.5Z", rollover: "2026-04-31T12:00:00.5Z" },
      { now: "2026-03-01T12:00:00.000Z", valid: "2026-03-01T02:00:00.123Z", rollover: "2026-02-29T00:00:00Z" },
    ];
    for (const { now, valid, rollover } of cases) {
      rmSync(actionAuditPath(dir), { force: true });
      writeAudit(...member({ bytesFreed: 77, at: rollover }), ...member({ bytesFreed: 11, at: valid }));
      expect(readDrains(dir, new Date(now)).map((d) => d.bytesFreed), rollover).toEqual([11]);
    }
  });
});

describe("a line that cannot be read reports nothing, and its neighbours still count", () => {
  test("every malformed member is left out", () => {
    const bad: Array<Record<string, unknown> | string> = [];
    const variant = (change: (before: Record<string, unknown>, after: Record<string, unknown>) => void) => {
      const [before, after] = member({ bytesFreed: 999 });
      change(before!, after!);
      bad.push(before!, after!);
    };
    bad.push("not json", "{\"v\":1,");
    variant((b, a) => { b.v = 2; a.v = 2; });
    variant((b) => { b.v = 2; });
    variant((_b, a) => { a.v = 2; });
    variant((b) => { b.kind = "process"; });
    variant((b) => { b.kind = "bogus"; });
    variant((b) => { b.scope = "bogus"; });
    // A project-scope cache is drawn nowhere in the footprint; a process kind is no layer.
    variant((b) => { b.kind = "cache"; b.scope = "project"; b.repoId = REPO_A; });
    variant((b) => { b.kind = "process"; b.scope = "project"; b.repoId = REPO_A; });
    variant((b) => { b.scope = "project"; b.repoId = null; });
    variant((b) => { b.scope = "project"; b.repoId = "repo-a"; });
    variant((b) => { b.scope = "machine"; b.repoId = REPO_A; });
    variant((b, a) => { delete b.runId; delete a.runId; });
    variant((b, a) => { b.runId = ""; a.runId = ""; });
    variant((b, a) => { delete b.location; delete a.location; });
    variant((b, a) => { b.requestRef = 7; a.requestRef = 7; });
    variant((b, a) => { b.phase = "BEFORE"; a.phase = "AFTER"; });
    variant((b, a) => { b.at = "not a time"; a.at = "not a time"; });
    variant((b) => { b.action = "stop"; });
    variant((_b, a) => { a.outcome = "gone"; });
    writeAudit(...bad, ...member({ bytesFreed: 42 }));
    // The read itself leaves them out, not only the minting after it.
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([42]);
    expect(footprint().drained.map((d) => d.bytesFreed)).toEqual([42]);
  });

  test("a count that is not a byte count spoils nothing beside it", () => {
    const bad: unknown[] = [-1, 1.5, 2 ** 53, "100", null];
    bad.forEach((bytesFreed, i) => {
      const requestRef = `req_${hex(7_000 + i)}`;
      const [before, after] = member({ requestRef });
      after!.bytesFreed = bytesFreed;
      writeAudit(...member({ requestRef, bytesFreed: 100 }), before!, after!);
    });
    expect(footprint().drained.map((d) => d.bytesFreed)).toEqual(bad.map(() => 100));
  });

  test("a member whose request context differs from its request's first member is left out", () => {
    const requestRef = `req_${hex(5_000)}`;
    writeAudit(...member({ requestRef, bytesFreed: 10 }), ...member({ requestRef, kind: "cache", bytesFreed: 20 }));
    expect(footprint().drained.map((d) => d.bytesFreed)).toEqual([10]);
  });

  test("a key with two before lines reports nothing for it", () => {
    const [before, after] = member({ bytesFreed: 10 });
    writeAudit(before!, before!, after!, ...member({ bytesFreed: 42 }));
    expect(footprint().drained.map((d) => d.bytesFreed)).toEqual([42]);
  });
});

describe("the audit file", () => {
  test("missing reports nothing", () => {
    expect(readDrains(dir, NOW_DATE)).toEqual([]);
  });

  test("a link, a folder, a FIFO or another user's file reports nothing, without blocking", () => {
    const real = join(dir, "elsewhere.jsonl");
    writeFileSync(real, member().map((line) => JSON.stringify(line)).join("\n") + "\n");
    symlinkSync(real, actionAuditPath(dir));
    expect(readDrains(dir, NOW_DATE)).toEqual([]);
    rmSync(actionAuditPath(dir));

    mkdirSync(actionAuditPath(dir));
    expect(readDrains(dir, NOW_DATE)).toEqual([]);
    rmSync(actionAuditPath(dir), { recursive: true });

    execFileSync("/usr/bin/mkfifo", [actionAuditPath(dir)]);
    expect(readDrains(dir, NOW_DATE)).toEqual([]);
    rmSync(actionAuditPath(dir));

    writeAudit(...member({ bytesFreed: 42 }));
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([42]);
    expect(readDrains(dir, NOW_DATE, { uid: process.getuid!() + 1 })).toEqual([]);
  });

  test(`only the last ${AUDIT_TAIL_BYTES} bytes are read, whole lines only, and a trailing fragment is dropped`, () => {
    expect(AUDIT_TAIL_BYTES).toBe(4 * 1024 * 1024);
    writeAudit(...member({ bytesFreed: 1, at: minutesAgo(50) }));
    writeAudit({ v: 1, at: minutesAgo(40), runId: "x", phase: "remainders", locations: ["/f/".padEnd(3_000, "p")] });
    writeAudit(...member({ bytesFreed: 2, at: minutesAgo(30) }));
    const [before, after] = member({ bytesFreed: 3, at: minutesAgo(20) });
    writeAudit(before!);
    appendFileSync(actionAuditPath(dir), JSON.stringify(after).slice(0, 40));
    // The tail starts inside the long line: the line it cuts is dropped, and so is the trailing fragment.
    const tail = readDrains(dir, NOW_DATE, { tailBytes: 2_000 });
    expect(tail.map((d) => d.bytesFreed)).toEqual([2]);
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([2, 1]);
  });

  test("a tail that starts exactly at a line keeps that line; one that starts inside a line drops it, even when the rest parses", () => {
    const [before, after] = member({ bytesFreed: 7 });
    const beforeText = JSON.stringify(before);
    const afterText = JSON.stringify(after);
    // A line whose start was lost, so that what follows the garbage (a space included, which JSON allows) is a whole "before" line.
    writeAudit(`garbage ${beforeText}`, afterText);
    const tailFrom = (text: string) => Buffer.byteLength(`${text}\n${afterText}\n`);
    expect(readDrains(dir, NOW_DATE)).toEqual([]);
    expect(readDrains(dir, NOW_DATE, { tailBytes: tailFrom(beforeText) })).toEqual([]);

    rmSync(actionAuditPath(dir));
    writeAudit(...member({ bytesFreed: 1 }), before!, after!);
    expect(readDrains(dir, NOW_DATE, { tailBytes: tailFrom(beforeText) }).map((d) => d.bytesFreed)).toEqual([7]);
    expect(readDrains(dir, NOW_DATE, { tailBytes: tailFrom(beforeText) - 1 })).toEqual([]);
  });

  test("a last line with no newline is still being written, even when it parses", () => {
    const [before, after] = member({ bytesFreed: 7 });
    writeAudit(before!);
    appendFileSync(actionAuditPath(dir), JSON.stringify(after));
    expect(readDrains(dir, NOW_DATE)).toEqual([]);
    appendFileSync(actionAuditPath(dir), "\n");
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([7]);
  });

  test("an actions folder that is a link, or an audit file group or others may write, reports nothing", () => {
    writeAudit(...member({ bytesFreed: 42 }));
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([42]);
    for (const mode of [0o620, 0o602, 0o622]) {
      chmodSync(actionAuditPath(dir), mode);
      expect(readDrains(dir, NOW_DATE), mode.toString(8)).toEqual([]);
    }
    // Others may read it: only writing matters.
    chmodSync(actionAuditPath(dir), 0o644);
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([42]);

    chmodSync(actionAuditPath(dir), 0o600);
    const elsewhere = join(dir, "elsewhere");
    execFileSync("/bin/mv", [actionsDirectory(dir), elsewhere]);
    symlinkSync(elsewhere, actionsDirectory(dir));
    expect(readDrains(dir, NOW_DATE)).toEqual([]);
  });

  test("a line of exactly 64 KiB is read, one byte more is not, and the limit counts bytes, not characters", () => {
    const padded = (bytesFreed: number, target: number, char: string): Array<Record<string, unknown>> => {
      const [before, after] = member({ bytesFreed, at: minutesAgo(60 - bytesFreed) });
      after!.padding = "";
      const base = Buffer.byteLength(JSON.stringify(after));
      after!.padding = char.repeat(target - base);
      return [before!, after!];
    };
    const exact = padded(1, 64 * 1024, "p");
    const over = padded(2, 64 * 1024 + 1, "p");
    // 64 KiB in characters, but each pad character is two bytes.
    const wide = padded(3, 64 * 1024, "é");
    expect(Buffer.byteLength(JSON.stringify(exact[1]))).toBe(64 * 1024);
    expect(Buffer.byteLength(JSON.stringify(over[1]))).toBe(64 * 1024 + 1);
    expect(JSON.stringify(wide[1]).length).toBe(64 * 1024);
    expect(Buffer.byteLength(JSON.stringify(wide[1]))).toBeGreaterThan(64 * 1024);
    writeAudit(...exact, ...over, ...wide);
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([1]);
  });

  test("a file shortened between its stat and its read stops the read where the file now ends", () => {
    writeAudit(...member({ bytesFreed: 5, at: minutesAgo(20) }));
    const kept = statSync(actionAuditPath(dir)).size;
    writeAudit(...member({ bytesFreed: 6, at: minutesAgo(10) }));
    hooks.reads = 0;
    hooks.afterFstat = () => truncateSync(actionAuditPath(dir), kept);
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([5]);
    expect(hooks.reads).toBeLessThanOrEqual(2);
  });

  test("a line longer than 64 KiB is skipped", () => {
    const [before, after] = member({ bytesFreed: 9 });
    before!.padding = "p".repeat(64 * 1024);
    writeAudit(before!, after!, ...member({ bytesFreed: 42 }));
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([42]);
  });
});

describe("rotated audit files", () => {
  /** A rotated audit ending at `endAt`, holding `lines`, as rotation leaves it beside the current file. */
  function writeRotated(endAt: Date, lines: Array<Record<string, unknown> | string>, suffix = 0): string {
    const path = join(actionsDirectory(dir), rotatedAuditName(endAt, suffix));
    writeFileSync(path, lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n", { mode: 0o600 });
    return path;
  }
  const hoursAgo = (n: number) => new Date(NOW_MS - n * HOUR_MS);

  test("a drain in a file rotated within 24 hours counts, and a file rotated before that is not read at all", () => {
    writeRotated(hoursAgo(2), member({ bytesFreed: 11, at: minutesAgo(150) }));
    writeAudit(...member({ bytesFreed: 12, at: minutesAgo(30) }));
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([12, 11]);
    // Its stamp is its end: one that ended over 24 hours ago holds nothing newer, so even a line that says so is not read.
    writeRotated(hoursAgo(25), member({ bytesFreed: 13, at: minutesAgo(60) }));
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([12, 11]);
  });

  test("two rotations in a day both count, and the current file need not be there", () => {
    writeRotated(hoursAgo(10), member({ bytesFreed: 21, at: minutesAgo(11 * 60) }));
    writeRotated(hoursAgo(3), member({ bytesFreed: 22, at: minutesAgo(4 * 60) }));
    writeRotated(hoursAgo(3), member({ bytesFreed: 23, at: minutesAgo(3 * 60 + 30) }), 1);
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([23, 22, 21]);
  });

  test("lines are fed oldest file first, so a request's lines read in the order they were written", () => {
    const [before, after] = member({ bytesFreed: 31, at: minutesAgo(90) });
    writeRotated(hoursAgo(2), [before!]);
    writeAudit(after!);
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([31]);
  });

  test("one budget covers every file, newest first: a cut drain under-reports and never over-reports", () => {
    const old = member({ bytesFreed: 41, at: minutesAgo(5 * 60) });
    const [splitBefore, splitAfter] = member({ bytesFreed: 42, at: minutesAgo(4 * 60), requestRef: "req_split", location: "/f/a" });
    const [sameBefore, sameAfter] = member({ bytesFreed: 43, at: minutesAgo(4 * 60), requestRef: "req_split", location: "/f/b" });
    writeRotated(hoursAgo(6), old);
    writeRotated(hoursAgo(3), [splitBefore!, sameBefore!, sameAfter!, splitAfter!]);
    writeAudit(...member({ bytesFreed: 44, at: minutesAgo(30) }));
    const all = readDrains(dir, NOW_DATE);
    expect(all.map((d) => d.bytesFreed)).toEqual([44, 42 + 43, 41]);

    const sizeOf = (name: string) => statSync(join(actionsDirectory(dir), name)).size;
    const currentBytes = sizeOf("audit.jsonl");
    const lastTwo = `${JSON.stringify(sameAfter)}\n${JSON.stringify(splitAfter)}\n`;
    // The budget left after the current file reaches into the newer rotated file only as far as its last three lines:
    // the request it cuts reports the member whose lines it kept, never more, and the older file is not read.
    const cut = readDrains(dir, NOW_DATE, { tailBytes: currentBytes + Buffer.byteLength(`${JSON.stringify(sameBefore)}\n${lastTwo}`) });
    expect(cut.map((d) => d.bytesFreed)).toEqual([44, 43]);
    // A budget the current file spends reads no rotated file.
    expect(readDrains(dir, NOW_DATE, { tailBytes: currentBytes }).map((d) => d.bytesFreed)).toEqual([44]);
    for (const tailBytes of [1, currentBytes - 1, currentBytes + 1, currentBytes + 500]) {
      const total = readDrains(dir, NOW_DATE, { tailBytes }).reduce((sum, d) => sum + d.bytesFreed, 0);
      expect(total).toBeLessThanOrEqual(44 + 42 + 43 + 41);
    }
  });

  test("a file under two names, as a crash between rotation's steps leaves it, counts once", () => {
    writeAudit(...member({ bytesFreed: 51, at: minutesAgo(30) }));
    linkSync(actionAuditPath(dir), join(actionsDirectory(dir), rotatedAuditName(hoursAgo(1))));
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([51]);
  });

  test("a rotation between opening the current file and listing the rotated ones misses nothing and counts nothing twice", () => {
    writeAudit(...member({ bytesFreed: 61, at: minutesAgo(30) }));
    hooks.afterFstat = () => {
      const aside = join(actionsDirectory(dir), rotatedAuditName(NOW_DATE));
      linkSync(actionAuditPath(dir), aside);
      unlinkSync(actionAuditPath(dir));
      writeFileSync(actionAuditPath(dir), "", { mode: 0o600 });
    };
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([61]);
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([61]);
  });

  test("a rotation right after the rotated names are listed misses nothing either", () => {
    writeAudit(...member({ bytesFreed: 62, at: minutesAgo(30) }));
    hooks.afterReaddir = () => {
      linkSync(actionAuditPath(dir), join(actionsDirectory(dir), rotatedAuditName(NOW_DATE)));
      unlinkSync(actionAuditPath(dir));
      writeFileSync(actionAuditPath(dir), "", { mode: 0o600 });
    };
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([62]);
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([62]);
  });

  test("a journal_pruned line between a member's lines is passed over", () => {
    const [before, after] = member({ bytesFreed: 71, at: minutesAgo(30) });
    writeAudit(before!, { v: 1, at: minutesAgo(30), runId: "0123456789abcdef", phase: "journal_pruned", count: 1, locations: ["/f/gone/.seorak-reclaim-x-1"] }, after!);
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([71]);
  });

  test("a rotated name that is a link, a folder or a group-writable file reports nothing, and the others still count", () => {
    const real = join(dir, "elsewhere.jsonl");
    writeFileSync(real, member({ bytesFreed: 81, at: minutesAgo(90) }).map((line) => JSON.stringify(line)).join("\n") + "\n", { mode: 0o600 });
    symlinkSync(real, join(actionsDirectory(dir), rotatedAuditName(hoursAgo(1))));
    mkdirSync(join(actionsDirectory(dir), rotatedAuditName(hoursAgo(1), 1)));
    chmodSync(writeRotated(hoursAgo(1), member({ bytesFreed: 82, at: minutesAgo(80) }), 2), 0o620);
    writeRotated(hoursAgo(1), member({ bytesFreed: 83, at: minutesAgo(70) }), 3);
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([83]);
  });

  test("an execute-only actions folder that hides rotated files reports nothing rather than under-reporting only the current file (U7c R2)", () => {
    if (process.getuid?.() === 0) return;
    writeRotated(hoursAgo(1), member({ bytesFreed: 50, at: minutesAgo(70) }));
    writeAudit(...member({ bytesFreed: 25, at: minutesAgo(10) }));
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([25, 50]);
    chmodSync(actionsDirectory(dir), 0o100);
    try {
      expect(readDrains(dir, NOW_DATE)).toEqual([]);
    } finally {
      chmodSync(actionsDirectory(dir), 0o700);
    }
    expect(readDrains(dir, NOW_DATE).map((d) => d.bytesFreed)).toEqual([25, 50]);
  });
});

describe("served content-free, scoped, and never minted from the audit", () => {
  test("each entry is exactly four keys, and no path, set-aside name or local id reaches the reading", () => {
    ensureLocalIntegrationProjectRef(REPO_A, { directory: dir });
    writeAudit(...member({ location: "/f/secret/node_modules", kind: "dependencies", scope: "project" }));
    const dto = queryLocalFootprint(principal(), {}, options());
    expect(dto.footprint!.drained).toHaveLength(1);
    for (const entry of dto.footprint!.drained) expect(Object.keys(entry).sort()).toEqual(["at", "bytesFreed", "layer", "projectRef"]);
    const json = JSON.stringify(dto);
    for (const local of ["/f/", ".seorak-reclaim-", ".seorak-trash-", "req_", "rsc_local", "0123456789abcdef", REPO_A, "\"kind\""]) {
      expect(json, local).not.toContain(local);
    }
  });

  test("a projectRef serves that project's drains and no machine drain", () => {
    ensureLocalIntegrationProjectRef(REPO_A, { directory: dir });
    const refB = ensureLocalIntegrationProjectRef(REPO_B, { directory: dir });
    seedRow("/f/b/node_modules", REPO_B, "beta");
    writeAudit(
      ...member({ kind: "dependencies", scope: "project", repoId: REPO_A, bytesFreed: 1, at: minutesAgo(30) }),
      ...member({ kind: "dependencies", scope: "project", repoId: REPO_B, bytesFreed: 2, at: minutesAgo(20) }),
      ...member({ kind: "temp_dir", scope: "machine", bytesFreed: 3, at: minutesAgo(10) }),
    );
    expect(footprint({ projectRef: refB }).drained).toEqual([{ at: minutesAgo(20), projectRef: refB, layer: "sediment", bytesFreed: 2 }]);
    expect(footprint().drained.map((d) => d.bytesFreed)).toEqual([3, 2, 1]);
  });

  test("the owner asking for a project never captured reads no drain", () => {
    writeAudit(...member({ kind: "temp_dir", scope: "machine", bytesFreed: 3 }));
    const reading = queryLocalFootprint(LOCAL_OWNER_RESOURCE_READER, { projectRef: `prj_${"0".repeat(32)}` }, options());
    expect(reading.footprint!.drained).toEqual([]);
  });

  test("the owner's first-party read and an integration's read serve the same drains", async () => {
    seedRow("/f/a/node_modules", REPO_A, "alpha");
    writeAudit(
      ...member({ kind: "dependencies", scope: "project", bytesFreed: 7, at: minutesAgo(20) }),
      ...member({ kind: "temp_dir", scope: "machine", bytesFreed: 8, at: minutesAgo(10) }),
    );
    const integration = footprint().drained;
    expect(integration).toHaveLength(2);
    expect(queryLocalFootprint(LOCAL_OWNER_RESOURCE_READER, {}, options()).footprint!.drained).toEqual(integration);
    expect((await firstPartyFootprint(new URL("http://127.0.0.1:4317/footprint"), options()))!.drained).toEqual(integration);
  });

  test("a drained repo the footprint no longer shows takes the ref it had; a drain never mints one, so a repo with none reports nothing", () => {
    seedRow("/f/a/node_modules", REPO_A, "alpha");
    const before = footprint();
    const refA = before.projects.find((p) => p.project === "alpha")!.projectRef;
    // The row drains away: the next scan marks it gone, and the footprint no longer shows the project.
    store.db.prepare("UPDATE resource SET gone_at = ? WHERE repo_id = ?").run(NOW, REPO_A);
    expect(footprint().projects.some((p) => p.projectRef === refA)).toBe(false);

    writeAudit(
      ...member({ kind: "dependencies", scope: "project", repoId: REPO_A, bytesFreed: 5, at: minutesAgo(20) }),
      ...member({ kind: "dependencies", scope: "project", repoId: REPO_C, bytesFreed: 6, at: minutesAgo(10) }),
    );
    // REPO_C was never served, so it has no ref: its drain reports nothing, never a project made up from the audit.
    expect(footprint().drained).toEqual([{ at: minutesAgo(20), projectRef: refA, layer: "sediment", bytesFreed: 5 }]);
    expect(footprint().drained).toEqual([{ at: minutesAgo(20), projectRef: refA, layer: "sediment", bytesFreed: 5 }]);

    const history = openLocalHistory(dir);
    try {
      for (const [repoId, count] of [
        [REPO_A, 1],
        [REPO_C, 0],
      ] as const) {
        const rows = history.prepare("SELECT count(*) AS n FROM local_integration_project_ref WHERE repo_id = ?").get(repoId) as { n: number };
        expect(rows.n, repoId).toBe(count);
      }
    } finally {
      history.close();
    }
  });
});
