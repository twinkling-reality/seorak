/**
 * Read-only local multi-account profile discovery (default directories,
 * sibling directories, shell rc exports/aliases) and bulk connect-all
 * onboarding.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  ACCOUNT_PROFILE_AGENTS,
  ACCOUNT_QUOTA_CAPABILITIES,
  type AccountDiscoverySource,
  type AccountHookStatus,
  type AccountProfileAgent,
  type DiscoveredAccountCandidate,
  type LocalAccountDiscoveryResult,
} from "@seorak/types";
import { isMissing } from "../fs-utils.ts";
import { inspectProfileHooks } from "../install.ts";
import { collectorDir, repoSaltPath } from "../paths.ts";
import { readAccountProfiles } from "./read.ts";
import {
  readTransientLocalAccountIdentity,
  suggestAccountLabel,
} from "./identity.ts";
import {
  MAX_SHELL_RC_BYTES,
  buildLaunchCommand,
  canonicalizeConfigDir,
  defaultConfigDirForAgent,
  deriveAccountRef,
  expandHomeDir,
  type ConnectAllDiscoveredInput,
  type ConnectAllDiscoveredResult,
  type StoredAccountProfile,
} from "./types.ts";


export interface RawDiscoveryHit {
  agent: AccountProfileAgent;
  configDir: string;
  source: AccountDiscoverySource;
  aliasHint?: string;
}

function isExistingDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function resolveShellPathToken(raw: string, home: string): string | null {
  const unquoted = raw.trim().replace(/^["']|["']$/g, "").trim();
  if (!unquoted || unquoted.includes("\0")) return null;
  if (unquoted.includes("$(") || unquoted.includes("`")) return null;
  const expanded = unquoted
    .replace(/^\$HOME(?=\/|$)/, home)
    .replace(/^\$\{HOME\}(?=\/|$)/, home);
  const withHome = expandHomeDir(expanded, home);
  if (!isAbsolute(withHome)) return null;
  try {
    return canonicalizeConfigDir(withHome, home);
  } catch {
    return null;
  }
}

/**
 * Parse ONLY profile config-dir variables (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
 * `GEMINI_CLI_HOME`, `CURSOR_CONFIG_DIR`, `SEORAK_ANTIGRAVITY_DIR`) from a
 * shell RC text. Ignores all other environment variables, keys, and tokens.
 */
export function extractShellProfileHints(
  text: string,
  home: string,
): Array<{ agent: AccountProfileAgent; configDir: string; aliasHint?: string }> {
  const hits: Array<{
    agent: AccountProfileAgent;
    configDir: string;
    aliasHint?: string;
  }> = [];
  const envToAgent: Record<string, AccountProfileAgent> = {
    CLAUDE_CONFIG_DIR: "claude-code",
    CODEX_HOME: "codex",
    GEMINI_CLI_HOME: "gemini-cli",
    CURSOR_CONFIG_DIR: "cursor",
    SEORAK_ANTIGRAVITY_DIR: "antigravity",
  };
  const assignmentPattern =
    /\b(CLAUDE_CONFIG_DIR|CODEX_HOME|GEMINI_CLI_HOME|CURSOR_CONFIG_DIR|SEORAK_ANTIGRAVITY_DIR)=(?:"([^"\n]+)"|'([^'\n]+)'|([^\s'"`;|&]+))/g;
  const fishSetPattern =
    /\bset\s+(?:-[A-Za-z]+\s+)*(CLAUDE_CONFIG_DIR|CODEX_HOME|GEMINI_CLI_HOME|CURSOR_CONFIG_DIR|SEORAK_ANTIGRAVITY_DIR)\s+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s'"`;|&]+))/g;
  const aliasPattern = /^\s*alias\s+([A-Za-z0-9_.-]+)=/;
  const fishAliasPattern = /^\s*(?:alias|function)\s+([A-Za-z0-9_.-]+)/;

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const aliasMatch = aliasPattern.exec(trimmed) ?? fishAliasPattern.exec(trimmed);
    const aliasHint = aliasMatch?.[1];

    for (const pattern of [assignmentPattern, fishSetPattern]) {
      pattern.lastIndex = 0;
      let match = pattern.exec(trimmed);
      while (match) {
        const envName = match[1];
        const rawPath = match[2] ?? match[3] ?? match[4] ?? "";
        const agent = envName !== undefined ? envToAgent[envName] : undefined;
        const resolved = agent ? resolveShellPathToken(rawPath, home) : null;
        if (agent && resolved) {
          hits.push({
            agent,
            configDir: resolved,
            ...(aliasHint !== undefined ? { aliasHint } : {}),
          });
        }
        match = pattern.exec(trimmed);
      }
    }
  }
  return hits;
}

