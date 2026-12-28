/*
 * Owner liveness at run time (ADR 011 decision 8c, item 4; U5b1): whether a
 * session that owns an item, or that Claude Code recorded working at or below
 * it, is live now. Read from the history database and the process table, and
 * from the names and times (never the contents) of `~/.claude/projects`.
 * Everything is built in a sandbox this file removes, the history with the
 * collector's own writer.
 */
import { chmodSync, lutimesSync, mkdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { IDLE_THRESHOLD_MS, type SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_PROJECT_NAME_KEPT,
  OWNER_DEPTH_MAX,
  OWNER_ENTRIES_MAX,
  OWNER_FOLDERS_MAX,
  OWNER_IDS_MAX,
  hostLiveness,
  ownerCandidates,
  ownerVerdict,
  readProjectNames,
} from "../src/actions/owner.ts";
import { recordLocalSessionPid } from "../src/local-machine-store.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { createPrivacyGuard } from "../src/resources/privacy.ts";
import { openHistorySessions, type HistorySessions, type SessionView } from "../src/resources/sessions.ts";
import { claudeProjectFolderName } from "../src/resources/tools/agents.ts";
import type { ProcessRecord } from "../src/resources/platform/types.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";

/**
 * Runs once, right after an lstat of `path` answers: a test stages a folder
 * changing between owner.ts's lstat of it and its listing. Every other read
 * is the real one.
 */
const afterLstat = vi.hoisted(() => ({ path: null as string | null, run: null as (() => void) | null }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const lstatSync = ((path: string, options?: never) => {
    const stats = actual.lstatSync(path, options);
    if (afterLstat.run !== null && path === afterLstat.path) {
      const run = afterLstat.run;
      afterLstat.run = null;
      run();
    }
    return stats;
  }) as typeof actual.lstatSync;
  return { ...actual, lstatSync, default: { ...actual, lstatSync } };
});

const NOW = Date.parse("2026-12-08T12:00:00.000Z");
/** Long past the idle threshold: a transcript nothing has written to for an hour. */
const IDLE = NOW - 60 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  afterLstat.run = null;
});
afterEach(() => {
  sb.restore();
});

const guard = () => createPrivacyGuard({ platform: process.platform, home: sb.home });
const projects = () => join(sb.home, ".claude", "projects");
const projectFolder = (path: string) => join(projects(), claudeProjectFolderName(path));

/** A file under `~/.claude/projects`, last written at `mtimeMs`. */
function written(file: string, mtimeMs = IDLE): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

/** A Claude Code project folder for `path`, holding transcripts named `ids`, each last written at `mtimeMs`. */
function recorded(path: string, ids: string[], mtimeMs = IDLE): void {
  mkdirSync(projectFolder(path), { recursive: true });
  for (const id of ids) written(join(projectFolder(path), `${id}.jsonl`), mtimeMs);
}

function start(sessionId: string, atMs: number, agent = "claude-code"): SessionEvent {
  return {
    kind: "session.start",
    eventId: `${sessionId}-start`,
    sessionId,
    at: iso(atMs),
    repoId: "a".repeat(64),
    repoLabel: "alpha",
    agent,
    agentVersion: "1.0.0",
  } as SessionEvent;
}
function end(sessionId: string, atMs: number): SessionEvent {
  return { kind: "session.end", eventId: `${sessionId}-end`, sessionId, at: iso(atMs), reason: "clear" } as SessionEvent;
}

/** A history with an active session, an idle one, an ended one whose host still runs, and one whose pid was reused. */
function history(): void {
  openLocalHistory(sb.seorak).close();
  appendLocalEvents(
    [
      start("active", NOW - 5_000),
      start("idle", NOW - 60 * 60_000),
      start("ended-running", NOW - 60 * 60_000),
      end("ended-running", NOW - 30 * 60_000),
      start("reused", NOW - 60 * 60_000),
    ],
    sb.seorak,
    NOW,
  );
  recordLocalSessionPid({ sessionId: "ended-running", pid: 700, startedAtMs: NOW - 61 * 60_000, source: "hook" }, { directory: sb.seorak, nowMs: NOW, replaceExisting: true });
  recordLocalSessionPid({ sessionId: "reused", pid: 800, startedAtMs: NOW - 61 * 60_000, source: "hook" }, { directory: sb.seorak, nowMs: NOW, replaceExisting: true });
}

