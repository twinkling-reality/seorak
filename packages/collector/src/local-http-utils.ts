/**
 * Shared HTTP request helpers for local loopback/data-plane handlers.
 */
import type { IncomingMessage } from "node:http";

/** True when the request declares an `application/json` media type (ignoring parameters). */
export function isJsonContentType(req: IncomingMessage): boolean {
  const contentType = req.headers["content-type"];
  return (
    typeof contentType === "string" &&
    contentType.split(";", 1)[0]!.trim().toLowerCase() === "application/json"
  );
}

/**
 * Read at most `maxBytes` from `req`. Returns null when the body exceeds the cap,
 * ending iteration early so oversized payloads are not buffered in memory.
 */
export async function readBoundedBodyBuffer(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > maxBytes) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}