function hasCredentialFileForProfile(
  agent: AccountProfileAgent,
  configDir: string,
): boolean {
  // Existence check ONLY: never reads or opens credential files.
  if (agent === "claude-code") {
    return (
      existsSync(join(configDir, ".credentials.json")) ||
      existsSync(join(configDir, "credentials.json"))
    );
  }
  if (agent === "codex") {
    return existsSync(join(configDir, "auth.json"));
  }
  if (agent === "gemini-cli") {
    return (
      existsSync(join(configDir, "oauth_creds.json")) ||
      existsSync(join(configDir, "google_accounts.json"))
    );
  }
  return false;
}

function scanSiblingDirs(home: string): RawDiscoveryHit[] {
  const hits: RawDiscoveryHit[] = [];
  const checkRoot = (
    rootDir: string,
    rules: Array<{ pattern: RegExp; agent: AccountProfileAgent }>,
  ) => {
    if (!isExistingDir(rootDir)) return;
    let entries: string[];
    try {
      entries = readdirSync(rootDir);
    } catch {
      return;
    }
    for (const name of entries) {
      const matched = rules.find((rule) => rule.pattern.test(name));
      if (!matched) continue;
      const fullPath = join(rootDir, name);
      if (!isExistingDir(fullPath)) continue;
      try {
        hits.push({
          agent: matched.agent,
          configDir: canonicalizeConfigDir(fullPath, home),
          source: "sibling-dir",
        });
      } catch {
        // Skip unreadable or invalid paths.
      }
    }
  };

  checkRoot(home, [
    { pattern: /^\.claude(?:[-_].+|[0-9]+)$/i, agent: "claude-code" },
    { pattern: /^\.codex(?:[-_].+|[0-9]+)$/i, agent: "codex" },
    { pattern: /^\.gemini(?:[-_].+|[0-9]+)$/i, agent: "gemini-cli" },
    { pattern: /^\.cursor(?:[-_].+|[0-9]+)$/i, agent: "cursor" },
  ]);
  checkRoot(join(home, ".config"), [
    { pattern: /^claude(?:[-_].+|[0-9]+)?$/i, agent: "claude-code" },
    { pattern: /^codex(?:[-_].+|[0-9]+)?$/i, agent: "codex" },
    { pattern: /^gemini(?:[-_].+|[0-9]+)?$/i, agent: "gemini-cli" },
    { pattern: /^cursor(?:[-_].+|[0-9]+)?$/i, agent: "cursor" },
    { pattern: /^opencode(?:[-_].+|[0-9]+)$/i, agent: "opencode" },
  ]);
  checkRoot(join(home, ".gemini"), [
    { pattern: /^antigravity(?:[-_].+|[0-9]+)$/i, agent: "antigravity" },
  ]);
  checkRoot(join(home, ".local", "share"), [
    { pattern: /^opencode(?:[-_].+|[0-9]+)$/i, agent: "opencode" },
  ]);

  return hits;
}

function scanShellRcFiles(home: string): RawDiscoveryHit[] {
  const rcFiles = [
    join(home, ".zshrc"),
    join(home, ".zprofile"),
    join(home, ".bashrc"),
    join(home, ".bash_profile"),
    join(home, ".config", "fish", "config.fish"),
  ];
  const hits: RawDiscoveryHit[] = [];
  for (const rcPath of rcFiles) {
    if (!existsSync(rcPath)) continue;
    try {
      const stats = statSync(rcPath);
      if (!stats.isFile() || stats.size > MAX_SHELL_RC_BYTES) continue;
      const text = readFileSync(rcPath, "utf8");
      for (const hint of extractShellProfileHints(text, home)) {
        hits.push({
          agent: hint.agent,
          configDir: hint.configDir,
          source: "shell-rc",
          ...(hint.aliasHint !== undefined ? { aliasHint: hint.aliasHint } : {}),
        });
      }
    } catch {
      // Skip unreadable RC files.
    }
  }
  return hits;
}

/**
 * The profile folders of every agent on this machine, connected or not. Only
 * looks, and writes nothing.
 */
