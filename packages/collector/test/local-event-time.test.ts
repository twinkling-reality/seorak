/**
 * Rows an older build stored with their time as the event gave it, read back by the
 * reads that take one session's rows. The instant decides where a row stands among
 * its session's others, never the spelling.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_NOTIFICATION_SETTINGS } from "@seorak/types";
import type { RunVerificationStatus, SessionEvent, SessionIntegrityEvent, SettingsDocument } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCliFleet, buildCliVerify } from "../src/cli-agent-tools.ts";
import { buildCompactSyncBatch } from "../src/compact-sync.ts";
import { toSessionIntegrity } from "../src/hooks.ts";
import { computeRunVerificationReceipt, deriveSessionIntegrityEvent, detectActiveContention, detectCrossAgentRescue } from "../src/integrity/index.ts";
import {
  authorizeLocalIntegrationCredential,
  createLocalIntegrationCredential,
  ensureLocalIntegrationSessionRefIn,
} from "../src/local-integration-store.ts";
import {
  queryLocalPrivateLive,
  queryLocalPrivateOutcome,
  queryLocalPrivatePreflight,
  queryLocalPrivateReplayLens,
  queryLocalPrivateSessions,
  queryLocalPrivateVerifyRun,
} from "../src/local-private-queries.ts";
import { sweepLocalInterventions } from "../src/local-intervention.ts";
import { localSpendToday, localStuckLoopRuns } from "../src/local-intervention/store-reads.ts";
import { buildLocalOverview, buildLocalReplayOnDatabase, buildLocalSessionOutcomeOnDatabase } from "../src/local-projection.ts";
import { isNewerByAtAndId } from "../src/local-readings/row-order.ts";
import { readFileOverlapsOn, readIntegrityCountsOn } from "../src/local-readings/preflight-parts.ts";
import { appendLocalEvents, listLocalSessions, openLocalHistory, replayLocalSession } from "../src/local-store.ts";
import { buildLocalSyncCandidate } from "../src/local-sync-store.ts";
import { EVENT_TIME_SQL, storedTime } from "../src/local-store/event-time.ts";
import { call as callWith, newId, snapshot, start as startOf } from "./support/usage-events.ts";

const RUN = "run";
const REPO = "a".repeat(64);
const FILE = "1".repeat(64);
const DAY = "2026-12-09";
const NOW = new Date(`${DAY}T13:00:00.000Z`);

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-event-time-"));
  vi.stubEnv("SEORAK_DIR", directory);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function on<T>(read: (database: ReturnType<typeof openLocalHistory>) => T): T {
  const database = openLocalHistory(directory);
  try {
    return read(database);
  } finally {
    database.close();
  }
}

/** Store the events, then put every row's time back to the event's own spelling, as an older build kept it. */
function storedByAnOlderBuild(...events: SessionEvent[]): void {
  expect(appendLocalEvents(events, directory, NOW.getTime())).toBe(events.length);
  on((database) => database.exec("UPDATE local_event SET at = json_extract(payload_json, '$.at')"));
}

function start(at: string, sessionId = RUN, agent = "claude-code"): SessionEvent {
  return { kind: "session.start", eventId: `${sessionId}-start`, sessionId, at, repoId: REPO, repoLabel: "alpha", agent, agentVersion: "1" } as SessionEvent;
}

function call(eventId: string, at: string, over: Record<string, unknown> = {}): SessionEvent {
  return {
    kind: "tool.call", eventId, sessionId: RUN, at, toolName: "Read",
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, errored: false,
    ...over,
  } as SessionEvent;
}

const end = (at: string): SessionEvent => ({ kind: "session.end", eventId: "end", sessionId: RUN, at, reason: "clear" });
const edit = (eventId: string, at: string, over = {}) => call(eventId, at, { toolName: "Edit", fileId: FILE, ...over });
const check = (eventId: string, at: string, over = {}) =>
  call(eventId, at, { toolName: "Bash", verificationKind: "test", verificationPassed: true, ...over });

