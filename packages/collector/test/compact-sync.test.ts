import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ENTITLEMENT_SCHEMA_VERSION,
  hostedCapabilitiesForAuthority,
  LOCAL_CAPABILITIES,
  type CompactSyncBatch,
  type ServerEntitlement,
  type SessionEvent,
} from "@seorak/types";
import {
  acknowledgeLocalEventMirror,
  buildCompactSyncBatch,
  drainManagedCompactSync,
} from "../src/compact-sync.ts";
import { appendLocalEvent, localHistoryCounts } from "../src/local-store.ts";
import {
  acknowledgeLocalSyncCandidate,
  buildLocalSyncCandidate,
  readLocalManagedSyncState,
} from "../src/local-sync-store.ts";
import { localArchiveKeyPath } from "../src/paths.ts";

const directories: string[] = [];

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-compact-sync-"));
  directories.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function event(kind: "start" | "end"): SessionEvent {
  return kind === "start"
    ? {
        kind: "session.start",
        eventId: "event-start",
        sessionId: "session-1",
        at: "2026-08-01T12:00:00.000Z",
        repoId: "a".repeat(64),
        repoLabel: "seorak",
        agent: "codex",
        agentVersion: "1.0.0",
      }
    : {
        kind: "session.end",
        eventId: "event-end",
        sessionId: "session-1",
        at: "2026-08-01T12:02:00.000Z",
        reason: "other",
      };
}

const TEST_NOW_MS = Date.now() + 60 * 60 * 1000;

