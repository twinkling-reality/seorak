/**
 * Deterministic hook accountRef resolution. Every hook asks for it, so it stays
 * apart from `./roots.ts`, which loads the hook installer.
 */
import { homedir } from "node:os";
import { join, normalize, sep } from "node:path";
import { ACCOUNT_REF_PATTERN, type AccountRef } from "@seorak/types";
import { readAccountProfiles } from "./read.ts";
import {
  canonicalizeConfigDir,
  defaultConfigDirForAgent,
  isProfileAgent,
} from "./types.ts";

function isPathWithinDir(targetPath: string, dirPath: string): boolean {
  const normalizedTarget = normalize(targetPath);
  const normalizedDir = normalize(dirPath);
  return (
    normalizedTarget === normalizedDir ||
    normalizedTarget.startsWith(`${normalizedDir}${sep}`)
  );
}

/**
 * Resolve the opaque `accountRef` for an incoming hook event without ever
 * leaking local paths or credentials.
 *
 * Resolution priority:
 *   1. Inert `--seorak-account-ref=<acct_...>` argv marker stamped by hook install.
 *   2. Active agent config-dir env var (`CLAUDE_CONFIG_DIR`, `GEMINI_CLI_HOME`, `CODEX_HOME`)
 *      matched against registered profiles in `accounts.json`.
 *   3. `transcriptPath` prefix match against registered profiles (longest match wins).
 *   4. Default config dir for `agent` if registered in `accounts.json`.
 */
export function resolveHookAccountRef(options: {
  agent: string;
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  transcriptPath?: string;
  directory?: string;
  homeDir?: string;
}): AccountRef | undefined {
  const argv = options.argv ?? [];
  for (const arg of argv) {
    if (arg.startsWith("--seorak-account-ref=")) {
      const candidate = arg.slice("--seorak-account-ref=".length).trim();
      if (ACCOUNT_REF_PATTERN.test(candidate)) {
        return candidate as AccountRef;
      }
    }
  }

  if (!isProfileAgent(options.agent)) return undefined;
  const profiles = readAccountProfiles(options.directory).filter(
    (profile) => profile.agent === options.agent,
  );
  if (profiles.length === 0) return undefined;

  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const envDir =
    options.agent === "claude-code"
      ? env.CLAUDE_CONFIG_DIR
      : options.agent === "gemini-cli"
        ? env.GEMINI_CLI_HOME
        : options.agent === "codex"
          ? env.CODEX_HOME
          : options.agent === "cursor"
            ? env.CURSOR_CONFIG_DIR
            : undefined;

  if (typeof envDir === "string" && envDir.trim().length > 0) {
    try {
      const canonicalEnv = canonicalizeConfigDir(envDir, home);
      const matched = profiles.find(
        (profile) =>
          profile.configDir === canonicalEnv ||
          (options.agent === "gemini-cli" &&
            profile.configDir === join(canonicalEnv, ".gemini")),
      );
      if (matched) return matched.accountRef;
    } catch {
      // Ignore malformed env var and fall through.
    }
  }

  if (typeof options.transcriptPath === "string" && options.transcriptPath.trim().length > 0) {
    try {
      const canonicalTranscript = canonicalizeConfigDir(options.transcriptPath, home);
      const sorted = [...profiles].sort(
        (a, b) => b.configDir.length - a.configDir.length,
      );
      const matched = sorted.find((profile) =>
        isPathWithinDir(canonicalTranscript, profile.configDir),
      );
      if (matched) return matched.accountRef;
    } catch {
      // Ignore relative or malformed transcript paths.
    }
  }

  try {
    const defaultDir = canonicalizeConfigDir(
      defaultConfigDirForAgent(options.agent, home),
      home,
    );
    const matched = profiles.find((profile) => profile.configDir === defaultDir);
    if (matched) return matched.accountRef;
  } catch {
    // Ignore default resolution failure.
  }

  return undefined;
}
