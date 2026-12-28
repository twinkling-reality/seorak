import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { LocalPlaneRoute } from "../local-plane-routes.ts";
import { LOOPBACK_BINDING, type PlaneBinding } from "../plane-binding.ts";

export const BASE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

export const DASHBOARD_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join("; ");

export const MAX_REQUEST_BODY_BYTES = 256 * 1024;

/**
 * Only the self-hosted binding carries HSTS. On loopback the plane speaks plain
 * HTTP by design, and pinning `http://127.0.0.1` to https would make the local
 * dashboard unreachable in the browser that saw the header.
 */
export function headersFor(binding: PlaneBinding): Record<string, string> {
  return binding.mode === "loopback"
    ? BASE_HEADERS
    : { ...BASE_HEADERS, "strict-transport-security": "max-age=31536000" };
}

export function sendJson(
  binding: PlaneBinding,
  res: ServerResponse,
  status: number,
  value: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  res.writeHead(status, {
    ...headersFor(binding),
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(`${JSON.stringify(value)}\n`);
}

/** An answer that is JSON text already. */
export function sendJsonBody(
  binding: PlaneBinding,
  res: ServerResponse,
  body: Uint8Array,
): void {
  res.writeHead(200, {
    ...headersFor(binding),
    "content-type": "application/json; charset=utf-8",
  });
  res.end(body);
}

/** The session id in a path, or null once this has refused an escape that spells no text. */
export function readSessionId(
  binding: PlaneBinding,
  res: ServerResponse,
  segment: string,
): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    sendJson(binding, res, 400, { error: "invalid session id encoding" });
    return null;
  }
}

/** A surface this plane does not serve. Names the binding it arrived on. */
export function sendUnavailable(
  binding: PlaneBinding,
  res: ServerResponse,
  surface: string,
): void {
  sendJson(binding, res, 501, {
    error: "surface unavailable on this data plane",
    surface,
    authority: binding.mode === "loopback" ? "local" : "remote",
    operator: binding.mode === "loopback" ? "local-machine" : "self-hosted",
  });
}

export function isPublicationPath(path: string): boolean {
  return path === "/public-presence" || path.startsWith("/public-presence/");
}

export function matchesIfNoneMatch(
  header: string | string[] | undefined,
  etag: string,
): boolean {
  if (header === undefined) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  for (const part of raw.split(",")) {
    const candidate = part.trim();
    if (candidate === "*" || candidate === etag || candidate === `W/${etag}`) {
      return true;
    }
  }
  return false;
}

export async function readBody(req: IncomingMessage): Promise<string | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_REQUEST_BODY_BYTES) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readBodyBytes(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer | null> {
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

export function isJsonRequest(req: IncomingMessage): boolean {
  const contentType = req.headers["content-type"];
  return (
    typeof contentType === "string" &&
    contentType.split(";", 1)[0]!.trim().toLowerCase() === "application/json"
  );
}

export function sendOperatorRequired(binding: PlaneBinding, res: ServerResponse): void {
  sendJson(binding, res, 401, { error: "credential required" }, {
    "www-authenticate": "Bearer",
  });
}

export function sendReservedRefusal(
  binding: PlaneBinding,
  res: ServerResponse,
  route: Extract<LocalPlaneRoute, { authority: "reserved-refusal" }>,
): void {
  sendJson(
    binding,
    res,
    route.status,
    { error: route.status === 405 ? "method not allowed" : "not found" },
    route.allow === undefined ? {} : { allow: route.allow },
  );
}

export function incomingHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

export async function sendFetchResponse(
  binding: PlaneBinding,
  res: ServerResponse,
  response: Response,
): Promise<void> {
  const headers: Record<string, string> = { ...headersFor(binding) };
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}

const mintedCsrfTokens = new Map<PlaneBinding["mode"], string>();

/** Per-process same-origin CSRF proof minted once per binding mode. */
export function csrfToken(binding: PlaneBinding): string {
  let token = mintedCsrfTokens.get(binding.mode);
  if (token === undefined) {
    token = randomBytes(32).toString("base64url");
    mintedCsrfTokens.set(binding.mode, token);
  }
  return token;
}

/** Whether `presented` is the loopback binding's token, compared in constant time. */
export function matchesLoopbackCsrf(presented: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(presented), digest(csrfToken(LOOPBACK_BINDING)));
}
