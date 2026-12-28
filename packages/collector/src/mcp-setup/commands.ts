/**
 * `seorak mcp setup`, `status`, `print`, and CLI dispatcher implementations.
 * `writeStoredMcpCliCredential`, `ensureMcpCliCredential`, and `runMcpRemove`
 * remain in `../mcp-setup.ts` to keep their actions-boundary sites pinned.
 */
import { existsSync } from "node:fs";
import { currentCollectorInvocation } from "../invocation.ts";
import { isPlainObject } from "../json-guards.ts";
import { LocalIntegrationCredentialRequestError } from "../local-integration-management.ts";
import { LOCAL_INTEGRATION_REQUESTS_PER_MINUTE } from "../local-integration-store.ts";
import { collectorDir } from "../paths.ts";
import {
  inspectCodexTomlSection,
  mergeCodexTomlSection,
  renderCodexSeorakSection,
} from "./codex-toml.ts";
import {
  buildJsonServerEntry,
  parseAuthorizationValue,
  parseJsonObjectFile,
  readRegularTextFileNoFollow,
  transportFieldForAgent,
  writeConfigWithBackupIfChanged,
} from "./config-files.ts";
import {
  DEFAULT_MCP_CREDENTIAL_DAYS,
  DEFAULT_MCP_ENV_VAR_NAME,
  MCP_AGENT_IDS,
  MCP_ELIGIBLE_SCOPES,
  MCP_LOOPBACK_ONLY_SCOPES,
  inspectCredentialInHistory,
  parseAgentSelection,
  parseEnvVarFlag,
  parseMcpLifetimeDays,
  parseMcpScopes,
  readStoredMcpCliCredential,
  resolveAgentTargets,
  resolveMcpEndpoint,
  sameScopeSet,
  type McpAgentId,
  type McpAgentSetupEntry,
  type McpAgentStatusEntry,
  type McpCliAction,
  type McpContextOptions,
  type McpPrintResult,
  type McpPrintSnippet,
  type McpRemoveResult,
  type McpSetupResult,
  type McpStatusResult,
  type StoredMcpCliCredential,
} from "./types.ts";
import type { LocalIntegrationScope } from "@seorak/types";

export interface McpSetupCommandDeps {
  ensureMcpCliCredential: (options: {
    directory: string;
    origin: string;
    audience: string;
    scopes: LocalIntegrationScope[];
    days: number;
    rotate: boolean;
    nowMs: number;
    loopback: boolean;
  }) => {
    credential: StoredMcpCliCredential;
    reused: boolean;
    rotated: boolean;
  };
  runMcpRemove: (
    input?: { agentFlag?: string },
    context?: McpContextOptions,
  ) => McpRemoveResult;
}

