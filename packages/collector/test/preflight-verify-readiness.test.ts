import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  LocalIntegrationScope,
  PrivatePreflightDto,
  PrivateVerifyRunDto,
  RunVerificationReceipt,
  SessionEvent,
} from "@seorak/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCliPreflight, buildCliVerify, cmdPreflight, cmdVerify } from "../src/cli-agent-tools.ts";
import {
  authorizeLocalIntegrationCredential,
  createLocalIntegrationCredential,
  type LocalIntegrationPrincipal,
} from "../src/local-integration-store.ts";
import { classifyLocalPlaneRequestTarget } from "../src/local-plane-routes.ts";
import { handleLocalPrivateApi } from "../src/local-private-http.ts";
import { createLocalPrivateMcpResourceServer } from "../src/local-private-mcp-resource.ts";
import {
  queryLocalPrivatePreflight,
  queryLocalPrivateSessions,
  queryLocalPrivateVerifyRun,
} from "../src/local-private-queries.ts";
import {
  RESOURCE_READINESS_MAX_AGE_MS,
  classifyDiskPressure,
  evaluatePreflightReadiness,
  evaluateVerifyHandoffReadiness,
  readLocalResourceReadiness,
  unobservedResourceReadiness,
} from "../src/local-resource-readiness.ts";
import { appendLocalEvent } from "../src/local-store.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { resourcesDatabasePath } from "../src/resources/paths.ts";
import { openResourceStore } from "../src/resources/store.ts";
import { sampleLeak, sampleRecord } from "./fixtures/resources/records.ts";

const API_AUDIENCE = "http://127.0.0.1:4318/api/v1";
const MCP_AUDIENCE = "http://127.0.0.1:4318/mcp/private";
const REPO_A = "a".repeat(64);
const REPO_B = "b".repeat(64);
const FILE_1 = "1".repeat(64);
const NOW_ISO = "2026-12-06T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const NOW = new Date(NOW_ISO);
const GiB = 1024 ** 3;

const sandboxes: string[] = [];

function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-readiness-"));
  sandboxes.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of sandboxes.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function issuePrincipal(
  directory: string,
  options: {
    audience?: string;
    scopes?: readonly LocalIntegrationScope[];
    repoId?: string | null;
    dataNotBefore?: string | null;
    dataNotAfter?: string | null;
  } = {},
): { token: string; principal: LocalIntegrationPrincipal } {
  const audience = options.audience ?? API_AUDIENCE;
  const scopes = options.scopes ?? (["period:read", "sessions:read"] as const);
  const created = createLocalIntegrationCredential({
    directory,
    audience,
    scopes: [...scopes],
    expiresAt: new Date(NOW_MS + 24 * 60 * 60_000).toISOString(),
    ...(options.repoId !== undefined && options.repoId !== null
      ? { repoId: options.repoId }
      : {}),
    ...(options.dataNotBefore !== undefined && options.dataNotBefore !== null
      ? { dataNotBefore: options.dataNotBefore }
      : {}),
    ...(options.dataNotAfter !== undefined && options.dataNotAfter !== null
      ? { dataNotAfter: options.dataNotAfter }
      : {}),
    nowMs: NOW_MS,
  });
  const auth = authorizeLocalIntegrationCredential(`Bearer ${created.token}`, {
    directory,
    audience,
    scope: scopes[0]!,
    routeClass: "read",
    nowMs: NOW_MS,
  });
  if (!auth.ok) throw new Error(`unexpected auth failure: ${auth.reason}`);
  return { token: created.token, principal: auth.principal };
}

function startEvent(
  sessionId: string,
  at: string,
  repoId = REPO_A,
  repoLabel = "secret-client",
): SessionEvent {
  return {
    kind: "session.start",
    eventId: `${sessionId}-start`,
    sessionId,
    at,
    repoId,
    repoLabel,
    agent: "claude-code",
    agentVersion: "1.0.0",
    capabilities: {
      hasTokens: true,
      hasCacheTokens: true,
      cost: "estimated",
      toolResult: "both",
      endReason: true,
      duration: "measured",
      verification: "both",
      costScope: "call",
      usageWindow: "count",
    },
  };
}

function cleanReceipt(
  overrides: Partial<RunVerificationReceipt> = {},
): RunVerificationReceipt {
  return {
    status: "clean",
    editCalls: 1,
    verifiedKinds: ["test"],
    verificationRunsTotal: 1,
    verificationRunsPassed: 1,
    lastVerificationPassed: true,
    unverifiedEditsAfterCheck: 0,
    hygiene: {
      diffInspected: true,
      testFilesDeleted: 0,
      testCasesDeleted: 0,
      skipsAdded: 0,
      suppressionsAdded: 0,
      editThrashFiles: 0,
      assertionsWeakened: 0,
      gateFilesModified: 0,
      emptyCatchesAdded: 0,
    },
    ...overrides,
  };
}

function assertNoInternalIdKeys(value: unknown, path = "$"): void {
  if (Array.isArray(value)) {
    value.forEach((child, index) => assertNoInternalIdKeys(child, `${path}[${index}]`));
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    expect(key, `forbidden internal *Id key at ${path}.${key}`).not.toMatch(/[a-z]Id$/);
    assertNoInternalIdKeys(child, `${path}.${key}`);
  }
}