function receiptOf(eventId: string, at: string, status: RunVerificationStatus): SessionIntegrityEvent {
  return {
    kind: "session.integrity", eventId, sessionId: RUN, at, repoId: REPO, repoLabel: "alpha",
    receipt: {
      status, editCalls: 1, verifiedKinds: ["test"], verificationRunsTotal: 1, verificationRunsPassed: 1,
      lastVerificationPassed: true, unverifiedEditsAfterCheck: 0,
      hygiene: {
        diffInspected: true, testFilesDeleted: 0, testCasesDeleted: 0, skipsAdded: 0, suppressionsAdded: 0,
        editThrashFiles: 0, assertionsWeakened: 0, gateFilesModified: 0, emptyCatchesAdded: 0,
      },
    },
  };
}

const cliVerify = () => buildCliVerify({ sessionId: RUN, skipGit: true, directory, nowMs: NOW.getTime() })?.receipt.status;

type Dates = { dataNotBefore?: string; dataNotAfter?: string };

function reader(dates: Dates, extra: Array<"sessions:read" | "live:read"> = []) {
  const audience = "http://127.0.0.1:4318/api/v1";
  const created = createLocalIntegrationCredential({
    ...dates, directory, audience, scopes: ["period:read", ...extra],
    expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(), nowMs: NOW.getTime(),
  });
  const auth = authorizeLocalIntegrationCredential(`Bearer ${created.token}`, {
    directory, audience, scope: "period:read", routeClass: "aggregate", nowMs: NOW.getTime(),
  });
  if (!auth.ok) throw new Error(auth.reason);
  const ref = on((database) => ensureLocalIntegrationSessionRefIn(database, RUN, NOW.toISOString()));
  return { principal: auth.principal, ref, options: { directory, now: NOW } };
}

async function privateVerify(dates: Dates = {}) {
  const { principal, ref, options } = reader(dates);
  return (await queryLocalPrivateVerifyRun(principal, ref, options)).receipt;
}

const hookVerify = () => toSessionIntegrity({ sessionId: RUN, phase: "end", agent: "claude-code", cwd: directory } as never)?.receipt.status;

/** Three calls in the order first, second, third; as text the second sorts last. */
const FIRST = `${DAY}T10:00:00.000Z`;
const SECOND = `${DAY}T20:00:00+09:00`;
const THIRD = `${DAY}T12:00:00.000Z`;

