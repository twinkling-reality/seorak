/**
 * uninstall-purge.test.ts: the whole `seorak uninstall --purge` command against
 * a hook that is on its way out, one that stays, and a lease that names nobody.
 *
 * launchd is replaced and HOME is a sandbox, so the command cannot stop a
 * service or edit a settings file of the machine that runs this.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cmdUninstall } from "../src/cli/uninstall.ts";
import {
  acquireDaemonLease,
  acquireHookCaptureLease,
  activateCollectorState,
  claimCollectorState,
  collectorCaptureState,
  resolveCollectorLifecyclePaths,
  type CollectorLifecyclePaths,
} from "../src/collector-lifecycle.ts";

const filesystem = vi.hoisted(() => ({
  beforeLeaseLook: undefined as (() => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (path: string) => {
      if (path.endsWith(".hooks")) filesystem.beforeLeaseLook?.();
      return actual.existsSync(path);
    },
  };
});

const service = vi.hoisted(() => ({ state: "absent" as "absent" | "loaded", pid: undefined as number | null | undefined }));

vi.mock("../src/launchd.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/launchd.ts")>()),
  inspectLaunchdService: () => ({ state: service.state, pid: service.pid }),
  stopLaunchdService: () => ({ stopped: true, attempted: false }),
}));

let root: string;
let paths: CollectorLifecyclePaths;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seorak-uninstall-purge-"));
  vi.stubEnv("HOME", join(root, "home"));
  vi.stubEnv("SEORAK_SETTINGS", undefined);
  vi.stubEnv("SEORAK_DIR", join(root, "state"));
  vi.stubEnv("SEORAK_CONTROL_DIR", join(root, "control"));
  mkdirSync(join(root, "home"));
  // A worker thread would keep the real home directory, and the command would
  // then edit the hook settings in it.
  expect(homedir()).toBe(join(root, "home"));
  paths = resolveCollectorLifecyclePaths(join(root, "state"));
  claimCollectorState(paths);
  activateCollectorState(paths);
});

afterEach(() => {
  filesystem.beforeLeaseLook = undefined;
  service.state = "absent";
  service.pid = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** Run the command and collect what it tells the developer. */
async function runPurge(flags: { "dry-run"?: boolean } = {}): Promise<{
  code: number;
  printed: string[];
  errors: string[];
}> {
  const printed: string[] = [];
  const errors: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => void printed.push(line));
  vi.spyOn(console, "error").mockImplementation((line: string) => void errors.push(line));
  return { code: await cmdUninstall({ purge: true, ...flags }), printed, errors };
}

function expectPurged({ code, printed, errors }: Awaited<ReturnType<typeof runPurge>>): void {
  expect(errors).toEqual([]);
  expect(code).toBe(0);
  expect(printed).toContain(`✓ permanently purged collector data at ${paths.stateDir}`);
  expect(existsSync(paths.stateDir)).toBe(false);
}

function expectRefused(
  { code, printed, errors }: Awaited<ReturnType<typeof runPurge>>,
  reason: string,
): void {
  expect(errors).toEqual([
    reason,
    "• hooks record nothing until the purge is finished. Run `seorak uninstall --purge` again.",
  ]);
  expect(code).toBe(1);
  expect(printed.join("\n")).not.toContain("purged");
  expect(existsSync(paths.stateDir)).toBe(true);
}

describe("seorak uninstall --purge", () => {
  it.each([1, 2, 3])("finishes when a withdrawing hook shows its lease at look %i", async (look) => {
    let looks = 0;
    filesystem.beforeLeaseLook = () => {
      if (++looks !== look) return;
      const lease = join(paths.hookLeases, "withdrawing.json");
      mkdirSync(paths.hookLeases, { recursive: true });
      writeFileSync(lease, JSON.stringify({ pid: process.pid, token: "withdrawing" }));
      setTimeout(() => rmSync(lease, { force: true }), 10);
    };

    expectPurged(await runPurge());
    expect(looks).toBeGreaterThanOrEqual(look);
  });

  it.each([
    { what: "a hook", lease: () => join(paths.hookLeases, "killed.json") },
    { what: "a daemon", lease: () => paths.daemonOwner },
    { what: "a lifecycle command", lease: () => paths.lock },
  ])("does not wait for a process that has the id of $what killed an hour ago", async ({ lease: at }) => {
    const stranger = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      await once(stranger, "spawn");
      const lease = at();
      mkdirSync(dirname(lease), { recursive: true });
      writeFileSync(lease, JSON.stringify({ pid: stranger.pid, token: "killed" }));
      const anHourAgo = new Date(Date.now() - 3_600_000);
      utimesSync(lease, anHourAgo, anHourAgo);

      expect(await runPurge({ "dry-run": true })).toMatchObject({ code: 0, errors: [] });
      expectPurged(await runPurge());
    } finally {
      stranger.kill("SIGKILL");
    }
  });

  it.each([
    ["the daemon", () => paths.daemonOwner],
    ["a hook", () => join(paths.hookLeases, "unknown.json")],
  ])("refuses, as a dry run does, before capture ends when the lease of %s names no process", async (_who, lease) => {
    const file = lease();
    mkdirSync(paths.hookLeases);
    writeFileSync(file, "{}\n");

    for (const flags of [{ "dry-run": true }, {}]) {
      const { code, errors } = await runPurge(flags);
      expect(code).toBe(1);
      expect(errors[0]).toBe(`✘ ${file} does not name the process that holds it, so whether one is still at work cannot be known.`);
      expect(errors[1]).toContain("Quit your agents, stop the daemon and remove that file, then run `seorak uninstall --purge");
    }
    expect(collectorCaptureState(paths.stateDir)).toBe("active");

    rmSync(file);
    expectPurged(await runPurge());
  });

  it("gives up on a hook that is still capturing at the deadline, and finishes on a retry", async () => {
    const releaseHook = await acquireHookCaptureLease(paths);
    // The first look at the leases takes longer than the whole wait.
    vi.useFakeTimers({ toFake: ["performance"] });
    filesystem.beforeLeaseLook = () => vi.advanceTimersByTime(60_000);

    expectRefused(
      await runPurge(),
      "✘ an active collector hook did not finish before the purge deadline.",
    );

    releaseHook!();
    expectPurged(await runPurge());
  });
});

