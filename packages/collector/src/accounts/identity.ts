/**
 * Transient local-only profile identity hints (in memory on loopback only,
 * never persisted or synced) and deduped human label suggestions.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  ACCOUNT_LABEL_MAX_LENGTH,
  type AccountProfileAgent,
} from "@seorak/types";
import {
  MAX_PROFILES,
  MAX_PROFILE_META_BYTES,
  canonicalizeConfigDir,
  defaultConfigDirForAgent,
  sanitizeAccountLabel,
} from "./types.ts";


export function agentDisplayName(agent: AccountProfileAgent): string {
  switch (agent) {
    case "claude-code":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "gemini-cli":
      return "Gemini CLI";
    case "cursor":
      return "Cursor";
    case "antigravity":
      return "Antigravity";
    case "opencode":
      return "OpenCode";
  }
}

const LABEL_ACRONYMS: Readonly<Record<string, string>> = {
  cli: "CLI",
  api: "API",
  ai: "AI",
  ide: "IDE",
  mcp: "MCP",
  oss: "OSS",
  sdk: "SDK",
  ssh: "SSH",
  ui: "UI",
};

const AGENT_PREFIX_PATTERN =
  /^(claude[-_]?code|claude|codex|gemini[-_]?cli|gemini|antigravity|cursor|opencode)[-_.]?/i;

export function formatLabelSuffix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const numbered = /^(?:acct|account|profile|slot|seat|user)?[-_.]*([0-9]+)$/i.exec(trimmed);
  if (numbered?.[1]) {
    return `#${numbered[1]}`;
  }

  return trimmed
    .split(/[-_.\s]+/)
    .filter((part) => part.length > 0)
    .map((part) => {
      const lower = part.toLowerCase();
      if (LABEL_ACRONYMS[lower]) return LABEL_ACRONYMS[lower]!;
      const partNumbered = /^(?:acct|account|profile|slot|seat)([0-9]+)$/i.exec(part);
      if (partNumbered?.[1]) return `#${partNumbered[1]}`;
      if (/^[0-9]+x$/i.test(part)) return lower;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

/**
 * Mask an email address for strictly transient, loopback-only local account
 * disambiguation. Never returns the raw email address.
 */
export function maskEmailForLocalHint(rawEmail: string): string | null {
  const trimmed = rawEmail.trim();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf("@")) return null;
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  if (!domain || !domain.includes(".") || /\s/.test(local) || /\s/.test(domain)) {
    return null;
  }
  let maskedLocal: string;
  if (local.length <= 2) {
    maskedLocal = `${local.charAt(0)}***`;
  } else if (local.length <= 5) {
    maskedLocal = `${local.charAt(0)}***${local.charAt(local.length - 1)}`;
  } else {
    maskedLocal = `${local.slice(0, 2)}***${local.slice(-2)}`;
  }
  return `${maskedLocal}@${domain}`;
}

export interface TransientLocalAccountIdentity {
  displayName: string | null;
  maskedEmail: string | null;
  accountHint: string | null;
}

export function readClaudeJsonOauthAccount(
  filePath: string,
): { displayName: string | null; maskedEmail: string | null } | null {
  if (!existsSync(filePath)) return null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_PROFILE_META_BYTES) return null;
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const oauth = (raw as Record<string, unknown>).oauthAccount;
    if (!oauth || typeof oauth !== "object" || Array.isArray(oauth)) return null;
    const record = oauth as Record<string, unknown>;
    let displayName: string | null = null;
    if (typeof record.displayName === "string") {
      const cleaned = record.displayName
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      // Never treat an email address as a displayName.
      if (cleaned.length > 0 && cleaned.length <= 32 && !cleaned.includes("@")) {
        displayName = cleaned;
      }
    }
    const maskedEmail =
      typeof record.emailAddress === "string"
        ? maskEmailForLocalHint(record.emailAddress)
        : null;
    if (displayName === null && maskedEmail === null) return null;
    return { displayName, maskedEmail };
  } catch {
    return null;
  }
}

