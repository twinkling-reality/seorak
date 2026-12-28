/**
 * Read-only loader for `~/.seorak/accounts.json`.
 * Kept separate from `../accounts-registry.ts` so `./roots.ts`, `./hook-ref.ts`
 * and `./discovery.ts` can read profiles without importing the mutating registry.
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import {
  ACCOUNT_QUOTA_CAPABILITIES,
  ACCOUNT_REF_PATTERN,
  type AccountRef,
} from "@seorak/types";
import { accountsRegistryPath } from "../paths.ts";
import {
  ACCOUNTS_REGISTRY_VERSION,
  isProfileAgent,
  sanitizeAccountLabel,
  type StoredAccountProfile,
} from "./types.ts";

function parseStoredProfile(raw: unknown): StoredAccountProfile | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.accountRef !== "string" ||
    !ACCOUNT_REF_PATTERN.test(record.accountRef) ||
    !isProfileAgent(record.agent) ||
    typeof record.label !== "string" ||
    typeof record.configDir !== "string" ||
    !isAbsolute(record.configDir) ||
    typeof record.addedAt !== "string" ||
    !Number.isFinite(Date.parse(record.addedAt))
  ) {
    return null;
  }
  let label: string;
  try {
    label = sanitizeAccountLabel(record.label);
  } catch {
    return null;
  }
  let monthlyCostUsd: number | null = null;
  if (typeof record.monthlyCostUsd === "number" && Number.isFinite(record.monthlyCostUsd)) {
    if (record.monthlyCostUsd >= 0 && record.monthlyCostUsd <= 10_000) {
      monthlyCostUsd = Math.round(record.monthlyCostUsd * 100) / 100;
    }
  }
  return {
    accountRef: record.accountRef as AccountRef,
    agent: record.agent,
    label,
    configDir: normalize(record.configDir),
    quotaPollingEnabled:
      ACCOUNT_QUOTA_CAPABILITIES[record.agent].supportsOptInQuotaPolling &&
      record.quotaPollingEnabled === true,
    ...(monthlyCostUsd !== null ? { monthlyCostUsd } : {}),
    addedAt: record.addedAt,
  };
}

/** Read all connected local account profiles from `~/.seorak/accounts.json`. */
export function readAccountProfiles(directory?: string): StoredAccountProfile[] {
  const path = accountsRegistryPath(directory);
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const record = raw as Record<string, unknown>;
    if (record.version !== ACCOUNTS_REGISTRY_VERSION || !Array.isArray(record.profiles)) {
      return [];
    }
    const seen = new Set<string>();
    const out: StoredAccountProfile[] = [];
    for (const item of record.profiles) {
      const parsed = parseStoredProfile(item);
      if (!parsed || seen.has(parsed.accountRef)) continue;
      seen.add(parsed.accountRef);
      out.push(parsed);
    }
    return out;
  } catch {
    return [];
  }
}