it("says that nothing was there, with and without --dry-run, and names what a dry run stands for", async () => {
  expect((await runPurge({ "dry-run": true })).printed[0]).toBe("seorak uninstall --purge --dry-run\n");
  expectPurged(await runPurge());
  const planned = await runPurge({ "dry-run": true });
  const again = await runPurge();
  for (const { code, printed, errors } of [planned, again]) {
    expect([code, errors]).toEqual([0, []]);
    expect(printed).toContain(`• no collector data at ${paths.stateDir}`);
    expect(printed.join("\n")).not.toContain("permanently purge");
  }
});

describe("a wait of seorak uninstall --purge", () => {
  /** Somebody sets the clock back a day while this process runs on for a minute. */
  const clockSetBack = () => {
    vi.setSystemTime(Date.now() - 86_400_000);
    vi.advanceTimersByTime(60_000);
  };

  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date", "performance"] }));

  it("ends for a hook when the clock is set back", async () => {
    const releaseHook = await acquireHookCaptureLease(paths);
    let looks = 0;
    filesystem.beforeLeaseLook = () => {
      if (++looks === 2) clockSetBack(); // The first is before the wait.
      // A wait that would go on for a day ends here instead of with the test.
      if (looks === 50) releaseHook!();
    };
    expect((await runPurge()).code).toBe(1);
  });

  it("ends for a daemon when the clock is set back", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    service.state = "loaded";
    acquireDaemonLease(paths);
    setTimeout(clockSetBack, 100);
    const purge = runPurge();
    const ended = await Promise.race([purge.then(({ code }) => code), delay(2_000, "still waits")]);
    // Lets a wait that did not end finish now, not after the test.
    rmSync(paths.daemonOwner, { force: true });
    await purge;
    expect(ended).toBe(1);
  });
});

describe("seorak uninstall --purge --dry-run with a daemon at work", () => {
  const plan = () => `would permanently purge collector data at ${paths.stateDir}`;

  it("passes when the service is loaded, because the purge stops it", async () => {
    service.state = "loaded";
    const release = acquireDaemonLease(paths);
    const { code, printed, errors } = await runPurge({ "dry-run": true });
    release();
    expect(errors).toEqual([]);
    expect(code).toBe(0);
    expect(printed.slice(printed.indexOf(plan()))).toEqual([
      plan(),
      "would wait for the collector daemon to stop",
    ]);
  });

  it.each([1, null])("refuses, as the purge does, when the daemon is not the one of the loaded service (%s)", async (pid) => {
    Object.assign(service, { state: "loaded", pid });
    const release = acquireDaemonLease(paths);
    const planned = await runPurge({ "dry-run": true });
    const real = await runPurge();
    release();
    for (const { code, errors } of [planned, real]) {
      expect(code).toBe(1);
      expect(errors[0]).toContain("✘ a foreground collector daemon is still running");
    }
    expect(collectorCaptureState(paths.stateDir)).toBe("active");
  });

  it("refuses when no service is loaded, because nothing would stop that daemon", async () => {
    const release = acquireDaemonLease(paths);
    const { code, errors } = await runPurge({ "dry-run": true });
    release();
    expect(errors).toEqual([
      "✘ a foreground collector daemon is still running; stop it before purging.",
    ]);
    expect(code).toBe(1);
  });
});

it("says which folder to delete by hand when one was made after a purge without data began", async () => {
  const said: string[] = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation((line) => void said.push(String(line)));
  rmSync(paths.stateDir, { recursive: true });
  filesystem.beforeLeaseLook = () => {
    if (collectorCaptureState(paths.stateDir) === "purging") mkdirSync(paths.stateDir, { recursive: true });
  };
  // The second run meets a custom folder that names no owner.
  for (let time = 0; time < 2; time += 1) {
    said.length = 0;
    expect(await cmdUninstall({ purge: true })).toBe(1);
    expect(said.join("\n")).toContain(`${paths.stateDir} was made since`);
    expect(said.join("\n")).toContain("delete it by hand");
    expect(existsSync(paths.stateDir)).toBe(true);
  }
  filesystem.beforeLeaseLook = undefined;
  rmSync(paths.stateDir, { recursive: true });
  expect(await cmdUninstall({ purge: true })).toBe(0);
});
