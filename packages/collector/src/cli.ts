/**
 * cli.ts: the `seorak` command dispatcher. Each command loads its own module when it is run,
 * so that none waits for the code of the others. An import at the top of this file is paid
 * for by every command.
 */
import { currentCollectorInvocation } from "./invocation.ts";
import {
  LocalHistoryOutdatedError,
  LocalHistoryNewerError,
  localHistoryState,
  NEWER_HISTORY,
  withoutHistoryUpgrade,
  withoutNewHistory,
} from "./local-store/schema.ts";
import { daemonRuns, otherInstalledProgram } from "./other-install.ts";
import { collectorVersion } from "./package-layout.ts";
import { collectorDir } from "./paths.ts";
import { helpRequested, parseArgs, unreadArgument } from "./cli/args.ts";
import { HELP } from "./cli/help.ts";

async function cmdLocal(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const action = positionals[0] ?? "report";
  if (
    action === "report" ||
    action === "sessions" ||
    action === "replay" ||
    action === "history-reach" ||
    action === "export" ||
    action === "dashboard"
  ) {
    return (await import("./cli/local.ts")).cmdLocalAction(action, positionals, flags);
  }
  console.error(`✘ unknown local command: ${action}`);
  return 1;
}

async function cmdRecovery(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  if (positionals[0] !== "download") {
    console.error(
      "usage: SEORAK_RECOVERY_TOKEN=... seorak recovery download --cell URL --output /absolute/dir",
    );
    return 1;
  }
  if (unexpectedArgument("recovery download", positionals, 1)) return 1;
  return (await import("./cli/connect.ts")).cmdRecoveryDownload(flags);
}

async function cmdRemote(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const unexpected = positionals[0] === "credential" && unexpectedArgument("remote credential", positionals, 1);
  if (positionals[0] !== "credential" || unexpected) {
    console.error("usage: seorak remote credential [--rotate]");
    return 1;
  }
  return (await import("./cli/connect.ts")).cmdRemoteCredential(flags);
}

/** Says which word a command was given that it does not read, if any. */
function unexpectedArgument(command: string, words: string[], read = 0): boolean {
  const unread = unreadArgument(command, words, read);
  if (unread !== null) console.error(`✘ ${unread}`);
  return unread !== null;
}

/** The commands that open the local history, to read it or to add to it. */
const HISTORY_COMMANDS = new Set([
  "",
  "accounts",
  "ask",
  "capacity",
  "chat",
  "emit",
  "fleet",
  "local",
  "preflight",
  "scoreboard",
  "verify",
]);

/** Whether `command` only reads the history, through readers that would make one. */
const readsHistoryOnly = (command: string, positionals: string[]): boolean =>
  command === "" ||
  command === "ask" ||
  command === "chat" ||
  (command === "local" && positionals[0] !== "dashboard");

/** `reclaim run` is the actions service, and reads a history of its own version only. */
const RECLAIM_WITHOUT_HISTORY = new Set(["run", "log", "doctor"]);

/**
 * Why `command` may not open the history as it is, or null when it may. The
 * hooks of an installed release refuse a history of a later version, so a
 * command that runs beside them must neither upgrade the file nor create it.
 */
function historyRefusal(
  command: string,
  positionals: string[],
  flags: Record<string, string | boolean>,
): string | null {
  const daemon = command === "start" && flags["foreground"] === true;
  const opens =
    command === "reclaim"
      ? !RECLAIM_WITHOUT_HISTORY.has(positionals[0] ?? "")
      : command === "mcp"
        ? (positionals[0] ?? "setup") === "setup"
        : daemon || HISTORY_COMMANDS.has(command) || command === "setup" || command === "init";
  if (!opens) return null;
  let directory: string;
  try {
    directory = collectorDir();
  } catch {
    return null; // An unusable SEORAK_DIR, which the command itself reports.
  }
  const state = localHistoryState(directory);
  if (state === "current") return null;
  // The daemon waits for the newer version itself: launchd starts one that ends again.
  if (state === "newer") return daemon ? null : NEWER_HISTORY;
  // Setup is what upgrades or makes a history. It may not bind the hooks of a newer version to this one.
  if (command === "setup" || command === "init") return null;
  const other = otherInstalledProgram(directory);
  const setup = `Run \`${currentCollectorInvocation()} setup\` first, then restart your agents.`;
  if (state === "outdated") {
    // The daemon may upgrade the history of its own install.
    return daemon && other === null
      ? null
      : `this history is from an older seorak, and only setup upgrades it. ${setup}`;
  }
  if (state === "unknown") {
    // Locked or damaged. The commands that go on to write must not guess.
    return other !== null && (daemon || command === "accounts")
      ? `another seorak install captures on this machine (${other}), and its history cannot be read now. Try again, or run \`${currentCollectorInvocation()} setup\` to replace that install.`
      : null;
  }
  const running = other ?? (!daemon && daemonRuns(directory) ? "a running daemon" : null);
  if (running === null) return null;
  // Which folder the hooks of that install write to, their agents decide.
  return directory === collectorDir({})
    ? `another seorak install captures on this machine (${running}), and it has no history yet. ${setup}`
    : `another seorak install captures on this machine (${running}), and ${directory} (SEORAK_DIR) has no history yet. If that install writes to this folder, run \`${currentCollectorInvocation()} setup\`, then restart your agents. If it does not, keep them apart: setup would bind the hooks in your home folder to this version.`;
}

