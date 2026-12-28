/**
 * accounts-registry.ts - local-only multi-account registry CRUD and public
 * facade over `./accounts/` (types, identity, roots, hook-ref, discovery).
 *
 * `writeAccountProfiles` stays in this module so its `actions-boundary`
 * acceptance site remains pinned at its declared module and function name.
 */
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import {
  ACCOUNT_QUOTA_CAPABILITIES,
  ACCOUNT_REF_PATTERN,
} from "@seorak/types";
import {
  inspectProfileHooks,
  hookFileProblem,
  installProfileHooks,
  profileHookFiles,
  removeProfileHooks,
  type InstallResult,
} from "./install.ts";
import { currentCollectorInvocation } from "./invocation.ts";
import { accountsRegistryPath, collectorDir } from "./paths.ts";
import { durableBinDir } from "./runtime-install.ts";
import {
  ACCOUNTS_REGISTRY_VERSION,
  MAX_PROFILES,
  buildLaunchCommand,
  canonicalizeConfigDir,
  defaultConfigDirForAgent,
  deriveAccountRef,
  expandHomeDir,
  isProfileAgent,
  sanitizeAccountLabel,
  type AddAccountProfileInput,
  type AddAccountProfileResult,
  type ConnectAllDiscoveredInput,
  type ConnectAllDiscoveredResult,
  type RegisteredAntigravityRoot,
  type RegisteredCodexSessionRoot,
  type RegisteredOpenCodeRoot,
  type RemoveAccountProfileInput,
  type RemoveAccountProfileResult,
  type StoredAccountProfile,
  type StoredAccountsRegistryFile,
  type UpdateAccountProfileInput,
  type UpdateAccountProfileResult,
} from "./accounts/types.ts";
import {
  maskEmailForLocalHint,
  readTransientLocalAccountIdentity,
  suggestAccountLabel,
  type TransientLocalAccountIdentity,
} from "./accounts/identity.ts";

export {
  ACCOUNTS_REGISTRY_VERSION,
  buildLaunchCommand,
  canonicalizeConfigDir,
  defaultConfigDirForAgent,
  deriveAccountRef,
  expandHomeDir,
  isProfileAgent,
  maskEmailForLocalHint,
  readTransientLocalAccountIdentity,
  sanitizeAccountLabel,
  suggestAccountLabel,
  type AddAccountProfileInput,
  type AddAccountProfileResult,
  type ConnectAllDiscoveredInput,
  type ConnectAllDiscoveredResult,
  type RegisteredAntigravityRoot,
  type RegisteredCodexSessionRoot,
  type RegisteredOpenCodeRoot,
  type RemoveAccountProfileInput,
  type RemoveAccountProfileResult,
  type StoredAccountProfile,
  type TransientLocalAccountIdentity,
  type UpdateAccountProfileInput,
  type UpdateAccountProfileResult,
};

export {
  registeredAntigravityRoots,
  registeredCodexSessionRoots,
  registeredOpenCodeRoots,
  repairAllProfileHooks,
} from "./accounts/roots.ts";
export { resolveHookAccountRef } from "./accounts/hook-ref.ts";

import {
  discoverLocalAccounts,
  extractShellProfileHints,
} from "./accounts/discovery.ts";
import { readAccountProfiles } from "./accounts/read.ts";
import { profileFolderExists } from "./accounts/roots.ts";

export {
  discoverLocalAccounts,
  extractShellProfileHints,
  readAccountProfiles,
};

function sanitizeMonthlyCostUsd(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 10_000) {
    throw new Error("Monthly plan cost must be a number between 0 and 10000.");
  }
  return Math.round(value * 100) / 100;
}

function writeAccountProfiles(
  profiles: readonly StoredAccountProfile[],
  directory?: string,
): void {
  const path = accountsRegistryPath(directory);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const payload: StoredAccountsRegistryFile = {
    version: ACCOUNTS_REGISTRY_VERSION,
    profiles: profiles.map((profile) => ({
      accountRef: profile.accountRef,
      agent: profile.agent,
      label: profile.label,
      configDir: profile.configDir,
      quotaPollingEnabled:
        ACCOUNT_QUOTA_CAPABILITIES[profile.agent].supportsOptInQuotaPolling &&
        profile.quotaPollingEnabled === true,
      ...(typeof profile.monthlyCostUsd === "number"
        ? { monthlyCostUsd: profile.monthlyCostUsd }
        : {}),
      addedAt: profile.addedAt,
    })),
  };
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  renameSync(tmp, path);
}

