import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { dirname } from "node:path";
import { reconcileLocalTailedSessionAccounts } from "../accounts-reconcile.ts";
import {
  connectAllDiscoveredAccounts,
  discoverLocalAccounts,
  repairAllProfileHooks,
} from "../accounts-registry.ts";
import { shellQuoteIfNeeded } from "../accounts/types.ts";
import { prepareActionInboxFolder } from "../actions/inbox.ts";
import { CODEX_EXTRA_DIRS_ENV } from "../codex-tailer.ts";
import {
  acquireCollectorLifecycleLock,
  activateCollectorState,
  assertCollectorCanInitialize,
  claimCollectorState,
  resolveCollectorLifecyclePaths,
  type CollectorLifecyclePaths,
  daemonLeaseStatus,
} from "../collector-lifecycle.ts";
import { loadSavedConnection, saveConnection } from "../connection.ts";
import { dashboardDeepLink } from "../dashboard.ts";
import { claudeCodeVersionFor, defaultHookFiles, defaultSettingsPath, hookFileProblem, installHooks, profileHookFiles } from "../install.ts";
import { collectorInvocation, currentCollectorInvocation } from "../invocation.ts";
import {
  ACTIONS_LAUNCHD_LABEL,
  LAUNCHD_LABEL,
  actionInboxDirectory,
  actionsLaunchAgentPlistPath,
  actionsLogPath,
  collectorDir,
  daemonLogPath,
  launchAgentPlistPath,
} from "../paths.ts";
import { localHistoryState, openLocalHistory } from "../local-store/schema.ts";
import { durableNodePath } from "../node-path.ts";
import { otherInstallHookFiles, renewStagedHooks } from "../other-install.ts";
import { ensureCollectorRuntime } from "../runtime-install.ts";
import { pidReuseReader } from "../session-pid.ts";
import {
  evaluateHooks,
  launchctlLoaded,
  loadSettings,
  probeWorker,
  probeWorkerIngestAuthority,
} from "../status.ts";
import {
  DEFAULT_WORKER_URL,
  servicePlistEnv,
  serviceWorkerUrl,
  workerConnectionConfigured,
} from "../worker-url.ts";
import {
  INIT_FLAGS,
  isMac,
  localDashboardUrl,
  localPlanePort,
  validateCommandFlags,
} from "./args.ts";
import { agentName, reportFailure, reportInstalled, reportLeftOut, settingsIgnored } from "./hook-report.ts";
import {
  assertAbsentOrRegularFile,
  assertRealDirectory,
  buildActionsLaunchAgentPlist,
  buildLaunchAgentPlist,
  cliEntryPath,
  daemonEntryPath,
  resolveInitCodexExtraDirs,
  writeFileNoFollow,
} from "./launchd.ts";

export function resolveInitCredentials(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv,
  previous: {
    ingestKey: string | null;
    readKey: string | null;
  },
): {
  ingestKey: string;
  readKey?: string;
  readAccessKey: string;
} {
  const ingestKey =
    typeof flags["ingest-key"] === "string"
      ? flags["ingest-key"]
      : (env.SEORAK_INGEST_KEY ?? previous.ingestKey ?? "");
  const readKey =
    typeof flags["read-key"] === "string"
      ? flags["read-key"]
      : env.SEORAK_READ_KEY !== undefined
        ? env.SEORAK_READ_KEY
        : (previous.readKey ?? undefined);
  return {
    ingestKey,
    ...(readKey !== undefined ? { readKey } : {}),
    readAccessKey: readKey ?? ingestKey,
  };
}

export function initVerificationPassed(checks: {
  hooksOk: boolean;
  serviceRequired: boolean;
  serviceLoaded: boolean;
  actionsServiceLoaded?: boolean;
  connectionRequested: boolean;
  readOk: boolean;
  ingestOk: boolean;
}): boolean {
  return (
    checks.hooksOk &&
    (!checks.serviceRequired ||
      (checks.serviceLoaded && (checks.actionsServiceLoaded ?? true))) &&
    (!checks.connectionRequested || (checks.readOk && checks.ingestOk))
  );
}