export function discoverProfileFolders(options: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): RawDiscoveryHit[] {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const rawHits: RawDiscoveryHit[] = [];

  // 1. Environment variables.
  const envChecks: Array<[string | undefined, AccountProfileAgent]> = [
    [env.CLAUDE_CONFIG_DIR, "claude-code"],
    [env.CODEX_HOME, "codex"],
    [env.GEMINI_CLI_HOME, "gemini-cli"],
    [env.CURSOR_CONFIG_DIR, "cursor"],
  ];
  for (const [value, agent] of envChecks) {
    if (typeof value !== "string" || value.trim().length === 0) continue;
    try {
      rawHits.push({
        agent,
        configDir: canonicalizeConfigDir(value, home),
        source: "shell-rc",
      });
    } catch {
      // Ignore malformed env paths.
    }
  }
  if (typeof env.SEORAK_OPENCODE_DB === "string" && env.SEORAK_OPENCODE_DB.trim().length > 0) {
    try {
      const canonicalDb = canonicalizeConfigDir(env.SEORAK_OPENCODE_DB, home);
      rawHits.push({
        agent: "opencode",
        configDir: dirname(canonicalDb),
        source: "shell-rc",
      });
    } catch {
      // Ignore malformed OpenCode DB path.
    }
  }
  if (typeof env.SEORAK_CODEX_EXTRA_DIRS === "string") {
    for (const part of env.SEORAK_CODEX_EXTRA_DIRS.split(":")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      try {
        const canonical = canonicalizeConfigDir(trimmed, home);
        const configDir =
          basename(canonical) === "sessions" ? dirname(canonical) : canonical;
        rawHits.push({ agent: "codex", configDir, source: "codex-extra-dir" });
      } catch {
        // Ignore invalid extra dir entries.
      }
    }
  }

  if (typeof env.SEORAK_ANTIGRAVITY_DIR === "string") {
    for (const part of env.SEORAK_ANTIGRAVITY_DIR.split(":")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      try {
        rawHits.push({
          agent: "antigravity",
          configDir: canonicalizeConfigDir(trimmed, home),
          source: "shell-rc",
        });
      } catch {
        // Ignore invalid Antigravity dir entries.
      }
    }
  }
  for (const agent of ACCOUNT_PROFILE_AGENTS) {
    const defaultDir = defaultConfigDirForAgent(agent, home);
    if (!isExistingDir(defaultDir)) continue;
    try {
      rawHits.push({
        agent,
        configDir: canonicalizeConfigDir(defaultDir, home),
        source: "default-dir",
      });
    } catch {
      // Ignore invalid default path.
    }
  }

  // 3. Sibling directories (~/.claude-*, ~/.codex-*, ~/.config/claude*, ...).
  rawHits.push(...scanSiblingDirs(home));

  // 4. Shell RC alias / export hints.
  rawHits.push(...scanShellRcFiles(home));

  // Deduplicate by (agent, configDir), keeping the highest-priority source & alias hint.
  const sourceRank: Record<AccountDiscoverySource, number> = {
    "shell-rc": 4,
    "codex-extra-dir": 3,
    "sibling-dir": 2,
    "default-dir": 1,
  };
  const deduped = new Map<string, RawDiscoveryHit>();
  for (const hit of rawHits) {
    const key = `${hit.agent}\0${hit.configDir}`;
    const prev = deduped.get(key);
    if (!prev) {
      deduped.set(key, hit);
      continue;
    }
    if (sourceRank[hit.source] > sourceRank[prev.source]) {
      const mergedAlias = hit.aliasHint ?? prev.aliasHint;
      deduped.set(key, {
        ...hit,
        ...(mergedAlias !== undefined ? { aliasHint: mergedAlias } : {}),
      });
    } else if (!prev.aliasHint && hit.aliasHint) {
      deduped.set(key, { ...prev, aliasHint: hit.aliasHint });
    }
  }

  return [...deduped.values()].sort((a, b) => {
    if (a.agent !== b.agent) return a.agent.localeCompare(b.agent);
    return a.configDir.localeCompare(b.configDir);
  });
}

/**
 * Discover local AI account profiles on this machine without reading any
 * tokens, keys, or credential payloads.
 */
export function discoverLocalAccounts(options: {
  directory?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  /** For a command that only lists: where there is no salt yet it writes none, and the
   *  references are this call's own. */
  listOnly?: boolean;
} = {}): LocalAccountDiscoveryResult {
  const home = options.homeDir ?? homedir();
  const dir = options.directory ?? collectorDir();
  const salt = options.listOnly === true && isMissing(repoSaltPath(dir)) ? randomUUID() : undefined;
  const existing = readAccountProfiles(dir);
  const byRef = new Map(existing.map((profile) => [profile.accountRef, profile]));
  const usedLabels = existing.map((profile) => profile.label);
  const candidates: DiscoveredAccountCandidate[] = [];

  for (const hit of discoverProfileFolders(options)) {
    const accountRef = deriveAccountRef(hit.agent, hit.configDir, dir, home, salt);
    const connected = byRef.get(accountRef) ?? null;
    const transientIdentity = readTransientLocalAccountIdentity(
      hit.agent,
      hit.configDir,
      home,
    );
    const suggestedLabel = connected
      ? connected.label
      : suggestAccountLabel(
          hit.agent,
          hit.configDir,
          usedLabels,
          hit.aliasHint,
          home,
          transientIdentity.displayName,
        );
    if (!connected) usedLabels.push(suggestedLabel);
    const hookHealth = inspectProfileHooks(hit.agent, hit.configDir);

    candidates.push({
      accountRef,
      agent: hit.agent,
      configDir: hit.configDir,
      ...(transientIdentity.accountHint !== null
        ? { accountHint: transientIdentity.accountHint }
        : {}),
      suggestedLabel,
      launchCommand: buildLaunchCommand(hit.agent, hit.configDir, home),
      source: hit.source,
      alreadyConnected: connected !== null,
      hasCredentialsFile: hasCredentialFileForProfile(hit.agent, hit.configDir),
      hookStatus: hookHealth.hookStatus,
    });
  }

  return {
    discoveredAt: (options.now ?? new Date()).toISOString(),
    candidates,
  };
}
