/**
 * The live board keeps a session that waits for the developer until it is answered,
 * it ends, or WAITING_ABANDONED_THRESHOLD_MS have passed since its last event.
 * Whatever counts work closes it with every other silent session, after
 * ABANDONED_THRESHOLD_MS. The hosted worker holds the same rules in its own
 * live-board-waiting.test.ts.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_THRESHOLDS,
  type SessionEvent,
  type SettingsDocument,
} from "@seorak/types";
import { run } from "../src/cli.ts";
import { buildCliFleet, formatFleetLines } from "../src/cli-tools/fleet.ts";
import { answerLocalChat } from "../src/local-chat.ts";
import { listLocalProjectNames } from "../src/local-chat/project-names.ts";
import { repoIdentity } from "../src/git.ts";
import {
  authorizeLocalIntegrationCredential,
  createLocalIntegrationCredential,
} from "../src/local-integration-store.ts";
import { detectActiveContention } from "../src/integrity/contention.ts";
import { sweepLocalInterventions } from "../src/local-intervention.ts";
import { queryLocalPrivatePreflight } from "../src/local-private-queries.ts";
import {
  buildLocalDeveloperModel,
  buildLocalLive,
  buildLocalOverview,
  buildLocalSessionPage,
  buildLocalSessionSummary,
  LocalLiveMaterializationTooLargeError,
} from "../src/local-projection.ts";
import { cmdPreflight } from "../src/cli-tools/preflight.ts";
import { buildCliPreflight } from "../src/local-readings/cli-preflight.ts";
import {
  appendLocalEvents,
  openLocalHistory,
  readLocalAccountSessionsIn,
  recordLocalSessionAccount,
} from "../src/local-store.ts";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const temporary: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

/** How a session's newest event left it: at a prompt it waits for the developer to answer,
 *  or at its own idle prompt. Nothing else differs between the two. */
type Left = "permission_prompt" | "idle_prompt";

/** A session that edited one file and then fell silent `silentMs` ago. */
function silent(id: string, silentMs: number, left: Left): SessionEvent[] {
  const last = NOW - silentMs;
  const at = (ms: number) => new Date(ms).toISOString();
  return [
    {
      kind: "session.start",
      eventId: `${id}-start`,
      sessionId: id,
      at: at(last - 10 * MINUTE),
      repoId: "a".repeat(64),
      repoLabel: id,
      agent: "claude-code",
      agentVersion: "1.0.0",
    },
    {
      kind: "tool.call",
      eventId: `${id}-edit`,
      sessionId: id,
      at: at(last - MINUTE),
      toolName: "Edit",
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      fileId: "1".repeat(64),
      fileLabel: "live.ts",
      fileCategory: "source",
      linesAdded: 4,
      linesRemoved: 1,
    },
    {
      kind: "session.notification",
      eventId: `${id}-left`,
      sessionId: id,
      at: at(last),
      notificationType: left,
    },
  ] as SessionEvent[];
}

function history(...sessions: SessionEvent[][]): string {
  const directory = mkdtempSync(join(tmpdir(), "seorak-waiting-board-"));
  temporary.push(directory);
  appendLocalEvents(sessions.flat(), directory);
  return directory;
}

const board = (directory: string, nowMs = NOW) =>
  buildLocalLive({ directory, nowMs }).live.map((row) => [row.sessionId, row.status, row.awaitingInput === true]);

/** Lets another process answer the session "waits" just before the sessions that wait are read. */
function answerDuringTheRead(directory: string): void {
  const { prepare } = DatabaseSync.prototype;
  let answered = false;
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
    if (!answered && /^SELECT \*[^]*awaiting_input = 1/.test(sql)) {
      answered = true;
      const turn = { eventId: "turn", sessionId: "waits", at: new Date(NOW).toISOString(), outcome: "completed" };
      appendLocalEvents([{ kind: "session.turn", ...turn } as SessionEvent], directory);
    }
    return prepare.call(this, sql);
  });
}

