/**
 * cli-unknown-flags.test.ts — unknown flags must not reach side effects.
 *
 * `seorak init --dry-run` used to run a real install (uninstall's help teaches
 * `--dry-run`, so the typo/habit is common). `seorak init --worker-uri URL`
 * used to report a successful account-free install while the caller believed
 * they had configured a worker. `start`, `stop`, and the bare session had the
 * same hole: unknown flags were ignored and the command proceeded.
 *
 * Assertions are on SIDE EFFECTS (mocked install/launchctl/session), not on
 * the printed error text. A regression that still mutates the machine must
 * fail even if the message looks right.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as install from "../src/install.ts";
import type * as launchd from "../src/launchd.ts";

const effects = vi.hoisted(() => ({
  installHooks: vi.fn<typeof install.installHooks>(() => ({
    added: [],
    skipped: [],
    removed: [],
    repaired: [],
    settingsPath: "/dev/null",
    backedUp: false,
    failures: [],
  })),
  removeHooks: vi.fn<typeof install.removeHooks>(() => ({
    added: [],
    skipped: [],
    removed: [],
    repaired: [],
    settingsPath: "/dev/null",
    backedUp: false,
    failures: [],
  })),
  spawnSync: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })),
  stopLaunchdService: vi.fn<typeof launchd.stopLaunchdService>(() => ({ stopped: true, attempted: true, error: null })),
}));

vi.mock("../src/install.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/install.ts")>()),
  installHooks: effects.installHooks,
  removeHooks: effects.removeHooks,
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: effects.spawnSync,
}));

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  stopLaunchdService: effects.stopLaunchdService,
}));

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { readAccountProfiles } from "../src/accounts-registry.ts";
import { run } from "../src/cli.ts";
import { ACTIONS_LAUNCHD_LABEL, accountsRegistryPath, LAUNCHD_LABEL } from "../src/paths.ts";

const home = mkdtempSync(join(tmpdir(), "seorak-cli-unknown-flags-home-"));
const realHome = process.env.HOME;
const plistPath = join(
  home,
  "Library",
  "LaunchAgents",
  "app.seorak.collector.plist",
);

/** A plist that would let `seorak start` reach launchctl. Without it, a missing
 *  agent returns 1 for the wrong reason and an unknown-flag regression looks green. */
function plantPlist(): void {
  mkdirSync(dirname(plistPath), { recursive: true });
  writeFileSync(plistPath, "<plist/>\n");
}

afterAll(() => {
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  process.env.HOME = home;
  process.env.SEORAK_SETTINGS = join(home, ".claude", "settings.json");
  delete process.env.SEORAK_CONTROL_DIR; // so that the lifecycle files go to this home
  delete process.env.SEORAK_WORKER_URL;
  delete process.env.SEORAK_INGEST_KEY;
  delete process.env.SEORAK_READ_KEY;
  rmSync(join(home, "Library"), { recursive: true, force: true });
  rmSync(join(home, ".claude"), { recursive: true, force: true });
  rmSync(accountsRegistryPath(), { force: true });
});

function assertNoMutatingEffects(): void {
  expect(effects.installHooks).not.toHaveBeenCalled();
  expect(effects.removeHooks).not.toHaveBeenCalled();
  expect(effects.spawnSync).not.toHaveBeenCalled();
  expect(effects.stopLaunchdService).not.toHaveBeenCalled();
  expect(existsSync(plistPath)).toBe(false);
  expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
  expect(readAccountProfiles()).toEqual([]);
}

