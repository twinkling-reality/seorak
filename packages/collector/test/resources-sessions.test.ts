/*
 * The ledger's read-only view of history.sqlite (ADR 011 decision 3): who
 * the sessions are, which host process each recorded, and which heavy
 * commands ran when. Opened read-only with a short busy timeout, only at the
 * history version it was written for, and never written. The fixture history
 * is built with the collector's own writer in a fresh temp dir this file
 * removes.
 */
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MachineCommandEvent, SessionEvent } from "@seorak/types";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { recordLocalSessionPid } from "../src/local-machine-store.ts";
import { appendLocalEvents, LOCAL_HISTORY_SCHEMA_VERSION, openLocalHistory } from "../src/local-store.ts";
import { localHistoryDatabasePath } from "../src/paths.ts";
import {
  COMMAND_ROWS_MAX,
  HISTORY_SCHEMA_VERSION_READ,
  HOST_BINDINGS_FOR_MAX,
  RECENT_SESSIONS_MAX,
  openHistorySessions,
} from "../src/resources/sessions.ts";

const NOW = Date.parse("2026-12-06T21:05:00.000Z");
const REPO = "a".repeat(64);
const iso = (ms: number) => new Date(ms).toISOString();
const minutes = (n: number) => n * 60_000;

let dir = "";

function start(sessionId: string, atMs: number, agent = "claude-code"): SessionEvent {
  return {
    kind: "session.start",
    eventId: `${sessionId}-start`,
    sessionId,
    at: iso(atMs),
    repoId: REPO,
    repoLabel: "alpha",
    agent,
    agentVersion: "1.0.0",
  } as SessionEvent;
}

function call(sessionId: string, atMs: number): SessionEvent {
  return {
    kind: "tool.call",
    eventId: `${sessionId}-call-${atMs}`,
    sessionId,
    at: iso(atMs),
    toolName: "Read",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  } as SessionEvent;
}

function end(sessionId: string, atMs: number): SessionEvent {
  return { kind: "session.end", eventId: `${sessionId}-end`, sessionId, at: iso(atMs), reason: "clear" } as SessionEvent;
}

function command(run: string, startedAtMs: number, endedAtMs: number | null, joined: string | null, eventId = `mc-${run}`): MachineCommandEvent {
  const at = iso(endedAtMs ?? startedAtMs);
  return {
    kind: "machine.command",
    eventId,
    sessionId: joined ?? "machine:dev",
    at,
    deviceId: "dev",
    commandRunId: run,
    command: "node:vitest",
    startedAt: iso(startedAtMs),
    endedAt: endedAtMs === null ? null : iso(endedAtMs),
    durationSeconds: endedAtMs === null ? 0 : (endedAtMs - startedAtMs) / 1000,
    avgCores: 4,
    peakCores: 6,
    peakMemoryBytes: 1024,
    cpuCores: 8,
    load1mAtStart: 2,
    startedIntoFullMachine: false,
    ranDuringSaturation: false,
    repoId: REPO,
    repoLabel: "alpha",
    joinedSessionId: joined,
    agent: joined === null ? null : "claude-code",
  };
}

const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "seorak-resources-sessions-"));
  openLocalHistory(dir).close();
  appendLocalEvents(
    [
      start("live", NOW - minutes(65)),
      call("live", NOW - minutes(5)),
      start("ended", NOW - minutes(120)),
      end("ended", NOW - minutes(90)),
      start("codex-one", NOW - minutes(30), "codex"),
      command("run-1", NOW - minutes(50), NOW - minutes(40), "live"),
      command("run-2", NOW - minutes(20), null, null),
    ],
    dir,
    NOW,
  );
  recordLocalSessionPid({ sessionId: "live", pid: 500, startedAtMs: NOW - minutes(66), source: "hook" }, { directory: dir, nowMs: NOW, replaceExisting: true });
  recordLocalSessionPid({ sessionId: "ended", pid: 600, startedAtMs: NOW - minutes(121), source: "hook" }, { directory: dir, nowMs: NOW, replaceExisting: true });
});

afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