describe("a row stored in another spelling keeps its place in its session", () => {
  it("in the raw replay of a session", () => {
    storedByAnOlderBuild(start(`${DAY}T09:00:00.000Z`), call("first", FIRST), call("second", SECOND), call("third", THIRD));
    expect(replayLocalSession(RUN, directory).map((event) => event.eventId)).toEqual(["run-start", "first", "second", "third"]);
  });

  it("in the run of errors one tool made", () => {
    storedByAnOlderBuild(
      start(`${DAY}T09:00:00.000Z`),
      call("first", FIRST, { toolName: "Bash", errored: true }),
      call("second", SECOND, { toolName: "Edit", errored: true }),
      call("third", THIRD, { toolName: "Bash", errored: true }),
    );
    expect(on((database) => localStuckLoopRuns(database, RUN, Date.parse(THIRD))).errored?.count).toBe(1);
  });

  it("in the replay and the outcome, budgeted or not, which name each time in the one spelling", () => {
    storedByAnOlderBuild(
      start(`${DAY}T09:00:00.000Z`),
      call("first", FIRST),
      call("second", SECOND, { errored: true, toolName: "Edit" }),
      call("third", THIRD, { errored: true, toolName: "Bash" }),
    );
    for (const rowBudget of [null, 100]) {
      const replay = on((database) => buildLocalReplayOnDatabase(database, RUN, { nowMs: NOW.getTime(), rowBudget }));
      expect(replay?.moments.filter((moment) => moment.kind === "tool.call").map((moment) => moment.at)).toEqual([
        FIRST,
        `${DAY}T11:00:00.000Z`,
        THIRD,
      ]);
      expect(on((database) => buildLocalSessionOutcomeOnDatabase(database, RUN, { nowMs: NOW.getTime(), rowBudget }))).toMatchObject({
        errorCount: 2,
        firstErrorAt: `${DAY}T11:00:00.000Z`,
      });
    }
  });

  it("in every answer about a run's verification, when a check and a later edit name one second two ways", async () => {
    storedByAnOlderBuild(
      start(`${DAY}T09:00:00.000Z`),
      edit("edit", FIRST),
      check("check", `${DAY}T11:00:05Z`),
      // Stored after the check at the same instant. As text it sorts before it.
      edit("late-edit", `${DAY}T11:00:05.000Z`),
    );
    expect(cliVerify()).toBe("stale_verification");
    expect((await privateVerify())?.status).toBe("stale_verification");
    expect(hookVerify()).toBe("stale_verification");
  });

  it("in the Replay's verification, when a check and a later edit fall in one millisecond", () => {
    appendLocalEvents([
      start(`${DAY}T09:00:00.000Z`),
      edit("edit", FIRST),
      check("z-check", `${DAY}T11:00:05.1231Z`),
      edit("a-late-edit", `${DAY}T11:00:05.1239Z`),
    ], directory, NOW.getTime());
    expect(cliVerify()).toBe("stale_verification");
    const replay = on((database) => buildLocalReplayOnDatabase(database, RUN, { nowMs: NOW.getTime() }));
    expect(replay?.integrity?.status).toBe("stale_verification");
  });

  it("in the count of files a run came back to within one millisecond", () => {
    const at = `${DAY}T11:00:05.123Z`;
    const edits = ["1", "2", "1", "2", "1"].map((file, index) => edit(`${file}-${index}`, at, { fileId: file.repeat(64) }));
    const receipt = computeRunVerificationReceipt(edits, undefined, { preserveSameTimestampOrder: true });
    expect(receipt.hygiene.editThrashFiles).toBe(1);
    // In the order of their ids these would be such a file, in the order they arrived none is.
    const steady = ["1", "3", "5", "2", "4"].map((id, index) => edit(id, at, { fileId: (index < 3 ? "1" : "2").repeat(64) }));
    const stored = deriveSessionIntegrityEvent({
      sessionId: RUN, agent: "claude-code", repoId: null, events: steady, cwd: directory, preserveSameTimestampOrder: true,
    });
    expect(stored.receipt.hygiene.editThrashFiles).toBe(0);
  });

  it("when the stored receipt is the row spelled with an offset", async () => {
    storedByAnOlderBuild(
      start(`${DAY}T09:00:00.000Z`),
      edit("edit", FIRST),
      receiptOf("receipt", `${DAY}T20:00:00+09:00`, "hygiene_warning"),
      call("last", `${DAY}T10:30:00.000Z`),
    );
    expect(cliVerify()).toBe("hygiene_warning");
    expect((await privateVerify())?.status).toBe("hygiene_warning");
  });

  it("at the dates a credential is cut to", async () => {
    storedByAnOlderBuild(
      start(`${DAY}T09:30:00.000Z`),
      edit("edit", FIRST),
      check("check", SECOND),
      end(`${DAY}T11:15:00.000Z`),
    );
    expect(await privateVerify({ dataNotBefore: `${DAY}T09:00:00.000Z`, dataNotAfter: `${DAY}T11:30:00.000Z` })).toMatchObject({
      status: "clean",
      editCalls: 1,
      verificationRunsPassed: 1,
    });
  });

  it("in the last check a troubled session made", () => {
    storedByAnOlderBuild(
      start(`${DAY}T09:00:00.000Z`),
      edit("edit", FIRST),
      check("failed", SECOND, { verificationPassed: false }),
      check("passed", THIRD),
      end(`${DAY}T12:30:00.000Z`),
    );
    const rescued = on((database) =>
      detectCrossAgentRescue(database, {
        sessionId: "other", agent: "codex", repoId: REPO, editedFileIds: new Set([FILE]),
        verificationPassed: true, startedAtMs: NOW.getTime(),
      }));
    expect(rescued).toBeNull();
  });

  it("in the files two running sessions share", () => {
    storedByAnOlderBuild(
      start(`${DAY}T09:00:00.000Z`),
      start(`${DAY}T09:00:00.000Z`, "other", "codex"),
      edit("edit", `${DAY}T12:45:00.000Z`, { fileLabel: "newer.ts" }),
      edit("other-edit", `${DAY}T21:40:00+09:00`, { sessionId: "other", fileLabel: "older.ts" }),
    );
    expect(buildCliFleet({ directory, nowMs: NOW.getTime() }).collisions).toHaveLength(1);
    const active = listLocalSessions({ directory, limit: 10 });
    expect(on((database) => readFileOverlapsOn(database, { active, lineage: new Map(), until: NOW.toISOString() }))).toHaveLength(1);
    // The label is the one the file was first touched under.
    const { activeFileCollisions } = on((database) => detectActiveContention(database, { nowMs: NOW.getTime() }));
    expect(activeFileCollisions).toMatchObject([{ label: "older.ts" }]);
  });
});

