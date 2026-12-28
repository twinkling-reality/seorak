/**
 * What the private API answers while a query is still open.
 *
 * The period query is replaced by one the test settles itself, because the cases
 * here are about the time between a request's admission and its answer, and a real
 * query is over before anything else can happen in it.
 */
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrivatePeriodDto } from "@seorak/types";
import {
  createLocalIntegrationCredential,
  LocalIntegrationAuthorityChangedError,
} from "../src/local-integration-store.ts";
import { startLocalPlane, type StartedLocalPlane } from "../src/local-plane.ts";
import { createLocalPrivateMcpResourceServer } from "../src/local-private-mcp-resource.ts";
import { ProjectionThreadClosedError } from "../src/local-projection-thread.ts";
import { queryLocalPrivatePeriod } from "../src/local-private-queries.ts";
import { openLocalHistory } from "../src/local-store.ts";

vi.mock("../src/local-private-queries.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/local-private-queries.ts")>();
  return { ...actual, queryLocalPrivatePeriod: vi.fn() };
});

interface OpenQuery {
  resolve(value: PrivatePeriodDto): void;
  reject(error: Error): void;
}

const ANSWER = {
  availability: { state: "available", reason: null },
  coverage: { includedSessionCount: 3 },
} as unknown as PrivatePeriodDto;

let directory: string;
let plane: StartedLocalPlane;
let token: string;
let queries: OpenQuery[];

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "seorak-private-http-async-"));
  const probe = createServer();
  await new Promise<void>((ready) => probe.listen(0, "127.0.0.1", ready));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((closed) => probe.close(() => closed()));
  plane = await startLocalPlane({ port, directory, assetsDirectory: null });
  token = createLocalIntegrationCredential({
    directory,
    audience: `${plane.url}/api/v1`,
    scopes: ["period:read", "sessions:read"],
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  }).token;
  queries = [];
  vi.mocked(queryLocalPrivatePeriod).mockReset().mockImplementation(
    () => new Promise((resolve, reject) => queries.push({ resolve, reject })),
  );
});

afterEach(async () => {
  for (const query of queries) query.resolve(ANSWER);
  await plane.close();
  rmSync(directory, { recursive: true, force: true });
});

function get(target: string, signal?: AbortSignal): Promise<Response> {
  return fetch(`${plane.url}${target}`, {
    headers: { authorization: `Bearer ${token}` },
    ...(signal === undefined ? {} : { signal }),
  });
}

const period = (signal?: AbortSignal) => get("/api/v1/period-summary?days=7", signal);

async function untilOpen(count: number): Promise<void> {
  await vi.waitFor(() => expect(queries).toHaveLength(count));
}

function rows(table: string, columns: string): unknown[] {
  const database = openLocalHistory(directory);
  try {
    return database
      .prepare(`SELECT ${columns} FROM ${table} ORDER BY audit_id`)
      .all()
      .map((row) => ({ ...(row as object) }));
  } finally {
    database.close();
  }
}

const audits = () =>
  rows("local_integration_query_audit", "operation, result, http_status, returned_count");
const authorized = () =>
  rows("local_integration_authorization_audit", "action, scope").filter(
    (row) => (row as { action: string }).action !== "issued",
  );

describe("a query that fails", () => {
  it("gets the same answer and audit row whether it threw before or after its first await", async () => {
    vi.mocked(queryLocalPrivatePeriod).mockImplementationOnce(() => {
      throw new Error("before");
    });
    const before = await period();
    const later = period();
    await untilOpen(1);
    queries[0]!.reject(new Error("after"));
    const after = await later;

    expect(before.status).toBe(500);
    expect(after.status).toBe(500);
    const body = await before.json();
    expect(body).toEqual({ error: "private integration query failed" });
    expect(await after.json()).toEqual(body);
    const row = {
      operation: "period_summary",
      result: "internal_error",
      http_status: 500,
      returned_count: null,
    };
    expect(audits()).toEqual([row, row]);
  });

  it("is audited over MCP as a failure of ours, and bad input as the caller's", async () => {
    const server = createLocalPrivateMcpResourceServer({
      resourceServerUrl: `${plane.url}/mcp/private`,
      directory,
      localOnlyTools: true,
    });
    const mcpToken = createLocalIntegrationCredential({
      directory,
      audience: `${plane.url}/mcp/private`,
      scopes: ["period:read", "resources:read"],
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    }).token;
    const ask = (name: string, args: object) => server.fetch(new Request(`${plane.url}/mcp/private`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${mcpToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }));
    try {
      const answer = ask("period_summary", { rangeDays: 7 });
      await untilOpen(1);
      // What a shutdown does to a fold that is under way.
      queries[0]!.reject(new ProjectionThreadClosedError());
      expect((await answer).status).toBe(200);
      expect((await ask("list_resources", { cursor: "garbage" })).status).toBe(200);
    } finally {
      await server.close();
    }
    expect(audits()).toMatchObject([
      { operation: "period_summary", result: "internal_error", http_status: 200 },
      { operation: "list_resources", result: "protocol_error", http_status: 200 },
    ]);
  });

  it("keeps a refusal a refusal when it arrives late", async () => {
    const answer = period();
    await untilOpen(1);
    queries[0]!.reject(new LocalIntegrationAuthorityChangedError());

    expect((await answer).status).toBe(409);
    expect(audits()).toMatchObject([{ result: "refused", http_status: 409 }]);
  });

  it("answers 500 when the request fails before it is admitted", async () => {
    const database = openLocalHistory(directory);
    database.exec("ALTER TABLE local_session ADD COLUMN member_id TEXT");
    database.close();

    const response = await period();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "data plane request failed" });
    expect(queries).toHaveLength(0);
    expect(audits()).toEqual([]);
  });
});

describe("a query that is still open", () => {
  it("survives a client that hangs up, and audits the read it ran", async () => {
    const client = new AbortController();
    const abandoned = period(client.signal);
    await untilOpen(1);
    client.abort();
    await expect(abandoned).rejects.toThrow();

    queries[0]!.resolve(ANSWER);
    await vi.waitFor(() =>
      expect(audits()).toEqual([
        { operation: "period_summary", result: "ok", http_status: 200, returned_count: 3 },
      ]),
    );
    expect((await get("/api/v1/sessions?limit=1")).status).toBe(200);
  });

  it("does not hold back another request of the same credential", async () => {
    const first = period();
    await untilOpen(1);
    expect((await get("/api/v1/sessions?limit=1")).status).toBe(200);
    queries[0]!.resolve(ANSWER);
    expect((await first).status).toBe(200);

    // Admitted, and so charged to the budget, in the order they arrived. A query
    // is audited when its answer is known.
    expect(authorized()).toEqual([
      { action: "authorized", scope: "period:read" },
      { action: "authorized", scope: "sessions:read" },
    ]);
    expect((audits() as { operation: string }[]).map((row) => row.operation)).toEqual([
      "list_sessions",
      "period_summary",
    ]);
  });
});
