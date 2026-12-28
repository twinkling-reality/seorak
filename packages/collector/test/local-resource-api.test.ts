/*
 * The local-only resource reads mounted on the loopback plane (ADR 011
 * decision 7): five `/api/v1` routes and five `/mcp/private` tools over one
 * read layer, behind `resources:read` and `footprint:read`. The plane is bound
 * to an ephemeral port, never the live collector's.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  INTEGRATION_API_VERSION,
  LOCAL_PRIVATE_MCP_TOOL_NAMES,
  PRIVATE_MCP_TOOL_NAMES,
  type CapacityReading,
  type IntegrationCredentialIssueResult,
  type LocalIntegrationScope,
  type ResourcesPage,
} from "@seorak/types";
import { afterEach, describe, expect, it } from "vitest";
import { forgetKeptSaltsForTests } from "../src/git.ts";
import { createLocalPlaneServer } from "../src/local-plane.ts";
import type { LocalCapacityReader } from "../src/local-resource-queries.ts";
import { appendLocalEvent, openLocalHistory } from "../src/local-store.ts";
import { actionAuditPath, actionsDirectory } from "../src/paths.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { layerFor } from "../src/resources/model.ts";
import { openResourceStore } from "../src/resources/store.ts";
import { NOW, sampleRecord } from "./fixtures/resources/records.ts";

const NOW_MS = Date.parse(NOW);
const REPO_A = "a".repeat(64);
const SESSION_A = "resource-api-session";

const temporary: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function capacityReading(requested: number): CapacityReading {
  return {
    verdict: "go",
    requested,
    allowedNow: requested,
    binding: null,
    reasons: [],
    memory: { totalBytes: 16, availableBytes: 8, compressedBytes: 0, pressure: "normal" },
    swap: { usedBytes: 0, totalBytes: 0, growthBytesPerMinute: 0 },
    cpu: { load1m: 1, logicalCores: 8, saturatedSecondsLast15m: 0 },
    disk: { volumeFreeBytes: 50, volumeTotalBytes: 100, reclaimableSafeBytes: null },
    sessions: { live: 1, idle: 0, mcpServers: 0, perSessionMemoryBytes: null, idleHeldMemoryBytes: null },
    observedAt: NOW,
    stale: false,
  };
}

function seededDirectory(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-resource-api-"));
  temporary.push(dir);
  appendLocalEvent(
    {
      kind: "session.start",
      eventId: `${SESSION_A}-start`,
      sessionId: SESSION_A,
      at: "2026-12-06T11:00:00.000Z",
      repoId: REPO_A,
      repoLabel: "alpha",
      agent: "claude-code",
      agentVersion: "1.0.0",
    },
    dir,
  );
  const opened = openResourceStore({ directory: dir });
  if (!opened.ok) throw new Error(opened.reason);
  const store = opened.store;
  try {
    for (const [path, kind, state] of [
      ["/f/a/node_modules", "dependencies", "safe"],
      ["/f/a/.claude/worktrees/x", "worktree", "needs_review"],
    ] as const) {
      store.upsertResource(
        sampleRecord({
          resourceId: resourceIdFor(kind, { type: "path", path }),
          kind,
          repoId: REPO_A,
          repoLabel: "alpha",
          location: { type: "path", path },
          label: path.split("/").pop()!,
          layer: layerFor(kind, "project"),
          owner: {
            sessionId: SESSION_A,
            agent: "claude-code",
            attribution: "recorded",
            state: "ended",
            command: null,
          },
          classification: {
            state,
            reasons: state === "safe" ? ["restores_from_lockfile"] : ["unverified"],
            checkedAt: NOW,
            fingerprint: "c".repeat(64),
          },
          fix: state === "safe" ? "clean" : null,
        }),
      );
    }
    store.upsertLeak({
      leakId: `leak_${"e".repeat(32)}`,
      windowDays: 7,
      pattern: "seorak-compact-sync-*",
      kind: "temp_dir",
      tool: "seorak",
      repoId: REPO_A,
      repoLabel: "alpha",
      command: "node:vitest",
      sessionIds: [SESSION_A],
      confidence: "joined",
      bornPerDay: 4,
      bytesPerDay: 1_000,
      survivalRate: 0.5,
      firstSeenAt: NOW,
      lastBornAt: NOW,
      status: "open",
      fix: null,
      fingerprint: "d".repeat(64),
      computedAt: NOW,
    });
  } finally {
    store.close();
  }
  // One member the runner removed a minute ago: the footprint's drain, served content-free over both transports (U5c).
  mkdirSync(actionsDirectory(dir), { recursive: true, mode: 0o700 });
  const at = new Date(NOW_MS - 60_000).toISOString();
  const requestRef = `req_${"9".repeat(32)}`;
  const location = "/f/a/tmp/live-git-x";
  writeFileSync(
    actionAuditPath(dir),
    [
      { v: 1, at, runId: "f".repeat(16), phase: "before", requestRef, resourceId: "rsc_local", kind: "temp_dir", scope: "machine", repoId: null, action: "clean", source: "http", location, setAside: "/f/a/tmp/.seorak-reclaim-f-1", inode: 1, device: 1, privateBytes: 8_192, ledgerPrivateBytes: 4_096 },
      { v: 1, at, runId: "f".repeat(16), phase: "after", requestRef, location, outcome: "removed", reason: null, setAside: null, bytesFreed: 8_192, bytesTrashed: 0, error: null },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n",
    { mode: 0o600 },
  );
  return dir;
}

async function serve(dir: string, readCapacity: LocalCapacityReader): Promise<string> {
  const server = createLocalPlaneServer({
    directory: dir,
    assetsDirectory: null,
    integrationNow: () => new Date(NOW_MS),
    readCapacity,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("listener absent");
  return `http://127.0.0.1:${address.port}`;
}

async function issue(
  base: string,
  target: "api" | "mcp",
  scopes: readonly LocalIntegrationScope[],
): Promise<IntegrationCredentialIssueResult<LocalIntegrationScope>> {
  const response = await fetch(`${base}/integrations`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({
      apiVersion: INTEGRATION_API_VERSION,
      audience: `${base}${target === "api" ? "/api/v1" : "/mcp/private"}`,
      scopes,
      expiresAt: new Date(NOW_MS + 24 * 60 * 60_000).toISOString(),
      rateLimit: { requestsPerMinute: 60, burst: 60 },
    }),
  });
  expect(response.status).toBe(201);
  return (await response.json()) as IntegrationCredentialIssueResult<LocalIntegrationScope>;
}

async function get(base: string, token: string, path: string): Promise<{ status: number; body: unknown; headers: Headers }> {
  const response = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: response.status, body: await response.json(), headers: response.headers };
}

const RESOURCE_SCOPES: LocalIntegrationScope[] = ["resources:read", "footprint:read"];

/** Every query audit row, in order, as operation:result:status:returned_count. */
function auditRows(dir: string): string[] {
  const database = openLocalHistory(dir);
  try {
    return (
      database
        .prepare(
          "SELECT operation, result, http_status, returned_count FROM local_integration_query_audit ORDER BY audit_id",
        )
        .all() as Array<Record<string, unknown>>
    ).map((row) =>
      `${String(row.operation)}:${String(row.result)}:${String(row.http_status)}:${String(row.returned_count)}`);
  } finally {
    database.close();
  }
}

