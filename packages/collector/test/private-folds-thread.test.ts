/**
 * A read that folds a window, while its fold is not finished.
 *
 * The fold runs on the projection thread, so a request can be admitted long
 * before its rows are read, and everything here happens in that gap. The worker is
 * a real one. The test holds back its messages, because a gap that is only there
 * by luck of timing is not a case, reads what they carry, and counts the folds
 * this thread runs, because an inline fold answers the same and is otherwise
 * invisible.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorizeLocalIntegrationCredential,
  createLocalIntegrationCredential,
  ensureLocalIntegrationProjectRefIn,
  ensureLocalIntegrationSessionRefIn,
  revokeLocalIntegrationCredential,
  type CreatedLocalIntegrationCredential,
} from "../src/local-integration-store.ts";
import { startLocalPlane, type StartedLocalPlane } from "../src/local-plane.ts";
import {
  buildLocalOverview,
  buildLocalPeriodFold,
  buildLocalReplayOnDatabase,
  buildLocalScoreboardFold,
  buildLocalSessionOutcomeOnDatabase,
} from "../src/local-projection.ts";
import { readVerificationReceiptOn } from "../src/local-private-queries/verification-receipt.ts";
import { periodPerformance } from "../src/local-projection/period-performance.ts";
import { ProjectionThread } from "../src/local-projection-thread.ts";
import {
  LOCAL_PRIVATE_REPLAY_ROW_BUDGET,
  queryLocalPrivateVerifyRun,
} from "../src/local-private-queries.ts";
import { readLocalResourceReadiness } from "../src/local-resource-readiness.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { FIXTURE_NOW, localHistoryFixture, REPO_A } from "./support/local-history-fixture.ts";

const threads = vi.hoisted(() => ({
  spawned: [] as Worker[],
  /** Every job sent to a worker, held back or not. */
  sent: [] as unknown[],
  /** Builds sent to a worker that has not been given them, or null to send them on. */
  held: null as (() => void)[] | null,
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  class HeldWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      threads.spawned.push(this);
    }
    override postMessage(message: unknown): void {
      threads.sent.push(message);
      if (threads.held === null) super.postMessage(message);
      else threads.held.push(() => super.postMessage(message));
    }
  }
  return { ...actual, Worker: HeldWorker };
});

vi.mock("../src/local-projection.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/local-projection.ts")>();
  return {
    ...actual,
    buildLocalPeriodFold: vi.fn(actual.buildLocalPeriodFold),
    buildLocalScoreboardFold: vi.fn(actual.buildLocalScoreboardFold),
    buildLocalReplayOnDatabase: vi.fn(actual.buildLocalReplayOnDatabase),
    buildLocalSessionOutcomeOnDatabase: vi.fn(actual.buildLocalSessionOutcomeOnDatabase),
  };
});

vi.mock("../src/local-private-queries/verification-receipt.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/local-private-queries/verification-receipt.ts")>();
  return { ...actual, readVerificationReceiptOn: vi.fn(actual.readVerificationReceiptOn) };
});

/** Folds that ran on this thread. The worker loads its own copy of the module. */
const foldsHere = () =>
  vi.mocked(buildLocalPeriodFold).mock.calls.length +
  vi.mocked(buildLocalScoreboardFold).mock.calls.length;

/** Reads of one session that ran on this thread. */
const sessionReadsHere = () =>
  vi.mocked(buildLocalReplayOnDatabase).mock.calls.length +
  vi.mocked(buildLocalSessionOutcomeOnDatabase).mock.calls.length +
  vi.mocked(readVerificationReceiptOn).mock.calls.length;

interface Answer {
  status: number;
  value: Record<string, unknown>;
}

/** One private read that folds a window, over one of the surfaces that serve it. */
interface FoldedRead {
  operation: string;
  scope: "period:read" | "sessions:read" | "replay:read";
  resource: "/api/v1" | "/mcp/private";
  ask(token: string): Promise<Answer>;
}

let directory: string;
let plane: StartedLocalPlane;
/** The instant every request is made at, until a case moves it. */
let clockMs: number;

