/**
 * Shared profile types, path canonicalization, accountRef derivation, and
 * copyable launch-command formatting for local multi-account profiles.
 */
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import {
  ACCOUNT_LABEL_MAX_LENGTH,
  ACCOUNT_PROFILE_AGENTS,
  type AccountHookStatus,
  type AccountProfileAgent,
  type AccountRef,
  type LocalAccountDiscoveryResult,
} from "@seorak/types";
import { readOrCreateSalt } from "../salt.ts";
import type { InstallResult, LeftOutEvents } from "../install.ts";


export const ACCOUNTS_REGISTRY_VERSION = 1 as const;
export const MAX_SHELL_RC_BYTES = 256 * 1024;
export const MAX_PROFILE_META_BYTES = 4 * 1024 * 1024;
export const MAX_PROFILES = 64;

export interface StoredAccountProfile {
  accountRef: AccountRef;
  agent: AccountProfileAgent;
  label: string;
  configDir: string;
  quotaPollingEnabled: boolean;
  /** Optional local-only monthly plan cost in USD (never synced or emitted). */
  monthlyCostUsd?: number | null;
  addedAt: string;
}

export interface StoredAccountsRegistryFile {
  version: typeof ACCOUNTS_REGISTRY_VERSION;
  profiles: StoredAccountProfile[];
}

export interface AddAccountProfileInput {
  agent: AccountProfileAgent;
  configDir: string;
  label?: string;
  quotaPollingEnabled?: boolean;
  monthlyCostUsd?: number | null;
  installHooks?: boolean;
  directory?: string;
  homeDir?: string;
  binDir?: string;
  now?: Date;
}

export interface AddAccountProfileResult {
  profile: StoredAccountProfile;
  created: boolean;
  launchCommand: string;
  hookStatus: AccountHookStatus;
  hooksBound: number;
  hooksExpected: number;
  hookInstall: InstallResult | null;
}

export interface UpdateAccountProfileInput {
  accountRef: string;
  label?: string;
  quotaPollingEnabled?: boolean;
  monthlyCostUsd?: number | null;
  repairHooks?: boolean;
  directory?: string;
  homeDir?: string;
  binDir?: string;
}

export interface UpdateAccountProfileResult {
  profile: StoredAccountProfile;
  launchCommand: string;
  hookStatus: AccountHookStatus;
  hooksBound: number;
  hooksExpected: number;
  hookInstall: InstallResult | null;
}

export interface RemoveAccountProfileInput {
  accountRefOrLabel: string;
  stripHooks?: boolean;
  directory?: string;
}

export interface RemoveAccountProfileResult {
  removed: StoredAccountProfile;
  hookRemoval: InstallResult | null;
}

export interface RegisteredCodexSessionRoot {
  accountRef: AccountRef;
  label: string;
  configDir: string;
  sessionsRoot: string;
}

export interface RegisteredAntigravityRoot {
  accountRef: AccountRef;
  label: string;
  configDir: string;
}

export interface RegisteredOpenCodeRoot {
  accountRef: AccountRef;
  label: string;
  configDir: string;
}

export interface ConnectAllDiscoveredInput {
  directory?: string;
  homeDir?: string;
  binDir?: string;
  env?: NodeJS.ProcessEnv;
  agents?: readonly AccountProfileAgent[];
  quotaPollingEnabled?: boolean;
  installHooks?: boolean;
  repairExistingHooks?: boolean;
  now?: Date;
}

export interface ConnectAllDiscoveredResult {
  discovered: LocalAccountDiscoveryResult;
  connected: Array<{
    accountRef: AccountRef;
    label: string;
    agent: AccountProfileAgent;
    configDir: string;
    launchCommand: string;
    hookStatus: AccountHookStatus;
    quotaPollingEnabled: boolean;
    /** The events that this Claude Code does not know, when there are any. */
    leftOut?: LeftOutEvents;
  }>;
  repaired: Array<{
    accountRef: AccountRef;
    label: string;
    agent: AccountProfileAgent;
    hookStatus: AccountHookStatus;
    /** The events that this Claude Code does not know, when there are any. */
    leftOut?: LeftOutEvents;
  }>;
  errors: Array<{
    agent: AccountProfileAgent;
    configDir: string;
    error: string;
  }>;
}

export function isProfileAgent(value: unknown): value is AccountProfileAgent {
  return (
    typeof value === "string" &&
    (ACCOUNT_PROFILE_AGENTS as readonly string[]).includes(value)
  );
}

/** Expand a leading `~` or `~/` using the provided home directory. */
export function expandHomeDir(rawPath: string, home: string = homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(home, trimmed.slice(2));
  }
  return trimmed;
}