describe("openHistorySessions", () => {
  test("reads at the history version the collector writes, and nothing else", () => {
    expect(HISTORY_SCHEMA_VERSION_READ).toBe(LOCAL_HISTORY_SCHEMA_VERSION);
  });

  test("names sessions by id, with their agent, project, last event, and end", () => {
    const source = openHistorySessions(dir)!;
    try {
      const ids = ["live", "ended", "codex-one", "nobody", ...Array.from({ length: 1200 }, (_, i) => `filler-${i}`)];
      const sessions = source.sessions(ids);
      expect([...sessions.keys()].sort()).toEqual(["codex-one", "ended", "live"]);
      expect(sessions.get("live")).toEqual({ sessionId: "live", agent: "claude-code", repoId: REPO, lastEventAtMs: NOW - minutes(5), endedAtMs: null });
      expect(sessions.get("ended")).toMatchObject({ endedAtMs: NOW - minutes(90) });
      expect(sessions.get("codex-one")).toMatchObject({ agent: "codex" });
    } finally {
      source.close();
    }
  });

  test("reports which requested session ids have a recorded host, chunked across >500 ids, however old, and is null once closed", () => {
    const source = openHistorySessions(dir)!;
    try {
      expect(source.boundSessionIds(["live", "ended", "codex-one", "nobody", "live"])).toEqual(new Set(["live", "ended"]));
      expect(source.boundSessionIds([])).toEqual(new Set());
      expect(source.readFailed()).toBe(false);
    } finally {
      source.close();
    }
    expect(source.boundSessionIds(["live"])).toBeNull();
    expect(source.readFailed()).toBe(true);
    const closedEmpty = openHistorySessions(dir)!;
    closedEmpty.close();
    expect(closedEmpty.boundSessionIds([])).toBeNull();
    expect(closedEmpty.readFailed()).toBe(true);

    // 1,200 bound sessions (more than 1,000 and spanning 3 chunks of 500): oldest sessions past row 1,000 are still found.
    const many = join(dir, "many-bound-ids");
    mkdirSync(many);
    const writer = openLocalHistory(many);
    try {
      writer.exec("BEGIN");
      const insert = writer.prepare(
        "INSERT INTO local_session_pid (session_id, pid, process_started_at_ms, source, recorded_at) VALUES (?, ?, ?, 'hook', ?)",
      );
      for (let i = 0; i < 1_200; i += 1) insert.run(`b-${i}`, 10_000 + i, 1_000 + i, iso(NOW));
      writer.exec("COMMIT");
    } finally {
      writer.close();
    }
    const reader = openHistorySessions(many)!;
    try {
      const ids = [...Array.from({ length: 1_200 }, (_, i) => `b-${i}`), "unbound-1", "unbound-2", "b-0"];
      const found = reader.boundSessionIds(ids);
      expect(found).not.toBeNull();
      expect(found!.size).toBe(1_200);
      expect(found!.has("b-0")).toBe(true);
      expect(found!.has("b-1199")).toBe(true);
      expect(found!.has("unbound-1")).toBe(false);
      expect(reader.readFailed()).toBe(false);
    } finally {
      reader.close();
    }
  });

  test("boundSessionIds reads every chunk in one snapshot, so a binding added mid-call does not tear across chunks", () => {
    const snap = join(dir, "bound-snapshot");
    mkdirSync(snap);
    openLocalHistory(snap).close();
    recordLocalSessionPid({ sessionId: "s-0", pid: 550, startedAtMs: 5_000, source: "hook" }, { directory: snap, nowMs: NOW, replaceExisting: true });
    const original = DatabaseSync.prototype.prepare;
    let queries = 0;
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = original.call(this, sql);
      if (!sql.includes("FROM local_session_pid WHERE session_id IN")) return statement;
      queries += 1;
      if (queries !== 1) return statement;
      return {
        all: (...args: Parameters<typeof statement.all>) => {
          const rows = statement.all(...args);
          const writer = new DatabaseSync(localHistoryDatabasePath(snap));
          try {
            writer
              .prepare("INSERT INTO local_session_pid (session_id, pid, process_started_at_ms, source, recorded_at) VALUES (?, ?, ?, 'hook', ?)")
              .run("s-550", 551, 6_000, iso(NOW));
          } finally {
            writer.close();
          }
          return rows;
        },
      } as unknown as ReturnType<typeof original>;
    });
    const source = openHistorySessions(snap)!;
    try {
      // 600 ids across 2 chunks: s-550 is inserted after chunk 1 runs, so one snapshot must NOT see s-550 in chunk 2.
      expect(source.boundSessionIds(Array.from({ length: 600 }, (_, i) => `s-${i}`))).toEqual(new Set(["s-0"]));
      expect(queries).toBe(2);
    } finally {
      spy.mockRestore();
      source.close();
    }
    const after = openHistorySessions(snap)!;
    try {
      expect(after.boundSessionIds(["s-0", "s-550"])).toEqual(new Set(["s-0", "s-550"]));
    } finally {
      after.close();
    }
  });

  test("names one agent's sessions with an event since a time, newest first, and is null past its cap or once closed", () => {
    expect(RECENT_SESSIONS_MAX).toBe(1_000);
    const source = openHistorySessions(dir)!;
    const ids = (agent: string, sinceMs: number) => source.recentSessions(agent, sinceMs)?.map((session) => session.sessionId) ?? null;
    try {
      expect(ids("claude-code", NOW - minutes(10))).toEqual(["live"]);
      // Its last event exactly at the bound counts; a millisecond later it does not.
      expect(ids("claude-code", NOW - minutes(5))).toEqual(["live"]);
      expect(ids("claude-code", NOW - minutes(5) + 1)).toEqual([]);
      expect(ids("claude-code", 0)).toEqual(["live", "ended"]);
      expect(ids("codex", NOW - minutes(31))).toEqual(["codex-one"]);
      expect(ids("codex", NOW - minutes(29))).toEqual([]);
      expect(ids("cursor", 0)).toEqual([]);
      expect(source.recentSessions("codex", 0)).toEqual([{ sessionId: "codex-one", agent: "codex", repoId: REPO, lastEventAtMs: NOW - minutes(30), endedAtMs: null }]);
    } finally {
      source.close();
    }
    // Closed, it cannot say, and says so: never an empty list that reads as no session.
    expect(source.recentSessions("claude-code", 0)).toBeNull();

    const crowded = join(dir, "crowded");
    mkdirSync(crowded);
    openLocalHistory(crowded).close();
    appendLocalEvents(
      // Two seconds apart, so a bound between two of them leaves the older one out.
      Array.from({ length: RECENT_SESSIONS_MAX + 1 }, (_, i) => start(`many-${i}`, NOW - minutes(1) - i * 2_000, "opencode")),
      crowded,
      NOW,
    );
    const many = openHistorySessions(crowded)!;
    try {
      expect(many.recentSessions("opencode", 0)).toBeNull();
      // The cap counts the rows read, so a bound that leaves fewer reads them all.
      expect(many.recentSessions("opencode", NOW - minutes(1) - (RECENT_SESSIONS_MAX - 1) * 2_000)).toHaveLength(RECENT_SESSIONS_MAX);
    } finally {
      many.close();
    }
  });

  test("compares the instants stored times stand for, whatever offset each was written with, and is null for a time it cannot read", () => {
    /** `ms` written as the wall time at `offsetMinutes` from UTC, with that offset. */
    const at = (ms: number, offsetMinutes: number) => {
      const abs = Math.abs(offsetMinutes);
      const zone = `${offsetMinutes < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
      return `${new Date(ms + offsetMinutes * 60_000).toISOString().slice(0, 23)}${zone}`;
    };
    const zones = join(dir, "zones");
    mkdirSync(zones);
    openLocalHistory(zones).close();
    appendLocalEvents(
      [
        // One second before now, written at -05:00: its text sorts before any bound written in UTC.
        { ...start("west", 0, "codex"), at: at(NOW - 1_000, -300) },
        { ...start("utc", 0, "codex"), at: iso(NOW - 10_000) },
        { ...start("east", 0, "codex"), at: at(NOW - 20_000, 300) },
        // Two hours before now, written at +05:00: its text sorts after the bound.
        { ...start("east-old", 0, "codex"), at: at(NOW - minutes(120), 300) },
      ],
      zones,
      NOW,
    );
    const source = openHistorySessions(zones)!;
    const ids = (sinceMs: number) => source.recentSessions("codex", sinceMs)?.map((session) => session.sessionId) ?? null;
    try {
      expect(ids(NOW - 30_000)).toEqual(["west", "utc", "east"]);
      expect(source.recentSessions("codex", NOW - 30_000)![0]).toMatchObject({ sessionId: "west", lastEventAtMs: NOW - 1_000 });
      expect(ids(NOW - 1_000)).toEqual(["west"]);
      expect(ids(NOW - 999)).toEqual([]);
      expect(ids(NOW - minutes(121))).toEqual(["west", "utc", "east", "east-old"]);
    } finally {
      source.close();
    }
    // A stored time that cannot be read could be any instant: the answer is null, never a list without it.
    const writer = openLocalHistory(zones);
    try {
      writer.prepare("UPDATE local_session SET last_event_at = ? WHERE session_id = ?").run("soon", "east-old");
    } finally {
      writer.close();
    }
    const unread = openHistorySessions(zones)!;
    try {
      expect(unread.recentSessions("codex", NOW - 30_000)).toBeNull();
      expect(unread.recentSessions("claude-code", NOW - 30_000)).toEqual([]);
    } finally {
      unread.close();
    }
  });

  test("trusts a stored time only when SQLite and Date.parse put it within a millisecond of each other, and otherwise fails closed", () => {
    // Rows an older build or a hand edit could have left: the history writes only UTC with three digits now.
    const legacy = join(dir, "legacy");
    mkdirSync(legacy);
    openLocalHistory(legacy).close();
    appendLocalEvents([{ ...start("held", 0, "codex"), at: iso(NOW - 1_000) }], legacy, NOW);
    const setTime = (value: string) => {
      const writer = openLocalHistory(legacy);
      try {
        writer.prepare("UPDATE local_session SET last_event_at = ? WHERE session_id = 'held'").run(value);
      } finally {
        writer.close();
      }
    };
    /** What each read answers for the stored time, under the zone named. */
    const read = (zone: string) => {
      const before = process.env.TZ;
      process.env.TZ = zone;
      const source = openHistorySessions(legacy)!;
      try {
        const recent = source.recentSessions("codex", NOW - 30_000);
        const views = source.sessions(["held"]);
        return {
          recent: recent === null ? null : recent.map((session) => session.lastEventAtMs),
          view: views.get("held")?.lastEventAtMs ?? null,
          readFailed: source.readFailed(),
        };
      } finally {
        source.close();
        if (before === undefined) delete process.env.TZ;
        else process.env.TZ = before;
      }
    };
    const utcWall = new Date(NOW - 1_000).toISOString().slice(0, 23);
    const trusted = { recent: [NOW - 1_000], view: NOW - 1_000, readFailed: false };
    const failedClosed = { recent: null, view: null, readFailed: true };
    // The time as the history writes it.
    expect(read("Asia/Tokyo")).toEqual(trusted);
    // Digits past the millisecond: SQLite rounds .999 up and Date.parse cuts it off, a millisecond apart.
    setTime(`${utcWall}999Z`);
    expect(read("Asia/Tokyo")).toEqual(trusted);
    // No zone: SQLite reads UTC and Date.parse reads the local zone, nine hours apart in Tokyo, and five the other
    // way in New York, where Date.parse puts it in the future.
    setTime(utcWall);
    expect(read("Asia/Tokyo")).toEqual(failedClosed);
    expect(read("America/New_York")).toEqual(failedClosed);
    expect(read("UTC")).toEqual(trusted);
    // Before 1970, SQLite's rounding moves a negative instant up as Date.parse's cut moves it down: still a millisecond
    // apart, so trusted. The session is long past the window, so it is in no recent list.
    setTime("1955-01-07T05:58:15.1865Z");
    expect(read("UTC")).toEqual({ recent: [], view: Date.parse("1955-01-07T05:58:15.1865Z"), readFailed: false });
    // One SQLite cannot read (+0500), and one neither can read.
    setTime(`${new Date(NOW - 1_000 + 5 * 60 * 60_000).toISOString().slice(0, 23)}+0500`);
    expect(read("UTC")).toEqual(failedClosed);
    setTime("garbage");
    expect(read("UTC")).toEqual(failedClosed);
    // An end time the two read apart fails closed the same way, though the last event is trusted.
    setTime(iso(NOW - 1_000));
    const writer = openLocalHistory(legacy);
    try {
      writer.prepare("UPDATE local_session SET ended_at = ? WHERE session_id = 'held'").run(utcWall);
    } finally {
      writer.close();
    }
    expect(read("UTC")).toEqual(trusted);
    expect(read("Asia/Tokyo")).toEqual(failedClosed);
  });

  test("reads the recorded hosts of the processes asked for, 500 pids a query, however old their sessions, and is null once closed, past its cap, or when it cannot read", () => {
    expect(HOST_BINDINGS_FOR_MAX).toBe(10_000);
    const bind = (directory: string, rows: Array<[string, number, number]>) => {
      const writer = openLocalHistory(directory);
      try {
        writer.exec("BEGIN");
        const insert = writer.prepare(
          "INSERT INTO local_session_pid (session_id, pid, process_started_at_ms, source, recorded_at) VALUES (?, ?, ?, 'hook', ?)",
        );
        for (const [sessionId, pid, startedAtMs] of rows) insert.run(sessionId, pid, startedAtMs, iso(NOW));
        writer.exec("COMMIT");
      } finally {
        writer.close();
      }
    };
    const source = openHistorySessions(dir)!;
    try {
      expect(source.hostBindingsFor([500, 600, 700])!.sort((a, b) => a.pid - b.pid)).toEqual([
        { sessionId: "live", pid: 500, startedAtMs: NOW - minutes(66) },
        { sessionId: "ended", pid: 600, startedAtMs: NOW - minutes(121) },
      ]);
      expect(source.hostBindingsFor([])).toEqual([]);
    } finally {
      source.close();
    }
    expect(source.hostBindingsFor([500])).toBeNull();

    // 1,200 hosts, more than a newest-first read of 1,000 holds, none of them with a session the history holds.
    const many = join(dir, "many-hosts");
    mkdirSync(many);
    const pids = Array.from({ length: 1_200 }, (_, i) => i + 2);
    bind(many, pids.map((pid) => [`h-${pid}`, pid, pid * 1_000]));
    const hosts = openHistorySessions(many)!;
    try {
      const read = hosts.hostBindingsFor([...pids, 99_999, 600, 1.5, -1])!;
      expect(read.map((binding) => binding.pid).sort((a, b) => a - b)).toEqual(pids);
      expect(read.find((binding) => binding.pid === 600)).toEqual({ sessionId: "h-600", pid: 600, startedAtMs: 600_000 });
      expect(hosts.hostBindingsFor([1_201, 2])!.map((binding) => binding.sessionId).sort()).toEqual(["h-1201", "h-2"]);
    } finally {
      hosts.close();
    }

    // One pid many sessions recorded: the rows read are bounded, and past the bound the answer is null.
    const crowded = join(dir, "crowded-hosts");
    mkdirSync(crowded);
    bind(crowded, Array.from({ length: HOST_BINDINGS_FOR_MAX + 1 }, (_, i) => [`c-${i}`, 4_242, 1_000] as [string, number, number]));
    const full = openHistorySessions(crowded)!;
    try {
      expect(full.hostBindingsFor([4_242])).toBeNull();
      expect(full.hostBindingsFor([4_243])).toEqual([]);
    } finally {
      full.close();
    }
    const writer = openLocalHistory(crowded);
    try {
      writer.prepare("DELETE FROM local_session_pid WHERE session_id = ?").run("c-0");
    } finally {
      writer.close();
    }
    const bounded = openHistorySessions(crowded)!;
    try {
      expect(bounded.hostBindingsFor([4_242])).toHaveLength(HOST_BINDINGS_FOR_MAX);
    } finally {
      bounded.close();
    }
  });

  test("reads every query of one call in one snapshot, so a binding moved between two of them is read once", () => {
    // 600 pids, two queries: the session's host moves from a pid in the second to one in the first after the first is read.
    const moved = join(dir, "moved-host");
    mkdirSync(moved);
    openLocalHistory(moved).close();
    recordLocalSessionPid({ sessionId: "moving", pid: 550, startedAtMs: 5_000, source: "hook" }, { directory: moved, nowMs: NOW, replaceExisting: true });
    const original = DatabaseSync.prototype.prepare;
    let queries = 0;
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = original.call(this, sql);
      if (!sql.includes("FROM local_session_pid WHERE pid IN")) return statement;
      queries += 1;
      if (queries !== 1) return statement;
      return {
        all: (...args: Parameters<typeof statement.all>) => {
          const rows = statement.all(...args);
          const writer = new DatabaseSync(localHistoryDatabasePath(moved));
          try {
            writer.prepare("UPDATE local_session_pid SET pid = ?, process_started_at_ms = ? WHERE session_id = ?").run(10, 6_000, "moving");
          } finally {
            writer.close();
          }
          return rows;
        },
      } as unknown as ReturnType<typeof original>;
    });
    const source = openHistorySessions(moved)!;
    try {
      expect(source.hostBindingsFor(Array.from({ length: 600 }, (_, i) => i + 2))).toEqual([{ sessionId: "moving", pid: 550, startedAtMs: 5_000 }]);
      expect(queries).toBe(2);
    } finally {
      spy.mockRestore();
      source.close();
    }
    // The move was made: a read after it finds the host at its new pid.
    const after = openHistorySessions(moved)!;
    try {
      expect(after.hostBindingsFor([10, 550])).toEqual([{ sessionId: "moving", pid: 10, startedAtMs: 6_000 }]);
    } finally {
      after.close();
    }
  });

  test("says once any read has failed, and keeps saying so", () => {
    const broken = join(dir, "broken");
    mkdirSync(broken);
    openLocalHistory(broken).close();
    appendLocalEvents([start("s", NOW - minutes(5))], broken, NOW);
    recordLocalSessionPid({ sessionId: "s", pid: 700, startedAtMs: NOW - minutes(6), source: "hook" }, { directory: broken, nowMs: NOW, replaceExisting: true });
    const rename = (from: string, to: string) => {
      const writer = openLocalHistory(broken);
      try {
        writer.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
      } finally {
        writer.close();
      }
    };
    rename("local_session", "local_session_aside");
    const source = openHistorySessions(broken)!;
    try {
      expect(source.readFailed()).toBe(false);
      expect(source.hostBindingsFor([700])).toEqual([{ sessionId: "s", pid: 700, startedAtMs: NOW - minutes(6) }]);
      expect(source.readFailed()).toBe(false);
      // The table is gone: an empty answer that is a failed read, which the reader says.
      expect(source.sessions(["s"])).toEqual(new Map());
      expect(source.readFailed()).toBe(true);
      expect(source.hostBindingsFor([700])).toHaveLength(1);
      expect(source.readFailed()).toBe(true);
    } finally {
      source.close();
    }
    rename("local_session_aside", "local_session");
    rename("local_session_pid", "local_session_pid_aside");
    const unbound = openHistorySessions(broken)!;
    try {
      expect(unbound.sessions(["s"]).has("s")).toBe(true);
      expect(unbound.readFailed()).toBe(false);
      expect(unbound.hostBindingsFor([700])).toBeNull();
      expect(unbound.readFailed()).toBe(true);
    } finally {
      unbound.close();
    }
    const unboundIds = openHistorySessions(broken)!;
    try {
      expect(unboundIds.readFailed()).toBe(false);
      expect(unboundIds.boundSessionIds(["s"])).toBeNull();
      expect(unboundIds.readFailed()).toBe(true);
    } finally {
      unboundIds.close();
    }
    // A read asked of a closed reader is not made, and that is a failed read too.
    const closed = openHistorySessions(dir)!;
    closed.close();
    expect(closed.readFailed()).toBe(false);
    expect(closed.sessions(["live"])).toEqual(new Map());
    expect(closed.readFailed()).toBe(true);
  });

  test("lists the heavy commands that ran in a window, once per run", () => {
    appendLocalEvents([command("run-2", NOW - minutes(20), NOW - minutes(2), null, "mc-run-2-done")], dir, NOW);
    const source = openHistorySessions(dir)!;
    try {
      const runs = source.commands(NOW - minutes(60), NOW);
      expect(runs.map((run) => [run.commandRunId, run.command, run.repoId, run.sessionId, run.startedAtMs, run.endedAtMs]).sort()).toEqual([
        ["run-1", "node:vitest", REPO, "live", NOW - minutes(50), NOW - minutes(40)],
        ["run-2", "node:vitest", REPO, null, NOW - minutes(20), NOW - minutes(2)],
      ]);
      expect(source.commands(NOW - minutes(10), NOW).map((run) => run.commandRunId)).toEqual(["run-2"]);
    } finally {
      source.close();
    }
  });

  test("finds a command behind more machine load rows than one read takes", () => {
    const busy = join(dir, "busy");
    mkdirSync(busy);
    openLocalHistory(busy).close();
    appendLocalEvents([command("run-behind", NOW - minutes(50), NOW - minutes(40), null)], busy, NOW);
    const writable = new DatabaseSync(localHistoryDatabasePath(busy));
    try {
      const insert = writable.prepare(
        `INSERT INTO local_event (event_id, session_id, kind, at, payload_json, captured_at)
         VALUES (?, 'machine:dev', 'machine.load', ?, '{}', ?)`,
      );
      writable.exec("BEGIN");
      for (let n = 0; n <= COMMAND_ROWS_MAX; n += 1) insert.run(`load-${n}`, iso(NOW - minutes(30) + n), iso(NOW));
      writable.exec("COMMIT");

      const prepared = vi.spyOn(DatabaseSync.prototype, "prepare");
      const source = openHistorySessions(busy)!;
      try {
        expect(source.commands(NOW - minutes(60), NOW).map((run) => run.commandRunId)).toEqual(["run-behind"]);
        const sql = prepared.mock.calls.map(([text]) => text).find((text) => text.includes("machine.command"))!;
        const plan = writable.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("", "", 1) as Array<{ detail: string }>;
        expect(plan.map((step) => step.detail).join("\n")).toContain("idx_local_event_machine_at");
      } finally {
        prepared.mockRestore();
        source.close();
      }
    } finally {
      writable.close();
    }
  });

  test("never writes the history file", () => {
    const path = localHistoryDatabasePath(dir);
    const before = digest(path);
    const source = openHistorySessions(dir)!;
    source.sessions(["live"]);
    source.recentSessions("claude-code", 0);
    source.hostBindingsFor([500]);
    source.boundSessionIds(["live", "ended"]);
    source.commands(0, NOW);
    source.close();
    expect(digest(path)).toBe(before);
  });

  test("is null for a missing history, another version, or a file that is not a database", () => {
    expect(openHistorySessions(join(dir, "nowhere"))).toBeNull();

    const older = join(dir, "older");
    mkdirSync(older);
    copyFileSync(localHistoryDatabasePath(dir), localHistoryDatabasePath(older));
    const writable = new DatabaseSync(localHistoryDatabasePath(older));
    writable.exec(`PRAGMA user_version = ${LOCAL_HISTORY_SCHEMA_VERSION - 1}`);
    writable.close();
    expect(openHistorySessions(older)).toBeNull();

    const junk = join(dir, "junk");
    mkdirSync(junk);
    writeFileSync(localHistoryDatabasePath(junk), "not a database at all, not even close".repeat(100));
    expect(openHistorySessions(junk)).toBeNull();
  });
});