async function http(token: string, target: string): Promise<Answer> {
  const response = await fetch(`${plane.url}${target}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: response.status, value: (await response.json()) as Answer["value"] };
}

async function mcp(token: string, name: string, args: object): Promise<Answer> {
  const response = await fetch(`${plane.url}/mcp/private`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  // A legacy caller is answered with one server-sent event.
  const data = /^data: (.*)$/m.exec(await response.text())![1]!;
  const { result } = JSON.parse(data) as { result?: Answer["value"] };
  return { status: response.status, value: result ?? {} };
}

const READS: FoldedRead[] = [
  {
    operation: "period_summary",
    scope: "period:read",
    resource: "/api/v1",
    ask: (token) => http(token, "/api/v1/period-summary?days=7"),
  },
  {
    operation: "period_summary",
    scope: "period:read",
    resource: "/mcp/private",
    ask: (token) => mcp(token, "period_summary", { rangeDays: 7 }),
  },
  {
    operation: "repo_scoreboard",
    scope: "period:read",
    resource: "/api/v1",
    ask: (token) => http(token, "/api/v1/scoreboard?days=7"),
  },
  {
    operation: "repo_scoreboard",
    scope: "period:read",
    resource: "/mcp/private",
    ask: (token) => mcp(token, "repo_scoreboard", { rangeDays: 7 }),
  },
];

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "seorak-private-folds-"));
  appendLocalEvents(localHistoryFixture(), directory);
  threads.spawned.length = 0;
  threads.sent.length = 0;
  threads.held = null;
  clockMs = FIXTURE_NOW;
  vi.clearAllMocks();
  const probe = createServer();
  await new Promise<void>((ready) => probe.listen(0, "127.0.0.1", ready));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((closed) => probe.close(() => closed()));
  plane = await startLocalPlane({
    port,
    directory,
    assetsDirectory: null,
    // Every request at one instant, so nothing but its own scope tells two apart.
    integrationNow: () => new Date(clockMs),
  });
});

afterEach(async () => {
  release();
  if (plane.server.listening) await plane.close();
  rmSync(directory, { recursive: true, force: true });
});

function issue(
  read: Pick<FoldedRead, "scope" | "resource">,
  over: {
    repoId?: string;
    dataNotBefore?: string;
    dataNotAfter?: string;
    expiresAt?: string;
  } = {},
): CreatedLocalIntegrationCredential {
  return createLocalIntegrationCredential({
    directory,
    audience: `${plane.url}${read.resource}`,
    scopes: [read.scope],
    expiresAt: new Date(FIXTURE_NOW + 60_000).toISOString(),
    nowMs: FIXTURE_NOW,
    ...over,
  });
}

function hold(): void {
  threads.held = [];
}

function release(): void {
  const held = threads.held ?? [];
  threads.held = null;
  for (const send of held) send();
}

/** However long it takes: a worker gets its first build once it has loaded. */
async function untilHeld(builds: number): Promise<void> {
  while (threads.held?.length !== builds) await nextTurn();
}

const DAY = 86_400_000;
const iso = (sinceNow: number) => new Date(FIXTURE_NOW + sinceNow).toISOString();

/** What every one of these answers says about itself, over HTTP and over MCP. */
interface Reading {
  availability: object;
  coverage: { matchedSessionCount: number; requested: object };
  freshness: { generatedAt: string; dataThrough: string; staleAt: string };
  period: object;
  metrics?: object | null;
  scoreboard?: object | null;
}

const reading = ({ value }: Answer) => (value.structuredContent ?? value) as Reading;

/** One event of a session that is still at work. */
function work(kind: "session.start" | "tool.call", at: number): void {
  const event = localHistoryFixture().find((candidate) => candidate.kind === kind)!;
  appendLocalEvents(
    [
      {
        ...event,
        ...(kind === "session.start" ? { repoId: REPO_A } : {}),
        eventId: `work-${at}`,
        sessionId: "at-work",
        at: new Date(at).toISOString(),
      },
    ],
    directory,
    at,
  );
}

function audits(): unknown[] {
  const database = openLocalHistory(directory);
  try {
    return database
      .prepare(
        "SELECT operation, result, http_status FROM local_integration_query_audit ORDER BY audit_id",
      )
      .all()
      .map((row) => ({ ...(row as object) }));
  } finally {
    database.close();
  }
}

/** Builds asked of the thread. One is with the worker, and the rest wait behind it. */
const asked = vi.spyOn(ProjectionThread.prototype, "build");

async function untilAsked(builds: number): Promise<void> {
  while (asked.mock.calls.length !== builds) await nextTurn();
}

it("brings the performance of a period back from the thread, and none to a credential of one project", async () => {
  const period = READS[0]!;
  const { performance } = buildLocalOverview({ directory, rangeDays: 7, nowMs: FIXTURE_NOW });
  const all = await period.ask(issue(period).token);
  expect(all.value.performance).toEqual(JSON.parse(JSON.stringify(periodPerformance(performance))));
  expect(all.value).toMatchObject({ performance: { landing: { landed: { runs: expect.any(Number) } } } });
  const limited = await period.ask(issue(period, { repoId: REPO_A }).token);
  expect(limited.value).toMatchObject({ metrics: expect.any(Object), performance: null });
  expect(foldsHere()).toBe(0);
});

describe.each(READS)("$operation over $resource, with its fold unfinished", (read) => {
  it("leaves the thread free to answer another request", async () => {
    const credential = issue(read);
    hold();
    const answer = read.ask(credential.token);
    await untilHeld(1);

    expect((await fetch(`${plane.url}/health`)).status).toBe(200);
    release();

    expect((await answer).status).toBe(200);
    expect(foldsHere()).toBe(0);
    expect(audits()).toEqual([
      { operation: read.operation, result: "ok", http_status: 200 },
    ]);
  });

  it("counts a session that went on while the fold was on its way to the thread", async () => {
    const credential = issue(read);
    work("session.start", clockMs - 2_000);
    work("tool.call", clockMs - 1_000);
    const before = reading(await read.ask(credential.token));
    hold();
    const answer = read.ask(credential.token);
    await untilHeld(1);
    work("tool.call", clockMs + 40);
    // One that only began since then is not of this window.
    appendLocalEvents([{
      ...localHistoryFixture().find(({ kind }) => kind === "session.start")!,
      eventId: "began-after", sessionId: "began-after", at: iso(50),
    }], directory, clockMs + 50);
    release();
    const { coverage, freshness, metrics, scoreboard } = reading(await answer);
    expect(coverage).toEqual(before.coverage);
    expect(freshness).toMatchObject({ generatedAt: iso(0), dataThrough: iso(0) });
    if (metrics) expect(metrics).toMatchObject({ sessionCount: (before.metrics as { sessionCount: number }).sessionCount });
    // The later call is not of the window.
    expect(scoreboard).toEqual(before.scoreboard);
  });

  it("refuses when the history's authority changed before the fold read it", async () => {
    const credential = issue(read);
    hold();
    const answer = read.ask(credential.token);
    await untilHeld(1);

    const database = openLocalHistory(directory);
    database.exec("ALTER TABLE local_session ADD COLUMN member_id TEXT");
    database.close();
    release();

    const { status, value } = await answer;
    if (read.resource === "/api/v1") expect(status).toBe(409);
    else expect(value.isError).toBe(true);
    expect(value).not.toHaveProperty("metrics");
    expect(value).not.toHaveProperty("scoreboard");
    expect(value).not.toHaveProperty("structuredContent");
    expect(audits()).toMatchObject([{ operation: read.operation, result: "refused" }]);
  });

  it("refuses when the credential was revoked before the answer", async () => {
    const credential = issue(read);
    hold();
    const answer = read.ask(credential.token);
    await untilHeld(1);

    expect(
      revokeLocalIntegrationCredential(credential.credentialId, {
        directory,
        nowMs: FIXTURE_NOW,
      }),
    ).toBe(true);
    release();

    const { status, value } = await answer;
    if (read.resource === "/api/v1") {
      expect({ status, value }).toEqual({ status: 401, value: { error: "unauthorized" } });
    } else expect(value.isError).toBe(true);
    expect(value).not.toHaveProperty("structuredContent");
    expect(audits()).toMatchObject([{ operation: read.operation, result: "refused" }]);
  });

  it("refuses when the store saw the credential expire before the answer", async () => {
    const credential = issue(read);
    const other = issue({ scope: "period:read", resource: "/api/v1" });
    hold();
    const answer = read.ask(credential.token);
    await untilHeld(1);

    // Any later operation moves the store's clock, which never goes back.
    revokeLocalIntegrationCredential(other.credentialId, {
      directory,
      nowMs: FIXTURE_NOW + 60_000,
    });
    release();

    const { status, value } = await answer;
    if (read.resource === "/api/v1") expect(status).toBe(401);
    else expect(value.isError).toBe(true);
  });

  it("sends the thread the boundary and nothing that identifies the credential", async () => {
    const credential = issue(read, { repoId: REPO_A });
    expect((await read.ask(credential.token)).status).toBe(200);

    expect(threads.sent).toHaveLength(1);
    const sent = JSON.stringify(threads.sent);
    expect(sent).toContain(REPO_A);
    expect(sent).not.toContain(credential.credentialId);
    expect(sent).not.toContain(credential.token.split("_")[2]);
    expect(sent).not.toMatch(/srkx_|credential|audience/i);
  });

  it("never answers a restricted credential from an unrestricted build, or the reverse", async () => {
    const wide = issue(read);
    const narrow = issue(read, { repoId: REPO_A });
    const alone = {
      wide: await read.ask(wide.token),
      narrow: await read.ask(narrow.token),
    };
    expect(alone.wide).not.toEqual(alone.narrow);

    hold();
    asked.mockClear();
    const together = [read.ask(wide.token), read.ask(narrow.token)];
    await untilAsked(2);
    release();
    expect(await Promise.all(together)).toEqual([alone.wide, alone.narrow]);
  });

  it("folds again for every request instead of remembering an answer", async () => {
    const credential = issue(read);
    await read.ask(credential.token);
    await read.ask(credential.token);
    expect(threads.sent).toHaveLength(2);
    expect(foldsHere()).toBe(0);
  });

  it("never answers a request from a fold that began before it was asked", async () => {
    // Both carry the plane's one pinned instant, as they do on a machine whose clock is
    // behind the store's, so the instant does not tell the two apart.
    const credential = issue(read);
    hold();
    const answers = [read.ask(credential.token)];
    await untilHeld(1);
    answers.push(read.ask(credential.token));
    await untilAsked(2);
    release();

    const [first, second] = await Promise.all(answers);
    expect(second).toEqual(first);
  });

  it("folds here when the worker dies, with the same answer", async () => {
    const credential = issue(read);
    const expected = await read.ask(credential.token);
    hold();
    const answer = read.ask(credential.token);
    await untilHeld(1);
    await threads.spawned[0]!.terminate();

    expect(await answer).toEqual(expected);
    expect(foldsHere()).toBe(1);
  });

  it.each(["on the worker", "here, after the worker died"])(
    "keeps a session that went on working while it waited, folded %s",
    async (where) => {
      const credential = issue(read, { repoId: REPO_A, expiresAt: iso(2 * DAY) });
      work("session.start", FIXTURE_NOW - 60_000);
      const before = reading(await read.ask(credential.token));

      hold();
      const answer = read.ask(credential.token);
      await untilHeld(1);
      const behind = read.ask(credential.token);
      await untilAsked(3);
      // A day later, so that every date in the answer shows which instant it has.
      work("tool.call", FIXTURE_NOW + DAY - 1);
      clockMs = FIXTURE_NOW + DAY;
      if (where === "on the worker") release();
      else {
        threads.held = null;
        await threads.spawned[0]!.terminate();
      }

      // The first had its instant when it was given to the worker. Here, the fold that
      // takes its place starts now.
      const waited = [reading(await behind)];
      const first = reading(await answer);
      if (where !== "on the worker") waited.push(first);
      for (const { coverage, freshness, period } of waited) {
        expect(coverage.matchedSessionCount).toBe(before.coverage.matchedSessionCount);
        expect(period).toEqual({
          from: iso(DAY - 7 * DAY).slice(0, 10),
          through: iso(DAY).slice(0, 10),
        });
        expect(coverage.requested).toEqual(period);
        expect(freshness).toMatchObject({
          generatedAt: iso(DAY),
          dataThrough: iso(DAY - 1),
        });
        expect(Date.parse(freshness.staleAt) - Date.parse(freshness.generatedAt)).toBe(
          Date.parse(before.freshness.staleAt) - Date.parse(before.freshness.generatedAt),
        );
      }
      expect(foldsHere()).toBe(where === "on the worker" ? 0 : 1);
    },
  );

  it("reads nothing once the credential's last date has passed while it waited", async () => {
    const credential = issue(read, {
      dataNotBefore: iso(-60 * DAY),
      dataNotAfter: iso(5_000),
    });
    const [ahead, waiting] = await askTwo(credential.token);
    expect(ahead.coverage.matchedSessionCount).toBeGreaterThan(0);

    const late = await read.ask(credential.token);
    expect(waiting).toEqual(reading(late));
    expect(waiting.availability).toEqual({
      state: "unavailable",
      reason: "outside-credential-restriction",
    });
    expect([waiting.metrics, waiting.scoreboard]).toContain(null);
  });

  it("refuses once the credential has expired while it waited", async () => {
    const credential = issue(read, { expiresAt: iso(5_000) });
    hold();
    const ahead = read.ask(credential.token);
    await untilHeld(1);
    const waiting = read.ask(credential.token);
    await untilAsked(2);
    clockMs += 10_000;
    release();

    await ahead;
    const { status, value } = await waiting;
    if (read.resource === "/api/v1") expect(status).toBe(401);
    else expect(value.isError).toBe(true);
  });

  it("refuses once the credential has expired while its fold ran", async () => {
    const credential = issue(read, { expiresAt: iso(5_000) });
    hold();
    const answer = read.ask(credential.token);
    await untilHeld(1);
    clockMs += 10_000;
    release();

    const { status, value } = await answer;
    if (read.resource === "/api/v1") expect(status).toBe(401);
    else expect(value.isError).toBe(true);
    expect(value).not.toHaveProperty("structuredContent");
  });

  it("is dated by the store's clock where that is ahead", async () => {
    const credential = issue(read, { expiresAt: iso(DAY) });
    await read.ask(credential.token);
    clockMs -= 10_000;
    expect(reading(await read.ask(credential.token)).freshness.generatedAt).toBe(iso(0));
  });

  /** Two reads, the second of them behind the first while ten seconds pass. */
  async function askTwo(token: string): Promise<[Reading, Reading]> {
    hold();
    const ahead = read.ask(token);
    await untilHeld(1);
    const waiting = read.ask(token);
    await untilAsked(2);
    clockMs += 10_000;
    release();
    return [reading(await ahead), reading(await waiting)];
  }

  it("drops the fold when the plane closes under it", async () => {
    const credential = issue(read);
    hold();
    const answer = read.ask(credential.token).then(
      ({ status, value }) => ({
        status,
        reading: value.metrics ?? value.scoreboard,
        output: value.structuredContent,
      }),
      () => null,
    );
    await untilHeld(1);
    await plane.close();

    // Either the socket went first, or the client was told that the read failed.
    const outcome = await answer;
    if (outcome !== null) {
      expect(outcome.reading).toBeUndefined();
      expect(outcome.output).toBeUndefined();
    }
    expect(foldsHere()).toBe(0);
  });
});

it("folds only the project that a scoreboard was asked for", async () => {
  const credential = issue({ scope: "period:read", resource: "/api/v1" });
  const database = openLocalHistory(directory);
  const project = ensureLocalIntegrationProjectRefIn(database, REPO_A, iso(0));
  database.close();
  await http(credential.token, `/api/v1/scoreboard?days=7&projectRef=${project}`);
  expect(threads.sent).toMatchObject([
    { job: { kind: "scoreboard", boundary: { repoId: REPO_A } } },
  ]);
});

describe("the chat's scoreboard, with its fold unfinished", () => {
  beforeEach(() => {
    // The overview that a chat answer starts from is folded back from the clock.
    vi.useFakeTimers({ toFake: ["Date"], now: FIXTURE_NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const chat = async (): Promise<{ status: number; content: string }> => {
    const response = await fetch(`${plane.url}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message: "Show my verification scoreboard",
        context: { rangeDays: 7 },
      }),
    });
    const { message } = (await response.json()) as { message?: { content: string } };
    return { status: response.status, content: message?.content ?? "" };
  };
  const kindsSent = () => threads.sent.map((sent) => (sent as { job: { kind: string } }).job.kind);

  it("leaves the thread free to answer another request", async () => {
    // The first answer leaves the overview in the memo, so the second waits for its
    // scoreboard alone.
    const expected = await chat();
    expect(expected.status).toBe(200);
    expect(expected.content).toContain("Agent breakdown over");
    expect(kindsSent()).toEqual(["overview", "scoreboard"]);

    hold();
    const answer = chat();
    await untilHeld(1);
    expect((await fetch(`${plane.url}/health`)).status).toBe(200);
    release();

    expect(await answer).toEqual(expected);
    expect(kindsSent()).toEqual(["overview", "scoreboard", "scoreboard"]);
    expect(foldsHere()).toBe(0);
  });

  it("ends its window where its fold starts, after the overview it waited for", async () => {
    hold();
    const answer = chat();
    await untilHeld(1);
    vi.setSystemTime(FIXTURE_NOW + 10_000);
    release();

    expect((await answer).status).toBe(200);
    expect(threads.sent).toMatchObject([
      { job: { kind: "overview" } },
      {
        job: {
          kind: "scoreboard",
          nowMs: FIXTURE_NOW + 10_000,
          boundary: { requestedUntil: iso(10_000) },
        },
      },
    ]);
  });

  it("folds the window that was asked about, on the thread and here", async () => {
    await chat();
    const window = {
      nowMs: FIXTURE_NOW,
      rangeDays: 7,
      boundary: {
        repoId: null,
        requestedSince: new Date(FIXTURE_NOW - 7 * 24 * 60 * 60_000).toISOString(),
        requestedUntil: new Date(FIXTURE_NOW).toISOString(),
        confidentialSince: null,
        confidentialUntil: null,
      },
    };
    expect(threads.sent.at(-1)).toMatchObject({
      job: { kind: "scoreboard", directory, ...window },
    });

    hold();
    const answer = chat();
    await untilHeld(1);
    await threads.spawned[0]!.terminate();
    await answer;
    expect(buildLocalScoreboardFold).toHaveBeenCalledWith({ directory, ...window });
  });

  it("answers nothing from a history that is no longer Personal", async () => {
    const database = openLocalHistory(directory);
    try {
      database.exec("ALTER TABLE local_session ADD COLUMN member_id TEXT");
    } finally {
      database.close();
    }
    expect(await chat()).toEqual({ status: 500, content: "" });
  });

  it("folds here when the worker dies, with the same answer", async () => {
    const expected = await chat();
    hold();
    const answer = chat();
    await untilHeld(1);
    await threads.spawned[0]!.terminate();

    expect(await answer).toEqual(expected);
    expect(foldsHere()).toBe(1);
  });
});