describe("a call dated before its session row starts", () => {
  const lateCalls = () =>
    storedByAnOlderBuild(
      start(`${DAY}T10:00:00.000Z`),
      call("before-the-dates", `${DAY}T09:40:00.000Z`, { errored: true }),
      // 09:50Z, stored under an offset.
      call("late", `${DAY}T18:50:00+09:00`, { errored: true }),
      call("in-order", `${DAY}T10:20:00.000Z`),
      end(`${DAY}T11:00:00.000Z`),
    );
  const read = async (dates: Dates = {}) => {
    const { principal, ref, options } = reader(dates);
    return {
      outcome: (await queryLocalPrivateOutcome(principal, ref, options)).outcome,
      headline: (await queryLocalPrivateReplayLens(principal, ref, "tool-mix", options)).result?.headline,
    };
  };

  it("counts in the private outcome and Replay", async () => {
    lateCalls();
    expect(await read()).toMatchObject({
      outcome: { errorCount: 2, firstErrorAt: `${DAY}T09:40:00.000Z` },
      headline: "3 measured tool calls",
    });
  });

  it("hides the run from a credential whose dates begin after it", async () => {
    lateCalls();
    const from = (clock: string) => read({ dataNotBefore: `${DAY}T${clock}Z`, dataNotAfter: `${DAY}T11:30:00.000Z` });
    expect(await from("09:40:00.000")).toMatchObject({ outcome: { errorCount: 2 }, headline: "3 measured tool calls" });
    expect(await from("09:45:00.000")).toEqual({ outcome: null, headline: undefined });
  });
});

