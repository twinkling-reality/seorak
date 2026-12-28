/**
 * self-hosted-plane.test.ts — the plane's non-loopback binding.
 *
 * `local-plane.test.ts` pins the positional hardening that makes the loopback
 * plane safe WITHOUT an operator credential. This file pins the argument that
 * replaces it when the socket becomes routable, and the two invariants that
 * must hold at the same time:
 *
 *   1. the loopback path still needs no operator credential. Its positional
 *      gate is stricter about canonical Host and Origin spellings so the
 *      integration audience can come from one trusted listener origin;
 *   2. after position and closed route classification, the routable path
 *      refuses an absent or wrong operator credential on ordinary and owner
 *      management routes.
 *
 * The requests are made over real TLS against a real listener, with a
 * self-signed certificate generated at test time, because the whole point of the
 * stage is transport the plane terminates itself.
 *
 * Reasoning: docs/reference/self-hosted-plane-hardening.md
 */
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  DATA_PLANE_PROTOCOL_VERSION,
  parseDataPlaneStatus,
  planeReadsAreComplete,
  planeServes,
  type DataPlaneSurface,
} from "@seorak/types/data-plane";
import {
  INTEGRATION_API_VERSION,
  PRIVATE_MCP_TOOL_NAMES,
  SESSION_OUTCOME_MAX_ROWS,
  seorakRoutes,
  type ChatResponse,
  type IntegrationCredentialIssueResult,
} from "@seorak/types";
import { createCliChatAdapters } from "../src/cli-tools/chat.ts";
import { answerLocalChat } from "../src/local-chat.ts";
import { LOCAL_PRIVATE_REPLAY_ROW_BUDGET } from "../src/local-private-queries.ts";
import { createLocalIntegrationCredential } from "../src/local-integration-store.ts";
import { appendLocalEvent, openLocalHistory } from "../src/local-store.ts";
import {
  buildLocalOverview,
  buildLocalReplay,
  buildLocalSessionOutcome,
  LocalReplayTooLargeError,
  LocalSessionOutcomeTooLargeError,
} from "../src/local-projection.ts";
import {
  createLocalPlaneServer,
  readLocalSettings,
  selfHostedDataPlaneStatus,
  SESSION_REPLAY_MAX_ROWS,
  startLocalPlane,
  startSelfHostedPlane,
  type StartedLocalPlane,
} from "../src/local-plane.ts";
import {
  mintSelfHostedCredential,
  readSelfHostedCredential,
  resolveSelfHostedBinding,
  type SelfHostedBinding,
} from "../src/plane-binding.ts";
import { freePort } from "./support/free-port.ts";
import {
  FIXTURE_NOW,
  localHistoryFixture,
  REPO_A,
} from "./support/local-history-fixture.ts";

// Counts the overview folds this thread runs. The projection worker loads its own
// copy of the module, so a fold it answered is not in the count.
vi.mock("../src/local-projection.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/local-projection.ts")>();
  return { ...actual, buildLocalOverview: vi.fn(actual.buildLocalOverview) };
});

const temporary: string[] = [];
const planes: StartedLocalPlane[] = [];

/** One self-signed certificate for the whole file; generating it is the slow
 *  part and nothing in these tests depends on a fresh one. */
let certificate: { certPath: string; keyPath: string };
const HOSTNAME = "seorak.test";

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), "seorak-plane-tls-"));
  const certPath = join(dir, "cert.pem");
  const keyPath = join(dir, "key.pem");
  // P-256 rather than RSA-2048, deliberately. Every request in this file is a
  // fresh TLS handshake, and the suite already has timing-sensitive tests that
  // spawn concurrent hook processes; RSA key generation plus RSA handshakes add
  // enough CPU to push those over their timeouts on a loaded machine.
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-nodes",
      "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-keyout", keyPath, "-out", certPath, "-days", "1",
      "-subj", `/CN=${HOSTNAME}`,
      "-addext", `subjectAltName=DNS:${HOSTNAME}`,
    ],
    { stdio: "ignore" },
  );
  certificate = { certPath, keyPath };
});

afterEach(async () => {
  for (const plane of planes.splice(0)) await plane.close();
  for (const path of temporary.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

afterAll(() => {
  rmSync(join(certificate.certPath, ".."), { recursive: true, force: true });
});

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "seorak-self-hosted-"));
  temporary.push(path);
  return path;
}

function seeded(): string {
  const dir = directory();
  for (const event of localHistoryFixture()) appendLocalEvent(event, dir);
  return dir;
}

async function bindingFor(
  stateDirectory: string,
  overrides: Partial<Record<string, string>> = {},
): Promise<{ binding: SelfHostedBinding; credential: string; origin: string }> {
  const credentialPath = join(stateDirectory, "self-hosted-credential");
  const credential = mintSelfHostedCredential(credentialPath);
  const port = await freePort();
  const origin = `https://${HOSTNAME}:${port}`;
  const binding = resolveSelfHostedBinding(
    {
      SEORAK_SELF_HOSTED_ORIGIN: origin,
      SEORAK_SELF_HOSTED_BIND: "127.0.0.1",
      SEORAK_SELF_HOSTED_TLS_CERT: certificate.certPath,
      SEORAK_SELF_HOSTED_TLS_KEY: certificate.keyPath,
      ...overrides,
    },
    { credentialPath, loopbackPort: 4317 },
  );
  if (binding === null) throw new Error("expected a self-hosted binding");
  return { binding, credential, origin };
}

