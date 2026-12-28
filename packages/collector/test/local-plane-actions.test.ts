/*
 * `POST /actions` on the loopback plane (ADR 011 decision 9). The route is the
 * primary UI's click: it is checked for Origin, content type, and this plane
 * start's CSRF token before a byte of the body is read, then the body is bounded,
 * then the shared validator queues one inbox file. Nothing here removes or stops
 * anything.
 *
 * The plane binds an ephemeral port, never the live collector's, and every
 * ledger and inbox lives in a temp directory the test removes.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { request, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  INTEGRATION_API_VERSION,
  REQUEST_REF_PATTERN,
  RESOURCE_ACTION_LIMITS,
  seorakRoutes,
  type IntegrationCredentialIssueResult,
  type LocalIntegrationScope,
  type ResourceActionQueued,
  type ResourceActionRequest,
} from "@seorak/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readOrCreateSalt } from "../src/git.ts";
import { createLocalPlaneServer } from "../src/local-plane.ts";
import { resourceRefFor, servedResourceFingerprintFor } from "../src/local-resource-queries.ts";
import { RESOURCE_ACTION_REFUSAL_MESSAGES } from "../src/actions/request.ts";
import { actionInboxDirectory, actionStagingDirectory, actionsDirectory } from "../src/paths.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { openResourceStore } from "../src/resources/store.ts";
import { NOW, sampleRecord } from "./fixtures/resources/records.ts";

const NOW_MS = Date.parse(NOW);
const SAFE_PATH = "/fixture/a/node_modules";
const REVIEW_PATH = "/fixture/a/.claude/worktrees/x";
const SAFE_FINGERPRINT = "1".repeat(64);
const REVIEW_FINGERPRINT = "2".repeat(64);

const temporary: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-plane-actions-"));
  temporary.push(dir);
  return dir;
}

/** A ledger with one safe row and one needs_review row. */
function seeded(): string {
  const dir = directory();
  const opened = openResourceStore({ directory: dir });
  if (!opened.ok) throw new Error(opened.reason);
  try {
    opened.store.writeState("pass", { completedAt: NOW }, NOW);
    opened.store.upsertResource(
      sampleRecord({
        resourceId: resourceIdFor("dependencies", { type: "path", path: SAFE_PATH }),
        location: { type: "path", path: SAFE_PATH },
        classification: { state: "safe", reasons: ["restores_from_lockfile"], checkedAt: NOW, fingerprint: SAFE_FINGERPRINT },
        fix: "clean",
      }),
    );
    opened.store.upsertResource(
      sampleRecord({
        resourceId: resourceIdFor("dependencies", { type: "path", path: REVIEW_PATH }),
        location: { type: "path", path: REVIEW_PATH },
        classification: { state: "needs_review", reasons: ["dirty"], checkedAt: NOW, fingerprint: REVIEW_FINGERPRINT },
        fix: "remove_worktree",
      }),
    );
  } finally {
    opened.store.close();
  }
  return dir;
}

function safeRequest(dir: string, overrides: Partial<ResourceActionRequest> = {}): ResourceActionRequest {
  const salt = readOrCreateSalt(dir);
  return {
    action: "clean",
    resourceRef: resourceRefFor(salt, resourceIdFor("dependencies", { type: "path", path: SAFE_PATH })),
    fingerprint: servedResourceFingerprintFor(salt, SAFE_FINGERPRINT),
    acknowledged: [],
    ...overrides,
  } as ResourceActionRequest;
}