describe("what landed and what survived, dated outside the dates of a credential", () => {
  const landed = (eventId: string, at: string, commitsLanded: number): SessionEvent => ({
    kind: "session.delta", eventId, sessionId: RUN, at, repoId: REPO, repoLabel: "alpha",
    gitContext: "clean", startGitContext: "clean", headMoved: true, commitsLanded,
    filesTouchedUncommitted: 1, linesAddedUncommitted: 2, linesDeletedUncommitted: 0, generatedLinesExcludedUncommitted: 0,
  });
  const survived = (rung: "3d" | "7d", at: string, linesSurviving: number): SessionEvent => ({
    kind: "session.linesurvival", eventId: rung, sessionId: RUN, at, repoId: REPO, gitContext: "clean",
    rung, fate: "retained", commitsChecked: 4, linesAuthored: 20, linesSurviving,
  });
  const outcome = async (dates: Dates) => {
    const { principal, ref, options } = reader(dates);
    return (await queryLocalPrivateOutcome(principal, ref, options)).outcome;
  };

  it("is not in the private outcome", async () => {
    storedByAnOlderBuild(
      start("2026-11-20T10:00:00.000Z"),
      call("call", "2026-11-20T10:10:00.000Z"),
      end("2026-11-20T11:00:00.000Z"),
      landed("landed", "2026-11-22T10:00:00.000Z", 9),
      // 11:00Z on the third day after, stored under an offset.
      survived("3d", "2026-11-23T20:00:00+09:00", 15),
      survived("7d", "2026-11-27T11:00:00.000Z", 5),
    );
    const dataNotBefore = "2026-11-20T00:00:00.000Z";
    expect(await outcome({ dataNotBefore, dataNotAfter: "2026-11-21T00:00:00.000Z" })).toMatchObject({
      commitsLanded: null, uncommitted: null, lineSurvival: null, errorCount: 0,
    });
    expect(await outcome({ dataNotBefore, dataNotAfter: "2026-11-24T00:00:00.000Z" })).toMatchObject({
      commitsLanded: 9, lineSurvival: { rung: "3d", linesSurviving: 15 },
    });
    expect(await outcome({})).toMatchObject({
      commitsLanded: 9, lineSurvival: { rung: "7d", linesSurviving: 5 },
    });
  });

  it("hides the run when it is from before them", async () => {
    storedByAnOlderBuild(
      start("2026-11-20T10:00:00.000Z"),
      end("2026-11-20T11:00:00.000Z"),
      landed("before-the-dates", "2026-11-19T10:00:00.000Z", 9),
    );
    expect(await outcome({ dataNotBefore: "2026-11-20T00:00:00.000Z", dataNotAfter: "2026-11-21T00:00:00.000Z" })).toBeNull();
    expect(await outcome({})).toMatchObject({ commitsLanded: 9 });
  });
});

describe("a receipt dated outside the dates of a credential", () => {
  it("is not in the private verification, which counts the calls inside them", async () => {
    storedByAnOlderBuild(
      start("2026-11-20T10:00:00.000Z"),
      edit("edit", "2026-11-20T10:10:00.000Z"),
      check("check", "2026-11-20T10:20:00.000Z"),
      end("2026-11-20T11:00:00.000Z"),
      // 11:00Z on the third day after, stored under an offset.
      receiptOf("after", "2026-11-23T20:00:00+09:00", "hygiene_warning"),
    );
    const dataNotBefore = "2026-11-20T00:00:00.000Z";
    const status = async (dates: Dates) => (await privateVerify(dates))?.status;
    expect(await status({ dataNotBefore, dataNotAfter: "2026-11-21T00:00:00.000Z" })).toBe("clean");
    expect(await status({ dataNotBefore, dataNotAfter: "2026-11-24T00:00:00.000Z" })).toBe("hygiene_warning");
    expect(await status({})).toBe("hygiene_warning");
  });
});