function row(pid: number, startedAtMs: number): ProcessRecord {
  return { pid, ppid: 1, uid: 0, startedAtMs, command: "x", rssBytes: 0, shell: false, stdioMcpServer: false };
}

describe("readProjectNames", () => {
  it("lists the project folder names, empty when there are none", () => {
    expect(readProjectNames(sb.home, guard())).toEqual([]);
    recorded("/a/b", ["s1"]);
    recorded("/a/c", []);
    expect(readProjectNames(sb.home, guard())?.sort()).toEqual(["-a-b", "-a-c"]);
  });

  it("answers null when the folder cannot be listed", () => {
    mkdirSync(projects(), { recursive: true });
    chmodSync(projects(), 0o000);
    expect(readProjectNames(sb.home, guard())).toBeNull();
    chmodSync(projects(), 0o700);
  });

  it("answers null when the privacy guard refuses the folder", () => {
    mkdirSync(projects(), { recursive: true });
    const refusing = { ...guard(), isProtected: () => true };
    expect(readProjectNames(sb.home, refusing)).toBeNull();
  });
});

describe("ownerCandidates", () => {
  const item = "/work/app/node_modules";
  const candidates = (path = item, names = readProjectNames(sb.home, guard())!) => ownerCandidates(path, sb.home, names, NOW);

  it("names the sessions recorded for the path, for anything below it, and for any name that starts as its does", () => {
    recorded(item, ["at-item"]);
    recorded(`${item}/pkg`, ["below"]);
    recorded("/work/app", ["above"]);
    recorded("/work/other/node_modules", ["elsewhere"]);
    // No separator is asked for after the item's name, so a longer name beside it counts too: toward leaving the item.
    recorded("/work/app/node_modules2", ["beside"]);
    // Not a session id: ignored.
    written(join(projectFolder(item), "notes.txt"));
    written(join(projectFolder(item), "-not-an-id.jsonl"));
    expect(candidates()).toEqual({ ids: ["at-item", "below", "beside"], fresh: false });
  });

  it("names the sessions in order, whatever order their folders are read in", () => {
    // The item's own folder is read first and holds the later name.
    recorded(item, ["zz-late"]);
    recorded(`${item}/pkg`, ["aa-early", "mm-middle"]);
    expect(candidates()).toEqual({ ids: ["aa-early", "mm-middle", "zz-late"], fresh: false });
  });

  it("matches a folder name whatever its case", () => {
    recorded("/WORK/App/Node_Modules/pkg", ["shouted"]);
    expect(candidates()).toEqual({ ids: ["shouted"], fresh: false });
    expect(candidates("/WORK/APP/NODE_MODULES")).toEqual({ ids: ["shouted"], fresh: false });
  });

  it("finds a session through the lossy folder name, erring toward a match", () => {
    // `.` and `_` encode like `/`, so a folder for `/work/app/node.modules` matches `/work/app/node_modules`.
    recorded("/work/app/node.modules", ["lookalike"]);
    expect(candidates()).toEqual({ ids: ["lookalike"], fresh: false });
  });

  it("calls a transcript fresh when it was written within the idle threshold, or after now", () => {
    recorded(item, ["s"], NOW - IDLE_THRESHOLD_MS);
    expect(candidates()).toEqual({ ids: ["s"], fresh: false });
    recorded(item, ["s"], NOW - IDLE_THRESHOLD_MS + 1_000);
    expect(candidates()).toEqual({ ids: ["s"], fresh: true });
    recorded(item, ["s"], NOW + 60_000);
    expect(candidates()).toEqual({ ids: ["s"], fresh: true });
  });

  it("reads a transcript's time without opening it, whatever its name before .jsonl", () => {
    const file = written(join(projectFolder(item), "-not-an-id.jsonl"), NOW - 1_000);
    chmodSync(file, 0o000);
    expect(candidates()).toEqual({ ids: [], fresh: true });
  });

  it("finds a fresh transcript down to the depth a subagent's sits at, and no deeper", () => {
    expect(OWNER_DEPTH_MAX).toBe(3);
    recorded(item, ["main"]);
    written(join(projectFolder(item), "main", "subagents", "deep", "agent-b.jsonl"), NOW - 1_000);
    expect(candidates()).toEqual({ ids: ["main"], fresh: false });
    written(join(projectFolder(item), "main", "subagents", "agent-a.jsonl"), NOW - 1_000);
    // Only a transcript directly in a project folder names a session.
    expect(candidates()).toEqual({ ids: ["main"], fresh: true });
  });

  it("counts only .jsonl files: not a fresh file of another name, a fresh folder, or anything behind a link to a folder", () => {
    recorded(item, ["main"]);
    written(join(projectFolder(item), "notes.txt"), NOW - 1_000);
    const elsewhere = written(join(sb.home, "elsewhere", "linked.jsonl"), NOW - 1_000);
    symlinkSync(dirname(elsewhere), join(projectFolder(item), "link"));
    mkdirSync(join(projectFolder(item), "folder.jsonl"));
    utimesSync(join(projectFolder(item), "folder.jsonl"), new Date(NOW - 1_000), new Date(NOW - 1_000));
    expect(candidates()).toEqual({ ids: ["main"], fresh: false });
  });

  it("reads a link named .jsonl by its own time, never its target's, and names its session", () => {
    recorded(item, ["main"]);
    const target = written(join(sb.home, "elsewhere", "target.jsonl"), NOW - 1_000);
    const link = join(projectFolder(item), "linked.jsonl");
    symlinkSync(target, link);
    lutimesSync(link, new Date(IDLE), new Date(IDLE));
    expect(candidates()).toEqual({ ids: ["linked", "main"], fresh: false });
    lutimesSync(link, new Date(NOW - 1_000), new Date(NOW - 1_000));
    utimesSync(target, new Date(IDLE), new Date(IDLE));
    expect(candidates()).toEqual({ ids: ["linked", "main"], fresh: true });
  });

  it("answers null for a matching project folder that is a link, and lists nothing through it", () => {
    const moved = join(sb.home, "Documents", "moved");
    written(join(moved, "moved.jsonl"), NOW - 1_000);
    mkdirSync(projects(), { recursive: true });
    symlinkSync(moved, projectFolder(item));
    expect(candidates()).toBeNull();
    // A link that does not match is not looked at.
    expect(candidates("/work/other")).toEqual({ ids: [], fresh: false });
  });

  it("answers null when a folder vanishes, or turns into a file, between its lstat and its listing", () => {
    recorded(item, ["main"]);
    const subagents = join(projectFolder(item), "main", "subagents");
    written(join(subagents, "agent-a.jsonl"));
    const names = readProjectNames(sb.home, guard())!;
    expect(candidates(item, names)).toEqual({ ids: ["main"], fresh: false });
    const aside = join(sb.root, "aside");
    afterLstat.path = subagents;
    afterLstat.run = () => renameSync(subagents, aside);
    expect(candidates(item, names)).toBeNull();
    renameSync(aside, subagents);
    afterLstat.run = () => {
      renameSync(subagents, aside);
      writeFileSync(subagents, "");
    };
    expect(candidates(item, names)).toBeNull();
  });

  it("answers null when a matching folder cannot be looked at", () => {
    recorded(item, ["at-item"]);
    const names = readProjectNames(sb.home, guard())!;
    // Listed, never searched: the names are known and no lstat of them answers.
    chmodSync(projects(), 0o400);
    expect(candidates(item, names)).toBeNull();
    chmodSync(projects(), 0o700);
    expect(candidates(item, names)).toEqual({ ids: ["at-item"], fresh: false });
  });

  describe("an item whose folder name Claude Code shortens", () => {
    /** The name Claude Code 2.1.300 gives `path`: whole up to 200 characters, else the first 200, a dash and a base-36 hash (any here: it is never compared). */
    const claudeName = (path: string) => {
      const encoded = claudeProjectFolderName(path);
      return encoded.length <= 200 ? encoded : `${encoded.slice(0, 200)}-1k9z3qx`;
    };
    const transcript = (path: string, id: string, mtimeMs = IDLE) => written(join(projects(), claudeName(path), `${id}.jsonl`), mtimeMs);
    /** A path whose encoding is `length` characters, ending in `node_modules`. */
    const long = (length: number, letter = "a") => `/work/${letter.repeat(length - "/work//node_modules".length)}/node_modules`;

    it("finds a session at a long item, and one below it, through the shortened name", () => {
      expect(CLAUDE_PROJECT_NAME_KEPT).toBe(200);
      const item = long(215);
      expect(claudeProjectFolderName(item)).toHaveLength(215);
      transcript(item, "at-item", NOW - 1_000);
      transcript(`${item}/pkg`, "below");
      expect(candidates(item)).toEqual({ ids: ["at-item", "below"], fresh: true });
    });

    it("does not match a long item whose first 200 characters differ", () => {
      const item = long(215);
      // The same length and the same end, one letter different at character 150.
      const other = `${item.slice(0, 149)}b${item.slice(150)}`;
      transcript(other, "elsewhere", NOW - 1_000);
      expect(candidates(item)).toEqual({ ids: [], fresh: false });
      // A name that keeps the first 199 characters and differs at the 200th is another folder.
      written(join(projects(), `${claudeProjectFolderName(item).slice(0, 199)}b-1k9z3qx`, "near.jsonl"));
      expect(candidates(item)).toEqual({ ids: [], fresh: false });
    });

    it("asks only the first 200 characters of a long item, and all of a short one", () => {
      const item = long(215);
      // Character 201 of the item's encoding is a letter, and Claude Code's name has its dash there.
      expect(claudeProjectFolderName(item)[200]).toBe("a");
      transcript(item, "at-item");
      expect(candidates(item)).toEqual({ ids: ["at-item"], fresh: false });
      const short = long(200);
      transcript(short, "short");
      // Neither is the other's: they differ within the first 200 characters.
      expect(candidates(short)).toEqual({ ids: ["short"], fresh: false });
      expect(candidates(item)).toEqual({ ids: ["at-item"], fresh: false });
      // A name that stops one character short of a 200-character item is not its folder.
      written(join(projects(), claudeProjectFolderName(short).slice(0, 199), "cut.jsonl"));
      expect(candidates(short)?.ids).not.toContain("cut");
    });

    it("matches a name written in either normal form, whichever form the item is given in", () => {
      const composed = "/work/caf\u00e9/node_modules";
      const decomposed = composed.normalize("NFD");
      expect(claudeProjectFolderName(composed)).not.toBe(claudeProjectFolderName(decomposed));
      recorded(`${decomposed}/pkg`, ["from-nfd"]);
      expect(candidates(composed)).toEqual({ ids: ["from-nfd"], fresh: false });
      recorded(composed, ["from-nfc"]);
      expect(candidates(decomposed)).toEqual({ ids: ["from-nfc", "from-nfd"], fresh: false });
      // And past 200 characters.
      const longComposed = `/work/caf\u00e9${"a".repeat(220)}/node_modules`;
      transcript(longComposed.normalize("NFD"), "long-nfd");
      expect(candidates(longComposed)?.ids).toContain("long-nfd");
    });

    it("matches a name encoded from the path as given, when its names mix the normal forms", () => {
      // One name composed and one decomposed: as given, in NFC and in NFD, the encodings all differ.
      const mixed = "/work/caf\u00e9/cafe\u0301/node_modules";
      expect(new Set([mixed, mixed.normalize("NFC"), mixed.normalize("NFD")].map(claudeProjectFolderName)).size).toBe(3);
      recorded(mixed, ["as-given"]);
      expect(candidates(mixed)).toEqual({ ids: ["as-given"], fresh: false });
      // The same past 200 characters.
      const long = `${mixed}/${"a".repeat(220)}`;
      transcript(long, "long-as-given");
      expect(candidates(long)?.ids).toContain("long-as-given");
    });
  });

  it("answers null past its folder bound or its id bound", () => {
    const names = Array.from({ length: OWNER_FOLDERS_MAX + 1 }, (_, i) => `${claudeProjectFolderName(item)}-${i}`);
    expect(candidates(item, names)).toBeNull();
    expect(candidates(item, names.slice(0, OWNER_FOLDERS_MAX))).toEqual({ ids: [], fresh: false });
    recorded(item, Array.from({ length: OWNER_IDS_MAX }, (_, i) => `s${i}`));
    expect(candidates(item, [claudeProjectFolderName(item)])?.ids).toHaveLength(OWNER_IDS_MAX);
    recorded(item, [`s${OWNER_IDS_MAX}`]);
    expect(candidates(item, [claudeProjectFolderName(item)])).toBeNull();
  });

  it("answers null past its entry bound, counted across every matching folder and depth", () => {
    expect(OWNER_ENTRIES_MAX).toBe(16_384);
    recorded(item, ["main"]);
    // Eight entries: the transcript, then in another project folder a folder, a folder in it, and five files in that.
    const below = join(projectFolder(`${item}/pkg`), "a", "b");
    mkdirSync(below, { recursive: true });
    for (let i = 0; i < 5; i += 1) writeFileSync(join(below, `f${i}`), "");
    const bounded = (entriesMax: number) => ownerCandidates(item, sb.home, readProjectNames(sb.home, guard())!, NOW, entriesMax);
    expect(bounded(8)).toEqual({ ids: ["main"], fresh: false });
    expect(bounded(7)).toBeNull();
    // The bound every caller gets is the named one.
    expect(candidates()).toEqual(bounded(OWNER_ENTRIES_MAX));
    writeFileSync(join(below, "one-more"), "");
    expect(bounded(8)).toBeNull();
    expect(bounded(9)).toEqual({ ids: ["main"], fresh: false });
  });

  it("answers null when a matching folder, or one inside it, cannot be listed, and skips one that is gone or a file", () => {
    recorded(item, ["at-item"]);
    written(join(projects(), `${claudeProjectFolderName(item)}-file`));
    const names = [...readProjectNames(sb.home, guard())!, `${claudeProjectFolderName(item)}-gone`];
    expect(candidates(item, names)).toEqual({ ids: ["at-item"], fresh: false });
    const inner = join(projectFolder(item), "at-item", "subagents");
    mkdirSync(inner, { recursive: true });
    chmodSync(inner, 0o000);
    expect(candidates(item, names)).toBeNull();
    chmodSync(inner, 0o700);
    expect(candidates(item, names)).toEqual({ ids: ["at-item"], fresh: false });
    chmodSync(projectFolder(item), 0o000);
    expect(candidates(item, names)).toBeNull();
    chmodSync(projectFolder(item), 0o700);
  });

  it("answers null when an entry can be listed and not read", () => {
    recorded(item, ["at-item"]);
    // Listed, never searched: the names come back and no lstat of them does.
    chmodSync(projectFolder(item), 0o400);
    expect(candidates()).toBeNull();
    chmodSync(projectFolder(item), 0o700);
    expect(candidates()).toEqual({ ids: ["at-item"], fresh: false });
  });

  it("holds every caller to the named entry bound", () => {
    recorded(item, ["main"]);
    const below = join(projectFolder(`${item}/pkg`), "a", "b");
    mkdirSync(below, { recursive: true });
    // With the transcript and the two folders, exactly the bound.
    for (let i = 0; i < OWNER_ENTRIES_MAX - 3; i += 1) writeFileSync(join(below, `f${i}`), "");
    expect(candidates()).toEqual({ ids: ["main"], fresh: false });
    writeFileSync(join(below, "one-more"), "");
    expect(candidates()).toBeNull();
  });
});