describe("how long a silent session stays on the live board", () => {
  it.each([
    ["a second under 30 minutes", 30 * MINUTE - 1_000, "stuck", "stuck"],
    ["30 minutes", 30 * MINUTE, "stuck", null],
    ["2 hours", 2 * HOUR, "stuck", null],
    ["a millisecond under 24 hours", 24 * HOUR - 1, "stuck", null],
    ["24 hours", 24 * HOUR, null, null],
    ["3 days", 72 * HOUR, null, null],
  ])("%s", (_name, silentMs, waiting, working) => {
    expect(board(history(silent("waits", silentMs, "permission_prompt")))).toEqual(
      waiting === null ? [] : [["waits", waiting, true]],
    );
    expect(board(history(silent("works", silentMs, "idle_prompt")))).toEqual(
      working === null ? [] : [["works", working, false]],
    );
  });

  it("says since when it waits, and shows the newest session first", () => {
    const directory = history(
      silent("waits-long", 20 * HOUR, "permission_prompt"),
      silent("works", 2 * MINUTE, "idle_prompt"),
      silent("waits", 3 * HOUR, "permission_prompt"),
      silent("gone", 4 * HOUR, "idle_prompt"),
      silent("waits-new", MINUTE, "permission_prompt"),
    );
    const live = buildLocalLive({ directory, nowMs: NOW }).live;
    expect(live.map((row) => row.sessionId)).toEqual(["waits-new", "works", "waits", "waits-long"]);
    expect(live[2]).toMatchObject({
      status: "stuck",
      awaitingInput: true,
      currentTool: "Edit",
      lastEventAt: new Date(NOW - 3 * HOUR).toISOString(),
    });
  });

  it("leaves at once when it ends, and after 30 minutes of silence once it is answered", () => {
    const envelope = (eventId: string, ms: number) => ({ eventId, sessionId: "waits", at: new Date(ms).toISOString() });
    const ended = history(silent("waits", 3 * HOUR, "permission_prompt"));
    appendLocalEvents([{ kind: "session.end", ...envelope("end", NOW), reason: "other" }], ended);
    expect(board(ended)).toEqual([]);
    // An older version could leave the flag on a session that had ended.
    const database = openLocalHistory(ended);
    database.exec("UPDATE local_session SET awaiting_input = 1");
    database.close();
    expect(board(ended, NOW + HOUR)).toEqual([]);

    const answered = history(silent("waits", 3 * HOUR, "permission_prompt"));
    appendLocalEvents([{ kind: "session.turn", ...envelope("turn", NOW), outcome: "completed" }], answered);
    expect(board(answered)).toEqual([["waits", "active", false]]);
    expect(board(answered, NOW + 31 * MINUTE)).toEqual([]);
  });

  it("stays on the board when it is answered during the read", () => {
    const directory = history(silent("waits", 3 * HOUR, "permission_prompt"));
    answerDuringTheRead(directory);
    expect(board(directory)).toEqual([["waits", "stuck", true]]);
    expect(board(directory)).toEqual([["waits", "active", false]]);
  });

  it("counts waiting sessions in the budget, because each row costs the same to build", () => {
    const directory = history(
      silent("works", 2 * MINUTE, "idle_prompt"),
      silent("waits-1", 2 * HOUR, "permission_prompt"),
      silent("waits-2", 3 * HOUR, "permission_prompt"),
      silent("gone", 3 * HOUR, "idle_prompt"),
    );
    expect(buildLocalLive({ directory, nowMs: NOW, rowBudget: 3 }).live).toHaveLength(3);
    const refused = expect.objectContaining({ projectedRows: 3, rowBudget: 2 });
    expect(() => buildLocalLive({ directory, nowMs: NOW, rowBudget: 2 })).toThrow(refused);
    expect(() => buildLocalLive({ directory, nowMs: NOW, rowBudget: 2 })).toThrow(LocalLiveMaterializationTooLargeError);
  });
});

describe("the session list and the session page", () => {
  it("say what the board says of a session that waits", () => {
    const directory = history(
      silent("waits", 2 * HOUR, "permission_prompt"),
      silent("works", 3 * HOUR, "idle_prompt"),
      silent("abandoned", 25 * HOUR, "permission_prompt"),
    );
    expect(
      buildLocalSessionPage({ directory, nowMs: NOW }).sessions.map((row) => [row.sessionId, row.status]),
    ).toEqual([["waits", "stuck"], ["works", "ended"], ["abandoned", "ended"]]);
    const one = (id: string) => buildLocalSessionSummary(id, { directory, nowMs: NOW })?.status;
    expect([one("waits"), one("works"), one("abandoned")]).toEqual(["stuck", "ended", "ended"]);
  });
});