/** The private reads of one session, over both surfaces. */
const SESSION_READS = (
  [
    ["get_session_outcome", "sessions:read", "outcome", {}],
    ["verify_run", "sessions:read", "verify", {}],
    ["replay_lens", "replay:read", "replay/tool-mix", { lens: "tool-mix" }],
  ] as const
).flatMap(([operation, scope, path, args]) => [
  {
    operation,
    scope,
    resource: "/api/v1" as const,
    ask: (token: string) => http(token, `/api/v1/sessions/${sessionRefOf()}/${path}`),
  },
  {
    operation,
    scope,
    resource: "/mcp/private" as const,
    ask: (token: string) => mcp(token, operation, { sessionRef: sessionRefOf(), ...args }),
  },
]);

const SESSION = "long-session";

function sessionRefOf(): string {
  const database = openLocalHistory(directory);
  try {
    return ensureLocalIntegrationSessionRefIn(
      database,
      SESSION,
      new Date(FIXTURE_NOW).toISOString(),
    );
  } finally {
    database.close();
  }
}

/** A session of its own, so that nothing else in the fixture decides its answer. */
function appendSession(name: string, minutesAgo: number): void {
  const at = new Date(FIXTURE_NOW - minutesAgo * 60_000).toISOString();
  const [start] = localHistoryFixture().filter((event) => event.kind === "session.start");
  const call = localHistoryFixture().find((event) => event.kind === "tool.call")!;
  appendLocalEvents(
    [
      { ...start!, eventId: `${name}-start`, sessionId: SESSION, at, repoId: REPO_A },
      { ...call, eventId: `${name}-call`, sessionId: SESSION, at },
    ] as Parameters<typeof appendLocalEvents>[0],
    directory,
  );
}