describe("unknown flags never reach side effects", () => {
  it.each([
    ["setup", ["setup", "--dry-run"]],
    ["setup", ["setup", "--worker-uri", "https://seorak.invalid"]],
    ["setup", ["setup", "--no-service", "--unknown"]],
    ["init", ["init", "--dry-run"]],
    ["init", ["init", "--worker-uri", "https://seorak.invalid"]],
    ["init", ["init", "--no-service", "--unknown"]],
    ["stop", ["stop", "--dry-run"]],
    ["stop", ["stop", "--unknown"]],
    ["session", ["--dry-run"]],
    ["session", ["--worker-uri", "https://seorak.invalid"]],
    ["session", ["--once", "--unknown"]],
    ["preflight", ["preflight", "--unknown"]],
    ["preflight", ["preflight", "extra-arg"]],
    ["capacity", ["capacity", "--unknown"]],
    ["capacity", ["capacity", "--requested"]],
    ["capacity", ["capacity", "--requested", "0"]],
    ["capacity", ["capacity", "--requested", "33"]],
    ["capacity", ["capacity", "--json", "yes"]],
    ["capacity", ["capacity", "extra-arg"]],
    ["verify", ["verify", "--unknown"]],
    ["verify", ["verify", "--session"]],
    ["verify", ["verify", "extra-arg"]],
    ["scoreboard", ["scoreboard", "--unknown"]],
    ["scoreboard", ["scoreboard", "--days", "14"]],
    ["fleet", ["fleet", "--unknown"]],
    ["fleet", ["fleet", "extra-arg"]],
    ["emit", ["emit", "--unknown"]],
    ["emit", ["emit"]],
    ["emit", ["emit", "--stdin", "--file", "/tmp/x.json"]],
    ["status", ["status", "--unknown"]],
    ["open", ["open", "--unknown"]],
    // An on/off flag leaves the word after it to the command, which does not take one.
    ["session", ["--once", "off"]],
    ["open", ["open", "--print", "off"]],
    ["setup", ["setup", "--no-service", "off"]],
    ["start", ["start", "--foreground", "off"]],
    ["status", ["status", "--json", "off"]],
    ["preflight", ["preflight", "--strict", "off"]],
    ["verify", ["verify", "--strict", "off"]],
    ["scoreboard", ["scoreboard", "--all", "off"]],
    ["fleet", ["fleet", "--watch", "off"]],
    ["emit", ["emit", "--stdin", "off"]],
    ["mcp", ["mcp", "setup", "--rotate", "off"]],
    ["remote", ["remote", "credential", "--rotate", "off"]],
    ["accounts", ["accounts", "discover", "--connect-all", "off"]],
    ["accounts", ["accounts", "connect-all", "--poll", "off"]],
    ["accounts", ["accounts", "add", "--dir", "~/.claude", "--poll", "off"]],
    ["reclaim", ["reclaim", "run", "--dry-run", "off"]],
    ["uninstall", ["uninstall", "--purge", "off"]],
  ])("%s rejects %j before any side effect", async (_label, argv) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await expect(run(argv)).resolves.toBe(1);
      assertNoMutatingEffects();
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }
  });

  it("rejects start --dry-run before launchctl when an agent is installed", async () => {
    if (process.platform !== "darwin") return;
    plantPlist();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(run(["start", "--dry-run"])).resolves.toBe(1);
    expect(effects.spawnSync).not.toHaveBeenCalled();
    expect(effects.installHooks).not.toHaveBeenCalled();
  });

  it("rejects start --foreground --unknown before loading the daemon", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(run(["start", "--foreground", "--unknown"])).resolves.toBe(1);
    assertNoMutatingEffects();
  });

  it("rejects bare --worker-url on init before install (needs a URL)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(run(["init", "--worker-url"])).resolves.toBe(1);
    assertNoMutatingEffects();
  });

  it("rejects extra setup arguments before install", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(run(["setup", "later"])).resolves.toBe(1);
    assertNoMutatingEffects();
  });

  it.each([
    ["start", ["start", "now"]],
    ["status", ["status", "now"]],
    ["accounts list", ["accounts", "list", "now"]],
    ["accounts discover", ["accounts", "discover", "now", "--connect-all"]],
    ["accounts connect-all", ["accounts", "connect-all", "now"]],
    ["accounts add", ["accounts", "add", "Work", "now", "--dir", "~/.claude"]],
    ["accounts add", ["accounts", "add", "now", "--label", "Work", "--dir", "~/.claude"]],
    ["accounts rename", ["accounts", "rename", "Work", "Home", "now"]],
    ["accounts remove", ["accounts", "remove", "Work", "now"]],
    ["accounts poll", ["accounts", "poll", "on", "Work", "now"]],
    ["accounts refresh", ["accounts", "refresh", "Work", "now"]],
  ])("%s refuses a word it does not read, in %j", async (command, argv) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(run(argv)).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith(`✘ unexpected ${command} argument: now`);
    assertNoMutatingEffects();
  });

  it("rejects --no-service with a value before install", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(run(["init", "--no-service=yes"])).resolves.toBe(1);
    assertNoMutatingEffects();
  });

  it("rejects --foreground with a value before start", async () => {
    if (process.platform !== "darwin") return;
    plantPlist();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(run(["start", "--foreground=yes"])).resolves.toBe(1);
    expect(effects.spawnSync).not.toHaveBeenCalled();
  });
});

describe("known flags still reach their handlers", () => {
  it.each(["setup", "init"])(
    "runs %s with --no-service (installHooks fires; launchctl does not)",
    async (command) => {
    const state = mkdtempSync(join(tmpdir(), "seorak-cli-unknown-flags-state-"));
    const previous = process.env.SEORAK_DIR;
    process.env.SEORAK_DIR = state;
    vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Exit code depends on hook verification against a mocked installer; the
      // contract here is that a known flag still reaches installHooks and never
      // launchctl under --no-service.
      await run([command, "--no-service"]);
      expect(error).not.toHaveBeenCalledWith(expect.stringContaining("collector setup failed"));
      expect(effects.installHooks).toHaveBeenCalledTimes(1);
      expect(effects.spawnSync).not.toHaveBeenCalled();
      expect(effects.stopLaunchdService).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.SEORAK_DIR;
      else process.env.SEORAK_DIR = previous;
      rmSync(state, { recursive: true, force: true });
    }
    },
  );

  it("prints the direct-SQLite summary with no flags and touches nothing", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(run([])).resolves.toBe(0);
    expect(log.mock.calls.flat().join("\n")).toContain("http://127.0.0.1:4317/dashboard");
    expect(effects.installHooks).not.toHaveBeenCalled();
  });

  it("prints the one-shot summary for --once and touches nothing", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(run(["--once"])).resolves.toBe(0);
    expect(log.mock.calls.flat().join("\n")).toContain("http://127.0.0.1:4317/dashboard");
    expect(effects.installHooks).not.toHaveBeenCalled();
  });

  it("still stops the service for a plain `seorak stop`", async () => {
    if (process.platform !== "darwin") return;
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(run(["stop"])).resolves.toBe(0);
    expect(effects.stopLaunchdService).toHaveBeenCalledTimes(2);
    expect(effects.stopLaunchdService).toHaveBeenNthCalledWith(1, LAUNCHD_LABEL);
    expect(effects.stopLaunchdService).toHaveBeenNthCalledWith(2, ACTIONS_LAUNCHD_LABEL);
  });

  it("still loads launchctl for a plain `seorak start` when installed", async () => {
    if (process.platform !== "darwin") return;
    plantPlist();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    await run(["start"]);
    expect(effects.spawnSync).toHaveBeenCalled();
    expect(effects.stopLaunchdService).not.toHaveBeenCalled();
  });
});