async function withMcp(base: string, secret: string, use: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client(
    { name: "seorak-resource-api-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/private`), {
    authProvider: { token: async () => secret },
    onInsufficientScope: "throw",
  });
  try {
    await client.connect(transport);
    await use(client);
  } finally {
    await client.close();
  }
}

describe("loopback resource reads", () => {
  it("serves the five reads over HTTP and MCP as one DTO each", async () => {
    const dir = seededDirectory();
    const asked: number[] = [];
    const base = await serve(dir, (input) => {
      asked.push(input.requested);
      return capacityReading(input.requested);
    });
    const api = await issue(base, "api", RESOURCE_SCOPES);
    const mcp = await issue(base, "mcp", RESOURCE_SCOPES);

    const capacity = await get(base, api.secret, "/api/v1/capacity?sessions=3");
    expect(capacity.status).toBe(200);
    expect((capacity.body as { reading: CapacityReading }).reading.requested).toBe(3);
    const footprint = await get(base, api.secret, "/api/v1/footprint");
    expect(footprint.status).toBe(200);
    expect((footprint.body as { footprint: { drained: unknown[] } }).footprint.drained).toEqual([
      { at: new Date(NOW_MS - 60_000).toISOString(), projectRef: null, layer: "temp_dir", bytesFreed: 4_096 },
    ]);
    const resources = await get(base, api.secret, "/api/v1/resources?kinds=worktree,dependencies&limit=10");
    expect(resources.status).toBe(200);
    const rows = (resources.body as { resources: Array<{ owner: { sessionRef: string } }> }).resources;
    expect(rows).toHaveLength(2);
    const sessionRef = rows[0]!.owner.sessionRef;
    expect(sessionRef).toMatch(/^ses_[0-9a-f]{32}$/);
    const session = await get(base, api.secret, `/api/v1/sessions/${sessionRef}/footprint`);
    expect(session.status).toBe(200);
    const leaks = await get(base, api.secret, "/api/v1/leaks?rangeDays=7");
    expect(leaks.status).toBe(200);
    expect((leaks.body as { findings: unknown[] }).findings).toHaveLength(1);
    // The served finding carries what it offers: no Prevent is built yet.
    expect((leaks.body as { findings: Array<{ prevent: unknown }> }).findings[0]!.prevent).toBeNull();
    for (const answer of [capacity, footprint, resources, session, leaks]) {
      expect(answer.headers.get("cache-control")).toBe("no-store");
      const json = JSON.stringify(answer.body);
      expect(json).not.toContain(REPO_A);
      expect(json).not.toContain(SESSION_A);
      expect(json).not.toContain("/f/a");
    }

    const client = new Client(
      { name: "seorak-resource-api-test", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/private`), {
      authProvider: { token: async () => mcp.secret },
      onInsufficientScope: "throw",
    });
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      expect(tools.tools.map(({ name }) => name)).toEqual([
        ...PRIVATE_MCP_TOOL_NAMES,
        ...LOCAL_PRIVATE_MCP_TOOL_NAMES,
      ]);
      for (const tool of tools.tools.filter(({ name }) =>
        (LOCAL_PRIVATE_MCP_TOOL_NAMES as readonly string[]).includes(name),
      )) {
        expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      }
      const call = async (name: string, args: Record<string, unknown>) =>
        (await client.callTool({ name, arguments: args })).structuredContent;
      expect(await call("capacity_check", { sessions: 3 })).toEqual(capacity.body);
      expect(await call("machine_footprint", {})).toEqual(footprint.body);
      expect(await call("list_resources", { kinds: ["worktree", "dependencies"], limit: 10 })).toEqual(
        resources.body,
      );
      expect(await call("session_footprint", { sessionRef })).toEqual(session.body);
      expect(await call("leak_report", { rangeDays: 7 })).toEqual(leaks.body);
    } finally {
      await client.close();
    }
    expect(asked).toEqual([3, 1, 3, 1]);

    // Each read is audited the same way over both transports, its count included.
    const footprintProjects = (footprint.body as { footprint: { projects: unknown[] } }).footprint.projects.length;
    const sessionRows = (session.body as { resources: unknown[] }).resources.length;
    const http = [
      "capacity_check:ok:200:null",
      `machine_footprint:ok:200:${footprintProjects}`,
      "list_resources:ok:200:2",
      `session_footprint:ok:200:${sessionRows}`,
      "leak_report:ok:200:1",
    ];
    expect(auditRows(dir)).toEqual([...http, ...http]);
  });

  it("spends each read from the same rate bucket over both transports", async () => {
    const dir = seededDirectory();
    const base = await serve(dir, (input) => capacityReading(input.requested));
    const api = await issue(base, "api", RESOURCE_SCOPES);
    const mcp = await issue(base, "mcp", RESOURCE_SCOPES);
    // The clock is fixed, so no bucket refills between two snapshots.
    const tokens = (): Record<string, number> => {
      const database = openLocalHistory(dir);
      try {
        return Object.fromEntries(
          (
            database.prepare("SELECT route_class, tokens FROM local_integration_route_budget").all() as Array<Record<string, unknown>>
          ).map((row) => [String(row.route_class), Number(row.tokens)]),
        );
      } finally {
        database.close();
      }
    };
    const spent = async (request: () => Promise<unknown>): Promise<string> => {
      const before = tokens();
      await request();
      const after = tokens();
      return ["read", "aggregate"]
        .filter((routeClass) => (before[routeClass] ?? 600) - (after[routeClass] ?? 600) > 0)
        .join(",");
    };
    const sessionRef = `ses_${"0".repeat(32)}`;
    const reads = [
      ["capacity_check", "/api/v1/capacity", {}],
      ["machine_footprint", "/api/v1/footprint", {}],
      ["list_resources", "/api/v1/resources", {}],
      ["session_footprint", `/api/v1/sessions/${sessionRef}/footprint`, { sessionRef }],
      ["leak_report", "/api/v1/leaks?rangeDays=7", { rangeDays: 7 }],
    ] as const;
    const overHttp: string[] = [];
    for (const [name, path] of reads) {
      overHttp.push(`${name}:${await spent(() => get(base, api.secret, path))}`);
    }
    const overMcp: string[] = [];
    await withMcp(base, mcp.secret, async (client) => {
      for (const [name, , args] of reads) {
        overMcp.push(`${name}:${await spent(() => client.callTool({ name, arguments: args }))}`);
      }
    });
    expect(overHttp).toEqual([
      "capacity_check:aggregate",
      "machine_footprint:aggregate",
      "list_resources:read",
      "session_footprint:read",
      "leak_report:read",
    ]);
    expect(overMcp).toEqual(overHttp);
  });

  it("audits a cursor that does not open as one protocol error over both transports", async () => {
    const dir = seededDirectory();
    const base = await serve(dir, (input) => capacityReading(input.requested));
    const api = await issue(base, "api", RESOURCE_SCOPES);
    const mcp = await issue(base, "mcp", RESOURCE_SCOPES);
    const bad = `rcur_${"A".repeat(24)}`;
    const answer = await get(base, api.secret, `/api/v1/resources?cursor=${bad}`);
    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({ error: "invalid_cursor" });
    await withMcp(base, mcp.secret, async (client) => {
      const called = await client.callTool({ name: "list_resources", arguments: { cursor: bad } });
      expect(called.isError).toBe(true);
      expect(called.structuredContent).toBeUndefined();
    });
    expect(auditRows(dir).map((row) => row.split(":").slice(0, 2).join(":"))).toEqual([
      "list_resources:protocol_error",
      "list_resources:protocol_error",
    ]);
  });

  it("denies every local-only read to a credential limited to a project or dates at authorization", async () => {
    const dir = seededDirectory();
    const asked: number[] = [];
    const base = await serve(dir, (input) => {
      asked.push(input.requested);
      return capacityReading(input.requested);
    });
    const restrict = (
      issued: IntegrationCredentialIssueResult<LocalIntegrationScope>,
      restriction: "project" | "notBefore" | "notAfter",
    ) => {
      // Issuance already refuses these grants restricted; this is the row a
      // future path, an import, or a hand edit could still leave behind.
      const database = openLocalHistory(dir);
      try {
        const id = issued.credentialRef.slice("icr_".length);
        if (restriction === "project") {
          database.prepare("UPDATE local_integration_credential SET repo_id = ? WHERE credential_id = ?")
            .run(REPO_A, id);
        } else if (restriction === "notBefore") {
          // Each bound alone: no rule pairs them, so either one restricts.
          database.prepare("UPDATE local_integration_credential SET data_not_before = ? WHERE credential_id = ?")
            .run(new Date(NOW_MS - 7 * 86_400_000).toISOString(), id);
        } else {
          database.prepare("UPDATE local_integration_credential SET data_not_after = ? WHERE credential_id = ?")
            .run(new Date(NOW_MS).toISOString(), id);
        }
      } finally {
        database.close();
      }
      return issued;
    };
    // Every budget row: a denial must spend none of them.
    const budgets = (): string => {
      const database = openLocalHistory(dir);
      try {
        return JSON.stringify([
          database.prepare("SELECT * FROM local_integration_route_budget ORDER BY route_class").all(),
          database.prepare("SELECT * FROM local_integration_credential_budget ORDER BY credential_id").all(),
        ]);
      } finally {
        database.close();
      }
    };
    const sessionRef = `ses_${"0".repeat(32)}`;
    const restricted: string[] = [];
    for (const restriction of ["project", "notBefore", "notAfter"] as const) {
      const api = restrict(await issue(base, "api", RESOURCE_SCOPES), restriction);
      restricted.push(api.credentialRef.slice("icr_".length));
      const before = budgets();
      for (const path of [
        "/api/v1/capacity",
        "/api/v1/footprint",
        "/api/v1/resources",
        `/api/v1/sessions/${sessionRef}/footprint`,
        "/api/v1/leaks?rangeDays=7",
        "/api/v1/resources?limit=0",
      ]) {
        const answer = await get(base, api.secret, path);
        expect(`${restriction} ${path} ${answer.status}`).toBe(`${restriction} ${path} 403`);
        expect(answer.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
      }
      expect(budgets()).toBe(before);

      const mcp = restrict(await issue(base, "mcp", RESOURCE_SCOPES), restriction);
      restricted.push(mcp.credentialRef.slice("icr_".length));
      for (const [name, args] of [
        ["capacity_check", {}],
        ["machine_footprint", {}],
        ["list_resources", {}],
        ["session_footprint", { sessionRef }],
        ["leak_report", { rangeDays: 7 }],
      ] as const) {
        await withMcp(base, mcp.secret, async (client) => {
          const connected = budgets();
          await expect(client.callTool({ name, arguments: args }), `${restriction} ${name}`).rejects.toThrow();
          expect(budgets()).toBe(connected);
        });
      }
    }
    expect(asked).toEqual([]);
    // Refused before the read: nothing reached the query audit.
    expect(auditRows(dir)).toEqual([]);
    // The authorization audit records each credential's denial, once.
    const database = openLocalHistory(dir);
    try {
      const denied = (
        database
          .prepare(
            "SELECT credential_id, scope, reason FROM local_integration_authorization_audit WHERE action = 'denied' ORDER BY audit_id",
          )
          .all() as Array<Record<string, unknown>>
      ).map((row) => `${String(row.credential_id)}:${String(row.reason)}`);
      expect(denied).toEqual(restricted.map((id) => `${id}:scope`));
    } finally {
      database.close();
    }
  });

  it("pages list_resources with an opaque cursor", async () => {
    const dir = seededDirectory();
    const base = await serve(dir, (input) => capacityReading(input.requested));
    const api = await issue(base, "api", RESOURCE_SCOPES);
    const first = await get(base, api.secret, "/api/v1/resources?limit=1");
    const cursor = (first.body as { nextCursor: string }).nextCursor;
    expect(cursor).toMatch(/^rcur_/);
    const second = await get(base, api.secret, `/api/v1/resources?limit=1&cursor=${encodeURIComponent(cursor)}`);
    expect(second.status).toBe(200);
    expect((second.body as { nextCursor: string | null }).nextCursor).toBeNull();
    const foreign = await get(base, api.secret, `/api/v1/resources?limit=1&kinds=worktree&cursor=${encodeURIComponent(cursor)}`);
    expect(foreign.status).toBe(400);
  });

  it("refuses a cursor sealed under another salt, with one flipped byte, or truncated", async () => {
    const dir = seededDirectory();
    const base = await serve(dir, (input) => capacityReading(input.requested));
    const api = await issue(base, "api", RESOURCE_SCOPES);
    const first = await get(base, api.secret, "/api/v1/resources?limit=1");
    const cursor = (first.body as { nextCursor: string }).nextCursor;
    const page = (value: string) =>
      get(base, api.secret, `/api/v1/resources?limit=1&cursor=${encodeURIComponent(value)}`);

    const sealed = Buffer.from(cursor.slice("rcur_".length), "base64url");
    const refused: string[] = [];
    // One byte each in the IV, the ciphertext, and the tag.
    for (const index of [0, 12, sealed.length - 1]) {
      const flipped = Buffer.from(sealed);
      flipped[index] = flipped[index]! ^ 0x01;
      refused.push(`rcur_${flipped.toString("base64url")}`);
    }
    refused.push(cursor.slice(0, -4), `rcur_${sealed.subarray(0, 28).toString("base64url")}`);
    for (const value of refused) {
      const answer = await page(value);
      expect(answer.status, value).toBe(400);
      expect(answer.body, value).toEqual({ error: "invalid_cursor" });
    }

    // The same cursor, opened under another machine's salt, is refused the same way.
    const saltPath = join(dir, "repo-salt");
    const own = readFileSync(saltPath, "utf8");
    writeFileSync(saltPath, "cd".repeat(32), "utf8");
    // A salt once read is kept for the process; forget it so this one reads the other machine's.
    forgetKeptSaltsForTests();
    try {
      const answer = await page(cursor);
      expect(answer.status).toBe(400);
      expect(answer.body).toEqual({ error: "invalid_cursor" });
    } finally {
      writeFileSync(saltPath, own, "utf8");
      forgetKeptSaltsForTests();
    }
    // And under its own salt it still opens.
    expect((await page(cursor)).status).toBe(200);
  });

  it("needs the resource scopes, and reading them grants nothing else", async () => {
    const dir = seededDirectory();
    const base = await serve(dir, (input) => capacityReading(input.requested));
    const period = await issue(base, "api", ["period:read"]);
    for (const path of ["/api/v1/capacity", "/api/v1/resources", "/api/v1/leaks?rangeDays=7"]) {
      const answer = await get(base, period.secret, path);
      expect(answer.status, path).toBe(403);
      expect(answer.headers.get("www-authenticate")).toContain('scope="resources:read"');
    }
    const footprint = await get(base, period.secret, "/api/v1/footprint");
    expect(footprint.status).toBe(403);
    expect(footprint.headers.get("www-authenticate")).toContain('scope="footprint:read"');

    const resources = await issue(base, "api", ["resources:read"]);
    expect((await get(base, resources.secret, "/api/v1/footprint")).status).toBe(403);
    expect((await get(base, resources.secret, "/api/v1/period-summary?days=7")).status).toBe(403);
  });

  it("refuses malformed input with a 400 and audits it", async () => {
    const dir = seededDirectory();
    const base = await serve(dir, (input) => capacityReading(input.requested));
    const api = await issue(base, "api", RESOURCE_SCOPES);
    for (const path of [
      "/api/v1/capacity?sessions=0",
      "/api/v1/capacity?sessions=33",
      "/api/v1/capacity?other=1",
      "/api/v1/footprint?projectRef=repo-a",
      "/api/v1/resources?kinds=nope",
      "/api/v1/resources?states=gone",
      "/api/v1/resources?limit=101",
      "/api/v1/resources?sessionRef=not-a-ref",
      "/api/v1/resources?cursor=rcur_AAAAAAAAAAAAAAAAAAAAAAAA",
      "/api/v1/resources?unknown=1",
      "/api/v1/leaks",
      "/api/v1/leaks?rangeDays=14",
    ]) {
      expect((await get(base, api.secret, path)).status, path).toBe(400);
    }
    const database = openLocalHistory(dir);
    try {
      const results = (
        database
          .prepare("SELECT DISTINCT result FROM local_integration_query_audit")
          .all() as Array<Record<string, unknown>>
      ).map((row) => String(row.result));
      expect(results).toEqual(["protocol_error"]);
    } finally {
      database.close();
    }
  });

  it("shows a queued click as pending on its row over HTTP and MCP, one row shape everywhere", async () => {
    const dir = seededDirectory();
    const base = await serve(dir, (input) => capacityReading(input.requested));
    const api = await issue(base, "api", RESOURCE_SCOPES);
    const before = (await get(base, api.secret, "/api/v1/resources")).body as ResourcesPage;
    const safe = before.resources.find((row) => row.fix === "clean")!;
    expect(before.resources.map((row) => row.pending)).toEqual([null, null]);

    // The developer's click, as the primary UI makes it.
    const check = (await (await fetch(`${base}/auth/check`)).json()) as { csrfToken: string };
    const click = await fetch(`${base}/actions`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json", "x-seorak-csrf": check.csrfToken },
      body: JSON.stringify({ action: "clean", resourceRef: safe.resourceRef, fingerprint: safe.fingerprint, acknowledged: [] }),
    });
    expect(click.status).toBe(202);
    const queued = (await click.json()) as { requestRef: string; queuedAt: string };
    const pending = { requestRef: queued.requestRef, queuedAt: queued.queuedAt };

    const after = (await get(base, api.secret, "/api/v1/resources")).body as ResourcesPage;
    for (const row of after.resources) {
      expect(row.pending).toEqual(row.resourceRef === safe.resourceRef ? pending : null);
    }
    const sessionRef = safe.owner.sessionRef!;
    const session = (await get(base, api.secret, `/api/v1/sessions/${sessionRef}/footprint`)).body as {
      resources: ResourcesPage["resources"];
    };
    expect(session.resources.find((row) => row.resourceRef === safe.resourceRef)!.pending).toEqual(pending);

    const mcp = await issue(base, "mcp", RESOURCE_SCOPES);
    await withMcp(base, mcp.secret, async (client) => {
      const listed = (await client.callTool({ name: "list_resources", arguments: {} })).structuredContent as ResourcesPage;
      expect(listed.resources).toEqual(after.resources);
    });
  });

  it("answers only GET on the read routes", async () => {
    const dir = seededDirectory();
    const base = await serve(dir, (input) => capacityReading(input.requested));
    const response = await fetch(`${base}/api/v1/footprint`, { method: "POST" });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
  });
});
