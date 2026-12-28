import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PRIVATE_LIVE_MAX_SESSIONS,
  type IntegrationScope,
  type PrivateLiveDto,
  type SessionEvent,
} from "@seorak/types";
import { createLocalIntegrationCredential } from "../src/local-integration-store.ts";
import { classifyLocalPlaneRequestTarget } from "../src/local-plane-routes.ts";
import { handleLocalPrivateApi } from "../src/local-private-http.ts";
import { appendLocalEvent, openLocalHistory } from "../src/local-store.ts";

const ORIGIN = "http://127.0.0.1:4318";
const API_AUDIENCE = `${ORIGIN}/api/v1`;
const NOW = Date.parse("2026-10-29T12:00:00.000Z");
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const REPO_A = "a".repeat(64);
const REPO_B = "b".repeat(64);
const LIVE_ROW_KEYS = [
  "sessionRef",
  "projectRef",
  "agent",
  "status",
  "awaitingInput",
  "startedAt",
  "lastEventAt",
  "endedAt",
  "lastTurnOutcome",
  "lastTurnEndedAt",
  "lastPromptAt",
];
const temporary: string[] = [];

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "seorak-private-live-"));
  temporary.push(path);
  return path;
}

function ago(ms: number): string {
  return new Date(NOW - ms).toISOString();
}

/**
 * One session that started twenty minutes before its last event. `last` is what
 * the last event is: a tool call, a permission prompt, or the end event.
 */
function session(
  sessionId: string,
  silentMs: number,
  options: {
    last?: "tool.call" | "permission_prompt" | "session.end";
    agent?: string;
    repoId?: string;
    startedMsAgo?: number;
  } = {},
): SessionEvent[] {
  const startedAt = ago(options.startedMsAgo ?? silentMs + 20 * MINUTE);
  const lastAt = ago(silentMs);
  const events: SessionEvent[] = [
    {
      kind: "session.start",
      eventId: `${sessionId}-start`,
      sessionId,
      at: startedAt,
      repoId: options.repoId ?? REPO_A,
      repoLabel: "secret-project-label",
      agent: options.agent ?? "claude-code",
      agentVersion: "1.0.0",
    },
    {
      kind: "tool.call",
      eventId: `${sessionId}-call`,
      sessionId,
      at: new Date(Date.parse(lastAt) - SECOND).toISOString(),
      toolName: "Edit",
      inputTokens: 1_200,
      outputTokens: 300,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 1.75,
      errored: false,
    },
  ];
  const last = options.last ?? "tool.call";
  if (last === "tool.call") {
    events.push({
      kind: "tool.call",
      eventId: `${sessionId}-last`,
      sessionId,
      at: lastAt,
      toolName: "Read",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.01,
      errored: false,
    });
  } else if (last === "permission_prompt") {
    events.push({
      kind: "session.notification",
      eventId: `${sessionId}-prompt`,
      sessionId,
      at: lastAt,
      notificationType: "permission_prompt",
    });
  } else {
    events.push({
      kind: "session.end",
      eventId: `${sessionId}-end`,
      sessionId,
      at: lastAt,
      reason: "clear",
    });
  }
  return events;
}

function seeded(sessions: SessionEvent[][]): string {
  const dir = directory();
  for (const events of sessions) {
    for (const event of events) appendLocalEvent(event, dir);
  }
  return dir;
}

function issue(
  dir: string,
  scopes: readonly IntegrationScope[],
  restrictions: { repoId?: string; dataNotBefore?: string; dataNotAfter?: string } = {},
) {
  return createLocalIntegrationCredential({
    directory: dir,
    audience: API_AUDIENCE,
    scopes,
    expiresAt: new Date(NOW + DAY).toISOString(),
    nowMs: NOW,
    ...restrictions,
  });
}

function read(dir: string, token: string, target = "/api/v1/live") {
  const classified = classifyLocalPlaneRequestTarget(target, "GET");
  if (classified.authority !== "api") throw new Error(`expected API route for ${target}`);
  return handleLocalPrivateApi(classified, `Bearer ${token}`, API_AUDIENCE, {
    directory: dir,
    now: () => new Date(NOW),
  });
}

