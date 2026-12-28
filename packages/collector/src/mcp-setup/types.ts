/**
 * Shared constants, DTO interfaces, agent target resolution, flag parsers,
 * endpoint resolution, and stored credential readers for `seorak mcp`.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  LOCAL_INTEGRATION_SCOPES,
  type LocalIntegrationScope,
} from "@seorak/types";
import { boundedIntOr } from "../env-numbers.ts";
import { isPlainObject } from "../json-guards.ts";
import {
  listLocalIntegrationCredentials,
  LOCAL_INTEGRATION_MAX_LIFETIME_DAYS,
} from "../local-integration-store.ts";
import { DEFAULT_LOCAL_PLANE_PORT } from "../local-plane-defaults.ts";
import { canonicalLocalPrivateMcpResource } from "../local-private-mcp-resource.ts";
import { collectorDir, localHistoryDatabasePath } from "../paths.ts";

export const MCP_AGENT_IDS = [
  "claude-code",
  "codex",
  "cursor",
  "gemini-cli",
  "antigravity",
] as const;

export type McpAgentId = (typeof MCP_AGENT_IDS)[number];

export const MCP_ELIGIBLE_SCOPES = [
  "period:read",
  "sessions:read",
  "replay:read",
] as const satisfies readonly LocalIntegrationScope[];

export type McpEligibleScope = (typeof MCP_ELIGIBLE_SCOPES)[number];

/**
 * The local-only resource reads (ADR 011 decision 7). Only the loopback plane
 * serves them, so only a loopback credential gets them; none can queue an action.
 */
export const MCP_LOOPBACK_ONLY_SCOPES = [
  "footprint:read",
  "resources:read",
] as const satisfies readonly LocalIntegrationScope[];

export const DAY_MS = 24 * 60 * 60 * 1_000;

const HTTP_ONLY_SCOPES = new Set<string>([
  "limits:read",
  "live:read",
  "repos:read",
]);

export const DEFAULT_MCP_CREDENTIAL_DAYS = 90;
export const DEFAULT_MCP_ENV_VAR_NAME = "SEORAK_MCP_TOKEN";
export const MCP_CLI_CREDENTIAL_LABEL = "seorak-mcp-cli";
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SRKX_TOKEN_RE = /^srkx_([0-9a-f]{32})_([0-9a-f]{64})$/;

export type McpCliAction = "setup" | "status" | "remove" | "print";

export interface StoredMcpCliCredential {
  label: typeof MCP_CLI_CREDENTIAL_LABEL;
  credentialId: string;
  credentialRef: string;
  token: string;
  audience: string;
  scopes: LocalIntegrationScope[];
  createdAt: string;
  expiresAt: string;
}

export interface AgentConfigTarget {
  agent: McpAgentId;
  configPath: string;
  detected: boolean;
}

export interface McpAgentSetupEntry {
  agent: McpAgentId;
  configPath: string;
  status: "configured" | "unchanged" | "skipped" | "error";
  changed: boolean;
  backedUp: boolean;
  transportField: "url" | "httpUrl" | "serverUrl";
  authMode: "bearer" | "env-var" | "skipped";
  warning?: string;
  error?: string;
}

export interface McpSetupResult {
  ok: boolean;
  action: "setup";
  audience: string;
  scopes: LocalIntegrationScope[];
  credentialRef: string;
  issuedAt: string;
  expiresAt: string;
  reusedCredential: boolean;
  rotated: boolean;
  envVar: string | null;
  agents: McpAgentSetupEntry[];
  warnings: string[];
  errors: string[];
}

export interface McpAgentStatusEntry {
  agent: McpAgentId;
  configPath: string;
  detected: boolean;
  exists: boolean;
  configured: boolean;
  transportField: "url" | "httpUrl" | "serverUrl" | null;
  url: string | null;
  authMode: "bearer" | "env-var" | "none";
  envVar: string | null;
  credentialMatchesActive: boolean | null;
  warning?: string;
  error?: string;
}

export interface McpStatusResult {
  ok: boolean;
  action: "status";
  expectedAudience: string;
  credential: {
    present: boolean;
    credentialRef: string | null;
    audience: string | null;
    scopes: LocalIntegrationScope[];
    issuedAt: string | null;
    expiresAt: string | null;
    active: boolean;
    revoked: boolean;
    expired: boolean;
  };
  agents: McpAgentStatusEntry[];
  warnings: string[];
  errors: string[];
}

export interface McpAgentRemoveEntry {
  agent: McpAgentId;
  configPath: string;
  removed: boolean;
  changed: boolean;
  backedUp: boolean;
  error?: string;
}

export interface McpRemoveResult {
  ok: boolean;
  action: "remove";
  revokedCredential: boolean;
  credentialRef: string | null;
  removedCredentialFile: boolean;
  agents: McpAgentRemoveEntry[];
  errors: string[];
}

