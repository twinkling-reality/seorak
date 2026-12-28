import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RESOURCE_READ_LIMITS } from "@seorak/types";
import { afterEach, describe, expect, it } from "vitest";
import { leakIdFor, resourceIdFor } from "../src/resources/ids.ts";
import {
  deriveLearnedTempPatterns,
  evaluateLeaks,
  isSafeLearnedTempPattern,
  LEAK_THRESHOLDS,
  leakFingerprint,
  readLeakBirths,
  refreshLeaks,
  tempPrefixPattern,
  type LeakBirth,
} from "../src/resources/leaks.ts";
import { layerFor } from "../src/resources/model.ts";
import { listLeaks } from "../src/resources/query.ts";
import { learnedTempPatternsFrom } from "../src/resources/scanner.ts";
import type { CommandWindow } from "../src/resources/sessions.ts";
import {
  openResourceStore,
  RESOURCE_STORE_SCHEMA_VERSION,
  type LeakRecord,
  type ResourceRecord,
} from "../src/resources/store.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-15T18:00:00.000Z");
const HOME = "/Users/dev";
const REPO_A = "a".repeat(64);
const REPO_B = "b".repeat(64);

function makeBirth(overrides: Partial<LeakBirth> = {}): LeakBirth {
  return {
    kind: "temp_dir",
    tool: "test-harness",
    pattern: "acme-e2e-*",
    repoId: REPO_A,
    repoLabel: "alpha",
    birthMs: NOW - 2 * DAY,
    goneMs: null,
    privateBytes: 1_000,
    command: "node:vitest",
    commandEndedAtMs: NOW - 2 * DAY + 5_000,
    sessionId: "ses-alpha-1",
    attribution: "joined",
    ...overrides,
  };
}

function makeManyBirths(count: number, overrides: Partial<LeakBirth> = {}): LeakBirth[] {
  const out: LeakBirth[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(
      makeBirth({
        birthMs: NOW - 2 * HOUR - i * 60_000,
        commandEndedAtMs: NOW - 2 * HOUR - i * 60_000 + 5_000,
        ...overrides,
      }),
    );
  }
  return out;
}

describe("leakFingerprint", () => {
  it("produces a 64-hex SHA-256 that changes when any of the 6 contract fields changes", () => {
    const base = {
      pattern: "acme-e2e-*",
      kind: "temp_dir" as const,
      tool: "test-harness",
      repoId: REPO_A,
      command: "node:vitest",
      status: "open" as const,
    };
    const fp = leakFingerprint(base);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(leakFingerprint({ ...base })).toBe(fp);
    expect(leakFingerprint({ ...base, pattern: "other-e2e-*" })).not.toBe(fp);
    expect(leakFingerprint({ ...base, kind: "build_output" })).not.toBe(fp);
    expect(leakFingerprint({ ...base, tool: "pytest" })).not.toBe(fp);
    expect(leakFingerprint({ ...base, repoId: REPO_B })).not.toBe(fp);
    expect(leakFingerprint({ ...base, repoId: null })).not.toBe(fp);
    expect(leakFingerprint({ ...base, command: "python:pytest" })).not.toBe(fp);
    expect(leakFingerprint({ ...base, command: null })).not.toBe(fp);
    expect(leakFingerprint({ ...base, status: "fix_pending" })).not.toBe(fp);
    expect(leakFingerprint({ ...base, status: "fixed" })).not.toBe(fp);
  });
});