/** A loopback plane whose click reaches the queue directly with no readiness switch (O5). */
async function serve(
  dir: string,
  extra: { env?: Readonly<Record<string, string | undefined>> } = {},
): Promise<{ base: string; port: number }> {
  const server = createLocalPlaneServer({
    directory: dir,
    assetsDirectory: null,
    integrationNow: () => new Date(NOW_MS),
    ...(extra.env === undefined ? {} : { env: extra.env }),
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("listener absent");
  return { base: `http://127.0.0.1:${address.port}`, port: address.port };
}

/** What the primary UI holds: the token `/auth/check` hands a same-origin reader. */
async function csrfToken(base: string): Promise<string> {
  const response = await fetch(`${base}${seorakRoutes.authCheck()}`);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { mode: string; csrfToken: string };
  expect(body.mode).toBe("session");
  return body.csrfToken;
}

function clickHeaders(base: string, token: string): Record<string, string> {
  return { origin: base, "content-type": "application/json", "x-seorak-csrf": token };
}

async function post(
  base: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const response = await fetch(`${base}${seorakRoutes.actions()}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? {} : JSON.parse(text), headers: response.headers };
}

interface RawAnswer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/**
 * A POST whose body is still open when the plane answers. A route that read the
 * body before refusing would wait for the rest of it and never answer, so an
 * answer here proves the refusal came first.
 */
async function postWithOpenBody(port: number, headers: Record<string, string>): Promise<RawAnswer> {
  return await new Promise<RawAnswer>((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path: seorakRoutes.actions(), method: "POST", headers },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => {
          req.destroy();
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
    });
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error("the plane waited for the body before answering"));
    }, 5_000);
    req.on("close", () => clearTimeout(timer));
    // Headers, then the start of a body that never finishes.
    req.write('{"action":"clean"');
  });
}

/** One request with the target spelled exactly as given: fetch would normalize `/./actions`. */
async function raw(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<RawAnswer> {
  return await new Promise<RawAnswer>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function rawGet(port: number, path: string, headers: Record<string, string>): Promise<RawAnswer> {
  return await raw(port, "GET", path, headers);
}

function inboxFiles(dir: string): string[] {
  const inbox = actionInboxDirectory(dir);
  return existsSync(inbox) ? readdirSync(inbox) : [];
}

describe("POST /actions on the loopback plane", () => {
  it("queues a click as one inbox file and answers ResourceActionQueued", async () => {
    const dir = seeded();
    const { base } = await serve(dir);
    const request = safeRequest(dir);
    const answer = await post(base, clickHeaders(base, await csrfToken(base)), request);
    expect(answer.status).toBe(202);
    const queued = answer.body as unknown as ResourceActionQueued;
    expect(Object.keys(queued).sort()).toEqual(["expiresAt", "queuedAt", "requestRef"]);
    expect(queued.requestRef).toMatch(REQUEST_REF_PATTERN);
    expect(Date.parse(queued.expiresAt) - Date.parse(queued.queuedAt)).toBe(RESOURCE_ACTION_LIMITS.requestLifetimeMs);
    expect(inboxFiles(dir)).toEqual([`${queued.requestRef}.json`]);
    const file = JSON.parse(readFileSync(join(actionInboxDirectory(dir), `${queued.requestRef}.json`), "utf8"));
    // The route cannot tell a browser from a local process that imitates one: it records the transport.
    expect(file).toMatchObject({
      source: "http",
      action: "clean",
      resourceRef: "resourceRef" in request ? request.resourceRef : undefined,
    });
  });

  it("takes a JSON content type with parameters", async () => {
    const dir = seeded();
    const { base } = await serve(dir);
    const headers = { ...clickHeaders(base, await csrfToken(base)), "content-type": "Application/JSON; charset=utf-8" };
    expect((await post(base, headers, safeRequest(dir))).status).toBe(202);
  });

  it("refuses a missing Origin, a foreign Origin, a non-JSON body, and a missing or wrong token before reading the body", async () => {
    const dir = seeded();
    const { base, port } = await serve(dir);
    const token = await csrfToken(base);
    const good = clickHeaders(base, token);
    const { origin: _origin, ...noOrigin } = good;
    const { "content-type": _type, ...noType } = good;
    const { "x-seorak-csrf": _csrf, ...noToken } = good;
    for (const [label, headers, status, error] of [
      ["no Origin", noOrigin, 403, "origin required"],
      ["foreign Origin", { ...good, origin: "https://evil.example" }, 403, "request origin rejected"],
      ["opaque Origin", { ...good, origin: "null" }, 403, "request origin rejected"],
      ["no content type", noType, 415, "content-type must be application/json"],
      ["text content type", { ...good, "content-type": "text/plain" }, 415, "content-type must be application/json"],
      ["form content type", { ...good, "content-type": "application/x-www-form-urlencoded" }, 415, "content-type must be application/json"],
      ["longer content type", { ...good, "content-type": "application/jsonx" }, 415, "content-type must be application/json"],
      ["suffixed content type", { ...good, "content-type": "application/json-patch+json" }, 415, "content-type must be application/json"],
      ["no token", noToken, 403, "csrf token required"],
      ["wrong token", { ...good, "x-seorak-csrf": `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}` }, 403, "csrf token required"],
      ["short token", { ...good, "x-seorak-csrf": token.slice(0, 8) }, 403, "csrf token required"],
      ["empty token", { ...good, "x-seorak-csrf": "" }, 403, "csrf token required"],
    ] as const) {
      const answer = await postWithOpenBody(port, headers as Record<string, string>);
      expect(`${label} ${answer.status} ${answer.body.trim()}`).toBe(`${label} ${status} ${JSON.stringify({ error })}`);
      // This route's own refusals do not carry the unread body on to another request.
      // (A foreign Origin is the plane's positional gate, before this route.)
      if (error !== "request origin rejected") expect(`${label} ${answer.headers.connection}`).toBe(`${label} close`);
    }
    expect(inboxFiles(dir)).toEqual([]);
  });

  it("checks Origin, then content type, then the token, so each refusal names the first thing wrong", async () => {
    const dir = seeded();
    const { base, port } = await serve(dir);
    const everythingWrong = { "content-type": "text/plain", "x-seorak-csrf": "nope" };
    expect((await postWithOpenBody(port, everythingWrong)).status).toBe(403);
    expect(JSON.parse((await postWithOpenBody(port, everythingWrong)).body)).toEqual({ error: "origin required" });
    const typeAndToken = { origin: base, "content-type": "text/plain", "x-seorak-csrf": "nope" };
    expect((await postWithOpenBody(port, typeAndToken)).status).toBe(415);
  });

  it("bounds the body, then refuses what does not parse or validate", async () => {
    const dir = seeded();
    const { base } = await serve(dir);
    const headers = clickHeaders(base, await csrfToken(base));
    const tooLarge = await post(base, headers, " ".repeat(RESOURCE_ACTION_LIMITS.requestBodyMaxBytes + 1));
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body).toEqual({ error: "action request too large" });
    expect(tooLarge.headers.get("connection")).toBe("close");

    // A body of exactly the bound is read.
    const compact = JSON.stringify(safeRequest(dir));
    const atBound = compact + " ".repeat(RESOURCE_ACTION_LIMITS.requestBodyMaxBytes - Buffer.byteLength(compact));
    expect(Buffer.byteLength(atBound)).toBe(RESOURCE_ACTION_LIMITS.requestBodyMaxBytes);
    const exact = await post(base, headers, atBound);
    expect(exact.status).toBe(202);
    rmSync(join(actionInboxDirectory(dir), `${String(exact.body.requestRef)}.json`));

    const invalid = { reason: "invalid_request", error: RESOURCE_ACTION_REFUSAL_MESSAGES.invalid_request };
    const notJson = await post(base, headers, "{");
    expect(notJson.status).toBe(400);
    expect(notJson.body).toEqual(invalid);

    const extraKey = await post(base, headers, { ...safeRequest(dir), force: true });
    expect(extraKey.status).toBe(400);
    expect(extraKey.body).toEqual(invalid);
    expect(inboxFiles(dir)).toEqual([]);
  });

  it("answers the validator's refusals as 409, 429 and 503 with their reasons", async () => {
    const dir = seeded();
    const { base } = await serve(dir);
    const headers = clickHeaders(base, await csrfToken(base));
    const expectRefusal = async (body: unknown, status: number, reason: string) => {
      const answer = await post(base, headers, body);
      expect(`${reason} ${answer.status}`).toBe(`${reason} ${status}`);
      expect(answer.body.reason).toBe(reason);
      expect(answer.body.error).toBe(RESOURCE_ACTION_REFUSAL_MESSAGES[reason as keyof typeof RESOURCE_ACTION_REFUSAL_MESSAGES]);
      return answer;
    };
    await expectRefusal(safeRequest(dir, { resourceRef: `rsc_${"f".repeat(32)}` }), 409, "unknown_ref");
    await expectRefusal(safeRequest(dir, { fingerprint: "9".repeat(64) }), 409, "stale_fingerprint");
    await expectRefusal(safeRequest(dir, { action: "trash" }), 409, "not_offered");
    await expectRefusal(safeRequest(dir, { action: "auto" }), 409, "not_offered");
    await expectRefusal(safeRequest(dir, { acknowledged: ["dirty"] }), 409, "unacknowledged");
    expect(inboxFiles(dir)).toEqual([]);

    const first = await post(base, headers, safeRequest(dir));
    expect(first.status).toBe(202);
    const again = await expectRefusal(safeRequest(dir), 409, "already_pending");
    expect(again.body.requestRef).toBe(first.body.requestRef);
    expect(inboxFiles(dir)).toHaveLength(1);

    const empty = directory();
    const bare = await serve(empty);
    const unavailable = await post(bare.base, clickHeaders(bare.base, await csrfToken(bare.base)), safeRequest(empty));
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.reason).toBe("ledger_unavailable");
  });

  it("refuses an integration credential, whatever it holds, as it refuses every first-party write", async () => {
    const dir = seeded();
    const { base } = await serve(dir);
    const issued = await fetch(`${base}/integrations`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        apiVersion: INTEGRATION_API_VERSION,
        audience: `${base}/api/v1`,
        scopes: ["resources:read", "footprint:read", "sessions:read"] satisfies LocalIntegrationScope[],
        expiresAt: new Date(NOW_MS + 24 * 60 * 60_000).toISOString(),
        rateLimit: { requestsPerMinute: 60, burst: 60 },
      }),
    });
    expect(issued.status).toBe(201);
    const { secret } = (await issued.json()) as IntegrationCredentialIssueResult<LocalIntegrationScope>;
    const answer = await post(
      base,
      { ...clickHeaders(base, await csrfToken(base)), authorization: `Bearer ${secret}` },
      safeRequest(dir),
    );
    expect(answer.status).toBe(401);
    expect(inboxFiles(dir)).toEqual([]);
  });

  it("answers any other method with 405, and any target other than exactly /actions as a path it lacks", async () => {
    const dir = seeded();
    const { base } = await serve(dir);
    const token = await csrfToken(base);
    for (const method of ["GET", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const response = await fetch(`${base}${seorakRoutes.actions()}`, {
        method,
        headers: clickHeaders(base, token),
        ...(method === "GET" ? {} : { body: JSON.stringify(safeRequest(dir)) }),
      });
      expect(`${method} ${response.status}`).toBe(`${method} 405`);
      expect(response.headers.get("allow")).toBe("POST");
      await response.arrayBuffer();
    }
    const { port } = new URL(base) as unknown as { port: string };
    const body = JSON.stringify(safeRequest(dir));
    const unknown = await raw(Number(port), "POST", "/no-such-route", clickHeaders(base, token), body);
    for (const target of ["/./actions", "/x/../actions", "/actions?", "/actions/", "/actions?force=1", "/Actions", "/actions/."]) {
      const answer = await raw(Number(port), "POST", target, clickHeaders(base, token), body);
      expect(`${target} ${answer.status} ${answer.body.trim()} ${answer.headers.allow}`).toBe(
        `${target} ${unknown.status} ${unknown.body.trim()} ${unknown.headers.allow}`,
      );
    }
    expect(inboxFiles(dir)).toEqual([]);
  });

  it("queues a valid click with 202 by default with no readiness option (O5)", async () => {
    const dir = seeded();
    const { base } = await serve(dir);
    const answer = await post(base, clickHeaders(base, await csrfToken(base)), safeRequest(dir));
    expect(answer.status).toBe(202);
    expect(inboxFiles(dir)).toHaveLength(1);
  });

  it("refuses POST /actions with 503 actions_disabled when SEORAK_ACTIONS=0 without touching ledger or inbox (U7d Q6)", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dir = seeded();
    const request = safeRequest(dir);
    const { base } = await serve(dir, { env: { SEORAK_ACTIONS: "0" } });
    const headers = clickHeaders(base, await csrfToken(base));

    const refused = await post(base, headers, request);
    expect(refused.status).toBe(503);
    expect(refused.body).toEqual({
      reason: "actions_disabled",
      error: RESOURCE_ACTION_REFUSAL_MESSAGES.actions_disabled,
    });
    expect(String(refused.body.error)).not.toContain("SEORAK_ACTIONS");
    expect(existsSync(actionsDirectory(dir))).toBe(false);
    const lines = logged.mock.calls.map((call) => call.map(String).join(" "));
    expect(lines.some((line) => line.includes("actions_disabled") && line.includes("SEORAK_ACTIONS=0"))).toBe(true);

    // Pre-checks still run ahead of actions_disabled: bad CSRF -> 403, invalid JSON -> 400.
    const badCsrf = await post(base, clickHeaders(base, "wrong-token"), request);
    expect(badCsrf.status).toBe(403);
    const badJson = await post(base, headers, "{");
    expect(badJson.status).toBe(400);
    expect(badJson.body.reason).toBe("invalid_request");

    // Absent SEORAK_DIR answers actions_disabled (not ledger_unavailable) and never creates the directory.
    const absent = join(directory(), "never-created");
    const absentPlane = await serve(absent, { env: { SEORAK_ACTIONS: "0" } });
    const absentHeaders = clickHeaders(absentPlane.base, await csrfToken(absentPlane.base));
    const absentAnswer = await post(absentPlane.base, absentHeaders, request);
    expect(absentAnswer.status).toBe(503);
    expect(absentAnswer.body).toEqual({
      reason: "actions_disabled",
      error: RESOURCE_ACTION_REFUSAL_MESSAGES.actions_disabled,
    });
    expect(existsSync(absent)).toBe(false);

    // Explicit env overrides ambient process.env.SEORAK_ACTIONS=0.
    vi.stubEnv("SEORAK_ACTIONS", "0");
    const allowedDir = seeded();
    const allowedPlane = await serve(allowedDir, { env: { SEORAK_ACTIONS: "1" } });
    const allowedHeaders = clickHeaders(allowedPlane.base, await csrfToken(allowedPlane.base));
    const allowedAnswer = await post(allowedPlane.base, allowedHeaders, safeRequest(allowedDir));
    expect(allowedAnswer.status).toBe(202);
    expect(inboxFiles(allowedDir)).toHaveLength(1);
  });

  it("answers one fixed message per reason, and keeps paths and errors for the local log", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dir = seeded();
    const { base } = await serve(dir);
    const headers = clickHeaders(base, await csrfToken(base));
    const leaks = (answer: { body: Record<string, unknown> }) =>
      JSON.stringify(answer.body).includes(dir) || /E[A-Z]{3,}|errno|\//.test(String(answer.body.error));

    // The inbox folder is a link to somewhere else.
    const elsewhere = directory();
    mkdirSync(actionsDirectory(dir), { mode: 0o700 });
    symlinkSync(elsewhere, actionInboxDirectory(dir));
    const linked = await post(base, headers, safeRequest(dir));
    expect(linked.status).toBe(503);
    expect(linked.body).toEqual({ reason: "inbox_unavailable", error: RESOURCE_ACTION_REFUSAL_MESSAGES.inbox_unavailable });
    expect(leaks(linked)).toBe(false);
    expect(readdirSync(elsewhere)).toEqual([]);
    rmSync(actionInboxDirectory(dir));

    // The staging folder cannot be written.
    mkdirSync(actionStagingDirectory(dir), { mode: 0o500 });
    chmodSync(actionStagingDirectory(dir), 0o500);
    try {
      const unwritable = await post(base, headers, safeRequest(dir));
      expect(unwritable.status).toBe(503);
      expect(unwritable.body).toEqual({ reason: "inbox_unavailable", error: RESOURCE_ACTION_REFUSAL_MESSAGES.inbox_unavailable });
      expect(leaks(unwritable)).toBe(false);
    } finally {
      chmodSync(actionStagingDirectory(dir), 0o700);
    }

    // The detail went to the local log, with the reason; each answer carried neither.
    const lines = logged.mock.calls.map((call) => call.map(String).join(" "));
    expect(lines.filter((line) => line.includes("inbox_unavailable") && line.includes(dir))).toHaveLength(2);
  });
});

describe("the CSRF token the click carries", () => {
  it("is served by /auth/check alone, the same token for the life of the plane", async () => {
    const dir = seeded();
    const { base } = await serve(dir);
    const token = await csrfToken(base);
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(await csrfToken(base)).toBe(token);
    for (const path of [
      seorakRoutes.localDataPlane(),
      "/health",
      "/workspace",
      "/settings",
      seorakRoutes.footprint(),
      seorakRoutes.resources({ limit: 5 }),
      seorakRoutes.leaks(7),
    ]) {
      const response = await fetch(`${base}${path}`);
      const text = await response.text();
      expect(`${path} ${text.includes(token)}`).toBe(`${path} false`);
    }
  });

  it("is not served to a cross-origin reader, nor through a Host that is not this loopback listener", async () => {
    const dir = seeded();
    const { base, port } = await serve(dir);
    const token = await csrfToken(base);
    for (const [label, headers] of [
      ["foreign Origin", { host: `127.0.0.1:${port}`, origin: "https://evil.example" }],
      ["opaque Origin", { host: `127.0.0.1:${port}`, origin: "null" }],
      ["rebinding Host", { host: `attacker.example:${port}` }],
      ["rebinding Host and Origin", { host: `attacker.example:${port}`, origin: `http://attacker.example:${port}` }],
    ] as const) {
      const answer = await rawGet(port, seorakRoutes.authCheck(), headers as Record<string, string>);
      expect(`${label} ${answer.status}`).toBe(`${label} 403`);
      expect(answer.body.includes(token)).toBe(false);
      expect(answer.headers["access-control-allow-origin"]).toBeUndefined();
    }
  });
});
