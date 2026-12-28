/**
 * lease-owner.test.ts: whose lease it is when its process id is in use again.
 *
 * A killed hook or daemon leaves a lease that names a process id, and the system gives that
 * id to somebody else later. A purge must not wait for that stranger, and must never take a
 * living owner for one: what cannot be known stays "live".
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli.ts";
import {
  acquireCollectorLifecycleLock,
  acquireDaemonLease,
  daemonLeaseStatus,
  hookCaptureLeaseStatus,
  resolveCollectorLifecyclePaths,
  type CollectorLifecyclePaths,
} from "../src/collector-lifecycle.ts";
import { heartbeatPath } from "../src/paths.ts";
import { pidReuseReader, type PsAncestorRow } from "../src/session-pid.ts";
import { freePort } from "./support/free-port.ts";

const HOUR = 3_600_000;

let root: string;
let paths: CollectorLifecyclePaths;
let stranger: ChildProcess;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "seorak-lease-owner-"));
  paths = resolveCollectorLifecyclePaths(join(root, "state"), { controlDir: join(root, "control") });
  mkdirSync(paths.stateDir, { recursive: true });
  stranger = spawn("sleep", ["60"], { stdio: "ignore" });
  await once(stranger, "spawn");
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  stranger.kill("SIGKILL");
  if (stranger.exitCode === null && stranger.signalCode === null) await once(stranger, "exit");
  rmSync(root, { recursive: true, force: true });
});

/** A file that names `pid` as its owner, last written `ageMs` ago. */
function leaseOf(path: string, pid: number, ageMs: number): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify({ pid, token: "owner", claimVersion: 1 }));
  lastSign(path, ageMs);
}

function lastSign(path: string, ageMs: number): void {
  if (!existsSync(path)) writeFileSync(path, "");
  utimesSync(path, new Date(Date.now() - ageMs), new Date(Date.now() - ageMs));
}

const asked = () => ({ pidWasReused: pidReuseReader() });

describe("pidReuseReader", () => {
  const row = (pid: number, elapsedSeconds: number): PsAncestorRow => ({ pid, ppid: 1, elapsedSeconds, args: "x" });
  // Far above any id this machine gives out, so that nothing but `ask` can know it.
  const PID = 2 ** 30;

  it.each([
    { what: "before the moment", elapsed: 3_600, after: false },
    { what: "within the fifteen seconds that the clocks may differ", elapsed: 50, after: false },
    { what: "long after the moment", elapsed: 10, after: true },
  ])("says $after for a process that started $what", ({ elapsed, after }) => {
    const wasReused = pidReuseReader((pid) => row(pid, elapsed));
    expect(wasReused(PID, Date.now() - 60_000)).toBe(after);
  });

  it("does not know when ps gives no answer, and asks again a second later, not for each pid", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const ask = vi.fn<(pid: number) => PsAncestorRow | null>(() => null);
    const wasReused = pidReuseReader(ask);
    expect(wasReused(PID, 0)).toBe(false);
    ask.mockImplementation((pid) => row(pid, 10));
    // A ps that hangs costs half a second, and fifty dead hooks must not cost fifty of those.
    expect(wasReused(PID + 1, 0)).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(wasReused(PID, 0)).toBe(true);
    expect(wasReused(PID, 0)).toBe(true);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("does not know when ps answers about another process", () => {
    expect(pidReuseReader((pid) => row(pid + 1, 10))(PID, 0)).toBe(false);
  });

  it("knows its own start without ps", () => {
    const ask = vi.fn(() => null);
    const wasReused = pidReuseReader(ask);
    expect(wasReused(process.pid, Date.now() - HOUR)).toBe(true);
    expect(wasReused(process.pid, Date.now())).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });

  it("does not take a process for younger when the clock is put forward while it asks", () => {
    const writtenAtMs = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + HOUR });
    expect(pidReuseReader((pid) => row(pid, 1))(PID, writtenAtMs)).toBe(false);
  });

  it.runIf(process.platform === "linux")("knows that a thread's number names no process", () => {
    // Node has several threads besides the first, and each has a number of its own.
    const thread = readdirSync("/proc/self/task").map(Number).find((id) => id !== process.pid)!;
    process.kill(thread, 0); // it answers like a process
    const ask = vi.fn(() => null);
    expect(pidReuseReader(ask)(thread, Date.now())).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });
});

