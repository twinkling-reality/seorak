/**
 * local-ingest.ts — Open Local Ingest handler (`POST /v1/ingest`, ADR 010).
 *
 * Serves authenticated local and self-hosted event ingestion for external
 * multi-agent orchestrators (Salidium, custom Python/TS harnesses) and
 * `seorak emit`. Every submitted event passes through both `parseSessionEvent`
 * (`@seorak/types/event-validation`) and `assertEmitSafe` (`./emit.ts`) before
 * a single byte is written to `history.sqlite` or `events.jsonl`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SessionEvent } from "@seorak/types";
import {
  EVENT_BATCH_BYTE_LIMIT,
  parseSessionEvent,
} from "@seorak/types/event-validation";
import { appendEvents } from "./append.ts";
import { collectorCaptureRevoked } from "./collector-lifecycle.ts";
import { assertEmitSafe } from "./emit.ts";
import { hookCaptureEnabled } from "./hook-capture.ts";
import { isPlainObject } from "./json-guards.ts";
import { isJsonContentType } from "./local-http-utils.ts";
import { collectorDir, resolveEventLogPathContext } from "./paths.ts";
import { admitOperatorRequest, type PlaneBinding } from "./plane-binding.ts";

/** Maximum HTTP body size accepted by `POST /v1/ingest` (512 KiB). */
export const LOCAL_INGEST_MAX_BODY_BYTES = EVENT_BATCH_BYTE_LIMIT;

/** Maximum number of events accepted in a single `POST /v1/ingest` batch. */
export const LOCAL_INGEST_MAX_EVENTS = 500;

const DEFAULT_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

export interface LocalIngestOptions {
  /** Collector state directory override; defaults to `collectorDir()`. */
  directory?: string;
  /** Base response headers supplied by the hosting plane. */
  headers?: Readonly<Record<string, string>>;
}

export interface LocalIngestSuccessBody {
  accepted: number;
}

function carriesRestrictedIntegrationBearer(req: IncomingMessage): boolean {
  const header = req.headers.authorization;
  if (typeof header !== "string") return false;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header.trim());
  if (match === null) return false;
  const token = match[1]!;
  return token.startsWith("srkx_") || token.startsWith("srmcp_");
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  baseHeaders: Readonly<Record<string, string>>,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  res.writeHead(status, {
    ...DEFAULT_SECURITY_HEADERS,
    ...baseHeaders,
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(`${JSON.stringify(body)}\n`);
}

async function readBoundedBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer | null> {
  const declared = req.headers["content-length"];
  if (typeof declared === "string" && /^\d+$/.test(declared.trim())) {
    const length = Number(declared.trim());
    if (Number.isFinite(length) && length > maxBytes) {
      req.resume();
      return null;
    }
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > maxBytes) {
      req.resume();
      return null;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Handle an incoming `/v1/ingest` HTTP request after positional Host/Origin
 * admission on the hosting plane.
 */
export async function handleLocalIngestRequest(
  binding: PlaneBinding,
  req: IncomingMessage,
  res: ServerResponse,
  options: LocalIngestOptions = {},
): Promise<void> {
  const baseHeaders = options.headers ?? DEFAULT_SECURITY_HEADERS;

  if (
    carriesRestrictedIntegrationBearer(req) ||
    admitOperatorRequest(binding, req) === "unauthenticated"
  ) {
    req.resume();
    writeJson(res, 401, { error: "credential required" }, baseHeaders, {
      "www-authenticate": "Bearer",
    });
    return;
  }

  if (req.method !== "POST") {
    req.resume();
    writeJson(res, 405, { error: "method not allowed" }, baseHeaders, {
      allow: "POST",
    });
    return;
  }

  if (!hookCaptureEnabled()) {
    req.resume();
    writeJson(res, 403, { error: "capture disabled" }, baseHeaders);
    return;
  }

  const directory = options.directory ?? collectorDir();
  if (collectorCaptureRevoked(directory)) {
    req.resume();
    writeJson(res, 403, { error: "capture disabled" }, baseHeaders);
    return;
  }

  if (!isJsonContentType(req)) {
    req.resume();
    writeJson(res, 415, { error: "content-type must be application/json" }, baseHeaders);
    return;
  }

  const bytes = await readBoundedBody(req, LOCAL_INGEST_MAX_BODY_BYTES);
  if (bytes === null) {
    writeJson(res, 413, { error: "ingest payload too large" }, baseHeaders);
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    writeJson(res, 400, { error: "invalid json" }, baseHeaders);
    return;
  }

  if (!isPlainObject(parsed) || !Array.isArray(parsed.events)) {
    writeJson(res, 400, { error: "invalid ingest envelope" }, baseHeaders);
    return;
  }

  const rawEvents = parsed.events;
  if (rawEvents.length > LOCAL_INGEST_MAX_EVENTS) {
    writeJson(res, 413, { error: "ingest batch exceeds event limit" }, baseHeaders);
    return;
  }

  const validEvents: SessionEvent[] = [];
  for (const item of rawEvents) {
    const validated = parseSessionEvent(item);
    if (validated === null) {
      writeJson(res, 422, { error: "invalid event" }, baseHeaders);
      return;
    }
    try {
      assertEmitSafe(validated);
    } catch {
      writeJson(res, 422, { error: "invalid event" }, baseHeaders);
      return;
    }
    validEvents.push(validated);
  }

  const paths = resolveEventLogPathContext(directory);
  if (collectorCaptureRevoked(paths.directory)) {
    writeJson(res, 403, { error: "capture disabled" }, baseHeaders);
    return;
  }

  if (validEvents.length > 0) {
    try {
      await appendEvents(validEvents, paths);
    } catch {
      writeJson(res, 500, { error: "ingest append failed" }, baseHeaders);
      return;
    }
  }

  const response: LocalIngestSuccessBody = { accepted: validEvents.length };
  writeJson(res, 200, response, baseHeaders);
}
