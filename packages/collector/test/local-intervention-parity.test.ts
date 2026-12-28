import { describe, expect, it } from "vitest";
import {
  DEFAULT_THRESHOLDS,
  type ActiveFileCollision,
  type SessionIntegrityEvent,
} from "@seorak/types";
import {
  evaluateLocalFileCollision,
  evaluateLocalFullMachine,
  evaluateLocalStaleVerification,
} from "../src/local-intervention.ts";

/**
 * Canonical cross-plane vectors shared with `scripts/check-watch-parity.test.mjs`
 * and `packages/worker/test/intervention.test.ts` so both watch constructors
 * produce byte-identical `Intervention` records.
 */
describe("collector watch parity vectors", () => {
  const NOW = Date.parse("2026-08-02T12:00:00.000Z");
  const REPO = "a".repeat(64);
  const FILE = "f".repeat(64);

  it("constructs canonical full_machine, file_collision, and stale_verification records", () => {
    const fullMachine = evaluateLocalFullMachine(
      {
        command: "cargo:test",
        commandCores: 4.25,
        load1m: 14.44,
        cpuCores: 12,
        repoId: REPO,
        project: "",
        sessionId: "sess-1",
        triggeredAt: new Date(NOW).toISOString(),
      },
      DEFAULT_THRESHOLDS,
    );
    expect(fullMachine).toEqual({
      kind: "full_machine",
      sessionId: "sess-1",
      project: REPO.slice(0, 12),
      repoId: REPO,
      triggeredAt: "2026-08-02T12:00:00.000Z",
      signalLabel: "Machine already full",
      body: "Started cargo:test at 4.3 cores while about 14.4 threads were running or waiting on a 12-core machine.",
      deepLink: "seorak://session/sess-1",
      interruptionLevel: "active",
    });

    const collision: ActiveFileCollision = {
      fileId: FILE,
      label: "router.ts",
      category: "source",
      repoId: REPO,
      project: "seorak",
      sessionIds: ["s-2", "s-1"],
      agents: ["claude-code", "codex"],
      sameRootTree: false,
    };
    expect(evaluateLocalFileCollision(collision, NOW)).toEqual({
      kind: "file_collision",
      sessionId: "s-1",
      project: "seorak",
      repoId: REPO,
      triggeredAt: "2026-08-02T12:00:00.000Z",
      signalLabel: "File collision",
      body: "2 active sessions are editing router.ts in the same checkout.",
      deepLink: "seorak://session/s-1",
      interruptionLevel: "active",
    });

    const integrity: SessionIntegrityEvent = {
      kind: "session.integrity",
      eventId: "int-1",
      sessionId: "sess-1",
      at: new Date(NOW - 30_000).toISOString(),
      repoId: REPO,
      repoLabel: "seorak",
      receipt: {
        status: "stale_verification",
        editCalls: 3,
        verifiedKinds: ["test", "typecheck"],
        verificationRunsTotal: 2,
        verificationRunsPassed: 2,
        lastVerificationPassed: true,
        unverifiedEditsAfterCheck: 2,
        hygiene: {
          diffInspected: true,
          testFilesDeleted: 0,
          testCasesDeleted: 0,
          skipsAdded: 0,
          suppressionsAdded: 0,
          assertionsWeakened: 0,
          gateFilesModified: 0,
          emptyCatchesAdded: 0,
          editThrashFiles: 0,
        },
      },
    };
    expect(
      evaluateLocalStaleVerification(integrity, DEFAULT_THRESHOLDS, NOW),
    ).toEqual({
      kind: "stale_verification",
      sessionId: "sess-1",
      project: "seorak",
      repoId: REPO,
      triggeredAt: "2026-08-02T12:00:00.000Z",
      signalLabel: "Stale verification",
      body: "Made 2 edits that the last passing test did not see.",
      deepLink: "seorak://session/sess-1",
      interruptionLevel: "active",
    });
  });
});
