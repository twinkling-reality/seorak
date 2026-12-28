/**
 * CLI subcommand handler for `seorak accounts`.
 *
 * Manages local multi-account AI profile discovery, hook installation across
 * multiple profile directories (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, etc.),
 * opt-in local quota polling, and tell-only headroom hints (ADR 008).
 */
import { existsSync, readdirSync } from "node:fs";
import {
  ACCOUNT_PROFILE_AGENTS,
  ACCOUNT_QUOTA_CAPABILITIES,
  type AccountProfileAgent,
  type AccountQuotaWindowReading,
} from "@seorak/types";
import { pollConnectedAccountQuotas } from "./account-quota-probe.ts";
import { reconcileLocalTailedSessionAccounts } from "./accounts-reconcile.ts";
import {
  addOrUpdateAccountProfile,
  connectAllDiscoveredAccounts,
  discoverLocalAccounts,
  findAccountProfile,
  isProfileAgent,
  readAccountProfiles,
  removeAccountProfile,
  updateAccountProfile,
} from "./accounts-registry.ts";
import { profileFolderExists } from "./accounts/roots.ts";
import { shellQuoteIfNeeded } from "./accounts/types.ts";
import { buildLocalAccountsSnapshot } from "./accounts-snapshot.ts";
import { type CommandFlagSpec, unreadArgument } from "./cli/args.ts";
import { reportLeftOut, settingsIgnored } from "./cli/hook-report.ts";
import {
  acquireCollectorLifecycleLock,
  assertCollectorCanInitialize,
  claimCollectorState,
  resolveCollectorLifecyclePaths,
} from "./collector-lifecycle.ts";
import { holdsSeorakHooks } from "./install.ts";
import { currentCollectorInvocation } from "./invocation.ts";
import { FIVE_HOURS_MS } from "./local-store/accounts.ts";
import { collectorDir } from "./paths.ts";
import { ensureCollectorRuntime } from "./runtime-install.ts";
import { pidReuseReader } from "./session-pid.ts";
import { leftOutSentences, missingIn } from "./usage-counting-words.ts";

