import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_THRESHOLDS } from "@seorak/types";
import {
  evaluateLocalStuckLoop,
  localStuckLoopRuns,
} from "../src/local-intervention.ts";
import { appendLocalEvent, openLocalHistory } from "../src/local-store.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-cyclic-errors-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("cyclic error loops", () => {
  /** What a session tells in which each of these tools failed, a second apart. */
  function afterFailures(sequence: readonly string[]) {
    const dir = tempDir();
    const repoId = "b".repeat(64);
    appendLocalEvent(
      {
        kind: "session.start",
        eventId: "ev-start",
        sessionId: "sess-loop",
        at: "2026-08-01T12:00:00.000Z",
        repoId,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      dir,
    );
    sequence.forEach((toolName, idx) => {
      appendLocalEvent(
        {
          kind: "tool.call",
          eventId: `ev-call-${idx}`,
          sessionId: "sess-loop",
          at: new Date(Date.parse("2026-08-01T12:00:00.000Z") + (idx + 1) * 1_000).toISOString(),
          toolName,
          inputTokens: 10,
          outputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.01,
          errored: true,
        },
        dir,
      );
    });

    const nowMs = Date.parse("2026-08-01T12:00:10.000Z");
    const db = openLocalHistory(dir);
    try {
      const runs = localStuckLoopRuns(db, "sess-loop", nowMs);
      const fire = evaluateLocalStuckLoop(
        {
          sessionId: "sess-loop",
          status: "active",
          project: "seorak",
          repoId,
          agent: "claude-code",
          startedAt: "2026-08-01T12:00:00.000Z",
          lastEventAt: "2026-08-01T12:00:06.000Z",
          elapsedSeconds: 6,
          toolCallCount: 6,
          tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120 },
          costUsd: 0.06,
          burnRateUsdPerMin: 0.6,
        },
        runs,
        DEFAULT_THRESHOLDS,
        nowMs,
      );
      return { runs, fire };
    } finally {
      db.close();
    }
  }

  it("detects period-2 cyclic error loops in localStuckLoopRuns and evaluateLocalStuckLoop", () => {
    const { runs, fire } = afterFailures(["Edit", "Bash", "Edit", "Bash", "Edit", "Bash"]);
    expect(runs.cyclicErrored).toEqual({ tool: "Edit -> Bash", count: 3 });
    expect(fire?.kind).toBe("stuck_loop");
    expect(fire?.body).toContain("Edit -> Bash");
  });

  it("detects a period-3 cycle", () => {
    const { runs } = afterFailures(["Read", "Edit", "Bash", "Read", "Edit", "Bash"]);
    expect(runs.cyclicErrored).toEqual({ tool: "Read -> Edit -> Bash", count: 2 });
  });
});
