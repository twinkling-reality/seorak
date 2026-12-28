/*
 * Lifecycle integration tests for the `app.seorak.actions` LaunchAgent (ADR 011 U7f).
 *
 * Every test runs in a fresh temp sandbox with HOME, SEORAK_DIR, SEORAK_CONTROL_DIR,
 * and SEORAK_SETTINGS inside the sandbox, and a stand-in `launchctl` script first on
 * PATH. Real `/bin/launchctl`, real `~/Library/LaunchAgents`, and real `~/.seorak`
 * are never touched.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli.ts";
import {
  ACTIONS_LAUNCHD_LABEL,
  LAUNCHD_LABEL,
  actionInboxDirectory,
  actionsDirectory,
  actionsLaunchAgentPlistPath,
  actionsLogPath,
  launchAgentPlistPath,
} from "../src/paths.ts";

const runtime = vi.hoisted(() => ({ ensure: vi.fn() }));
vi.mock("../src/runtime-install.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime-install.ts")>()),
  ensureCollectorRuntime: runtime.ensure,
}));

const onDarwin = it.runIf(process.platform === "darwin");

interface LaunchctlCall {
  args: string[];
  stateDirExists: boolean;
  inboxMode: number | null;
}

interface SandboxEnv {
  root: string;
  home: string;
  state: string;
  control: string;
  settings: string;
  binDir: string;
  launchdStateFile: string;
  launchdLogFile: string;
  calls: () => LaunchctlCall[];
  loadedLabels: () => string[];
  setLoaded: (labels: string[]) => void;
  restore: () => void;
}

const FAKE_LAUNCHCTL_BODY = `
import { appendFileSync, existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const stateFile = process.env.FAKE_LAUNCHCTL_STATE;
const logFile = process.env.FAKE_LAUNCHCTL_LOG;
const seorakDir = process.env.SEORAK_DIR;

const readState = () => {
  try { return new Set(JSON.parse(readFileSync(stateFile, "utf8"))); }
  catch { return new Set(); }
};
const writeState = (set) => writeFileSync(stateFile, JSON.stringify([...set].sort()), "utf8");

const inboxPath = seorakDir ? seorakDir + "/actions/inbox" : null;
let inboxMode = null;
if (inboxPath && existsSync(inboxPath)) {
  const st = lstatSync(inboxPath);
  if (st.isDirectory() && !st.isSymbolicLink()) inboxMode = st.mode & 0o777;
}
appendFileSync(logFile, JSON.stringify({
  args,
  stateDirExists: Boolean(seorakDir && existsSync(seorakDir)),
  inboxMode,
}) + "\\n", "utf8");

const labelFromPlist = (path) => {
  try {
    const xml = readFileSync(path, "utf8");
    const m = xml.match(/<key>Label<\\/key>\\s*<string>([^<]+)<\\/string>/);
    return m ? m[1] : null;
  } catch { return null; }
};
const labelFromTarget = (target) => {
  const parts = String(target).split("/");
  return parts[parts.length - 1];
};

const cmd = args[0];
const loaded = readState();

if (cmd === "print" || cmd === "list") {
  const label = cmd === "print" ? labelFromTarget(args[1]) : args[1];
  if (process.env.FAKE_LAUNCHCTL_UNKNOWN === label) {
    process.stderr.write("launchctl permission error\\n");
    process.exit(1);
  }
  if (loaded.has(label)) {
    process.stdout.write(label + " = { state = running; }\\n");
    process.exit(0);
  }
  process.stderr.write('Could not find service "' + label + '" in domain\\n');
  process.exit(113);
}

if (cmd === "load") {
  const plistPath = args[1];
  const label = labelFromPlist(plistPath);
  if (!label) {
    process.stderr.write("cannot read plist\\n");
    process.exit(1);
  }
  if (process.env.FAKE_LAUNCHCTL_FAIL_LOAD_KEEP_LOADED === label) {
    loaded.add(label);
    writeState(loaded);
    process.stderr.write("staged load error with stale job still loaded for " + label + "\\n");
    process.exit(5);
  }
  if (process.env.FAKE_LAUNCHCTL_FAIL_LOAD === label) {
    process.stderr.write("staged load failure for " + label + "\\n");
    process.exit(5);
  }
  if (process.env.FAKE_LAUNCHCTL_SILENT_NOOP_LOAD === label) {
    process.exit(0);
  }
  if (loaded.has(label)) {
    process.stderr.write("Load failed: 5: service already loaded\\n");
    process.exit(5);
  }
  loaded.add(label);
  writeState(loaded);
  process.exit(0);
}

if (cmd === "unload") {
  const label = labelFromPlist(args[1]);
  if (label && loaded.has(label)) {
    loaded.delete(label);
    writeState(loaded);
  }
  process.exit(0);
}

if (cmd === "bootout" || cmd === "remove") {
  const label = cmd === "bootout" ? labelFromTarget(args[1]) : args[1];
  if (process.env.FAKE_LAUNCHCTL_FAIL_BOOTOUT === label) {
    process.stderr.write("staged bootout failure for " + label + "\\n");
    process.exit(1);
  }
  loaded.delete(label);
  writeState(loaded);
  process.exit(0);
}

process.stderr.write("unexpected fake launchctl args: " + args.join(" ") + "\\n");
process.exit(1);
`;

const ENV_KEYS = [
  "HOME",
  "SEORAK_DIR",
  "SEORAK_CONTROL_DIR",
  "SEORAK_SETTINGS",
  "PATH",
  "FAKE_LAUNCHCTL_STATE",
  "FAKE_LAUNCHCTL_LOG",
  "FAKE_LAUNCHCTL_FAIL_LOAD",
  "FAKE_LAUNCHCTL_FAIL_LOAD_KEEP_LOADED",
  "FAKE_LAUNCHCTL_SILENT_NOOP_LOAD",
  "FAKE_LAUNCHCTL_FAIL_BOOTOUT",
  "FAKE_LAUNCHCTL_UNKNOWN",
] as const;

function makeSandbox(): SandboxEnv {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-actions-launchd-")));
  const home = join(root, "home");
  const state = join(home, ".seorak");
  const control = join(root, "control");
  const settings = join(home, ".claude", "settings.json");
  const binDir = join(root, "bin");
  const launchdStateFile = join(root, "launchd-state.json");
  const launchdLogFile = join(root, "launchd-calls.jsonl");
  mkdirSync(home, { recursive: true, mode: 0o755 });
  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  const fakeLaunchctl = join(binDir, "launchctl");
  writeFileSync(fakeLaunchctl, `#!${process.execPath}\n${FAKE_LAUNCHCTL_BODY}`, { mode: 0o755 });
  chmodSync(fakeLaunchctl, 0o755);

  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.SEORAK_DIR = state;
  process.env.SEORAK_CONTROL_DIR = control;
  process.env.SEORAK_SETTINGS = settings;
  process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
  process.env.FAKE_LAUNCHCTL_STATE = launchdStateFile;
  process.env.FAKE_LAUNCHCTL_LOG = launchdLogFile;
  delete process.env.FAKE_LAUNCHCTL_FAIL_LOAD;
  delete process.env.FAKE_LAUNCHCTL_FAIL_LOAD_KEEP_LOADED;
  delete process.env.FAKE_LAUNCHCTL_SILENT_NOOP_LOAD;
  delete process.env.FAKE_LAUNCHCTL_FAIL_BOOTOUT;
  delete process.env.FAKE_LAUNCHCTL_UNKNOWN;

  return {
    root,
    home,
    state,
    control,
    settings,
    binDir,
    launchdStateFile,
    launchdLogFile,
    calls: () =>
      existsSync(launchdLogFile)
        ? readFileSync(launchdLogFile, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as LaunchctlCall)
        : [],
    loadedLabels: () =>
      existsSync(launchdStateFile) ? (JSON.parse(readFileSync(launchdStateFile, "utf8")) as string[]) : [],
    setLoaded: (labels: string[]) => writeFileSync(launchdStateFile, JSON.stringify([...labels].sort()), "utf8"),
    restore: () => {
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

let sb: SandboxEnv;

beforeEach(() => {
  sb = makeSandbox();
  runtime.ensure.mockImplementation((stateDir: string) => ({
    version: "0.3.0",
    prefix: stateDir,
    packageRoot: new URL("..", import.meta.url).pathname,
    binDir: new URL("../bin", import.meta.url).pathname,
    installed: false,
    origin: "source",
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  runtime.ensure.mockReset();
  sb.restore();
});

describe("app.seorak.actions LaunchAgent lifecycle (stand-in launchctl only)", () => {
  onDarwin("seorak setup prepares 0700 actions/inbox BEFORE loading app.seorak.actions.plist", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(run(["setup"])).resolves.toBe(0);
    expect(error).not.toHaveBeenCalled();

    const collectorPlist = launchAgentPlistPath();
    const actionsPlist = actionsLaunchAgentPlistPath();
    expect(existsSync(collectorPlist)).toBe(true);
    expect(existsSync(actionsPlist)).toBe(true);
    expect(sb.loadedLabels()).toEqual([ACTIONS_LAUNCHD_LABEL, LAUNCHD_LABEL]);

    const xml = readFileSync(actionsPlist, "utf8");
    expect(xml).toContain(`<string>${ACTIONS_LAUNCHD_LABEL}</string>`);
    expect(xml).toContain("<string>reclaim</string>\n\t\t<string>run</string>");
    expect(xml).toContain(`<key>WatchPaths</key>\n\t<array>\n\t\t<string>${actionInboxDirectory(sb.state)}</string>`);
    expect(xml).toContain(`<key>SEORAK_DIR</key>\n\t\t<string>${sb.state}</string>`);
    expect(xml).toContain(`<key>StandardOutPath</key>\n\t<string>${actionsLogPath(sb.state)}</string>`);
    expect(xml).not.toContain("KeepAlive");
    expect(xml).not.toContain("RunAtLoad");
    expect(xml).not.toContain("SEORAK_WORKER_URL");

    // WatchPaths target existed as 0700 BEFORE launchctl load ran.
    const actionsLoadCall = sb.calls().find((call) => call.args[0] === "load" && call.args[1] === actionsPlist);
    expect(actionsLoadCall).toBeDefined();
    expect(actionsLoadCall!.inboxMode).toBe(0o700);
    expect(statSync(actionsDirectory(sb.state)).mode & 0o777).toBe(0o700);
    expect(statSync(actionInboxDirectory(sb.state)).mode & 0o777).toBe(0o700);
    expect(log.mock.calls.flat().join("\n")).toContain(`actions runner loaded (${ACTIONS_LAUNCHD_LABEL})`);
  });

  onDarwin("seorak setup refuses when actions/inbox is a symlink and does not load app.seorak.actions", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const elsewhere = join(sb.root, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o755 });
    mkdirSync(actionsDirectory(sb.state), { recursive: true, mode: 0o700 });
    symlinkSync(elsewhere, actionInboxDirectory(sb.state));

    await expect(run(["setup"])).resolves.toBe(1);
    expect(existsSync(actionsLaunchAgentPlistPath())).toBe(false);
    expect(sb.loadedLabels()).toEqual([LAUNCHD_LABEL]);
    expect(statSync(elsewhere).mode & 0o777).toBe(0o755);
    expect(log.mock.calls.flat().join("\n")).toContain("action inbox could not be prepared");
  });

  onDarwin("seorak setup --no-service writes neither plist and never calls launchctl", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(run(["setup", "--no-service"])).resolves.toBe(0);
    expect(existsSync(launchAgentPlistPath())).toBe(false);
    expect(existsSync(actionsLaunchAgentPlistPath())).toBe(false);
    expect(sb.calls()).toEqual([]);
  });

  onDarwin("seorak setup exits 1 when app.seorak.actions fails to load", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    process.env.FAKE_LAUNCHCTL_FAIL_LOAD = ACTIONS_LAUNCHD_LABEL;
    await expect(run(["setup"])).resolves.toBe(1);
    expect(sb.loadedLabels()).toEqual([LAUNCHD_LABEL]);
  });

  onDarwin("seorak stop boots out both agents and seorak start reloads both when plists exist", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run(["setup"])).resolves.toBe(0);

    log.mockClear();
    await expect(run(["stop"])).resolves.toBe(0);
    expect(sb.loadedLabels()).toEqual([]);
    expect(log.mock.calls.flat().join("\n")).toContain(`stopped (${LAUNCHD_LABEL})`);
    expect(log.mock.calls.flat().join("\n")).toContain(`stopped (${ACTIONS_LAUNCHD_LABEL})`);

    // Stopping again when neither is loaded exits 1.
    error.mockClear();
    await expect(run(["stop"])).resolves.toBe(1);
    expect(error.mock.calls.flat().join("\n")).toContain("service is not loaded");

    // Starting reloads both when both plists exist.
    log.mockClear();
    await expect(run(["start"])).resolves.toBe(0);
    expect(sb.loadedLabels()).toEqual([ACTIONS_LAUNCHD_LABEL, LAUNCHD_LABEL]);
    expect(log.mock.calls.flat().join("\n")).toContain(`started (${LAUNCHD_LABEL})`);
    expect(log.mock.calls.flat().join("\n")).toContain(`started (${ACTIONS_LAUNCHD_LABEL})`);

    // Stopping when only app.seorak.actions is loaded succeeds and boots it out.
    sb.setLoaded([ACTIONS_LAUNCHD_LABEL]);
    log.mockClear();
    await expect(run(["stop"])).resolves.toBe(0);
    expect(sb.loadedLabels()).toEqual([]);
    expect(log.mock.calls.flat().join("\n")).toContain(`stopped (${ACTIONS_LAUNCHD_LABEL})`);
  });

  onDarwin("seorak start never creates a missing app.seorak.actions.plist (O1)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(run(["setup"])).resolves.toBe(0);
    await expect(run(["stop"])).resolves.toBe(0);
    rmSync(actionsLaunchAgentPlistPath(), { force: true });

    await expect(run(["start"])).resolves.toBe(0);
    expect(existsSync(actionsLaunchAgentPlistPath())).toBe(false);
    expect(sb.loadedLabels()).toEqual([LAUNCHD_LABEL]);
  });

  onDarwin("seorak uninstall boots out and removes both plists, and keeps plist if bootout fails", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run(["setup"])).resolves.toBe(0);

    // Bootout failure for actions keeps its plist and fails uninstall.
    process.env.FAKE_LAUNCHCTL_FAIL_BOOTOUT = ACTIONS_LAUNCHD_LABEL;
    await expect(run(["uninstall"])).resolves.toBe(1);
    expect(existsSync(actionsLaunchAgentPlistPath())).toBe(true);
    expect(error.mock.calls.flat().join("\n")).toContain(ACTIONS_LAUNCHD_LABEL);

    // Clear fault: uninstall succeeds cleanly and removes actions plist too.
    delete process.env.FAKE_LAUNCHCTL_FAIL_BOOTOUT;
    await expect(run(["uninstall"])).resolves.toBe(0);
    expect(sb.loadedLabels()).toEqual([]);
    expect(existsSync(launchAgentPlistPath())).toBe(false);
    expect(existsSync(actionsLaunchAgentPlistPath())).toBe(false);
  });

  onDarwin("seorak uninstall --dry-run inspects both agents without mutating state and fails on unknown", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run(["setup"])).resolves.toBe(0);

    log.mockClear();
    await expect(run(["uninstall", "--dry-run"])).resolves.toBe(0);
    const out = log.mock.calls.flat().join("\n");
    expect(out).toContain(`would stop ${LAUNCHD_LABEL}`);
    expect(out).toContain(`would stop ${ACTIONS_LAUNCHD_LABEL}`);
    expect(out).toContain(`would remove LaunchAgent ${actionsLaunchAgentPlistPath()}`);
    expect(sb.loadedLabels()).toEqual([ACTIONS_LAUNCHD_LABEL, LAUNCHD_LABEL]);
    expect(existsSync(actionsLaunchAgentPlistPath())).toBe(true);

    process.env.FAKE_LAUNCHCTL_UNKNOWN = ACTIONS_LAUNCHD_LABEL;
    error.mockClear();
    await expect(run(["uninstall", "--dry-run"])).resolves.toBe(1);
    expect(error.mock.calls.flat().join("\n")).toContain(ACTIONS_LAUNCHD_LABEL);
  });

  onDarwin("seorak uninstall --purge boots out app.seorak.actions BEFORE removing stateDir", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(run(["setup"])).resolves.toBe(0);

    await expect(run(["uninstall", "--purge"])).resolves.toBe(0);
    expect(sb.loadedLabels()).toEqual([]);
    expect(existsSync(actionsLaunchAgentPlistPath())).toBe(false);
    expect(existsSync(sb.state)).toBe(false);
    const bootoutCall = sb.calls().find((call) => call.args[0] === "bootout" && call.args[1]?.endsWith(`/${ACTIONS_LAUNCHD_LABEL}`));
    expect(bootoutCall).toBeDefined();
    expect(bootoutCall!.stateDirExists).toBe(true);
  });

  onDarwin("seorak status reports app.seorak.actions read-only without creating folders or plists (O1)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(run(["status"])).resolves.toBe(1); // unconfigured hooks/service
    expect(existsSync(actionsLaunchAgentPlistPath())).toBe(false);
    expect(existsSync(actionsDirectory(sb.state))).toBe(false);
    expect(existsSync(actionInboxDirectory(sb.state))).toBe(false);
    const actionsCalls = sb.calls().filter((call) => call.args.some((arg) => arg.includes(ACTIONS_LAUNCHD_LABEL)));
    expect(actionsCalls.every((call) => call.args[0] === "print" || call.args[0] === "list")).toBe(true);
    expect(log.mock.calls.flat().join("\n")).toContain("• actions: not installed.");
    expect(lstatSync(sb.home).isDirectory()).toBe(true);
  });

  onDarwin("seorak start loads app.seorak.actions when collector is already loaded and is idempotent when both are loaded (B1, A9, A10)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run(["setup"])).resolves.toBe(0);

    // Collector loaded, actions installed-not-loaded: seorak status's own recovery command must load actions.
    sb.setLoaded([LAUNCHD_LABEL]);
    log.mockClear();
    error.mockClear();
    await expect(run(["start"])).resolves.toBe(0);
    expect(error).not.toHaveBeenCalled();
    expect(sb.loadedLabels()).toEqual([ACTIONS_LAUNCHD_LABEL, LAUNCHD_LABEL]);
    const out = log.mock.calls.flat().join("\n");
    expect(out).toContain(`started (${LAUNCHD_LABEL})`);
    expect(out).toContain(`started (${ACTIONS_LAUNCHD_LABEL})`);

    // Repeating seorak start when both are already loaded stays idempotent (no launchctl load on either).
    const callsBefore = sb.calls().length;
    log.mockClear();
    error.mockClear();
    await expect(run(["start"])).resolves.toBe(0);
    expect(error).not.toHaveBeenCalled();
    expect(sb.loadedLabels()).toEqual([ACTIONS_LAUNCHD_LABEL, LAUNCHD_LABEL]);
    const loadCalls = sb.calls().slice(callsBefore).filter((call) => call.args[0] === "load");
    expect(loadCalls).toEqual([]);

    // Failed load of app.seorak.actions fails seorak start with exit 1 (kills A10).
    sb.setLoaded([LAUNCHD_LABEL]);
    process.env.FAKE_LAUNCHCTL_FAIL_LOAD = ACTIONS_LAUNCHD_LABEL;
    error.mockClear();
    await expect(run(["start"])).resolves.toBe(1);
    expect(error.mock.calls.flat().join("\n")).toContain(ACTIONS_LAUNCHD_LABEL);
    delete process.env.FAKE_LAUNCHCTL_FAIL_LOAD;
  });

  onDarwin("seorak stop fails exit 1 when app.seorak.actions bootout fails (A12)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run(["setup"])).resolves.toBe(0);

    process.env.FAKE_LAUNCHCTL_FAIL_BOOTOUT = ACTIONS_LAUNCHD_LABEL;
    await expect(run(["stop"])).resolves.toBe(1);
    expect(error.mock.calls.flat().join("\n")).toContain(ACTIONS_LAUNCHD_LABEL);
    delete process.env.FAKE_LAUNCHCTL_FAIL_BOOTOUT;
  });

  onDarwin("seorak setup reloads cleanly on re-run and fails when actions load exits non-zero or leaves service unloaded (A6, A7, A8)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(run(["setup"])).resolves.toBe(0);

    // Re-running setup while both are loaded must unload before load (kills A6).
    const callsBefore = sb.calls().length;
    await expect(run(["setup"])).resolves.toBe(0);
    const actionsPlist = actionsLaunchAgentPlistPath();
    const rerunCalls = sb.calls().slice(callsBefore).filter((call) => call.args[1] === actionsPlist);
    expect(rerunCalls.map((call) => call.args[0])).toEqual(["unload", "load"]);

    // Non-zero load exit even while service stays reported loaded must fail setup (kills A7).
    process.env.FAKE_LAUNCHCTL_FAIL_LOAD_KEEP_LOADED = ACTIONS_LAUNCHD_LABEL;
    log.mockClear();
    await expect(run(["setup"])).resolves.toBe(1);
    expect(log.mock.calls.flat().join("\n")).toContain("actions runner failed to load");
    delete process.env.FAKE_LAUNCHCTL_FAIL_LOAD_KEEP_LOADED;

    // Zero load exit when service is NOT actually loaded must fail setup (kills A8).
    process.env.FAKE_LAUNCHCTL_SILENT_NOOP_LOAD = ACTIONS_LAUNCHD_LABEL;
    log.mockClear();
    await expect(run(["setup"])).resolves.toBe(1);
    expect(log.mock.calls.flat().join("\n")).toContain("actions runner failed to load");
    delete process.env.FAKE_LAUNCHCTL_SILENT_NOOP_LOAD;
  });

  onDarwin("seorak status queries app.seorak.actions independently of app.seorak.collector (A15)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(run(["setup"])).resolves.toBe(0);

    // Collector loaded, actions installed-not-loaded: must NOT report actions loaded (kills A15).
    sb.setLoaded([LAUNCHD_LABEL]);
    log.mockClear();
    await run(["status"]);
    const unloadedOut = log.mock.calls.flat().join("\n");
    expect(unloadedOut).toContain(`✓ service: launchd loaded (${LAUNCHD_LABEL})`);
    expect(unloadedOut).toContain("• actions: installed but not loaded.");
    expect(unloadedOut).not.toContain(`✓ actions: launchd loaded (${ACTIONS_LAUNCHD_LABEL})`);

    // Both loaded: reports actions loaded.
    sb.setLoaded([ACTIONS_LAUNCHD_LABEL, LAUNCHD_LABEL]);
    log.mockClear();
    await run(["status"]);
    const loadedOut = log.mock.calls.flat().join("\n");
    expect(loadedOut).toContain(`✓ actions: launchd loaded (${ACTIONS_LAUNCHD_LABEL})`);
  });

  onDarwin("seorak setup refuses symlinked actions plist, symlinked runner.log, and symlinked LaunchAgents dir (S1)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const launchAgentsDir = join(sb.home, "Library", "LaunchAgents");
    mkdirSync(launchAgentsDir, { recursive: true, mode: 0o755 });

    // Case 1: app.seorak.actions.plist is a symlink -> target must NOT be clobbered.
    const victimPlist = join(sb.root, "victim-plist.txt");
    writeFileSync(victimPlist, "DO_NOT_OVERWRITE\n", "utf8");
    symlinkSync(victimPlist, actionsLaunchAgentPlistPath());
    await expect(run(["setup"])).resolves.toBe(1);
    expect(readFileSync(victimPlist, "utf8")).toBe("DO_NOT_OVERWRITE\n");
    expect(sb.loadedLabels()).toEqual([LAUNCHD_LABEL]);
    rmSync(actionsLaunchAgentPlistPath(), { force: true });

    // Case 2: actions/runner.log is a symlink -> plist not written, actions not loaded.
    const victimLog = join(sb.root, "victim-log.txt");
    writeFileSync(victimLog, "LOG_DO_NOT_TOUCH\n", "utf8");
    mkdirSync(actionsDirectory(sb.state), { recursive: true, mode: 0o777 });
    symlinkSync(victimLog, actionsLogPath(sb.state));
    log.mockClear();
    await expect(run(["setup"])).resolves.toBe(1);
    expect(existsSync(actionsLaunchAgentPlistPath())).toBe(false);
    expect(sb.loadedLabels()).toEqual([LAUNCHD_LABEL]);
    rmSync(actionsLogPath(sb.state), { force: true });

    // Case 3: actions/runner.log is a directory (non-regular file) -> refused.
    mkdirSync(actionsLogPath(sb.state), { mode: 0o700 });
    await expect(run(["setup"])).resolves.toBe(1);
    expect(existsSync(actionsLaunchAgentPlistPath())).toBe(false);
    expect(sb.loadedLabels()).toEqual([LAUNCHD_LABEL]);
    rmSync(actionsLogPath(sb.state), { recursive: true, force: true });

    // Case 4: ~/Library/LaunchAgents is a symlink -> actions plist not written or loaded.
    const fakeLaunchAgents = join(sb.root, "fake-launch-agents");
    mkdirSync(fakeLaunchAgents, { mode: 0o755 });
    rmSync(launchAgentsDir, { recursive: true, force: true });
    symlinkSync(fakeLaunchAgents, launchAgentsDir);
    await expect(run(["setup"])).resolves.toBe(1);
    expect(existsSync(join(fakeLaunchAgents, `${ACTIONS_LAUNCHD_LABEL}.plist`))).toBe(false);
    expect(sb.loadedLabels()).toEqual([LAUNCHD_LABEL]);
  });
});