/** Canonicalize a local profile directory path without requiring it to exist yet. */
export function canonicalizeConfigDir(rawPath: string, home: string = homedir()): string {
  const expanded = expandHomeDir(rawPath, home);
  if (!expanded || expanded.includes("\0")) {
    throw new Error("Profile configDir must be a non-empty path without NUL bytes.");
  }
  if (!isAbsolute(expanded)) {
    throw new Error(`Profile configDir must be an absolute path: ${rawPath}`);
  }
  const resolved = normalize(resolve(expanded));
  const root = resolve(resolved, sep);
  if (resolved === root) {
    throw new Error("Profile configDir cannot be the filesystem root.");
  }
  let cursor = resolved;
  const tail: string[] = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
  let canonicalBase = cursor;
  if (existsSync(cursor)) {
    try {
      canonicalBase = realpathSync(cursor);
    } catch {
      canonicalBase = cursor;
    }
  }
  return normalize(join(canonicalBase, ...tail));
}

/** Sanitize and validate a local user-visible account label. */
export function sanitizeAccountLabel(rawLabel: string): string {
  const cleaned = rawLabel
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) {
    throw new Error("Account label must not be empty.");
  }
  if (cleaned.length > ACCOUNT_LABEL_MAX_LENGTH) {
    throw new Error(
      `Account label must be ${ACCOUNT_LABEL_MAX_LENGTH} characters or fewer.`,
    );
  }
  return cleaned;
}

/** Default config directory for each supported AI coding agent. */
export function defaultConfigDirForAgent(
  agent: AccountProfileAgent,
  home: string = homedir(),
): string {
  switch (agent) {
    case "claude-code":
      return join(home, ".claude");
    case "codex":
      return join(home, ".codex");
    case "gemini-cli":
      return join(home, ".gemini");
    case "cursor":
      return join(home, ".cursor");
    case "antigravity":
      return join(home, ".gemini", "antigravity");
    case "opencode":
      return join(home, ".local", "share", "opencode");
  }
}

export function shellQuoteIfNeeded(value: string): string {
  if (/^[A-Za-z0-9_./:~-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function displayConfigDirForLaunch(configDir: string, home: string): string {
  const canonicalHome = canonicalizeConfigDir(home, home);
  if (configDir === canonicalHome) return "~";
  if (configDir.startsWith(`${canonicalHome}${sep}`)) {
    return `~/${configDir.slice(canonicalHome.length + 1)}`;
  }
  return configDir;
}

/**
 * Build a tell-only copyable CLI launch prefix for a connected profile (ADR 008).
 * Seorak displays this so the developer chooses when and where to start their next session.
 */
export function buildLaunchCommand(
  agent: AccountProfileAgent,
  configDir: string,
  home: string = homedir(),
): string {
  const canonical = canonicalizeConfigDir(configDir, home);
  const canonicalDefault = canonicalizeConfigDir(
    defaultConfigDirForAgent(agent, home),
    home,
  );
  const shown = shellQuoteIfNeeded(displayConfigDirForLaunch(canonical, home));
  switch (agent) {
    case "claude-code":
      return canonical === canonicalDefault
        ? "claude"
        : `CLAUDE_CONFIG_DIR=${shown} claude`;
    case "codex":
      return canonical === canonicalDefault ? "codex" : `CODEX_HOME=${shown} codex`;
    case "gemini-cli":
      return canonical === canonicalDefault
        ? "gemini"
        : `GEMINI_CLI_HOME=${shown} gemini`;
    case "cursor":
      return "cursor .";
    case "antigravity":
      return basename(canonical).toLowerCase() === "antigravity-cli"
        ? "agy"
        : canonical === canonicalDefault
          ? "antigravity"
          : `SEORAK_ANTIGRAVITY_DIR=${shown} antigravity`;
    case "opencode":
      return "opencode";
  }
}

/**
 * Derive an opaque machine-salted account reference (`acct_<32 hex>`) from
 * `(agent, configDir)`. Deterministic on this machine, non-reversible to the
 * local path, and non-correlatable across machines.
 */
export function deriveAccountRef(
  agent: AccountProfileAgent,
  configDir: string,
  directory?: string,
  home: string = homedir(),
  salt: string = readOrCreateSalt(directory),
): AccountRef {
  const canonical = canonicalizeConfigDir(configDir, home);
  const digest = createHash("sha256")
    .update(`${salt}\0account\0${agent}\0${canonical}`)
    .digest("hex")
    .slice(0, 32);
  return `acct_${digest}` as AccountRef;
}