/** The CLI entrypoint. Returns the process exit code. */
export async function run(argv: string[] = process.argv.slice(2)): Promise<number> {
  const { command, extraPositionals, flags } = parseArgs(argv);
  if (helpRequested(argv, flags)) {
    console.log(HELP);
    return 0;
  }
  // parseArgs reads only `--` forms as flags, so a plain `-v` arrives as the command.
  if (
    (command === "" || command === "-v") &&
    (flags["version"] !== undefined || argv.includes("-v"))
  ) {
    console.log(`seorak ${collectorVersion()}`);
    return 0;
  }
  const refuse = (refusal: string): number => {
    // `--json` promises JSON on stdout, in the shape other refusals have.
    if (flags["json"] === true) {
      const error = refusal === NEWER_HISTORY ? "unsupported_schema_version" : "setup_required";
      console.log(JSON.stringify({ error, message: refusal }, null, 2));
    } else {
      console.error(`✘ ${refusal}`);
    }
    return 1;
  };
  const refusal = historyRefusal(command, extraPositionals, flags);
  if (refusal !== null) return refuse(refusal);
  const dispatched = () => dispatch(command, extraPositionals, flags);
  if (command === "setup" || command === "init" || command === "start") return dispatched();
  try {
    return await withoutHistoryUpgrade(() =>
      readsHistoryOnly(command, extraPositionals) ? withoutNewHistory(dispatched) : dispatched(),
    );
  } catch (error) {
    // The history could not be read above, and turned out to be of another version.
    if (error instanceof LocalHistoryOutdatedError || error instanceof LocalHistoryNewerError)
      return refuse(error.message);
    throw error;
  }
}

async function dispatch(
  command: string,
  extraPositionals: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  switch (command) {
    case "":
      return (await import("./cli/local.ts")).cmdSession(flags);
    case "open":
    case "dashboard":
      return (await import("./cli/connect.ts")).cmdOpen(extraPositionals, flags);
    case "setup":
    case "init":
      return (await import("./cli/setup.ts")).cmdSetup(extraPositionals, flags);
    case "login":
      if (unexpectedArgument("login", extraPositionals)) return 1;
      return (await import("./cli/connect.ts")).cmdLogin(flags);
    case "home":
      return (await import("./cli/connect.ts")).cmdHome(extraPositionals, flags);
    case "local":
      return cmdLocal(extraPositionals, flags);
    case "preflight":
      return (await import("./cli-tools/preflight.ts")).cmdPreflight(extraPositionals, flags);
    case "capacity":
      return (await import("./capacity-cli.ts")).cmdCapacity(extraPositionals, flags);
    case "verify":
      return (await import("./cli-tools/verify.ts")).cmdVerify(extraPositionals, flags);
    case "scoreboard":
      return (await import("./cli-tools/scoreboard.ts")).cmdScoreboard(extraPositionals, flags);
    case "ask":
      return (await import("./cli-tools/chat.ts")).runCliAsk(extraPositionals, flags);
    case "chat":
      return (await import("./cli-tools/chat.ts")).runCliChat(flags, extraPositionals);
    case "fleet":
      return (await import("./cli-tools/fleet.ts")).cmdFleet(extraPositionals, flags);
    case "emit":
      return (await import("./cli-tools/emit.ts")).cmdEmit(extraPositionals, flags);
    case "mcp": {
      const action = extraPositionals[0] ?? "setup";
      if (
        action !== "setup" &&
        action !== "status" &&
        action !== "remove" &&
        action !== "print"
      ) {
        console.error(
          `✘ unknown mcp command: ${action}. Supported: setup, status, remove, print`,
        );
        return 1;
      }
      return (await import("./mcp-setup.ts")).cmdMcp(action, extraPositionals.slice(1), flags);
    }
    case "remote":
      return cmdRemote(extraPositionals, flags);
    case "recovery":
      return cmdRecovery(extraPositionals, flags);
    case "status":
      if (unexpectedArgument("status", extraPositionals)) return 1;
      return (await import("./status.ts")).cmdStatus(flags);
    case "accounts":
      return (await import("./accounts-cli.ts")).cmdAccounts(extraPositionals, flags);
    case "reclaim":
      return (await import("./reclaim-cli.ts")).cmdReclaim(extraPositionals, flags);
    case "start":
      if (unexpectedArgument("start", extraPositionals)) return 1;
      return (await import("./cli/lifecycle.ts")).cmdStart(flags);
    case "stop":
      if (unexpectedArgument("stop", extraPositionals)) return 1;
      return (await import("./cli/lifecycle.ts")).cmdStop(flags);
    case "restart":
    case "reload":
      if (unexpectedArgument(command, extraPositionals)) return 1;
      return (await import("./cli/lifecycle.ts")).cmdRestart(flags);
    case "uninstall":
      if (unexpectedArgument("uninstall", extraPositionals)) return 1;
      return (await import("./cli/uninstall.ts")).cmdUninstall(flags);
    case "help":
      console.log(HELP);
      return 0;
    default:
      console.error(`unknown command: ${command}\n`);
      console.log(HELP);
      return 1;
  }
}
