import { createHash } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { CAPABILITY_REGISTRY, seorakRoutes, type SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { beginCollectorPurge, resolveCollectorLifecyclePaths } from "../src/collector-lifecycle.ts";
import {
  handleLocalIngestRequest,
  LOCAL_INGEST_MAX_BODY_BYTES,
  LOCAL_INGEST_MAX_EVENTS,
} from "../src/local-ingest.ts";
import { createLocalPlaneServer } from "../src/local-plane.ts";
import { openLocalHistory } from "../src/local-store.ts";
import type { SelfHostedBinding } from "../src/plane-binding.ts";

const REPO_HASH = "a".repeat(64);
const FILE_HASH = "b".repeat(64);
const DIR_HASH = "c".repeat(64);

function makeSampleEvents(): SessionEvent[] {
  return [
    {
      kind: "session.start",
      eventId: "salidium-start-001",
      sessionId: "salidium-root-001",
      at: "2026-12-01T14:00:00.000Z",
      repoId: REPO_HASH,
      repoLabel: "orchestrator-demo",
      agent: "salidium",
      agentVersion: "1.4.0",
      capabilities: CAPABILITY_REGISTRY.antigravity!,
    },
    {
      kind: "session.start",
      eventId: "salidium-start-002",
      sessionId: "salidium-worker-002",
      at: "2026-12-01T14:00:02.000Z",
      repoId: REPO_HASH,
      repoLabel: "orchestrator-demo",
      agent: "salidium",
      agentVersion: "1.4.0",
      capabilities: CAPABILITY_REGISTRY.antigravity!,
      parentSessionId: "salidium-root-001",
      rootSessionId: "salidium-root-001",
      depth: 1,
    },
    {
      kind: "tool.call",
      eventId: "salidium-tool-001",
      sessionId: "salidium-worker-002",
      at: "2026-12-01T14:00:10.000Z",
      toolName: "Edit",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      linesAdded: 14,
      linesRemoved: 3,
      fileId: FILE_HASH,
      dirId: DIR_HASH,
      fileCategory: "source",
      fileLanguage: "typescript",
    },
    {
      kind: "session.tokens",
      eventId: "salidium-tokens-001",
      sessionId: "salidium-worker-002",
      at: "2026-12-01T14:00:12.000Z",
      models: [
        {
          model: "gemini-2.5-pro",
          inputTokens: 2400,
          outputTokens: 610,
          cacheReadTokens: 5000,
          cacheWriteTokens: 0,
        },
      ],
    },
    {
      kind: "session.integrity",
      eventId: "salidium-integrity-001",
      sessionId: "salidium-worker-002",
      at: "2026-12-01T14:00:20.000Z",
      repoId: REPO_HASH,
      repoLabel: "orchestrator-demo",
      receipt: {
        status: "clean",
        editCalls: 1,
        verifiedKinds: ["test"],
        verificationRunsTotal: 1,
        verificationRunsPassed: 1,
        lastVerificationPassed: true,
        unverifiedEditsAfterCheck: 0,
        hygiene: {
          diffInspected: true,
          testFilesDeleted: 0,
          testCasesDeleted: 0,
          skipsAdded: 0,
          suppressionsAdded: 0,
          assertionsWeakened: 0,
          gateFilesModified: 0,
          emptyCatchesAdded: 0,
          editThrashFiles: 0,
        },
      },
    },
  ];
}

describe("Open Local Ingest Protocol (POST /v1/ingest)", () => {
  let sandbox: string;
  let stateDir: string;
  let server: Server | undefined;
  let baseUrl: string;
  const savedCapture = process.env.SEORAK_CAPTURE;
  const savedDir = process.env.SEORAK_DIR;
  const savedControlDir = process.env.SEORAK_CONTROL_DIR;

  beforeEach(async () => {
    sandbox = mkdtempSync(join(tmpdir(), "seorak-local-ingest-"));
    stateDir = join(sandbox, "collector");
    mkdirSync(stateDir, { recursive: true });
    process.env.SEORAK_DIR = stateDir;
    process.env.SEORAK_CONTROL_DIR = join(sandbox, "control");
    delete process.env.SEORAK_CAPTURE;

    server = createLocalPlaneServer({
      directory: stateDir,
      assetsDirectory: null,
    });
    await new Promise<void>((resolveBind, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", () => resolveBind());
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
      server = undefined;
    }
    if (savedCapture === undefined) delete process.env.SEORAK_CAPTURE;
    else process.env.SEORAK_CAPTURE = savedCapture;
    if (savedDir === undefined) delete process.env.SEORAK_DIR;
    else process.env.SEORAK_DIR = savedDir;
    if (savedControlDir === undefined) delete process.env.SEORAK_CONTROL_DIR;
    else process.env.SEORAK_CONTROL_DIR = savedControlDir;
    rmSync(sandbox, { recursive: true, force: true });
  });

  function countHistoryEvents(): number {
    const db = openLocalHistory(stateDir);
    try {
      const row = db
        .prepare("SELECT COUNT(*) AS count FROM local_event")
        .get() as { count: number };
      return row.count;
    } finally {
      db.close();
    }
  }

  it("accepts valid multi-agent DAG events on POST /v1/ingest, persists to history.sqlite + events.jsonl, and deduplicates retries", async () => {
    expect(seorakRoutes.localIngest()).toBe("/v1/ingest");
    const events = makeSampleEvents();

    const res = await fetch(`${baseUrl}${seorakRoutes.localIngest()}`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ events }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 5 });

    expect(countHistoryEvents()).toBe(5);
    const jsonlLines = readFileSync(join(stateDir, "events.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(jsonlLines).toHaveLength(5);

    // Re-submitting the same batch is idempotent in history.sqlite.
    const retry = await fetch(`${baseUrl}${seorakRoutes.localIngest()}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events }),
    });
    expect(retry.status).toBe(200);
    expect(countHistoryEvents()).toBe(5);
  });

  it("enforces method allowlist, positional origin checks, and rejects narrow srkx_/srmcp_ credentials", async () => {
    const getRes = await fetch(`${baseUrl}/v1/ingest`, { method: "GET" });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");

    const queryRes = await fetch(`${baseUrl}/v1/ingest?foo=1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events: [] }),
    });
    expect(queryRes.status).toBe(404);

    const crossOrigin = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ events: [] }),
    });
    expect(crossOrigin.status).toBe(403);

    const srkxRes = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer srkx_narrow_read_only_token",
      },
      body: JSON.stringify({ events: makeSampleEvents() }),
    });
    expect(srkxRes.status).toBe(401);
    expect(srkxRes.headers.get("www-authenticate")).toBe("Bearer");

    const srmcpRes = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer srmcp_oauth_read_token",
      },
      body: JSON.stringify({ events: makeSampleEvents() }),
    });
    expect(srmcpRes.status).toBe(401);
    expect(countHistoryEvents()).toBe(0);
  });

  it("enforces self-hosted operator bearer credential via timing-safe digest check", async () => {
    const secret = "s".repeat(43);
    const binding: SelfHostedBinding = {
      mode: "self-hosted",
      origin: "https://plane.example:8443",
      authorities: new Set(["plane.example:8443"]),
      bindAddress: "127.0.0.1",
      port: 8443,
      credentialDigest: createHash("sha256").update(secret, "utf8").digest(),
      tls: { cert: Buffer.alloc(0), key: Buffer.alloc(0) },
    };

    const callDirect = async (authHeader?: string) => {
      const payload = Buffer.from(JSON.stringify({ events: makeSampleEvents().slice(0, 1) }), "utf8");
      const req = Object.assign(Readable.from([payload]), {
        method: "POST",
        url: "/v1/ingest",
        headers: {
          "content-type": "application/json",
          ...(authHeader !== undefined ? { authorization: authHeader } : {}),
        },
      }) as unknown as IncomingMessage;

      let status = 0;
      let rawBody = "";
      const res = {
        writeHead(code: number) {
          status = code;
          return this;
        },
        end(chunk?: string) {
          rawBody = chunk ?? "";
          return this;
        },
      } as unknown as ServerResponse;

      await handleLocalIngestRequest(binding, req, res, { directory: stateDir });
      return { status, body: JSON.parse(rawBody) as Record<string, unknown> };
    };

    const unauth = await callDirect();
    expect(unauth.status).toBe(401);

    const wrong = await callDirect(`Bearer ${"w".repeat(43)}`);
    expect(wrong.status).toBe(401);

    const ok = await callDirect(`Bearer ${secret}`);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ accepted: 1 });
  });

  it("rejects schema-invalid, un-allowlisted, oversized, or capture-disabled requests with zero partial writes", async () => {
    // Wrong content-type -> 415
    const wrongType = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    expect(wrongType.status).toBe(415);

    // Invalid JSON -> 400
    const badJson = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad",
    });
    expect(badJson.status).toBe(400);

    // One valid event + one event carrying a raw prompt leak -> 422, ZERO writes!
    const valid = makeSampleEvents()[0]!;
    const leaky = {
      ...makeSampleEvents()[2]!,
      prompt: "secret code that must never land on disk",
    };
    const rejectedBatch = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events: [valid, leaky] }),
    });
    expect(rejectedBatch.status).toBe(422);
    const errText = await rejectedBatch.text();
    expect(errText).not.toContain("secret code");
    expect(existsSync(join(stateDir, "events.jsonl"))).toBe(false);

    // > 500 events -> 413
    const tooMany = Array.from({ length: LOCAL_INGEST_MAX_EVENTS + 1 }, (_, i) => ({
      kind: "session.prompt",
      eventId: `ev-${i}`,
      sessionId: "salidium-root-001",
      at: "2026-12-01T14:00:00.000Z",
    }));
    const countLimitRes = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events: tooMany }),
    });
    expect(countLimitRes.status).toBe(413);

    // > 512 KiB body -> 413
    const hugeBody = `{"events":[],"pad":"${"x".repeat(LOCAL_INGEST_MAX_BODY_BYTES + 128)}"}`;
    const sizeLimitRes = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: hugeBody,
    });
    expect(sizeLimitRes.status).toBe(413);

    // SEORAK_CAPTURE=0 -> 403
    process.env.SEORAK_CAPTURE = "0";
    const disabledRes = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events: makeSampleEvents() }),
    });
    expect(disabledRes.status).toBe(403);
    delete process.env.SEORAK_CAPTURE;

    // Purged/revoked collector state -> 403
    beginCollectorPurge(resolveCollectorLifecyclePaths(stateDir));
    const revokedRes = await fetch(`${baseUrl}/v1/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events: makeSampleEvents() }),
    });
    expect(revokedRes.status).toBe(403);
  });
});
