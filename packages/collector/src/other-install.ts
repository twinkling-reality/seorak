/**
 * other-install.ts: whether another Seorak install captures on this machine.
 *
 * `npx seorak@<version> <command>` runs beside whatever setup bound, and the two
 * share one state folder. A command that would write the history of its own
 * version there has to know whose hooks and daemon would meet it.
 */
import { accessSync, constants, existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { everyHookFile, installedHookFiles } from "./accounts/hook-files.ts";
import { daemonLeaseStatus, resolveCollectorLifecyclePaths } from "./collector-lifecycle.ts";
import {
  boundHookScripts,
  namesSeorakHook,
  renewHooksIn,
  type HookFile,
} from "./install.ts";
import { servicedDaemonProgram } from "./launchd.ts";
import {
  collectorExecutableDirectory,
  collectorPackageRoot,
  collectorVersion,
} from "./package-layout.ts";
import { launchAgentPlistPath } from "./paths.ts";
import { collectorRuntimeLayout, collectorRuntimeOrigin } from "./runtime-install.ts";

/**
 * What a settings file runs. One that names a Seorak hook and cannot be parsed
 * stands for itself: whose hook it is cannot be told, so it is not this build's.
 */
function programsIn(file: HookFile): string[] {
  try {
    return boundHookScripts(file);
  } catch {
    try {
      return namesSeorakHook(file.settingsPath) ? [file.settingsPath] : [];
    } catch {
      return []; // Not readable for the agent either.
    }
  }
}

/** Whether a program is there, and is not this build's. */
function otherProgram(directory: string): (path: string) => boolean {
  const own = new Set([collectorExecutableDirectory()]);
  // The copy that setup stages when it runs out of npm's cache. For any other
  // build it is a different one, also when both carry the same version.
  if (collectorRuntimeOrigin(collectorPackageRoot(), collectorExecutableDirectory()) === "ephemeral") {
    own.add(collectorRuntimeLayout(directory, collectorVersion()).binDir);
  }
  return (path) => !own.has(dirname(path)) && existsSync(path);
}

const VERSION = /^(\d+\.\d+\.\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** Whether one release came before another. A prerelease comes before its release. */
export function isEarlierVersion(version: string, than: string): boolean {
  const [a, b] = [VERSION.exec(version), VERSION.exec(than)];
  if (a === null || b === null) return false;
  const order = (x: string, y: string) => x.localeCompare(y, "en", { numeric: true });
  const core = order(a[1]!, b[1]!);
  if (core !== 0) return core < 0;
  if (a[2] === undefined || b[2] === undefined) return a[2] !== undefined && b[2] === undefined;
  return order(a[2], b[2]) < 0;
}

/** Whether a script is of an older copy that setup staged in this state folder. */
function olderStagedCopy(directory: string): (script: string) => boolean {
  const staged = join(directory, "runtime") + sep;
  return (script) =>
    script.startsWith(staged) &&
    isEarlierVersion(script.slice(staged.length).split(sep)[0]!.replace(/_\d+$/, ""), collectorVersion());
}

/** Why setup and `accounts connect-all` cannot change a settings file, null when they can. */
function unchangeable(settingsPath: string): string | null {
  const isLink = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  if (isLink(settingsPath)) return "It is a symbolic link";
  if (isLink(`${settingsPath}.bak`)) return "The .bak file beside it is a symbolic link";
  try {
    accessSync(settingsPath, constants.W_OK);
    return null;
  } catch {
    return "It is write-protected";
  }
}

export interface OtherHookFile {
  settingsPath: string;
  /** Of a folder whose `settings.json` setup binds itself. */
  local: boolean;
  /** Why `accounts connect-all` cannot put this build's hooks there. */
  unchangeable: string | null;
}

/** The settings files that run the hooks of another install, which may not be there any more. */
export function otherInstallHookFiles(directory: string): OtherHookFile[] {
  const other = otherProgram(directory);
  const older = olderStagedCopy(directory);
  // A staged copy of this same version writes this history as well.
  const same = collectorRuntimeLayout(directory, collectorVersion()).binDir;
  const files = everyHookFile(directory).filter((file) =>
    programsIn(file).some((path) => (other(path) && dirname(path) !== same) || older(path)),
  );
  return [...new Set(files.map((file) => file.settingsPath))].map((settingsPath) => ({
    settingsPath,
    local: basename(settingsPath) === "settings.local.json",
    unchangeable: unchangeable(settingsPath),
  }));
}

/**
 * Renew the hooks of profiles that no account names, where they run an older copy
 * that setup staged in this same state folder. Those are Seorak's own beyond
 * doubt, and they cannot write a history that setup upgrades. The hooks of any
 * other install can be there on purpose, so they are left alone.
 */
export function renewStagedHooks(
  directory: string,
  binDir: string,
): { file: HookFile; events: string[] }[] {
  const older = olderStagedCopy(directory);
  return installedHookFiles(directory).flatMap((file) => {
    if (unchangeable(file.settingsPath) !== null) return [];
    try {
      const events = renewHooksIn(file, binDir, older);
      return events.length === 0 ? [] : [{ file, events }];
    } catch {
      return []; // `otherInstallHookFiles` names it.
    }
  });
}

/**
 * A bound hook script, or the serviced daemon, that is not this build's: its
 * path, or that of a settings file that hides it. Null when there is none.
 */
export function otherInstalledProgram(directory: string): string | null {
  const programs = everyHookFile(directory).flatMap(programsIn);
  const daemon = servicedDaemonProgram(launchAgentPlistPath(), (path) => readFileSync(path, "utf8"));
  if (daemon !== null) programs.push(daemon);
  return programs.find(otherProgram(directory)) ?? null;
}

/** Whether a daemon runs on this state folder. Which version it is, its lease does not say. */
export function daemonRuns(directory: string): boolean {
  try {
    return daemonLeaseStatus(resolveCollectorLifecyclePaths(directory)) === "live";
  } catch {
    return false;
  }
}