describe("the dates of a credential, against rows in another spelling", () => {
  const dates = { dataNotBefore: "2026-12-08T12:00:00.000Z", dataNotAfter: "2026-12-10T00:00:00.000Z" };
  const read = () => reader(dates, ["sessions:read", "live:read"]);

  it.each([
    // An hour and a minute either side of the first instant, each on the other side of it as text.
    ["2026-12-08T20:01:00+09:00", []],
    ["2026-12-08T06:01:00-07:00", ["completed"]],
  ])("show a run by the instant of its turn that ended at %s", (endedAt, told) => {
    storedByAnOlderBuild(
      start(`${DAY}T12:00:00.000Z`),
      { kind: "session.turn", eventId: "turn", sessionId: RUN, at: endedAt, outcome: "completed" } as SessionEvent,
    );
    on((database) => database.prepare("UPDATE local_session_turn SET ended_at = ?").run(endedAt));
    const { principal, options } = read();
    expect(queryLocalPrivateLive(principal, options).sessions.map((row) => row.lastTurnOutcome)).toEqual(told);
  });

  it("refuse a session that started before them, on the page and by its reference", async () => {
    storedByAnOlderBuild(start(`${DAY}T10:00:00.000Z`), call("call", `${DAY}T10:10:00.000Z`));
    // 11:00Z, an hour before the first instant.
    on((database) => database.exec("UPDATE local_session SET started_at = '2026-12-08T20:00:00+09:00'"));
    const { principal, options } = read();
    expect(queryLocalPrivateSessions(principal, { ...options, limit: 5, cursor: null }).items).toEqual([]);
    expect(await privateVerify(dates)).toBeNull();
  });

  it("leave no receipt in the wrong day of a preflight's counts", () => {
    const at = `${DAY}T12:00:00.000Z`;
    appendLocalEvents([
      { ...receiptOf("receipt-in", at, "clean"), sessionId: "in" },
      { ...receiptOf("receipt-out", at, "unverified"), sessionId: "out" },
    ], directory, NOW.getTime());
    const nowMs = NOW.getTime();
    const spelled = (ms: number, hours: number) =>
      new Date(ms + hours * 3_600_000).toISOString().replace("Z", `${hours < 0 ? "-" : "+"}${String(Math.abs(hours)).padStart(2, "0")}:00`);
    on((database) => {
      const set = database.prepare("UPDATE local_event SET at = ? WHERE event_id = ?");
      // An hour inside the day, and an hour before it, each on the other side as text.
      set.run(spelled(nowMs - 23 * 3_600_000, -7), "receipt-in");
      set.run(spelled(nowMs - 25 * 3_600_000, 9), "receipt-out");
      const { recentVerification } = readIntegrityCountsOn(database, {
        since: new Date(nowMs - 24 * 3_600_000).toISOString(), until: NOW.toISOString(), repoIds: null,
      });
      expect(recentVerification).toMatchObject({ checkedSessionCount: 1, cleanCount: 1 });
    });
  });

  it("leave out a usage limit that was read before them", () => {
    const quota = (at: string): SessionEvent => ({
      kind: "agent.quota", eventId: at, sessionId: "quota", at, tool: "codex",
      windows: [{ windowMinutes: 10_080, usedPercent: 97, resetsAt: "2026-12-14T00:00:00.000Z" }],
    });
    // 11:30Z, half an hour before the first instant.
    storedByAnOlderBuild(start(`${DAY}T12:00:00.000Z`), quota("2026-12-08T20:30:00+09:00"));
    const { principal, options } = read();
    expect(queryLocalPrivatePreflight(principal, {}, options).preflight?.quotaHeadroom).toEqual([]);
  });
});

