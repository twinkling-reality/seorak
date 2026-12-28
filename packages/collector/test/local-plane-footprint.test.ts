/*
 * The first-party footprint reads on the loopback plane (ADR 011 decision 9):
 * `GET /footprint`, `GET /resources`, and `GET /leaks`, the routes the primary
 * UI's Footprint section calls. They answer the shared envelopes, with the same
 * rows, refs, and keyed fingerprints the `/api/v1` reads serve, and a cursor
 * sealed to the owner that no integration credential can open. The plane is
 * bound to an ephemeral port, never the live collector's.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseDataPlaneStatus, planeServes } from "@seorak/types/data-plane";
import {
  INTEGRATION_API_VERSION,
  seorakRoutes,
  type CapacityReading,
  type FootprintReading,
  type IntegrationCredentialIssueResult,
  type LeakFindings,
  type LocalIntegrationScope,
  type ResourcesPage,
} from "@seorak/types";
import { afterEach, describe, expect, it } from "vitest";
import { forgetKeptSaltsForTests } from "../src/git.ts";
import { createLocalPlaneServer } from "../src/local-plane.ts";
import type { LocalCapacityReader } from "../src/local-resource-queries.ts";
import { appendLocalEvent } from "../src/local-store.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import { layerFor } from "../src/resources/model.ts";
import { resourcesDatabasePath } from "../src/resources/paths.ts";
import { openResourceStore } from "../src/resources/store.ts";
import { NOW, sampleRecord } from "./fixtures/resources/records.ts";

const NOW_MS = Date.parse(NOW);
const REPO_A = "a".repeat(64);
const SESSION_A = "footprint-plane-session";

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

const readCapacity: LocalCapacityReader = (input) => capacityReading(input.requested);

/** A history with one captured session, and nothing else. */
function historyOnly(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-footprint-plane-"));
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
  return dir;
}

