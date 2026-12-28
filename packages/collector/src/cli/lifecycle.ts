import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { collectorCaptureRevoked } from "../collector-lifecycle.ts";
import { currentCollectorInvocation } from "../invocation.ts";
import { stopLaunchdService } from "../launchd.ts";
import {
  ACTIONS_LAUNCHD_LABEL,
  LAUNCHD_LABEL,
  actionsLaunchAgentPlistPath,
  collectorDir,
  launchAgentPlistPath,
} from "../paths.ts";
import { launchctlLoaded } from "../status.ts";
import { isMac, START_FLAGS, STOP_FLAGS, validateCommandFlags } from "./args.ts";

export async function runForegroundDaemon(
  loadDaemon: () => Promise<{ runDaemon: () => Promise<void> }> = () =>
    import("../daemon.ts"),
): Promise<number> {
  try {
    const { runDaemon } = await loadDaemon();
    await runDaemon();
    return 0;
  } catch (error) {
    console.error(`✘ foreground collector stopped: ${(error as Error).message}`);
    return 1;
  }
}

export async function cmdStart(flags: Record<string, string | boolean>): Promise<number> {
  const flagError = validateCommandFlags(flags, START_FLAGS, "start");
  if (flagError) {
    console.error(`✘ ${flagError}`);
    return 1;
  }
  if (collectorCaptureRevoked(collectorDir())) {
    console.error(
      `✘ collector capture is disabled after purge. Run \`${currentCollectorInvocation()} setup\` to reactivate it.`,
    );
    return 1;
  }
  if (flags.foreground === true) {
    return runForegroundDaemon();
  }
  if (!isMac()) {
    console.error(`✘ no launchd on this platform. Use \`${currentCollectorInvocation()} start --foreground\`.`);
    return 1;
  }
  const plistPath = launchAgentPlistPath();
  if (!existsSync(plistPath)) {
    console.error(`✘ no LaunchAgent at ${plistPath}. Run \`${currentCollectorInvocation()} setup\` first.`);
    return 1;
  }
  if (launchctlLoaded(LAUNCHD_LABEL)) {
    console.log(`✓ started (${LAUNCHD_LABEL})`);
  } else {
    const res = spawnSync("launchctl", ["load", plistPath], { encoding: "utf8" });
    if (res.status !== 0 || !launchctlLoaded()) {
      console.error(`✘ failed to start: ${res.stderr?.trim() || "launchctl load failed"}`);
      return 1;
    }
    console.log(`✓ started (${LAUNCHD_LABEL})`);
  }

  const actionsPlistPath = actionsLaunchAgentPlistPath();
  if (existsSync(actionsPlistPath)) {
    if (launchctlLoaded(ACTIONS_LAUNCHD_LABEL)) {
      console.log(`✓ started (${ACTIONS_LAUNCHD_LABEL})`);
    } else {
      const actionsRes = spawnSync("launchctl", ["load", actionsPlistPath], { encoding: "utf8" });
      if (actionsRes.status !== 0 || !launchctlLoaded(ACTIONS_LAUNCHD_LABEL)) {
        console.error(
          `✘ failed to start ${ACTIONS_LAUNCHD_LABEL}: ${actionsRes.stderr?.trim() || "launchctl load failed"}`,
        );
        return 1;
      }
      console.log(`✓ started (${ACTIONS_LAUNCHD_LABEL})`);
    }
  }
  return 0;
}

export function cmdStop(flags: Record<string, string | boolean>): number {
  const flagError = validateCommandFlags(flags, STOP_FLAGS, "stop");
  if (flagError) {
    console.error(`✘ ${flagError}`);
    return 1;
  }
  if (!isMac()) {
    console.error("✘ no launchd on this platform.");
    return 1;
  }
  const collector = stopLaunchdService(LAUNCHD_LABEL);
  const actions = stopLaunchdService(ACTIONS_LAUNCHD_LABEL);
  if (collector.stopped && collector.attempted) {
    console.log(`✓ stopped (${LAUNCHD_LABEL})`);
  }
  if (actions.stopped && actions.attempted) {
    console.log(`✓ stopped (${ACTIONS_LAUNCHD_LABEL})`);
  }
  if (!collector.stopped) {
    console.error(`✘ failed to stop ${LAUNCHD_LABEL}: ${collector.error}`);
  }
  if (!actions.stopped) {
    console.error(`✘ failed to stop ${ACTIONS_LAUNCHD_LABEL}: ${actions.error}`);
  }
  if (!collector.stopped || !actions.stopped) {
    return 1;
  }
  if (!collector.attempted && !actions.attempted) {
    console.error(`✘ service is not loaded (${LAUNCHD_LABEL}).`);
    return 1;
  }
  return 0;
}

export function cmdRestart(flags: Record<string, string | boolean>): Promise<number> {
  const flagError = validateCommandFlags(flags, STOP_FLAGS, "restart");
  if (flagError) {
    console.error(`✘ ${flagError}`);
    return Promise.resolve(1);
  }
  if (!isMac()) {
    console.error(`✘ no launchd on this platform. Restart your \`${currentCollectorInvocation()} start --foreground\` process.`);
    return Promise.resolve(1);
  }
  const plistPath = launchAgentPlistPath();
  if (!existsSync(plistPath)) {
    console.error(`✘ no LaunchAgent at ${plistPath}. Run \`${currentCollectorInvocation()} setup\` first.`);
    return Promise.resolve(1);
  }
  const collector = stopLaunchdService(LAUNCHD_LABEL);
  const actions = stopLaunchdService(ACTIONS_LAUNCHD_LABEL);
  if (!collector.stopped) {
    console.error(`✘ failed to stop ${LAUNCHD_LABEL}: ${collector.error}`);
    return Promise.resolve(1);
  }
  if (!actions.stopped) {
    console.error(`✘ failed to stop ${ACTIONS_LAUNCHD_LABEL}: ${actions.error}`);
    return Promise.resolve(1);
  }
  return cmdStart({});
}
