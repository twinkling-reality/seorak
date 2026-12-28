import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalIntegrationScope } from "@seorak/types";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLocalIntegrationCredential,
  revokeLocalIntegrationCredential,
} from "../src/local-integration-store.ts";
import { classifyLocalPlaneRequestTarget } from "../src/local-plane-routes.ts";
import { handleLocalPrivateApi } from "../src/local-private-http.ts";
import { LOCAL_USAGE_LIMIT_ROWS_SQL } from "../src/local-private-queries.ts";
import { appendLocalEvent, openLocalHistory } from "../src/local-store.ts";
import {
  FIXTURE_NOW,
  localHistoryFixture,
} from "./support/local-history-fixture.ts";

const ORIGIN = "http://127.0.0.1:4318";
const API_AUDIENCE = `${ORIGIN}/api/v1`;
const temporary: string[] = [];

afterEach(() => {
  for (const path of temporary.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

function seeded(): string {
  const directory = mkdtempSync(join(tmpdir(), "seorak-private-http-"));
  temporary.push(directory);
  for (const event of localHistoryFixture()) appendLocalEvent(event, directory);
  return directory;
}

function issue(
  directory: string,
  audience = API_AUDIENCE,
  scopes: readonly LocalIntegrationScope[] = ["period:read", "sessions:read", "replay:read"],
) {
  return createLocalIntegrationCredential({
    directory,
    audience,
    scopes,
    expiresAt: new Date(FIXTURE_NOW + 24 * 60 * 60_000).toISOString(),
    nowMs: FIXTURE_NOW,
  });
}

function route(target: string) {
  const classified = classifyLocalPlaneRequestTarget(target, "GET");
  if (classified.authority !== "api") throw new Error("expected API route");
  return classified;
}

describe("local private HTTP resource", () => {
  it("dispatches every read through the canonical query DTOs and audits no content", async () => {
    const directory = seeded();
    const credential = issue(directory);
    const authorization = `Bearer ${credential.token}`;
    const options = { directory, now: () => new Date(FIXTURE_NOW) };

    const period = await handleLocalPrivateApi(
      route("/api/v1/period-summary?days=7"),
      authorization,
      API_AUDIENCE,
      options,
    );
    expect(period).toMatchObject({
      status: 200,
      value: { apiVersion: "v1", period: expect.any(Object) },
    });
    const sessions = await handleLocalPrivateApi(
      route("/api/v1/sessions?limit=2"),
      authorization,
      API_AUDIENCE,
      options,
    );
    expect(sessions).toMatchObject({
      status: 200,
      value: { apiVersion: "v1", items: expect.any(Array) },
    });
    const sessionRef = (sessions.value as { items: Array<{ sessionRef: string }> })
      .items[0]!.sessionRef;
    const outcome = await handleLocalPrivateApi(
      route(`/api/v1/sessions/${sessionRef}/outcome`),
      authorization,
      API_AUDIENCE,
      options,
    );
    const replay = await handleLocalPrivateApi(
      route(`/api/v1/sessions/${sessionRef}/replay/tool-mix`),
      authorization,
      API_AUDIENCE,
      options,
    );
    expect(outcome).toMatchObject({ status: 200, value: { sessionRef } });
    expect(replay).toMatchObject({ status: 200, value: { result: expect.anything() } });

    const database = openLocalHistory(directory);
    try {
      const rows = database.prepare(
        `SELECT operation, result, returned_count, response_bytes
           FROM local_integration_query_audit
          ORDER BY audit_id`,
      ).all();
      expect(rows).toHaveLength(4);
      expect(rows.map((row) => (row as { operation: string }).operation)).toEqual([
        "period_summary",
        "list_sessions",
        "get_session_outcome",
        "replay_lens",
      ]);
      expect(JSON.stringify(rows)).not.toContain(sessionRef);
    } finally {
      database.close();
    }
  });

  it("keeps API, MCP, scope, expiry, and revocation authority separate", async () => {
    const directory = seeded();
    const api = issue(directory);
    const mcp = issue(directory, `${ORIGIN}/mcp/private`);
    const period = route("/api/v1/period-summary?days=7");
    const options = { directory, now: () => new Date(FIXTURE_NOW) };
    expect((await handleLocalPrivateApi(period, `Bearer ${mcp.token}`, API_AUDIENCE, options)).status)
      .toBe(401);

    const sessionsOnly = issue(directory, API_AUDIENCE, ["sessions:read"]);
    expect((await handleLocalPrivateApi(
      period,
      `Bearer ${sessionsOnly.token}`,
      API_AUDIENCE,
      options,
    )).status).toBe(403);

    expect(revokeLocalIntegrationCredential(api.credentialId, {
      directory,
      nowMs: FIXTURE_NOW + 1,
    })).toBe(true);
    expect((await handleLocalPrivateApi(
      period,
      `Bearer ${api.token}`,
      API_AUDIENCE,
      { directory, now: () => new Date(FIXTURE_NOW + 2) },
    )).status).toBe(401);

    const expired = createLocalIntegrationCredential({
      directory,
      audience: API_AUDIENCE,
      scopes: ["period:read"],
      expiresAt: new Date(FIXTURE_NOW + 10).toISOString(),
      nowMs: FIXTURE_NOW + 3,
    });
    expect((await handleLocalPrivateApi(
      period,
      `Bearer ${expired.token}`,
      API_AUDIENCE,
      { directory, now: () => new Date(FIXTURE_NOW + 11) },
    )).status).toBe(401);
  });

  it("serves live provider limits to a limits:read grant, marked by age and never by account", async () => {
    const directory = seeded();
    const minute = 60_000;
    const iso = (offset: number) => new Date(FIXTURE_NOW + offset).toISOString();
    const quota = (
      eventId: string,
      at: string,
      windows: { windowMinutes: number; usedPercent: number; resetsAt: string }[],
      tool = "codex",
    ) => appendLocalEvent({
      kind: "agent.quota", eventId, sessionId: `${eventId}-session`, at, tool, windows,
    }, directory);
    const weeklyReset = iso(6 * 24 * 60 * minute);
    const fiveHourReset = iso(2 * 60 * minute);
    // Weekly: an older reading, then the newer one latest-wins keeps.
    quota("weekly-old", iso(-3 * 60 * minute), [
      { windowMinutes: 10080, usedPercent: 20, resetsAt: weeklyReset },
    ]);
    quota("weekly-new", iso(-minute), [
      { windowMinutes: 10080, usedPercent: 25, resetsAt: weeklyReset },
    ]);
    // Five-hour: still inside its window but observed ten minutes ago, so stale.
    // Beside it, a window length no period names, which is dropped, not coerced.
    quota("five-hour", iso(-10 * minute), [
      { windowMinutes: 300, usedPercent: 40, resetsAt: fiveHourReset },
      { windowMinutes: 60, usedPercent: 90, resetsAt: fiveHourReset },
    ]);
    // A count-only tool row (gemini-cli) carries a percentage no provider computed for it.
    quota("gemini", iso(-minute), [
      { windowMinutes: 10080, usedPercent: 50, resetsAt: weeklyReset },
    ], "gemini-cli");

    const options = { directory, now: () => new Date(FIXTURE_NOW) };
    const credential = issue(directory, API_AUDIENCE, ["limits:read"]);
    const response = await handleLocalPrivateApi(
      route("/api/v1/usage-limits"), `Bearer ${credential.token}`, API_AUDIENCE, options,
    );
    expect(response).toEqual({
      status: 200,
      value: {
        apiVersion: "v1",
        availability: { state: "available", reason: null },
        freshness: {
          state: "stale",
          generatedAt: iso(0),
          dataThrough: iso(-minute),
          // The fresh weekly reading turns stale four minutes from now.
          staleAt: iso(4 * minute),
        },
        readings: [
          {
            agent: "codex",
            window: "rolling-5h",
            usedPercent: 40,
            resetsAt: fiveHourReset,
            observedAt: iso(-10 * minute),
            freshness: "stale",
            source: "provider-reported",
            account: { state: "unidentified", ref: null },
          },
          {
            agent: "codex",
            window: "weekly",
            usedPercent: 25,
            resetsAt: weeklyReset,
            observedAt: iso(-minute),
            freshness: "fresh",
            source: "provider-reported",
            account: { state: "unidentified", ref: null },
          },
        ],
      },
    });

    const database = openLocalHistory(directory);
    try {
      expect(database.prepare(
        `SELECT operation, result, http_status, returned_count
           FROM local_integration_query_audit ORDER BY audit_id`,
      ).all()).toEqual([
        { operation: "usage_limits", result: "ok", http_status: 200, returned_count: 2 },
      ]);
      expect(database.prepare(
        `SELECT scope FROM local_integration_authorization_audit
          WHERE action = 'authorized' ORDER BY audit_id`,
      ).all()).toEqual([{ scope: "limits:read" }]);
    } finally {
      database.close();
    }
  });

  it("refuses a grant without limits:read and gives restricted grants no readings", async () => {
    const directory = seeded();
    appendLocalEvent({
      kind: "agent.quota",
      eventId: "quota-live",
      sessionId: "quota-session",
      at: new Date(FIXTURE_NOW - 60_000).toISOString(),
      tool: "codex",
      windows: [{
        windowMinutes: 10080,
        usedPercent: 25,
        resetsAt: new Date(FIXTURE_NOW + 6 * 24 * 60 * 60_000).toISOString(),
      }],
    }, directory);
    const usageRoute = route("/api/v1/usage-limits");
    const options = { directory, now: () => new Date(FIXTURE_NOW) };
    // Every other scope together still does not reach provider limits.
    const broad = issue(directory);
    expect(await handleLocalPrivateApi(
      usageRoute, `Bearer ${broad.token}`, API_AUDIENCE, options,
    )).toMatchObject({
      status: 403,
      headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="limits:read"' },
    });
    for (const restriction of [
      { repoId: "a".repeat(64) },
      { dataNotBefore: new Date(FIXTURE_NOW - 60_000).toISOString(),
        dataNotAfter: new Date(FIXTURE_NOW + 60_000).toISOString() },
    ]) {
      const request = {
        directory, audience: API_AUDIENCE,
        expiresAt: new Date(FIXTURE_NOW + 24 * 60 * 60_000).toISOString(),
        nowMs: FIXTURE_NOW, ...restriction,
      };
      // Issuance refuses the combination: it could only ever answer unavailable.
      expect(() => createLocalIntegrationCredential({ ...request, scopes: ["limits:read"] }))
        .toThrow("limits:read is account-wide and cannot be limited to a project or dates");
      // The read refuses it too, for a grant that reached the table another way.
      const credential = createLocalIntegrationCredential({ ...request, scopes: ["sessions:read"] });
      const database = openLocalHistory(directory);
      try {
        database.prepare(
          "INSERT INTO local_integration_credential_scope (credential_id, scope) VALUES (?, 'limits:read')",
        ).run(credential.credentialId);
      } finally {
        database.close();
      }
      expect(await handleLocalPrivateApi(
        usageRoute, `Bearer ${credential.token}`, API_AUDIENCE, options,
      )).toMatchObject({ status: 200, value: {
        availability: { state: "unavailable", reason: "outside-credential-restriction" },
        freshness: { state: "fresh", dataThrough: null },
        readings: [],
      } });
    }
  });

  it("walks only quota rows, newest first, through the partial index", () => {
    const directory = seeded();
    const database = openLocalHistory(directory);
    try {
      const plan = database.prepare(`EXPLAIN QUERY PLAN ${LOCAL_USAGE_LIMIT_ROWS_SQL}`)
        .all("2026-07-26T12:00:00.000Z", "2026-08-02T12:00:00.000Z", 5_001)
        .map((row) => String((row as { detail: string }).detail))
        .join("\n");
      expect(plan).toContain("idx_local_event_quota_at");
      expect(plan).not.toContain("TEMP B-TREE");
    } finally {
      database.close();
    }
  });

  it("never turns count-only tool usage into a percentage, and preserves opaque accountRef on Claude Code quota rows", async () => {
    // A count-only tool (gemini-cli) with no published ceiling is refused at the
    // capability gate, while a Claude Code provider quota reading carries its opaque
    // accountRef (never a label, email, or path).
    const directory = seeded();
    appendLocalEvent({
      kind: "agent.quota",
      eventId: "gemini-quota",
      sessionId: "gemini-quota-session",
      at: new Date(FIXTURE_NOW - 60_000).toISOString(),
      tool: "gemini-cli",
      windows: [{
        windowMinutes: 300,
        usedPercent: 50,
        resetsAt: new Date(FIXTURE_NOW + 60 * 60_000).toISOString(),
      }],
    }, directory);
    const credential = issue(directory, API_AUDIENCE, ["limits:read"]);
    expect(await handleLocalPrivateApi(
      route("/api/v1/usage-limits"),
      `Bearer ${credential.token}`,
      API_AUDIENCE,
      { directory, now: () => new Date(FIXTURE_NOW) },
    )).toMatchObject({ status: 200, value: {
      availability: { state: "unavailable", reason: "not-captured" },
      readings: [],
    } });

    const accountRef = "acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    appendLocalEvent({
      kind: "agent.quota",
      eventId: "claude-quota",
      sessionId: `acct:${accountRef}`,
      at: new Date(FIXTURE_NOW - 60_000).toISOString(),
      tool: "claude-code",
      accountRef,
      windows: [{
        windowMinutes: 300,
        usedPercent: 42,
        resetsAt: new Date(FIXTURE_NOW + 60 * 60_000).toISOString(),
      }],
    }, directory);
    expect(await handleLocalPrivateApi(
      route("/api/v1/usage-limits"),
      `Bearer ${credential.token}`,
      API_AUDIENCE,
      { directory, now: () => new Date(FIXTURE_NOW) },
    )).toMatchObject({ status: 200, value: {
      availability: { state: "available", reason: null },
      readings: [{
        agent: "claude-code",
        window: "rolling-5h",
        usedPercent: 42,
        account: { state: "identified", ref: accountRef },
      }],
    } });
  });

  it("breaks an exact tie by event id and skips stored rows the wire would refuse", async () => {
    const directory = seeded();
    const at = new Date(FIXTURE_NOW - 60_000).toISOString();
    const resetsAt = new Date(FIXTURE_NOW + 24 * 60 * 60_000).toISOString();
    for (const [eventId, usedPercent] of [["quota-b", 31], ["quota-a", 30]] as const) {
      appendLocalEvent({
        kind: "agent.quota", eventId, sessionId: `${eventId}-session`, at, tool: "codex",
        windows: [{ windowMinutes: 10080, usedPercent, resetsAt }],
      }, directory);
    }
    // A newer row an older collector or a hand edit could have left: out of range,
    // so it contributes nothing rather than displacing the valid reading.
    const database = openLocalHistory(directory);
    try {
      database.prepare(
        `INSERT INTO local_event (event_id, session_id, kind, at, payload_json, captured_at)
         VALUES ('quota-z', 'quota-z-session', 'agent.quota', ?, ?, ?)`,
      ).run(
        new Date(FIXTURE_NOW - 1_000).toISOString(),
        JSON.stringify({
          kind: "agent.quota", eventId: "quota-z", sessionId: "quota-z-session",
          at: new Date(FIXTURE_NOW - 1_000).toISOString(), tool: "codex",
          windows: [{ windowMinutes: 10080, usedPercent: 140, resetsAt }],
        }),
        at,
      );
    } finally {
      database.close();
    }
    const credential = issue(directory, API_AUDIENCE, ["limits:read"]);
    const response = await handleLocalPrivateApi(
      route("/api/v1/usage-limits"),
      `Bearer ${credential.token}`,
      API_AUDIENCE,
      { directory, now: () => new Date(FIXTURE_NOW) },
    );
    expect((response.value as { readings: unknown[] }).readings).toEqual([
      expect.objectContaining({ window: "weekly", usedPercent: 31, observedAt: at }),
    ]);
  });

  it("audits admitted validation failures and refuses invalid cursors", async () => {
    const directory = seeded();
    const credential = issue(directory);
    const authorization = `Bearer ${credential.token}`;
    const options = { directory, now: () => new Date(FIXTURE_NOW) };
    expect(await handleLocalPrivateApi(
      route("/api/v1/period-summary?days=1"),
      authorization,
      API_AUDIENCE,
      options,
    )).toMatchObject({ status: 400 });
    expect(await handleLocalPrivateApi(
      route("/api/v1/sessions?cursor=cur_bad"),
      authorization,
      API_AUDIENCE,
      options,
    )).toMatchObject({ status: 409 });

    const database = openLocalHistory(directory);
    try {
      expect(database.prepare(
        `SELECT operation, result FROM local_integration_query_audit ORDER BY audit_id`,
      ).all()).toEqual([
        { operation: "period_summary", result: "protocol_error" },
        { operation: "list_sessions", result: "refused" },
      ]);
    } finally {
      database.close();
    }
  });
});

describe("local private HTTP resolve (ADR 007)", () => {
  function resolveRoute(method = "POST") {
    return classifyLocalPlaneRequestTarget("/api/v1/sessions/resolve", method);
  }
  function json(value: unknown) {
    return {
      contentType: "application/json; charset=utf-8",
      bytes: Buffer.from(JSON.stringify(value), "utf8"),
    };
  }

  it("classifies resolve as a POST-only sessions:read row read with no query string", () => {
    expect(resolveRoute()).toMatchObject({
      authority: "api",
      route: "resolve",
      scope: "sessions:read",
      routeClass: "read",
    });
    expect(resolveRoute("GET")).toMatchObject({
      authority: "reserved-refusal",
      status: 405,
      allow: "POST",
    });
    expect(
      classifyLocalPlaneRequestTarget(
        "/api/v1/sessions/resolve?nativeSessionId=claude-session",
        "POST",
      ),
    ).toMatchObject({ authority: "reserved-refusal", status: 404 });
  });

  it("resolves by body, audits the operation, and never records the native id", async () => {
    const directory = seeded();
    const credential = issue(directory);
    const authorization = `Bearer ${credential.token}`;
    const now = () => new Date(FIXTURE_NOW);
    const route = resolveRoute();
    if (route.authority !== "api") throw new Error("expected API route");

    const hit = await handleLocalPrivateApi(route, authorization, API_AUDIENCE, {
      directory,
      now,
      body: json({ agent: "claude-code", nativeSessionId: "claude-session" }),
    });
    expect(hit).toMatchObject({
      status: 200,
      value: {
        apiVersion: "v1",
        availability: { state: "available", reason: null },
        session: { agent: "claude-code", launcher: null },
      },
    });
    const sessionRef = (hit.value as { session: { sessionRef: string } }).session.sessionRef;
    expect(sessionRef).toMatch(/^ses_[0-9a-f]{32}$/);
    expect(JSON.stringify(hit.value)).not.toContain("claude-session");

    const miss = await handleLocalPrivateApi(route, authorization, API_AUDIENCE, {
      directory,
      now,
      body: json({ agent: "codex", nativeSessionId: "claude-session" }),
    });
    expect(miss).toMatchObject({
      status: 200,
      value: { availability: { state: "unavailable", reason: "not-captured" }, session: null },
    });

    const database = openLocalHistory(directory);
    try {
      const rows = database.prepare(
        `SELECT * FROM local_integration_query_audit ORDER BY audit_id`,
      ).all();
      expect(rows.map((row) => (row as { operation: string; result: string }))).toMatchObject([
        { operation: "resolve_session", result: "ok" },
        { operation: "resolve_session", result: "unavailable" },
      ]);
      expect(JSON.stringify(rows)).not.toContain("claude-session");
      expect(JSON.stringify(rows)).not.toContain(sessionRef);
    } finally {
      database.close();
    }
  });

  it("refuses a body it cannot parse with a status the caller can act on", async () => {
    const directory = seeded();
    const credential = issue(directory);
    const authorization = `Bearer ${credential.token}`;
    const options = { directory, now: () => new Date(FIXTURE_NOW) };
    const route = resolveRoute();
    if (route.authority !== "api") throw new Error("expected API route");

    expect((await handleLocalPrivateApi(route, authorization, API_AUDIENCE, {
      ...options,
      body: { contentType: "application/json", bytes: null },
    })).status).toBe(413);
    expect((await handleLocalPrivateApi(route, authorization, API_AUDIENCE, {
      ...options,
      body: {
        contentType: "text/plain",
        bytes: Buffer.from('{"agent":"codex","nativeSessionId":"x"}'),
      },
    })).status).toBe(415);
    for (const bad of [
      "not json",
      JSON.stringify({ agent: "codex" }),
      JSON.stringify({ agent: "unknown-agent", nativeSessionId: "x" }),
      JSON.stringify({ agent: "codex", nativeSessionId: "x", extra: 1 }),
    ]) {
      expect((await handleLocalPrivateApi(route, authorization, API_AUDIENCE, {
        ...options,
        body: { contentType: "application/json", bytes: Buffer.from(bad) },
      })).status, bad).toBe(400);
    }

    const periodOnly = issue(directory, API_AUDIENCE, ["period:read"]);
    expect((await handleLocalPrivateApi(route, `Bearer ${periodOnly.token}`, API_AUDIENCE, {
      ...options,
      body: json({ agent: "claude-code", nativeSessionId: "claude-session" }),
    })).status).toBe(403);

    const database = openLocalHistory(directory);
    try {
      expect(database.prepare(
        `SELECT DISTINCT operation, result FROM local_integration_query_audit`,
      ).all()).toEqual([{ operation: "resolve_session", result: "protocol_error" }]);
    } finally {
      database.close();
    }
  });

  it("serves preflight, verify, and scoreboard over /api/v1 and records exact audit operations", async () => {
    const directory = seeded();
    const credential = issue(directory);
    const authorization = `Bearer ${credential.token}`;
    const now = () => new Date(FIXTURE_NOW);

    const sessionsRoute = classifyLocalPlaneRequestTarget("/api/v1/sessions", "GET");
    if (sessionsRoute.authority !== "api") throw new Error("expected API route");
    const listed = await handleLocalPrivateApi(sessionsRoute, authorization, API_AUDIENCE, {
      directory,
      now,
    });
    const firstItem = (listed.value as {
      items: Array<{ sessionRef: string; projectRef: string }>;
    }).items[0]!;

    const preflightRoute = classifyLocalPlaneRequestTarget(
      `/api/v1/preflight?projectRef=${firstItem.projectRef}`,
      "GET",
    );
    if (preflightRoute.authority !== "api") throw new Error("expected preflight API route");
    const preflightRes = await handleLocalPrivateApi(
      preflightRoute,
      authorization,
      API_AUDIENCE,
      { directory, now },
    );
    expect(preflightRes.status).toBe(200);
    expect(preflightRes.value).toMatchObject({
      apiVersion: "v1",
      projectRef: firstItem.projectRef,
      preflight: {
        status: expect.stringMatching(/^(clear|caution|congested)$/),
        verdict: expect.stringMatching(/^(proceed|caution|hold)$/),
        blockingReasons: expect.any(Array),
        cautionReasons: expect.any(Array),
        resources: { observed: false, stale: false, observedAt: null },
      },
    });

    const verifyRoute = classifyLocalPlaneRequestTarget(
      `/api/v1/sessions/${firstItem.sessionRef}/verify`,
      "GET",
    );
    if (verifyRoute.authority !== "api") throw new Error("expected verify API route");
    const verifyRes = await handleLocalPrivateApi(
      verifyRoute,
      authorization,
      API_AUDIENCE,
      { directory, now },
    );
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.value).toMatchObject({
      apiVersion: "v1",
      sessionRef: firstItem.sessionRef,
      receipt: {
        status: expect.stringMatching(
          /^(clean|stale_verification|hygiene_warning|unverified)$/,
        ),
      },
      handoff: {
        verdict: expect.stringMatching(/^(ready|caution|blocked)$/),
        blockingReasons: expect.any(Array),
        advisoryReasons: expect.any(Array),
      },
      resources: { observed: false, stale: false, observedAt: null },
    });

    const scoreboardRoute = classifyLocalPlaneRequestTarget(
      `/api/v1/scoreboard?days=30&projectRef=${firstItem.projectRef}`,
      "GET",
    );
    if (scoreboardRoute.authority !== "api") {
      throw new Error("expected scoreboard API route");
    }
    const scoreboardRes = await handleLocalPrivateApi(
      scoreboardRoute,
      authorization,
      API_AUDIENCE,
      { directory, now },
    );
    expect(scoreboardRes.status).toBe(200);
    expect(scoreboardRes.value).toMatchObject({
      apiVersion: "v1",
      projectRef: firstItem.projectRef,
      scoreboard: {
        byAgent: expect.any(Array),
        verificationKindsObserved: expect.any(Array),
      },
    });

    const badPreflight = classifyLocalPlaneRequestTarget(
      "/api/v1/preflight?projectRef=invalid",
      "GET",
    );
    if (badPreflight.authority !== "api") throw new Error("expected preflight route");
    expect(
      (await handleLocalPrivateApi(badPreflight, authorization, API_AUDIENCE, {
        directory,
        now,
      })).status,
    ).toBe(400);

    const badScoreboard = classifyLocalPlaneRequestTarget(
      "/api/v1/scoreboard?days=15",
      "GET",
    );
    if (badScoreboard.authority !== "api") throw new Error("expected scoreboard route");
    expect(
      (await handleLocalPrivateApi(badScoreboard, authorization, API_AUDIENCE, {
        directory,
        now,
      })).status,
    ).toBe(400);

    const sessionsOnly = issue(directory, API_AUDIENCE, ["sessions:read"]);
    expect(
      (await handleLocalPrivateApi(
        scoreboardRoute,
        `Bearer ${sessionsOnly.token}`,
        API_AUDIENCE,
        { directory, now },
      )).status,
    ).toBe(403);

    const database = openLocalHistory(directory);
    try {
      const operations = database
        .prepare(
          `SELECT operation, result FROM local_integration_query_audit
            WHERE credential_id = ?
            ORDER BY audit_id ASC`,
        )
        .all(credential.credentialId);
      expect(operations).toEqual([
        { operation: "list_sessions", result: "ok" },
        { operation: "preflight", result: "ok" },
        { operation: "verify_run", result: "ok" },
        { operation: "repo_scoreboard", result: "ok" },
        { operation: "preflight", result: "protocol_error" },
        { operation: "repo_scoreboard", result: "protocol_error" },
      ]);
    } finally {
      database.close();
    }
  });
});
