import { existsSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  acquireCollectorLifecycleLock,
  advanceCollectorPurge,
  beginCollectorPurge,
  collectorCaptureState,
  daemonLeasePid,
  daemonLeaseStatus,
  hookCaptureLeaseStatus,
  planCollectorPurge,
  purgeCollectorStateAfterHooks,
  resolveCollectorLifecyclePaths,
  unusableLease,
  type CollectorLifecyclePaths,
  type LifecycleEnvironment,
} from "../collector-lifecycle.ts";
import { installedHookFiles, unreadableAccounts } from "../accounts/hook-files.ts";
import {
  defaultHookFiles,
  defaultSettingsPath,
  canRemoveHooksFrom,
  removeHooksFrom,
  type HookFile,
} from "../install.ts";
import { currentCollectorInvocation } from "../invocation.ts";
import { inspectLaunchdService, type LaunchdInspection, stopLaunchdService } from "../launchd.ts";
import {
  ACTIONS_LAUNCHD_LABEL,
  LAUNCHD_LABEL,
  actionsLaunchAgentPlistPath,
  collectorDir,
  launchAgentPlistPath,
} from "../paths.ts";
import { runMcpStatus } from "../mcp-setup.ts";
import { pidReuseReader } from "../session-pid.ts";
import { isMac, validateCommandFlags } from "./args.ts";
import { agentName, reportFailure, reportRemoved } from "./hook-report.ts";

function validateUninstallFlags(
  flags: Record<string, string | boolean>,
): string | null {
  return validateCommandFlags(
    flags,
    { boolean: new Set(["hooks", "purge", "dry-run"]) },
    "uninstall",
  );
}

function removeInstalledService(): boolean {
  if (!isMac()) {
    console.log("• no LaunchAgent to remove");
    return true;
  }
  let ok = true;
  const stopped = stopLaunchdService(LAUNCHD_LABEL);
  if (!stopped.stopped) {
    console.error(`✘ failed to stop ${LAUNCHD_LABEL}: ${stopped.error}`);
    ok = false;
  } else {
    const plistPath = launchAgentPlistPath();
    if (existsSync(plistPath)) {
      rmSync(plistPath, { force: true });
      console.log(`✓ removed LaunchAgent ${plistPath}`);
    } else {
      console.log("• no LaunchAgent plist to remove");
    }
  }
  const actionsStopped = stopLaunchdService(ACTIONS_LAUNCHD_LABEL);
  if (!actionsStopped.stopped) {
    console.error(`✘ failed to stop ${ACTIONS_LAUNCHD_LABEL}: ${actionsStopped.error}`);
    ok = false;
  } else {
    const actionsPlistPath = actionsLaunchAgentPlistPath();
    if (existsSync(actionsPlistPath)) {
      rmSync(actionsPlistPath, { force: true });
      console.log(`✓ removed LaunchAgent ${actionsPlistPath}`);
    } else {
      console.log("• no actions LaunchAgent plist to remove");
    }
  }
  return ok;
}

/** Take the hooks out of every settings file, the connected accounts' too. False when one still has some. */
function removeInstalledHooks(directory: string): boolean {
  let ok = true;
  for (const file of installedHookFiles(directory)) {
    try {
      const result = removeHooksFrom(file);
      if (result.removed.length > 0 || isShownAlways(file)) {
        reportRemoved(agentName(file.agent), result);
      }
    } catch (error) {
      ok = false;
      reportFailure(agentName(file.agent), { error: (error as Error).message });
    }
  }
  return ok;
}

/** The default file of an agent that is on this machine is named also when it has no hooks. */
const isShownAlways = (file: HookFile): boolean =>
  file.settingsPath === defaultSettingsPath() ||
  (defaultHookFiles().some(({ settingsPath }) => settingsPath === file.settingsPath) &&
    existsSync(dirname(file.settingsPath)));

/** Names everything that would keep `removeInstalledHooks` from finishing. True when nothing would. */
function hooksAreRemovable(directory: string): boolean {
  let ok = accountsAreReadable(directory);
  for (const file of installedHookFiles(directory)) {
    try {
      canRemoveHooksFrom(file);
    } catch (error) {
      ok = false;
      reportFailure(agentName(file.agent), { error: (error as Error).message });
    }
  }
  return ok;
}

function accountsAreReadable(directory: string): boolean {
  const problem = unreadableAccounts(directory);
  if (problem !== null) console.error(`✘ ${problem}.`);
  return problem === null;
}

/** `mcp setup` wrote these on request, and only `mcp remove` takes them out. A purge ends their token. */
function reportMcpEntries(verb: string): void {
  let paths: string[];
  try {
    paths = runMcpStatus().agents.flatMap((entry) => (entry.configured ? [entry.configPath] : []));
  } catch {
    return; // The purge does not depend on it.
  }
  if (paths.length === 0) return;
  console.log(
    `• ${verb} the seorak MCP server in ${paths.join(", ")}. \`${currentCollectorInvocation()} mcp remove\` takes it out.`,
  );
}