describe("tempPrefixPattern and isSafeLearnedTempPattern", () => {
  it("extracts shared temp prefixes and strips trailing timestamps and random suffixes", () => {
    expect(tempPrefixPattern("acme-run-a1b2c3", HOME)).toBe("acme-run-*");
    expect(tempPrefixPattern("seorak-e2e-1734200001-x8k2m9", HOME)).toBe("seorak-e2e-*");
    expect(tempPrefixPattern("my_tool_20261215_9912", HOME)).toBe("my_tool_*");
    expect(tempPrefixPattern("probe12345", HOME)).toBe("probe*");
  });

  it("rejects dot entries, TEMP_NEVER, short prefixes, paths, and credential-catalog prefixes", () => {
    for (const bad of [
      ".hidden-123456",
      "com.apple.foo-123456",
      "discord-ipc-0",
      "homed",
      "ab-123456",
      "a/b-123456",
      "credentials-123456",
      "id_rsa-123456",
      "token-123456",
      "kubeconfig-123456",
      "client_secret-123456",
      "plainname",
    ]) {
      expect(tempPrefixPattern(bad, HOME), bad).toBeNull();
    }

    for (const unsafe of [
      "",
      "*",
      "a*",
      "ab-*",
      ".hidden-*",
      "com.apple.*",
      "com.apple.cache-*",
      "discord-ipc-*",
      "homed*",
      "credentials-*",
      "CREDENTIALS-*",
      "id_rsa-*",
      "id_ed25519-*",
      "token-*",
      "kubeconfig-*",
      "client_secret-*",
      "/tmp/acme-*",
      "~/acme-*",
      "acme/sub-*",
      "acme-?-*",
      "acme-[0-9]*",
      "-Users-dev-acme-*",
      `${"a".repeat(161)}*`,
    ]) {
      expect(isSafeLearnedTempPattern(unsafe, HOME), unsafe).toBe(false);
    }

    expect(isSafeLearnedTempPattern("acme-e2e-*", HOME)).toBe(true);
    expect(isSafeLearnedTempPattern("seorak-compact-sync-*", HOME)).toBe(true);
    expect(isSafeLearnedTempPattern("my_harness_*", HOME)).toBe(true);
  });
});

describe("evaluateLeaks thresholds and survival semantics", () => {
  it("enforces strict > 50 births/day threshold", () => {
    const exact50 = makeManyBirths(50 * 7);
    expect(evaluateLeaks({ births: exact50, windowDays: 7, nowMs: NOW, home: HOME })).toEqual([]);

    const over50 = makeManyBirths(50 * 7 + 1);
    const findings = evaluateLeaks({ births: over50, windowDays: 7, nowMs: NOW, home: HOME });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.bornPerDay).toBeCloseTo((50 * 7 + 1) / 7, 6);
    expect(findings[0]!.status).toBe("open");
  });

  it("enforces strict > 500_000_000 bytes/day threshold even when births/day <= 50", () => {
    const exact500Mb = makeManyBirths(7, { privateBytes: 500_000_000 });
    expect(evaluateLeaks({ births: exact500Mb, windowDays: 7, nowMs: NOW, home: HOME })).toEqual([]);

    const over500Mb = makeManyBirths(7, { privateBytes: 500_000_001 });
    const findings = evaluateLeaks({ births: over500Mb, windowDays: 7, nowMs: NOW, home: HOME });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.bornPerDay).toBe(1);
    expect(findings[0]!.bytesPerDay).toBe(500_000_001);
  });

  it("keeps bytesPerDay null when every item is unmeasured, while still triggering on births/day", () => {
    const unmeasured = makeManyBirths(51 * 7, { privateBytes: null });
    const findings = evaluateLeaks({ births: unmeasured, windowDays: 7, nowMs: NOW, home: HOME });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.bytesPerDay).toBeNull();
  });

  it("enforces >= 0.90 survival rate boundary on items born > 1 hour ago", () => {
    const mk = (survived: number, total: number) => {
      const births: LeakBirth[] = [];
      for (let i = 0; i < total; i += 1) {
        const birthMs = NOW - 3 * HOUR - i * 60_000;
        const commandEndedAtMs = birthMs + 5_000;
        births.push(
          makeBirth({
            birthMs,
            commandEndedAtMs,
            goneMs: i < survived ? null : birthMs + 2_000,
          }),
        );
      }
      return births;
    };

    // 356/400 = 0.89 -> refused; 360/400 = 0.90 -> accepted.
    expect(evaluateLeaks({ births: mk(356, 400), windowDays: 7, nowMs: NOW, home: HOME })).toEqual([]);
    const accepted = evaluateLeaks({ births: mk(360, 400), windowDays: 7, nowMs: NOW, home: HOME });
    expect(accepted).toHaveLength(1);
    expect(accepted[0]!.survivalRate).toBe(0.9);
  });

  it("excludes items born within the last hour from the survival denominator", () => {
    const allRecent = makeManyBirths(400).map((b, i) => ({
      ...b,
      birthMs: NOW - 30 * 60_000 + i * 1_000,
      goneMs: null,
    }));
    expect(evaluateLeaks({ births: allRecent, windowDays: 7, nowMs: NOW, home: HOME })).toEqual([]);

    // 10 older items (all dead before command ended) + 400 brand-new items -> survival 0% -> refused.
    const oldDead = makeManyBirths(10, {
      birthMs: NOW - 2 * HOUR,
      commandEndedAtMs: NOW - 2 * HOUR + 5_000,
      goneMs: NOW - 2 * HOUR + 1_000,
    });
    expect(
      evaluateLeaks({ births: [...oldDead, ...allRecent], windowDays: 7, nowMs: NOW, home: HOME }),
    ).toEqual([]);
  });

  it("judges command-correlated survival against commandEndedAtMs, and uncorrelated survival against 1 hour", () => {
    // Correlated item removed 10s after birth, AFTER its 5s command ended -> counts as survived!
    const outlivedCommand = makeManyBirths(360).map((b, i) => {
      const birthMs = NOW - 2 * HOUR - i * 10_000;
      return {
        ...b,
        birthMs,
        commandEndedAtMs: birthMs + 5_000,
        goneMs: birthMs + 10_000,
      };
    });
    const findings = evaluateLeaks({ births: outlivedCommand, windowDays: 7, nowMs: NOW, home: HOME });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.survivalRate).toBe(1);

    // Same goneMs (+10s) WITHOUT a correlated command -> did NOT outlive 1 hour -> survival 0%.
    const noCommand = outlivedCommand.map((b) => ({
      ...b,
      command: null,
      commandEndedAtMs: null,
      sessionId: null,
      attribution: "pattern" as const,
    }));
    expect(evaluateLeaks({ births: noCommand, windowDays: 7, nowMs: NOW, home: HOME })).toEqual([]);
  });

  it("ignores future births and treats goneMs < birthMs as not survived", () => {
    const future = makeManyBirths(400).map((b, i) => ({
      ...b,
      birthMs: NOW + 60_000 + i * 1_000,
    }));
    expect(evaluateLeaks({ births: future, windowDays: 7, nowMs: NOW, home: HOME })).toEqual([]);

    const clockBackward = makeManyBirths(400).map((b, i) => {
      const birthMs = NOW - 2 * HOUR - i * 1_000;
      return { ...b, birthMs, goneMs: birthMs - 5_000 };
    });
    expect(evaluateLeaks({ births: clockBackward, windowDays: 7, nowMs: NOW, home: HOME })).toEqual([]);
  });
});