describe("local resource readiness reader (strictly read-only, content-free)", () => {
  it("fails closed to honest-empty when resources.sqlite is absent or corrupt without creating or mutating files", () => {
    const emptyDir = sandbox();
    const dbPath = resourcesDatabasePath(emptyDir);
    expect(existsSync(dbPath)).toBe(false);

    expect(
      readLocalResourceReadiness({
        directory: emptyDir,
        now: NOW,
        repoId: null,
        includeMachineWide: true,
      }),
    ).toEqual(unobservedResourceReadiness());
    expect(existsSync(dbPath)).toBe(false);

    // Corrupt non-SQLite file must fail closed and stay untouched (never moved aside).
    const corruptBytes = "definitely not a sqlite database";
    writeFileSync(dbPath, corruptBytes, "utf8");
    expect(
      readLocalResourceReadiness({
        directory: emptyDir,
        now: NOW,
        repoId: REPO_A,
        includeMachineWide: true,
      }),
    ).toEqual(unobservedResourceReadiness());
    expect(readFileSync(dbPath, "utf8")).toBe(corruptBytes);
  });

  it("treats missing pass as unobserved and stale or future pass as stale without flipping clear preflight to caution", () => {
    const dir = sandbox();
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    const { store } = opened;
    try {
      // No pass recorded yet.
      expect(
        readLocalResourceReadiness({
          directory: dir,
          now: NOW,
          repoId: null,
          includeMachineWide: true,
        }),
      ).toEqual(unobservedResourceReadiness());

      // Stale pass (exactly 1 hour old) with low disk and open leaks must fail closed.
      const staleAt = new Date(NOW_MS - RESOURCE_READINESS_MAX_AGE_MS).toISOString();
      store.writeState("pass", { completedAt: staleAt }, staleAt);
      store.writeState("volume", { totalBytes: 500 * GiB, freeBytes: 5 * GiB }, staleAt);
      store.upsertLeak(sampleLeak({ repoId: REPO_A, status: "open", bytesPerDay: 50_000 }));
    } finally {
      store.close();
    }

    const staleRead = readLocalResourceReadiness({
      directory: dir,
      now: NOW,
      repoId: REPO_A,
      includeMachineWide: true,
    });
    expect(staleRead).toEqual({
      observed: false,
      observedAt: new Date(NOW_MS - RESOURCE_READINESS_MAX_AGE_MS).toISOString(),
      stale: true,
      disk: {
        observed: false,
        volumeFreeBytes: null,
        volumeTotalBytes: null,
        reclaimableSafeBytes: null,
        pressure: null,
      },
      leaks: {
        openCount: null,
        repoOpenCount: null,
        bytesPerDay: null,
        kinds: [],
      },
      locks: {
        staleCount: null,
        repoStaleCount: null,
      },
    });

    // Stale resources.sqlite MUST NOT flip an otherwise clear preflight to caution.
    const { principal } = issuePrincipal(dir);
    const pf = queryLocalPrivatePreflight(principal, {}, { directory: dir, now: NOW });
    expect(pf.preflight?.status).toBe("clear");
    expect(pf.preflight?.verdict).toBe("proceed");
    expect(pf.preflight?.blockingReasons).toEqual([]);
    expect(pf.preflight?.cautionReasons).toEqual([]);
    expect(pf.preflight?.resources.observed).toBe(false);
    expect(pf.preflight?.resources.stale).toBe(true);

    // Future pass timestamp also fails closed as stale.
    const futureOpened = openResourceStore({ directory: dir });
    if (!futureOpened.ok) throw new Error(futureOpened.reason);
    try {
      const futureAt = new Date(NOW_MS + 60_000).toISOString();
      futureOpened.store.writeState("pass", { completedAt: futureAt }, futureAt);
    } finally {
      futureOpened.store.close();
    }
    const futureRead = readLocalResourceReadiness({
      directory: dir,
      now: NOW,
      repoId: null,
      includeMachineWide: true,
    });
    expect(futureRead.observed).toBe(false);
    expect(futureRead.stale).toBe(true);
  });

  it("classifies disk pressure using ADR 011 floor bands and reads disk, leaks, and stale locks cleanly", () => {
    // 256 GiB volume: fixed floors (20 GiB low, 40 GiB caution) dominate over 5%/10%.
    expect(classifyDiskPressure(19 * GiB, 256 * GiB)).toBe("low");
    expect(classifyDiskPressure(20 * GiB, 256 * GiB)).toBe("caution");
    expect(classifyDiskPressure(39 * GiB, 256 * GiB)).toBe("caution");
    expect(classifyDiskPressure(40 * GiB, 256 * GiB)).toBe("ok");

    // 1000 GiB volume: percentage floors (50 GiB low, 100 GiB caution) dominate over 20/40 GiB.
    expect(classifyDiskPressure(49 * GiB, 1000 * GiB)).toBe("low");
    expect(classifyDiskPressure(50 * GiB, 1000 * GiB)).toBe("caution");
    expect(classifyDiskPressure(99 * GiB, 1000 * GiB)).toBe("caution");
    expect(classifyDiskPressure(100 * GiB, 1000 * GiB)).toBe("ok");

    const dir = sandbox();
    const freshAt = new Date(NOW_MS - 5 * 60_000).toISOString();
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    const { store } = opened;
    try {
      store.writeState("pass", { completedAt: freshAt }, freshAt);
      store.writeState("volume", { totalBytes: 500 * GiB, freeBytes: 30 * GiB }, freshAt);

      // One safe measured build_output (4 GiB) + one safe unmeasured temp_dir (floor stays 4 GiB).
      store.upsertResource(
        sampleRecord({
          resourceId: resourceIdFor("build_output", { type: "path", path: "/fixture/repo-a/dist" }),
          kind: "build_output",
          scope: "project",
          repoId: REPO_A,
          repoLabel: "secret-client",
          location: { type: "path", path: "/fixture/repo-a/dist" },
          layer: "water",
          bytes: {
            apparent: 4 * GiB,
            private: 4 * GiB,
            basis: "apfs_private",
            measuredAt: freshAt,
            topMtimeMs: 1,
          },
          classification: {
            state: "safe",
            reasons: ["rebuilds_from_source"],
            checkedAt: freshAt,
            fingerprint: "1".repeat(64),
          },
        }),
      );
      store.upsertResource(
        sampleRecord({
          resourceId: resourceIdFor("temp_dir", { type: "path", path: "/fixture/tmp/unmeasured" }),
          kind: "temp_dir",
          scope: "machine",
          repoId: null,
          repoLabel: null,
          location: { type: "path", path: "/fixture/tmp/unmeasured" },
          layer: "water",
          bytes: {
            apparent: null,
            private: null,
            basis: null,
            measuredAt: null,
            topMtimeMs: null,
          },
          classification: {
            state: "safe",
            reasons: ["unreferenced_temp"],
            checkedAt: freshAt,
            fingerprint: "2".repeat(64),
          },
        }),
      );

      // Present stale lock in REPO_A, present stale lock in REPO_B, and a GONE lock in REPO_A (ignored).
      store.upsertResource(
        sampleRecord({
          resourceId: resourceIdFor("worktree", { type: "path", path: "/fixture/repo-a/wt-1" }),
          kind: "worktree",
          scope: "project",
          repoId: REPO_A,
          repoLabel: "secret-client",
          location: { type: "path", path: "/fixture/repo-a/wt-1" },
          layer: "surface",
          classification: {
            state: "needs_review",
            reasons: ["stale_lock"],
            checkedAt: freshAt,
            fingerprint: "3".repeat(64),
          },
        }),
      );
      store.upsertResource(
        sampleRecord({
          resourceId: resourceIdFor("worktree", { type: "path", path: "/fixture/repo-b/wt-2" }),
          kind: "worktree",
          scope: "project",
          repoId: REPO_B,
          repoLabel: "other-secret-repo",
          location: { type: "path", path: "/fixture/repo-b/wt-2" },
          layer: "surface",
          classification: {
            state: "needs_review",
            reasons: ["stale_lock"],
            checkedAt: freshAt,
            fingerprint: "4".repeat(64),
          },
        }),
      );
      store.upsertResource(
        sampleRecord({
          resourceId: resourceIdFor("worktree", { type: "path", path: "/fixture/repo-a/wt-gone" }),
          kind: "worktree",
          scope: "project",
          repoId: REPO_A,
          repoLabel: "secret-client",
          location: { type: "path", path: "/fixture/repo-a/wt-gone" },
          layer: "surface",
          goneAt: freshAt,
          classification: {
            state: "needs_review",
            reasons: ["stale_lock"],
            checkedAt: freshAt,
            fingerprint: "5".repeat(64),
          },
        }),
      );

      // Open leak present in both 7d and 30d windows (must be deduplicated, 7d preferred).
      store.upsertLeak(
        sampleLeak({
          leakId: "leak_" + "a".repeat(32),
          windowDays: 7,
          kind: "temp_dir",
          repoId: REPO_A,
          repoLabel: "secret-client",
          bytesPerDay: 1_500.4,
          status: "open",
        }),
      );
      store.upsertLeak(
        sampleLeak({
          leakId: "leak_" + "a".repeat(32),
          windowDays: 30,
          kind: "temp_dir",
          repoId: REPO_A,
          repoLabel: "secret-client",
          bytesPerDay: 9_999,
          status: "open",
        }),
      );
      // 30d-only open leak in REPO_B + fixed and fix_pending leaks (must be ignored).
      store.upsertLeak(
        sampleLeak({
          leakId: "leak_" + "b".repeat(32),
          windowDays: 30,
          kind: "worktree",
          repoId: REPO_B,
          repoLabel: "other-secret-repo",
          bytesPerDay: 2_500.2,
          status: "open",
        }),
      );
      store.upsertLeak(
        sampleLeak({
          leakId: "leak_" + "c".repeat(32),
          windowDays: 7,
          kind: "process",
          repoId: REPO_A,
          status: "fixed",
          bytesPerDay: 100_000,
        }),
      );
      store.upsertLeak(
        sampleLeak({
          leakId: "leak_" + "d".repeat(32),
          windowDays: 7,
          kind: "port",
          repoId: REPO_A,
          status: "fix_pending",
          bytesPerDay: 100_000,
        }),
      );
    } finally {
      store.close();
    }

    // Unrestricted portfolio read sees machine disk, both open leaks, both present locks.
    const portfolio = readLocalResourceReadiness({
      directory: dir,
      now: NOW,
      repoId: null,
      includeMachineWide: true,
    });
    expect(portfolio).toEqual({
      observed: true,
      observedAt: freshAt,
      stale: false,
      disk: {
        observed: true,
        volumeFreeBytes: 30 * GiB,
        volumeTotalBytes: 500 * GiB,
        reclaimableSafeBytes: 4 * GiB,
        pressure: "caution",
      },
      leaks: {
        openCount: 2,
        repoOpenCount: null,
        bytesPerDay: 4_001,
        kinds: ["worktree", "temp_dir"],
      },
      locks: {
        staleCount: 2,
        repoStaleCount: null,
      },
    });

    // Unrestricted repo-scoped read sees machine disk + repo-specific counts alongside totals.
    const repoScoped = readLocalResourceReadiness({
      directory: dir,
      now: NOW,
      repoId: REPO_A,
      includeMachineWide: true,
    });
    expect(repoScoped.leaks.openCount).toBe(2);
    expect(repoScoped.leaks.repoOpenCount).toBe(1);
    expect(repoScoped.locks).toEqual({ staleCount: 2, repoStaleCount: 1 });

    // Project-restricted credential omits machine-wide disk and hides REPO_B leaks & locks!
    const restricted = readLocalResourceReadiness({
      directory: dir,
      now: NOW,
      repoId: REPO_A,
      includeMachineWide: false,
    });
    expect(restricted).toEqual({
      observed: true,
      observedAt: freshAt,
      stale: false,
      disk: {
        observed: false,
        volumeFreeBytes: null,
        volumeTotalBytes: null,
        reclaimableSafeBytes: null,
        pressure: null,
      },
      leaks: {
        openCount: 1,
        repoOpenCount: 1,
        bytesPerDay: 1_500,
        kinds: ["temp_dir"],
      },
      locks: {
        staleCount: 1,
        repoStaleCount: 1,
      },
    });
  });

  it("handles missing or zero-byte volume and unmeasured safe/leak bytes honestly", () => {
    const dir = sandbox();
    const freshAt = new Date(NOW_MS - 60_000).toISOString();
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    const { store } = opened;
    try {
      store.writeState("pass", { completedAt: freshAt }, freshAt);
      store.writeState("volume", { totalBytes: 0, freeBytes: 0 }, freshAt);
      store.upsertLeak(
        sampleLeak({
          leakId: "leak_" + "9".repeat(32),
          windowDays: 7,
          repoId: REPO_A,
          bytesPerDay: null,
          status: "open",
        }),
      );
    } finally {
      store.close();
    }

    const res = readLocalResourceReadiness({
      directory: dir,
      now: NOW,
      repoId: REPO_A,
      includeMachineWide: true,
    });
    expect(res.observed).toBe(true);
    expect(res.disk.observed).toBe(false);
    expect(res.leaks).toEqual({
      openCount: 1,
      repoOpenCount: 1,
      bytesPerDay: null,
      kinds: ["temp_dir"],
    });
    expect(res.locks).toEqual({ staleCount: 0, repoStaleCount: 0 });
  });

  it("rejects corrupt or non-ISO pass.completedAt without echoing arbitrary strings, rejects freeBytes > totalBytes, and lets 7d fixed/fix_pending shadow 30d open leaks", () => {
    // F2: corrupt/non-ISO completedAt fails closed to observedAt: null, stale: false.
    for (const badCompletedAt of [
      "",
      "not-a-timestamp",
      "/Users/alice/secret-canary-pass",
      "Dec 6 2026 11:55:00 GMT",
      "2026-02-31T00:00:00Z",
    ]) {
      const badDir = sandbox();
      const opened = openResourceStore({ directory: badDir });
      if (!opened.ok) throw new Error(opened.reason);
      try {
        opened.store.writeState("pass", { completedAt: badCompletedAt }, NOW_ISO);
        opened.store.writeState("volume", { totalBytes: 500 * GiB, freeBytes: 5 * GiB }, NOW_ISO);
      } finally {
        opened.store.close();
      }
      const reading = readLocalResourceReadiness({
        directory: badDir,
        now: NOW,
        repoId: null,
        includeMachineWide: true,
      });
      expect(reading).toEqual(unobservedResourceReadiness());
      expect(JSON.stringify(reading)).not.toContain(badCompletedAt || "__empty__");
    }

    // Valid non-millisecond ISO UTC normalizes to canonical ISO string.
    const normDir = sandbox();
    const freshNoMs = "2026-12-06T11:55:00Z";
    const normOpened = openResourceStore({ directory: normDir });
    if (!normOpened.ok) throw new Error(normOpened.reason);
    try {
      normOpened.store.writeState("pass", { completedAt: freshNoMs }, NOW_ISO);
      // F3: impossible freeBytes > totalBytes fails closed to unobservedDisk().
      normOpened.store.writeState(
        "volume",
        { totalBytes: 100 * GiB, freeBytes: 200 * GiB },
        NOW_ISO,
      );
      // F6: 7-day fixed and fix_pending rows shadow 30-day open rows for the same leakId.
      normOpened.store.upsertLeak(
        sampleLeak({
          leakId: "leak_" + "5".repeat(32),
          windowDays: 7,
          repoId: REPO_A,
          status: "fixed",
          bytesPerDay: 0,
        }),
      );
      normOpened.store.upsertLeak(
        sampleLeak({
          leakId: "leak_" + "5".repeat(32),
          windowDays: 30,
          repoId: REPO_A,
          status: "open",
          bytesPerDay: 9_000,
        }),
      );
      normOpened.store.upsertLeak(
        sampleLeak({
          leakId: "leak_" + "6".repeat(32),
          windowDays: 7,
          repoId: REPO_A,
          status: "fix_pending",
          bytesPerDay: 0,
        }),
      );
      normOpened.store.upsertLeak(
        sampleLeak({
          leakId: "leak_" + "6".repeat(32),
          windowDays: 30,
          repoId: REPO_A,
          status: "open",
          bytesPerDay: 7_000,
        }),
      );
    } finally {
      normOpened.store.close();
    }

    const normRead = readLocalResourceReadiness({
      directory: normDir,
      now: NOW,
      repoId: REPO_A,
      includeMachineWide: true,
    });
    expect(normRead.observed).toBe(true);
    expect(normRead.observedAt).toBe("2026-12-06T11:55:00.000Z");
    expect(normRead.disk).toEqual({
      observed: false,
      volumeFreeBytes: null,
      volumeTotalBytes: null,
      reclaimableSafeBytes: null,
      pressure: null,
    });
    expect(normRead.leaks).toEqual({
      openCount: 0,
      repoOpenCount: 0,
      bytesPerDay: 0,
      kinds: [],
    });
  });
});

