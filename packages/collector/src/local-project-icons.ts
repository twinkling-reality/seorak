/**
 * Loopback-only HTTP route handler for `/project-icons*` (Phase 3 Tier 1 repo icons):
 *   - GET    /project-icons          -> { available: Record<string, "custom" | "repo">, overrides: string[] }
 *   - GET    /project-icons/:repoId  -> image bytes (200) or 204 No Content when absent
 *   - PUT    /project-icons/:repoId  -> upload/replace local custom icon override (<= 128 KB)
 *   - DELETE /project-icons/:repoId  -> remove local custom icon override
 *
 * SECURITY & PRIVACY (Rule 3 + ADR 008):
 *   - Mounted ONLY on `binding.mode === "loopback"`. Self-hosted and hosted planes
 *     never expose `/project-icons*`.
 *   - Never uploads, syncs, logs, or returns local filesystem paths.
 *   - Strict `repoId` allowlist regex prevents path traversal or weird filenames.
 *   - Every repo icon candidate is resolved with `realpathSync` and must remain
 *     strictly inside the canonical `repoRoot` directory (symlink escape refused).
 *   - Strict byte ceiling (`<= 128 KB`), magic-byte / safe-SVG verification,
 *     `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and
 *     `Content-Security-Policy: default-src 'none'; sandbox` on SVG responses.
 *   - A folder that does not answer, as on a network drive that is away, is not read.
 *   - Mutating routes require Origin + loopback `x-seorak-csrf` before reading any body.
 */
import type { IncomingMessage } from "node:http";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { extname, join, sep } from "node:path";
import { sortOutHanging } from "./folder-answer.ts";
import { readBoundedBodyBuffer } from "./local-http-utils.ts";
import { projectIconsDir, repoIdentityLedgerPath } from "./paths.ts";
import { loadRegistry } from "./registry.ts";

export const MAX_PROJECT_ICON_BYTES = 128 * 1024;
export const PROJECT_ICON_REPO_ID_PATTERN = /^[a-zA-Z0-9_-]{4,128}$/;

type IconExtension = ".svg" | ".png" | ".webp" | ".ico";

const EXTENSION_CONTENT_TYPES: Record<IconExtension, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

const CONTENT_TYPE_TO_EXTENSION: Record<string, IconExtension> = {
  "image/svg+xml": ".svg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
};

const OVERRIDE_EXTENSIONS: readonly IconExtension[] = [".svg", ".png", ".webp", ".ico"];

/**
 * Deterministic priority order for well-known project icon locations inside a
 * local repository root. Every path is checked with `realpathSync` containment
 * so symlinks escaping `repoRoot` are always refused.
 */
const REPO_ICON_CANDIDATES: readonly string[] = [
  "app/icon.svg",
  "app/icon.png",
  "src/app/icon.svg",
  "src/app/icon.png",
  "public/favicon.svg",
  "public/favicon.png",
  "public/icon.svg",
  "public/icon.png",
  "public/apple-touch-icon.png",
  "assets/icon.svg",
  "assets/icon.png",
  "favicon.svg",
  "favicon.png",
  "favicon.ico",
  "packages/web/public/favicon.svg",
  "packages/web/public/favicon.png",
  "packages/web/public/icon.svg",
  "packages/web/public/icon.png",
  "apps/web/public/favicon.svg",
  "apps/web/public/favicon.png",
  "apps/web/public/icon.svg",
  "apps/web/public/icon.png",
  "web/public/favicon.svg",
  "web/public/favicon.png",
  "apps/mobile/assets/icon.png",
];

const SVG_CSP = "default-src 'none'; sandbox";

export type ProjectIconsRouteAnswer =
  | {
      kind: "json";
      status: number;
      value: unknown;
      headers?: Record<string, string>;
    }
  | {
      kind: "binary";
      status: 200;
      body: Buffer;
      contentType: string;
      headers?: Record<string, string>;
    }
  | {
      kind: "empty";
      status: 204;
      headers?: Record<string, string>;
    };

export interface ProjectIconsRouteOptions {
  directory?: string;
  csrfMatches: (presented: string) => boolean;
}

interface ResolvedIconFile {
  body: Buffer;
  ext: IconExtension;
  contentType: string;
  source: "custom" | "repo";
}

