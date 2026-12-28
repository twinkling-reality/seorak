/**
 * mcp-setup.ts - public facade for `seorak mcp` setup, status, remove, and
 * print commands.
 *
 * TOML parsing, symlink-safe config I/O, types/parsers, and read/setup/print
 * command logic live under `./mcp-setup/`. `writeStoredMcpCliCredential` and
 * `runMcpRemove` stay in this module so their `actions-boundary` acceptance
 * sites remain pinned at their declared module and function names.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  INTEGRATION_API_VERSION,
  type LocalIntegrationScope,
} from "@seorak/types";
import { isPlainObject } from "./json-guards.ts";
import { issueLocalIntegrationCredential } from "./local-integration-management.ts";
import {
  LOCAL_INTEGRATION_REQUESTS_PER_MINUTE,
  revokeLocalIntegrationCredential,
} from "./local-integration-store.ts";
import { collectorDir, localHistoryDatabasePath } from "./paths.ts";
import {
  inspectCodexTomlSection,
  mergeCodexTomlSection,
  renderCodexSeorakSection,
  stripCodexTomlSection,
} from "./mcp-setup/codex-toml.ts";
import {
  parseJsonObjectFile,
  readRegularTextFileNoFollow,
  writeBackupNoClobber,
  writeConfigWithBackupIfChanged,
  writeRegularTextFileNoFollow,
} from "./mcp-setup/config-files.ts";
import {
  DEFAULT_MCP_CREDENTIAL_DAYS,
  DEFAULT_MCP_ENV_VAR_NAME,
  DAY_MS,
  MCP_AGENT_IDS as MCP_SETUP_AGENT_IDS,
  MCP_CLI_CREDENTIAL_LABEL,
  MCP_ELIGIBLE_SCOPES as MCP_SETUP_ELIGIBLE_SCOPES,
  MCP_LOOPBACK_ONLY_SCOPES as MCP_SETUP_LOOPBACK_ONLY_SCOPES,
  inspectCredentialInHistory,
  mcpCliCredentialPath,
  parseAgentSelection,
  parseEnvVarFlag,
  parseMcpLifetimeDays,
  parseMcpScopes,
  readStoredMcpCliCredential,
  resolveAgentTargets,
  resolveMcpEndpoint,
  sameScopeSet,
  type AgentConfigTarget,
  type McpAgentId,
  type McpAgentRemoveEntry,
  type McpAgentSetupEntry,
  type McpAgentStatusEntry,
  type McpCliAction,
  type McpContextOptions,
  type McpEligibleScope,
  type McpPrintResult,
  type McpPrintSnippet,
  type McpRemoveResult,
  type McpSetupResult,
  type McpStatusResult,
  type StoredMcpCliCredential,
} from "./mcp-setup/types.ts";
import {
  cmdMcpWith,
  runMcpPrint,
  runMcpSetupWith,
  runMcpStatus,
} from "./mcp-setup/commands.ts";

export const MCP_AGENT_IDS = [
  "claude-code",
  "codex",
  "cursor",
  "gemini-cli",
  "antigravity",
] as const satisfies typeof MCP_SETUP_AGENT_IDS;

export const MCP_ELIGIBLE_SCOPES = [
  "period:read",
  "sessions:read",
  "replay:read",
] as const satisfies typeof MCP_SETUP_ELIGIBLE_SCOPES;

export const MCP_LOOPBACK_ONLY_SCOPES = [
  "footprint:read",
  "resources:read",
] as const satisfies typeof MCP_SETUP_LOOPBACK_ONLY_SCOPES;

export {
  DEFAULT_MCP_CREDENTIAL_DAYS,
  DEFAULT_MCP_ENV_VAR_NAME,
  MCP_CLI_CREDENTIAL_LABEL,
  inspectCodexTomlSection,
  mcpCliCredentialPath,
  mergeCodexTomlSection,
  parseAgentSelection,
  parseEnvVarFlag,
  parseMcpLifetimeDays,
  parseMcpScopes,
  readStoredMcpCliCredential,
  renderCodexSeorakSection,
  resolveAgentTargets,
  resolveMcpEndpoint,
  runMcpPrint,
  runMcpStatus,
  stripCodexTomlSection,
  writeBackupNoClobber,
  writeRegularTextFileNoFollow,
  type AgentConfigTarget,
  type McpAgentId,
  type McpAgentRemoveEntry,
  type McpAgentSetupEntry,
  type McpAgentStatusEntry,
  type McpCliAction,
  type McpContextOptions,
  type McpEligibleScope,
  type McpPrintResult,
  type McpPrintSnippet,
  type McpRemoveResult,
  type McpSetupResult,
  type McpStatusResult,
  type StoredMcpCliCredential,
};

export function runMcpSetup(
  input: Parameters<typeof runMcpSetupWith>[1] = {},
  context: McpContextOptions = {},
): McpSetupResult {
  return runMcpSetupWith({ ensureMcpCliCredential }, input, context);
}

export function cmdMcp(
  action: McpCliAction,
  extraPositionals: string[],
  flags: Record<string, string | boolean>,
  context: McpContextOptions = {},
): number {
  return cmdMcpWith(
    { ensureMcpCliCredential, runMcpRemove },
    action,
    extraPositionals,
    flags,
    context,
  );
}

function writeStoredMcpCliCredential(
  directory: string,
  credential: StoredMcpCliCredential,
): void {
  const path = mcpCliCredentialPath(directory);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(credential, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

export function ensureMcpCliCredential(options: {
  directory: string;
  origin: string;
  audience: string;
  scopes: LocalIntegrationScope[];
  days: number;
  rotate: boolean;
  nowMs: number;
  /** Whether the endpoint is the loopback plane, the only one with the local-only scopes. */
  loopback: boolean;
}): {
  credential: StoredMcpCliCredential;
  reused: boolean;
  rotated: boolean;
} {
  const existing = readStoredMcpCliCredential(options.directory);
  if (existing !== null) {
    const dbState = inspectCredentialInHistory(
      options.directory,
      existing.credentialId,
      options.nowMs,
    );
    const compatible =
      dbState.active &&
      dbState.audience === options.audience &&
      sameScopeSet(dbState.scopes, options.scopes);
    if (!options.rotate && compatible) {
      return { credential: existing, reused: true, rotated: false };
    }
    if (dbState.exists && !dbState.revoked) {
      revokeLocalIntegrationCredential(existing.credentialId, {
        directory: options.directory,
        nowMs: options.nowMs,
      });
    }
  }

  const expiresAt = new Date(
    options.nowMs + options.days * DAY_MS,
  ).toISOString();
  const issued = issueLocalIntegrationCredential(
    options.origin,
    {
      apiVersion: INTEGRATION_API_VERSION,
      audience: options.audience,
      scopes: options.scopes,
      expiresAt,
      rateLimit: {
        requestsPerMinute: LOCAL_INTEGRATION_REQUESTS_PER_MINUTE,
        burst: LOCAL_INTEGRATION_REQUESTS_PER_MINUTE,
      },
    },
    {
      directory: options.directory,
      nowMs: options.nowMs,
      localOnlyScopes: options.loopback,
    },
  );
  const credentialId = issued.credentialRef.replace(/^icr_/, "");
  const stored: StoredMcpCliCredential = {
    label: MCP_CLI_CREDENTIAL_LABEL,
    credentialId,
    credentialRef: issued.credentialRef,
    token: issued.secret,
    audience: issued.audience,
    scopes: [...issued.scopes],
    createdAt: issued.issuedAt,
    expiresAt: issued.expiresAt,
  };
  writeStoredMcpCliCredential(options.directory, stored);
  return {
    credential: stored,
    reused: false,
    rotated: options.rotate && existing !== null,
  };
}