describe("a lease whose process id is in use again", () => {
  it("clears a hook's, unless nobody asked who has the id now", () => {
    const lease = join(paths.hookLeases, "dead.json");
    leaseOf(lease, stranger.pid!, HOUR);
    expect(hookCaptureLeaseStatus(paths)).toBe("live");
    expect(hookCaptureLeaseStatus(paths, asked())).toBe("clear");
    expect(existsSync(lease)).toBe(false);
  });

  it("keeps a hook's that was written while its process ran", () => {
    leaseOf(join(paths.hookLeases, "alive.json"), stranger.pid!, 0);
    expect(hookCaptureLeaseStatus(paths, asked())).toBe("live");
  });

  it("keeps the leases of living owners when the clock was put forward after they were written", async () => {
    // Linux counts a start back from the present, so it moves with the clock and a file's time
    // does not. An owner is always a Node process, and one that waits like a login is there.
    const owner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
    try {
      await once(owner, "spawn");
      const lease = join(paths.hookLeases, "alive.json");
      for (const path of [lease, paths.lock, paths.daemonOwner]) leaseOf(path, owner.pid!, HOUR);
      expect(hookCaptureLeaseStatus(paths, asked())).toBe("live");
      expect(() => acquireCollectorLifecycleLock(paths, asked())).toThrow("already running");
      expect(daemonLeaseStatus(paths, asked())).toBe("live");
      expect(existsSync(lease)).toBe(true);
    } finally {
      owner.kill("SIGKILL");
      if (owner.exitCode === null && owner.signalCode === null) await once(owner, "exit");
    }
  });

  it("reads all of a long command line, whatever width the terminal has", async () => {
    // `ps` obeys COLUMNS into a pipe too, and would cut the line before the word that tells.
    vi.stubEnv("COLUMNS", "80");
    const long = mkdtempSync(join(tmpdir(), "x".repeat(100)));
    const program = join(long, "node");
    symlinkSync(process.execPath, program);
    const owner = spawn(program, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
    try {
      await once(owner, "spawn");
      leaseOf(join(paths.hookLeases, "alive.json"), owner.pid!, HOUR);
      expect(hookCaptureLeaseStatus(paths, asked())).toBe("live");
    } finally {
      owner.kill("SIGKILL");
      if (owner.exitCode === null && owner.signalCode === null) await once(owner, "exit");
      rmSync(long, { recursive: true, force: true });
    }
  });

  it("lets a new daemon start, and the next lifecycle command take the lock", () => {
    leaseOf(paths.daemonOwner, stranger.pid!, HOUR);
    expect(() => acquireDaemonLease(paths)).toThrow("already running");
    expect(daemonLeaseStatus(paths, asked())).toBe("stale");
    acquireDaemonLease(paths, asked())();
    expect(daemonLeaseStatus(paths)).toBe("absent");

    leaseOf(paths.lock, stranger.pid!, HOUR);
    expect(() => acquireCollectorLifecycleLock(paths)).toThrow("already running");
    acquireCollectorLifecycleLock(paths, asked())();
    expect(existsSync(paths.lock)).toBe(false);
  });

  it.each(["login", "setup"])("lets seorak %s take the lock", async (command) => {
    // A folder with somebody else's file in it: both commands refuse that right after the lock.
    writeFileSync(join(paths.stateDir, "somebody-elses"), "");
    leaseOf(paths.lock, stranger.pid!, HOUR);
    vi.stubEnv("HOME", root);
    vi.stubEnv("SEORAK_DIR", paths.stateDir);
    vi.stubEnv("SEORAK_CONTROL_DIR", paths.controlDir);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await run([command])).toBe(1);
    expect(error.mock.calls.join("\n")).toContain("refusing to claim non-empty");
  });

  it("lets the daemon start", async () => {
    leaseOf(paths.daemonOwner, stranger.pid!, HOUR);
    const daemon = spawn(process.execPath, [join(import.meta.dirname, "../bin/daemon.mjs")], {
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        PATH: process.env.PATH,
        HOME: root,
        SEORAK_DIR: paths.stateDir,
        SEORAK_CONTROL_DIR: paths.controlDir,
        SEORAK_LOCAL_PLANE_PORT: String(await freePort()),
      },
    });
    let said = "";
    daemon.stderr!.on("data", (chunk: Buffer) => void (said += chunk.toString()));
    const ended = once(daemon, "exit");
    try {
      await vi.waitFor(() => {
        const owner = existsSync(paths.daemonOwner) ? readFileSync(paths.daemonOwner, "utf8") : "";
        expect(owner, said).toContain(`"pid":${daemon.pid},`);
      }, 15_000);
    } finally {
      daemon.kill("SIGKILL");
      await ended;
    }
  });

  it("takes a daemon that gave a heartbeat in the last minute for alive, whoever has its id here", () => {
    leaseOf(paths.daemonOwner, stranger.pid!, HOUR);
    lastSign(heartbeatPath(paths.stateDir), 59_000);
    const ask = vi.fn(() => true);
    expect(daemonLeaseStatus(paths, { pidWasReused: ask })).toBe("live");
    expect(ask).not.toHaveBeenCalled();
    lastSign(heartbeatPath(paths.stateDir), 61_000);
    expect(daemonLeaseStatus(paths, { pidWasReused: ask })).toBe("stale");
    // The heartbeat is the later sign, so it is what the start is compared with.
    expect(ask).toHaveBeenCalledWith(stranger.pid, statSync(heartbeatPath(paths.stateDir)).mtimeMs);
  });
});