export interface McpPrintSnippet {
  agent: McpAgentId;
  configPath: string;
  format: "json" | "toml";
  snippet: string;
  warning?: string;
}

export interface McpPrintResult {
  ok: boolean;
  action: "print";
  audience: string;
  envVar: string | null;
  snippets: McpPrintSnippet[];
  warnings: string[];
}

export interface McpContextOptions {
  directory?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
}

export function mcpCliCredentialPath(directory: string = collectorDir()): string {
  return join(directory, "mcp-cli-credential.json");
}

/**
 * Resolve each coding agent's MCP config file path and whether that agent is
 * installed/present in `$HOME` (or explicitly targeted via env override).
 */
export function resolveAgentTargets(
  options: { homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): Record<McpAgentId, AgentConfigTarget> {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? env.HOME ?? homedir();

  const claudeOverride = env.SEORAK_CLAUDE_MCP_CONFIG?.trim() || undefined;
  const codexOverride = env.SEORAK_CODEX_CONFIG?.trim() || undefined;
  const cursorOverride = env.SEORAK_CURSOR_MCP_CONFIG?.trim() || undefined;
  const geminiOverride = env.SEORAK_GEMINI_SETTINGS?.trim() || undefined;
  const antigravityOverride = env.SEORAK_ANTIGRAVITY_MCP_CONFIG?.trim() || undefined;

  const claudeConfig = claudeOverride ?? join(home, ".claude.json");
  const codexConfig = codexOverride ?? join(home, ".codex", "config.toml");
  const cursorConfig = cursorOverride ?? join(home, ".cursor", "mcp.json");
  const geminiConfig = geminiOverride ?? join(home, ".gemini", "settings.json");
  const antigravityConfig =
    antigravityOverride ?? join(home, ".gemini", "config", "mcp_config.json");

  const claudeDetectedExplicit =
    Boolean(claudeOverride) ||
    existsSync(join(home, ".claude")) ||
    existsSync(join(home, ".claude.json"));
  const codexDetected =
    Boolean(codexOverride) || existsSync(join(home, ".codex"));
  const cursorDetected =
    Boolean(cursorOverride) || existsSync(join(home, ".cursor"));
  const geminiDetected =
    Boolean(geminiOverride) || existsSync(join(home, ".gemini"));
  const antigravityDetected =
    Boolean(antigravityOverride) ||
    existsSync(join(home, ".gemini", "antigravity")) ||
    existsSync(join(home, ".gemini", "antigravity-cli")) ||
    existsSync(join(home, ".gemini", "config"));

  const noneDetected =
    !claudeDetectedExplicit &&
    !codexDetected &&
    !cursorDetected &&
    !geminiDetected &&
    !antigravityDetected;

  return {
    "claude-code": {
      agent: "claude-code",
      configPath: claudeConfig,
      detected: claudeDetectedExplicit || noneDetected,
    },
    codex: {
      agent: "codex",
      configPath: codexConfig,
      detected: codexDetected,
    },
    cursor: {
      agent: "cursor",
      configPath: cursorConfig,
      detected: cursorDetected,
    },
    "gemini-cli": {
      agent: "gemini-cli",
      configPath: geminiConfig,
      detected: geminiDetected,
    },
    antigravity: {
      agent: "antigravity",
      configPath: antigravityConfig,
      detected: antigravityDetected,
    },
  };
}

export function parseAgentSelection(
  rawAgentFlag: string | undefined,
  targets: Record<McpAgentId, AgentConfigTarget>,
  defaultMode: "detected" | "all",
): { ok: true; agents: McpAgentId[] } | { ok: false; error: string } {
  if (rawAgentFlag === undefined) {
    if (defaultMode === "all") {
      return { ok: true, agents: [...MCP_AGENT_IDS] };
    }
    const detected = MCP_AGENT_IDS.filter((id) => targets[id].detected);
    return {
      ok: true,
      agents: detected.length > 0 ? detected : ["claude-code"],
    };
  }
  const trimmed = rawAgentFlag.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "--agent requires at least one agent name" };
  }
  if (trimmed === "all") {
    return { ok: true, agents: [...MCP_AGENT_IDS] };
  }
  const parts = trimmed.split(",").map((part) => part.trim());
  if (parts.some((part) => part.length === 0)) {
    return { ok: false, error: `invalid --agent list: "${rawAgentFlag}"` };
  }
  const selected: McpAgentId[] = [];
  for (const part of parts) {
    if (part === "all") {
      return { ok: true, agents: [...MCP_AGENT_IDS] };
    }
    if (!(MCP_AGENT_IDS as readonly string[]).includes(part)) {
      return {
        ok: false,
        error: `unknown agent "${part}". Supported: ${MCP_AGENT_IDS.join(", ")}, all`,
      };
    }
    const typed = part as McpAgentId;
    if (!selected.includes(typed)) selected.push(typed);
  }
  return { ok: true, agents: selected };
}