/** Add a new account profile or update an existing profile for `(agent, configDir)`. */
export function addOrUpdateAccountProfile(
  input: AddAccountProfileInput,
): AddAccountProfileResult {
  if (!isProfileAgent(input.agent)) {
    throw new Error(`Unsupported agent: ${String(input.agent)}`);
  }
  const home = input.homeDir ?? homedir();
  const dir = input.directory ?? collectorDir();
  const canonicalDir = canonicalizeConfigDir(input.configDir, home);
  const accountRef = deriveAccountRef(input.agent, canonicalDir, dir, home);

  const profiles = readAccountProfiles(dir);
  const existingIndex = profiles.findIndex((p) => p.accountRef === accountRef);
  const otherLabels = profiles
    .filter((_, index) => index !== existingIndex)
    .map((p) => p.label);

  const existing = existingIndex >= 0 ? profiles[existingIndex] ?? null : null;
  const transientIdentity = readTransientLocalAccountIdentity(
    input.agent,
    canonicalDir,
    home,
  );
  const label =
    input.label !== undefined && input.label.trim().length > 0
      ? sanitizeAccountLabel(input.label)
      : existing !== null
        ? existing.label
        : suggestAccountLabel(
            input.agent,
            canonicalDir,
            otherLabels,
            undefined,
            home,
            transientIdentity.displayName,
          );

  const collision = profiles.find(
    (p, index) =>
      index !== existingIndex && p.label.toLowerCase() === label.toLowerCase(),
  );
  if (collision) {
    throw new Error(`An account named "${collision.label}" already exists.`);
  }

  if (existingIndex < 0 && profiles.length >= MAX_PROFILES) {
    throw new Error(`Account limit reached (${MAX_PROFILES} profiles).`);
  }

  const binDir =
    input.installHooks === false ? undefined : (input.binDir ?? durableBinDir(dir));
  const nowIso = (input.now ?? new Date()).toISOString();
  const quotaPollingEnabled =
    ACCOUNT_QUOTA_CAPABILITIES[input.agent].supportsOptInQuotaPolling
      ? (input.quotaPollingEnabled ?? existing?.quotaPollingEnabled ?? false)
      : false;

  const monthlyCostUsd =
    input.monthlyCostUsd !== undefined
      ? sanitizeMonthlyCostUsd(input.monthlyCostUsd)
      : (existing?.monthlyCostUsd ?? null);

  const profile: StoredAccountProfile = {
    accountRef,
    agent: input.agent,
    label,
    configDir: canonicalDir,
    quotaPollingEnabled,
    ...(monthlyCostUsd !== null ? { monthlyCostUsd } : {}),
    addedAt: existing?.addedAt ?? nowIso,
  };

  const next = [...profiles];
  if (existingIndex >= 0) next[existingIndex] = profile;
  else next.push(profile);
  writeAccountProfiles(next, dir);

  let hookInstall: InstallResult | null = null;
  if (binDir !== undefined) {
    try {
      hookInstall = installProfileHooks({
        agent: profile.agent,
        configDir: profile.configDir,
        accountRef: profile.accountRef,
        binDir,
      });
    } catch (error) {
      const reason = (error as Error).message.replace(/\.$/, "");
      throw new Error(
        `The account is registered, but its hooks could not be written: ${reason}. Repair the file and run \`${currentCollectorInvocation()} accounts add\` again.`,
        { cause: error },
      );
    }
  }
  const hookHealth = inspectProfileHooks(profile.agent, profile.configDir);

  return {
    profile,
    created: existingIndex < 0,
    launchCommand: buildLaunchCommand(profile.agent, profile.configDir, home),
    hookStatus: hookHealth.hookStatus,
    hooksBound: hookHealth.hooksBound,
    hooksExpected: hookHealth.hooksExpected,
    hookInstall,
  };
}