function isPngBytes(buf: Buffer): boolean {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function isWebpBytes(buf: Buffer): boolean {
  return (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

function isIcoBytes(buf: Buffer): boolean {
  if (buf.length < 6) return false;
  // Standard ICO (00 00 01 00) or CUR (00 00 02 00), or PNG-wrapped ICO
  const isClassicIco =
    buf[0] === 0x00 &&
    buf[1] === 0x00 &&
    (buf[2] === 0x01 || buf[2] === 0x02) &&
    buf[3] === 0x00;
  return isClassicIco || isPngBytes(buf);
}

function isSafeSvgBytes(buf: Buffer): boolean {
  if (buf.length === 0 || buf.length > MAX_PROJECT_ICON_BYTES) return false;
  if (buf.includes(0x00)) return false;
  const text = buf.toString("utf8");
  const lower = text.toLowerCase();
  if (!lower.includes("<svg")) return false;
  // Defense-in-depth alongside CSP sandbox and <img>-only rendering.
  if (/<script[\s>]/i.test(lower)) return false;
  if (/javascript\s*:/i.test(lower)) return false;
  return true;
}

function validateIconBytes(buf: Buffer, ext: IconExtension): boolean {
  if (buf.length === 0 || buf.length > MAX_PROJECT_ICON_BYTES) return false;
  switch (ext) {
    case ".png":
      return isPngBytes(buf);
    case ".webp":
      return isWebpBytes(buf);
    case ".ico":
      return isIcoBytes(buf);
    case ".svg":
      return isSafeSvgBytes(buf);
  }
}

function isInsideRoot(realTarget: string, realRoot: string): boolean {
  return realTarget !== realRoot && realTarget.startsWith(realRoot + sep);
}

function readContainedIconFile(
  candidatePath: string,
  realRoot: string,
  ext: IconExtension,
): Buffer | null {
  try {
    if (!existsSync(candidatePath)) return null;
    const realCandidate = realpathSync(candidatePath);
    if (!isInsideRoot(realCandidate, realRoot)) return null;
    const stat = statSync(realCandidate);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PROJECT_ICON_BYTES) return null;
    const body = readFileSync(realCandidate);
    if (!validateIconBytes(body, ext)) return null;
    return body;
  } catch {
    return null;
  }
}

function loadRepoToplevelMap(directory?: string): Map<string, string[]> {
  const byRepo = new Map<string, string[]>();
  const append = (repoId: string, toplevel: string): void => {
    if (!PROJECT_ICON_REPO_ID_PATTERN.test(repoId)) return;
    if (!toplevel || typeof toplevel !== "string") return;
    const existing = byRepo.get(repoId) ?? [];
    if (!existing.includes(toplevel)) existing.push(toplevel);
    byRepo.set(repoId, existing);
  };

  // Primary source: active local registry (`repos.json`).
  const reg = loadRegistry(directory);
  for (const [repoId, entry] of Object.entries(reg)) {
    if (entry && typeof entry.toplevel === "string") {
      append(repoId, entry.toplevel);
    }
  }

  // Secondary source: sticky repo identity ledger (`repo-identity.json`),
  // trying the most recently recorded toplevel first.
  try {
    const ledgerPath = repoIdentityLedgerPath(directory);
    if (existsSync(ledgerPath)) {
      const parsed = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
        entries?: Array<{ repoId?: unknown; toplevels?: unknown }>;
      };
      if (Array.isArray(parsed?.entries)) {
        for (const entry of parsed.entries) {
          if (typeof entry?.repoId !== "string" || !Array.isArray(entry.toplevels)) continue;
          for (let i = entry.toplevels.length - 1; i >= 0; i -= 1) {
            const candidate = entry.toplevels[i];
            if (typeof candidate === "string") append(entry.repoId, candidate);
          }
        }
      }
    }
  } catch {
    // Fault-soft: an unreadable ledger simply degrades to registry + overrides.
  }

  return byRepo;
}

function resolveCustomOverride(
  repoId: string,
  directory?: string,
): ResolvedIconFile | null {
  const dir = projectIconsDir(directory);
  if (!existsSync(dir)) return null;
  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch {
    return null;
  }
  for (const ext of OVERRIDE_EXTENSIONS) {
    const candidate = join(realDir, `${repoId}${ext}`);
    const body = readContainedIconFile(candidate, realDir, ext);
    if (body !== null) {
      return {
        body,
        ext,
        contentType: EXTENSION_CONTENT_TYPES[ext],
        source: "custom",
      };
    }
  }
  return null;
}

/** The folders of `toplevels` that answer. Only those may be read, as each read here holds the daemon. */
async function thatAnswer(toplevels: readonly string[]): Promise<string[]> {
  return (await sortOutHanging(toplevels)).there;
}

function resolveRepoDiskIcon(
  toplevels: readonly string[],
): ResolvedIconFile | null {
  for (const toplevel of toplevels) {
    let realRoot: string;
    try {
      if (!existsSync(toplevel)) continue;
      realRoot = realpathSync(toplevel);
      if (!statSync(realRoot).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const rel of REPO_ICON_CANDIDATES) {
      const ext = extname(rel).toLowerCase() as IconExtension;
      const contentType = EXTENSION_CONTENT_TYPES[ext];
      if (!contentType) continue;
      const candidate = join(realRoot, rel);
      const body = readContainedIconFile(candidate, realRoot, ext);
      if (body !== null) {
        return {
          body,
          ext,
          contentType,
          source: "repo",
        };
      }
    }
  }
  return null;
}

async function resolveProjectIcon(
  repoId: string,
  directory?: string,
): Promise<ResolvedIconFile | null> {
  const custom = resolveCustomOverride(repoId, directory);
  if (custom !== null) return custom;
  const toplevels = loadRepoToplevelMap(directory).get(repoId);
  if (!toplevels || toplevels.length === 0) return null;
  return resolveRepoDiskIcon(await thatAnswer(toplevels));
}

async function listProjectIconsInventory(directory?: string): Promise<{
  available: Record<string, "custom" | "repo">;
  overrides: string[];
}> {
  const toplevelMap = loadRepoToplevelMap(directory);
  const there = new Set(await thatAnswer([...toplevelMap.values()].flat()));
  const available: Record<string, "custom" | "repo"> = {};
  const overrides: string[] = [];

  // 1. Custom local overrides.
  const dir = projectIconsDir(directory);
  if (existsSync(dir)) {
    try {
      const realDir = realpathSync(dir);
      for (const name of readdirSync(realDir)) {
        const ext = extname(name).toLowerCase() as IconExtension;
        if (!EXTENSION_CONTENT_TYPES[ext]) continue;
        const repoId = name.slice(0, name.length - ext.length);
        if (!PROJECT_ICON_REPO_ID_PATTERN.test(repoId)) continue;
        if (available[repoId] === "custom") continue;
        const body = readContainedIconFile(join(realDir, name), realDir, ext);
        if (body !== null) {
          available[repoId] = "custom";
          overrides.push(repoId);
        }
      }
    } catch {
      // Degrade cleanly if overrides directory cannot be read.
    }
  }

  // 2. Discovered repo disk icons for all locally known repos without a custom override.
  for (const [repoId, toplevels] of toplevelMap.entries()) {
    if (available[repoId] === "custom") continue;
    if (resolveRepoDiskIcon(toplevels.filter((toplevel) => there.has(toplevel))) !== null) {
      available[repoId] = "repo";
    }
  }

  overrides.sort();
  return { available, overrides };
}

function removeExistingOverrides(repoId: string, directory?: string): void {
  const dir = projectIconsDir(directory);
  if (!existsSync(dir)) return;
  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch {
    return;
  }
  for (const ext of OVERRIDE_EXTENSIONS) {
    const target = join(realDir, `${repoId}${ext}`);
    try {
      if (existsSync(target)) {
        const realTarget = realpathSync(target);
        if (isInsideRoot(realTarget, realDir)) {
          unlinkSync(realTarget);
        }
      }
    } catch {
      // Best-effort cleanup of stale extension siblings.
    }
  }
}

function saveCustomOverride(
  repoId: string,
  ext: IconExtension,
  body: Buffer,
  directory?: string,
): void {
  const dir = projectIconsDir(directory);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const realDir = realpathSync(dir);
  removeExistingOverrides(repoId, directory);
  const finalPath = join(realDir, `${repoId}${ext}`);
  const tempPath = join(realDir, `.${repoId}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tempPath, body, { mode: 0o600 });
  renameSync(tempPath, finalPath);
}

function refuseUnread(status: number, error: string): ProjectIconsRouteAnswer {
  return { kind: "json", status, value: { error }, headers: { connection: "close" } };
}

function refuseMutatingBeforeBody(
  req: IncomingMessage,
  options: ProjectIconsRouteOptions,
): ProjectIconsRouteAnswer | null {
  if (typeof req.headers.origin !== "string") {
    return refuseUnread(403, "origin required");
  }
  const presented = req.headers["x-seorak-csrf"];
  if (typeof presented !== "string" || !options.csrfMatches(presented)) {
    return refuseUnread(403, "csrf token required");
  }
  return null;
}

function parseMediaType(req: IncomingMessage): string | null {
  const raw = req.headers["content-type"];
  if (typeof raw !== "string") return null;
  return raw.split(";", 1)[0]!.trim().toLowerCase() || null;
}

export async function handleProjectIconsRequest(
  req: IncomingMessage,
  pathname: string,
  options: ProjectIconsRouteOptions,
): Promise<ProjectIconsRouteAnswer | null> {
  const method = req.method ?? "GET";

  // GET /project-icons -> inventory of available icons and custom overrides
  if (pathname === "/project-icons") {
    if (method !== "GET") {
      return {
        kind: "json",
        status: 405,
        value: { error: "method not allowed" },
        headers: { allow: "GET" },
      };
    }
    return {
      kind: "json",
      status: 200,
      value: await listProjectIconsInventory(options.directory),
    };
  }

  const prefix = "/project-icons/";
  if (!pathname.startsWith(prefix)) return null;
  const rawSegment = pathname.slice(prefix.length);
  if (!rawSegment || rawSegment.includes("/")) {
    return { kind: "json", status: 404, value: { error: "not found" } };
  }

  let repoId: string;
  try {
    repoId = decodeURIComponent(rawSegment);
  } catch {
    return { kind: "json", status: 400, value: { error: "invalid repoId" } };
  }
  if (!PROJECT_ICON_REPO_ID_PATTERN.test(repoId)) {
    return { kind: "json", status: 400, value: { error: "invalid repoId" } };
  }

  if (method === "GET") {
    const resolved = await resolveProjectIcon(repoId, options.directory);
    if (resolved === null) {
      return { kind: "empty", status: 204 };
    }
    return {
      kind: "binary",
      status: 200,
      body: resolved.body,
      contentType: resolved.contentType,
      headers: {
        "x-seorak-icon-source": resolved.source,
        ...(resolved.ext === ".svg" ? { "content-security-policy": SVG_CSP } : {}),
      },
    };
  }

  if (method === "PUT") {
    const refused = refuseMutatingBeforeBody(req, options);
    if (refused) return refused;
    const mediaType = parseMediaType(req);
    const ext = mediaType ? CONTENT_TYPE_TO_EXTENSION[mediaType] : undefined;
    if (!ext) {
      return refuseUnread(
        415,
        "content-type must be image/png, image/svg+xml, image/webp, or image/x-icon",
      );
    }
    const body = await readBoundedBodyBuffer(req, MAX_PROJECT_ICON_BYTES);
    if (body === null) {
      return refuseUnread(413, "icon exceeds 128 KB limit");
    }
    if (!validateIconBytes(body, ext)) {
      return {
        kind: "json",
        status: 400,
        value: { error: "invalid or unsupported icon file" },
      };
    }
    saveCustomOverride(repoId, ext, body, options.directory);
    return {
      kind: "json",
      status: 200,
      value: { ok: true, repoId, source: "custom" },
    };
  }

  if (method === "DELETE") {
    const refused = refuseMutatingBeforeBody(req, options);
    if (refused) return refused;
    removeExistingOverrides(repoId, options.directory);
    const toplevels = loadRepoToplevelMap(options.directory).get(repoId);
    const hasRepoIcon = toplevels ? resolveRepoDiskIcon(await thatAnswer(toplevels)) !== null : false;
    return {
      kind: "json",
      status: 200,
      value: { ok: true, repoId, source: hasRepoIcon ? "repo" : null },
    };
  }

  return {
    kind: "json",
    status: 405,
    value: { error: "method not allowed" },
    headers: { allow: "GET, PUT, DELETE" },
  };
}