describe.each(SESSION_READS)("$operation over $resource, not read yet", (read) => {
  beforeEach(() => {
    appendSession("first", 60);
  });

  const answered = (value: Answer["value"]) =>
    (value.structuredContent ?? value) as Record<string, unknown>;

  it("leaves the thread free, and answers the same when the worker dies", async () => {
    const credential = issue(read);
    hold();
    const answer = read.ask(credential.token);
    await untilHeld(1);
    expect((await fetch(`${plane.url}/health`)).status).toBe(200);
    release();
    const expected = await answer;
    expect(expected.status).toBe(200);
    expect(answered(expected.value)).toMatchObject({ availability: { state: "available" } });
    expect(sessionReadsHere()).toBe(0);

    hold();
    const inline = read.ask(credential.token);
    await untilHeld(1);
    await threads.spawned[0]!.terminate();
    expect(await inline).toEqual(expected);
    expect(sessionReadsHere()).toBe(1);
    expect(audits()).toMatchObject([
      { operation: read.operation, result: "ok" },
      { operation: read.operation, result: "ok" },
    ]);
  });

  it("refuses when the history's authority or the credential ended before the read", async () => {
    const credential = issue(read);
    hold();
    const answer = read.ask(credential.token);
    await untilHeld(1);
    revokeLocalIntegrationCredential(credential.credentialId, { directory, nowMs: FIXTURE_NOW });
    release();
    const revoked = await answer;
    if (read.resource === "/api/v1") {
      expect(revoked).toEqual({ status: 401, value: { error: "unauthorized" } });
    } else expect(revoked.value.isError).toBe(true);
    expect(revoked.value).not.toHaveProperty("structuredContent");

    const other = issue(read);
    hold();
    const second = read.ask(other.token);
    await untilHeld(1);
    const database = openLocalHistory(directory);
    database.exec("ALTER TABLE local_session ADD COLUMN member_id TEXT");
    database.close();
    release();
    const changed = await second;
    if (read.resource === "/api/v1") expect(changed.status).toBe(409);
    else expect(changed.value.isError).toBe(true);
    expect(audits()).toMatchObject([{ result: "refused" }, { result: "refused" }]);
  });

  it("answers for the start of its read, with what the session did while it waited", async () => {
    const credential = issue(read, { expiresAt: iso(2 * DAY) });
    hold();
    const ahead = read.ask(credential.token);
    await untilHeld(1);
    const waiting = read.ask(credential.token);
    await untilAsked(2);
    appendSession("later", -5);
    clockMs += DAY;
    // The first is with the worker already, and is not refused for what came after.
    release();
    expect(reading(await ahead).availability).toMatchObject({ state: "available" });

    const { availability, coverage, freshness } = reading(await waiting);
    expect(availability).toMatchObject({ state: "available" });
    expect(coverage).toMatchObject({
      matchedSessionCount: 1,
      requested: { through: iso(DAY).slice(0, 10) },
    });
    expect(freshness).toMatchObject({ generatedAt: iso(DAY), dataThrough: iso(5 * 60_000) });
  });

  it("reads nothing of a session at work once the credential's last date has passed", async () => {
    const credential = issue(read, {
      dataNotBefore: iso(-120 * DAY),
      dataNotAfter: iso(5_000),
    });
    hold();
    const ahead = read.ask(credential.token);
    await untilHeld(1);
    const waiting = read.ask(credential.token);
    await untilAsked(2);
    clockMs += 10_000;
    release();
    expect(reading(await ahead).availability).toMatchObject({ state: "available" });

    const answer = reading(await waiting);
    expect(answer).toEqual(reading(await read.ask(credential.token)));
    expect(answer.availability).toEqual({
      state: "unavailable",
      reason: "outside-credential-restriction",
    });
  });

  it("hides a session that went on past the credential's last date before the read", async () => {
    const credential = issue(read, {
      dataNotBefore: iso(-120 * DAY),
      dataNotAfter: iso(1_000),
    });
    hold();
    const answer = read.ask(credential.token);
    await untilHeld(1);
    appendSession("beyond", -5);
    release();
    expect(reading(await answer).availability).toEqual({
      state: "unavailable",
      reason: "outside-credential-restriction",
    });
  });

  it("refuses once the credential has expired while its rows were read", async () => {
    const credential = issue(read, { expiresAt: iso(5_000) });
    hold();
    const answer = read.ask(credential.token);
    await untilHeld(1);
    clockMs += 10_000;
    release();
    const { status, value } = await answer;
    if (read.resource === "/api/v1") expect(status).toBe(401);
    else expect(value.isError).toBe(true);
  });

  it("hides a session that left the credential's repository before the read", async () => {
    const credential = issue(read, { repoId: REPO_A });
    hold();
    const answer = read.ask(credential.token);
    await untilHeld(1);
    const database = openLocalHistory(directory);
    database
      .prepare("UPDATE local_session SET repo_id = ? WHERE session_id = ?")
      .run("0".repeat(64), SESSION);
    database.close();
    const sent = JSON.stringify(threads.sent);
    expect(sent).not.toContain(credential.credentialId);
    expect(sent).not.toContain(credential.token.split("_")[2]);
    release();
    expect(answered((await answer).value)).toMatchObject({
      availability: { state: "unavailable", reason: "outside-credential-restriction" },
    });
  });
});