async function cmdInitConfigured(
  flags: Record<string, string | boolean>,
  lifecyclePaths: CollectorLifecyclePaths,
  binDir: string,
  commandPrefix: string,
): Promise<number> {
  const noService = flags["no-service"] === true;
  const savedConnection = loadSavedConnection();

  const plistBakedUrl =
    savedConnection?.workerUrl ?? serviceWorkerUrl(launchAgentPlistPath());
  const previousCredentials = {
    ingestKey:
      savedConnection?.ingestToken ??
      servicePlistEnv(launchAgentPlistPath(), "SEORAK_INGEST_KEY"),
    readKey:
      savedConnection?.readToken ??
      servicePlistEnv(launchAgentPlistPath(), "SEORAK_READ_KEY"),
  };

  const connectionRequested = workerConnectionConfigured({
    flag: flags["worker-url"],
    env: process.env.SEORAK_WORKER_URL,
    saved: savedConnection?.workerUrl,
    plist: plistBakedUrl,
  });
  const workerUrl = connectionRequested
    ? (typeof flags["worker-url"] === "string"
        ? flags["worker-url"]
        : (process.env.SEORAK_WORKER_URL ?? plistBakedUrl ?? DEFAULT_WORKER_URL)
      ).replace(/\/$/, "")
    : "";

  const { ingestKey, readKey, readAccessKey } = resolveInitCredentials(
    flags,
    process.env,
    previousCredentials,
  );
  const codexExtraDirs = resolveInitCodexExtraDirs(
    process.env,
    servicePlistEnv(launchAgentPlistPath(), CODEX_EXTRA_DIRS_ENV),
  );
  const previousResources =
    servicePlistEnv(launchAgentPlistPath(), "SEORAK_RESOURCES") === "1";
  const resourcesEnabled =
    flags["resources"] === true ||
    process.env.SEORAK_RESOURCES === "1" ||
    (process.env.SEORAK_RESOURCES !== "0" && previousResources);
  if (codexExtraDirs.rejected.length > 0) {
    console.error(
      `✘ ${CODEX_EXTRA_DIRS_ENV}: refused ${codexExtraDirs.rejected
        .map((e) => JSON.stringify(e))
        .join(", ")}. Each entry must be an absolute path, and the only wildcard is a whole "*" segment.`,
    );
    return 1;
  }

  if (connectionRequested && ingestKey && readAccessKey) {
    await saveConnection({
      schemaVersion: 1,
      workerUrl,
      ingestToken: ingestKey,
      readToken: readAccessKey,
    });
  }

  console.log(`${commandPrefix} setup\n`);

  // (a) hooks ---------------------------------------------------------------
  let installed;
  try {
    installed = installHooks({ binDir });
  } catch (err) {
    console.error(`✘ hook install failed: ${(err as Error).message}`);
    console.error("• setup stopped here and changed nothing else.");
    return 1;
  }
  reportInstalled(agentName("claude-code"), installed);
  if (installed.gemini) reportInstalled(agentName("gemini-cli"), installed.gemini);
  if (installed.cursor) reportInstalled(agentName("cursor"), installed.cursor);
  for (const failure of installed.failures) reportFailure(agentName(failure.agent), failure);
  // One file that cannot be changed does not stop the rest of setup, and it
  // does not end as a success either.
  let hookFilesOk = installed.failures.length === 0 && !settingsIgnored(installed.leftOut);

  const bulk =
    flags["connect-accounts"] === true
      ? connectAllDiscoveredAccounts({
          directory: lifecyclePaths.stateDir,
          binDir,
          quotaPollingEnabled: flags["poll-quotas"] === true,
          installHooks: true,
          repairExistingHooks: false, // The next step does it, for every connected profile.
        })
      : null;
  if (bulk !== null) {
    reconcileLocalTailedSessionAccounts({ directory: lifecyclePaths.stateDir });
    if (bulk.connected.length > 0) {
      console.log(`✓ connected ${bulk.connected.length} local account profile(s)`);
    } else if (bulk.discovered.candidates.length > 0 && bulk.errors.length === 0) {
      console.log(
        `✓ all ${bulk.discovered.candidates.length} discovered account profile(s) already connected`,
      );
    }
  }
  const repairedProfiles = repairAllProfileHooks({
    directory: lifecyclePaths.stateDir,
    binDir,
  });
  for (const { agent, configDir, error } of bulk?.errors ?? []) {
    // One that was connected without its hooks has just been tried again.
    if (repairedProfiles.some((tried) => tried.agent === agent && tried.configDir === configDir)) continue;
    hookFilesOk = false;
    console.error(`✘ ${agentName(agent)} profile ${configDir} is not connected: ${error}`);
  }
  const verified = repairedProfiles.filter(({ error, missing }) => error === null && !missing);
  if (verified.length > 0) {
    console.log(`✓ verified hooks across ${verified.length} connected account profile(s)`);
  }
  for (const { agent, label, configDir, error, missing, result } of repairedProfiles) {
    // The settings of the home folder can be a connected profile too.
    if (result?.settingsPath !== installed.settingsPath) reportLeftOut(result?.leftOut);
    if (settingsIgnored(result?.leftOut)) hookFilesOk = false;
    if (missing) {
      console.log(
        `• ${agentName(agent)} (${label}): ${configDir} does not exist, so it got no hooks. \`${commandPrefix} accounts remove ${shellQuoteIfNeeded(label)}\` disconnects it.`,
      );
    }
    if (error === null) continue;
    hookFilesOk = false;
    reportFailure(`${agentName(agent)} (${label})`, { error });
  }

  for (const { file, events } of renewStagedHooks(lifecyclePaths.stateDir, binDir)) {
    console.log(
      `✓ ${agentName(file.agent)} hooks renewed in ${file.settingsPath} (${events.join(", ")}). They named an older copy of Seorak. Nothing else in the file changed, and \`${commandPrefix} accounts connect-all\` connects its profile.`,
    );
    const problem = hookFileProblem(file);
    if (problem !== null) {
      console.error(
        problem.endsWith(".") ? `⚠ ${problem}` : `⚠ ${problem}. \`${commandPrefix} accounts connect-all\` repairs it.`,
      );
    }
  }
  // These have been named above, with the reason.
  const failedFiles = new Set(
    [
      ...defaultHookFiles().filter(({ agent }) => installed.failures.some((failure) => failure.agent === agent)),
      ...profileHookFiles(repairedProfiles.filter(({ error }) => error !== null)),
    ].map((file) => file.settingsPath),
  );

  // The hooks bound above are the ones that will write the history, so this is
  // the moment to upgrade it. Commands that only read it never do.
  let historyOk = true;
  const upgrades = localHistoryState(lifecyclePaths.stateDir) === "outdated";
  try {
    openLocalHistory(lifecyclePaths.stateDir).close();
    if (upgrades) {
      console.log("✓ local history upgraded for this version. An older Seorak can no longer read or add to it");
      if (!hookFilesOk) {
        console.error(
          "✘ an older Seorak cannot write it: hooks of one in a file named above record nothing until setup can change that file.",
        );
      }
    }
    // A hook of this version can have upgraded the history before setup ran, and
    // the lease of a daemon does not say which version it is.
    if ((noService || !isMac()) && daemonLeaseStatus(lifecyclePaths) === "live") {
      console.log(
        upgrades
          ? "• a daemon started before is still running. Stop it and start it again: an older one cannot read this history."
          : "• a daemon started before is still running. If an older Seorak started it, stop it and start it again: it cannot read this history.",
      );
    }
  } catch (error) {
    historyOk = false;
    console.error(`✘ local history could not be opened: ${(error as Error).message}`);
  }
  // Setup changes no other file, so it says where hooks may record nothing now.
  const { stateDir } = lifecyclePaths;
  for (const { settingsPath, local, unchangeable } of otherInstallHookFiles(stateDir)) {
    if (failedFiles.has(settingsPath)) continue;
    const remedy = unchangeable
      ? `${unchangeable}, so setup cannot change it. Take those hooks out of it yourself.`
      : `Connect it with \`${commandPrefix} accounts connect-all\`, or take those hooks out of the file.`;
    const loss = "an older one cannot write this history, and then nothing of that profile is recorded";
    const advice =
      stateDir !== collectorDir({}) // The other install can have a folder of its own.
        ? `If they write to ${stateDir} too, ${loss}. ${remedy} If not, leave them as they are.`
        : local
          ? "Setup bound this one beside it, so take those out of the file."
          : `${loss[0]!.toUpperCase()}${loss.slice(1)}. ${remedy}`;
    console.error(`⚠ ${settingsPath} runs the hooks of another Seorak install. ${advice}`);
  }

  // (b) background service ---------------------------------------------------
  const plistPath = launchAgentPlistPath();
  let serviceLoaded = false;
  let actionsServiceLoaded = false;
  if (noService || !isMac()) {
    activateCollectorState(lifecyclePaths);
    const reason = noService ? "--no-service" : `${platform()} (no launchd)`;
    console.log(`• skipping background service (${reason})`);
    console.log(
      `  run the daemon yourself with: ${
        connectionRequested ? ` SEORAK_WORKER_URL=${workerUrl}` : ""
      }${ingestKey ? " SEORAK_INGEST_KEY=<key>" : ""}${
        readKey !== undefined
          ? ` SEORAK_READ_KEY=${readKey ? "<key>" : "''"}`
          : ""
      }${
        codexExtraDirs.value !== undefined
          ? ` ${CODEX_EXTRA_DIRS_ENV}='${codexExtraDirs.value}'`
          : ""
      } ${commandPrefix} start --foreground`,
    );
  } else {
    const controlDir =
      process.env.SEORAK_CONTROL_DIR === undefined ? {} : { controlDir: lifecyclePaths.controlDir };
    const plist = buildLaunchAgentPlist({
      nodeBin: durableNodePath(),
      daemonPath: daemonEntryPath(binDir),
      ...(connectionRequested ? { workerUrl } : {}),
      stdoutPath: daemonLogPath(),
      stderrPath: daemonLogPath(),
      stateDir: lifecyclePaths.stateDir,
      ...controlDir,
      ...(connectionRequested && ingestKey ? { ingestKey } : {}),
      ...(connectionRequested && readKey !== undefined ? { readKey } : {}),
      ...(codexExtraDirs.value !== undefined ? { codexExtraDirs: codexExtraDirs.value } : {}),
      ...(resourcesEnabled ? { resourcesEnabled: true } : {}),
    });
    mkdirSync(dirname(plistPath), { recursive: true });
    mkdirSync(lifecyclePaths.stateDir, { recursive: true });
    writeFileSync(plistPath, plist, "utf8");
    console.log(`✓ wrote LaunchAgent ${plistPath}`);
    spawnSync("launchctl", ["unload", plistPath], { encoding: "utf8" });
    activateCollectorState(lifecyclePaths);
    const load = spawnSync("launchctl", ["load", plistPath], { encoding: "utf8" });
    serviceLoaded = launchctlLoaded();
    if (load.status === 0 && serviceLoaded) {
      console.log(`✓ background service loaded (${LAUNCHD_LABEL})`);
    } else {
      console.log(`✘ background service failed to load (see ${daemonLogPath()})`);
      if (load.stderr) console.log(`  ${load.stderr.trim()}`);
    }

    const actionsPlistPath = actionsLaunchAgentPlistPath();
    const actionsLog = actionsLogPath(lifecyclePaths.stateDir);
    let inboxReady = false;
    try {
      prepareActionInboxFolder(lifecyclePaths.stateDir);
      assertRealDirectory(dirname(actionsPlistPath));
      assertAbsentOrRegularFile(actionsPlistPath);
      assertAbsentOrRegularFile(actionsLog);
      inboxReady = true;
    } catch (error) {
      console.log(`✘ action inbox could not be prepared: ${(error as Error).message}`);
    }
    if (inboxReady) {
      const actionsPlist = buildActionsLaunchAgentPlist({
        nodeBin: durableNodePath(),
        cliPath: cliEntryPath(binDir),
        watchPath: actionInboxDirectory(lifecyclePaths.stateDir),
        stdoutPath: actionsLog,
        stderrPath: actionsLog,
        stateDir: lifecyclePaths.stateDir,
        ...controlDir,
      });
      let wroteActionsPlist = false;
      try {
        writeFileNoFollow(actionsPlistPath, actionsPlist);
        wroteActionsPlist = true;
        console.log(`✓ wrote LaunchAgent ${actionsPlistPath}`);
      } catch (error) {
        console.log(`✘ actions LaunchAgent could not be written: ${(error as Error).message}`);
      }
      if (wroteActionsPlist) {
        spawnSync("launchctl", ["unload", actionsPlistPath], { encoding: "utf8" });
        const actionsLoad = spawnSync("launchctl", ["load", actionsPlistPath], { encoding: "utf8" });
        actionsServiceLoaded = actionsLoad.status === 0 && launchctlLoaded(ACTIONS_LAUNCHD_LABEL);
        if (actionsServiceLoaded) {
          console.log(`✓ actions runner loaded (${ACTIONS_LAUNCHD_LABEL})`);
        } else {
          console.log(`✘ actions runner failed to load (see ${actionsLog})`);
          if (actionsLoad.stderr) console.log(`  ${actionsLoad.stderr.trim()}`);
        }
      }
    }
  }

  // (c) verify ---------------------------------------------------------------
  console.log("\nverifying…");
  const settings = loadSettings(defaultSettingsPath());
  const hooks = evaluateHooks(settings, claudeCodeVersionFor(defaultSettingsPath()));
  const ignored = settingsIgnored(installed.leftOut);
  console.log(
    `  ${hooks.ok && !ignored ? "✓" : "✘"} hooks: ${hooks.present.length}/${hooks.present.length + hooks.missing.length} bound` +
      (hooks.missing.length ? ` (missing ${hooks.missing.join(", ")})` : "") +
      (ignored ? ", but Claude Code ignores the file" : ""),
  );

  let worker: Awaited<ReturnType<typeof probeWorker>> = {
    ok: false,
    authRejected: false,
  };
  let ingest = worker;
  if (connectionRequested) {
    worker = await probeWorker(workerUrl, readAccessKey || undefined);
    if (worker.ok) {
      console.log(`  ✓ worker reachable at ${workerUrl}`);
    } else if (worker.authRejected) {
      console.log(
        `  ✘ worker at ${workerUrl} rejected the read key (HTTP ${worker.status}). Check --read-key / SEORAK_READ_KEY (or the ingest-key fallback).`,
      );
    } else {
      console.log(
        `  ✘ worker NOT reachable at ${workerUrl} (${worker.error ?? `HTTP ${worker.status}`})`,
      );
    }

    ingest = await probeWorkerIngestAuthority(workerUrl, ingestKey || undefined);
    if (ingest.ok) {
      console.log("  ✓ worker accepts the ingest authority");
    } else if (ingest.authRejected) {
      console.log(
        `  ✘ worker rejected the ingest key (HTTP ${ingest.status}). Check --ingest-key / SEORAK_INGEST_KEY.`,
      );
    } else {
      console.log(
        `  ✘ worker ingest authority NOT verified (${ingest.error ?? `HTTP ${ingest.status}`})`,
      );
    }
  } else {
    console.log("  • local only, no worker connection configured");
  }

  if (!noService && isMac()) {
    console.log(`  ${serviceLoaded ? "✓" : "✘"} service ${serviceLoaded ? "loaded" : "not loaded"}`);
    console.log(`  ${actionsServiceLoaded ? "✓" : "✘"} actions runner ${actionsServiceLoaded ? "loaded" : "not loaded"}`);
  }

  // (d) summary --------------------------------------------------------------
  const allOk = initVerificationPassed({
    hooksOk: hooks.ok && hookFilesOk && historyOk,
    serviceRequired: !noService && isMac(),
    serviceLoaded,
    actionsServiceLoaded,
    connectionRequested,
    readOk: worker.ok,
    ingestOk: ingest.ok,
  });
  console.log("");
  if (allOk) {
    console.log(connectionRequested ? "✅ connected" : "✅ capturing");
    console.log(`   run \`${commandPrefix} status\` to see which coding agents it found on this machine`);
    console.log("");
    console.log("next:");
    console.log("  1. restart your coding agent (or start a new session) so hooks load");
    console.log(`  2. run \`${commandPrefix}\` for a quick summary or \`${commandPrefix} fleet --watch\` to monitor active runs`);
    console.log(`  3. dashboard: ${connectionRequested ? dashboardDeepLink(workerUrl, undefined, localPlanePort()) : localDashboardUrl()}`);
    if (flags["connect-accounts"] !== true) {
      const discovered = discoverLocalAccounts({ directory: lifecyclePaths.stateDir });
      const unconnected = discovered.candidates.filter((c) => !c.alreadyConnected);
      if (unconnected.length >= 2) {
        console.log(
          `  4. found ${unconnected.length} local AI profile(s): run \`${commandPrefix} accounts connect-all\` to wire hooks and track them side by side`,
        );
      }
    }
    if (!connectionRequested) {
      console.log("");
      console.log(`   this machine holds the complete record. \`${commandPrefix} login\` adds a managed connection later.`);
    }
  } else {
    console.log("⚠ setup needs attention.");
    if (!hookFilesOk) {
      console.log(
        `   The settings files marked ✘ above keep what they had. Do what is said there, then run \`${commandPrefix} setup\` again.`,
      );
    }
    console.log(`   Run \`${commandPrefix} status\` for the checklist and exact recovery steps.`);
  }
  return allOk ? 0 : 1;
}

