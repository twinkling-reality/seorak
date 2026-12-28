/*
 * Attribution and owner state (ADR 011 decision 3): how Seorak knows who
 * made a resource, strongest evidence first, and whether that session is
 * live, ended, or unknown. Pure functions over fixtures; the one listing read
 * is of a fake home in a fresh temp dir this file removes.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDLE_THRESHOLD_MS } from "@seorak/types";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  ATTRIBUTION_STRENGTH,
  commandSegments,
  correlatedCommand,
  lineageOwners,
  ownerState,
  preferOwner,
  processOwner,
  recordedSessions,
} from "../src/resources/attribution.ts";
import type { ProcessSnapshot } from "../src/resources/platform/types.ts";
import type { CommandWindow, SessionView } from "../src/resources/sessions.ts";
import { claudeProjectFolderName } from "../src/resources/tools/index.ts";

const NOW = Date.parse("2026-12-06T21:05:00.000Z");
const minutes = (n: number) => n * 60_000;

let base = "";
let home = "";

const session = (sessionId: string, lastEventAtMs: number, endedAtMs: number | null = null): SessionView => ({
  sessionId,
  agent: "claude-code",
  repoId: "r".repeat(64),
  lastEventAtMs,
  endedAtMs,
});

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-resources-attribution-")));
  home = join(base, "home");
  const worktree = join(home, "dev", "alpha", ".claude", "worktrees", "wt1");
  const folder = join(home, ".claude", "projects", claudeProjectFolderName(worktree));
  mkdirSync(join(folder, "subagents"), { recursive: true });
  writeFileSync(join(folder, "11111111-aaaa-4bbb-8ccc-000000000001.jsonl"), "");
  writeFileSync(join(folder, "11111111-aaaa-4bbb-8ccc-000000000002.jsonl"), "");
  writeFileSync(join(folder, "notes.txt"), "");
});

afterAll(() => {
  if (base !== "") rmSync(base, { recursive: true, force: true });
});

describe("ownerState", () => {
  const live = new Set(["host-alive"]);
  const bound = new Set(["host-alive", "host-gone"]);

  test("live when the host process is alive or an event is inside the idle threshold", () => {
    expect(ownerState("host-alive", session("host-alive", NOW - minutes(600)), { live, bound }, NOW, "unknown")).toBe("live");
    expect(ownerState("x", session("x", NOW - IDLE_THRESHOLD_MS + 1), { live, bound }, NOW, "unknown")).toBe("live");
    // An ended session whose host lives on (a /clear) is still live.
    expect(ownerState("host-alive", session("host-alive", NOW - minutes(60), NOW - minutes(30)), { live, bound }, NOW, "unknown")).toBe("live");
  });

  test("ended on a recorded end or a recorded host that is gone; unknown with no evidence either way", () => {
    expect(ownerState("e", session("e", NOW - minutes(60), NOW - minutes(30)), { live, bound }, NOW, "live")).toBe("ended");
    expect(ownerState("host-gone", session("host-gone", NOW - minutes(60)), { live, bound }, NOW, "live")).toBe("ended");
    expect(ownerState("quiet", session("quiet", NOW - minutes(60)), { live, bound }, NOW, "unknown")).toBe("unknown");
    expect(ownerState("missing", undefined, { live, bound }, NOW, "ended")).toBe("unknown");
    expect(ownerState(null, undefined, { live, bound }, NOW, "live")).toBe("unknown");
  });

  test("without a process snapshot, a live owner stays live until an event says otherwise", () => {
    expect(ownerState("a", session("a", NOW - minutes(60)), null, NOW, "live")).toBe("live");
    expect(ownerState("a", session("a", NOW - minutes(60), NOW - minutes(30)), null, NOW, "live")).toBe("live");
    expect(ownerState("a", session("a", NOW - minutes(60), NOW - minutes(30)), null, NOW, "unknown")).toBe("ended");
    expect(ownerState("a", session("a", NOW - 1_000), null, NOW, "ended")).toBe("live");
  });

  test("audit of R2 (266eaefa), L3: a running recorded host is live whatever the history holds for its session", () => {
    // The history may not hold the session yet, or may have met a stored time it cannot trust.
    for (const previous of ["live", "ended", "unknown"] as const) {
      expect(ownerState("host-alive", undefined, { live, bound }, NOW, previous)).toBe("live");
    }
    // A host recorded but gone, or none at all, says nothing without the session: still unknown.
    expect(ownerState("host-gone", undefined, { live, bound }, NOW, "live")).toBe("unknown");
    expect(ownerState("missing", undefined, { live, bound }, NOW, "live")).toBe("unknown");
    expect(ownerState("host-alive", undefined, null, NOW, "ended")).toBe("unknown");
    // No owner is never live, even with a host running under another session.
    expect(ownerState(null, undefined, { live, bound }, NOW, "live")).toBe("unknown");
  });
});

describe("preferOwner", () => {
  const owner = (attribution: keyof typeof ATTRIBUTION_STRENGTH, sessionId: string | null = null) => ({
    sessionId,
    agent: null,
    attribution,
    state: "unknown" as const,
    command: null,
  });

  test("ranks recorded, declared, lineage, correlated, pattern, none", () => {
    const order = Object.entries(ATTRIBUTION_STRENGTH).sort(([, a], [, b]) => b - a).map(([name]) => name);
    expect(order).toEqual(["recorded", "declared", "lineage", "correlated", "pattern", "none"]);
  });

  test("stronger or equal evidence replaces the owner; weaker never does", () => {
    expect(preferOwner(owner("pattern"), owner("lineage", "s1")).sessionId).toBe("s1");
    expect(preferOwner(owner("lineage", "s1"), owner("lineage", "s2")).sessionId).toBe("s2");
    expect(preferOwner(owner("recorded", "s1"), owner("lineage", "s2")).sessionId).toBe("s1");
    expect(preferOwner(owner("lineage", "s1"), owner("correlated", "s3"))).toMatchObject({ attribution: "lineage", sessionId: "s1" });
  });
});

describe("recordedSessions", () => {
  test("names the Claude Code sessions whose transcripts sit in the folder named for the path, from the listing alone", () => {
    const worktree = join(home, "dev", "alpha", ".claude", "worktrees", "wt1");
    expect(recordedSessions(home, worktree)).toEqual([
      "11111111-aaaa-4bbb-8ccc-000000000001",
      "11111111-aaaa-4bbb-8ccc-000000000002",
    ]);
    expect(recordedSessions(home, join(home, "dev", "beta"))).toEqual([]);
  });

  test("the transcript folder itself names its own sessions", () => {
    const worktree = join(home, "dev", "alpha", ".claude", "worktrees", "wt1");
    const folder = join(home, ".claude", "projects", claudeProjectFolderName(worktree));
    expect(recordedSessions(home, folder, { transcriptFolder: true })).toHaveLength(2);
  });
});

describe("correlatedCommand", () => {
  const run = (id: string, start: number, end: number | null, repoId: string | null = "r".repeat(64), sessionId: string | null = null): CommandWindow => ({
    commandRunId: id,
    command: "node:vitest",
    repoId,
    repoLabel: repoId === null ? null : "alpha",
    sessionId,
    agent: sessionId === null ? null : "claude-code",
    startedAtMs: start,
    endedAtMs: end,
  });

  test("names the one heavy command running when the item was born, and only one", () => {
    const segments = commandSegments(
      [
        run("a", NOW - minutes(60), NOW - minutes(40), "r".repeat(64), "s1"),
        run("b", NOW - minutes(50), NOW - minutes(30)),
        run("c", NOW - minutes(20), null),
        run("d", NOW - minutes(10), NOW - minutes(5), null),
      ],
      NOW,
    );
    expect(correlatedCommand(segments, NOW - minutes(55))?.commandRunId).toBe("a");
    expect(correlatedCommand(segments, NOW - minutes(45))).toBeNull(); // a and b both ran
    expect(correlatedCommand(segments, NOW - minutes(35))?.commandRunId).toBe("b");
    expect(correlatedCommand(segments, NOW - minutes(25))).toBeNull(); // nothing ran
    expect(correlatedCommand(segments, NOW - minutes(15))?.commandRunId).toBe("c"); // still running
    expect(correlatedCommand(segments, NOW - minutes(7))).toBeNull(); // c and a project-less d
    expect(correlatedCommand(segments, NOW - minutes(90))).toBeNull();
  });
});

describe("lineage", () => {
  const snapshot: ProcessSnapshot = {
    takenAtMs: NOW,
    processes: [
      { pid: 10, ppid: 1, uid: 501, startedAtMs: NOW - minutes(60), command: "claude", rssBytes: 1, shell: false, stdioMcpServer: false },
      { pid: 11, ppid: 10, uid: 501, startedAtMs: NOW - minutes(50), command: "zsh", rssBytes: 1, shell: true, stdioMcpServer: false },
      { pid: 12, ppid: 11, uid: 501, startedAtMs: NOW - minutes(40), command: "node:vite", rssBytes: 1, shell: false, stdioMcpServer: false },
      { pid: 20, ppid: 1, uid: 501, startedAtMs: NOW - minutes(30), command: "node", rssBytes: 1, shell: false, stdioMcpServer: false },
    ],
    cwd: new Map([
      [10, "/w/alpha/.claude/worktrees/wt1"],
      [12, "/tmp/T/live-git-1/sub"],
      [20, "/tmp/T/other"],
    ]),
    text: new Map(),
    open: new Map([[12, ["/w/alpha/node_modules/.vite/deps/x.js"]]]),
  };
  const hosts = new Map([[10, "s1"]]);

  test("a process under a live session host is that session's", () => {
    expect(processOwner(snapshot, 12, hosts)).toBe("s1");
    expect(processOwner(snapshot, 10, hosts)).toBe("s1");
    expect(processOwner(snapshot, 20, hosts)).toBeNull();
  });

  test("a path row holding a session-tree process's working directory or open file is that session's", () => {
    const paths = new Map([
      ["/w/alpha/.claude/worktrees/wt1", "rsc_wt"],
      ["/tmp/T/live-git-1", "rsc_tmp"],
      ["/tmp/T/other", "rsc_other"],
      ["/w/alpha/node_modules", "rsc_deps"],
    ]);
    expect(Object.fromEntries(lineageOwners(snapshot, hosts, paths))).toEqual({ rsc_wt: "s1", rsc_tmp: "s1", rsc_deps: "s1" });
  });
});