describe("grouping, tracedTo, content-free checks, and lifecycle transitions", () => {
  it("groups by (tool, pattern, kind, repoId), caps sessionIds at 5, and computes confidence", () => {
    const repoABirths = makeManyBirths(360, { repoId: REPO_A, repoLabel: "alpha" }).map((b, i) => ({
      ...b,
      sessionId: `ses-${String(i % 8).padStart(2, "0")}`,
    }));
    const repoBBirths = makeManyBirths(360, {
      repoId: REPO_B,
      repoLabel: "beta",
      sessionId: null,
      command: "python:pytest",
      attribution: "correlated",
    });
    const patternOnly = makeManyBirths(360, {
      pattern: "solo-leak-*",
      repoId: null,
      repoLabel: null,
      sessionId: null,
      command: null,
      commandEndedAtMs: null,
      attribution: "pattern",
    });

    const findings = evaluateLeaks({
      births: [...repoABirths, ...repoBBirths, ...patternOnly],
      windowDays: 7,
      nowMs: NOW,
      home: HOME,
    });
    expect(findings).toHaveLength(3);

    const byId = new Map(findings.map((f) => [f.leakId, f]));
    const a = byId.get(leakIdFor({ tool: "test-harness", kind: "temp_dir", pattern: "acme-e2e-*", repoId: REPO_A }))!;
    const b = byId.get(leakIdFor({ tool: "test-harness", kind: "temp_dir", pattern: "acme-e2e-*", repoId: REPO_B }))!;
    const p = byId.get(leakIdFor({ tool: "test-harness", kind: "temp_dir", pattern: "solo-leak-*", repoId: null }))!;

    expect(a.confidence).toBe("joined");
    expect(a.sessionIds).toHaveLength(RESOURCE_READ_LIMITS.leakSessionRefsMax);
    expect(a.command).toBe("node:vitest");

    expect(b.confidence).toBe("correlated");
    expect(b.sessionIds).toEqual([]);
    expect(b.command).toBe("python:pytest");

    expect(p.confidence).toBe("pattern");
    expect(p.command).toBeNull();
  });

  it("refuses path-leaking patterns and strips invalid command descriptors", () => {
    const hostilePattern = makeManyBirths(360, { pattern: "/Users/dev/secret-*" });
    const homePattern = makeManyBirths(360, { pattern: "-Users-dev-secret-*" });
    const hostileCmd = makeManyBirths(360, {
      pattern: "safe-prefix-*",
      command: "/Users/dev/bin/vitest --secret",
      sessionId: null,
      attribution: "pattern",
    });

    const findings = evaluateLeaks({
      births: [...hostilePattern, ...homePattern, ...hostileCmd],
      windowDays: 7,
      nowMs: NOW,
      home: HOME,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.pattern).toBe("safe-prefix-*");
    expect(findings[0]!.command).toBeNull();
  });

  it("transitions open and fix_pending findings to fixed after 3 quiet days, and re-opens only on fresh surviving births", () => {
    const initial = evaluateLeaks({
      births: makeManyBirths(360),
      windowDays: 7,
      nowMs: NOW,
      home: HOME,
    })[0]!;
    expect(initial.status).toBe("open");

    // 2 days 23 hours later, no new births: still < 3 quiet days -> stays open!
    const almostQuiet = evaluateLeaks({
      births: [],
      windowDays: 7,
      nowMs: Date.parse(initial.lastBornAt) + 3 * DAY - HOUR,
      existing: [initial],
      home: HOME,
    })[0]!;
    expect(almostQuiet.status).toBe("open");
    expect(almostQuiet.firstSeenAt).toBe(initial.firstSeenAt);

    // Move to fix_pending with active births -> preserves fix_pending and fix metadata.
    const pending: LeakRecord = {
      ...initial,
      status: "fix_pending",
      fix: { pullRequestUrl: "https://github.com/org/repo/pull/42", startedAt: new Date(NOW).toISOString() },
    };
    const stillPending = evaluateLeaks({
      births: makeManyBirths(360),
      windowDays: 7,
      nowMs: NOW + HOUR,
      existing: [pending],
      home: HOME,
    })[0]!;
    expect(stillPending.status).toBe("fix_pending");
    expect(stillPending.fix).toEqual(pending.fix);

    // 3 days after last surviving birth -> transitions to fixed, preserving firstSeenAt and fix.
    const fixedAt = Date.parse(stillPending.lastBornAt) + 3 * DAY;
    const fixed = evaluateLeaks({
      births: [],
      windowDays: 7,
      nowMs: fixedAt,
      existing: [stillPending],
      home: HOME,
    })[0]!;
    expect(fixed.status).toBe("fixed");
    expect(fixed.firstSeenAt).toBe(initial.firstSeenAt);
    expect(fixed.fix).toEqual(pending.fix);
    expect(fixed.fingerprint).not.toBe(stillPending.fingerprint);

    // Stale pre-fix births still inside a 30-day window (> 50/day overall, all > 3 days old) MUST NOT re-open a fixed finding!
    const stale30dBirths = Array.from({ length: 1_600 }, (_, i) =>
      makeBirth({
        birthMs: fixedAt - 4 * DAY - i * 1_000,
        commandEndedAtMs: fixedAt - 4 * DAY - i * 1_000 + 5_000,
        goneMs: null,
      }),
    );
    const fixed30: LeakRecord = { ...fixed, windowDays: 30 };
    const staysFixed = evaluateLeaks({
      births: stale30dBirths,
      windowDays: 30,
      nowMs: fixedAt,
      existing: [fixed30],
      home: HOME,
    })[0]!;
    expect(staysFixed.status).toBe("fixed");
    expect(staysFixed.fix).toEqual(pending.fix);

    // Fresh surviving births resume above threshold -> re-opens to open, clears fix, preserves firstSeenAt.
    const resumedNow = fixedAt + DAY;
    const resumedBirths = Array.from({ length: 360 }, (_, i) =>
      makeBirth({
        birthMs: resumedNow - 2 * HOUR - i * 10_000,
        commandEndedAtMs: resumedNow - 2 * HOUR - i * 10_000 + 5_000,
        goneMs: null,
      }),
    );
    const reopened = evaluateLeaks({
      births: resumedBirths,
      windowDays: 7,
      nowMs: resumedNow,
      existing: [fixed],
      home: HOME,
    })[0]!;
    expect(reopened.status).toBe("open");
    expect(reopened.fix).toBeNull();
    expect(reopened.firstSeenAt).toBe(initial.firstSeenAt);
  });
});

describe("deriveLearnedTempPatterns (B6)", () => {
  function findingWith(overrides: Partial<LeakRecord>): LeakRecord {
    const pattern = overrides.pattern ?? "acme-e2e-*";
    const kind = overrides.kind ?? "temp_dir";
    const tool = overrides.tool ?? "test-harness";
    const repoId = overrides.repoId ?? null;
    const status = overrides.status ?? "open";
    return {
      leakId: leakIdFor({ tool, kind, pattern, repoId }),
      windowDays: 7,
      pattern,
      kind,
      tool,
      repoId,
      repoLabel: null,
      command: null,
      sessionIds: [],
      confidence: "pattern",
      bornPerDay: 80,
      bytesPerDay: 1_000_000,
      survivalRate: 1,
      firstSeenAt: new Date(NOW - DAY).toISOString(),
      lastBornAt: new Date(NOW - 2 * HOUR).toISOString(),
      status,
      fix: null,
      fingerprint: leakFingerprint({ pattern, kind, tool, repoId, command: null, status }),
      computedAt: new Date(NOW).toISOString(),
      ...overrides,
    };
  }

  it("includes active temp_dir leaks, retains present fixed patterns, excludes seeds and unsafe/credential patterns, and caps at 64", () => {
    const findings: LeakRecord[] = [
      findingWith({ pattern: "acme-e2e-*", bornPerDay: 120 }),
      findingWith({ pattern: "$TMP/beta-run-*", bornPerDay: 90 }),
      findingWith({ pattern: "live-*", bornPerDay: 200 }), // in SEED_TEMP_PATTERNS
      findingWith({ pattern: "ab-*", bornPerDay: 200 }), // < 3 literal chars
      findingWith({ pattern: ".hidden-*", bornPerDay: 200 }),
      findingWith({ pattern: "com.apple.foo-*", bornPerDay: 200 }),
      findingWith({ pattern: "credentials-*", bornPerDay: 200 }),
      findingWith({ pattern: "id_rsa-*", bornPerDay: 200 }),
      findingWith({ pattern: "token-*", bornPerDay: 200 }),
      findingWith({ pattern: "target", kind: "build_output", bornPerDay: 200 }),
      findingWith({ pattern: "fixed-still-present-*", status: "fixed", bornPerDay: 10 }),
      findingWith({ pattern: "fixed-all-gone-*", status: "fixed", bornPerDay: 10 }),
    ];

    const learned = deriveLearnedTempPatterns(findings, {
      presentLearnedPatterns: ["fixed-still-present-*", "live-*", "credentials-*"],
      home: HOME,
    });
    expect(learned).toEqual(["acme-e2e-*", "beta-run-*", "fixed-still-present-*"]);

    // Cap at 64 when 80 safe leaks exist.
    const many = Array.from({ length: 80 }, (_, i) =>
      findingWith({ pattern: `harness-${String(i).padStart(3, "0")}-*`, bornPerDay: 100 + i }),
    );
    const capped = deriveLearnedTempPatterns(many, { home: HOME });
    expect(capped).toHaveLength(LEAK_THRESHOLDS.learnedPatternsMax);
    expect(capped[0]).toBe("harness-079-*");
  });
});

describe("resources.sqlite integration: readLeakBirths and refreshLeaks", () => {
  const sandboxes: string[] = [];

  afterEach(() => {
    while (sandboxes.length > 0) {
      rmSync(sandboxes.pop()!, { recursive: true, force: true });
    }
  });

  function seedGroupRow(
    store: ReturnType<typeof openResourceStore> & { ok: true },
    root: string,
    pattern: string | null,
  ): string {
    const location = { type: "group" as const, root, pattern };
    const resourceId = resourceIdFor("temp_dir", location);
    const record: ResourceRecord = {
      resourceId,
      kind: "temp_dir",
      tool: pattern === null ? "unknown" : "test-harness",
      scope: "machine",
      repoId: null,
      repoLabel: null,
      location,
      root,
      device: 1,
      inode: null,
      label: pattern === null ? "other temp entries" : `$TMP/${pattern}`,
      layer: layerFor("temp_dir", "machine"),
      ruleId: pattern === null ? null : "S1",
      pattern: `$TMP/${pattern ?? "*"}`,
      owner: { sessionId: null, agent: null, attribution: pattern === null ? "none" : "pattern", state: "unknown", command: null },
      bytes: { apparent: null, private: null, basis: null, measuredAt: null, topMtimeMs: null },
      cloneGroup: null,
      group: { members: 0, measuredMembers: 0, eligible: null, eligibleBytes: null },
      firstSeenAt: new Date(NOW - 5 * DAY).toISOString(),
      bornAt: null,
      lastActivityAt: null,
      lastSeenAt: new Date(NOW).toISOString(),
      goneAt: null,
      classification: { state: "needs_review", reasons: ["unverified"], checkedAt: new Date(NOW).toISOString(), fingerprint: "f".repeat(64) },
      fix: null,
      prevent: null,
      facts: {},
    };
    store.store.upsertResource(record);
    return resourceId;
  }

  it("reads temp_member and correlated resource rows from v6 resources.sqlite, persists 7d/30d findings, and updates learnedTempPatterns", () => {
    const dir = mkdtempSync(join(tmpdir(), "seorak-leaks-store-"));
    sandboxes.push(dir);
    const opened = openResourceStore({ directory: dir, home: HOME });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const { store } = opened;

    try {
      const version = Number(
        (store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      );
      expect(version).toBe(RESOURCE_STORE_SCHEMA_VERSION);

      const tempRoot = "/tmp/fake-sandbox-tmp";
      const matchedGroupId = seedGroupRow(opened, tempRoot, "live-*");
      const otherGroupId = seedGroupRow(opened, tempRoot, null);
      const retainedGroupId = seedGroupRow(opened, tempRoot, "retained-old-*");

      // Command window covering the unmatched "other temp entries" births.
      const cmdStart = NOW - 3 * HOUR;
      const cmdEnd = cmdStart + 10 * 60_000;
      const commands: CommandWindow[] = [
        {
          commandRunId: "cmd-1",
          command: "node:vitest",
          repoId: REPO_A,
          repoLabel: "alpha",
          sessionId: "ses-alpha-1",
          agent: "claude-code",
          startedAtMs: cmdStart,
          endedAtMs: cmdEnd,
        },
      ];

      // 360 unmatched acme-e2e-* entries born during cmd-1 (all surviving, > 50/day in 7d).
      const otherMembers = Array.from({ length: 360 }, (_, i) => ({
        name: `acme-e2e-${String(i).padStart(4, "0")}`,
        groupId: otherGroupId,
        other: true,
        inode: 10_000 + i,
        bornMs: cmdStart + 1_000 + i * 1_000,
        topMtimeMs: cmdStart + 1_000 + i * 1_000,
      }));
      // 360 matched live-* entries with bornMs = null (Linux fallback to firstSeenMs, uncorrelated).
      const matchedMembers = Array.from({ length: 360 }, (_, i) => ({
        name: `live-run-${String(i).padStart(4, "0")}`,
        groupId: matchedGroupId,
        other: false,
        inode: 20_000 + i,
        bornMs: null,
        topMtimeMs: NOW - 2 * DAY,
      }));
      // 1 present member in an older previously-learned group so Q2 Option A retains it.
      const retainedMembers = [
        {
          name: "retained-old-0001",
          groupId: retainedGroupId,
          other: false,
          inode: 30_000,
          bornMs: NOW - 10 * DAY,
          topMtimeMs: NOW - 10 * DAY,
        },
      ];

      store.recordTempMembers(tempRoot, otherMembers, NOW - 2 * HOUR);
      store.recordTempMembers(tempRoot, matchedMembers, NOW - 2 * DAY);
      store.recordTempMembers(tempRoot, retainedMembers, NOW - 10 * DAY);
      store.writeState("learnedTempPatterns", ["retained-old-*", "retired-empty-*"], new Date(NOW - DAY).toISOString());

      // Seed 7 correlated build_output rows totaling > 500 MB/day in 7d (some gone, still outliving 1h).
      for (let i = 0; i < 7; i += 1) {
        const bornIso = new Date(NOW - (i + 1) * DAY + 2 * HOUR).toISOString();
        const loc = { type: "path" as const, path: `/work/beta/pkg-${i}/target` };
        store.upsertResource({
          resourceId: resourceIdFor("build_output", loc),
          kind: "build_output",
          tool: "cargo",
          scope: "project",
          repoId: REPO_B,
          repoLabel: "beta",
          location: loc,
          root: "/work/beta",
          device: 1,
          inode: 40_000 + i,
          label: `pkg-${i}/target`,
          layer: "sediment",
          ruleId: "S3",
          pattern: "<repo>/**/target",
          owner: {
            sessionId: "ses-beta-1",
            agent: "codex",
            attribution: "correlated",
            state: "ended",
            command: "cargo:build",
          },
          bytes: {
            apparent: 600_000_000,
            private: 510_000_000,
            basis: "apfs_private",
            measuredAt: bornIso,
            topMtimeMs: NOW - (i + 1) * DAY,
          },
          cloneGroup: null,
          group: null,
          firstSeenAt: bornIso,
          bornAt: bornIso,
          lastActivityAt: bornIso,
          lastSeenAt: new Date(NOW).toISOString(),
          goneAt: null,
          classification: { state: "needs_review", reasons: ["unverified"], checkedAt: new Date(NOW).toISOString(), fingerprint: "c".repeat(64) },
          fix: null,
          prevent: null,
          facts: {},
        });
      }

      const births = readLeakBirths(store, { nowMs: NOW, commands, home: HOME });
      expect(births.length).toBeGreaterThanOrEqual(727);

      const refreshed = refreshLeaks(store, { nowMs: NOW, commands, home: HOME });
      const leaks7 = listLeaks(store, 7);
      const leaks30 = listLeaks(store, 30);

      expect(leaks7).toHaveLength(3);
      expect(leaks7.map((l) => l.pattern).sort()).toEqual(["<repo>/**/target", "acme-e2e-*", "live-*"]);

      const acme = leaks7.find((l) => l.pattern === "acme-e2e-*")!;
      expect(acme.tool).toBe("test-harness");
      expect(acme.tracedTo).toEqual({
        repoId: REPO_A,
        project: "alpha",
        command: "node:vitest",
        sessionIds: ["ses-alpha-1"],
        confidence: "joined",
      });

      const live = leaks7.find((l) => l.pattern === "live-*")!;
      expect(live.tracedTo.confidence).toBe("pattern");
      expect(live.tracedTo.repoId).toBeNull();

      const cargo = leaks7.find((l) => l.pattern === "<repo>/**/target")!;
      expect(cargo.bytesPerDay).toBe(510_000_000);
      expect(cargo.tracedTo.command).toBe("cargo:build");

      // Over 30 days, 360 births is only 12/day (< 50/day) and 7*510MB/30 is 119MB/day (< 500MB/day) -> empty!
      expect(leaks30).toEqual([]);

      // Learned patterns: acme-e2e-* added, retained-old-* kept (has present member), retired-empty-* dropped, live-* excluded (seed).
      expect(refreshed.learnedTempPatterns).toEqual(["acme-e2e-*", "retained-old-*"]);
      expect(learnedTempPatternsFrom(store.readState("learnedTempPatterns"))).toEqual([
        "acme-e2e-*",
        "retained-old-*",
      ]);
    } finally {
      store.close();
    }
  });
});