/** Update label, quota polling flag, or hook bindings for a connected account. */
export function updateAccountProfile(
  input: UpdateAccountProfileInput,
): UpdateAccountProfileResult {
  if (!ACCOUNT_REF_PATTERN.test(input.accountRef)) {
    throw new Error("Invalid accountRef.");
  }
  const home = input.homeDir ?? homedir();
  const dir = input.directory ?? collectorDir();
  const profiles = readAccountProfiles(dir);
  const index = profiles.findIndex((p) => p.accountRef === input.accountRef);
  if (index < 0) {
    throw new Error(`Account not found: ${input.accountRef}`);
  }
  const current = profiles[index];
  if (!current) {
    throw new Error(`Account not found: ${input.accountRef}`);
  }
  const binDir =
    input.repairHooks === true ? (input.binDir ?? durableBinDir(dir)) : undefined;
  let nextLabel = current.label;
  if (input.label !== undefined) {
    nextLabel = sanitizeAccountLabel(input.label);
    const collision = profiles.find(
      (p, i) => i !== index && p.label.toLowerCase() === nextLabel.toLowerCase(),
    );
    if (collision) {
      throw new Error(`An account named "${collision.label}" already exists.`);
    }
  }
  const nextPolling =
    input.quotaPollingEnabled !== undefined
      ? ACCOUNT_QUOTA_CAPABILITIES[current.agent].supportsOptInQuotaPolling &&
        input.quotaPollingEnabled === true
      : current.quotaPollingEnabled;

  const nextMonthlyCost =
    input.monthlyCostUsd !== undefined
      ? sanitizeMonthlyCostUsd(input.monthlyCostUsd)
      : (current.monthlyCostUsd ?? null);

  const updated: StoredAccountProfile = {
    accountRef: current.accountRef,
    agent: current.agent,
    label: nextLabel,
    configDir: current.configDir,
    quotaPollingEnabled: nextPolling,
    ...(nextMonthlyCost !== null ? { monthlyCostUsd: nextMonthlyCost } : {}),
    addedAt: current.addedAt,
  };
  const next = [...profiles];
  next[index] = updated;
  writeAccountProfiles(next, dir);

  let hookInstall: InstallResult | null = null;
  if (binDir !== undefined && profileFolderExists(updated.configDir)) {
    hookInstall = installProfileHooks({
      agent: updated.agent,
      configDir: updated.configDir,
      accountRef: updated.accountRef,
      binDir,
    });
  }
  const hookHealth = inspectProfileHooks(updated.agent, updated.configDir);

  return {
    profile: updated,
    launchCommand: buildLaunchCommand(updated.agent, updated.configDir, home),
    hookStatus: hookHealth.hookStatus,
    hooksBound: hookHealth.hooksBound,
    hooksExpected: hookHealth.hooksExpected,
    hookInstall,
  };
}

/** Find a connected profile by exact `accountRef` or case-insensitive label. */
export function findAccountProfile(
  accountRefOrLabel: string,
  directory?: string,
): StoredAccountProfile | null {
  const needle = accountRefOrLabel.trim();
  if (!needle) return null;
  const profiles = readAccountProfiles(directory);
  const byRef = profiles.find((p) => p.accountRef === needle);
  if (byRef) return byRef;
  const lowered = needle.toLowerCase();
  return profiles.find((p) => p.label.toLowerCase() === lowered) ?? null;
}

/** Remove a connected account profile from `accounts.json` and optionally strip hooks. */
export function removeAccountProfile(
  input: RemoveAccountProfileInput,
): RemoveAccountProfileResult {
  const dir = input.directory ?? collectorDir();
  const profiles = readAccountProfiles(dir);
  const needle = input.accountRefOrLabel.trim();
  const lowered = needle.toLowerCase();
  const index = profiles.findIndex(
    (p) => p.accountRef === needle || p.label.toLowerCase() === lowered,
  );
  if (index < 0) {
    throw new Error(`Account not found: ${input.accountRefOrLabel}`);
  }
  const [removed] = profiles.splice(index, 1);
  if (!removed) {
    throw new Error(`Account not found: ${input.accountRefOrLabel}`);
  }
  // First the hooks: when they cannot be removed, the account stays to try again.
  let hookRemoval: InstallResult | null = null;
  if (input.stripHooks === true) {
    hookRemoval = removeProfileHooks({
      agent: removed.agent,
      configDir: removed.configDir,
    });
  }
  writeAccountProfiles(profiles, dir);

  return { removed, hookRemoval };
}