export function runMcpSetupWith(
  deps: Pick<McpSetupCommandDeps, "ensureMcpCliCredential">,
  input: {
    agentFlag?: string;
    daysFlag?: string;
    scopesFlag?: string;
    portFlag?: string;
    urlFlag?: string;
    rotate?: boolean;
    envVarFlag?: string | boolean;
  } = {},
  context: McpContextOptions = {},
): McpSetupResult {
  const env = context.env ?? process.env;
  const directory = context.directory ?? collectorDir();
  const nowMs = context.nowMs ?? Date.now();
  const targets = resolveAgentTargets({
    ...(context.homeDir !== undefined ? { homeDir: context.homeDir } : {}),
    env,
  });

  const agentParsed = parseAgentSelection(input.agentFlag, targets, "detected");
  if (!agentParsed.ok) {
    throw new Error(agentParsed.error);
  }
  const daysParsed = parseMcpLifetimeDays(input.daysFlag);
  if (!daysParsed.ok) {
    throw new Error(daysParsed.error);
  }
  const envVarParsed = parseEnvVarFlag(input.envVarFlag);
  if (!envVarParsed.ok) {
    throw new Error(envVarParsed.error);
  }
  const endpointParsed = resolveMcpEndpoint({
    ...(input.portFlag !== undefined ? { portFlag: input.portFlag } : {}),
    ...(input.urlFlag !== undefined ? { urlFlag: input.urlFlag } : {}),
    env,
  });
  if (!endpointParsed.ok) {
    throw new Error(endpointParsed.error);
  }
  // The canonical resource admits plain HTTP only on a loopback host, and a
  // self-hosted plane is HTTPS, so the scheme says which plane this is.
  const loopback = new URL(endpointParsed.url).protocol === "http:";
  const scopesParsed = parseMcpScopes(input.scopesFlag, { loopback });
  if (!scopesParsed.ok) {
    throw new Error(scopesParsed.error);
  }

  let provisioned: ReturnType<McpSetupCommandDeps["ensureMcpCliCredential"]>;
  try {
    provisioned = deps.ensureMcpCliCredential({
      directory,
      origin: endpointParsed.origin,
      audience: endpointParsed.url,
      scopes: scopesParsed.scopes,
      days: daysParsed.days,
      rotate: input.rotate === true,
      nowMs,
      loopback,
    });
  } catch (error) {
    if (error instanceof LocalIntegrationCredentialRequestError) {
      throw new Error(error.responseMessage);
    }
    throw error;
  }

  const { credential, reused, rotated } = provisioned;
  const envVar = envVarParsed.envVar;
  const warnings: string[] = [];
  const errors: string[] = [];
  const agentResults: McpAgentSetupEntry[] = [];

  const authModeSpec =
    envVar !== null
      ? ({ mode: "env-var" as const, envVar })
      : ({ mode: "bearer" as const, token: credential.token });

  for (const agent of agentParsed.agents) {
    const target = targets[agent];
    const transportField = transportFieldForAgent(agent);

    if (agent === "antigravity" && envVar !== null) {
      const warning =
        `Antigravity does not expand environment variables in ${target.configPath}; ` +
        `skipped writing unexpanded ${envVar} reference (run without --env-var for Antigravity).`;
      warnings.push(warning);
      agentResults.push({
        agent,
        configPath: target.configPath,
        status: "skipped",
        changed: false,
        backedUp: false,
        transportField,
        authMode: "skipped",
        warning,
      });
      continue;
    }

    if (agent === "codex") {
      let existingRaw = "";
      let existed = false;
      try {
        const loadedCodex = readRegularTextFileNoFollow(target.configPath);
        if (loadedCodex.exists) {
          existed = true;
          existingRaw = loadedCodex.content;
        }
      } catch (error) {
        const message = `could not read ${target.configPath}: ${(error as Error).message}`;
        errors.push(message);
        agentResults.push({
          agent,
          configPath: target.configPath,
          status: "error",
          changed: false,
          backedUp: false,
          transportField,
          authMode: authModeSpec.mode,
          error: message,
        });
        continue;
      }
      const section = renderCodexSeorakSection(endpointParsed.url, authModeSpec);
      const merged = mergeCodexTomlSection(existingRaw, section);
      if (!merged.ok) {
        const message = `${target.configPath}: ${merged.error}`;
        errors.push(message);
        agentResults.push({
          agent,
          configPath: target.configPath,
          status: "error",
          changed: false,
          backedUp: false,
          transportField,
          authMode: authModeSpec.mode,
          error: message,
        });
        continue;
      }
      try {
        const writeOutcome = writeConfigWithBackupIfChanged({
          configPath: target.configPath,
          existed,
          previousRaw: existingRaw,
          nextContent: merged.content,
          chmod0600: true,
        });
        agentResults.push({
          agent,
          configPath: target.configPath,
          status: writeOutcome.changed ? "configured" : "unchanged",
          changed: writeOutcome.changed,
          backedUp: writeOutcome.backedUp,
          transportField,
          authMode: authModeSpec.mode,
        });
      } catch (error) {
        const message = `could not write ${target.configPath}: ${(error as Error).message}`;
        errors.push(message);
        agentResults.push({
          agent,
          configPath: target.configPath,
          status: "error",
          changed: false,
          backedUp: false,
          transportField,
          authMode: authModeSpec.mode,
          error: message,
        });
      }
      continue;
    }

    const loaded = parseJsonObjectFile(target.configPath);
    if (!loaded.ok) {
      errors.push(loaded.error);
      agentResults.push({
        agent,
        configPath: target.configPath,
        status: "error",
        changed: false,
        backedUp: false,
        transportField,
        authMode: authModeSpec.mode,
        error: loaded.error,
      });
      continue;
    }

    const existingServers = loaded.value.mcpServers;
    if (existingServers !== undefined && !isPlainObject(existingServers)) {
      const message = `${target.configPath}: "mcpServers" is not a JSON object`;
      errors.push(message);
      agentResults.push({
        agent,
        configPath: target.configPath,
        status: "error",
        changed: false,
        backedUp: false,
        transportField,
        authMode: authModeSpec.mode,
        error: message,
      });
      continue;
    }

    const nextDoc: Record<string, unknown> = {
      ...loaded.value,
      mcpServers: {
        ...(isPlainObject(existingServers) ? existingServers : {}),
        seorak: buildJsonServerEntry(agent, endpointParsed.url, authModeSpec),
      },
    };
    const nextContent = `${JSON.stringify(nextDoc, null, 2)}\n`;

    try {
      const writeOutcome = writeConfigWithBackupIfChanged({
        configPath: target.configPath,
        existed: loaded.exists,
        previousRaw: loaded.raw,
        nextContent,
        chmod0600: true,
      });
      agentResults.push({
        agent,
        configPath: target.configPath,
        status: writeOutcome.changed ? "configured" : "unchanged",
        changed: writeOutcome.changed,
        backedUp: writeOutcome.backedUp,
        transportField,
        authMode: authModeSpec.mode,
      });
    } catch (error) {
      const message = `could not write ${target.configPath}: ${(error as Error).message}`;
      errors.push(message);
      agentResults.push({
        agent,
        configPath: target.configPath,
        status: "error",
        changed: false,
        backedUp: false,
        transportField,
        authMode: authModeSpec.mode,
        error: message,
      });
    }
  }

  return {
    ok: errors.length === 0,
    action: "setup",
    audience: credential.audience,
    scopes: [...credential.scopes],
    credentialRef: credential.credentialRef,
    issuedAt: credential.createdAt,
    expiresAt: credential.expiresAt,
    reusedCredential: reused,
    rotated,
    envVar,
    agents: agentResults,
    warnings,
    errors,
  };
}