describe("local private live read (live:read)", () => {
  it("reports each session's status at the read, from its own events", async () => {
    const dir = seeded([
      session("running", 10 * SECOND),
      session("codex-running", 20 * SECOND, { agent: "codex" }),
      session("lagging", 2 * MINUTE),
      session("waiting", 3 * MINUTE, { last: "permission_prompt" }),
      session("stalled", 10 * MINUTE),
      session("finished", HOUR, { last: "session.end" }),
      session("silent", 2 * HOUR),
      // Silent for longer than that, but at a prompt: it still waits for an answer.
      session("waiting-long", 150 * MINUTE, { last: "permission_prompt" }),
      session("waiting-yesterday", 25 * HOUR, { last: "permission_prompt" }),
      session("yesterday", 25 * HOUR, { last: "session.end" }),
    ]);
    const credential = issue(dir, ["live:read"]);
    const response = await read(dir, credential.token);
    expect(response.status).toBe(200);
    const live = response.value as PrivateLiveDto;

    expect(live.sessions.map((row) => [
      row.status,
      row.awaitingInput,
      row.agent,
      row.lastEventAt,
      row.endedAt,
    ])).toEqual([
      ["active", false, "claude-code", ago(10 * SECOND), null],
      ["active", false, "codex", ago(20 * SECOND), null],
      ["idle", false, "claude-code", ago(2 * MINUTE), null],
      ["idle", true, "claude-code", ago(3 * MINUTE), null],
      ["stuck", false, "claude-code", ago(10 * MINUTE), null],
      ["ended", false, "claude-code", ago(HOUR), ago(HOUR)],
      ["ended", false, "claude-code", ago(2 * HOUR), null],
      ["stuck", true, "claude-code", ago(150 * MINUTE), null],
    ]);
    for (const row of live.sessions) {
      expect(Object.keys(row)).toEqual(LIVE_ROW_KEYS);
      expect(row.sessionRef).toMatch(/^ses_[0-9a-f]{32}$/);
      expect(row.projectRef).toMatch(/^prj_[0-9a-f]{32}$/);
      expect(Date.parse(row.startedAt)).toBe(Date.parse(row.lastEventAt) - 20 * MINUTE);
    }
    expect(live).toMatchObject({
      apiVersion: "v1",
      availability: { state: "available", reason: null },
      coverage: {
        requested: { from: "2026-10-28", through: "2026-10-29" },
        observed: { from: "2026-10-29", through: "2026-10-29" },
        matchedSessionCount: 8,
        includedSessionCount: 8,
        complete: true,
        omissions: [],
      },
      freshness: {
        state: "fresh",
        generatedAt: new Date(NOW).toISOString(),
        dataThrough: ago(10 * SECOND),
        staleAt: new Date(NOW + 30 * SECOND).toISOString(),
      },
    });
    const serialized = JSON.stringify(live);
    for (const leaked of [
      "running",
      "finished",
      REPO_A,
      "secret-project-label",
      "costUsd",
      "toolCallCount",
      "elapsedSeconds",
      "launcher",
      "tokens",
      "\"clear\"",
    ]) {
      expect(serialized).not.toContain(leaked);
    }
  });

  it("carries the last turn's outcome and time, and nothing about why", async () => {
    const turn = (sessionId: string, msAgo: number, outcome: "completed" | "failed"): SessionEvent => ({
      kind: "session.turn",
      eventId: `${sessionId}-turn-${msAgo}`,
      sessionId,
      at: ago(msAgo),
      outcome,
    });
    const dir = seeded([
      // Worked, then its turn failed on an API error a minute later.
      [...session("failed", 3 * MINUTE), turn("failed", 2 * MINUTE, "failed")],
      // Failed once, then the next turn completed: the newest outcome wins.
      [
        ...session("recovered", 12 * MINUTE),
        turn("recovered", 11 * MINUTE, "failed"),
        turn("recovered", MINUTE, "completed"),
      ],
      // Never reported a turn ending.
      session("silent-turns", 4 * MINUTE),
      session("codex-turns", 5 * MINUTE, { agent: "codex" }),
    ]);
    const credential = issue(dir, ["live:read"]);
    const live = (await read(dir, credential.token)).value as PrivateLiveDto;
    expect(live.sessions.map((row) => [
      row.agent,
      row.lastTurnOutcome,
      row.lastTurnEndedAt,
      row.lastEventAt,
    ])).toEqual([
      // A turn ending is the session reporting, so it advances lastEventAt.
      ["claude-code", "completed", ago(MINUTE), ago(MINUTE)],
      ["claude-code", "failed", ago(2 * MINUTE), ago(2 * MINUTE)],
      ["claude-code", null, null, ago(4 * MINUTE)],
      ["codex", null, null, ago(5 * MINUTE)],
    ]);
  });

  it("carries the newest prompt's time and nothing else from the prompt, without moving liveness", async () => {
    const start = (sessionId: string, msAgo: number, agent = "claude-code"): SessionEvent => ({
      kind: "session.start",
      eventId: `${sessionId}-start`,
      sessionId,
      at: ago(msAgo),
      repoId: REPO_A,
      repoLabel: "secret-project-label",
      agent,
      agentVersion: "1.0.0",
    });
    const call = (sessionId: string, msAgo: number): SessionEvent => ({
      kind: "tool.call",
      eventId: `${sessionId}-call-${msAgo}`,
      sessionId,
      at: ago(msAgo),
      toolName: "Edit",
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.01,
      errored: false,
    });
    const prompt = (sessionId: string, msAgo: number): SessionEvent => ({
      kind: "session.prompt",
      eventId: `${sessionId}-prompt-${msAgo}`,
      sessionId,
      at: ago(msAgo),
    });
    const dir = seeded([
      [
        start("worked", 20 * MINUTE),
        prompt("worked", 10 * MINUTE),
        call("worked", 9 * MINUTE),
        prompt("worked", 4 * MINUTE),
        call("worked", 3 * MINUTE),
        // Delivered late: an older prompt never replaces a newer one.
        prompt("worked", 15 * MINUTE),
      ],
      [start("typed-last", 12 * MINUTE), call("typed-last", 4 * MINUTE), prompt("typed-last", MINUTE)],
      [start("unprompted", 9 * MINUTE), call("unprompted", 6 * MINUTE)],
      [
        start("codex-prompted", 10 * MINUTE, "codex"),
        prompt("codex-prompted", 8 * MINUTE),
        call("codex-prompted", 7 * MINUTE),
      ],
    ]);
    const credential = issue(dir, ["live:read"]);
    const live = (await read(dir, credential.token)).value as PrivateLiveDto;
    expect(live.sessions.map((row) => [
      row.agent,
      row.lastPromptAt,
      row.lastEventAt,
      row.status,
    ])).toEqual([
      ["claude-code", ago(4 * MINUTE), ago(3 * MINUTE), "idle"],
      // The newest event is the prompt, and liveness still reads the tool call.
      ["claude-code", ago(MINUTE), ago(4 * MINUTE), "idle"],
      ["claude-code", null, ago(6 * MINUTE), "stuck"],
      // Codex reports its user messages as prompts too.
      ["codex", ago(8 * MINUTE), ago(7 * MINUTE), "stuck"],
    ]);
  });

  it("classifies the live read as a GET-only live:read row read with no selector", () => {
    expect(classifyLocalPlaneRequestTarget("/api/v1/live", "GET")).toMatchObject({
      authority: "api",
      route: "live",
      scope: "live:read",
      routeClass: "read",
    });
    expect(classifyLocalPlaneRequestTarget("/api/v1/live?limit=5", "GET"))
      .toMatchObject({ authority: "reserved-refusal", status: 404 });
    expect(classifyLocalPlaneRequestTarget("/api/v1/live", "POST"))
      .toMatchObject({ authority: "reserved-refusal", status: 405, allow: "GET" });
  });

  it("refuses every grant without live:read, and live:read opens nothing else", async () => {
    const dir = seeded([session("scoped", 10 * SECOND)]);
    const others = issue(dir, ["period:read", "sessions:read", "replay:read", "limits:read"]);
    const refused = await read(dir, others.token);
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.value)).not.toContain("sessionRef");

    const live = issue(dir, ["live:read"]);
    for (const target of [
      "/api/v1/sessions",
      "/api/v1/period-summary?days=7",
      "/api/v1/usage-limits",
    ]) {
      expect((await read(dir, live.token, target)).status, target).toBe(403);
    }
  });

  it("audits the read by operation and count, never by reference", async () => {
    const dir = seeded([session("audited", 10 * SECOND), session("audited-two", HOUR)]);
    const credential = issue(dir, ["live:read"]);
    const live = (await read(dir, credential.token)).value as PrivateLiveDto;
    const database = openLocalHistory(dir);
    try {
      const rows = database.prepare(
        `SELECT operation, result, http_status, returned_count
           FROM local_integration_query_audit ORDER BY audit_id`,
      ).all();
      expect(rows).toEqual([{
        operation: "live_sessions",
        result: "ok",
        http_status: 200,
        returned_count: 2,
      }]);
      const audit = JSON.stringify(database.prepare(
        "SELECT * FROM local_integration_query_audit",
      ).all());
      for (const row of live.sessions) {
        expect(audit).not.toContain(row.sessionRef);
        expect(audit).not.toContain(row.projectRef);
      }
    } finally {
      database.close();
    }
  });

  it("returns at most the newest sessions the bound allows and says it stopped", async () => {
    const dir = seeded(Array.from(
      { length: PRIVATE_LIVE_MAX_SESSIONS + 1 },
      (_, index) => session(
        `bounded-${String(index).padStart(3, "0")}`,
        (index + 1) * MINUTE,
        { last: "session.end" },
      ),
    ));
    const credential = issue(dir, ["live:read"]);
    const live = (await read(dir, credential.token)).value as PrivateLiveDto;
    expect(live.sessions).toHaveLength(PRIVATE_LIVE_MAX_SESSIONS);
    expect(live.sessions[0]!.lastEventAt).toBe(ago(MINUTE));
    expect(live.sessions.at(-1)!.lastEventAt).toBe(ago(PRIVATE_LIVE_MAX_SESSIONS * MINUTE));
    expect(live).toMatchObject({
      availability: { state: "partial", reason: "result-limit" },
      coverage: {
        matchedSessionCount: PRIVATE_LIVE_MAX_SESSIONS + 1,
        includedSessionCount: PRIVATE_LIVE_MAX_SESSIONS,
        complete: false,
        omissions: ["result-limit"],
      },
    });
  });

  it("keeps a project restriction and holds a date restriction to whole sessions", async () => {
    const dir = seeded([
      session("project-a", 10 * SECOND),
      session("project-b", 15 * SECOND, { repoId: REPO_B }),
      session("straddling", 20 * SECOND, { startedMsAgo: 2 * HOUR }),
    ]);
    const project = issue(dir, ["live:read"], { repoId: REPO_B });
    const projectLive = (await read(dir, project.token)).value as PrivateLiveDto;
    expect(projectLive.sessions.map((row) => row.lastEventAt)).toEqual([ago(15 * SECOND)]);
    expect(projectLive.availability).toEqual({ state: "available", reason: null });

    // The local plane takes a date restriction only with both bounds.
    const window = issue(dir, ["live:read"], {
      dataNotBefore: ago(HOUR),
      dataNotAfter: new Date(NOW + DAY).toISOString(),
    });
    const windowLive = (await read(dir, window.token)).value as PrivateLiveDto;
    expect(windowLive.sessions.map((row) => row.lastEventAt))
      .toEqual([ago(10 * SECOND), ago(15 * SECOND)]);
    expect(windowLive).toMatchObject({
      availability: { state: "partial", reason: "outside-credential-restriction" },
      coverage: { complete: false, omissions: ["credential-restriction"] },
    });
  });

  it("answers an empty board as available with nothing matched, not as missing data", async () => {
    const dir = directory();
    const credential = issue(dir, ["live:read"]);
    expect((await read(dir, credential.token)).value).toMatchObject({
      availability: { state: "available", reason: null },
      coverage: { matchedSessionCount: 0, includedSessionCount: 0, observed: null, complete: true },
      freshness: { dataThrough: null },
      sessions: [],
    });
  });
});