function formatResetCountdown(resetsAt: string, nowMs: number): string {
  const diffMs = Date.parse(resetsAt) - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "resetting";
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${Math.max(1, minutes)}m`;
}

function formatWindowSummary(
  label: string,
  reading: AccountQuotaWindowReading | null,
  nowMs: number,
): string {
  if (!reading) return `${label}: n/a`;
  return `${label}: ${reading.usedPercent}% (resets in ${formatResetCountdown(reading.resetsAt, nowMs)})`;
}

function formatTokensCompact(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(1)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

function inferAgentFromDir(dirPath: string): AccountProfileAgent {
  const lower = dirPath.toLowerCase();
  if (lower.includes("codex")) return "codex";
  if (lower.includes("antigravity")) return "antigravity";
  if (lower.includes("gemini")) return "gemini-cli";
  if (lower.includes("cursor")) return "cursor";
  if (lower.includes("opencode")) return "opencode";
  return "claude-code";
}

/** How many words each action reads after its name, and its flags. */
function actionReads(
  flags: Record<string, string | boolean>,
): Map<string, CommandFlagSpec & { words: number }> {
  const json = new Set(["json"]);
  return new Map([
    ["list", { words: 0, boolean: json }],
    [
      "discover",
      {
        words: 0,
        boolean: new Set(["connect-all", "poll", "no-hooks", "json"]),
        needs: { poll: "connect-all" },
      },
    ],
    [
      "connect-all",
      { words: 0, boolean: new Set(["poll", "no-hooks", "json"]), value: new Set(["agent"]) },
    ],
    [
      "add",
      {
        words: typeof flags["label"] === "string" ? 0 : 1,
        boolean: new Set(["poll", "no-hooks", "json"]),
        value: new Set(["label", "dir", "config-dir", "agent"]),
      },
    ],
    [
      "rename",
      {
        words: typeof flags["label"] === "string" ? 1 : 2,
        boolean: json,
        value: new Set(["label"]),
      },
    ],
    [
      "remove",
      {
        words: typeof flags["account"] === "string" ? 0 : 1,
        boolean: new Set(["strip-hooks", "json"]),
        value: new Set(["account"]),
      },
    ],
    ["poll", { words: 2, boolean: json }],
    [
      "refresh",
      {
        words: typeof flags["account"] === "string" ? 0 : 1,
        boolean: json,
        value: new Set(["account"]),
      },
    ],
  ]);
}

export const ACCOUNTS_USAGE = `Usage:
  seorak accounts [list] [--json]
  seorak accounts discover [--connect-all] [--poll] [--no-hooks] [--json]
  seorak accounts connect-all [--poll] [--agent <agent>] [--no-hooks] [--json]
  seorak accounts add [<label> | --label <label>] --dir <path> [--agent <agent>] [--poll] [--no-hooks] [--json]
  seorak accounts rename <label-or-ref> (<new-label> | --label <new-label>) [--json]
  seorak accounts remove (<label-or-ref> | --account <label-or-ref>) [--strip-hooks] [--json]
  seorak accounts poll <on|off> [<label-or-ref>] [--json]
  seorak accounts refresh [<label-or-ref> | --account <label-or-ref>] [--json]`;

/** One that cannot be looked at is not known to be gone. */
function folderIsGone(configDir: string): boolean {
  try {
    return !profileFolderExists(configDir);
  } catch {
    return false;
  }
}

/** Claims a new state folder, as `seorak login` does: setup and a purge refuse one without an owner. */
function claimNewState(directory: string): void {
  if (existsSync(directory) && readdirSync(directory).length > 0) return;
  const paths = resolveCollectorLifecyclePaths(directory);
  const release = acquireCollectorLifecycleLock(paths, { pidWasReused: pidReuseReader() });
  try {
    assertCollectorCanInitialize(paths, currentCollectorInvocation());
    claimCollectorState(paths);
  } finally {
    release();
  }
}

export async function cmdAccounts(
  positionals: string[],
  flags: Record<string, string | boolean>,
  options: { directory?: string; homeDir?: string; binDir?: string } = {},
): Promise<number> {
  const action = positionals[0] ?? "list";
  const rest = positionals.slice(1);
  const asJson = flags["json"] === true;
  const directory = options.directory ?? collectorDir();
  const optHome = options.homeDir !== undefined ? { homeDir: options.homeDir } : {};
  const reads = actionReads(flags).get(action);
  if (reads !== undefined) {
    const unread = unreadArgument(`accounts ${action}`, rest, reads.words, flags, reads);
    if (unread !== null) {
      console.error(`✘ ${unread}`);
      return 1;
    }
  }

  const invocation = currentCollectorInvocation();
  const installHooks = flags["no-hooks"] !== true;
  /** What every action that connects an account needs first. Null, and said, when it fails. */
  const prepareToConnect = (bindsHooks: boolean): { binDir?: string } | null => {
    try {
      // A caller that names the folder has seen to its state already.
      if (options.directory === undefined) claimNewState(directory);
      if (options.binDir !== undefined) return { binDir: options.binDir };
      // Hooks outlive this command, so out of npm's cache they get a staged copy.
      return bindsHooks ? { binDir: ensureCollectorRuntime(directory).binDir } : {};
    } catch (error) {
      const message = `no account was connected: ${(error as Error).message}`;
      if (asJson) console.log(JSON.stringify({ error: "runtime_unavailable", message }, null, 2));
      else console.error(`✘ ${message}`);
      return null;
    }
  };

  if (action === "list") {
    const now = new Date();
    const snapshot = buildLocalAccountsSnapshot({
      directory,
      ...optHome,
      now,
    });
    if (asJson) {
      console.log(JSON.stringify(snapshot, null, 2));
      return 0;
    }
    if (snapshot.accounts.length === 0) {
      console.log("No connected accounts yet.");
      console.log(`Run \`${invocation} accounts connect-all\` or \`${invocation} accounts add "Claude 20x #1" --dir ~/.claude\`.`);
      return 0;
    }
    const headroomHints =
      snapshot.mostHeadroomByAgent && snapshot.mostHeadroomByAgent.length > 0
        ? snapshot.mostHeadroomByAgent
        : snapshot.mostHeadroom
          ? [snapshot.mostHeadroom]
          : [];
    if (headroomHints.length > 0) {
      for (const hint of headroomHints) {
        const there = snapshot.accounts.some(
          (account) => account.accountRef === hint.accountRef && !folderIsGone(account.configDir),
        );
        const launch = hint.launchCommand && there ? `  |  ${hint.launchCommand}` : "";
        const prefix =
          headroomHints.length > 1
            ? `Most headroom [${hint.agent}]`
            : "Most headroom right now";
        console.log(
          `${prefix}: ${hint.label} (${hint.remainingUpperBoundPercent}% remaining on ${hint.limitingWindow})${launch}`,
        );
      }
      console.log("");
    }
    const nowMs = now.getTime();
    // Whole hours, as the captured tokens are added up.
    const since5h = new Date(nowMs - FIVE_HOURS_MS).toISOString().slice(0, 13);
    for (const account of snapshot.accounts) {
      const cap = ACCOUNT_QUOTA_CAPABILITIES[account.agent];
      const there = !folderIsGone(account.configDir);
      const hooks = !there
        ? "folder missing"
        : account.hookStatus === "not-applicable"
          ? "log-tailed"
          : `hooks ${account.hooksBound}/${account.hooksExpected} (${account.hookStatus})`;
      const pollTag = cap.supportsOptInQuotaPolling
        ? account.quotaPollingEnabled
          ? `poll:${account.quotaPollStatus}`
          : "poll:off"
        : cap.supportsPassiveQuota
          ? "passive-quota"
          : "passive";
      const hintTag = account.accountHint ? ` - ${account.accountHint}` : "";
      console.log(
        `${account.label} [${account.agent}${hintTag}] (${account.activeSessionCount} active, ${hooks}, ${pollTag})`,
      );
      console.log(
        `  ${formatWindowSummary("5h", account.windows.rolling5h, nowMs)} | ${formatWindowSummary("7d", account.windows.weekly, nowMs)}`,
      );
      if (cap.hasTokens) {
        const missing = missingIn(account);
        const captured = (tokens: number, isMissingSome: boolean): string =>
          tokens === 0 && isMissingSome ? "not measured" : `${formatTokensCompact(tokens)} tok`;
        const last5h = captured(
          account.captured5hTokens,
          missing.some(({ since }) => since >= since5h),
        );
        const last7d = captured(account.captured7dTokens, missing.length > 0);
        console.log(`  captured: 5h ${last5h}, 7d ${last7d} | dir: ${account.configDir}`);
        for (const sentence of leftOutSentences(account.usageCountedSince)) {
          console.log(`  ${sentence}`);
        }
      } else {
        console.log(`  captured: sessions only | dir: ${account.configDir}`);
      }
      if (account.quotaPollDiagnostic && account.quotaPollingEnabled) {
        console.log(`  note: ${account.quotaPollDiagnostic}`);
      }
      if (!there) {
        console.log(
          `  its folder is not there any more. Run \`${invocation} accounts remove ${shellQuoteIfNeeded(account.label)}\` to forget it. If you moved it, then run \`${invocation} accounts add --dir\` with the new folder.`,
        );
      } else if (account.launchCommand) {
        console.log(`  launch: ${account.launchCommand}`);
      }
    }
    return 0;
  }

  if (action === "connect-all") {
    const rawAgent = typeof flags["agent"] === "string" ? flags["agent"].trim() : "";
    let agents: AccountProfileAgent[] | undefined;
    if (rawAgent) {
      if (!isProfileAgent(rawAgent)) {
        console.error(
          `Unknown agent "${rawAgent}". Supported: ${ACCOUNT_PROFILE_AGENTS.join(", ")}`,
        );
        return 1;
      }
      agents = [rawAgent];
    }
    const enablePoll = flags["poll"] === true;
    const optBin = prepareToConnect(installHooks);
    if (optBin === null) return 1;
    const result = connectAllDiscoveredAccounts({
      directory,
      ...optHome,
      ...optBin,
      ...(agents !== undefined ? { agents } : {}),
      quotaPollingEnabled: enablePoll,
      installHooks,
      repairExistingHooks: installHooks,
    });
    reconcileLocalTailedSessionAccounts({ directory, ...optHome });

    // One profile that could not be connected fails the command, also beside others that were.
    const ignored = [...result.connected, ...result.repaired].some(({ leftOut }) => settingsIgnored(leftOut));
    const code = result.errors.length > 0 || ignored ? 1 : 0;
    if (asJson) {
      const snapshot = buildLocalAccountsSnapshot({ directory, ...optHome });
      console.log(JSON.stringify({ ...result, snapshot }, null, 2));
      return code;
    }

    if (result.discovered.candidates.length === 0) {
      console.log("No local AI account profile directories found.");
      return 0;
    }
    for (const item of result.connected) {
      const pollNote = item.quotaPollingEnabled ? ", poll:on" : "";
      console.log(
        `[connected] ${item.label} (${item.agent}, ${item.hookStatus}${pollNote}) -> ${item.configDir}`,
      );
    }
    for (const item of result.repaired) {
      console.log(
        `[repaired]  ${item.label} (${item.agent}, hooks ${item.hookStatus})`,
      );
    }
    for (const { leftOut } of [...result.connected, ...result.repaired]) reportLeftOut(leftOut);
    for (const err of result.errors) {
      console.error(`[error]     ${err.agent} (${err.configDir}): ${err.error}`);
    }
    if (result.connected.length === 0 && result.repaired.length === 0) {
      if (code === 0) {
        console.log("All discovered local profiles are already connected and up to date.");
      }
    } else {
      console.log(
        `\nConnected ${result.connected.length} profile(s)${result.repaired.length > 0 ? ` and repaired hooks on ${result.repaired.length}` : ""}.`,
      );
    }
    if (
      !enablePoll &&
      result.connected.some(
        (item) => ACCOUNT_QUOTA_CAPABILITIES[item.agent].supportsOptInQuotaPolling,
      )
    ) {
      console.log(
        `Optional: run \`${invocation} accounts poll on\` to enable cached 5h/7d quota polling for Claude Code profiles.`,
      );
    }
    return code;
  }

  if (action === "discover") {
    const connectAll = flags["connect-all"] === true;
    const enablePoll = flags["poll"] === true;
    if (connectAll) {
      const optBin = prepareToConnect(installHooks);
      if (optBin === null) return 1;
      const bulk = connectAllDiscoveredAccounts({
        directory,
        ...optHome,
        ...optBin,
        quotaPollingEnabled: enablePoll,
        installHooks,
        repairExistingHooks: installHooks,
      });
      reconcileLocalTailedSessionAccounts({ directory, ...optHome });
      const ignored = [...bulk.connected, ...bulk.repaired].some(({ leftOut }) => settingsIgnored(leftOut));
      const code = bulk.errors.length > 0 || ignored ? 1 : 0;
      if (asJson) {
        console.log(
          JSON.stringify(
            {
              ...bulk.discovered,
              connected: bulk.connected,
              repaired: bulk.repaired,
              errors: bulk.errors,
            },
            null,
            2,
          ),
        );
        return code;
      }
      if (bulk.discovered.candidates.length === 0) {
        console.log("No local AI account profile directories found.");
        return 0;
      }
      for (const candidate of bulk.discovered.candidates) {
        const status = candidate.alreadyConnected ? "connected" : "discovered";
        console.log(
          `[${status}] ${candidate.suggestedLabel} (${candidate.agent}, ${candidate.source}) -> ${candidate.configDir}`,
        );
      }
      for (const { leftOut } of [...bulk.connected, ...bulk.repaired]) reportLeftOut(leftOut);
      for (const { agent, configDir, error } of bulk.errors) {
        console.error(`[error]     ${agent} (${configDir}): ${error}`);
      }
      console.log(
        `\nConnected ${bulk.connected.length} profile(s) and bound hooks${bulk.repaired.length > 0 ? ` (repaired ${bulk.repaired.length})` : ""}.`,
      );
      return code;
    }

    const discovered = discoverLocalAccounts({
      directory,
      ...optHome,
      listOnly: true,
    });
    if (asJson) {
      console.log(JSON.stringify(discovered, null, 2));
      return 0;
    }
    if (discovered.candidates.length === 0) {
      console.log("No local AI account profile directories found.");
      return 0;
    }
    for (const candidate of discovered.candidates) {
      const status = candidate.alreadyConnected ? "connected" : "discovered";
      const hint = candidate.accountHint ? `, ${candidate.accountHint}` : "";
      console.log(
        `[${status}] ${candidate.suggestedLabel} (${candidate.agent}, ${candidate.source}${hint}) -> ${candidate.configDir}`,
      );
    }
    const pending = discovered.candidates.filter((c) => !c.alreadyConnected).length;
    if (pending > 0) {
      console.log(
        `\nRun \`${invocation} accounts connect-all\` to connect ${pending} profile(s).`,
      );
    }
    return 0;
  }

  if (action === "add") {
    // `--poll off` is a flag and a word: the word would name the account, and polling would start.
    if (/^(?:on|off|yes|no|true|false)$/i.test(rest[0] ?? "")) {
      console.error(`✘ unexpected accounts add argument: ${rest[0]}`);
      return 1;
    }
    const rawDir =
      typeof flags["dir"] === "string"
        ? flags["dir"]
        : typeof flags["config-dir"] === "string"
          ? flags["config-dir"]
          : undefined;
    if (!rawDir || rawDir.trim().length === 0) {
      console.error("Missing required --dir <path> flag.");
      console.log(ACCOUNTS_USAGE);
      return 1;
    }
    const rawAgent = typeof flags["agent"] === "string" ? flags["agent"].trim() : "";
    if (rawAgent && !isProfileAgent(rawAgent)) {
      console.error(
        `Unknown agent "${rawAgent}". Supported: ${ACCOUNT_PROFILE_AGENTS.join(", ")}`,
      );
      return 1;
    }
    const agent = isProfileAgent(rawAgent) ? rawAgent : inferAgentFromDir(rawDir);

    const rawLabel =
      typeof flags["label"] === "string"
        ? flags["label"]
        : rest[0];
    const quotaPollingEnabled = flags["poll"] === true;
    const optBin = prepareToConnect(installHooks && agent !== "codex");
    if (optBin === null) return 1;

    try {
      const result = addOrUpdateAccountProfile({
        agent,
        configDir: rawDir,
        ...(rawLabel !== undefined ? { label: rawLabel } : {}),
        quotaPollingEnabled,
        installHooks,
        directory,
        ...optHome,
        ...optBin,
      });
      reconcileLocalTailedSessionAccounts({ directory, ...optHome });
      const code = settingsIgnored(result.hookInstall?.leftOut) ? 1 : 0;
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
        return code;
      }
      console.log(
        `${result.created ? "Connected" : "Updated"} "${result.profile.label}" (${result.profile.agent}) -> ${result.profile.configDir}`,
      );
      console.log(
        `  ref: ${result.profile.accountRef} | hooks: ${result.hooksBound}/${result.hooksExpected} (${result.hookStatus}) | launch: ${result.launchCommand}`,
      );
      reportLeftOut(result.hookInstall?.leftOut);
      return code;
    } catch (error) {
      console.error((error as Error).message);
      return 1;
    }
  }

  if (action === "rename") {
    const target = rest[0] ?? "";
    const nextLabel = rest[1] ?? (typeof flags["label"] === "string" ? flags["label"] : "");
    if (!target || !nextLabel.trim()) {
      console.error("Usage: seorak accounts rename <label-or-ref> <new-label>");
      return 1;
    }
    const found = findAccountProfile(target, directory);
    if (!found) {
      console.error(`Account not found: ${target}`);
      return 1;
    }
    try {
      const updated = updateAccountProfile({
        accountRef: found.accountRef,
        label: nextLabel,
        directory,
        ...optHome,
      });
      if (asJson) {
        console.log(JSON.stringify(updated, null, 2));
        return 0;
      }
      console.log(`Renamed "${found.label}" -> "${updated.profile.label}" (${updated.profile.accountRef})`);
      return 0;
    } catch (error) {
      console.error((error as Error).message);
      return 1;
    }
  }

  if (action === "remove") {
    const target = rest[0] ?? (typeof flags["account"] === "string" ? flags["account"] : "");
    if (!target) {
      console.error("Missing account label or accountRef to remove.");
      console.log(ACCOUNTS_USAGE);
      return 1;
    }
    try {
      const result = removeAccountProfile({
        accountRefOrLabel: target,
        stripHooks: flags["strip-hooks"] === true,
        directory,
      });
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
        return 0;
      }
      console.log(
        `Removed "${result.removed.label}" (${result.removed.accountRef})${flags["strip-hooks"] === true ? " and stripped Seorak hooks" : ""}.`,
      );
      if (flags["strip-hooks"] !== true && holdsSeorakHooks(result.removed)) {
        console.log(
          `Its hooks are still in ${result.removed.configDir}. Add it again and remove it with --strip-hooks to take them out.`,
        );
      }
      return 0;
    } catch (error) {
      console.error((error as Error).message);
      return 1;
    }
  }

  if (action === "poll") {
    const mode = (rest[0] ?? "").toLowerCase();
    if (mode !== "on" && mode !== "off") {
      console.error("Usage: seorak accounts poll <on|off> [<label-or-ref>]");
      return 1;
    }
    const enabled = mode === "on";
    const target = rest[1];
    const profiles = target
      ? (() => {
          const found = findAccountProfile(target, directory);
          return found ? [found] : [];
        })()
      : readAccountProfiles(directory).filter((p) => p.agent === "claude-code");

    if (profiles.length === 0) {
      console.error(
        target
          ? `Account not found: ${target}`
          : "No connected Claude Code accounts found.",
      );
      return 1;
    }
    // Without a target every one is a Claude Code account.
    const other = profiles.find((profile) => profile.agent !== "claude-code");
    if (other !== undefined) {
      const reason = `quota polling is for Claude Code accounts, and this one is ${other.agent}.`;
      if (enabled) {
        console.error(`✘ ${other.label} was not changed: ${reason}`);
        return 1;
      }
      console.log(asJson ? JSON.stringify({ updated: [] }, null, 2) : `${other.label}: ${reason} It is off already.`);
      return 0;
    }
    const updated = profiles.map((profile) =>
      updateAccountProfile({
        accountRef: profile.accountRef,
        quotaPollingEnabled: enabled,
        directory,
        ...optHome,
      }),
    );
    if (asJson) {
      console.log(JSON.stringify({ updated }, null, 2));
      return 0;
    }
    for (const item of updated) {
      console.log(
        `${item.profile.label}: local quota polling ${item.profile.quotaPollingEnabled ? "enabled" : "disabled"}`,
      );
    }
    return 0;
  }

  if (action === "refresh") {
    const target =
      rest[0] ?? (typeof flags["account"] === "string" ? flags["account"] : undefined);
    let accountRef: string | undefined;
    if (target) {
      const found = findAccountProfile(target, directory);
      if (!found) {
        console.error(`Account not found: ${target}`);
        return 1;
      }
      accountRef = found.accountRef;
    }
    // Neither Ctrl-C nor the end of the terminal reaches the tool that reads the login: it has
    // a process group of its own.
    const stop = new AbortController();
    const exitCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
    const names = Object.keys(exitCodes) as Array<keyof typeof exitCodes>;
    let exitCode: number | undefined;
    const onSignal = (name: NodeJS.Signals): void => {
      exitCode = exitCodes[name as keyof typeof exitCodes];
      stop.abort();
    };
    for (const name of names) process.once(name, onSignal);
    const outcomes = await pollConnectedAccountQuotas({
      directory,
      ...optHome,
      manual: true,
      signal: stop.signal,
      ...(accountRef !== undefined ? { accountRef } : {}),
    }).finally(() => {
      for (const name of names) process.off(name, onSignal);
    });
    if (exitCode !== undefined) return exitCode;
    if (asJson) {
      const snapshot = buildLocalAccountsSnapshot({
        directory,
        ...optHome,
      });
      console.log(JSON.stringify({ outcomes, snapshot }, null, 2));
      return 0;
    }
    if (outcomes.length === 0) {
      console.log("No connected Claude Code profiles to refresh.");
      return 0;
    }
    const snapshot = buildLocalAccountsSnapshot({
      directory,
      ...optHome,
    });
    const diagnosticByRef = new Map(
      snapshot.accounts.map((acc) => [acc.accountRef, acc.quotaPollDiagnostic ?? null]),
    );
    for (const outcome of outcomes) {
      const diag = diagnosticByRef.get(outcome.accountRef);
      const nextNote = outcome.nextAllowedPollAt
        ? ` (next poll after ${outcome.nextAllowedPollAt})`
        : "";
      const detail = outcome.skippedReason
        ? `skipped (${outcome.skippedReason})${nextNote}`
        : `${outcome.status} (${outcome.emittedWindows} window(s))${diag ? ` - ${diag}` : ""}`;
      console.log(`${outcome.label}: ${detail}`);
    }
    return 0;
  }

  console.error(`Unknown accounts action: ${action}`);
  console.log(ACCOUNTS_USAGE);
  return 1;
}