function entitlement(plan: "free" | "pro"): ServerEntitlement {
  return {
    schemaVersion: ENTITLEMENT_SCHEMA_VERSION,
    authority: "server",
    subject: { kind: "personal", id: "owner-1" },
    plan,
    state: "active",
    revision: 1,
    issuedAt: new Date(TEST_NOW_MS).toISOString(),
    refreshAfter: new Date(TEST_NOW_MS + 6 * 60 * 60 * 1000).toISOString(),
    expiresAt: new Date(TEST_NOW_MS + 24 * 60 * 60 * 1000).toISOString(),
    local: { ...LOCAL_CAPABILITIES },
    hosted: hostedCapabilitiesForAuthority(plan, "active"),
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const health = {
  ok: true,
  compactSync: {
    currentProtocolVersion: 1,
    acceptedProtocolVersions: [1],
    limits: {
      batchBytes: 2 * 1024 * 1024,
      sessionsPerBatch: 64,
      hoursPerBatch: 24,
      archivesPerBatch: 8,
      transitionsPerBatch: 64,
      archiveCiphertextBytes: 1024 * 1024,
      modelsPerSession: 16,
      idCharacters: 256,
      labelCharacters: 255,
    },
  },
};

/** A managed plane with nothing outstanding: entitled, no window, no rebaseline. */
const dataPlane = {
  schemaVersion: 1,
  descriptor: {
    protocolVersion: 1,
    authority: "remote",
    operator: "seorak-managed",
    surfaces: ["live", "overview", "sessions"],
    credentialRequired: true,
  },
  coverage: null,
  lifecycle: null,
  rebaseline: {
    schemaVersion: 1,
    required: false,
    baselineEpoch: 0,
    reason: null,
    managedCopyEmptySince: null,
    issuedAt: "2026-08-01T12:00:00.000Z",
  },
};

describe("collector compact sync", () => {
  it.each<[string, () => Response]>([
    ["no answer", () => { throw new Error("offline"); }],
    ["a 503", () => json({ error: "owner cell unavailable" }, 503)],
    ["a 429", () => json({}, 429)],
    ["a 403", () => json({}, 403)],
    ["a body that breaks off", () => new Response(new ReadableStream({ start: (stream) => stream.error(new Error("reset")) }))],
  ])("sends no raw events when its question about compact sync gets %s", async (_name, answer) => {
    const drained = await drainManagedCompactSync({
      workerUrl: "https://worker.test",
      installationId: "install-1",
      directory: directory(),
      fetchImpl: async () => answer(),
    });
    expect(drained).toMatchObject({ kind: "unanswered", result: { blocked: true, retriable: true } });
  });

  it("reads its entitlement with the READ key, not the ingest key", async () => {
    // A hosted worker sets a read key distinct from its ingest key, and gates
    // /entitlements on the read guard. Sending the ingest key there 401s, and
    // the swallowed failure used to resolve an entitled Pro install as
    // unentitled — which routes it into the downgraded branch, where the daemon
    // acknowledges the local mirror and the shipping cursor runs to the end of
    // the log with nothing posted. Silent, total delivery loss from one header.
    const dir = directory();
    const seen: Array<string | null> = [];
    const result = await drainManagedCompactSync({
      workerUrl: "https://worker.test",
      installationId: "install-1",
      ingestKey: "ingest-token",
      readKey: "read-token",
      directory: dir,
      nowMs: TEST_NOW_MS,
      fetchImpl: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/sync/health") return json(health);
        if (path === "/entitlements") {
          const authorization = new Headers(init?.headers).get("authorization");
          seen.push(authorization);
          return authorization === "Bearer read-token"
            ? json(entitlement("pro"))
            : json({ error: "unauthorized" }, 401);
        }
        return json(null, 500);
      },
    });

    expect(seen).toEqual(["Bearer read-token"]);
    // The grant was accepted and parsed, so the install reads as entitled
    // rather than resolving against the null grant a 401 leaves behind. Caching
    // it is the observable proof: the downgraded path never gets this far.
    const cached = readLocalManagedSyncState(dir).cachedEntitlementJson;
    expect(cached).not.toBeNull();
    expect(JSON.parse(cached!)).toMatchObject({
      plan: "pro",
      hosted: { managedSync: true },
    });
    expect(result.kind).toBe("handled");
  });

  it("falls back to the ingest key when no read key is configured", async () => {
    // The one-token model: SEORAK_READ_KEY unset means reads authenticate with
    // the ingest key, so a single-token install must keep working unchanged.
    const dir = directory();
    const seen: Array<string | null> = [];
    await drainManagedCompactSync({
      workerUrl: "https://worker.test",
      installationId: "install-1",
      ingestKey: "ingest-token",
      directory: dir,
      nowMs: TEST_NOW_MS,
      fetchImpl: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/sync/health") return json(health);
        if (path === "/entitlements") {
          seen.push(new Headers(init?.headers).get("authorization"));
          return json(entitlement("free"));
        }
        return json(null, 500);
      },
    });

    expect(seen).toEqual(["Bearer ingest-token"]);
  });

  it("keeps complete local work Free and never posts it to hosted storage", async () => {
    const dir = directory();
    appendLocalEvent(event("start"), dir);
    let posts = 0;
    const result = await drainManagedCompactSync({
      workerUrl: "https://worker.test",
      installationId: "install-1",
      directory: dir,
      nowMs: TEST_NOW_MS,
      fetchImpl: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/sync/health") return json(health);
        if (path === "/entitlements") return json(entitlement("free"));
        if (init?.method === "POST") posts += 1;
        return json(null, 500);
      },
    });
    expect(result).toMatchObject({ kind: "handled", result: { blocked: false } });
    expect(posts).toBe(0);
    expect(localHistoryCounts(dir)).toMatchObject({ events: 1, pendingSessions: 1 });
  });

  it("uses a fresh Free grant without scheduled hosted requests", async () => {
    const dir = directory();
    let requests = 0;
    const fetchImpl: typeof fetch = async (url) => {
      requests += 1;
      const path = new URL(String(url)).pathname;
      return path === "/sync/health"
        ? json(health)
        : json(entitlement("free"));
    };
    const options = {
      workerUrl: "https://worker.test",
      installationId: "install-1",
      directory: dir,
      nowMs: TEST_NOW_MS,
      fetchImpl,
    };
    await drainManagedCompactSync(options);
    expect(requests).toBe(2);
    await drainManagedCompactSync(options);
    expect(requests).toBe(2);
  });

  it("encrypts archives locally and advances only on a matching receipt", async () => {
    const dir = directory();
    appendLocalEvent(event("start"), dir);
    appendLocalEvent(event("end"), dir);
    let uploaded: CompactSyncBatch | null = null;
    const result = await drainManagedCompactSync({
      workerUrl: "https://worker.test",
      installationId: "install-1",
      directory: dir,
      nowMs: TEST_NOW_MS,
      fetchImpl: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/sync/health") return json(health);
        if (path === "/entitlements") return json(entitlement("pro"));
        uploaded = JSON.parse(String(init?.body)) as CompactSyncBatch;
        return json({
          protocolVersion: 1,
          accepted: true,
          installationId: uploaded.installationId,
          sequence: uploaded.sequence,
          batchId: uploaded.batchId,
          batchSha256: uploaded.batchSha256,
          receivedAt: "2026-08-01T12:05:01.000Z",
          entitlementRevision: 1,
        });
      },
    });
    expect(result).toMatchObject({ kind: "handled", result: { blocked: false, acceptedChunks: 1 } });
    expect(uploaded).not.toBeNull();
    expect(uploaded!.archives).toHaveLength(1);
    expect(Buffer.from(uploaded!.archives[0]!.ciphertextBase64, "base64").toString("utf8")).not.toContain("session.start");
    expect(lstatSync(localArchiveKeyPath(dir)).mode & 0o777).toBe(0o600);
    expect(readLocalManagedSyncState(dir)).toMatchObject({
      mode: "compact-v1",
      nextSequence: 2,
      pendingBatchJson: null,
    });
    expect(localHistoryCounts(dir)).toMatchObject({ events: 2, pendingSessions: 0 });
  });

  it("retries the exact persisted ciphertext and never falls back after activation", async () => {
    const dir = directory();
    appendLocalEvent(event("start"), dir);
    appendLocalEvent(event("end"), dir);
    const bodies: string[] = [];
    let accept = false;
    const fetchImpl: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/sync/health") return json(health);
      if (path === "/entitlements") return json(entitlement("pro"));
      if (path === "/sync/v1/data-plane") return json(dataPlane);
      const body = String(init?.body);
      bodies.push(body);
      if (!accept) return json({ error: "compact sync rejected", code: "sync_unavailable" }, 503);
      const uploaded = JSON.parse(body) as CompactSyncBatch;
      return json({
        protocolVersion: 1,
        accepted: true,
        installationId: uploaded.installationId,
        sequence: uploaded.sequence,
        batchId: uploaded.batchId,
        batchSha256: uploaded.batchSha256,
        receivedAt: "2026-08-01T12:05:01.000Z",
        entitlementRevision: 1,
      });
    };
    const options = {
      workerUrl: "https://worker.test",
      installationId: "install-1",
      directory: dir,
      nowMs: TEST_NOW_MS,
      fetchImpl,
    };
    expect(await drainManagedCompactSync(options)).toMatchObject({
      kind: "handled",
      result: { blocked: true, retriable: true },
    });
    accept = true;
    expect(await drainManagedCompactSync(options)).toMatchObject({
      kind: "handled",
      result: { blocked: false },
    });
    expect(bodies[1]).toBe(bodies[0]);

    const offline = await drainManagedCompactSync({
      ...options,
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    expect(offline).toMatchObject({
      kind: "handled",
      result: { blocked: true, retriable: true },
    });
  });

  it("builds a contract-valid aggregate without exposing plaintext or owner selectors", () => {
    const dir = directory();
    appendLocalEvent(event("start"), dir);
    appendLocalEvent(event("end"), dir);
    const candidate = buildLocalSyncCandidate({
      directory: dir,
      nowMs: TEST_NOW_MS,
    })!;
    const batch = buildCompactSyncBatch(candidate, {
      installationId: "install-1",
      sequence: 1,
      previousBatchSha256: null,
      createdAt: "2026-08-01T12:05:00.000Z",
      directory: dir,
    });
    expect(JSON.stringify(batch)).not.toMatch(/ownerId|memberId|workspaceId/);
    expect(batch.hours).toEqual([
      expect.objectContaining({ sessionsStarted: 1, sessionsEnded: 1 }),
    ]);
  });

  it("sends the hour of an end again, one lower, when the session goes on in a later hour", () => {
    const dir = directory();
    const nowMs = Date.parse("2026-08-01T16:00:00.000Z");
    const upload = (sequence: number) => {
      const candidate = buildLocalSyncCandidate({ directory: dir, nowMs })!;
      const batch = buildCompactSyncBatch(candidate, {
        installationId: "install-1",
        sequence,
        previousBatchSha256: sequence === 1 ? null : "0".repeat(64),
        directory: dir,
      });
      acknowledgeLocalSyncCandidate(candidate, dir);
      return new Map(batch.hours.map((hour) => [hour.hour.slice(11, 13), hour]));
    };
    const endAt = event("end").at;
    const endHour = endAt.slice(11, 13);
    for (const one of [event("start"), event("end")]) appendLocalEvent(one, dir, nowMs);
    const first = upload(1).get(endHour)!;
    expect(first.sessionsEnded).toBe(1);

    // Late, from before the end: the session stays ended in that hour.
    const early = new Date(Date.parse(endAt) - 1_000).toISOString();
    appendLocalEvent({ ...event("start"), eventId: "event-early", at: early } as SessionEvent, dir, nowMs);
    const late = upload(2).get(endHour)!;
    expect(late.sessionsEnded).toBe(1);

    appendLocalEvent({ ...event("start"), eventId: "event-on", at: "2026-08-01T14:30:00.000Z" } as SessionEvent, dir, nowMs);
    const on = upload(3);
    expect(on.get(endHour)).toMatchObject({ sessionsEnded: 0, sessionsStarted: first.sessionsStarted });
    expect(on.get(endHour)!.revision).toBeGreaterThan(late.revision);

    appendLocalEvent({ ...event("end"), eventId: "event-end-on", at: "2026-08-01T14:40:00.000Z" } as SessionEvent, dir, nowMs);
    const again = upload(4);
    expect(again.get("14")).toMatchObject({ sessionsEnded: 1 });
    expect(again.has(endHour)).toBe(false);

    // A second end without anything between them moves the end to its own hour.
    appendLocalEvent({ ...event("end"), eventId: "event-end-last", at: "2026-08-01T15:05:00.000Z" } as SessionEvent, dir, nowMs);
    const moved = upload(5);
    expect([moved.get("14")?.sessionsEnded, moved.get("15")?.sessionsEnded]).toEqual([0, 1]);
  });

  it("sends the hour of a start again, one lower, when an earlier start arrives late", () => {
    const dir = directory();
    const nowMs = Date.parse("2026-08-01T16:00:00.000Z");
    const upload = (sequence: number) => {
      const candidate = buildLocalSyncCandidate({ directory: dir, nowMs })!;
      const batch = buildCompactSyncBatch(candidate, {
        installationId: "install-1",
        sequence,
        previousBatchSha256: sequence === 1 ? null : "0".repeat(64),
        directory: dir,
      });
      acknowledgeLocalSyncCandidate(candidate, dir);
      return new Map(batch.hours.map((hour) => [hour.hour.slice(11, 13), hour]));
    };
    const start = (eventId: string, at: string) =>
      appendLocalEvent({ ...event("start"), eventId, at } as SessionEvent, dir, nowMs);
    start("start-1", "2026-08-01T12:00:00.000Z");
    appendLocalEvent(event("end"), dir, nowMs);
    const first = upload(1).get("12")!;
    expect(first).toMatchObject({ sessionsStarted: 1, sessionsEnded: 1 });

    start("start-early", "2026-08-01T10:30:00.000Z");
    const moved = upload(2);
    expect(moved.get("10")).toMatchObject({ sessionsStarted: 1, sessionsEnded: 0 });
    expect(moved.get("12")).toMatchObject({ sessionsStarted: 0, sessionsEnded: 1 });
    expect(moved.get("12")!.revision).toBeGreaterThan(first.revision);

    // Later than the first start, so the start stays where it is and no other hour changes.
    start("start-between", "2026-08-01T11:30:00.000Z");
    const between = upload(3);
    expect([...between.keys()]).toEqual(["11"]);
    expect(between.get("11")).toMatchObject({ sessionsStarted: 0 });
  });

  it("ships a session that was resumed after its end as open, in a batch the contract accepts", () => {
    const dir = directory();
    const resumed: SessionEvent = {
      ...event("start"),
      eventId: "event-resume",
      at: "2026-08-01T12:30:00.000Z",
    } as SessionEvent;
    for (const one of [event("start"), event("end"), resumed]) appendLocalEvent(one, dir);
    const candidate = buildLocalSyncCandidate({ directory: dir, nowMs: TEST_NOW_MS })!;
    const batch = buildCompactSyncBatch(candidate, {
      installationId: "install-1",
      sequence: 1,
      previousBatchSha256: null,
      createdAt: "2026-08-01T12:35:00.000Z",
      directory: dir,
    });
    expect(batch.sessions).toEqual([
      expect.objectContaining({ status: "active", endedAt: null, lastEventAt: "2026-08-01T12:30:00.000Z" }),
    ]);
    expect(batch.liveTransitions.map((transition) => transition.kind)).toEqual([
      "session_started",
      "completed",
      "session_started",
    ]);
  });

  it("acknowledges only the compatibility mirror while SQLite remains permanent", async () => {
    const dir = directory();
    appendLocalEvent(event("start"), dir);
    const raw = `${JSON.stringify(event("start"))}\n`;
    writeFileSync(join(dir, "events.jsonl"), raw, "utf8");
    await acknowledgeLocalEventMirror(dir);
    expect(JSON.parse(readFileSync(join(dir, "events.offset"), "utf8"))).toEqual({
      version: 1,
      generation: 0,
      offset: Buffer.byteLength(raw),
    });
    expect(localHistoryCounts(dir).events).toBe(1);
  });

  it("caches /sync/health and /sync/v1/data-plane across 250ms flushes within the 5-minute TTL", async () => {
    const dir = directory();
    appendLocalEvent(event("start"), dir, TEST_NOW_MS);
    const paths: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if (path === "/sync/health") return json(health);
      if (path === "/entitlements") return json(entitlement("pro"));
      if (path === "/sync/v1/data-plane") return json(dataPlane);
      const uploaded = JSON.parse(String(init?.body)) as CompactSyncBatch;
      return json({
        protocolVersion: 1,
        accepted: true,
        installationId: uploaded.installationId,
        sequence: uploaded.sequence,
        batchId: uploaded.batchId,
        batchSha256: uploaded.batchSha256,
        receivedAt: new Date(TEST_NOW_MS).toISOString(),
        entitlementRevision: 1,
      });
    };

    // First flush: checks health, entitlement, data-plane, and uploads the batch.
    await drainManagedCompactSync({
      workerUrl: "https://worker.test",
      installationId: "install-1",
      directory: dir,
      nowMs: TEST_NOW_MS,
      fetchImpl,
    });
    expect(paths).toEqual([
      "/sync/health",
      "/entitlements",
      "/sync/v1/data-plane",
      "/sync/v1/batches",
    ]);

    // Subsequent 250ms flushes with no new due work issue zero HTTP requests.
    paths.length = 0;
    for (let tick = 1; tick <= 10; tick += 1) {
      await drainManagedCompactSync({
        workerUrl: "https://worker.test",
        installationId: "install-1",
        directory: dir,
        nowMs: TEST_NOW_MS + tick * 250,
        fetchImpl,
      });
    }
    expect(paths).toEqual([]);

    // Also caches 404 /sync/health on legacy/self-hosted workers across rapid flushes.
    const legacyDir = directory();
    let healthProbes = 0;
    const legacyFetch: typeof fetch = async () => {
      healthProbes += 1;
      return json({ error: "not found" }, 404);
    };
    for (let tick = 0; tick < 5; tick += 1) {
      const res = await drainManagedCompactSync({
        workerUrl: "https://legacy-worker.test",
        installationId: "install-1",
        directory: legacyDir,
        nowMs: TEST_NOW_MS + tick * 250,
        fetchImpl: legacyFetch,
      });
      expect(res).toEqual({ kind: "legacy" });
    }
    expect(healthProbes).toBe(1);
  });

  it("batches up to 64 dirty sessions in one candidate for multi-agent scale", () => {
    const dir = directory();
    for (let i = 0; i < 100; i += 1) {
      appendLocalEvent(
        {
          kind: "session.start",
          eventId: `start-${i}`,
          sessionId: `session-${String(i).padStart(3, "0")}`,
          at: "2026-08-01T12:00:00.000Z",
          repoId: "a".repeat(64),
          repoLabel: "seorak",
          agent: "claude-code",
          agentVersion: "1.0.0",
        },
        dir,
        TEST_NOW_MS,
      );
    }
    const candidate = buildLocalSyncCandidate({
      directory: dir,
      nowMs: TEST_NOW_MS,
    });
    expect(candidate).not.toBeNull();
    expect(candidate!.sessions).toHaveLength(64);
    expect(candidate!.transitions).toHaveLength(64);
  });
});