// ---------------------------------------------------------------------------
// Pure zero-dependency TOML section merger, remover, and inspector for Codex
// ---------------------------------------------------------------------------


export function runMcpRemove(
  input: {
    agentFlag?: string;
  } = {},
  context: McpContextOptions = {},
): McpRemoveResult {
  const env = context.env ?? process.env;
  const directory = context.directory ?? collectorDir();
  const nowMs = context.nowMs ?? Date.now();
  const targets = resolveAgentTargets({
    ...(context.homeDir !== undefined ? { homeDir: context.homeDir } : {}),
    env,
  });

  const agentParsed = parseAgentSelection(input.agentFlag, targets, "all");
  if (!agentParsed.ok) {
    throw new Error(agentParsed.error);
  }

  const removeAll =
    input.agentFlag === undefined ||
    input.agentFlag.trim() === "all" ||
    agentParsed.agents.length === MCP_AGENT_IDS.length;

  const errors: string[] = [];
  const agents: McpAgentRemoveEntry[] = [];

  for (const agent of agentParsed.agents) {
    const target = targets[agent];
    if (!existsSync(target.configPath)) {
      agents.push({
        agent,
        configPath: target.configPath,
        removed: false,
        changed: false,
        backedUp: false,
      });
      continue;
    }

    if (agent === "codex") {
      let existingRaw: string;
      try {
        const loadedCodex = readRegularTextFileNoFollow(target.configPath);
        if (!loadedCodex.exists) {
          agents.push({
            agent,
            configPath: target.configPath,
            removed: false,
            changed: false,
            backedUp: false,
          });
          continue;
        }
        existingRaw = loadedCodex.content;
      } catch (error) {
        const message = `could not read ${target.configPath}: ${(error as Error).message}`;
        errors.push(message);
        agents.push({
          agent,
          configPath: target.configPath,
          removed: false,
          changed: false,
          backedUp: false,
          error: message,
        });
        continue;
      }
      const stripped = stripCodexTomlSection(existingRaw);
      if (!stripped.ok) {
        const message = `${target.configPath}: ${stripped.error}`;
        errors.push(message);
        agents.push({
          agent,
          configPath: target.configPath,
          removed: false,
          changed: false,
          backedUp: false,
          error: message,
        });
        continue;
      }
      if (!stripped.removed) {
        agents.push({
          agent,
          configPath: target.configPath,
          removed: false,
          changed: false,
          backedUp: false,
        });
        continue;
      }
      try {
        const writeOutcome = writeConfigWithBackupIfChanged({
          configPath: target.configPath,
          existed: true,
          previousRaw: existingRaw,
          nextContent: stripped.content,
          chmod0600: true,
        });
        agents.push({
          agent,
          configPath: target.configPath,
          removed: true,
          changed: writeOutcome.changed,
          backedUp: writeOutcome.backedUp,
        });
      } catch (error) {
        const message = `could not write ${target.configPath}: ${(error as Error).message}`;
        errors.push(message);
        agents.push({
          agent,
          configPath: target.configPath,
          removed: false,
          changed: false,
          backedUp: false,
          error: message,
        });
      }
      continue;
    }

    const loaded = parseJsonObjectFile(target.configPath);
    if (!loaded.ok) {
      errors.push(loaded.error);
      agents.push({
        agent,
        configPath: target.configPath,
        removed: false,
        changed: false,
        backedUp: false,
        error: loaded.error,
      });
      continue;
    }

    const existingServers = loaded.value.mcpServers;
    if (!isPlainObject(existingServers) || !Object.hasOwn(existingServers, "seorak")) {
      agents.push({
        agent,
        configPath: target.configPath,
        removed: false,
        changed: false,
        backedUp: false,
      });
      continue;
    }

    const remainingServers: Record<string, unknown> = { ...existingServers };
    delete remainingServers.seorak;

    const nextDoc: Record<string, unknown> = { ...loaded.value };
    if (
      Object.keys(remainingServers).length === 0 &&
      (agent === "claude-code" || agent === "gemini-cli")
    ) {
      delete nextDoc.mcpServers;
    } else {
      nextDoc.mcpServers = remainingServers;
    }
    const nextContent = `${JSON.stringify(nextDoc, null, 2)}\n`;

    try {
      const writeOutcome = writeConfigWithBackupIfChanged({
        configPath: target.configPath,
        existed: true,
        previousRaw: loaded.raw,
        nextContent,
        chmod0600: true,
      });
      agents.push({
        agent,
        configPath: target.configPath,
        removed: true,
        changed: writeOutcome.changed,
        backedUp: writeOutcome.backedUp,
      });
    } catch (error) {
      const message = `could not write ${target.configPath}: ${(error as Error).message}`;
      errors.push(message);
      agents.push({
        agent,
        configPath: target.configPath,
        removed: false,
        changed: false,
        backedUp: false,
        error: message,
      });
    }
  }

  let revokedCredential = false;
  let credentialRef: string | null = null;
  let removedCredentialFile = false;

  if (removeAll) {
    const stored = readStoredMcpCliCredential(directory);
    if (stored !== null) {
      credentialRef = stored.credentialRef;
      if (existsSync(localHistoryDatabasePath(directory))) {
        revokedCredential = revokeLocalIntegrationCredential(
          stored.credentialId,
          { directory, nowMs },
        );
      }
    }
    const credPath = mcpCliCredentialPath(directory);
    if (existsSync(credPath)) {
      rmSync(credPath, { force: true });
      removedCredentialFile = true;
    }
  }

  return {
    ok: errors.length === 0,
    action: "remove",
    revokedCredential,
    credentialRef,
    removedCredentialFile,
    agents,
    errors,
  };
}