/**
 * One-step bulk onboarding: discover every local AI profile, connect all new
 * profiles with clean deduped labels, install hooks across every hook-capable
 * profile (Claude Code, Gemini CLI, Cursor), and optionally enable cached quota
 * polling on quota-polling-capable profiles (default OFF).
 */
export function connectAllDiscoveredAccounts(
  options: ConnectAllDiscoveredInput = {},
): ConnectAllDiscoveredResult {
  const dir = options.directory ?? collectorDir();
  const home = options.homeDir ?? homedir();
  const now = options.now ?? new Date();
  const discovered = discoverLocalAccounts({
    directory: dir,
    homeDir: home,
    ...(options.env !== undefined ? { env: options.env } : {}),
    now,
  });
  const allowedAgents =
    options.agents && options.agents.length > 0 ? new Set(options.agents) : null;
  const enablePolling = options.quotaPollingEnabled === true;
  const installHooks = options.installHooks !== false;
  const repairExistingHooks = options.repairExistingHooks !== false && installHooks;

  const connected: ConnectAllDiscoveredResult["connected"] = [];
  const repaired: ConnectAllDiscoveredResult["repaired"] = [];
  const errors: ConnectAllDiscoveredResult["errors"] = [];

  for (const candidate of discovered.candidates) {
    if (allowedAgents && !allowedAgents.has(candidate.agent)) continue;
    if (!candidate.alreadyConnected) {
      try {
        const supportsPolling =
          ACCOUNT_QUOTA_CAPABILITIES[candidate.agent].supportsOptInQuotaPolling;
        const added = addOrUpdateAccountProfile({
          agent: candidate.agent,
          configDir: candidate.configDir,
          label: candidate.suggestedLabel,
          quotaPollingEnabled: supportsPolling && enablePolling,
          installHooks,
          directory: dir,
          homeDir: home,
          ...(options.binDir !== undefined ? { binDir: options.binDir } : {}),
          now,
        });
        connected.push({
          accountRef: added.profile.accountRef,
          label: added.profile.label,
          agent: added.profile.agent,
          configDir: added.profile.configDir,
          launchCommand: added.launchCommand,
          hookStatus: added.hookStatus,
          quotaPollingEnabled: added.profile.quotaPollingEnabled,
          ...(added.hookInstall?.leftOut ? { leftOut: added.hookInstall.leftOut } : {}),
        });
      } catch (error) {
        errors.push({
          agent: candidate.agent,
          configDir: candidate.configDir,
          error: (error as Error).message,
        });
      }
      continue;
    }

    if (
      repairExistingHooks &&
      ACCOUNT_QUOTA_CAPABILITIES[candidate.agent].supportsHooks &&
      (candidate.hookStatus !== "bound" ||
        profileHookFiles([candidate]).some((file) => hookFileProblem(file) !== null))
    ) {
      try {
        const updated = updateAccountProfile({
          accountRef: candidate.accountRef,
          repairHooks: true,
          directory: dir,
          homeDir: home,
          ...(options.binDir !== undefined ? { binDir: options.binDir } : {}),
        });
        repaired.push({
          accountRef: updated.profile.accountRef,
          label: updated.profile.label,
          agent: updated.profile.agent,
          hookStatus: updated.hookStatus,
          ...(updated.hookInstall?.leftOut ? { leftOut: updated.hookInstall.leftOut } : {}),
        });
      } catch (error) {
        errors.push({
          agent: candidate.agent,
          configDir: candidate.configDir,
          error: (error as Error).message,
        });
      }
    }
  }

  return {
    discovered,
    connected,
    repaired,
    errors,
  };
}