export function parseMcpScopes(
  rawScopes: string | undefined,
  endpoint: { loopback: boolean } = { loopback: false },
): { ok: true; scopes: LocalIntegrationScope[] } | { ok: false; error: string } {
  const offered: readonly string[] = endpoint.loopback
    ? [...MCP_ELIGIBLE_SCOPES, ...MCP_LOOPBACK_ONLY_SCOPES]
    : MCP_ELIGIBLE_SCOPES;
  if (rawScopes === undefined) {
    return {
      ok: true,
      scopes: LOCAL_INTEGRATION_SCOPES.filter((scope) => offered.includes(scope)),
    };
  }
  const parts = rawScopes
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return { ok: false, error: "--scopes requires at least one MCP scope" };
  }
  for (const scope of parts) {
    if (HTTP_ONLY_SCOPES.has(scope)) {
      return {
        ok: false,
        error: `scope "${scope}" is available to the private HTTP API only; MCP supports ${MCP_ELIGIBLE_SCOPES.join(", ")}`,
      };
    }
    if (!endpoint.loopback && (MCP_LOOPBACK_ONLY_SCOPES as readonly string[]).includes(scope)) {
      return {
        ok: false,
        error: `scope "${scope}" is served on the loopback plane only; a self-hosted plane does not serve it`,
      };
    }
    if (!offered.includes(scope)) {
      return {
        ok: false,
        error: `unknown MCP scope "${scope}". Supported: ${offered.join(", ")}`,
      };
    }
  }
  const canonical = LOCAL_INTEGRATION_SCOPES.filter((scope) => parts.includes(scope));
  return { ok: true, scopes: canonical };
}

export function parseMcpLifetimeDays(
  rawDays: string | undefined,
): { ok: true; days: number } | { ok: false; error: string } {
  if (rawDays === undefined) {
    return { ok: true, days: DEFAULT_MCP_CREDENTIAL_DAYS };
  }
  if (!/^\d+$/.test(rawDays.trim())) {
    return {
      ok: false,
      error: `--days must be an integer from 1 to ${LOCAL_INTEGRATION_MAX_LIFETIME_DAYS}`,
    };
  }
  const days = Number(rawDays.trim());
  if (
    !Number.isSafeInteger(days) ||
    days < 1 ||
    days > LOCAL_INTEGRATION_MAX_LIFETIME_DAYS
  ) {
    return {
      ok: false,
      error: `--days must be an integer from 1 to ${LOCAL_INTEGRATION_MAX_LIFETIME_DAYS}`,
    };
  }
  return { ok: true, days };
}

export function parseEnvVarFlag(
  rawEnvVar: string | boolean | undefined,
): { ok: true; envVar: string | null } | { ok: false; error: string } {
  if (rawEnvVar === undefined || rawEnvVar === false) {
    return { ok: true, envVar: null };
  }
  if (rawEnvVar === true) {
    return { ok: true, envVar: DEFAULT_MCP_ENV_VAR_NAME };
  }
  const name = rawEnvVar.trim();
  if (!ENV_VAR_NAME_RE.test(name)) {
    return {
      ok: false,
      error: `invalid --env-var name "${rawEnvVar}"; expected a valid environment variable identifier`,
    };
  }
  return { ok: true, envVar: name };
}

