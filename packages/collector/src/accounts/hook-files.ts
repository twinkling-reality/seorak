/**
 * The settings files that uninstall has to visit: the default ones, those of the
 * connected accounts, and those of folders in the usual places, which a removed
 * account can have left hooks in.
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultHookFiles, profileHookFiles, type HookFile } from "../install.ts";
import { accountsRegistryPath } from "../paths.ts";
import { discoverProfileFolders } from "./discovery.ts";
import { readAccountProfiles } from "./read.ts";

export function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

const isLink = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

/**
 * Every file on this machine that can bind a Seorak hook, also those that
 * uninstall leaves alone: a release before accounts bound them where
 * SEORAK_SETTINGS or the person said, and `accounts.json` names none of them.
 */
export function everyHookFile(directory: string): HookFile[] {
  const claude = join(homedir(), ".claude");
  return [
    ...defaultHookFiles(),
    { agent: "claude-code", settingsPath: join(claude, "settings.json") },
    { agent: "claude-code", settingsPath: join(claude, "settings.local.json") },
    ...profileHookFiles([...readAccountProfiles(directory), ...discoverProfileFolders()]),
  ];
}

/** Each settings file once. Of several paths to one file, the one that is the file and not a link. */
export function installedHookFiles(directory: string): HookFile[] {
  // SEORAK_SETTINGS names one file to work on in place of the home folder's.
  const oneFile = Boolean(process.env.SEORAK_SETTINGS);
  const files = new Map<string, HookFile>();
  for (const file of [
    ...defaultHookFiles().filter(({ agent }) => !oneFile || agent === "claude-code"),
    ...profileHookFiles([
      ...readAccountProfiles(directory),
      ...(oneFile ? [] : discoverProfileFolders()),
    ]),
  ]) {
    const path = realPath(file.settingsPath);
    const known = files.get(path);
    if (known === undefined || (isLink(known.settingsPath) && !isLink(file.settingsPath))) {
      files.set(path, file);
    }
  }
  return [...files.values()];
}

/**
 * Why the list above can lack a folder, or null: `accounts.json` alone knows the
 * profiles outside the usual places, and a broken one reads as an empty one.
 */
export function unreadableAccounts(directory: string): string | null {
  const path = accountsRegistryPath(directory);
  if (!existsSync(path)) return null;
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as { profiles?: unknown } | null;
    if (Array.isArray(record?.profiles)) return null;
  } catch {
    // Said below.
  }
  return `${path} cannot be read, and it alone names profiles in folders of your own choice. Restore it, or delete it when you connected none`;
}
