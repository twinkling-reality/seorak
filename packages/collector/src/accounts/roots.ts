/**
 * Hook wiring repair across connected profiles and tailer root lookups (Codex,
 * Antigravity, OpenCode).
 */
import { lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AccountProfileAgent, AccountRef } from "@seorak/types";
import { installProfileHooks, profileHookFiles, type InstallResult } from "../install.ts";
import { readAccountProfiles } from "./read.ts";
import type {
  RegisteredAntigravityRoot,
  RegisteredCodexSessionRoot,
  RegisteredOpenCodeRoot,
  StoredAccountProfile,
} from "./types.ts";


export interface ProfileHookRepair {
  accountRef: AccountRef;
  label: string;
  agent: AccountProfileAgent;
  configDir: string;
  /** Null for an agent that takes no hooks, and when `error` says what went wrong. */
  result: InstallResult | null;
  error: string | null;
  /** The folder of the profile does not exist, so there is nothing to put hooks in. */
  missing: boolean;
}

/** Throws for a folder that cannot be looked at, which is not one that is gone. */
export function profileFolderExists(configDir: string): boolean {
  return statSync(configDir, { throwIfNoEntry: false }) !== undefined;
}

/** Put the hooks of every connected profile in place. A deleted folder is not made again. */
export function repairAllProfileHooks(options: {
  directory?: string;
  binDir?: string;
} = {}): ProfileHookRepair[] {
  // A profile whose settings file is a link has its hooks once the file has them.
  const isLinked = (profile: StoredAccountProfile): boolean =>
    profileHookFiles([profile]).some(({ settingsPath }) => {
      try {
        return lstatSync(settingsPath).isSymbolicLink();
      } catch {
        return false; // The reason is reported below, for this profile alone.
      }
    });
  const profiles = readAccountProfiles(options.directory);
  const linkedLast = [
    ...profiles.filter((profile) => !isLinked(profile)),
    ...profiles.filter(isLinked),
  ];
  return linkedLast.map((profile) => {
    const { accountRef, label, agent, configDir } = profile;
    let result: InstallResult | null = null;
    let error: string | null = null;
    try {
      if (profileHookFiles([profile]).length > 0 && !profileFolderExists(configDir)) {
        return { accountRef, label, agent, configDir, result, error, missing: true };
      }
      result = installProfileHooks({
        agent: profile.agent,
        configDir: profile.configDir,
        accountRef: profile.accountRef,
        ...(options.binDir !== undefined ? { binDir: options.binDir } : {}),
      });
    } catch (cause) {
      error = (cause as Error).message;
    }
    return { accountRef, label, agent, configDir, result, error, missing: false };
  });
}

/** Return registered Codex profiles mapped to their `<configDir>/sessions` roots. */
export function registeredCodexSessionRoots(
  directory?: string,
): RegisteredCodexSessionRoot[] {
  return readAccountProfiles(directory)
    .filter((profile) => profile.agent === "codex")
    .map((profile) => ({
      accountRef: profile.accountRef,
      label: profile.label,
      configDir: profile.configDir,
      sessionsRoot: join(profile.configDir, "sessions"),
    }));
}

/** Return registered Antigravity profiles mapped to their `<configDir>` roots. */
export function registeredAntigravityRoots(
  directory?: string,
): RegisteredAntigravityRoot[] {
  return readAccountProfiles(directory)
    .filter((profile) => profile.agent === "antigravity")
    .map((profile) => ({
      accountRef: profile.accountRef,
      label: profile.label,
      configDir: profile.configDir,
    }));
}

/** Return registered OpenCode profiles mapped to their `<configDir>` roots. */
export function registeredOpenCodeRoots(
  directory?: string,
): RegisteredOpenCodeRoot[] {
  return readAccountProfiles(directory)
    .filter((profile) => profile.agent === "opencode")
    .map((profile) => ({
      accountRef: profile.accountRef,
      label: profile.label,
      configDir: profile.configDir,
    }));
}