function printUninstallDryRun(
  purge: boolean,
  removeHookBindings: boolean,
): number {
  const plistPath = launchAgentPlistPath();
  const actionsPlistPath = actionsLaunchAgentPlistPath();
  const settingsPath = defaultSettingsPath();
  const launchd = inspectLaunchdService(LAUNCHD_LABEL);
  const actionsLaunchd = inspectLaunchdService(ACTIONS_LAUNCHD_LABEL);
  const asked = purge ? "--purge " : removeHookBindings ? "--hooks " : "";
  console.log(`seorak uninstall ${asked}--dry-run\n`);
  if (launchd.state === "unknown") {
    console.error(`✘ cannot inspect ${LAUNCHD_LABEL}: ${launchd.error}`);
    return 1;
  }
  if (actionsLaunchd.state === "unknown") {
    console.error(`✘ cannot inspect ${ACTIONS_LAUNCHD_LABEL}: ${actionsLaunchd.error}`);
    return 1;
  }
  console.log(
    launchd.state === "loaded"
      ? `would stop ${LAUNCHD_LABEL}`
      : `no loaded ${LAUNCHD_LABEL} service`,
  );
  console.log(
    existsSync(plistPath)
      ? `would remove LaunchAgent ${plistPath}`
      : `no LaunchAgent plist at ${plistPath}`,
  );
  console.log(
    actionsLaunchd.state === "loaded"
      ? `would stop ${ACTIONS_LAUNCHD_LABEL}`
      : `no loaded ${ACTIONS_LAUNCHD_LABEL} service`,
  );
  console.log(
    existsSync(actionsPlistPath)
      ? `would remove LaunchAgent ${actionsPlistPath}`
      : `no LaunchAgent plist at ${actionsPlistPath}`,
  );
  if (removeHookBindings) {
    if (!accountsAreReadable(collectorDir())) return 1;
    for (const file of installedHookFiles(collectorDir())) {
      try {
        if (canRemoveHooksFrom(file)) {
          console.log(`would remove Seorak hooks from ${file.settingsPath}`);
        } else if (file.settingsPath === settingsPath) {
          console.log(`no Seorak hooks in ${settingsPath}`);
        }
      } catch (error) {
        reportFailure(agentName(file.agent), { error: (error as Error).message });
        return 1;
      }
    }
  } else {
    console.log(`would retain the hooks in ${settingsPath} and of the other agents`);
  }
  if (!purge) {
    console.log(`would retain collector data at ${collectorDir()}`);
    return 0;
  }
  try {
    const paths = resolveCollectorLifecyclePaths(collectorDir());
    const plan = planCollectorPurge(paths);
    const environment = { pidWasReused: pidReuseReader() };
    const lease = daemonLeaseStatus(paths, environment);
    const hooks = hookCaptureLeaseStatus(paths, environment);
    console.log(
      plan.stateExists || plan.tombstone
        ? `would permanently purge collector data at ${plan.stateDir}`
        : `• no collector data at ${plan.stateDir}`,
    );
    if (plan.tombstone) {
      console.log(`would resume cleanup of ${plan.tombstone}`);
    }
    // A purge stops the loaded service itself, so a live daemon is in the way only without one.
    if (lease === "live" && daemonIsForeground(paths, launchd)) {
      console.error("✘ a foreground collector daemon is still running; stop it before purging.");
      return 1;
    }
    const unusable = unusableLease(paths, environment);
    if (unusable !== null) {
      reportUnusableLease(unusable);
      console.error(
        `• a purge would stop here. ${FREE_THE_LEASE}, then run \`${currentCollectorInvocation()} uninstall --purge\`.`,
      );
      return 1;
    }
    if (lease === "live") console.log("would wait for the collector daemon to stop");
    if (hooks === "live") console.log("would wait for active hook capture to finish");
    reportMcpEntries("would leave");
    return 0;
  } catch (error) {
    console.error(`✘ purge validation failed: ${(error as Error).message}`);
    return 1;
  }
}

const FREE_THE_LEASE = "Quit your agents, stop the daemon and remove that file";

function reportUnusableLease(path: string): void {
  console.error(
    `✘ ${path} does not name the process that holds it, so whether one is still at work cannot be known.`,
  );
}

/** Whether the daemon at work is one that ending the service does not end. */
function daemonIsForeground(paths: CollectorLifecyclePaths, service: LaunchdInspection): boolean {
  if (service.state !== "loaded") return true;
  return service.pid !== undefined && service.pid !== daemonLeasePid(paths);
}

