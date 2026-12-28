/**
 * Symlink-safe JSON/text config file I/O, no-clobber backups, JSON server
 * entry builders, and Authorization header parsing for `seorak mcp`.
 */
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { textOver } from "../fs-utils.ts";
import { isPlainObject } from "../json-guards.ts";
import type { McpAgentId } from "./types.ts";


export function transportFieldForAgent(
  agent: McpAgentId,
): "url" | "httpUrl" | "serverUrl" {
  if (agent === "gemini-cli") return "httpUrl";
  if (agent === "antigravity") return "serverUrl";
  return "url";
}

export function buildJsonServerEntry(
  agent: Exclude<McpAgentId, "codex">,
  mcpUrl: string,
  auth: { mode: "bearer"; token: string } | { mode: "env-var"; envVar: string },
): Record<string, unknown> {
  const authorization =
    auth.mode === "bearer"
      ? `Bearer ${auth.token}`
      : agent === "claude-code"
        ? `Bearer \${${auth.envVar}}`
        : agent === "cursor"
          ? `Bearer \${env:${auth.envVar}}`
          : `Bearer $${auth.envVar}`;

  if (agent === "claude-code") {
    return {
      type: "http",
      url: mcpUrl,
      headers: { Authorization: authorization },
    };
  }
  if (agent === "cursor") {
    return {
      url: mcpUrl,
      headers: { Authorization: authorization },
    };
  }
  if (agent === "gemini-cli") {
    return {
      httpUrl: mcpUrl,
      headers: { Authorization: authorization },
    };
  }
  return {
    serverUrl: mcpUrl,
    headers: { Authorization: authorization },
  };
}

const NO_FOLLOW_FLAGS = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export function assertAbsentOrRegularFile(path: string): void {
  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${path} is not a regular file`);
  }
}

export function readRegularTextFileNoFollow(
  path: string,
): { exists: false } | { exists: true; content: string } {
  assertAbsentOrRegularFile(path);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NO_FOLLOW_FLAGS);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false };
    }
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error(`${path} is not a regular file`);
    }
    // What an older setup that was killed left of it. Read as `{}`, all of it would be lost.
    if (stats.size === 0 && existsSync(`${path}.bak`)) {
      throw new Error(`it is empty, and ${path}.bak is beside it. Put that copy back or move it away first`);
    }
    const bytes = readFileSync(fd);
    const content = bytes.toString("utf8");
    if (!Buffer.from(content, "utf8").equals(bytes)) throw new Error("it is not UTF-8 text; fix or move it first");
    return { exists: true, content };
  } finally {
    closeSync(fd);
  }
}

/** @internal Exported for deterministic failure and mode-ordering tests. */
export function writeBackupNoClobber(
  bakPath: string,
  content: string,
  writeToFd: (fd: number, data: string) => void = (fd, data) =>
    writeFileSync(fd, data, "utf8"),
): boolean {
  let fd: number;
  try {
    // "wx" maps to O_WRONLY | O_CREAT | O_EXCL: atomically fails with EEXIST
    // on any existing regular file, symlink (live or dangling), or FIFO.
    fd = openSync(bakPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = lstatSync(bakPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`refusing to use non-regular backup path ${bakPath}`);
    }
    return false;
  }
  let completed = false;
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error(`refusing to use non-regular backup path ${bakPath}`);
    }
    fchmodSync(fd, 0o600);
    writeToFd(fd, content);
    completed = true;
    return true;
  } finally {
    try {
      closeSync(fd);
    } finally {
      if (!completed) {
        try {
          unlinkSync(bakPath);
        } catch {
          // Best-effort cleanup of the incomplete backup we exclusively created.
        }
      }
    }
  }
}

/** @internal Exported for deterministic mode-ordering tests. */
export function writeRegularTextFileNoFollow(
  path: string,
  content: string,
  chmod0600: boolean,
  writeToFd: (fd: number, data: string) => void = (fd, data) =>
    writeFileSync(fd, data, "utf8"),
): void {
  assertAbsentOrRegularFile(path);
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | NO_FOLLOW_FLAGS,
    chmod0600 ? 0o600 : 0o666,
  );
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error(`${path} is not a regular file`);
    }
    if (chmod0600) {
      fchmodSync(fd, 0o600);
    }
    writeToFd(fd, textOver(content, stats.size));
  } finally {
    closeSync(fd);
  }
}

export function parseJsonObjectFile(
  configPath: string,
): { ok: true; exists: boolean; raw: string; value: Record<string, unknown> } | { ok: false; error: string } {
  let loaded: { exists: false } | { exists: true; content: string };
  try {
    loaded = readRegularTextFileNoFollow(configPath);
  } catch (error) {
    return {
      ok: false,
      error: `could not read ${configPath}: ${(error as Error).message}`,
    };
  }
  if (!loaded.exists) {
    return { ok: true, exists: false, raw: "", value: {} };
  }
  const raw = loaded.content;
  if (raw.trim().length === 0) {
    return { ok: true, exists: true, raw, value: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      error: `${configPath} is not valid JSON (${(error as Error).message})`,
    };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: `${configPath} must contain a top-level JSON object` };
  }
  return { ok: true, exists: true, raw, value: parsed };
}

export function writeConfigWithBackupIfChanged(options: {
  configPath: string;
  existed: boolean;
  previousRaw: string;
  nextContent: string;
  chmod0600: boolean;
}): { changed: boolean; backedUp: boolean } {
  assertAbsentOrRegularFile(options.configPath);
  if (options.existed && options.previousRaw === options.nextContent) {
    return { changed: false, backedUp: false };
  }
  mkdirSync(dirname(options.configPath), { recursive: true });
  let backedUp = false;
  if (options.existed) {
    backedUp = writeBackupNoClobber(`${options.configPath}.bak`, options.previousRaw);
  }
  writeRegularTextFileNoFollow(options.configPath, options.nextContent, options.chmod0600);
  return { changed: true, backedUp };
}

export function parseAuthorizationValue(rawAuth: unknown): {
  authMode: "bearer" | "env-var" | "none";
  bearerToken: string | null;
  envVar: string | null;
} {
  if (typeof rawAuth !== "string") {
    return { authMode: "none", bearerToken: null, envVar: null };
  }
  const match = /^Bearer\s+(\S+)$/i.exec(rawAuth.trim());
  if (!match?.[1]) {
    return { authMode: "none", bearerToken: null, envVar: null };
  }
  const value = match[1];
  const claudeEnv = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
  if (claudeEnv?.[1]) {
    return { authMode: "env-var", bearerToken: null, envVar: claudeEnv[1] };
  }
  const cursorEnv = /^\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
  if (cursorEnv?.[1]) {
    return { authMode: "env-var", bearerToken: null, envVar: cursorEnv[1] };
  }
  const shellEnv = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(value);
  if (shellEnv?.[1]) {
    return { authMode: "env-var", bearerToken: null, envVar: shellEnv[1] };
  }
  return { authMode: "bearer", bearerToken: value, envVar: null };
}

// ---------------------------------------------------------------------------
// Core programmatic operations (`runMcpSetup`, `runMcpStatus`, `runMcpRemove`, `runMcpPrint`)
// ---------------------------------------------------------------------------

