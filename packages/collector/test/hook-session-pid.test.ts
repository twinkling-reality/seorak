import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recordHookSessionPid } from "../src/hook-session-binding.ts";
import { assertLocalIntegrationPersonalAuthority } from "../src/local-integration-store.ts";
import {
  MAX_RETAINED_MACHINE_HOUR_STATES,
  readLocalMachineHourState,
  readLocalSessionMachineStartsIn,
  readLocalSessionPidsIn,
  recordLocalSessionMachineStartIn,
  writeLocalMachineHourState,
} from "../src/local-machine-store.ts";
import {
  LOCAL_HISTORY_SCHEMA_VERSION,
  openLocalHistory,
} from "../src/local-store.ts";
import { resolveEventLogPathContext } from "../src/paths.ts";
import {
  parseSinglePsAncestorLine,
  type QueryPsPid,
} from "../src/session-pid.ts";

function queryFromLines(lines: readonly string[]): QueryPsPid {
  const byPid = new Map<number, ReturnType<typeof parseSinglePsAncestorLine>>();
  for (const line of lines) {
    const parsed = parseSinglePsAncestorLine(line);
    if (parsed !== null) byPid.set(parsed.pid, parsed);
  }
  return (pid) => byPid.get(pid) ?? null;
}

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-hook-pid-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("hook session PID binding and v14 machine side tables", () => {
  it("upgrades a v13 database to v14 without altering local_session authority columns", () => {
    const dir = createTempDir();
    const initial = openLocalHistory(dir);
    initial.exec(`
      DROP TABLE local_session_pid;
      DROP TABLE local_session_machine_start;
      DROP TABLE local_machine_hour_state;
      PRAGMA user_version = 13;
    `);
    initial.close();

    const upgraded = openLocalHistory(dir);
    try {
      expect(upgraded.prepare("PRAGMA user_version").get()).toEqual({
        user_version: LOCAL_HISTORY_SCHEMA_VERSION,
      });
      expect(LOCAL_HISTORY_SCHEMA_VERSION).toBeGreaterThanOrEqual(14);
      expect(() =>
        assertLocalIntegrationPersonalAuthority(upgraded),
      ).not.toThrow();

      recordLocalSessionMachineStartIn(
        upgraded,
        "sess-full",
        true,
        "2026-11-17T10:00:00.000Z",
      );
      // First observation wins: a later resume cannot flip the start fact.
      recordLocalSessionMachineStartIn(
        upgraded,
        "sess-full",
        false,
        "2026-11-17T11:00:00.000Z",
      );
      const starts = readLocalSessionMachineStartsIn(upgraded, [
        "sess-full",
        "sess-unmeasured",
      ]);
      expect(starts.get("sess-full")).toBe(true);
      expect(starts.has("sess-unmeasured")).toBe(false);
    } finally {
      upgraded.close();
    }
  });

  it("upgrades a v14 database to v15, keeping its machine side tables and query audit rows", () => {
    const dir = createTempDir();
    const initial = openLocalHistory(dir);
    // Put the history back in the exact v14 shape, as a v14 collector wrote it:
    // the query audit with its narrower operation CHECK, index and bounding
    // trigger, and no v15 integrity index.
    initial.exec(`
      DROP TRIGGER local_integration_query_audit_bound;
      DROP INDEX idx_local_integration_query_audit_credential;
      DROP TABLE local_integration_query_audit;
      DROP INDEX idx_local_event_integrity_at;
      CREATE TABLE local_integration_query_audit (
        audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
        credential_id TEXT NOT NULL,
        operation TEXT NOT NULL CHECK (
          operation IN (
            'period_summary', 'list_sessions', 'get_session_outcome', 'replay_lens',
            'resolve_session', 'usage_limits', 'live_sessions', 'list_projects'
          )
        ),
        result TEXT NOT NULL CHECK (
          result IN ('ok', 'unavailable', 'refused', 'protocol_error', 'internal_error', 'oversized')
        ),
        http_status INTEGER NOT NULL CHECK (http_status BETWEEN 100 AND 599),
        returned_count INTEGER CHECK (returned_count IS NULL OR returned_count >= 0),
        response_bytes INTEGER CHECK (response_bytes IS NULL OR response_bytes >= 0),
        at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_local_integration_query_audit_credential
        ON local_integration_query_audit (credential_id, at DESC);
      CREATE TRIGGER local_integration_query_audit_bound
      AFTER INSERT ON local_integration_query_audit
      BEGIN
        DELETE FROM local_integration_query_audit
         WHERE credential_id = NEW.credential_id
           AND audit_id NOT IN (
             SELECT audit_id FROM local_integration_query_audit
              WHERE credential_id = NEW.credential_id
              ORDER BY audit_id DESC
              LIMIT 500
           );
        DELETE FROM local_integration_query_audit
         WHERE audit_id IN (
           SELECT audit_id FROM local_integration_query_audit
            ORDER BY audit_id DESC
            LIMIT -1 OFFSET 5000
         );
      END;
      INSERT INTO local_integration_query_audit
        (credential_id, operation, result, http_status, returned_count, response_bytes, at)
      VALUES
        ('cred-v14', 'list_sessions', 'ok', 200, 3, 512, '2026-11-30T10:00:00.000Z'),
        ('cred-v14', 'live_sessions', 'refused', 403, NULL, NULL, '2026-11-30T10:01:00.000Z');
      PRAGMA user_version = 14;
    `);
    recordLocalSessionMachineStartIn(initial, "sess-v14", true, "2026-11-30T09:00:00.000Z");
    const insertPreflight = `
      INSERT INTO local_integration_query_audit (credential_id, operation, result, http_status, at)
      VALUES ('cred-v14', 'preflight', 'ok', 200, '2026-12-06T00:00:00.000Z')
    `;
    // The fixture really is v14: its audit refuses the operation v15 added.
    expect(() => initial.prepare(insertPreflight).run()).toThrow(/CHECK/);
    initial.close();

    const upgraded = openLocalHistory(dir);
    try {
      expect(LOCAL_HISTORY_SCHEMA_VERSION).toBeGreaterThanOrEqual(15);
      expect(upgraded.prepare("PRAGMA user_version").get()).toEqual({
        user_version: LOCAL_HISTORY_SCHEMA_VERSION,
      });
      expect(() => assertLocalIntegrationPersonalAuthority(upgraded)).not.toThrow();
      expect(readLocalSessionMachineStartsIn(upgraded, ["sess-v14"]).get("sess-v14")).toBe(true);
      expect(
        upgraded
          .prepare(
            "SELECT audit_id, operation, result FROM local_integration_query_audit ORDER BY audit_id",
          )
          .all(),
      ).toEqual([
        { audit_id: 1, operation: "list_sessions", result: "ok" },
        { audit_id: 2, operation: "live_sessions", result: "refused" },
      ]);
      // The widened CHECK admits it now, and the ids keep counting past the old rows.
      upgraded.prepare(insertPreflight).run();
      expect(
        upgraded.prepare("SELECT MAX(audit_id) AS id FROM local_integration_query_audit").get(),
      ).toEqual({ id: 3 });
      expect(
        upgraded
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_local_event_integrity_at'",
          )
          .get(),
      ).toEqual({ name: "idx_local_event_integrity_at" });
    } finally {
      upgraded.close();
    }

    // And it stays at v15 on the next open, with nothing left to migrate.
    const reopened = openLocalHistory(dir);
    try {
      expect(reopened.prepare("PRAGMA user_version").get()).toEqual({ user_version: LOCAL_HISTORY_SCHEMA_VERSION });
    } finally {
      reopened.close();
    }
  });

  it("binds the host past the transient hook shell on SessionStart, and a resume replaces it", () => {
    const dir = createTempDir();
    const paths = resolveEventLogPathContext(dir);
    const nowMs = 1_763_380_000_000;
    const queryPid = queryFromLines([
      " 4100  1200     10:00 claude",
      " 4250  4100     00:00 /bin/sh -c node /opt/seorak/hook-session-start.mjs --seorak-hook-path=/opt/seorak",
    ]);

    expect(
      recordHookSessionPid("sess-1", paths, {
        ppid: 4250,
        nowMs,
        queryPid,
      }),
    ).toBe(true);

    // Resumed session in a new terminal replaces the host PID on SessionStart.
    expect(
      recordHookSessionPid("sess-1", paths, {
        ppid: 5900,
        nowMs: nowMs + 60_000,
        queryPid: queryFromLines([" 5900  1200     00:02 claude --resume"]),
      }),
    ).toBe(true);

    const database = openLocalHistory(dir);
    try {
      expect(readLocalSessionPidsIn(database, ["sess-1"])).toEqual([
        {
          sessionId: "sess-1",
          pid: 5900,
          startedAtMs: nowMs + 60_000 - 2_000,
          source: "hook",
        },
      ]);
    } finally {
      database.close();
    }
  });

  it("keeps PostToolUse a plain append: no pid lookup, no history open", () => {
    const hook = readFileSync(new URL("../bin/hook-tool-use.mjs", import.meta.url), "utf8");
    expect(hook).not.toMatch(/SessionPid|local-machine-store|session-pid/);
  });

  it("retains at most MAX_RETAINED_MACHINE_HOUR_STATES rolling hour buckets", () => {
    const dir = createTempDir();
    for (let index = 0; index < MAX_RETAINED_MACHINE_HOUR_STATES + 5; index += 1) {
      const day = String(1 + Math.floor(index / 24)).padStart(2, "0");
      const hour = String(index % 24).padStart(2, "0");
      const bucket = `2026-11-${day}T${hour}`;
      writeLocalMachineHourState(bucket, JSON.stringify({ index }), {
        directory: dir,
      });
    }
    expect(readLocalMachineHourState("2026-11-01T00", dir)).toBeNull();
    expect(readLocalMachineHourState("2026-11-03T04", dir)).toBe(
      JSON.stringify({ index: MAX_RETAINED_MACHINE_HOUR_STATES + 4 }),
    );
  });
});