it("refuses a replay over its budget without reading it here, unless the credential ended", async () => {
  appendSession("first", 60);
  const call = localHistoryFixture().find((event) => event.kind === "tool.call")!;
  appendLocalEvents(
    Array.from({ length: LOCAL_PRIVATE_REPLAY_ROW_BUDGET }, (_, index) => ({
      ...call,
      eventId: `many-${index}`,
      sessionId: SESSION,
      at: iso(-60_000),
    })) as Parameters<typeof appendLocalEvents>[0],
    directory,
  );
  const read = SESSION_READS.find(
    ({ operation, resource }) => operation === "replay_lens" && resource === "/api/v1",
  )!;
  const credential = issue(read);
  expect((await read.ask(credential.token)).status).toBe(413);
  expect(sessionReadsHere()).toBe(0);

  hold();
  const answer = read.ask(credential.token);
  await untilHeld(1);
  revokeLocalIntegrationCredential(credential.credentialId, { directory, nowMs: FIXTURE_NOW });
  release();
  expect((await answer).status).toBe(401);
});

it("asks for a run's resources as its read starts, for the same instant", async () => {
  appendSession("first", 60);
  const audience = `${plane.url}/api/v1`;
  const credential = issue({ scope: "sessions:read", resource: "/api/v1" });
  const admission = authorizeLocalIntegrationCredential(`Bearer ${credential.token}`, {
    directory,
    audience,
    scope: "sessions:read",
    routeClass: "read",
    nowMs: FIXTURE_NOW,
  });
  if (!admission.ok) throw new Error(admission.reason);
  const readResources = vi.fn(readLocalResourceReadiness);
  hold();
  const answer = queryLocalPrivateVerifyRun(admission.principal, sessionRefOf(), {
    directory,
    now: () => new Date(clockMs),
    readResources,
  });
  await untilHeld(1);
  expect(readResources).toHaveBeenCalledTimes(1);
  expect(readResources.mock.calls[0]![0]!.now).toEqual(new Date(FIXTURE_NOW));
  release();
  expect((await answer).resources).toEqual(readResources.mock.results[0]!.value);
  expect(readResources).toHaveBeenCalledTimes(1);
});