/** The same history, plus a ledger with two rows and one leak finding. */
function seeded(): string {
  const dir = historyOnly();
  const opened = openResourceStore({ directory: dir });
  if (!opened.ok) throw new Error(opened.reason);
  const store = opened.store;
  try {
    // A ledger with rows has finished a pass; that pass is what observedAt reads.
    store.writeState("pass", { completedAt: NOW }, NOW);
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
  return dir;
}

async function serve(dir: string): Promise<string> {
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

async function issue(base: string, scopes: readonly LocalIntegrationScope[]): Promise<string> {
  const response = await fetch(`${base}/integrations`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({
      apiVersion: INTEGRATION_API_VERSION,
      audience: `${base}/api/v1`,
      scopes,
      expiresAt: new Date(NOW_MS + 24 * 60 * 60_000).toISOString(),
      rateLimit: { requestsPerMinute: 60, burst: 60 },
    }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as IntegrationCredentialIssueResult<LocalIntegrationScope>).secret;
}

async function get(
  base: string,
  path: string,
  token?: string,
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const response = await fetch(`${base}${path}`, {
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });
  return { status: response.status, body: await response.json(), headers: response.headers };
}

const page = (body: unknown) => body as ResourcesPage;

describe("the loopback footprint surface", () => {
  it("is listed on the loopback plane's /data-plane", async () => {
    const base = await serve(historyOnly());
    const status = parseDataPlaneStatus((await get(base, seorakRoutes.localDataPlane())).body);
    expect(status).not.toBeNull();
    expect(planeServes(status!, "footprint")).toBe(true);
  });

  it("answers the shared envelopes, with the rows, refs, and fingerprints /api/v1 serves", async () => {
    const base = await serve(seeded());
    const token = await issue(base, ["footprint:read", "resources:read"]);

    const footprint = await get(base, seorakRoutes.footprint());
    expect(footprint.status).toBe(200);
    expect(footprint.headers.get("cache-control")).toBe("no-store");
    // A bare reading: no integration metadata around it.
    expect(Object.keys(footprint.body as object).sort()).toEqual(
      ["capacity", "drained", "machine", "observedAt", "projects", "volume"],
    );
    const apiFootprint = await get(base, "/api/v1/footprint", token);
    expect(footprint.body).toEqual((apiFootprint.body as { footprint: FootprintReading }).footprint);

    const resources = await get(base, seorakRoutes.resources({ limit: 100 }));
    expect(resources.status).toBe(200);
    expect(Object.keys(resources.body as object).sort()).toEqual(["nextCursor", "resources"]);
    expect(page(resources.body).resources).toHaveLength(2);
    const apiResources = await get(base, "/api/v1/resources?limit=100", token);
    expect(page(resources.body).resources).toEqual(page(apiResources.body).resources);
    expect(page(resources.body).nextCursor).toBeNull();

    const leaks = await get(base, seorakRoutes.leaks(7));
    expect(leaks.status).toBe(200);
    expect(Object.keys(leaks.body as object)).toEqual(["findings"]);
    const apiLeaks = await get(base, "/api/v1/leaks?rangeDays=7", token);
    expect((leaks.body as LeakFindings).findings).toEqual(
      (apiLeaks.body as LeakFindings).findings,
    );
    expect((leaks.body as LeakFindings).findings).toHaveLength(1);
    // The primary UI reads what a finding offers from the plane: no Prevent is built yet.
    expect((leaks.body as LeakFindings).findings[0]!.prevent).toBeNull();

    for (const answer of [footprint, resources, leaks]) {
      const json = JSON.stringify(answer.body);
      for (const local of [REPO_A, SESSION_A, "/f/a", "c".repeat(64), "d".repeat(64)]) {
        expect(json).not.toContain(local);
      }
    }
  });

  it("filters and pages /resources with a cursor sealed to the owner", async () => {
    const base = await serve(seeded());
    const first = await get(base, seorakRoutes.resources({ limit: 1 }));
    const cursor = page(first.body).nextCursor!;
    expect(cursor).toMatch(/^rcur_/);
    const second = await get(base, seorakRoutes.resources({ limit: 1, cursor }));
    expect(second.status).toBe(200);
    expect(page(second.body).nextCursor).toBeNull();
    expect(page(second.body).resources[0]!.resourceRef).not.toBe(
      page(first.body).resources[0]!.resourceRef,
    );
    const worktrees = await get(base, seorakRoutes.resources({ kinds: ["worktree"] }));
    expect(page(worktrees.body).resources.map((row) => row.kind)).toEqual(["worktree"]);
    // A cursor opens only under the filter it was issued for.
    const foreign = await get(base, seorakRoutes.resources({ limit: 1, kinds: ["worktree"], cursor }));
    expect(foreign.status).toBe(400);
    expect(foreign.body).toEqual({ error: "invalid_cursor" });
  });

  it("reads an unknown project as one with nothing recorded, still measured", async () => {
    const base = await serve(seeded());
    const unknown = `prj_${"0".repeat(32)}`;
    const footprint = await get(base, seorakRoutes.footprint(unknown));
    expect(footprint.status).toBe(200);
    const reading = footprint.body as FootprintReading;
    expect(reading.projects).toEqual([]);
    expect(reading.observedAt).toBe(NOW);
    // An integration hears the same project as never captured.
    const token = await issue(base, ["footprint:read"]);
    const api = await get(base, `/api/v1/footprint?projectRef=${unknown}`, token);
    expect(api.status).toBe(200);
    expect(api.body).toMatchObject({
      availability: { state: "unavailable", reason: "not-captured" },
      footprint: null,
    });
  });

  it("refuses an integration's cursor here, and an owner's cursor on /api/v1", async () => {
    const base = await serve(seeded());
    const token = await issue(base, ["resources:read"]);
    const owner = page((await get(base, seorakRoutes.resources({ limit: 1 }))).body).nextCursor!;
    const integration = page((await get(base, "/api/v1/resources?limit=1", token)).body).nextCursor!;

    const here = await get(base, seorakRoutes.resources({ limit: 1, cursor: integration }));
    expect(here.status).toBe(400);
    expect(here.body).toEqual({ error: "invalid_cursor" });
    const there = await get(base, `/api/v1/resources?limit=1&cursor=${encodeURIComponent(owner)}`, token);
    expect(there.status).toBe(400);
    expect(there.body).toEqual({ error: "invalid_cursor" });
    // Each still opens where it was issued.
    expect((await get(base, seorakRoutes.resources({ limit: 1, cursor: owner }))).status).toBe(200);
    expect(
      (await get(base, `/api/v1/resources?limit=1&cursor=${encodeURIComponent(integration)}`, token)).status,
    ).toBe(200);
  });

  it("refuses a flipped, truncated, or other-salt cursor as invalid_cursor", async () => {
    const dir = seeded();
    const base = await serve(dir);
    const cursor = page((await get(base, seorakRoutes.resources({ limit: 1 }))).body).nextCursor!;
    const sealed = Buffer.from(cursor.slice("rcur_".length), "base64url");
    const refused: string[] = [];
    for (const index of [0, 12, sealed.length - 1]) {
      const flipped = Buffer.from(sealed);
      flipped[index] = flipped[index]! ^ 0x01;
      refused.push(`rcur_${flipped.toString("base64url")}`);
    }
    refused.push(cursor.slice(0, -4));
    for (const value of refused) {
      const answer = await get(base, seorakRoutes.resources({ limit: 1, cursor: value }));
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
      const answer = await get(base, seorakRoutes.resources({ limit: 1, cursor }));
      expect(answer.status).toBe(400);
      expect(answer.body).toEqual({ error: "invalid_cursor" });
    } finally {
      writeFileSync(saltPath, own, "utf8");
      forgetKeptSaltsForTests();
    }
    expect((await get(base, seorakRoutes.resources({ limit: 1, cursor }))).status).toBe(200);
  });

  it("refuses malformed input with a 400", async () => {
    const base = await serve(seeded());
    for (const path of [
      "/footprint?projectRef=repo-a",
      "/footprint?other=1",
      "/resources?limit=101",
      "/resources?limit=0",
      "/resources?kinds=nope",
      "/resources?states=gone",
      "/resources?sessionRef=not-a-ref",
      "/resources?unknown=1",
      "/resources?limit=1&limit=2",
      "/leaks",
      "/leaks?rangeDays=14",
    ]) {
      const answer = await get(base, path);
      expect(answer.status, path).toBe(400);
      expect(typeof (answer.body as { error: unknown }).error, path).toBe("string");
    }
  });

  it("before the first scan says not measured, and invents nothing", async () => {
    const base = await serve(historyOnly());
    const footprint = await get(base, seorakRoutes.footprint());
    expect(footprint.status).toBe(200);
    expect(footprint.body).toEqual({
      observedAt: null,
      volume: null,
      projects: [],
      machine: { layers: [] },
      drained: [],
      capacity: null,
    });
    expect((await get(base, seorakRoutes.resources({ limit: 100 }))).body).toEqual({
      resources: [],
      nextCursor: null,
    });
    expect((await get(base, seorakRoutes.leaks(30))).body).toEqual({ findings: [] });
  });

  it("answers 501 when a ledger exists but cannot be read", async () => {
    const dir = historyOnly();
    const ledger = resourcesDatabasePath(dir);
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, "not a sqlite database");
    const base = await serve(dir);
    for (const path of [seorakRoutes.footprint(), seorakRoutes.resources({ limit: 1 }), seorakRoutes.leaks(7)]) {
      const answer = await get(base, path);
      expect(answer.status, path).toBe(501);
      expect(answer.body, path).toMatchObject({ surface: "footprint", authority: "local" });
    }
  });

  it("shows a click on its row as pending, with the requestRef and queuedAt the click answered", async () => {
    const base = await serve(seeded());
    const before = page((await get(base, seorakRoutes.resources())).body);
    const safe = before.resources.find((row) => row.fix === "clean")!;
    expect(safe.pending).toBeNull();
    const check = (await get(base, seorakRoutes.authCheck())).body as { csrfToken: string };
    const click = await fetch(`${base}${seorakRoutes.actions()}`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json", "x-seorak-csrf": check.csrfToken },
      body: JSON.stringify({ action: "clean", resourceRef: safe.resourceRef, fingerprint: safe.fingerprint, acknowledged: [] }),
    });
    expect(click.status).toBe(202);
    const queued = (await click.json()) as { requestRef: string; queuedAt: string };
    const after = page((await get(base, seorakRoutes.resources())).body);
    for (const row of after.resources) {
      expect(row.pending).toEqual(
        row.resourceRef === safe.resourceRef ? { requestRef: queued.requestRef, queuedAt: queued.queuedAt } : null,
      );
    }
  });

  it("answers only GET on the reads; POST /actions is its own route", async () => {
    const base = await serve(seeded());
    for (const [method, path] of [
      ["POST", seorakRoutes.footprint()],
      ["POST", seorakRoutes.leaks(7)],
      ["DELETE", seorakRoutes.resources()],
    ] as const) {
      const answer = await fetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json", origin: base },
        body: method === "POST" ? "{}" : null,
      });
      expect(`${method} ${path} ${answer.status}`).toBe(`${method} ${path} 405`);
    }
  });
});
