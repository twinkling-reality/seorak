/**
 * Verifies deterministic synthetic 10x-scale history seeding and SQLite
 * EXPLAIN QUERY PLAN index usage for the v17 covering and partial indexes.
 *
 * Uses a scaled-down synthetic seed so the test completes well under 2 s
 * while exercising the exact same generator and query catalog as the full
 * 500k+ / 10k+ benchmark script (`scripts/bench-local-history-scale.mjs`).
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseSessionEvent } from "@seorak/types/event-validation";
import {
  buildQueryBenchmarks,
  explainQueryPlan,
  seedSyntheticLocalHistory,
} from "../scripts/bench-local-history-scale.mjs";
import {
  DISPLAYABLE_SESSION_SQL,
  localHistoryCounts,
  openLocalHistory,
} from "../src/local-store.ts";

const tempDirs: string[] = [];

function createSandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-scale-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function digestSeededDb(dir: string): {
  summary: ReturnType<typeof seedSyntheticLocalHistory>;
  eventDigest: string;
  sessionDigest: string;
} {
  const db = openLocalHistory(dir);
  try {
    const summary = seedSyntheticLocalHistory(db, {
      sessions: 120,
      eventsPerSession: 16,
      seed: 20261215,
      verifySample: true,
    });
    const eventRows = db
      .prepare("SELECT event_id, session_id, kind, at FROM local_event ORDER BY local_seq")
      .all() as Array<{ event_id: string; session_id: string; kind: string; at: string }>;
    const sessionRows = db
      .prepare(
        "SELECT session_id, repo_id, agent, parent_session_id, root_session_id, depth FROM local_session ORDER BY session_id",
      )
      .all();
    const eventDigest = createHash("sha256")
      .update(JSON.stringify(eventRows), "utf8")
      .digest("hex");
    const sessionDigest = createHash("sha256")
      .update(JSON.stringify(sessionRows), "utf8")
      .digest("hex");
    return { summary, eventDigest, sessionDigest };
  } finally {
    db.close();
  }
}

describe("synthetic scale generator and v17 covering index query plans", () => {
  it("produces deterministic, schema-valid history across identical seeds", () => {
    const first = digestSeededDb(createSandbox());
    const second = digestSeededDb(createSandbox());

    expect(first.summary.events).toBeGreaterThan(1_500);
    expect(first.summary.displayableSessions).toBe(120);
    const counts = first.summary.kindCounts as Record<string, number>;
    expect(counts["session.start"]).toBe(120);
    expect(counts["session.tokens"]).toBeGreaterThan(0);
    expect(counts["session.delta"]).toBeGreaterThan(0);
    expect(counts["session.linesurvival"]).toBeGreaterThan(0);
    expect(counts["session.integrity"]).toBeGreaterThan(0);
    expect(counts["machine.load"]).toBeGreaterThan(0);
    expect(counts["agent.quota"]).toBeGreaterThan(0);

    expect(first.summary.events).toBe(second.summary.events);
    expect(first.summary.kindCounts).toEqual(second.summary.kindCounts);
    expect(first.eventDigest).toBe(second.eventDigest);
    expect(first.sessionDigest).toBe(second.sessionDigest);
  });

  it("re-sends each machine hour as often as asked, and once by default", () => {
    const loadRowsOf = (loadSnapshotsPerHour?: number): string[] => {
      const db = openLocalHistory(createSandbox());
      try {
        seedSyntheticLocalHistory(db, {
          sessions: 120,
          eventsPerSession: 16,
          ...(loadSnapshotsPerHour === undefined ? {} : { loadSnapshotsPerHour }),
        });
        return db
          .prepare("SELECT payload_json FROM local_event WHERE kind = 'machine.load' ORDER BY at")
          .all()
          .map((row) => String((row as { payload_json: unknown }).payload_json));
      } finally {
        db.close();
      }
    };
    const single = loadRowsOf();
    const busy = loadRowsOf(30).map((raw) => {
      const event = parseSessionEvent(JSON.parse(raw));
      // Every re-send is a row the collector would accept, not only the first.
      if (event?.kind !== "machine.load") throw new Error(`invalid load row: ${raw}`);
      return event;
    });

    expect(loadRowsOf(1)).toEqual(single);
    expect(busy).toHaveLength(single.length * 30);
    expect(new Set(busy.map((event) => event.bucket)).size).toBe(single.length);
    expect(busy.every((event) => event.byProject.length > 0 && event.byAgent.length > 0)).toBe(true);
  });

  it("uses v17 partial and covering indexes on hot paths without unintended full table scans", () => {
    const dir = createSandbox();
    const db = openLocalHistory(dir);
    try {
      const seeded = seedSyntheticLocalHistory(db, {
        sessions: 240,
        eventsPerSession: 18,
        seed: 20261215,
        verifySample: true,
      });
      const queries = new Map(
        buildQueryBenchmarks(db, dir, seeded).map((q) => [q.name, q]),
      );
      // The report names where each statement is, and a function that moved is found here.
      for (const { name, source } of queries.values()) {
        const [file = "", owner = ""] = source.split(" ");
        const code = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
        expect(code, name).toMatch(new RegExp(`(function |^ +)${owner}\\(`, "m"));
      }
      const planOf = (name: string): string => {
        const q = queries.get(name);
        expect(q, name).toBeDefined();
        return explainQueryPlan(db, q!.sql, q!.params).join(" | ");
      };

      // Partial sparse-kind indexes on local_event
      expect(planOf("local-projection:TOKENS_SQL (60d measuredSessionIdsOn)")).toContain(
        "idx_local_event_tokens_at",
      );
      expect(planOf("local-projection:START_SQL (60d developer model)")).toContain(
        "idx_local_event_start_at",
      );
      expect(planOf("local-projection:SURVIVAL_SQL (30d developer model)")).toContain(
        "idx_local_event_survival_at",
      );
      expect(planOf("local-private:preflight machine.load (15m)")).toContain(
        "idx_local_event_machine_load_at",
      );
      expect(
        planOf("local-integration:readLocalDeclaredCapabilitiesIn (40 sessions)"),
      ).toContain("COVERING INDEX idx_local_event_session_start_seq");
      expect(
        planOf("local-private:scoreboard straddling carrier baseline (30d)"),
      ).toContain("idx_local_event_session_tokens_at");
      expect(
        planOf("local-private:scoreboard zero-call residents (30d)"),
      ).toContain("idx_local_event_session_tokens_at");

      // Preserve existing specialized indexes and avoid regressing active tool.call collision scan
      expect(planOf("local-private:LOCAL_USAGE_LIMIT_ROWS_SQL (7d)")).toContain(
        "idx_local_event_quota_at",
      );
      expect(planOf("local-private:preflight recent integrity (24h)")).toContain(
        "idx_local_event_integrity_at",
      );
      expect(
        planOf("local-private:preflight active collisions (20 active sessions)"),
      ).toContain("idx_local_event_session_seq");

      // Covering and partial indexes on local_session
      expect(planOf("local-store:listLocalSessionPage (repoId filter)")).toContain(
        "idx_local_session_repo_recent",
      );
      expect(
        planOf("local-integration:localIntegrationObservedWindowIn (repoId 30d)"),
      ).toContain("INDEX idx_local_session_repo_recent");
      expect(
        planOf("local-projection:measuredSessionIdsOn (local_session leg)"),
      ).toContain("COVERING INDEX idx_local_session_measured_at");
      expect(planOf("local-projection:residentRows (30d)")).toContain(
        "INDEX idx_local_session_displayable_activity",
      );
      expect(planOf("local-projection:buildLocalLive count of the live sessions")).toContain(
        "COVERING INDEX idx_local_session_displayable_activity",
      );
      expect(planOf("local-store:localHistoryCounts session counts")).toContain(
        "COVERING INDEX idx_local_session_displayable_activity",
      );
      const agentFirstSeenPlan = planOf("local-projection:agentFirstSeen (GROUP BY agent)");
      expect(agentFirstSeenPlan).toContain("COVERING INDEX idx_local_session_displayable_agent");
      expect(agentFirstSeenPlan).not.toContain("TEMP B-TREE");

      // Covering index on local_session_pid (eliminates full table scan in hostBindingsFor)
      const pidPlan = planOf("resources/sessions:hostBindingsFor (32 pids)");
      expect(pidPlan).toContain("COVERING INDEX idx_local_session_pid_pid");
      expect(pidPlan).not.toContain("SCAN local_session_pid");

      // Verify localHistoryCounts exactness against ground truth
      const counts = localHistoryCounts(dir);
      const exactSessions = Number(
        (
          db
            .prepare(`SELECT COUNT(*) AS c FROM local_session WHERE ${DISPLAYABLE_SESSION_SQL}`)
            .get() as { c: number }
        ).c,
      );
      const exactCompleted = Number(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS c FROM local_session WHERE ended_at IS NOT NULL AND ${DISPLAYABLE_SESSION_SQL}`,
            )
            .get() as { c: number }
        ).c,
      );
      expect(counts.events).toBe(seeded.events);
      expect(counts.sessions).toBe(exactSessions);
      expect(counts.completedSessions).toBe(exactCompleted);
    } finally {
      db.close();
    }
  });
});