describe("the chat", () => {
  const ask = async (sessions: SessionEvent[][], message: string, afterOverview?: (directory: string) => void) => {
    const directory = history(...sessions);
    const { content, citations } = (
      await answerLocalChat(
        { message },
        {
          directory,
          nowMs: NOW,
          adapters: {
            getLive: () => buildLocalLive({ directory, nowMs: NOW }).live,
            getOverview: (rangeDays) => {
              const overview = buildLocalOverview({ directory, rangeDays, nowMs: NOW });
              afterOverview?.(directory);
              return overview;
            },
            getDeveloperModel: (rangeDays) => buildLocalDeveloperModel({ directory, rangeDays, nowMs: NOW }),
            getProjectNames: () => listLocalProjectNames({ byRepo: {} }, directory),
            getInterventions: () => [],
            getSessions: () => [],
          },
        },
      )
    ).message;
    return { content, sessions: citations!.filter((c) => c.sessionId).map((c) => `${c.sessionId}: ${c.value}`) };
  };

  it("names a session that waits, and never counts it as running or as stuck", async () => {
    const waits = [silent("waits", 30 * MINUTE, "permission_prompt"), silent("asks", 10 * MINUTE, "permission_prompt")];
    const loops = silent("loops", 10 * MINUTE, "idle_prompt");
    expect(await ask([...waits, loops, silent("works", MINUTE, "idle_prompt")], "What is running right now?")).toEqual({
      content:
        "2 sessions running right now. Waiting on you: asks (claude-code), waits (claude-code). Looking stuck: loops (claude-code).",
      sessions: ["asks: waiting", "waits: waiting", "works: idle"],
    });
    expect(await ask(waits, "What is running right now?")).toEqual({
      content: "Nothing is running right now. Waiting on you: asks (claude-code), waits (claude-code).",
      sessions: ["asks: waiting", "waits: waiting"],
    });
    expect((await ask([...waits, loops], "Kill the api run")).content).toContain(
      "Right now 1 session is in flight (loops via claude-code). Waiting on you: asks (claude-code), waits (claude-code).",
    );
    // A recap counts no session as ended that it names as waiting. The one that was asked
    // before its first tool call has measured nothing yet, so the total leaves it out.
    const gone = silent("gone", 3 * HOUR, "idle_prompt");
    const first = silent("first", 4 * HOUR, "permission_prompt").filter((event) => event.kind !== "tool.call");
    expect((await ask([...waits, loops, gone, first], "Give me a 7d recap")).content).toMatch(
      /^Over the last 7 days: 4 sessions \(1 ended, 3 not ended\).*\. 1 session running right now\. Waiting on you: asks \(claude-code\), waits \(claude-code\), first \(claude-code\)\./,
    );
  });

  it("recaps one instant, so a session answered during the recap is not ended in it and running too", async () => {
    const sessions = [silent("waits", 5 * HOUR, "permission_prompt")];
    const answered = { kind: "session.prompt", eventId: "answer", sessionId: "waits", at: new Date(NOW - 1_000).toISOString() };
    const recap = (await ask(sessions, "Give me a 7d recap", (directory) =>
      appendLocalEvents([answered as SessionEvent], directory),
    )).content;
    expect(recap).toMatch(
      /^Over the last 7 days: 1 session \(0 ended, 1 not ended\).*\. 0 sessions running right now\. Waiting on you: waits \(claude-code\)\./,
    );
  });
});