describe("preflight and verify_run readiness verdicts", () => {
  it("evaluates preflight hold, caution, and proceed verdicts across resource and lock scopes", () => {
    const baseMachine = {
      observed: false,
      latestLoad1m: null,
      logicalCores: null,
      saturated: null,
      swapUsedBytes: null,
    };
    const emptyRecent = {
      recentVerification: {
        checkedSessionCount: 0,
        cleanCount: 0,
        staleVerificationCount: 0,
        hygieneWarningCount: 0,
        unverifiedCount: 0,
      },
      recentUncheckedEdits: false,
      recentHygieneWarning: false,
    };

    // Stale lock in target repo blocks; does not emit redundant stale_git_lock when no other repo has locks.
    const repoBlocked = evaluatePreflightReadiness({
      machine: baseMachine,
      collisions: [],
      activeSessionCount: 1,
      quotaHeadroom: [],
      ...emptyRecent,
      resources: {
        observed: true,
        observedAt: NOW_ISO,
        stale: false,
        disk: {
          observed: true,
          volumeFreeBytes: 100 * GiB,
          volumeTotalBytes: 500 * GiB,
          reclaimableSafeBytes: 0,
          pressure: "ok",
        },
        leaks: { openCount: 0, repoOpenCount: 0, bytesPerDay: 0, kinds: [] },
        locks: { staleCount: 1, repoStaleCount: 1 },
      },
    });
    expect(repoBlocked).toEqual({
      status: "congested",
      verdict: "hold",
      blockingReasons: ["repo_stale_git_lock"],
      cautionReasons: [],
    });

    // Stale lock only in another repo -> caution (stale_git_lock), not hold.
    const otherRepoLock = evaluatePreflightReadiness({
      machine: baseMachine,
      collisions: [],
      activeSessionCount: 1,
      quotaHeadroom: [],
      ...emptyRecent,
      resources: {
        observed: true,
        observedAt: NOW_ISO,
        stale: false,
        disk: {
          observed: true,
          volumeFreeBytes: 100 * GiB,
          volumeTotalBytes: 500 * GiB,
          reclaimableSafeBytes: 0,
          pressure: "ok",
        },
        leaks: { openCount: 0, repoOpenCount: 0, bytesPerDay: 0, kinds: [] },
        locks: { staleCount: 1, repoStaleCount: 0 },
      },
    });
    expect(otherRepoLock).toEqual({
      status: "caution",
      verdict: "caution",
      blockingReasons: [],
      cautionReasons: ["stale_git_lock"],
    });

    // Disk low + quota exhausted at exact 5% boundary -> hold with both reasons.
    const diskAndQuota = evaluatePreflightReadiness({
      machine: baseMachine,
      collisions: [],
      activeSessionCount: 0,
      quotaHeadroom: [{ remainingUpperBoundPercent: 5 }],
      ...emptyRecent,
      resources: {
        observed: true,
        observedAt: NOW_ISO,
        stale: false,
        disk: {
          observed: true,
          volumeFreeBytes: 10 * GiB,
          volumeTotalBytes: 500 * GiB,
          reclaimableSafeBytes: 2 * GiB,
          pressure: "low",
        },
        leaks: { openCount: 2, repoOpenCount: null, bytesPerDay: 512, kinds: ["temp_dir"] },
        locks: { staleCount: 1, repoStaleCount: null },
      },
    });
    expect(diskAndQuota).toEqual({
      status: "congested",
      verdict: "hold",
      blockingReasons: ["quota_exhausted", "disk_low"],
      cautionReasons: ["open_resource_leaks", "stale_git_lock"],
    });

    // Exact quota threshold boundary: 6% is caution (quota_low), not quota_exhausted.
    const quotaSix = evaluatePreflightReadiness({
      machine: baseMachine,
      collisions: [],
      activeSessionCount: 0,
      quotaHeadroom: [{ remainingUpperBoundPercent: 6 }],
      ...emptyRecent,
      resources: unobservedResourceReadiness(),
    });
    expect(quotaSix).toEqual({
      status: "caution",
      verdict: "caution",
      blockingReasons: [],
      cautionReasons: ["quota_low"],
    });
  });

  it("evaluates verify_run handoff readiness across clean, advisory, v2 hygiene, and local resource signals", () => {
    const emptyResources = unobservedResourceReadiness();

    // Clean diff-inspected run -> ready.
    expect(evaluateVerifyHandoffReadiness(cleanReceipt(), emptyResources)).toEqual({
      verdict: "ready",
      blockingReasons: [],
      advisoryReasons: [],
    });

    // Clean read-only session (editCalls === 0, diffInspected === false) -> ready (no diff_not_inspected).
    expect(
      evaluateVerifyHandoffReadiness(
        cleanReceipt({
          editCalls: 0,
          hygiene: { ...cleanReceipt().hygiene, diffInspected: false },
        }),
        emptyResources,
      ),
    ).toEqual({
      verdict: "ready",
      blockingReasons: [],
      advisoryReasons: [],
    });

    // Edited run without diff inspection -> caution with diff_not_inspected.
    expect(
      evaluateVerifyHandoffReadiness(
        cleanReceipt({
          hygiene: { ...cleanReceipt().hygiene, diffInspected: false },
        }),
        emptyResources,
      ),
    ).toEqual({
      verdict: "caution",
      blockingReasons: [],
      advisoryReasons: ["diff_not_inspected"],
    });

    // Edit thrash alone is advisory (caution, never blocking).
    expect(
      evaluateVerifyHandoffReadiness(
        cleanReceipt({
          status: "hygiene_warning",
          hygiene: { ...cleanReceipt().hygiene, editThrashFiles: 2 },
        }),
        emptyResources,
      ),
    ).toEqual({
      verdict: "caution",
      blockingReasons: [],
      advisoryReasons: ["edit_thrash"],
    });

    // All v2 + classic diff hygiene and verification failures block handoff.
    expect(
      evaluateVerifyHandoffReadiness(
        {
          status: "hygiene_warning",
          editCalls: 2,
          verifiedKinds: [],
          verificationRunsTotal: 1,
          verificationRunsPassed: 0,
          lastVerificationPassed: false,
          unverifiedEditsAfterCheck: 1,
          hygiene: {
            diffInspected: true,
            testFilesDeleted: 1,
            testCasesDeleted: 2,
            skipsAdded: 1,
            suppressionsAdded: 1,
            editThrashFiles: 1,
            assertionsWeakened: 3,
            gateFilesModified: 1,
            emptyCatchesAdded: 2,
          },
        },
        {
          observed: true,
          observedAt: NOW_ISO,
          stale: false,
          disk: {
            observed: true,
            volumeFreeBytes: 8 * GiB,
            volumeTotalBytes: 500 * GiB,
            reclaimableSafeBytes: 1 * GiB,
            pressure: "low",
          },
          leaks: { openCount: 1, repoOpenCount: 1, bytesPerDay: 100, kinds: ["temp_dir"] },
          locks: { staleCount: 2, repoStaleCount: 1 },
        },
      ),
    ).toEqual({
      verdict: "blocked",
      blockingReasons: [
        "unverified_edits",
        "last_verification_failed",
        "stale_verification_after_edit",
        "test_files_deleted",
        "test_cases_deleted",
        "skips_added",
        "suppressions_added",
        "assertions_weakened",
        "gate_files_modified",
        "empty_catches_added",
        "repo_stale_git_lock",
        "disk_low",
      ],
      advisoryReasons: ["edit_thrash", "open_resource_leaks", "stale_git_lock"],
    });
  });

  it("enforces project-restriction isolation, unavailable null symmetry, and content-free privacy across HTTP, MCP, and CLI", async () => {
    const dir = sandbox();
    const nonGitCwd = sandbox();
    const freshAt = new Date(NOW_MS - 3 * 60_000).toISOString();

    // Seed two sessions in REPO_A (clean stored) and REPO_B.
    const events: SessionEvent[] = [
      startEvent("sess-a", new Date(NOW_MS - 20 * 60_000).toISOString(), REPO_A, "secret-client"),
      {
        kind: "tool.call",
        eventId: "sess-a-edit",
        sessionId: "sess-a",
        at: new Date(NOW_MS - 18 * 60_000).toISOString(),
        toolName: "Edit",
        errored: false,
        fileId: FILE_1,
        linesAdded: 5,
        linesRemoved: 1,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
      {
        kind: "tool.call",
        eventId: "sess-a-test",
        sessionId: "sess-a",
        at: new Date(NOW_MS - 17 * 60_000).toISOString(),
        toolName: "Bash",
        errored: false,
        verificationKind: "test",
        verificationPassed: true,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
      {
        kind: "session.integrity",
        eventId: "sess-a-integrity",
        sessionId: "sess-a",
        at: new Date(NOW_MS - 16 * 60_000).toISOString(),
        repoId: REPO_A,
        repoLabel: "secret-client",
        receipt: cleanReceipt(),
      },
      startEvent("sess-b", new Date(NOW_MS - 15 * 60_000).toISOString(), REPO_B, "beta-secret"),
    ];
    for (const event of events) appendLocalEvent(event, dir);

    // Seed resources.sqlite with low disk, a REPO_B stale lock, and a REPO_B open leak (REPO_A clean!).
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    const { store } = opened;
    try {
      store.writeState("pass", { completedAt: freshAt }, freshAt);
      store.writeState("volume", { totalBytes: 500 * GiB, freeBytes: 10 * GiB }, freshAt);
      store.upsertResource(
        sampleRecord({
          resourceId: resourceIdFor("worktree", {
            type: "path",
            path: "/Users/alice/secret-client/worktree-99",
          }),
          kind: "worktree",
          scope: "project",
          repoId: REPO_B,
          repoLabel: "beta-secret",
          location: { type: "path", path: "/Users/alice/secret-client/worktree-99" },
          layer: "surface",
          classification: {
            state: "needs_review",
            reasons: ["stale_lock"],
            checkedAt: freshAt,
            fingerprint: "7".repeat(64),
          },
        }),
      );
      store.upsertLeak(
        sampleLeak({
          leakId: "leak_" + "8".repeat(32),
          windowDays: 7,
          pattern: "my-secret-pattern-*",
          command: "node:secret-tool",
          kind: "temp_dir",
          repoId: REPO_B,
          repoLabel: "beta-secret",
          bytesPerDay: 4_096,
          status: "open",
        }),
      );
    } finally {
      store.close();
    }

    const openApi = issuePrincipal(dir, { audience: API_AUDIENCE });
    const restrictedApi = issuePrincipal(dir, { audience: API_AUDIENCE, repoId: REPO_A });
    const openMcp = issuePrincipal(dir, { audience: MCP_AUDIENCE });

    const catalog = queryLocalPrivateSessions(openApi.principal, {
      directory: dir,
      limit: 20,
      cursor: null,
      now: NOW,
    });
    const sessAItem = catalog.items.find((item) => item.startedAt === events[0]!.at)!;
    const sessBItem = catalog.items.find((item) => item.startedAt === events[4]!.at)!;
    expect(sessAItem).toBeDefined();
    expect(sessBItem).toBeDefined();

    // 1. Unrestricted HTTP preflight & verify_run see disk_low + open_resource_leaks + stale_git_lock.
    const pfRoute = classifyLocalPlaneRequestTarget("/api/v1/preflight", "GET");
    if (pfRoute.authority !== "api") throw new Error("expected preflight route");
    const pfHttp = await handleLocalPrivateApi(pfRoute, `Bearer ${openApi.token}`, API_AUDIENCE, {
      directory: dir,
      now: () => NOW,
    });
    expect(pfHttp.status).toBe(200);
    const pfDto = pfHttp.value as PrivatePreflightDto;
    expect(pfDto.preflight?.verdict).toBe("hold");
    expect(pfDto.preflight?.blockingReasons).toContain("disk_low");
    expect(pfDto.preflight?.cautionReasons).toContain("open_resource_leaks");
    expect(pfDto.preflight?.cautionReasons).toContain("stale_git_lock");
    expect(pfDto.preflight?.resources.disk.pressure).toBe("low");

    const verifyRoute = classifyLocalPlaneRequestTarget(
      `/api/v1/sessions/${sessAItem.sessionRef}/verify`,
      "GET",
    );
    if (verifyRoute.authority !== "api") throw new Error("expected verify route");
    const verifyHttp = await handleLocalPrivateApi(
      verifyRoute,
      `Bearer ${openApi.token}`,
      API_AUDIENCE,
      { directory: dir, now: () => NOW },
    );
    expect(verifyHttp.status).toBe(200);
    const verifyDto = verifyHttp.value as PrivateVerifyRunDto;
    expect(verifyDto.handoff).toEqual({
      verdict: "blocked",
      blockingReasons: ["disk_low"],
      advisoryReasons: ["open_resource_leaks", "stale_git_lock"],
    });

    // 2. Content-free privacy guarantee: zero paths, labels, patterns, commands, raw IDs, or *Id keys.
    for (const payload of [pfDto, verifyDto]) {
      assertNoInternalIdKeys(payload);
      const serialized = JSON.stringify(payload);
      for (const secret of [
        "/Users/alice",
        "worktree-99",
        "secret-client",
        "beta-secret",
        "my-secret-pattern",
        "secret-tool",
        REPO_A,
        REPO_B,
        "sess-a",
        "sess-b",
      ]) {
        expect(serialized).not.toContain(secret);
      }
    }

    // 3. Project-restricted credential for REPO_A sees NO machine disk and NO REPO_B leaks/locks!
    const restrictedPf = queryLocalPrivatePreflight(restrictedApi.principal, {}, {
      directory: dir,
      now: NOW,
    });
    expect(restrictedPf.preflight?.status).toBe("clear");
    expect(restrictedPf.preflight?.verdict).toBe("proceed");
    expect(restrictedPf.preflight?.blockingReasons).toEqual([]);
    expect(restrictedPf.preflight?.cautionReasons).toEqual([]);
    expect(restrictedPf.preflight?.resources.disk.observed).toBe(false);
    expect(restrictedPf.preflight?.resources.leaks.openCount).toBe(0);
    expect(restrictedPf.preflight?.resources.locks.staleCount).toBe(0);

    const restrictedVerifyA = await queryLocalPrivateVerifyRun(
      restrictedApi.principal,
      sessAItem.sessionRef,
      { directory: dir, now: NOW },
    );
    expect(restrictedVerifyA.handoff).toEqual({
      verdict: "ready",
      blockingReasons: [],
      advisoryReasons: [],
    });
    expect(restrictedVerifyA.resources?.disk.observed).toBe(false);

    // 4. Unavailable verify_run (outside restriction + missing ref) returns receipt/handoff/resources = null.
    const restrictedVerifyB = await queryLocalPrivateVerifyRun(
      restrictedApi.principal,
      sessBItem.sessionRef,
      { directory: dir, now: NOW },
    );
    expect(restrictedVerifyB.availability.reason).toBe("outside-credential-restriction");
    expect(restrictedVerifyB.receipt).toBeNull();
    expect(restrictedVerifyB.handoff).toBeNull();
    expect(restrictedVerifyB.resources).toBeNull();

    const missingVerify = await queryLocalPrivateVerifyRun(
      openApi.principal,
      `ses_${"f".repeat(32)}`,
      { directory: dir, now: NOW },
    );
    expect(missingVerify.availability.reason).toBe("not-retained");
    expect(missingVerify.receipt).toBeNull();
    expect(missingVerify.handoff).toBeNull();
    expect(missingVerify.resources).toBeNull();

    // 5. Local MCP returns identical structuredContent for preflight and verify_run.
    const mcp = createLocalPrivateMcpResourceServer({
      resourceServerUrl: MCP_AUDIENCE,
      directory: dir,
      now: () => NOW,
    });
    try {
      const mcpCall = async (name: string, args: Record<string, unknown>) => {
        const version = "2026-07-28";
        const response = await mcp.fetch(
          new Request(MCP_AUDIENCE, {
            method: "POST",
            headers: {
              authorization: `Bearer ${openMcp.token}`,
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
              "mcp-protocol-version": version,
              "mcp-method": "tools/call",
              "mcp-name": name,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name,
                arguments: args,
                _meta: {
                  "io.modelcontextprotocol/protocolVersion": version,
                  "io.modelcontextprotocol/clientInfo": {
                    name: "seorak-readiness-test",
                    version: "1.0.0",
                  },
                  "io.modelcontextprotocol/clientCapabilities": {},
                },
              },
            }),
          }),
        );
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          result: { structuredContent: unknown };
        };
        return body.result.structuredContent;
      };
      const mcpPreflight = (await mcpCall("preflight", {})) as PrivatePreflightDto;
      expect(mcpPreflight.preflight?.verdict).toBe("hold");
      expect(mcpPreflight.preflight?.blockingReasons).toEqual(pfDto.preflight?.blockingReasons);
      expect(mcpPreflight.preflight?.resources).toEqual(pfDto.preflight?.resources);

      const mcpVerify = (await mcpCall("verify_run", {
        sessionRef: sessAItem.sessionRef,
      })) as PrivateVerifyRunDto;
      expect(mcpVerify.handoff).toEqual(verifyDto.handoff);
      expect(mcpVerify.resources).toEqual(verifyDto.resources);
    } finally {
      await mcp.close();
    }

    // 6. CLI preflight and verify surface the exact same readiness and handoff verdicts.
    const cliPf = buildCliPreflight({ cwd: nonGitCwd, directory: dir, nowMs: NOW_MS });
    expect(cliPf.verdict).toBe("hold");
    expect(cliPf.blockingReasons).toContain("disk_low");
    expect(cliPf.resources.disk.pressure).toBe("low");

    const cliVerify = buildCliVerify({
      sessionId: "sess-a",
      cwd: nonGitCwd,
      directory: dir,
      nowMs: NOW_MS,
    });
    expect(cliVerify?.handoff).toEqual({
      verdict: "blocked",
      blockingReasons: ["disk_low"],
      advisoryReasons: ["open_resource_leaks", "stale_git_lock"],
    });
    expect(cliVerify?.readyToFinish).toBe(false);

    // Human output mode renders cleanly without contradictory [hold, proceed].
    appendLocalEvent(
      {
        kind: "machine.load",
        eventId: "readiness-calm-load",
        sessionId: "machine:readiness-device",
        at: new Date(NOW_MS - 30_000).toISOString(),
        deviceId: "readiness-device",
        bucket: "2026-12-06T11:00:00.000Z",
        hardware: {
          chip: "Test Silicon",
          physicalCores: 8,
          logicalCores: 8,
          memoryBytes: 17_179_869_184,
          platform: "darwin",
          arch: "arm64",
        },
        latestLoad1m: 1.5,
        latestSwapUsedBytes: 0,
        observedSeconds: 60,
        saturatedSeconds: 0,
        peakLoad1m: 2.0,
        peakAt: new Date(NOW_MS - 30_000).toISOString(),
        peakSwapBytes: 0,
        unattributedCoreSeconds: 0,
        byProject: [],
        byAgent: [],
        saturationWindows: [],
      },
      dir,
      NOW_MS,
    );
    const prevDir = process.env.SEORAK_DIR;
    process.env.SEORAK_DIR = dir;
    try {
      vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      expect(cmdPreflight([], { cwd: nonGitCwd })).toBe(0);
      const preflightOut = log.mock.calls.flat().join("\n");
      expect(preflightOut).toContain("seorak preflight (portfolio): congested [hold]");
      expect(preflightOut).not.toContain("[hold, proceed]");
      log.mockClear();
      expect(cmdVerify([], { session: "sess-a", cwd: nonGitCwd })).toBe(0);
      expect(log.mock.calls.flat().join("\n")).toContain("seorak verify");
    } finally {
      if (prevDir === undefined) delete process.env.SEORAK_DIR;
      else process.env.SEORAK_DIR = prevDir;
    }
  });

  it("omits live resources.sqlite state for date-only and project+date restricted credentials across queries, HTTP, and MCP", async () => {
    const dir = sandbox();
    const freshAt = new Date(NOW_MS - 3 * 60_000).toISOString();
    const startedAt = new Date(NOW_MS - 20 * 60_000).toISOString();
    const dataNotBefore = new Date(NOW_MS - 48 * 60 * 60_000).toISOString();
    const dataNotAfter = new Date(NOW_MS + 24 * 60 * 60_000).toISOString();

    for (const event of [
      startEvent("date-sess", startedAt, REPO_A, "alpha"),
      {
        kind: "tool.call" as const,
        eventId: "date-sess-edit",
        sessionId: "date-sess",
        at: new Date(NOW_MS - 18 * 60_000).toISOString(),
        toolName: "Edit",
        errored: false,
        fileId: FILE_1,
        linesAdded: 3,
        linesRemoved: 1,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
      {
        kind: "tool.call" as const,
        eventId: "date-sess-test",
        sessionId: "date-sess",
        at: new Date(NOW_MS - 17 * 60_000).toISOString(),
        toolName: "Bash",
        errored: false,
        verificationKind: "test" as const,
        verificationPassed: true,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
      {
        kind: "session.integrity" as const,
        eventId: "date-sess-integrity",
        sessionId: "date-sess",
        at: new Date(NOW_MS - 16 * 60_000).toISOString(),
        repoId: REPO_A,
        repoLabel: "alpha",
        receipt: cleanReceipt(),
      },
    ]) {
      appendLocalEvent(event, dir);
    }

    // Seed live low disk + REPO_A stale lock + REPO_A open leak into resources.sqlite.
    const opened = openResourceStore({ directory: dir });
    if (!opened.ok) throw new Error(opened.reason);
    try {
      opened.store.writeState("pass", { completedAt: freshAt }, freshAt);
      opened.store.writeState("volume", { totalBytes: 500 * GiB, freeBytes: 5 * GiB }, freshAt);
      opened.store.upsertResource(
        sampleRecord({
          resourceId: resourceIdFor("worktree", { type: "path", path: "/fixture/repo-a/wt-date" }),
          kind: "worktree",
          scope: "project",
          repoId: REPO_A,
          repoLabel: "alpha",
          location: { type: "path", path: "/fixture/repo-a/wt-date" },
          layer: "surface",
          classification: {
            state: "needs_review",
            reasons: ["stale_lock"],
            checkedAt: freshAt,
            fingerprint: "9".repeat(64),
          },
        }),
      );
      opened.store.upsertLeak(
        sampleLeak({
          leakId: "leak_" + "7".repeat(32),
          windowDays: 7,
          repoId: REPO_A,
          status: "open",
          bytesPerDay: 8_192,
        }),
      );
    } finally {
      opened.store.close();
    }

    const openApi = issuePrincipal(dir, { audience: API_AUDIENCE });
    const sessionRef = queryLocalPrivateSessions(openApi.principal, {
      directory: dir,
      limit: 10,
      cursor: null,
      now: NOW,
    }).items[0]!.sessionRef;

    // Both date-only AND project+date credentials must receive honest-empty resources.
    const cases = [
      {
        label: "date-only",
        api: issuePrincipal(dir, { audience: API_AUDIENCE, dataNotBefore, dataNotAfter }),
        mcp: issuePrincipal(dir, { audience: MCP_AUDIENCE, dataNotBefore, dataNotAfter }),
      },
      {
        label: "project+date",
        api: issuePrincipal(dir, {
          audience: API_AUDIENCE,
          repoId: REPO_A,
          dataNotBefore,
          dataNotAfter,
        }),
        mcp: issuePrincipal(dir, {
          audience: MCP_AUDIENCE,
          repoId: REPO_A,
          dataNotBefore,
          dataNotAfter,
        }),
      },
    ];

    const mcp = createLocalPrivateMcpResourceServer({
      resourceServerUrl: MCP_AUDIENCE,
      directory: dir,
      now: () => NOW,
    });
    try {
      for (const entry of cases) {
        const readSpy = vi.fn(() => {
          throw new Error(`readResources should not be invoked for ${entry.label}`);
        });

        const pfQuery = queryLocalPrivatePreflight(entry.api.principal, {}, {
          directory: dir,
          now: NOW,
          readResources: readSpy,
        });
        expect(pfQuery.availability.state).toBe("available");
        expect(pfQuery.preflight?.verdict).toBe("proceed");
        expect(pfQuery.preflight?.blockingReasons).toEqual([]);
        expect(pfQuery.preflight?.cautionReasons).toEqual([]);
        expect(pfQuery.preflight?.resources).toEqual(unobservedResourceReadiness());

        const vrQuery = await queryLocalPrivateVerifyRun(entry.api.principal, sessionRef, {
          directory: dir,
          now: NOW,
          readResources: readSpy,
        });
        expect(vrQuery.receipt).not.toBeNull();
        expect(vrQuery.availability.state).not.toBe("unavailable");
        expect(vrQuery.handoff).toEqual({
          verdict: "ready",
          blockingReasons: [],
          advisoryReasons: [],
        });
        expect(vrQuery.resources).toEqual(unobservedResourceReadiness());
        expect(readSpy).not.toHaveBeenCalled();

        // HTTP route check.
        const pfRoute = classifyLocalPlaneRequestTarget("/api/v1/preflight", "GET");
        if (pfRoute.authority !== "api") throw new Error("expected preflight route");
        const pfHttp = await handleLocalPrivateApi(pfRoute, `Bearer ${entry.api.token}`, API_AUDIENCE, {
          directory: dir,
          now: () => NOW,
        });
        expect(pfHttp.status).toBe(200);
        expect((pfHttp.value as PrivatePreflightDto).preflight?.resources).toEqual(
          unobservedResourceReadiness(),
        );
        expect((pfHttp.value as PrivatePreflightDto).preflight?.verdict).toBe("proceed");

        const vrRoute = classifyLocalPlaneRequestTarget(
          `/api/v1/sessions/${sessionRef}/verify`,
          "GET",
        );
        if (vrRoute.authority !== "api") throw new Error("expected verify route");
        const vrHttp = await handleLocalPrivateApi(vrRoute, `Bearer ${entry.api.token}`, API_AUDIENCE, {
          directory: dir,
          now: () => NOW,
        });
        expect(vrHttp.status).toBe(200);
        expect((vrHttp.value as PrivateVerifyRunDto).resources).toEqual(
          unobservedResourceReadiness(),
        );
        expect((vrHttp.value as PrivateVerifyRunDto).handoff?.verdict).toBe("ready");

        // MCP check.
        for (const [tool, args] of [
          ["preflight", {}],
          ["verify_run", { sessionRef }],
        ] as const) {
          const version = "2026-07-28";
          const res = await mcp.fetch(
            new Request(MCP_AUDIENCE, {
              method: "POST",
              headers: {
                authorization: `Bearer ${entry.mcp.token}`,
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                "mcp-protocol-version": version,
                "mcp-method": "tools/call",
                "mcp-name": tool,
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: {
                  name: tool,
                  arguments: args,
                  _meta: {
                    "io.modelcontextprotocol/protocolVersion": version,
                    "io.modelcontextprotocol/clientInfo": {
                      name: "seorak-readiness-test",
                      version: "1.0.0",
                    },
                    "io.modelcontextprotocol/clientCapabilities": {},
                  },
                },
              }),
            }),
          );
          expect(res.status).toBe(200);
          const body = (await res.json()) as {
            result: { structuredContent: unknown };
          };
          if (tool === "preflight") {
            const dto = body.result.structuredContent as PrivatePreflightDto;
            expect(dto.preflight?.resources).toEqual(unobservedResourceReadiness());
            expect(dto.preflight?.verdict).toBe("proceed");
          } else {
            const dto = body.result.structuredContent as PrivateVerifyRunDto;
            expect(dto.resources).toEqual(unobservedResourceReadiness());
            expect(dto.handoff?.verdict).toBe("ready");
          }
        }
      }
    } finally {
      await mcp.close();
    }
  });
});