describe("hostLiveness", () => {
  it("is live for a recorded host running with the same start time, bound for any recorded host", () => {
    const bindings = [
      { sessionId: "a", pid: 700, startedAtMs: 1_000 },
      { sessionId: "b", pid: 800, startedAtMs: 1_000 },
    ];
    const hosts = hostLiveness([row(700, 1_000), row(800, 9_000_000)], bindings)!;
    expect([...hosts.live]).toEqual(["a"]);
    expect([...hosts.bound].sort()).toEqual(["a", "b"]);
    expect(hostLiveness(null, bindings)).toBeNull();
  });
});

describe("ownerVerdict", () => {
  const item = "/work/app/node_modules";
  const verdict = (owner: { sessionId: string | null; state: "live" | "ended" | "unknown" }, table: ProcessRecord[] | null, withHistory = true) => {
    const source = withHistory ? openHistorySessions(sb.seorak) : null;
    try {
      const bound = table === null || source === null ? [] : source.hostBindingsFor(table.map((entry) => entry.pid));
      return ownerVerdict(item, owner, {
        home: sb.home,
        projectNames: readProjectNames(sb.home, guard()),
        history: source,
        hosts: bound === null ? null : hostLiveness(table, bound),
        nowMs: NOW,
      }, null);
    } finally {
      source?.close();
    }
  };
  const none = { sessionId: null, state: "unknown" as const };

  it("cannot rule anything out when the agent is omitted, as against null for data no agent-wide session holds", () => {
    history();
    const facts = () => ({ home: sb.home, projectNames: readProjectNames(sb.home, guard()), history: openHistorySessions(sb.seorak), hosts: hostLiveness([], []), nowMs: NOW });
    const close = (given: ReturnType<typeof facts>) => given.history?.close();
    const omitted = facts();
    try {
      expect((ownerVerdict as (...args: unknown[]) => unknown)(item, none, omitted)).toBe("in_use_unknown");
      expect((ownerVerdict as (...args: unknown[]) => unknown)(item, none, omitted, undefined)).toBe("in_use_unknown");
      expect(ownerVerdict(item, none, omitted, null)).toBeNull();
    } finally {
      close(omitted);
    }
  });

  it("counts every live session of the item's agent when the item names none of its sessions", () => {
    history();
    appendLocalEvents([start("codex-now", NOW - 5_000, "codex"), start("open-idle", NOW - 60 * 60_000, "opencode"), start("open-hosted", NOW - 60 * 60_000, "opencode")], sb.seorak, NOW);
    recordLocalSessionPid({ sessionId: "open-hosted", pid: 900, startedAtMs: NOW - 61 * 60_000, source: "hook" }, { directory: sb.seorak, nowMs: NOW, replaceExisting: true });
    const sessions = join(sb.home, ".codex", "sessions");
    const as = (agent: string | null, table: ProcessRecord[] | null, withHistory = true) => {
      const source = withHistory ? openHistorySessions(sb.seorak) : null;
      try {
        const bound = table === null || source === null ? [] : source.hostBindingsFor(table.map((entry) => entry.pid));
        return ownerVerdict(sessions, none, { home: sb.home, projectNames: readProjectNames(sb.home, guard()), history: source, hosts: bound === null ? null : hostLiveness(table, bound), nowMs: NOW }, agent);
      } finally {
        source?.close();
      }
    };
    // A session of the agent with an event within the idle threshold.
    expect(as("codex", [])).toBe("owner_live");
    // Idle for an hour: live only while its recorded host runs.
    expect(as("opencode", [])).toBeNull();
    expect(as("opencode", [row(900, NOW - 61 * 60_000)])).toBe("owner_live");
    // Another agent's live sessions do not count: Claude Code's "active" and "ended-running" are live here.
    expect(as("cursor", [row(700, NOW - 61 * 60_000)])).toBeNull();
    // With no agent to ask for, only the recorded owner and Claude Code's names count.
    expect(as(null, [row(900, NOW - 61 * 60_000)])).toBeNull();
    // Nothing can be ruled out without the history or the process table.
    expect(as("opencode", [], false)).toBe("in_use_unknown");
    expect(as("opencode", null)).toBe("in_use_unknown");
    // A history that fails to answer for a running host's session, or for the recent ones, cannot rule it out.
    const view = (agent: string) => ({ sessionId: "hosted", agent, repoId: "r", lastEventAtMs: NOW - 60 * 60_000, endedAtMs: null });
    const faked = (recent: ReturnType<HistorySessions["recentSessions"]>, views: Map<string, SessionView>) =>
      ownerVerdict(
        sessions,
        none,
        { home: sb.home, projectNames: [], history: { recentSessions: () => recent, sessions: () => views, readFailed: () => false }, hosts: { live: new Set(["hosted"]), bound: new Set(["hosted"]) }, nowMs: NOW },
        "codex",
      );
    expect(faked([], new Map())).toBe("in_use_unknown");
    expect(faked(null, new Map([["hosted", view("claude-code")]]))).toBe("in_use_unknown");
    expect(faked([], new Map([["hosted", view("codex")]]))).toBe("owner_live");
    expect(faked([], new Map([["hosted", view("claude-code")]]))).toBeNull();
  });

  it("counts every session whose transcript a Claude Code project folder holds, when that folder is the item", () => {
    history();
    const at = (path: string, owner: { sessionId: string | null; state: "live" | "ended" | "unknown" }, table: ProcessRecord[] | null, withHistory = true) => {
      const source = withHistory ? openHistorySessions(sb.seorak) : null;
      try {
        const bound = table === null || source === null ? [] : source.hostBindingsFor(table.map((entry) => entry.pid));
        return ownerVerdict(path, owner, {
          home: sb.home,
          projectNames: readProjectNames(sb.home, guard()),
          history: source,
          hosts: bound === null ? null : hostLiveness(table, bound),
          nowMs: NOW,
        }, null);
      } finally {
        source?.close();
      }
    };
    const folder = join(projects(), "-Users-dev-app-x");
    mkdirSync(join(folder, "memory"), { recursive: true });
    written(join(folder, "notes.txt"));
    // Nothing in it names a session: nothing to look up, with or without a history.
    expect(at(folder, none, [])).toBeNull();
    expect(at(folder, none, [], false)).toBeNull();
    written(join(folder, "idle.jsonl"));
    expect(at(folder, none, [])).toBeNull();
    // A session the history cannot be read for.
    expect(at(folder, none, [], false)).toBe("in_use_unknown");
    // A session whose host still runs, idle for an hour and recorded ended, that is not the row's owner.
    written(join(folder, "ended-running.jsonl"));
    expect(at(folder, { sessionId: "idle", state: "ended" }, [row(700, NOW - 61 * 60_000)])).toBe("owner_live");
    expect(at(folder, { sessionId: "idle", state: "ended" }, [])).toBeNull();
    // A session acting now.
    written(join(folder, "active.jsonl"));
    expect(at(folder, none, [])).toBe("owner_live");
    // Only where the item is a project folder itself: the same names elsewhere name no session.
    const elsewhere = join(sb.home, "dev", "x");
    written(join(elsewhere, "active.jsonl"));
    expect(at(elsewhere, none, [])).toBeNull();
    expect(at(join(folder, "memory"), none, [])).toBeNull();
    // A project folder that cannot be listed.
    chmodSync(folder, 0o000);
    expect(at(folder, none, [])).toBe("in_use_unknown");
    chmodSync(folder, 0o700);
  });

  it("passes an item no session owns or worked in", () => {
    history();
    expect(verdict(none, [])).toBeNull();
    expect(verdict(none, [], false)).toBeNull();
  });

  it("refuses an item its recorded owner is acting in now", () => {
    history();
    expect(verdict({ sessionId: "active", state: "unknown" }, [])).toBe("owner_live");
    expect(verdict({ sessionId: "idle", state: "unknown" }, [])).toBeNull();
  });

  it("refuses an item a session Claude Code recorded working in, or below, is acting in now", () => {
    history();
    recorded(`${item}/pkg`, ["active"]);
    expect(verdict(none, [])).toBe("owner_live");
  });

  it("refuses an item whose transcript was just written by a session the history never recorded", () => {
    history();
    recorded(`${item}/pkg`, ["never-recorded"]);
    expect(verdict(none, [])).toBeNull();
    recorded(`${item}/pkg`, ["never-recorded"], NOW - 1_000);
    expect(verdict(none, [])).toBe("owner_live");
    // The history is not needed to see it.
    expect(verdict(none, [], false)).toBe("owner_live");
  });

  it("refuses an item while a subagent's transcript is being written, the session's own long idle", () => {
    history();
    recorded(item, ["idle"]);
    expect(verdict(none, [])).toBeNull();
    written(join(projectFolder(item), "idle", "subagents", "agent-a.jsonl"), NOW - 1_000);
    expect(verdict(none, [])).toBe("owner_live");
  });

  it("refuses while an ended session's host still runs, and not once its pid is another process", () => {
    history();
    recorded(item, ["ended-running"]);
    expect(verdict(none, [row(700, NOW - 61 * 60_000)])).toBe("owner_live");
    expect(verdict(none, [row(700, NOW - 5 * 60_000)])).toBeNull();
    recorded(item, ["reused"]);
    expect(verdict(none, [row(800, NOW - 5 * 60_000)])).toBeNull();
  });

  it("cannot rule anything out once a read of the history has failed, and counts a candidate live while its recorded host runs, whatever the history holds for it", () => {
    const folder = join(projects(), "-Users-dev-app-y");
    written(join(folder, "s-idle.jsonl"));
    const idle = { sessionId: "s-idle", agent: "claude-code", repoId: "r", lastEventAtMs: IDLE, endedAtMs: null };
    const at = (views: Map<string, SessionView>, readFailed: unknown, live: string[] = []) =>
      ownerVerdict(
        folder,
        none,
        {
          home: sb.home,
          projectNames: readProjectNames(sb.home, guard()),
          history: { recentSessions: () => [], sessions: () => views, readFailed } as unknown as Pick<HistorySessions, "sessions" | "recentSessions" | "readFailed">,
          hosts: { live: new Set(live), bound: new Set(live) },
          nowMs: NOW,
        },
        null,
      );
    // An idle session the history answers for, with no host running: nothing holds the folder.
    expect(at(new Map([["s-idle", idle]]), () => false)).toBeNull();
    // The same empty answer, from a read that failed, or from a reader that cannot say whether one did.
    expect(at(new Map(), () => true)).toBe("in_use_unknown");
    expect(at(new Map([["s-idle", idle]]), () => true)).toBe("in_use_unknown");
    expect(at(new Map([["s-idle", idle]]), undefined)).toBe("in_use_unknown");
    expect(at(new Map([["s-idle", idle]]), () => "no")).toBe("in_use_unknown");
    // A host recorded for the session runs: live, though the history holds no session by that id.
    expect(at(new Map(), () => false, ["s-idle"])).toBe("owner_live");
    expect(at(new Map(), () => false, ["s-other"])).toBeNull();
  });

  it("reads nothing else when there is no process table", () => {
    const read = (what: string) => () => {
      throw new Error(`${what} read without a process table`);
    };
    const names = new Proxy([] as string[], { get: read("the project names") });
    const history = { sessions: read("the history"), recentSessions: read("the agent's recent sessions"), readFailed: read("whether a read failed") };
    for (const owner of [none, { sessionId: "active", state: "live" as const }]) {
      for (const agent of [null, "codex"]) {
        expect(ownerVerdict(item, owner, { home: sb.home, projectNames: names, history, hosts: null, nowMs: NOW }, agent)).toBe("in_use_unknown");
      }
    }
  });

  it("cannot rule out a live owner with no process table, whoever owns the item and whatever the history says", () => {
    history();
    expect(verdict(none, null)).toBe("in_use_unknown");
    expect(verdict({ sessionId: "idle", state: "live" }, null)).toBe("in_use_unknown");
    expect(verdict({ sessionId: "idle", state: "ended" }, null)).toBe("in_use_unknown");
    expect(verdict({ sessionId: "active", state: "unknown" }, null)).toBe("in_use_unknown");
    expect(verdict(none, null, false)).toBe("in_use_unknown");
    // With a table, the owner's recorded state is not what decides: the history and the hosts are.
    expect(verdict({ sessionId: "idle", state: "live" }, [])).toBeNull();
  });

  it("cannot rule out a live owner without the history, or past its bounds", () => {
    expect(verdict({ sessionId: "anyone", state: "unknown" }, [], false)).toBe("in_use_unknown");
    recorded(item, ["someone"]);
    expect(verdict(none, [], false)).toBe("in_use_unknown");
    history();
    recorded(item, Array.from({ length: OWNER_IDS_MAX + 1 }, (_, i) => `s${i}`));
    expect(verdict(none, [])).toBe("in_use_unknown");
  });

  it("cannot rule out a live owner when the project folders cannot be listed", () => {
    history();
    mkdirSync(projects(), { recursive: true });
    chmodSync(projects(), 0o000);
    expect(verdict(none, [])).toBe("in_use_unknown");
    chmodSync(projects(), 0o700);
  });
});