describe("the terminal", () => {
  const child = (id: string, parentSessionId: string, silentMs: number, left: Left) =>
    silent(id, silentMs, left).map((event) =>
      event.kind === "session.start" ? { ...event, parentSessionId, depth: 1 } : event,
    );

  it("fleet lists a session that waits with how long, and counts it as waiting, never as active", () => {
    const fleet = (...sessions: SessionEvent[][]) =>
      formatFleetLines(buildCliFleet({ directory: history(...sessions), nowMs: NOW }));
    const waits = silent("waits", 2 * HOUR, "permission_prompt");
    expect(
      fleet(
        waits,
        silent("asks", 10 * MINUTE, "permission_prompt"),
        silent("works", MINUTE, "idle_prompt"),
        silent("gone", 2 * HOUR, "idle_prompt"),
        silent("abandoned", 24 * HOUR, "permission_prompt"),
      ),
    ).toEqual([
      "seorak fleet: 1 active sessions (0 subagents), 2 waiting on you, 0 trees, 1 file collisions",
      "  claude-code [idle] in works (works, 1 calls)",
      "  claude-code [stuck] in asks (asks, 1 calls) [waiting on you for 10m]",
      "  claude-code [stuck] in waits (waits, 1 calls) [waiting on you for 2h]",
      "  collision in works (live.ts, independent sessions): claude-code",
    ]);
    // A subagent stands under the session that waits, and the tree is the one of the subagent at work.
    expect(
      fleet(waits, child("helps", "waits", MINUTE, "idle_prompt"), child("asks", "waits", HOUR, "permission_prompt")),
    ).toEqual([
      "seorak fleet: 1 active sessions (1 subagent), 2 waiting on you, 1 trees, 0 file collisions",
      "  claude-code [stuck] in waits (waits, 1 calls) [waiting on you for 2h]",
      "    claude-code [idle] in helps (helps, 1 calls) -> parent waits",
      "    claude-code [stuck] in asks (asks, 1 calls) [waiting on you for 1h] -> parent waits",
    ]);
    expect(fleet(silent("gone", 2 * HOUR, "idle_prompt"))).toEqual([
      "seorak fleet: 0 active sessions (0 subagents), 0 trees, 0 file collisions",
    ]);
  });

  it("fleet --json gives the wait in seconds and the root of each session, of one repository or of all", () => {
    const directory = history(silent("waits", 2 * HOUR, "permission_prompt"));
    appendLocalEvents(child("asks", "waits", HOUR, "permission_prompt"), directory);
    const fleet = buildCliFleet({ directory, nowMs: NOW });
    expect(fleet).toMatchObject({ activeCount: 0, subagentCount: 0, awaitingInputCount: 2, trees: [], collisions: [] });
    expect(fleet.activeSessions).toMatchObject([
      { sessionId: "asks", status: "stuck", awaitingInput: true, waitingSeconds: 3_600, rootSessionId: "waits" },
      { sessionId: "waits", status: "stuck", awaitingInput: true, waitingSeconds: 7_200, rootSessionId: "waits" },
    ]);

    vi.stubEnv("SEORAK_DIR", directory);
    execFileSync("git", ["init", "--quiet", directory]);
    const { repoId } = repoIdentity(directory)!;
    const here = silent("here", 3 * HOUR, "permission_prompt");
    appendLocalEvents(here.map((event) => (event.kind === "session.start" ? { ...event, repoId } : event)), directory);
    const listed = (cwd?: string) =>
      buildCliFleet({ directory, nowMs: NOW, ...(cwd ? { cwd } : {}) }).activeSessions.map((s) => s.sessionId);
    expect(listed(directory)).toEqual(["here"]);
    expect(listed()).toEqual(["asks", "waits", "here"]);
  });

  it("fleet lists a session that is answered while it reads", () => {
    const directory = history(silent("waits", 2 * HOUR, "permission_prompt"));
    answerDuringTheRead(directory);
    const listed = () => buildCliFleet({ directory, nowMs: NOW }).activeSessions.map((s) => [s.sessionId, s.status]);
    expect([listed(), listed()]).toEqual([[["waits", "stuck"]], [["waits", "active"]]]);
  });

  it("the summary names a session that waits when nothing else runs", async () => {
    const summary = async (...sessions: SessionEvent[][]) => {
      vi.stubEnv("SEORAK_DIR", history(...sessions));
      vi.useFakeTimers({ toFake: ["Date"], now: NOW });
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      expect(await run([])).toBe(0);
      return log.mock.calls.flat().filter((line) => /^  live:|^    /.test(line));
    };
    expect(await summary(silent("waits", 2 * HOUR, "permission_prompt"))).toEqual([
      "  live: 0 active (0 subagents), 1 waiting on you, 0 file collisions",
      "    claude-code [stuck] in waits (1 calls) [waiting on you for 2h]",
    ]);
    vi.restoreAllMocks();
    expect(await summary(silent("gone", 2 * HOUR, "idle_prompt"))).toEqual(["  live: no active sessions"]);
  });
});

/** Two sessions that edited one file and fell silent `silentMs` ago, left at a prompt or idle. */
const two = (silentMs: number, left: Left) =>
  history(silent("one", silentMs, left), silent("two", silentMs + MINUTE, left));