async function waitForDaemonLeaseRelease(
  paths: CollectorLifecyclePaths,
  environment: LifecycleEnvironment,
  timeoutMs: number = 10_000,
): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (daemonLeaseStatus(paths, environment) === "live" && performance.now() < deadline) {
    await delay(50);
  }
  return daemonLeaseStatus(paths, environment) !== "live";
}

export async function cmdUninstall(
  flags: Record<string, string | boolean>,
): Promise<number> {
  const flagError = validateUninstallFlags(flags);
  if (flagError) {
    console.error(`✘ ${flagError}`);
    return 1;
  }
  const purge = flags.purge === true;
  const removeHookBindings = purge || flags.hooks === true;
  if (flags["dry-run"] === true) {
    return printUninstallDryRun(purge, removeHookBindings);
  }

  if (!purge) {
    if (!removeInstalledService()) return 1;
    if (removeHookBindings) {
      const removed = removeInstalledHooks(collectorDir());
      if (!accountsAreReadable(collectorDir()) || !removed) return 1;
    } else {
      console.log("• left the hooks of every agent in place (pass --hooks to remove them)");
    }
    console.log(`• retained collector data at ${collectorDir()}`);
    return 0;
  }

  let paths: CollectorLifecyclePaths;
  try {
    paths = resolveCollectorLifecyclePaths(collectorDir());
  } catch (error) {
    console.error(`✘ purge validation failed: ${(error as Error).message}`);
    return 1;
  }
  const environment = { pidWasReused: pidReuseReader() };
  let release: () => void;
  try {
    release = acquireCollectorLifecycleLock(paths, environment);
  } catch (error) {
    console.error(`✘ collector purge failed: ${(error as Error).message}`);
    return 1;
  }
  let begun = false;
  let purged = false;
  try {
    const plan = planCollectorPurge(paths);
    // Capture is off from here on until the purge is done, so what would stop it
    // halfway has to be found first.
    const refuse = (remedy: string): number => {
      const capturing = collectorCaptureState(paths.stateDir) === "active";
      console.error(
        `• nothing was purged${capturing ? ", and capture goes on" : ". An earlier purge is unfinished, and hooks record nothing until it is done"}. ${remedy}, then run \`${currentCollectorInvocation()} uninstall --purge\` again.`,
      );
      return 1;
    };
    if (!hooksAreRemovable(paths.stateDir)) return refuse("Correct the files above");
    // The purge stops a loaded service itself, and one that was just unloaded is on its way out.
    const service = inspectLaunchdService(LAUNCHD_LABEL);
    if (service.state === "absent" && isMac()) await waitForDaemonLeaseRelease(paths, environment);
    if (
      service.state !== "unknown" &&
      daemonLeaseStatus(paths, environment) === "live" &&
      daemonIsForeground(paths, service)
    ) {
      console.error("✘ a foreground collector daemon is still running.");
      return refuse("Stop the daemon");
    }
    const unusable = unusableLease(paths, environment);
    if (unusable !== null) {
      reportUnusableLease(unusable);
      return refuse(FREE_THE_LEASE);
    }
    begun = true;
    beginCollectorPurge(paths);

    if (!removeInstalledService()) return 1;
    advanceCollectorPurge(paths, "service-stopped");

    const daemonStopped = !isMac() || (await waitForDaemonLeaseRelease(paths, environment));
    const daemonState = daemonLeaseStatus(paths, environment);
    if (
      !daemonStopped ||
      daemonState === "live" ||
      daemonState === "invalid"
    ) {
      console.error(
        daemonState === "invalid"
          ? "✘ collector daemon ownership is invalid; refusing to purge."
          : "✘ a foreground collector daemon is still running. Stop it first.",
      );
      return 1;
    }

    if (!removeInstalledHooks(paths.stateDir)) return 1;
    advanceCollectorPurge(paths, "hooks-removed");

    const outcome = await purgeCollectorStateAfterHooks(paths, environment);
    if (outcome !== "purged") {
      console.error(
        outcome === "invalid"
          ? "✘ collector hook ownership is invalid; refusing to purge."
          : "✘ an active collector hook did not finish before the purge deadline.",
      );
      return 1;
    }
    purged = true;
    console.log(
      plan.stateExists || plan.tombstone
        ? `✓ permanently purged collector data at ${paths.stateDir}`
        : `• no collector data at ${paths.stateDir}`,
    );
    console.log("• hosted Seorak data was not changed");
    reportMcpEntries("left");
    return 0;
  } catch (error) {
    console.error(`✘ collector purge failed: ${(error as Error).message}`);
    return 1;
  } finally {
    // Capture is revoked first, so that no hook writes into what is going away.
    if (begun && !purged) {
      console.error(
        `• hooks record nothing until the purge is finished. Run \`${currentCollectorInvocation()} uninstall --purge\` again.`,
      );
    }
    release();
  }
}