export function resolveMcpEndpoint(options: {
  portFlag?: string;
  urlFlag?: string;
  env?: NodeJS.ProcessEnv;
}):
  | { ok: true; url: string; origin: string }
  | { ok: false; error: string } {
  const env = options.env ?? process.env;
  if (options.portFlag !== undefined && options.urlFlag !== undefined) {
    return { ok: false, error: "pass either --port or --url, not both" };
  }

  if (options.urlFlag !== undefined) {
    const raw = options.urlFlag.trim();
    let candidate: URL;
    try {
      candidate = new URL(raw);
    } catch {
      return { ok: false, error: `invalid --url "${options.urlFlag}"` };
    }
    if (
      (candidate.pathname === "/" || candidate.pathname === "") &&
      candidate.search === "" &&
      candidate.hash === "" &&
      !raw.endsWith("/mcp/private")
    ) {
      candidate.pathname = "/mcp/private";
    }
    if (candidate.protocol === "http:" && candidate.hostname === "localhost") {
      candidate.hostname = "127.0.0.1";
    }
    try {
      const resource = canonicalLocalPrivateMcpResource(candidate.toString());
      return { ok: true, url: resource.toString(), origin: resource.origin };
    } catch (error) {
      return {
        ok: false,
        error: `invalid --url "${options.urlFlag}": ${(error as Error).message}`,
      };
    }
  }

  if (options.portFlag !== undefined) {
    if (!/^\d+$/.test(options.portFlag.trim())) {
      return { ok: false, error: "--port must be an integer from 1 to 65535" };
    }
    const port = Number(options.portFlag.trim());
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      return { ok: false, error: "--port must be an integer from 1 to 65535" };
    }
    const origin = `http://127.0.0.1:${port}`;
    return { ok: true, origin, url: `${origin}/mcp/private` };
  }

  const selfHosted = env.SEORAK_SELF_HOSTED_ORIGIN?.trim();
  if (selfHosted) {
    try {
      const base = new URL(selfHosted);
      if (
        base.protocol !== "https:" ||
        base.origin !== selfHosted ||
        base.pathname !== "/" ||
        base.search !== "" ||
        base.hash !== ""
      ) {
        return {
          ok: false,
          error: "SEORAK_SELF_HOSTED_ORIGIN must be a canonical https:// origin",
        };
      }
      const resource = canonicalLocalPrivateMcpResource(
        new URL("/mcp/private", `${selfHosted}/`).toString(),
      );
      return { ok: true, url: resource.toString(), origin: resource.origin };
    } catch {
      return {
        ok: false,
        error: "SEORAK_SELF_HOSTED_ORIGIN must be a canonical https:// origin",
      };
    }
  }

  const envPortRaw = env.SEORAK_LOCAL_PLANE_PORT ?? env.SEORAK_LOCAL_PORT;
  const port = boundedIntOr(envPortRaw, DEFAULT_LOCAL_PLANE_PORT, 1, 65_535);
  const origin = `http://127.0.0.1:${port}`;
  return { ok: true, origin, url: `${origin}/mcp/private` };
}

// ---------------------------------------------------------------------------
// Credential storage & lifecycle (`<SEORAK_DIR>/mcp-cli-credential.json`)
// ---------------------------------------------------------------------------

export function readStoredMcpCliCredential(
  directory: string,
): StoredMcpCliCredential | null {
  const path = mcpCliCredentialPath(directory);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isPlainObject(parsed)) return null;
    if (
      typeof parsed.credentialId !== "string" ||
      !/^[0-9a-f]{32}$/.test(parsed.credentialId) ||
      typeof parsed.credentialRef !== "string" ||
      typeof parsed.token !== "string" ||
      !SRKX_TOKEN_RE.test(parsed.token) ||
      typeof parsed.audience !== "string" ||
      typeof parsed.createdAt !== "string" ||
      typeof parsed.expiresAt !== "string" ||
      !Array.isArray(parsed.scopes) ||
      parsed.scopes.length === 0
    ) {
      return null;
    }
    const tokenMatch = SRKX_TOKEN_RE.exec(parsed.token);
    if (!tokenMatch || tokenMatch[1] !== parsed.credentialId) return null;
    const scopes = LOCAL_INTEGRATION_SCOPES.filter((scope) =>
      (parsed.scopes as unknown[]).includes(scope),
    );
    if (scopes.length !== parsed.scopes.length) return null;
    return {
      label: MCP_CLI_CREDENTIAL_LABEL,
      credentialId: parsed.credentialId,
      credentialRef: parsed.credentialRef,
      token: parsed.token,
      audience: parsed.audience,
      scopes,
      createdAt: parsed.createdAt,
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  }
}

export function sameScopeSet(
  left: readonly LocalIntegrationScope[],
  right: readonly LocalIntegrationScope[],
): boolean {
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return right.every((scope) => set.has(scope));
}

export function inspectCredentialInHistory(
  directory: string,
  credentialId: string,
  nowMs: number,
): {
  exists: boolean;
  active: boolean;
  revoked: boolean;
  expired: boolean;
  audience: string | null;
  scopes: LocalIntegrationScope[];
  issuedAt: string | null;
  expiresAt: string | null;
} {
  if (!existsSync(localHistoryDatabasePath(directory))) {
    return {
      exists: false,
      active: false,
      revoked: false,
      expired: false,
      audience: null,
      scopes: [],
      issuedAt: null,
      expiresAt: null,
    };
  }
  const list = listLocalIntegrationCredentials({ directory, nowMs });
  const targetRef = `icr_${credentialId}`;
  const found = list.credentials.find((item) => item.credentialRef === targetRef);
  if (!found) {
    return {
      exists: false,
      active: false,
      revoked: false,
      expired: false,
      audience: null,
      scopes: [],
      issuedAt: null,
      expiresAt: null,
    };
  }
  const revoked = found.revokedAt !== null;
  const expired = Date.parse(found.expiresAt) <= nowMs;
  return {
    exists: true,
    active: !revoked && !expired,
    revoked,
    expired,
    audience: found.audience,
    scopes: [...found.scopes],
    issuedAt: found.issuedAt,
    expiresAt: found.expiresAt,
  };
}