describe("what counts work never sees a session that has waited past 30 minutes", () => {
  it("the overview shows it on the board and nowhere else", () => {
    const read = (left: Left) => buildLocalOverview({ directory: two(2 * HOUR, left), rangeDays: 7, nowMs: NOW });
    const { live, ...counts } = read("permission_prompt");
    const { live: closed, ...expected } = read("idle_prompt");
    expect(closed).toEqual([]);
    expect(live.map((row) => [row.sessionId, row.status])).toEqual([["one", "stuck"], ["two", "stuck"]]);
    expect(counts).toEqual(expected);
    // The same two sessions while they still count: the comparison above is not one of two blanks.
    const early = buildLocalOverview({ directory: two(20 * MINUTE, "permission_prompt"), rangeDays: 7, nowMs: NOW });
    expect(early.outcomes.activeCount).toBe(2);
    expect(early.codebase.filesInPlay?.distinctFiles).toBe(1);
    expect(counts.outcomes.activeCount).toBe(0);
    expect(counts.outcomes.endedCount).toBe(2);
    expect(counts.codebase.filesInPlay).toBeNull();
  });

  it("the developer model reads the same", () => {
    const read = (left: Left) => buildLocalDeveloperModel({ directory: two(2 * HOUR, left), rangeDays: 7, nowMs: NOW });
    expect(read("permission_prompt")).toEqual(read("idle_prompt"));
  });

  /** The private read of `seorak preflight`, as a credential for every session gets it. */
  function privatePreflight(directory: string) {
    const audience = "http://localhost/api/v1";
    const { token } = createLocalIntegrationCredential({
      directory,
      audience,
      scopes: ["sessions:read"],
      expiresAt: new Date(NOW + HOUR).toISOString(),
      nowMs: NOW,
    });
    const auth = authorizeLocalIntegrationCredential(`Bearer ${token}`, {
      directory,
      audience,
      scope: "sessions:read",
      routeClass: "aggregate",
      nowMs: NOW,
    });
    if (!auth.ok) throw new Error(auth.reason);
    return queryLocalPrivatePreflight(auth.principal, {}, { directory, now: new Date(NOW) }).preflight!;
  }

  it("preflight finds no active session, and a collision only in the first 30 minutes, in the terminal and in the private read", () => {
    const read = (silentMs: number) => {
      const directory = two(silentMs, "permission_prompt");
      const terminal = buildCliPreflight({ directory, repoId: null, nowMs: NOW });
      const preflight = privatePreflight(directory);
      return [
        [terminal.activeSessions.length, terminal.activeFileCollisions, terminal.cautionReasons],
        [preflight.activeSessions.length, preflight.collisions.length, preflight.cautionReasons],
      ];
    };
    expect(read(20 * MINUTE)).toEqual([[0, 1, []], [0, 1, []]]);
    expect(read(2 * HOUR)).toEqual([[0, 0, []], [0, 0, []]]);
  });

  it("preflight says in the terminal how many sessions wait beside the collision they are in", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    vi.stubEnv("SEORAK_DIR", two(20 * MINUTE, "permission_prompt"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    cmdPreflight([], { cwd: "/" });
    const lines = log.mock.calls.flat();
    log.mockRestore();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    expect(lines).toContain("  active sessions: 0 (0 subagents), 2 waiting for you, file collisions: 1");
  });

  it("preflight still names a parent that waits to its subagent at work", () => {
    const helps = silent("helps", MINUTE, "idle_prompt").map((event) =>
      event.kind === "session.start" ? { ...event, parentSessionId: "asks", depth: 1 } : event,
    );
    const directory = history(silent("asks", 10 * MINUTE, "permission_prompt"), helps);
    expect(privatePreflight(directory).activeSessions).toMatchObject([
      { depth: 1, parentSessionRef: expect.stringMatching(/^ses_/) },
    ]);
  });

  it("no watch fires for it", () => {
    const settings = {
      notifications: {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        thresholds: { ...DEFAULT_THRESHOLDS, wentColdMinutes: 15 },
      },
    } as SettingsDocument;
    const fired = (silentMs: number) =>
      sweepLocalInterventions(settings, { directory: two(silentMs, "permission_prompt"), nowMs: NOW }).map((fire) => fire.kind);
    expect(fired(20 * MINUTE)).toContain("went_cold");
    expect(fired(2 * HOUR)).toEqual([]);
  });
});

describe("a session in its first 30 minutes of waiting", () => {
  const inRepo = (label: string, events: SessionEvent[], lineage = {}) =>
    events.map((event) => (event.kind === "session.start" ? { ...event, repoLabel: label, ...lineage } : event));
  const under = (parentSessionId: string) => ({ parentSessionId, rootSessionId: parentSessionId, depth: 1 });
  const asks = () => inRepo("api", silent("asks", 10 * MINUTE, "permission_prompt"), { agent: "codex" });
  const works = (id: string, lineage = {}) => inRepo("api", silent(id, MINUTE, "idle_prompt"), lineage);
  /** The same counts in the overview, in the read that the nudges use, and in `seorak fleet`. */
  function counts(...sessions: SessionEvent[][]) {
    const directory = history(...sessions);
    const { contention } = buildLocalOverview({ directory, rangeDays: 7, nowMs: NOW }).integrity;
    const database = openLocalHistory(directory);
    let live: ReturnType<typeof detectActiveContention>;
    try {
      live = detectActiveContention(database, { nowMs: NOW });
    } finally {
      database.close();
    }
    const read = ({ activeFileCollisions, concurrentRepos, subagentTrees }: typeof live) => ({
      colliding: activeFileCollisions.map((c) => c.sessionIds),
      concurrent: concurrentRepos.map((r) => [r.activeSessions, r.overlappingFiles, r.agents]),
      trees: subagentTrees.filter((t) => t.activeNodes > 0).map((t) => [t.activeNodes, t.totalNodes]),
    });
    expect(read(live)).toEqual(read(contention));
    const fleet = buildCliFleet({ directory, nowMs: NOW });
    expect(fleet.trees.map((t) => [t.activeNodes, t.totalNodes])).toEqual(read(contention).trees);
    return read(contention);
  }

  it("collides by its edits, and is no active session of its repository", () => {
    expect(counts(asks(), works("one"))).toEqual({ colliding: [["asks", "one"]], concurrent: [], trees: [] });
    expect(counts(asks(), works("one"), works("two"))).toEqual({
      colliding: [["asks", "one", "two"]],
      concurrent: [[2, 1, ["claude-code"]]],
      trees: [],
    });
  });

  it("is no active node of its tree", () => {
    expect(counts(asks(), works("helps", under("asks")))).toEqual({
      colliding: [["asks", "helps"]],
      concurrent: [],
      trees: [[1, 2]],
    });
    const helperAsks = inRepo("api", silent("helps", 5 * MINUTE, "permission_prompt"), under("asks"));
    expect(counts(asks(), helperAsks).trees).toEqual([]);
  });

  it("is no active session of its account", () => {
    const directory = history(asks(), works("one"));
    const accountRef = `acct_${"b".repeat(32)}`;
    for (const sessionId of ["asks", "one"]) recordLocalSessionAccount(sessionId, accountRef, directory);
    const database = openLocalHistory(directory);
    try {
      const [activity] = readLocalAccountSessionsIn(database, NOW).values();
      expect(activity).toMatchObject({ activeSessionCount: 1, sessionCount5h: 2, hasOpenSession: true });
    } finally {
      database.close();
    }
  });

  it("does not keep its account open once it ended or waited for more than 30 minutes", () => {
    const ended = [
      ...silent("ended", 10 * MINUTE, "permission_prompt"),
      { kind: "session.end", eventId: "ended-end", sessionId: "ended", at: new Date(NOW - 5 * MINUTE).toISOString(), reason: "logout" },
    ] as SessionEvent[];
    const directory = history(ended, silent("long", 40 * MINUTE, "permission_prompt"), silent("quiet", 40 * MINUTE, "idle_prompt"));
    const accountRef = `acct_${"b".repeat(32)}`;
    for (const sessionId of ["ended", "long", "quiet"]) recordLocalSessionAccount(sessionId, accountRef, directory);
    const database = openLocalHistory(directory);
    try {
      const [activity] = readLocalAccountSessionsIn(database, NOW).values();
      expect(activity).toMatchObject({ activeSessionCount: 0, sessionCount5h: 3, hasOpenSession: false });
    } finally {
      database.close();
    }
  });
});