export function runMcpStatus(
  input: {
    agentFlag?: string;
    portFlag?: string;
    urlFlag?: string;
  } = {},
  context: McpContextOptions = {},
): McpStatusResult {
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
  const endpointParsed = resolveMcpEndpoint({
    ...(input.portFlag !== undefined ? { portFlag: input.portFlag } : {}),
    ...(input.urlFlag !== undefined ? { urlFlag: input.urlFlag } : {}),
    env,
  });
  if (!endpointParsed.ok) {
    throw new Error(endpointParsed.error);
  }

  const stored = readStoredMcpCliCredential(directory);
  const dbState =
    stored !== null
      ? inspectCredentialInHistory(directory, stored.credentialId, nowMs)
      : null;

  const credentialSummary: McpStatusResult["credential"] =
    stored === null
      ? {
          present: false,
          credentialRef: null,
          audience: null,
          scopes: [],
          issuedAt: null,
          expiresAt: null,
          active: false,
          revoked: false,
          expired: false,
        }
      : {
          present: true,
          credentialRef: stored.credentialRef,
          audience: dbState?.audience ?? stored.audience,
          scopes: dbState?.exists ? dbState.scopes : stored.scopes,
          issuedAt: dbState?.issuedAt ?? stored.createdAt,
          expiresAt: dbState?.expiresAt ?? stored.expiresAt,
          active: dbState?.active ?? false,
          revoked: dbState?.revoked ?? false,
          expired: dbState?.expired ?? Date.parse(stored.expiresAt) <= nowMs,
        };

  const warnings: string[] = [];
  const errors: string[] = [];
  const agents: McpAgentStatusEntry[] = [];

  if (stored !== null && !credentialSummary.active) {
    warnings.push(
      credentialSummary.revoked
        ? `CLI credential ${stored.credentialRef} is revoked; run \`${currentCollectorInvocation()} mcp setup --rotate\`.`
        : credentialSummary.expired
          ? `CLI credential ${stored.credentialRef} is expired; run \`${currentCollectorInvocation()} mcp setup --rotate\`.`
          : `CLI credential ${stored.credentialRef} was not found in history.sqlite; run \`${currentCollectorInvocation()} mcp setup\`.`,
    );
  }

  for (const agent of agentParsed.agents) {
    const target = targets[agent];

    if (agent === "codex") {
      let loadedCodex: { exists: false } | { exists: true; content: string };
      try {
        loadedCodex = readRegularTextFileNoFollow(target.configPath);
      } catch (error) {
        const message = `could not read ${target.configPath}: ${(error as Error).message}`;
        errors.push(message);
        agents.push({
          agent,
          configPath: target.configPath,
          detected: target.detected,
          exists: true,
          configured: false,
          transportField: null,
          url: null,
          authMode: "none",
          envVar: null,
          credentialMatchesActive: null,
          error: message,
        });
        continue;
      }
      if (!loadedCodex.exists) {
        agents.push({
          agent,
          configPath: target.configPath,
          detected: target.detected,
          exists: false,
          configured: false,
          transportField: null,
          url: null,
          authMode: "none",
          envVar: null,
          credentialMatchesActive: null,
        });
        continue;
      }
      const raw = loadedCodex.content;
      const inspected = inspectCodexTomlSection(raw);
      if (!inspected.ok) {
        const message = `${target.configPath}: ${inspected.error}`;
        errors.push(message);
        agents.push({
          agent,
          configPath: target.configPath,
          detected: target.detected,
          exists: true,
          configured: false,
          transportField: null,
          url: null,
          authMode: "none",
          envVar: null,
          credentialMatchesActive: null,
          error: message,
        });
        continue;
      }
      if (!inspected.configured) {
        agents.push({
          agent,
          configPath: target.configPath,
          detected: target.detected,
          exists: true,
          configured: false,
          transportField: null,
          url: null,
          authMode: "none",
          envVar: null,
          credentialMatchesActive: null,
        });
        continue;
      }
      const authMode =
        inspected.envVar !== null
          ? ("env-var" as const)
          : inspected.bearerToken !== null
            ? ("bearer" as const)
            : ("none" as const);
      const matches =
        authMode === "bearer" && stored !== null && credentialSummary.active
          ? inspected.bearerToken === stored.token
          : null;
      agents.push({
        agent,
        configPath: target.configPath,
        detected: target.detected,
        exists: true,
        configured: true,
        transportField: inspected.url !== null ? "url" : null,
        url: inspected.url,
        authMode,
        envVar: inspected.envVar,
        credentialMatchesActive: matches,
      });
      continue;
    }

    const loaded = parseJsonObjectFile(target.configPath);
    if (!loaded.ok) {
      errors.push(loaded.error);
      agents.push({
        agent,
        configPath: target.configPath,
        detected: target.detected,
        exists: true,
        configured: false,
        transportField: null,
        url: null,
        authMode: "none",
        envVar: null,
        credentialMatchesActive: null,
        error: loaded.error,
      });
      continue;
    }
    if (!loaded.exists) {
      agents.push({
        agent,
        configPath: target.configPath,
        detected: target.detected,
        exists: false,
        configured: false,
        transportField: null,
        url: null,
        authMode: "none",
        envVar: null,
        credentialMatchesActive: null,
      });
      continue;
    }

    const mcpServers = isPlainObject(loaded.value.mcpServers)
      ? loaded.value.mcpServers
      : null;
    const seorakEntry =
      mcpServers !== null && isPlainObject(mcpServers.seorak)
        ? mcpServers.seorak
        : null;

    if (seorakEntry === null) {
      agents.push({
        agent,
        configPath: target.configPath,
        detected: target.detected,
        exists: true,
        configured: false,
        transportField: null,
        url: null,
        authMode: "none",
        envVar: null,
        credentialMatchesActive: null,
      });
      continue;
    }

    const expectedField = transportFieldForAgent(agent);
    const detectedField =
      typeof seorakEntry.httpUrl === "string"
        ? ("httpUrl" as const)
        : typeof seorakEntry.serverUrl === "string"
          ? ("serverUrl" as const)
          : typeof seorakEntry.url === "string"
            ? ("url" as const)
            : null;
    const configuredUrl =
      detectedField !== null ? (seorakEntry[detectedField] as string) : null;

    let entryWarning: string | undefined;
    if (detectedField !== null && detectedField !== expectedField) {
      entryWarning = `${agent} expects "${expectedField}" for Streamable HTTP, found "${detectedField}"`;
      warnings.push(`${target.configPath}: ${entryWarning}`);
    }

    const headers = isPlainObject(seorakEntry.headers) ? seorakEntry.headers : null;
    const rawAuth =
      headers?.Authorization ?? headers?.authorization;
    const parsedAuth = parseAuthorizationValue(rawAuth);
    if (agent === "antigravity" && parsedAuth.authMode === "env-var") {
      entryWarning = "Antigravity does not expand environment variables in mcp_config.json";
      warnings.push(`${target.configPath}: ${entryWarning}`);
    }
    const matches =
      parsedAuth.authMode === "bearer" && stored !== null && credentialSummary.active
        ? parsedAuth.bearerToken === stored.token
        : null;

    agents.push({
      agent,
      configPath: target.configPath,
      detected: target.detected,
      exists: true,
      configured: true,
      transportField: detectedField,
      url: configuredUrl,
      authMode: parsedAuth.authMode,
      envVar: parsedAuth.envVar,
      credentialMatchesActive: matches,
      ...(entryWarning !== undefined ? { warning: entryWarning } : {}),
    });
  }

  return {
    ok: errors.length === 0,
    action: "status",
    expectedAudience: endpointParsed.url,
    credential: credentialSummary,
    agents,
    warnings,
    errors,
  };
}