describe("a payload keeps its own spelling, and a fold reads it as the instant", () => {
  it("counts a call on the UTC day it happened", () => {
    appendLocalEvents(
      [start("2026-12-08T22:00:00.000Z"), call("next-day-by-its-offset", "2026-12-10T08:00:00+09:00")],
      directory,
      Date.parse(`${DAY}T23:30:00.000Z`),
    );
    const { usage } = buildLocalOverview({ rangeDays: 7, directory, nowMs: Date.parse(`${DAY}T23:30:00.000Z`) });
    expect(usage.dailyTrends.map((point) => point.day)).toEqual(["2026-12-08", DAY]);
    expect(usage.totals.toolCalls).toBe(1);
  });

  it("takes the newest of two rows by instant, whichever spelling each has", () => {
    const newer = { at: `${DAY}T12:00:00.000Z`, eventId: "a" };
    const older = { at: `${DAY}T20:00:00+09:00`, eventId: "b" };
    expect(isNewerByAtAndId(newer, older)).toBe(true);
    expect(isNewerByAtAndId(older, newer)).toBe(false);
    expect(isNewerByAtAndId(older, { ...older, at: `${DAY}T11:00:00Z`, eventId: "a" })).toBe(true);
  });

  it("raises no stale verification from a receipt that a later check outdated", () => {
    vi.stubEnv("SEORAK_CONTROL_DIR", directory);
    const at = `${DAY}T21:50:00+09:00`;
    const stale = receiptOf("receipt", at, "stale_verification");
    appendLocalEvents([
      start(`${DAY}T12:40:00.000Z`),
      { ...stale, receipt: { ...stale.receipt, editCalls: 6, unverifiedEditsAfterCheck: 6 } },
      check("check", `${DAY}T12:55:00.000Z`),
      { kind: "session.notification", eventId: "asks", sessionId: RUN, at: `${DAY}T12:56:00.000Z`, notificationType: "permission_prompt" },
    ], directory, NOW.getTime());
    const fired = sweepLocalInterventions(
      { notifications: { ...DEFAULT_NOTIFICATION_SETTINGS, enabled: true } } as SettingsDocument,
      { directory, nowMs: NOW.getTime() },
    );
    expect(fired.filter(({ kind }) => kind === "stale_verification")).toEqual([]);
  });

  it("names the newest receipt in what a session syncs", () => {
    storedByAnOlderBuild(
      start(`${DAY}T09:00:00.000Z`),
      receiptOf("older", SECOND, "unverified"),
      receiptOf("newer", THIRD, "clean"),
    );
    const candidate = buildLocalSyncCandidate({ directory, nowMs: NOW.getTime() });
    const batch = buildCompactSyncBatch(candidate!, {
      installationId: "install-1", sequence: 1, previousBatchSha256: null, createdAt: NOW.toISOString(), directory,
    });
    expect(batch.sessions).toMatchObject([{ streamId: RUN, integrityStatus: "clean" }]);
  });
});

/** Every shape of time the shared schema takes, as the reads and the store must agree on it. */
const SPELLINGS = [
  "2026-12-09T11:37:57Z",
  ..."1239876543".split("").map((_, index) => `2026-12-09T11:37:57.${"1239876543".slice(0, index + 1)}Z`),
  "2026-12-09T11:37:57.9999Z",
  "2026-12-09T11:37:57.0999999999Z",
  "2026-12-09T11:37:57.123999999999Z",
  "2026-12-09T20:37:57+09:00",
  "2026-12-09T06:07:57.4567-05:30",
  "2026-12-09T11:37:57.454-00:00",
  "2026-12-10T02:36:57.454+14:59",
  "0000-01-01T00:00:00+05:00",
  "9999-12-31T23:59:59-05:00",
];

describe("the SQL reading of a stored time and storedTime", () => {
  it.each(SPELLINGS)("agree on %s", (at) => {
    const read = on((database) =>
      (database.prepare(`SELECT ${EVENT_TIME_SQL} AS at FROM (SELECT ? AS at)`).get(at) as { at: string }).at);
    // Outside the years 0000 to 9999 `storedTime` keeps the text; SQLite writes `-001-`, which sorts first.
    expect(read).toBe(at.startsWith("0000") ? "-001-12-31T19:00:00.000Z" : storedTime(at));
  });
});

it("takes what a running total had before today from its last snapshot, whatever time that names", () => {
  appendLocalEvents(
    [
      startOf("s", "2026-12-08T20:00:00.000Z", REPO, "codex"),
      snapshot("s", newId(1), "2026-12-08T23:30:00.000Z", 10_000_000),
      callWith("s", newId(2), `${DAY}T01:00:00.000Z`, 0, { models: undefined }),
      snapshot("s", newId(3), `${DAY}T02:00:00.000Z`, 12_000_000),
    ],
    directory,
  );
  const spent = () => on((database) => localSpendToday(database, `${DAY}T00:00:00.000Z`, NOW.toISOString()));
  expect(spent()).toBe(10);
  // As an older build stored it.
  on((database) =>
    database.prepare("UPDATE local_event SET at = ? WHERE event_id = ?").run(`${DAY}T01:30:00.000+02:00`, newId(1)),
  );
  expect(spent()).toBe(10);
});