export async function cmdSetup(
  extraPositionals: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const invocation = currentCollectorInvocation();
  if (extraPositionals.length > 0) {
    console.error(`✘ unexpected setup argument: ${extraPositionals[0]}`);
    console.error(`  Run \`${invocation} setup --help\` to see the supported options.`);
    return 1;
  }
  const flagError = validateCommandFlags(flags, INIT_FLAGS, "setup");
  if (flagError) {
    console.error(`✘ ${flagError}`);
    console.error(`  Run \`${invocation} setup --help\` to see the supported options.`);
    return 1;
  }
  let lifecyclePaths: CollectorLifecyclePaths;
  try {
    lifecyclePaths = resolveCollectorLifecyclePaths(collectorDir());
  } catch (error) {
    console.error(`✘ collector state path invalid: ${(error as Error).message}`);
    return 1;
  }
  let release: () => void;
  try {
    release = acquireCollectorLifecycleLock(lifecyclePaths, { pidWasReused: pidReuseReader() });
  } catch (error) {
    console.error(`✘ collector setup failed: ${(error as Error).message}`);
    console.error(`  Run \`${invocation} status\` for the checklist and recovery steps.`);
    return 1;
  }
  try {
    assertCollectorCanInitialize(lifecyclePaths, currentCollectorInvocation());
    claimCollectorState(lifecyclePaths);
    const runtime = ensureCollectorRuntime(lifecyclePaths.stateDir);
    if (runtime.installed) console.log("✓ Seorak is ready on this machine");
    const commandPrefix = collectorInvocation({
      packageRoot: runtime.packageRoot,
      binDir: runtime.binDir,
      stateDir: lifecyclePaths.stateDir,
    });
    return await cmdInitConfigured(
      flags,
      lifecyclePaths,
      runtime.binDir,
      commandPrefix,
    );
  } catch (error) {
    console.error(`✘ collector setup failed: ${(error as Error).message}`);
    console.error(`  Run \`${invocation} status\` for the checklist and recovery steps.`);
    return 1;
  } finally {
    release();
  }
}