export function runMcpPrint(
  input: {
    agentFlag?: string;
    portFlag?: string;
    urlFlag?: string;
    envVarFlag?: string | boolean;
  } = {},
  context: McpContextOptions = {},
): McpPrintResult {
  const env = context.env ?? process.env;
  const directory = context.directory ?? collectorDir();
  const targets = resolveAgentTargets({
    ...(context.homeDir !== undefined ? { homeDir: context.homeDir } : {}),
    env,
  });

  const agentParsed = parseAgentSelection(input.agentFlag, targets, "detected");
  if (!agentParsed.ok) throw new Error(agentParsed.error);

  const envVarParsed = parseEnvVarFlag(input.envVarFlag);
  if (!envVarParsed.ok) throw new Error(envVarParsed.error);

  const endpointParsed = resolveMcpEndpoint({
    ...(input.portFlag !== undefined ? { portFlag: input.portFlag } : {}),
    ...(input.urlFlag !== undefined ? { urlFlag: input.urlFlag } : {}),
    env,
  });
  if (!endpointParsed.ok) throw new Error(endpointParsed.error);

  const stored = readStoredMcpCliCredential(directory);
  const envVar = envVarParsed.envVar;
  const warnings: string[] = [];
  const snippets: McpPrintSnippet[] = [];

  for (const agent of agentParsed.agents) {
    const target = targets[agent];
    let warning: string | undefined;
    const auth =
      agent === "antigravity"
        ? (() => {
            if (envVar !== null) {
              warning =
                "Antigravity does not expand environment variables; showing bearer placeholder instead.";
              warnings.push(warning);
            }
            return {
              mode: "bearer" as const,
              token: stored?.token ?? "<srkx_mcp_credential>",
            };
          })()
        : envVar !== null
          ? { mode: "env-var" as const, envVar }
          : {
              mode: "bearer" as const,
              token: stored?.token ?? "<srkx_mcp_credential>",
            };

    if (agent === "codex") {
      snippets.push({
        agent,
        configPath: target.configPath,
        format: "toml",
        snippet: renderCodexSeorakSection(endpointParsed.url, auth),
      });
    } else {
      const doc = {
        mcpServers: {
          seorak: buildJsonServerEntry(agent, endpointParsed.url, auth),
        },
      };
      snippets.push({
        agent,
        configPath: target.configPath,
        format: "json",
        snippet: JSON.stringify(doc, null, 2),
        ...(warning !== undefined ? { warning } : {}),
      });
    }
  }

  return {
    ok: true,
    action: "print",
    audience: endpointParsed.url,
    envVar,
    snippets,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// CLI handler (`cmdMcp` wired from `cli.ts`)
// ---------------------------------------------------------------------------

type McpFlagSpec = {
  boolean?: ReadonlySet<string>;
  value?: ReadonlySet<string>;
  optionalValue?: ReadonlySet<string>;
};

const MCP_SETUP_FLAGS: McpFlagSpec = {
  boolean: new Set(["rotate", "json"]),
  value: new Set(["agent", "days", "scopes", "port", "url"]),
  optionalValue: new Set(["env-var"]),
};

const MCP_STATUS_FLAGS: McpFlagSpec = {
  boolean: new Set(["json"]),
  value: new Set(["agent", "port", "url"]),
};

const MCP_REMOVE_FLAGS: McpFlagSpec = {
  boolean: new Set(["json"]),
  value: new Set(["agent"]),
};

const MCP_PRINT_FLAGS: McpFlagSpec = {
  boolean: new Set(["json"]),
  value: new Set(["agent", "port", "url"]),
  optionalValue: new Set(["env-var"]),
};

function validateMcpFlags(
  flags: Record<string, string | boolean>,
  spec: McpFlagSpec,
  label: string,
): string | null {
  const allowed = new Set<string>([
    ...(spec.boolean ?? []),
    ...(spec.value ?? []),
    ...(spec.optionalValue ?? []),
  ]);
  for (const [name, value] of Object.entries(flags)) {
    if (!allowed.has(name)) return `unknown ${label} flag: --${name}`;
    if (spec.boolean?.has(name) && value !== true) {
      return `--${name} does not take a value`;
    }
    if (spec.value?.has(name) && typeof value !== "string") {
      return `--${name} requires a value`;
    }
  }
  return null;
}

export function cmdMcpWith(
  deps: McpSetupCommandDeps,
  action: McpCliAction,
  extraPositionals: string[],
  flags: Record<string, string | boolean>,
  context: McpContextOptions = {},
): number {
  if (extraPositionals.length > 0) {
    console.error(`✘ unexpected mcp ${action} argument: ${extraPositionals[0]}`);
    return 1;
  }

  const spec =
    action === "setup"
      ? MCP_SETUP_FLAGS
      : action === "status"
        ? MCP_STATUS_FLAGS
        : action === "remove"
          ? MCP_REMOVE_FLAGS
          : MCP_PRINT_FLAGS;

  const flagError = validateMcpFlags(flags, spec, `mcp ${action}`);
  if (flagError !== null) {
    console.error(`✘ ${flagError}`);
    return 1;
  }

  const jsonOutput = flags.json === true;

  try {
    if (action === "setup") {
      const result = runMcpSetupWith(
        deps,
        {
          ...(typeof flags.agent === "string" ? { agentFlag: flags.agent } : {}),
          ...(typeof flags.days === "string" ? { daysFlag: flags.days } : {}),
          ...(typeof flags.scopes === "string" ? { scopesFlag: flags.scopes } : {}),
          ...(typeof flags.port === "string" ? { portFlag: flags.port } : {}),
          ...(typeof flags.url === "string" ? { urlFlag: flags.url } : {}),
          rotate: flags.rotate === true,
          ...(flags["env-var"] !== undefined ? { envVarFlag: flags["env-var"] } : {}),
        },
        context,
      );
      if (jsonOutput) {
        console.log(JSON.stringify(result, null, 2));
        return result.ok ? 0 : 1;
      }
      const credVerb = result.rotated
        ? "rotated"
        : result.reusedCredential
          ? "reused"
          : "minted";
      console.log(`seorak mcp setup\n`);
      console.log(
        `✓ ${credVerb} MCP credential ${result.credentialRef} -> ${result.audience}`,
      );
      console.log(
        `  scopes: ${result.scopes.join(", ")} (expires ${result.expiresAt.slice(0, 10)})`,
      );
      for (const entry of result.agents) {
        if (entry.status === "configured") {
          console.log(
            `✓ ${entry.agent}: wrote ${entry.configPath} (${entry.transportField}, ${entry.authMode})`,
          );
          if (entry.backedUp) {
            console.log(`  backed up previous config to ${entry.configPath}.bak`);
          }
        } else if (entry.status === "unchanged") {
          console.log(`✓ ${entry.agent}: already up to date (${entry.configPath})`);
        } else if (entry.status === "skipped") {
          console.log(`! ${entry.agent}: skipped (${entry.warning ?? "unsupported mode"})`);
        } else {
          console.error(`✘ ${entry.agent}: ${entry.error ?? "failed"}`);
        }
      }
      if (result.envVar !== null) {
        const stored = readStoredMcpCliCredential(
          context.directory ?? collectorDir(),
        );
        if (stored !== null && !result.reusedCredential) {
          console.log(
            `\nExport ${result.envVar} before starting your coding agent:\n  export ${result.envVar}="${stored.token}"`,
          );
        } else {
          console.log(
            `\nEnsure ${result.envVar} is exported in your agent shell environment.`,
          );
        }
      }
      return result.ok ? 0 : 1;
    }

    if (action === "status") {
      const result = runMcpStatus(
        {
          ...(typeof flags.agent === "string" ? { agentFlag: flags.agent } : {}),
          ...(typeof flags.port === "string" ? { portFlag: flags.port } : {}),
          ...(typeof flags.url === "string" ? { urlFlag: flags.url } : {}),
        },
        context,
      );
      if (jsonOutput) {
        console.log(JSON.stringify(result, null, 2));
        return result.ok ? 0 : 1;
      }
      console.log("seorak mcp status\n");
      if (result.credential.present) {
        const stateLabel = result.credential.active
          ? "active"
          : result.credential.revoked
            ? "revoked"
            : result.credential.expired
              ? "expired"
              : "missing-in-db";
        console.log(
          `  credential: ${result.credential.credentialRef} [${stateLabel}] (${result.credential.audience})`,
        );
        console.log(
          `  scopes: ${result.credential.scopes.join(", ")}, expires: ${result.credential.expiresAt?.slice(0, 10) ?? "unknown"}`,
        );
      } else {
        console.log("  credential: none provisioned by CLI");
      }
      for (const entry of result.agents) {
        if (entry.error) {
          console.error(`  ✘ ${entry.agent}: ${entry.error}`);
        } else if (entry.configured) {
          const authDesc =
            entry.authMode === "env-var" && entry.envVar
              ? `env ${entry.envVar}`
              : entry.authMode;
          console.log(
            `  ✓ ${entry.agent}: ${entry.url ?? "configured"} (${entry.transportField ?? "unknown"}, ${authDesc}) [${entry.configPath}]`,
          );
          if (entry.warning) {
            console.log(`    ! ${entry.warning}`);
          }
        } else {
          console.log(
            `  - ${entry.agent}: not configured (${entry.detected ? "installed" : "not detected"}) [${entry.configPath}]`,
          );
        }
      }
      return result.ok ? 0 : 1;
    }

    if (action === "remove") {
      const result = deps.runMcpRemove(
        {
          ...(typeof flags.agent === "string" ? { agentFlag: flags.agent } : {}),
        },
        context,
      );
      if (jsonOutput) {
        console.log(JSON.stringify(result, null, 2));
        return result.ok ? 0 : 1;
      }
      console.log("seorak mcp remove\n");
      for (const entry of result.agents) {
        if (entry.error) {
          console.error(`  ✘ ${entry.agent}: ${entry.error}`);
        } else if (entry.removed) {
          console.log(`  ✓ ${entry.agent}: removed seorak from ${entry.configPath}`);
        }
      }
      if (result.revokedCredential && result.credentialRef) {
        console.log(`  ✓ revoked credential ${result.credentialRef}`);
      }
      return result.ok ? 0 : 1;
    }

    const result = runMcpPrint(
      {
        ...(typeof flags.agent === "string" ? { agentFlag: flags.agent } : {}),
        ...(typeof flags.port === "string" ? { portFlag: flags.port } : {}),
        ...(typeof flags.url === "string" ? { urlFlag: flags.url } : {}),
        ...(flags["env-var"] !== undefined ? { envVarFlag: flags["env-var"] } : {}),
      },
      context,
    );
    if (jsonOutput) {
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }
    for (const item of result.snippets) {
      console.log(`# ${item.agent} (${item.configPath})\n${item.snippet}\n`);
    }
    return 0;
  } catch (error) {
    if (jsonOutput) {
      console.log(
        JSON.stringify(
          { ok: false, action, error: (error as Error).message },
          null,
          2,
        ),
      );
    } else {
      console.error(`✘ mcp ${action} failed: ${(error as Error).message}`);
    }
    return 1;
  }
}