/**
 * Read a strictly transient, non-secret local identity hint in memory ONLY for
 * loopback display so users can tell multiple profiles apart before renaming.
 * Never opens token/key/credential files and never persists or emits raw emails.
 */
export function readTransientLocalAccountIdentity(
  agent: AccountProfileAgent,
  configDir: string,
  home: string = homedir(),
): TransientLocalAccountIdentity {
  if (agent !== "claude-code") {
    return { displayName: null, maskedEmail: null, accountHint: null };
  }
  let canonical: string;
  let canonicalDefault: string;
  try {
    canonical = canonicalizeConfigDir(configDir, home);
    canonicalDefault = canonicalizeConfigDir(
      defaultConfigDirForAgent("claude-code", home),
      home,
    );
  } catch {
    return { displayName: null, maskedEmail: null, accountHint: null };
  }

  const candidates = [join(canonical, ".claude.json")];
  if (canonical === canonicalDefault) {
    // Default ~/.claude keeps oauthAccount in ~/.claude.json.
    candidates.push(join(canonicalizeConfigDir(home, home), ".claude.json"));
  }
  for (const filePath of candidates) {
    const found = readClaudeJsonOauthAccount(filePath);
    if (!found) continue;
    const accountHint =
      found.displayName && found.maskedEmail
        ? `${found.displayName} (${found.maskedEmail})`
        : found.displayName ?? found.maskedEmail;
    return {
      displayName: found.displayName,
      maskedEmail: found.maskedEmail,
      accountHint,
    };
  }
  return { displayName: null, maskedEmail: null, accountHint: null };
}

/** Suggest a readable, deduped local label for a discovered or manually added profile. */
export function suggestAccountLabel(
  agent: AccountProfileAgent,
  configDir: string,
  existingLabels: readonly string[] = [],
  aliasHint?: string,
  home: string = homedir(),
  displayNameHint?: string | null,
): string {
  const canonical = canonicalizeConfigDir(configDir, home);
  const canonicalDefault = canonicalizeConfigDir(
    defaultConfigDirForAgent(agent, home),
    home,
  );
  const baseName = agentDisplayName(agent);
  let candidate: string;
  if (
    displayNameHint &&
    displayNameHint.trim().length > 0 &&
    !displayNameHint.includes("@")
  ) {
    candidate = `${baseName} (${displayNameHint.trim()})`;
  } else if (aliasHint && aliasHint.trim().length > 0) {
    const cleanAlias = aliasHint.trim();
    const strippedAlias = cleanAlias.replace(AGENT_PREFIX_PATTERN, "").trim();
    if (strippedAlias.length > 0 && strippedAlias !== cleanAlias) {
      candidate = `${baseName} ${formatLabelSuffix(strippedAlias)}`;
    } else {
      candidate = `${baseName} (${cleanAlias})`;
    }
  } else if (canonical === canonicalDefault) {
    candidate = `${baseName} Default`;
  } else {
    const dirName = basename(canonical).replace(/^\.+/, "");
    const stripped = dirName.replace(AGENT_PREFIX_PATTERN, "").trim();
    if (stripped.length > 0) {
      candidate = `${baseName} ${formatLabelSuffix(stripped)}`;
    } else {
      candidate = `${baseName} (${dirName})`;
    }
  }

  candidate = candidate.slice(0, ACCOUNT_LABEL_MAX_LENGTH).trim();
  const taken = new Set(existingLabels.map((item) => item.toLowerCase()));
  if (!taken.has(candidate.toLowerCase())) return candidate;

  for (let index = 2; index <= MAX_PROFILES + 2; index += 1) {
    const suffix = ` #${index}`;
    const trimmed = candidate
      .slice(0, Math.max(1, ACCOUNT_LABEL_MAX_LENGTH - suffix.length))
      .trim();
    const next = `${trimmed}${suffix}`;
    if (!taken.has(next.toLowerCase())) return next;
  }
  return candidate;
}