async function serve(stateDirectory: string, now?: () => Date): Promise<{
  binding: SelfHostedBinding;
  credential: string;
  origin: string;
}> {
  const resolved = await bindingFor(stateDirectory);
  planes.push(
    await startSelfHostedPlane(resolved.binding, {
      directory: stateDirectory,
      assetsDirectory: null,
      ...(now === undefined ? {} : { integrationNow: now }),
    }),
  );
  return resolved;
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/**
 * A real TLS request. `fetch` cannot be used here: it will not let a test pin
 * `Host` to a name that is not the connect address, and the `Host` check IS the
 * DNS-rebinding guard being tested. The certificate is self-signed and the
 * connection is to 127.0.0.1 under the certificate's own name, so the CA is
 * supplied explicitly rather than by disabling verification.
 */
async function ask(
  binding: SelfHostedBinding,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<Answer> {
  return await new Promise<Answer>((resolve, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port: binding.port,
        servername: HOSTNAME,
        ca: readFileSync(certificate.certPath),
        path,
        method: options.method ?? "GET",
        headers: { host: `${HOSTNAME}:${binding.port}`, ...options.headers },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/** Fetch adapter for the official MCP client. It connects to loopback while
 * preserving the configured TLS name, exact Host, and pinned test CA. */
async function tlsFetch(
  binding: SelfHostedBinding,
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    headers[name] = value;
  });
  const body = request.body === null
    ? undefined
    : Buffer.from(await request.arrayBuffer()).toString("utf8");
  const answer = await ask(binding, `${url.pathname}${url.search}`, {
    method: request.method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
  const responseHeaders = new Headers();
  for (const [name, value] of Object.entries(answer.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) responseHeaders.append(name, item);
    } else {
      responseHeaders.set(name, value);
    }
  }
  return new Response(answer.body, {
    status: answer.status,
    headers: responseHeaders,
  });
}

function bearer(credential: string): Record<string, string> {
  return { authorization: `Bearer ${credential}` };
}

/** Ordinary and owner-management routes selected for operator authority after
 *  the unavoidable positional gate. API and MCP use distinct srkx_ grants. */
const OPERATOR_ROUTES = [
  "/data-plane",
  "/health",
  "/auth/check",
  "/workspace",
  "/live",
  "/overview?days=7",
  "/sessions",
  "/sessions/claude-session",
  "/sessions/claude-session/outcome",
  "/replay/claude-session",
  "/settings",
  "/developer-model",
  "/interventions",
  "/delivery-health",
  "/public-presence/manifest",
  "/integrations",
  "/nothing-here",
];

/**
 * Every surface the descriptor DECLARES, with a request that exercises it.
 *
 * This exists because a descriptor is a promise. Stage A4 closed
 * `sessionOutcome`, `developerModel`, and `interventions` and asserted they flow
 * into the self-hosted descriptor through `LOCAL_PLANE_SURFACES` — an assertion
 * made against a merge that did not compile. Declaring a surface the routable
 * binding cannot actually answer is the exact failure the honest-surfaces
 * contract exists to prevent, so it is checked over the wire rather than
 * inferred from the array.
 */
const DECLARED_SURFACE_ROUTES: ReadonlyArray<[DataPlaneSurface, string]> = [
  ["live", "/live"],
  ["overview", "/overview?days=7"],
  ["sessions", "/sessions"],
  ["session", "/sessions/claude-session"],
  ["sessionOutcome", "/sessions/claude-session/outcome"],
  ["replay", "/replay/claude-session"],
  ["settings", "/settings"],
  ["developerModel", "/developer-model?days=7"],
  ["interventions", "/interventions"],
  ["integrations", "/integrations"],
];

/** The two the plane does NOT declare, and the route that must say so. */
const ABSENT_SURFACE_ROUTES: ReadonlyArray<[DataPlaneSurface, string]> = [
  ["deliveryHealth", "/delivery-health"],
  ["publication", "/public-presence/manifest"],
];

/**
 * A session with `rows` `tool.call` events.
 *
 * `tool.call` is counted by BOTH per-session preflights, the outcome one and
 * the replay one (`REPLAY_KIND_PREDICATE`), so one fixture serves both budgets
 * and the two routes are compared on the same shape of session.
 *
 * Inserted through one prepared statement in a single transaction rather than
 * through `appendLocalEvent`, because ten thousand hook-shaped appends would
 * dominate this file's runtime and the projection under test reads
 * `local_event` directly. The `session.start` still goes through the real
 * append so the `local_session` row, and with it the displayability gate, is
 * built the way the product builds it.
 */
function seededWithToolCallRows(rows: number): string {
  const dir = directory();
  appendLocalEvent(
    {
      kind: "session.start",
      eventId: "big-start",
      sessionId: "big-session",
      at: "2026-08-01T10:00:00.000Z",
      repoId: REPO_A,
      repoLabel: "seorak",
      agent: "claude-code",
      agentVersion: "1.0.0",
    },
    dir,
  );
  const database = openLocalHistory(dir);
  try {
    database.exec("BEGIN");
    const insert = database.prepare(
      `INSERT INTO local_event
         (event_id, session_id, kind, at, payload_json, captured_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < rows; index += 1) {
      const at = "2026-08-01T10:00:01.000Z";
      insert.run(
        `big-call-${index}`,
        "big-session",
        "tool.call",
        at,
        JSON.stringify({
          kind: "tool.call",
          eventId: `big-call-${index}`,
          sessionId: "big-session",
          at,
          toolName: "Edit",
          errored: false,
        }),
        at,
      );
    }
    database.exec("COMMIT");
  } finally {
    database.close();
  }
  return dir;
}

/** A loopback listener, so the two bindings are compared on one oversized
 *  session rather than on two different fixtures. */
async function listenLoopback(directoryPath: string): Promise<string> {
  const server = createLocalPlaneServer({
    directory: directoryPath,
    assetsDirectory: null,
  });
  planes.push({
    server,
    url: "",
    dashboardUrl: null,
    dashboardRefusal: null,
    close: () => new Promise<void>((done) => server.close(() => done())),
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("loopback plane did not bind");
  }
  return `http://127.0.0.1:${address.port}`;
}

describe("the credential gate", () => {
  it("requires operator authority on ordinary and owner-management routes", async () => {
    const { binding } = await serve(seeded());
    for (const path of OPERATOR_ROUTES) {
      const res = await ask(binding, path);
      expect(`${path} ${res.status}`).toBe(`${path} 401`);
      expect(res.headers["www-authenticate"]).toBe("Bearer");
    }
  });

  it("quarantines reserved routes and selects integration authority only on exact families", async () => {
    const { binding } = await serve(seeded());
    expect((await ask(binding, "/api/v1/period-summary?days=7")).status).toBe(401);
    expect((await ask(binding, "/mcp/private", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })).status).toBe(401);
    for (const path of [
      "/api/v1/unknown",
      "/mcp/private/child",
      "/.well-known/oauth-protected-resource/mcp/private",
      "/.well-known/oauth-authorization-server",
      "/.well-known/openid-configuration",
    ]) {
      const response = await ask(binding, path);
      expect(`${path} ${response.status}`).toBe(`${path} 404`);
      expect(response.headers["www-authenticate"]).toBeUndefined();
    }
  });

  it("refuses a wrong credential the same way it refuses an absent one", async () => {
    const { binding, credential } = await serve(seeded());
    for (const wrong of [
      "not-the-credential",
      // Same length and alphabet as a real one: the refusal is the comparison,
      // never the shape.
      "A".repeat(credential.length),
      credential.slice(0, -1),
      `${credential}x`,
    ]) {
      const res = await ask(binding, "/overview?days=7", { headers: bearer(wrong) });
      expect(res.status).toBe(401);
    }
  });

  it("admits the minted credential and answers the route contract", async () => {
    const { binding, credential } = await serve(seeded());
    const live = await ask(binding, "/live", { headers: bearer(credential) });
    expect(live.status).toBe(200);
    expect(JSON.parse(live.body)).toMatchObject({ live: expect.any(Array) });

    const overview = await ask(binding, "/overview?days=7", {
      headers: bearer(credential),
    });
    expect(overview.status).toBe(200);
    expect(JSON.parse(overview.body)).toMatchObject({ rangeDays: 7 });

    const one = await ask(binding, "/sessions/claude-session", {
      headers: bearer(credential),
    });
    expect(one.status).toBe(200);
    expect(JSON.parse(one.body)).toMatchObject({ sessionId: "claude-session" });
  });

  it("never accepts the credential from a cookie", async () => {
    // Load-bearing, not defensive. The plane skips CSRF verification on its one
    // write because a cross-site request cannot set `Authorization` without a
    // CORS preflight the plane never answers. A cookie WOULD ride along on its
    // own, so accepting one here would quietly reintroduce CSRF on a routable
    // socket.
    const { binding, credential } = await serve(seeded());
    for (const header of [
      { cookie: `authorization=Bearer ${credential}` },
      { cookie: `seorak_credential=${credential}` },
      { cookie: `session=${credential}` },
    ]) {
      const res = await ask(binding, "/live", { headers: header });
      expect(res.status).toBe(401);
      const management = await ask(binding, "/integrations", {
        method: "POST",
        headers: { ...header, origin: binding.origin, "content-type": "application/json" },
        body: "{}",
      });
      expect(management.status).toBe(401);
    }
  });

  it("refuses a credential offered under a different scheme", async () => {
    const { binding, credential } = await serve(seeded());
    for (const header of [
      { authorization: credential },
      { authorization: `Basic ${credential}` },
      { authorization: `Token ${credential}` },
      { "x-seorak-credential": credential },
    ]) {
      expect((await ask(binding, "/live", { headers: header })).status).toBe(401);
    }
  });
});

function mcpMessage(answer: Answer): Record<string, unknown> {
  if (!String(answer.headers["content-type"]).includes("text/event-stream")) {
    return JSON.parse(answer.body) as Record<string, unknown>;
  }
  const data = answer.body.split(/\r?\n/).find((line) => line.startsWith("data: "));
  if (data === undefined) throw new Error("MCP event-stream message absent");
  return JSON.parse(data.slice("data: ".length)) as Record<string, unknown>;
}

describe("mounted self-hosted private integrations", () => {
  it("issues exact-origin grants and serves HTTP and official MCP under distinct authority", async () => {
    const dir = seeded();
    const { binding, credential, origin } = await serve(
      dir,
      () => new Date(FIXTURE_NOW),
    );
    const issue = async (target: "api" | "mcp"): Promise<IntegrationCredentialIssueResult> => {
      const answer = await ask(binding, "/integrations", {
        method: "POST",
        headers: {
          ...bearer(credential),
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          apiVersion: INTEGRATION_API_VERSION,
          audience: `${origin}${target === "api" ? "/api/v1" : "/mcp/private"}`,
          scopes: ["period:read", "sessions:read", "replay:read"],
          expiresAt: new Date(FIXTURE_NOW + 24 * 60 * 60_000).toISOString(),
          rateLimit: { requestsPerMinute: 60, burst: 60 },
        }),
      });
      expect(answer.status).toBe(201);
      return JSON.parse(answer.body) as IntegrationCredentialIssueResult;
    };
    const apiCredential = await issue("api");
    const mcpCredential = await issue("mcp");
    expect(apiCredential.audience).toBe(`${origin}/api/v1`);
    expect(mcpCredential.audience).toBe(`${origin}/mcp/private`);

    const apiGet = async (path: string, token = apiCredential.secret): Promise<Answer> =>
      await ask(binding, path, { headers: bearer(token) });
    const periodAnswer = await apiGet("/api/v1/period-summary?days=7");
    const sessionsAnswer = await apiGet("/api/v1/sessions?limit=100");
    expect(periodAnswer.status).toBe(200);
    expect(sessionsAnswer.status).toBe(200);
    const period = JSON.parse(periodAnswer.body);
    const sessions = JSON.parse(sessionsAnswer.body) as {
      items: Array<{ sessionRef: string }>;
    };
    const sessionRef = sessions.items[0]!.sessionRef;
    const outcome = JSON.parse((await apiGet(
      `/api/v1/sessions/${sessionRef}/outcome`,
    )).body);
    const replay = JSON.parse((await apiGet(
      `/api/v1/sessions/${sessionRef}/replay/session-detail`,
    )).body);

    expect((await apiGet("/api/v1/period-summary?days=7", credential)).status).toBe(401);
    expect((await apiGet("/api/v1/period-summary?days=7", mcpCredential.secret)).status)
      .toBe(401);
    expect((await ask(binding, "/integrations", {
      headers: bearer(apiCredential.secret),
    })).status).toBe(401);
    for (const token of [credential, apiCredential.secret]) {
      const crossover = await ask(binding, "/mcp/private", {
        method: "POST",
        headers: {
          ...bearer(token),
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      });
      expect(crossover.status).toBe(401);
    }

    const client = new Client(
      { name: "seorak-mounted-self-hosted-test", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    const transport = new StreamableHTTPClientTransport(
      new URL(`${origin}/mcp/private`),
      {
        authProvider: { token: async () => mcpCredential.secret },
        fetch: (input, init) => tlsFetch(binding, input, init),
        onInsufficientScope: "throw",
      },
    );
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(
        PRIVATE_MCP_TOOL_NAMES,
      );
      expect((await client.callTool({
        name: "period_summary",
        arguments: { rangeDays: 7 },
      })).structuredContent).toEqual(period);
      expect((await client.callTool({
        name: "list_sessions",
        arguments: { limit: 100 },
      })).structuredContent).toEqual(sessions);
      expect((await client.callTool({
        name: "get_session_outcome",
        arguments: { sessionRef },
      })).structuredContent).toEqual(outcome);
      expect((await client.callTool({
        name: "replay_lens",
        arguments: { sessionRef, lens: "session-detail" },
      })).structuredContent).toEqual(replay);
    } finally {
      await client.close();
    }

    const legacy = await ask(binding, "/mcp/private", {
      method: "POST",
      headers: {
        authorization: `Bearer ${mcpCredential.secret}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "period_summary", arguments: { rangeDays: 7 } },
      }),
    });
    expect(legacy.status).toBe(200);
    expect((mcpMessage(legacy).result as Record<string, unknown>).structuredContent)
      .toEqual(period);
  });

  it("answers every method on the local-only resource reads exactly as it answers a path it lacks", async () => {
    const { binding, credential } = await serve(seeded());
    const shape = (answer: Answer) => ({
      status: answer.status,
      allow: answer.headers.allow,
      contentType: answer.headers["content-type"],
      body: answer.body,
    });
    for (const method of ["GET", "POST", "DELETE", "HEAD", "OPTIONS"]) {
      const unknown = shape(await ask(binding, "/api/v1/not-a-route", {
        method,
        headers: bearer(credential),
      }));
      expect(unknown.status).toBe(404);
      for (const path of [
        "/api/v1/capacity",
        "/api/v1/footprint",
        "/api/v1/resources",
        `/api/v1/sessions/ses_${"0".repeat(32)}/footprint`,
        "/api/v1/leaks",
      ]) {
        const answer = shape(await ask(binding, path, { method, headers: bearer(credential) }));
        expect({ method, path, ...answer }).toEqual({ method, path, ...unknown });
      }
    }
  });

  it("answers every method on the first-party footprint routes exactly as it answers a path it lacks, and never lists the surface", async () => {
    const { binding, credential } = await serve(seeded());
    const status = parseDataPlaneStatus(
      JSON.parse((await ask(binding, "/data-plane", { headers: bearer(credential) })).body),
    );
    expect(planeServes(status!, "footprint")).toBe(false);
    const shape = (answer: Answer) => ({
      status: answer.status,
      allow: answer.headers.allow,
      contentType: answer.headers["content-type"],
      body: answer.body,
    });
    for (const route of [
      seorakRoutes.footprint(),
      seorakRoutes.resources({ limit: 1 }),
      seorakRoutes.leaks(7),
      seorakRoutes.actions(),
    ]) {
      const url = new URL(route, "http://plane.invalid");
      const lacking = `/not-a-route${url.search}`;
      for (const method of ["GET", "POST", "DELETE", "HEAD", "OPTIONS"]) {
        // Without the operator credential and with it: neither may differ from
        // a path this binding does not have.
        for (const headers of [{}, bearer(credential)]) {
          const unknown = shape(await ask(binding, lacking, { method, headers }));
          const answer = shape(await ask(binding, route, { method, headers }));
          expect({ method, route, ...answer }).toEqual({ method, route, ...unknown });
        }
      }
    }
  });

  it("never serves the loopback plane's CSRF token, so no remote reader can make a loopback click", async () => {
    // Both bindings in one process, as the daemon runs them.
    const dir = seeded();
    const { binding, credential } = await serve(dir);
    const loopback = await listenLoopback(dir);
    const loopbackCheck = await fetch(`${loopback}${seorakRoutes.authCheck()}`);
    const loopbackToken = ((await loopbackCheck.json()) as { csrfToken: string }).csrfToken;
    expect(loopbackToken.length).toBeGreaterThanOrEqual(32);

    // Without the credential the self-hosted binding answers 401 and no token.
    const anonymous = await ask(binding, seorakRoutes.authCheck());
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.includes(loopbackToken)).toBe(false);

    // With it, the operator's own session token, which is not the loopback one.
    const operator = await ask(binding, seorakRoutes.authCheck(), { headers: bearer(credential) });
    expect(operator.status).toBe(200);
    const remoteToken = (JSON.parse(operator.body) as { csrfToken: string }).csrfToken;
    expect(remoteToken.length).toBeGreaterThanOrEqual(32);
    expect(remoteToken).not.toBe(loopbackToken);
    expect(operator.body.includes(loopbackToken)).toBe(false);

    // And the remote token does not open the loopback click.
    const click = await fetch(`${loopback}${seorakRoutes.actions()}`, {
      method: "POST",
      headers: { origin: loopback, "content-type": "application/json", "x-seorak-csrf": remoteToken },
      body: JSON.stringify({ action: "clean", resourceRef: `rsc_${"0".repeat(32)}`, fingerprint: "0".repeat(64), acknowledged: [] }),
    });
    expect(click.status).toBe(403);
    expect(await click.json()).toEqual({ error: "csrf token required" });
  });

  it("does not issue the local-only resource scopes, nor serve their reads to a credential holding them", async () => {
    const dir = seeded();
    const { binding, credential, origin } = await serve(dir, () => new Date(FIXTURE_NOW));
    for (const target of ["/api/v1", "/mcp/private"]) {
      for (const scope of ["resources:read", "footprint:read"]) {
        const answer = await ask(binding, "/integrations", {
          method: "POST",
          headers: { ...bearer(credential), origin, "content-type": "application/json" },
          body: JSON.stringify({
            apiVersion: INTEGRATION_API_VERSION,
            audience: `${origin}${target}`,
            scopes: ["sessions:read", scope],
            expiresAt: new Date(FIXTURE_NOW + 24 * 60 * 60_000).toISOString(),
            rateLimit: { requestsPerMinute: 60, burst: 60 },
          }),
        });
        expect(`${target} ${scope} ${answer.status}`).toBe(`${target} ${scope} 400`);
        expect(JSON.parse(answer.body)).toEqual({ error: `${scope} is served on the loopback binding only` });
      }
    }
    // A credential holding them anyway, made below management, still reads nothing.
    const issue = (target: "api" | "mcp"): { secret: string } => ({
      secret: createLocalIntegrationCredential({
        directory: dir,
        audience: `${origin}${target === "api" ? "/api/v1" : "/mcp/private"}`,
        scopes: ["resources:read", "footprint:read"],
        expiresAt: new Date(FIXTURE_NOW + 24 * 60 * 60_000).toISOString(),
        nowMs: FIXTURE_NOW,
      }).token,
    });
    const api = issue("api");
    const mcp = issue("mcp");
    const queryAudits = (): number => {
      const database = openLocalHistory(dir);
      try {
        return Number(
          (database.prepare("SELECT COUNT(*) AS n FROM local_integration_query_audit").get() as { n: number }).n,
        );
      } finally {
        database.close();
      }
    };
    const before = queryAudits();
    for (const path of [
      "/api/v1/capacity",
      "/api/v1/footprint",
      "/api/v1/resources",
      `/api/v1/sessions/ses_${"0".repeat(32)}/footprint`,
      "/api/v1/leaks?rangeDays=7",
    ]) {
      const answer = await ask(binding, path, { headers: bearer(api.secret) });
      expect(`${path} ${answer.status}`).toBe(`${path} 404`);
    }
    expect(queryAudits()).toBe(before);

    const rpc = async (method: string, params: Record<string, unknown>) =>
      mcpMessage(await ask(binding, "/mcp/private", {
        method: "POST",
        headers: {
          authorization: `Bearer ${mcp.secret}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }));
    const listed = (await rpc("tools/list", {})).result as { tools: Array<{ name: string }> };
    expect(listed.tools.map(({ name }) => name)).toEqual(PRIVATE_MCP_TOOL_NAMES);
    const called = await rpc("tools/call", { name: "capacity_check", arguments: {} });
    const result = called.result as { isError?: boolean; structuredContent?: unknown } | undefined;
    expect(called.error !== undefined || result?.isError === true).toBe(true);
    expect(result?.structuredContent).toBeUndefined();
  });

  it("keeps MCP methods and local discovery closed without managed metadata", async () => {
    const { binding, credential } = await serve(seeded());
    for (const method of ["GET", "DELETE"]) {
      const response = await ask(binding, "/mcp/private", {
        method,
        headers: bearer(credential),
      });
      expect(`${method} ${response.status}`).toBe(`${method} 405`);
      expect(response.headers.allow).toBe("POST");
    }
    for (const path of [
      "/.well-known/oauth-protected-resource/mcp/private",
      "/.well-known/oauth-authorization-server",
      "/.well-known/openid-configuration",
    ]) {
      const response = await ask(binding, path, { headers: bearer(credential) });
      expect(response.status).toBe(404);
      expect(response.body).not.toContain("resource_metadata");
      expect(response.body).not.toContain("authorization_servers");
    }
  });

  it("rejects position before integration authority or audit writes", async () => {
    const dir = seeded();
    const { binding, credential, origin } = await serve(
      dir,
      () => new Date(FIXTURE_NOW),
    );
    const issuedAnswer = await ask(binding, "/integrations", {
      method: "POST",
      headers: {
        ...bearer(credential),
        origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        apiVersion: INTEGRATION_API_VERSION,
        audience: `${origin}/api/v1`,
        scopes: ["period:read"],
        expiresAt: new Date(FIXTURE_NOW + 24 * 60 * 60_000).toISOString(),
        rateLimit: { requestsPerMinute: 60, burst: 60 },
      }),
    });
    const issued = JSON.parse(issuedAnswer.body) as IntegrationCredentialIssueResult;
    const authorityState = (): unknown => {
      const database = openLocalHistory(dir);
      try {
        return database.prepare(
          `SELECT
             (SELECT last_seen_ms FROM local_integration_clock WHERE singleton = 1) AS clock,
             (SELECT COUNT(*) FROM local_integration_authorization_audit) AS auth,
             (SELECT COUNT(*) FROM local_integration_query_audit) AS queries,
             (SELECT COUNT(*) FROM local_integration_credential_budget) AS token_budgets,
             (SELECT COUNT(*) FROM local_integration_route_budget) AS route_budgets`,
        ).get();
      } finally {
        database.close();
      }
    };
    const before = authorityState();

    expect((await ask(binding, "/api/v1/period-summary?days=7", {
      headers: { host: `attacker.example:${binding.port}`, ...bearer(issued.secret) },
    })).status).toBe(403);
    expect((await ask(binding, "/api/v1/period-summary?days=7", {
      headers: { origin: "null", ...bearer(issued.secret) },
    })).status).toBe(403);
    expect(authorityState()).toEqual(before);
  });
});

describe("positional hardening, re-anchored to the declared origin", () => {
  it("refuses a Host that is not the declared origin, credential or not", async () => {
    // The DNS-rebinding guard survives the move: an attacker who points their
    // own name at this address arrives with an authority the operator never
    // declared. 403 rather than 401, because nothing about the credential was
    // reached.
    const { binding, credential } = await serve(seeded());
    for (const host of ["attacker.example", `attacker.example:${binding.port}`, HOSTNAME]) {
      const res = await ask(binding, "/live", {
        headers: { host, ...bearer(credential) },
      });
      expect(`${host} ${res.status}`).toBe(`${host} 403`);
    }
  });

  it("refuses a cross-origin request and never sends a CORS header", async () => {
    const { binding, credential } = await serve(seeded());
    const cross = await ask(binding, "/live", {
      headers: { origin: "https://evil.example", ...bearer(credential) },
    });
    expect(cross.status).toBe(403);

    const same = await ask(binding, "/live", {
      headers: { origin: binding.origin, ...bearer(credential) },
    });
    expect(same.status).toBe(200);
    expect(same.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("refuses an opaque Origin before inspecting the operator credential", async () => {
    const { binding, credential } = await serve(seeded());
    const withCredential = await ask(binding, "/live", {
      headers: { origin: "null", ...bearer(credential) },
    });
    const withoutCredential = await ask(binding, "/live", {
      headers: { origin: "null" },
    });
    expect(withCredential.status).toBe(403);
    expect(withoutCredential.status).toBe(403);
    expect(withCredential.body).toBe(withoutCredential.body);
  });

  it("requires a canonical Origin, not only the declared authority", async () => {
    const { binding, credential } = await serve(seeded());
    for (const origin of [
      `${binding.origin}/path`,
      `${binding.origin}?query=1`,
      `${binding.origin}#fragment`,
      binding.origin.replace("https://", "https://user:pass@"),
      `${binding.origin}/`,
    ]) {
      const response = await ask(binding, "/live", {
        headers: { origin, ...bearer(credential) },
      });
      expect(`${origin} ${response.status}`).toBe(`${origin} 403`);
    }
  });

  it("keeps ordinary first-party writes at the one PUT /settings", async () => {
    // Integration owner POST/DELETE live in a separately classified management
    // family and do not widen ordinary route methods.
    const dir = directory();
    const { binding, credential } = await serve(dir);
    for (const method of ["POST", "PATCH", "DELETE"]) {
      const res = await ask(binding, "/live", { method, headers: bearer(credential) });
      expect(`${method} ${res.status}`).toBe(`${method} 405`);
    }
    expect(
      (
        await ask(binding, "/live", {
          method: "PUT",
          headers: { "content-type": "application/json", ...bearer(credential) },
          body: "{}",
        })
      ).status,
    ).toBe(405);

    const write = await ask(binding, "/settings", {
      method: "PUT",
      headers: { "content-type": "application/json", ...bearer(credential) },
      body: JSON.stringify({ capture: { fileLabels: true } }),
    });
    expect(write.status).toBe(200);

    expect((await ask(binding, "/integrations", {
      method: "POST",
      headers: {
        ...bearer(credential),
        origin: binding.origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "audience=forged",
    })).status).toBe(415);
    expect((await ask(binding, "/integrations", {
      method: "POST",
      headers: {
        ...bearer(credential),
        origin: "null",
        "content-type": "application/json",
      },
      body: "{}",
    })).status).toBe(403);
  });

  it("pins the transport it terminates", async () => {
    const { binding, credential } = await serve(seeded());
    const res = await ask(binding, "/health", { headers: bearer(credential) });
    expect(res.status).toBe(200);
    expect(res.headers["strict-transport-security"]).toContain("max-age=");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });
});

describe("what the self-hosted plane says about itself", () => {
  it("is a remote, self-hosted, credentialed authority the shared parser accepts", async () => {
    const { binding, credential } = await serve(seeded());
    const res = await ask(binding, "/data-plane", { headers: bearer(credential) });
    expect(res.status).toBe(200);
    const status = parseDataPlaneStatus(JSON.parse(res.body));
    expect(status).not.toBeNull();
    expect(status!.descriptor.authority).toBe("remote");
    expect(status!.descriptor.operator).toBe("self-hosted");
    expect(status!.descriptor.credentialRequired).toBe(true);
  });

  it("can never describe a billing window", async () => {
    // The structural half of "Seorak never meters a service you run". The shared
    // parser refuses a lifecycle window on a self-hosted operator, so a status
    // that carried one would not merely be impolite, it would fail to parse.
    const status = selfHostedDataPlaneStatus({ directory: seeded() });
    expect(status.lifecycle).toBeNull();
    expect(status.rebaseline).toBeNull();
    // A window that is valid ON ITS OWN, so the refusal below is about the
    // operator rather than about a malformed body.
    const window = {
      schemaVersion: DATA_PLANE_PROTOCOL_VERSION,
      phase: "none",
      paidThroughAt: null,
      remoteServiceEndsAt: null,
      hostedDeletionAt: null,
      recoveryExportAvailable: false,
      resumesExistingCopy: false,
      observedAt: new Date(0).toISOString(),
    };
    expect(
      parseDataPlaneStatus({
        ...JSON.parse(JSON.stringify(status)),
        lifecycle: window,
      }),
    ).toBeNull();
  });

  it("reports the record complete because it measured it, not because it is local", async () => {
    // The plane serves the same history.sqlite the loopback binding serves, so
    // every clause the parser demands for completeness is answered from that
    // fact: caught up, empty backlog, nothing pending, and a real acknowledged
    // instant from local history.
    const dir = seeded();
    const status = selfHostedDataPlaneStatus({ directory: dir });
    const parsed = parseDataPlaneStatus(JSON.parse(JSON.stringify(status)));
    expect(parsed).not.toBeNull();
    expect(parsed!.coverage!.state).toBe("current");
    expect(parsed!.coverage!.backlog).toEqual({ sessions: 0, hours: 0, archives: 0 });
    expect(parsed!.coverage!.synchronizedThrough).not.toBeNull();
    expect(parsed!.coverage!.managedCopyComplete).toBe(true);
    expect(planeReadsAreComplete(parsed!, "overview")).toBe(true);
    // A surface it does not serve is still not complete, whatever the coverage
    // says. `deliveryHealth` rather than `developerModel`: stage A4 closed the
    // portrait, so the plane now both declares AND answers it, and asserting it
    // incomplete would pin the pre-A4 world.
    expect(planeReadsAreComplete(parsed!, "deliveryHealth")).toBe(false);
    expect(planeReadsAreComplete(parsed!, "publication")).toBe(false);
  });

  it("claims nothing on an install with no history", async () => {
    // Honest-empty in the direction that matters: with nothing acknowledged
    // there is no completeness to assert, and the parser would refuse the claim
    // anyway.
    const status = selfHostedDataPlaneStatus({ directory: directory() });
    expect(status.coverage!.synchronizedThrough).toBeNull();
    expect(status.coverage!.managedCopyComplete).toBe(false);
    expect(parseDataPlaneStatus(JSON.parse(JSON.stringify(status)))).not.toBeNull();
  });

  it("answers EVERY surface it declares, over the routable socket", async () => {
    // A descriptor is a promise, and this is the evidence for it. Stage A4
    // asserted its three newly closed surfaces flow through
    // `LOCAL_PLANE_SURFACES` into this descriptor, but asserted it against a
    // merge that did not compile, so the claim is re-earned here rather than
    // inherited: every declared surface is fetched on the routable binding and
    // must answer, not 501.
    const { binding, credential } = await serve(seeded());
    const status = parseDataPlaneStatus(
      JSON.parse((await ask(binding, "/data-plane", { headers: bearer(credential) })).body),
    );
    expect(status).not.toBeNull();

    for (const [surface, path] of DECLARED_SURFACE_ROUTES) {
      expect(planeServes(status!, surface)).toBe(true);
      const res = await ask(binding, path, { headers: bearer(credential) });
      expect(`${surface} ${res.status}`).toBe(`${surface} 200`);
    }
    // And the declaration is exactly the set that answers: nothing extra.
    expect([...status!.descriptor.surfaces].sort()).toEqual(
      DECLARED_SURFACE_ROUTES.map(([surface]) => surface).sort(),
    );
  });

  it("names ITSELF on the surfaces it does NOT declare", async () => {
    const { binding, credential } = await serve(seeded());
    const status = parseDataPlaneStatus(
      JSON.parse((await ask(binding, "/data-plane", { headers: bearer(credential) })).body),
    );
    for (const [surface, path] of ABSENT_SURFACE_ROUTES) {
      expect(planeServes(status!, surface)).toBe(false);
      const res = await ask(binding, path, { headers: bearer(credential) });
      expect(`${surface} ${res.status}`).toBe(`${surface} 501`);
      // The body names the binding the request actually arrived on, not the
      // loopback plane it shares a database with.
      expect(JSON.parse(res.body)).toMatchObject({
        surface,
        authority: "remote",
        operator: "self-hosted",
      });
    }
  });
});

describe("closing it beside the loopback plane", () => {
  it("leaves the loopback plane folding on the projection thread", async () => {
    const dir = seeded();
    const loopback = await startLocalPlane({
      port: await freePort(),
      directory: dir,
      assetsDirectory: null,
    });
    planes.push(loopback);
    const { binding, credential } = await serve(dir);
    vi.mocked(buildLocalOverview).mockClear();
    const remote = await ask(binding, "/overview?days=7", { headers: bearer(credential) });
    expect(remote.status).toBe(200);

    // The daemon shuts down in this order.
    await planes.pop()!.close();

    const local = await fetch(`${loopback.url}/overview?days=30`);
    expect(local.status).toBe(200);
    expect(buildLocalOverview).not.toHaveBeenCalled();
  });
});

describe("closing it while a client is connected", () => {
  it("does not wait for a client that never finishes its TLS handshake", async () => {
    const dir = directory();
    const { binding } = await bindingFor(dir);
    const plane = await startSelfHostedPlane(binding, { directory: dir, assetsDirectory: null });
    const accepted = once(plane.server, "connection");
    const client = connect({ host: "127.0.0.1", port: binding.port });
    client.on("error", () => {});
    try {
      // The server has the socket and will never hear another byte on it.
      await accepted;
      const closed = plane.close().then(() => "closed");
      // Node gives up on a handshake after two minutes. This gives up on Node.
      expect(await Promise.race([closed, delay(10_000, "held open", { ref: false })])).toBe("closed");
    } finally {
      client.destroy();
    }
  });

  it("gives the request it had already started on 250 ms to be answered", async () => {
    const dir = seeded();
    const { binding, credential } = await bindingFor(dir);
    const plane = await startSelfHostedPlane(binding, { directory: dir, assetsDirectory: null });
    const started = once(plane.server, "request");
    const answer = ask(binding, "/overview?days=7", { headers: bearer(credential) });
    await started;
    // This clock moves only when told to, so a slow machine does not end the wait.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const closed = plane.close();
      vi.advanceTimersByTime(249);
      expect((await answer).status).toBe(200);
      vi.advanceTimersByTime(1);
      await closed;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("binding refuses rather than degrading", () => {
  function env(overrides: Record<string, string | undefined>): Record<string, string> {
    const base: Record<string, string> = {
      SEORAK_SELF_HOSTED_ORIGIN: "https://seorak.test:44999",
      SEORAK_SELF_HOSTED_BIND: "0.0.0.0",
      SEORAK_SELF_HOSTED_TLS_CERT: certificate.certPath,
      SEORAK_SELF_HOSTED_TLS_KEY: certificate.keyPath,
    };
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete base[key];
      else base[key] = value;
    }
    return base;
  }

  it("is off when nothing was configured", () => {
    const dir = directory();
    expect(
      resolveSelfHostedBinding(
        {},
        { credentialPath: join(dir, "self-hosted-credential"), loopbackPort: 4317 },
      ),
    ).toBeNull();
  });

  it.each([
    ["SEORAK_SELF_HOSTED_ORIGIN"],
    ["SEORAK_SELF_HOSTED_BIND"],
    ["SEORAK_SELF_HOSTED_TLS_CERT"],
    ["SEORAK_SELF_HOSTED_TLS_KEY"],
  ])("throws rather than binding when %s alone is missing", (missing) => {
    // A partially configured remote plane is the one outcome this stage must not
    // produce. There is no "bind anyway and warn".
    const dir = directory();
    mintSelfHostedCredential(join(dir, "self-hosted-credential"));
    expect(() =>
      resolveSelfHostedBinding(env({ [missing]: undefined }), {
        credentialPath: join(dir, "self-hosted-credential"),
        loopbackPort: 4317,
      }),
    ).toThrow(/partially configured/);
  });

  it("refuses a plaintext origin outright", () => {
    const dir = directory();
    mintSelfHostedCredential(join(dir, "self-hosted-credential"));
    expect(() =>
      resolveSelfHostedBinding(
        env({ SEORAK_SELF_HOSTED_ORIGIN: "http://seorak.test:44999" }),
        { credentialPath: join(dir, "self-hosted-credential"), loopbackPort: 4317 },
      ),
    ).toThrow(/https/);
  });

  it("refuses to bind with no operator credential minted", () => {
    const dir = directory();
    expect(() =>
      resolveSelfHostedBinding(env({}), {
        credentialPath: join(dir, "self-hosted-credential"),
        loopbackPort: 4317,
      }),
    ).toThrow(/seorak remote credential/);
  });

  it("refuses a credential anyone else on the machine can read", () => {
    const dir = directory();
    const path = join(dir, "self-hosted-credential");
    mintSelfHostedCredential(path);
    chmodSync(path, 0o644);
    expect(() => readSelfHostedCredential(path)).toThrow(/beyond its owner/);
  });

  it("refuses a hand-written credential in place of a minted one", () => {
    // The plane mints its own because a chosen secret is only as good as the
    // operator's imagination and fails silently.
    const dir = directory();
    const path = join(dir, "self-hosted-credential");
    writeFileSync(path, "hunter2\n", { encoding: "utf8", mode: 0o600 });
    expect(() => readSelfHostedCredential(path)).toThrow(/not a minted credential/);
  });

  it("mints 256 bits at mode 0600", () => {
    const dir = directory();
    const path = join(dir, "self-hosted-credential");
    const first = mintSelfHostedCredential(path);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(readSelfHostedCredential(path)).toBe(first);
    // Rotation replaces it, which is the mitigation the design claims for a
    // leaked credential rather than merely hopes for.
    const second = mintSelfHostedCredential(path);
    expect(second).not.toBe(first);
    expect(readSelfHostedCredential(path)).toBe(second);
  });

  it("refuses a remote port that collides with the loopback plane", () => {
    const dir = directory();
    mintSelfHostedCredential(join(dir, "self-hosted-credential"));
    expect(() =>
      resolveSelfHostedBinding(
        env({ SEORAK_SELF_HOSTED_ORIGIN: "https://seorak.test:4317" }),
        { credentialPath: join(dir, "self-hosted-credential"), loopbackPort: 4317 },
      ),
    ).toThrow(/collides/);
  });
});


describe("the per-session outcome row budget", () => {

  it("refuses an oversized outcome on the routable binding", async () => {
    // Stage A4 waived this refusal because the caller owns the file it reads.
    // On a routable socket the caller is whoever holds the credential, the scan
    // is unbounded per session, and the response is a fixed handful of counts
    // either way, so a cheap request buys arbitrary work on the host.
    const dir = seededWithToolCallRows(SESSION_OUTCOME_MAX_ROWS + 1);
    const { binding, credential } = await serve(dir);
    const res = await ask(binding, "/sessions/big-session/outcome", {
      headers: bearer(credential),
    });
    expect(res.status).toBe(413);
    // The SHARED refusal shape, so a client that already handles the hosted
    // plane's 413 needs no second dialect for this one.
    expect(JSON.parse(res.body)).toMatchObject({
      error: "session outcome too large",
      code: "session_outcome_limit",
      maxRows: SESSION_OUTCOME_MAX_ROWS,
      projectedRows: SESSION_OUTCOME_MAX_ROWS + 1,
    });
  });

  it("serves that SAME session in full on loopback", async () => {
    // The load-bearing half. A4's reasoning holds wherever position proves the
    // caller is the person at the keyboard, so the budget must not follow the
    // plane, only the binding. A refusal here would withhold the user's own
    // history from them on their own machine.
    const dir = seededWithToolCallRows(SESSION_OUTCOME_MAX_ROWS + 1);
    const base = await listenLoopback(dir);
    const res = await fetch(`${base}/sessions/big-session/outcome`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sessionId: "big-session" });
  });

  it("counts to the budget without paying for the scan it avoids", () => {
    // The preflight is bounded at budget + 1, so "is this too big?" never costs
    // the read it exists to refuse. Asserted at the projection so the numbers on
    // the wire are the numbers measured.
    const dir = seededWithToolCallRows(12);
    let thrown: unknown;
    try {
      buildLocalSessionOutcome("big-session", { directory: dir, rowBudget: 5 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(LocalSessionOutcomeTooLargeError);
    const refusal = thrown as LocalSessionOutcomeTooLargeError;
    expect(refusal.rowBudget).toBe(5);
    // Six, not twelve: the count stopped one past the budget.
    expect(refusal.projectedRows).toBe(6);
  });

  it("answers a session at exactly the budget rather than refusing it", () => {
    const dir = seededWithToolCallRows(8);
    expect(
      buildLocalSessionOutcome("big-session", { directory: dir, rowBudget: 8 }),
    ).toMatchObject({ sessionId: "big-session" });
  });

  it("defaults to no budget, which is what the loopback caller gets", () => {
    const dir = seededWithToolCallRows(20);
    expect(
      buildLocalSessionOutcome("big-session", { directory: dir }),
    ).toMatchObject({ sessionId: "big-session" });
  });
});


describe("the per-session replay row budget", () => {
  /**
   * The gap this closes was not a weaker bound, it was NO bound.
   *
   * `/replay/:id` passed no `rowBudget` at all, so `buildLocalReplay`'s default
   * applied and both bindings read every row of a session with no window. The
   * outcome route directly above it in `local-plane.ts` refuses exactly that
   * shape on a routable socket and its comment gives the reason: the caller is
   * whoever holds the credential, the scan is unbounded per session, and the
   * request is cheap while the work is not. None of that was ever specific to
   * outcomes, and replay reads MORE kinds than the outcome preflight does.
   */
  it("agrees with the other two budgets for the same read", () => {
    // 10,000 is written three times for this one read: here, as
    // LOCAL_PRIVATE_REPLAY_ROW_BUDGET for the integration API, and as
    // REPLAY_EVENT_ROW_BUDGET in the worker. Nothing mechanically holds the
    // three together, and the four tests below use the constant only relative to
    // itself, so any value would keep them green. This is the anchor.
    //
    // The worker's copy cannot be imported here: CLAUDE.md rule 1 forbids the
    // collector depending on the worker, and a test that reached across would
    // fail `boundaries:check`. So its value is asserted as the literal the two
    // reachable ones must equal, and the third is named rather than read.
    expect(SESSION_REPLAY_MAX_ROWS).toBe(10_000);
    expect(LOCAL_PRIVATE_REPLAY_ROW_BUDGET).toBe(SESSION_REPLAY_MAX_ROWS);
  });

  it("refuses an oversized replay on the routable binding", async () => {
    const dir = seededWithToolCallRows(SESSION_REPLAY_MAX_ROWS + 1);
    const { binding, credential } = await serve(dir);
    const res = await ask(binding, "/replay/big-session", {
      headers: bearer(credential),
    });
    expect(res.status).toBe(413);
    // The WORKER's replay refusal, field for field. It carries no `code`,
    // unlike the outcome refusal, because the hosted route answers a plain body
    // there is no `WorkerErrorCode` for; matching it exactly is what keeps this
    // from becoming a second dialect.
    expect(JSON.parse(res.body)).toMatchObject({
      error: "replay too large",
      detail:
        "This session has too many events for one honest replay. No partial timeline was returned.",
      maxRows: SESSION_REPLAY_MAX_ROWS,
      projectedRows: SESSION_REPLAY_MAX_ROWS + 1,
    });
  });

  it("serves that SAME session in full on loopback", async () => {
    // The half that must not change. Stage A4's argument is about POSITION
    // proving the caller is the person at the keyboard, and it holds here for
    // the same reason it holds for the outcome route: refusing would withhold
    // the user's own history from them on their own machine. Measured on the
    // author's real history on 2026-09-09, the largest session is 10,316 rows
    // and answering it costs 97 ms warm, so there is no latency argument on
    // this binding either.
    const dir = seededWithToolCallRows(SESSION_REPLAY_MAX_ROWS + 1);
    const base = await listenLoopback(dir);
    const res = await fetch(`${base}/replay/big-session`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sessionId: "big-session" });
  });

  it("counts to the budget without paying for the scan it avoids", () => {
    // Same preflight discipline as the outcome route: bounded at budget + 1, so
    // "is this too big?" never costs the read it exists to refuse.
    const dir = seededWithToolCallRows(12);
    let thrown: unknown;
    try {
      buildLocalReplay("big-session", { directory: dir, rowBudget: 5 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(LocalReplayTooLargeError);
    const refusal = thrown as LocalReplayTooLargeError;
    expect(refusal.rowBudget).toBe(5);
    // Six, not thirteen: the count stopped one past the budget. Thirteen is
    // what an unbounded count would report here, because the `session.start`
    // row is a replay kind too and the twelve tool.calls sit on top of it.
    expect(refusal.projectedRows).toBe(6);
  });

  it("answers a session at exactly the budget rather than refusing it", () => {
    // Eight tool.calls plus the session.start is nine replay-kind rows.
    const dir = seededWithToolCallRows(8);
    expect(
      buildLocalReplay("big-session", { directory: dir, rowBudget: 9 }),
    ).toMatchObject({ sessionId: "big-session" });
  });
});

describe("what a credentialed remote caller CANNOT reach", () => {
  const planeSource = readFileSync(
    new URL("../src/local-plane.ts", import.meta.url),
    "utf8",
  );

  it("never reaches the desktop notifier or the watch engine from a request", () => {
    // Stage A4 added local delivery: the daemon sweeps, records what crossed a
    // threshold, and posts an `osascript` banner on the host machine. Making the
    // plane routable must not turn a network request into a notification on
    // somebody's screen.
    //
    // It does not, and the reason is structural rather than careful: the two
    // functions that can fire and deliver have exactly one caller each, a daemon
    // TIMER, and neither is reachable from the request handler. The plane's
    // `/interventions` route reads the recorded ledger and evaluates nothing. So
    // the guarantee is asserted where it can actually be broken — an import.
    expect(planeSource).not.toContain("local-notify");
    expect(planeSource).not.toContain("deliverLocalIntervention");
    expect(planeSource).not.toContain("BannerQueue");
    expect(planeSource).not.toContain("sweepLocalInterventions");
    expect(planeSource).toContain("listLocalInterventions");
  });

  it("reads the intervention ledger without writing to it", async () => {
    // The read is idempotent: asking twice records nothing and fires nothing,
    // so a poller on the routable binding cannot manufacture history.
    const { binding, credential } = await serve(seeded());
    const first = await ask(binding, "/interventions", { headers: bearer(credential) });
    const second = await ask(binding, "/interventions", { headers: bearer(credential) });
    expect(first.status).toBe(200);
    expect(second.body).toBe(first.body);
  });

  it("keeps this machine's own readings out of a remote chat answer", async () => {
    const dir = directory();
    // The plane's overview reads the real clock, so the fixture is moved to end now.
    const toNow = Date.now() - FIXTURE_NOW;
    for (const event of localHistoryFixture()) {
      appendLocalEvent({ ...event, at: new Date(Date.parse(event.at) + toNow).toISOString() }, dir);
    }
    const { binding, credential } = await serve(dir);
    const base = await listenLoopback(dir);
    const adapters = createCliChatAdapters({ directory: dir });
    const read = (answer: ChatResponse) => (answer.groundedSources ?? []).join(" ");
    /** What was read to answer: in the terminal, on loopback, and on the routable binding. */
    const asked = async (message: string) => {
      const headers = { "content-type": "application/json" };
      const post = { method: "POST", headers, body: JSON.stringify({ message }) };
      const loopback = await fetch(`${base}/chat`, post);
      const remote = await ask(binding, "/chat", {
        ...post,
        headers: { ...headers, ...bearer(credential) },
      });
      return [
        read(await answerLocalChat({ message }, { directory: dir, allowModelSynthesis: false, adapters })),
        read((await loopback.json()) as ChatResponse),
        read(JSON.parse(remote.body) as ChatResponse),
      ];
    };
    const run = "/sessions /replay/codex-session";
    for (const [question, owner, remote] of [
      ["Verify the last run", `${run} /sessions/codex-session/verify`, run],
      ["Can I start another session?", "/preflight /capacity", ""],
      ["How much quota do I have left?", "/accounts", ""],
      ["Are there any leaks?", "/footprint /capacity /leaks?rangeDays=7", ""],
      ["Which worktree is the largest?", "/footprint /capacity /resources", ""],
      ["Show the agent scoreboard", "/overview?days=7 /scoreboard?days=7", "/overview?days=7"],
      ["What are my alert thresholds?", "/interventions /settings", "/interventions /settings"],
    ] as const) {
      expect(await asked(question), question).toEqual([owner, owner, remote]);
    }
  });

  it("suggests no check of a run that a remote chat cannot make, and keeps what the talk was about", async () => {
    const dir = directory();
    const toNow = Date.now() - FIXTURE_NOW;
    for (const event of localHistoryFixture()) {
      appendLocalEvent({ ...event, at: new Date(Date.parse(event.at) + toNow).toISOString() }, dir);
    }
    const { binding, credential } = await serve(dir);
    const base = await listenLoopback(dir);
    const post = (body: object) => ({
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(credential) },
      body: JSON.stringify(body),
    });
    const remote = async (body: object) => JSON.parse((await ask(binding, "/chat", post(body))).body) as ChatResponse;
    const local = (await (
      await fetch(`${base}/chat`, { ...post({ message: "Show my latest run" }), headers: { "content-type": "application/json" } })
    ).json()) as ChatResponse;
    expect(local.suggestedFollowUps?.join()).toContain("Check verification");
    const answer = await remote({ message: "Show my latest run" });
    expect(answer.suggestedFollowUps?.join()).not.toContain("Check verification");
    const project = /^Session in (\S+)/.exec(answer.message.content)![1]!;
    const history = [{ role: "user", content: `How is ${project} doing?` }];
    expect((await remote({ message: "What did it cost?", history })).message.content).toMatch(new RegExp(`^${project} logged`));
  });

  it("can still change WHICH watches are armed, which is stated rather than denied", async () => {
    // The honest limit of the claim above. `PUT /settings` is a declared write
    // surface on both bindings, and the daemon sweep reads the notification
    // family it writes. So a credential holder cannot cause a banner NOW, but
    // can change the configuration a later daemon tick evaluates. That is the
    // same authority the loopback dashboard has over the same file, and it is
    // the authority the credential is meant to carry, not a hole in it.
    const dir = directory();
    const { binding, credential } = await serve(dir);
    const write = await ask(binding, "/settings", {
      method: "PUT",
      headers: { "content-type": "application/json", ...bearer(credential) },
      body: JSON.stringify({
        notifications: { signals: { cost_spike: { enabled: false } } },
      }),
    });
    expect(write.status).toBe(200);
    const stored = readLocalSettings(dir).notifications as {
      signals: Record<string, { enabled: boolean }>;
    };
    expect(stored.signals.cost_spike!.enabled).toBe(false);
  });
});
