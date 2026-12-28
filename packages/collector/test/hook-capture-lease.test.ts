/**
 * hook-capture-lease.test.ts: the order that replaces a lock between hooks and a
 * purge.
 *
 * A hook publishes its lease and then reads the lifecycle record. A purge writes
 * the record and then reads the leases. The cases here stop a hook at one exact
 * filesystem call and let the purge overtake it there, which no real pair of
 * processes would do on request. hook-purge-race.test.ts runs the same rule with
 * real processes and no control over the order.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireCollectorLifecycleLock,
  acquireDaemonLease,
  acquireHookCaptureLease,
  activateCollectorState,
  beginCollectorPurge,
  claimCollectorState,
  daemonLeaseStatus,
  hookCaptureLeaseStatus,
  purgeCollectorStateAfterHooks,
  purgeCollectorStateDirectory,
  resolveCollectorLifecyclePaths,
  type CollectorLifecyclePaths,
  type LifecycleEnvironment,
} from "../src/collector-lifecycle.ts";
import { createHookEventAppender } from "../src/hook-append.ts";
import { collectorDir, resolveEventLogPathContext } from "../src/paths.ts";

type Call = "mkdir" | "open" | "link" | "unlink" | "inspect" | "list";

const filesystem = vi.hoisted(() => ({
  /** What happens just before a call, with the path it is about to work on. */
  before: {} as Partial<Record<Call, (path: string) => void>>,
  synced: { file: 0, directory: 0 },
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: (path: string) => {
      filesystem.before.inspect?.(path);
      return actual.lstatSync(path);
    },
    realpathSync: (path: string) => {
      filesystem.before.inspect?.(path);
      return actual.realpathSync(path);
    },
    readdirSync: (path: string, options?: never) => {
      filesystem.before.list?.(path);
      return actual.readdirSync(path, options);
    },
    linkSync: (source: string, destination: string) => {
      filesystem.before.link?.(destination);
      actual.linkSync(source, destination);
    },
    unlinkSync: (path: string) => {
      filesystem.before.unlink?.(path);
      actual.unlinkSync(path);
    },
    mkdirSync: (path: string, options?: import("node:fs").MakeDirectoryOptions) => {
      filesystem.before.mkdir?.(path);
      return actual.mkdirSync(path, options);
    },
    openSync: (path: string, flags: string, mode?: number) => {
      filesystem.before.open?.(path);
      return actual.openSync(path, flags, mode);
    },
    fsyncSync: (descriptor: number) => {
      filesystem.synced[
        actual.fstatSync(descriptor).isDirectory() ? "directory" : "file"
      ]++;
      actual.fsyncSync(descriptor);
    },
  };
});

let root: string;
let state: string;
let environment: LifecycleEnvironment;
let resolved: CollectorLifecyclePaths;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seorak-hook-lease-"));
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  mkdirSync(home);
  mkdirSync(cwd);
  state = join(root, "state");
  environment = { homeDir: home, cwd, controlDir: join(root, "control") };
  resolved = resolveCollectorLifecyclePaths(state, environment);
  claimCollectorState(resolved, environment);
  activateCollectorState(resolved);
});

afterEach(() => {
  filesystem.before = {};
  rmSync(root, { recursive: true, force: true });
});

/** Run `action` once, just before `call` first touches the lease directory. */
function justBefore(call: Call, action: () => void): void {
  filesystem.before[call] = (path) => {
    if (!path.startsWith(resolved.hookLeases)) return;
    delete filesystem.before[call];
    action();
  };
}

/**
 * Run `action` at every attempt to publish, after the hook made the lease
 * directory and before its first file is in it. A directory that goes away there
 * costs the hook that attempt. Returns how many attempts came that far.
 */
function atEachAttempt(action: (attempt: number) => void): () => number {
  let attempts = 0;
  filesystem.before.open = (path) => {
    if (path.startsWith(resolved.hookLeases)) action(++attempts);
  };
  return () => attempts;
}

function purge(): void {
  beginCollectorPurge(resolved);
  purgeCollectorStateDirectory(resolved, environment);
}

/** What a finished purge leaves: the record that keeps later hooks out. */
function expectOnlyTheRevocation(): void {
  expect(existsSync(state)).toBe(false);
  expect(readdirSync(resolved.controlDir)).toEqual([`${resolved.stateKey}.json`]);
}

function publishedLeases(): string[] {
  return existsSync(resolved.hookLeases)
    ? readdirSync(resolved.hookLeases).filter((name) => name.endsWith(".json"))
    : [];
}

describe("hook lease publication", () => {
  it("does not wait for a lifecycle command that holds the lock", async () => {
    const releaseCommand = acquireCollectorLifecycleLock(resolved);
    try {
      const releaseHook = await acquireHookCaptureLease(resolved);
      expect(releaseHook).not.toBeNull();
      expect(hookCaptureLeaseStatus(resolved)).toBe("live");
      releaseHook!();
      expect(hookCaptureLeaseStatus(resolved)).toBe("clear");
    } finally {
      releaseCommand();
    }
  });

  it("withdraws when a purge was requested before the lease was visible", async () => {
    justBefore("link", () => beginCollectorPurge(resolved));
    await expect(acquireHookCaptureLease(resolved)).resolves.toBeNull();
    expect(publishedLeases()).toEqual([]);
    expect(hookCaptureLeaseStatus(resolved)).toBe("clear");
  });

  it("leaves nothing behind when the purge finished before the lease was visible", async () => {
    // The hook's own candidate is in the directory, so the purge cannot take it.
    justBefore("link", purge);
    await expect(acquireHookCaptureLease(resolved)).resolves.toBeNull();
    expectOnlyTheRevocation();
  });

  it("removes the lease directory it made just after the purge finished", async () => {
    justBefore("mkdir", purge);
    await expect(acquireHookCaptureLease(resolved)).resolves.toBeNull();
    expectOnlyTheRevocation();
  });

  it("lets the purge clear up after a hook that withdrew while it was deleting", () => {
    beginCollectorPurge(resolved);
    purgeCollectorStateDirectory(resolved, environment, {
      removeDirectory: (tombstone) => {
        // What such a hook leaves: it made the directory, then saw the record.
        mkdirSync(resolved.hookLeases);
        rmSync(tombstone, { recursive: true });
      },
    });
    expectOnlyTheRevocation();
  });

  it("publishes again when the empty lease directory is removed under it", async () => {
    const attempts = atEachAttempt((attempt) => {
      if (attempt <= 3) rmdirSync(resolved.hookLeases);
    });
    const releaseHook = await acquireHookCaptureLease(resolved);
    expect(attempts()).toBe(4);
    expect(releaseHook).not.toBeNull();
    expect(hookCaptureLeaseStatus(resolved)).toBe("live");
    releaseHook!();
  });

  it("stops at the next attempt when the purge that removed the directory finished", async () => {
    const attempts = atEachAttempt((attempt) => {
      if (attempt === 1) purge();
    });
    await expect(acquireHookCaptureLease(resolved)).resolves.toBeNull();
    expect(attempts()).toBe(1);
    expectOnlyTheRevocation();
  });

  it("fails instead of reporting a revocation when the directory never stays", async () => {
    const attempts = atEachAttempt(() => rmdirSync(resolved.hookLeases));
    await expect(acquireHookCaptureLease(resolved)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(attempts()).toBeGreaterThan(1);
    expect(attempts()).toBeLessThan(100);
  });

  it("takes its lease back when the lifecycle record cannot be read again", async () => {
    justBefore("link", () => writeFileSync(resolved.lifecycle, "{}\n"));
    await expect(acquireHookCaptureLease(resolved)).rejects.toThrow(
      /lifecycle record is invalid/,
    );
    expect(publishedLeases()).toEqual([]);
  });

  it("publishes the lease shape a purge from an earlier release reads", async () => {
    const releaseHook = await acquireHookCaptureLease(resolved);
    const [name, ...others] = readdirSync(resolved.hookLeases);
    expect(others).toEqual([]);
    const lease = JSON.parse(
      readFileSync(join(resolved.hookLeases, name!), "utf8"),
    ) as { token: string };
    expect(lease).toEqual({ pid: process.pid, token: expect.any(String) });
    expect(name).toBe(`${lease.token}.json`);
    releaseHook!();
  });
});

describe("a purge that has to wait for hooks", () => {
  it("gives up at its deadline while a hook captures, and deletes nothing", async () => {
    const releaseHook = await acquireHookCaptureLease(resolved);
    beginCollectorPurge(resolved);
    await expect(
      purgeCollectorStateAfterHooks(resolved, environment, {}, 0),
    ).resolves.toBe("live");
    expect(existsSync(state)).toBe(true);

    releaseHook!();
    await expect(
      purgeCollectorStateAfterHooks(resolved, environment, {}, 0),
    ).resolves.toBe("purged");
    expectOnlyTheRevocation();
  });

  it("does not wait for a lease that names no process", async () => {
    beginCollectorPurge(resolved);
    mkdirSync(resolved.hookLeases);
    writeFileSync(join(resolved.hookLeases, "unknown.json"), "{}\n");
    // A purge that waited here would never end.
    await expect(
      purgeCollectorStateAfterHooks(resolved, environment, {}, Infinity),
    ).resolves.toBe("invalid");
    expect(existsSync(state)).toBe(true);
  });

  it.each(["inspect", "list"] as const)(
    "finds no lease when a withdrawing hook removes the directory before it can %s it",
    (call) => {
      mkdirSync(resolved.hookLeases);
      const withdraw = vi.fn(() => rmdirSync(resolved.hookLeases));
      justBefore(call, withdraw);
      expect(hookCaptureLeaseStatus(resolved)).toBe("clear");
      expect(withdraw).toHaveBeenCalledOnce();
    },
  );
});

describe("resolving the state path while a purge removes it", () => {
  // Everything here runs before a hook has a lease, so no purge waits for it.
  it.each([1, 2])("finds the same path when it goes away before look %i", (look) => {
    const savedDirectory = process.env.SEORAK_DIR;
    process.env.SEORAK_DIR = state;
    try {
      for (const resolvePath of [
        collectorDir,
        () => resolveCollectorLifecyclePaths(state, environment).stateDir,
      ]) {
        mkdirSync(state, { recursive: true });
        let looks = 0;
        filesystem.before.inspect = (path) => {
          if (path === state && ++looks === look) rmSync(state, { recursive: true });
        };
        expect(resolvePath()).toBe(resolved.stateDir);
        expect(existsSync(state)).toBe(false);
      }
    } finally {
      if (savedDirectory === undefined) delete process.env.SEORAK_DIR;
      else process.env.SEORAK_DIR = savedDirectory;
    }
  });
});

describe("process ownership durability", () => {
  async function syncsDuring(action: () => void | Promise<void>): Promise<{
    file: number;
    directory: number;
  }> {
    filesystem.synced = { file: 0, directory: 0 };
    await action();
    return filesystem.synced;
  }

  it("syncs a hook lease's contents and no directory", async () => {
    const synced = await syncsDuring(async () => {
      const releaseHook = await acquireHookCaptureLease(resolved);
      releaseHook!();
    });
    expect(synced).toEqual({ file: 1, directory: 0 });
  });

  it("keeps lifecycle records and exclusive owners fully durable", async () => {
    expect(await syncsDuring(() => activateCollectorState(resolved))).toEqual({
      file: 1,
      directory: 1,
    });
    expect(
      await syncsDuring(() => acquireCollectorLifecycleLock(resolved)()),
    ).toEqual({ file: 1, directory: 5 });
    expect(await syncsDuring(() => acquireDaemonLease(resolved)())).toEqual({
      file: 1,
      directory: 5,
    });
  });
});

describe("a daemon whose folder is deleted as soon as its lease is gone", () => {
  it.each(["inspect", "unlink", "open"] as const)("ends without an error when that is before its next %s", (call) => {
    const release = acquireDaemonLease(resolved);
    filesystem.before[call] = () => {
      if (!existsSync(resolved.daemonOwner)) rmSync(state, { recursive: true, force: true });
    };
    expect(release).not.toThrow();
    expect(existsSync(state)).toBe(false);
  });
});

describe("a hook that cannot tell whether capture was revoked", () => {
  it("fails instead of ending quietly", async () => {
    const savedControlDir = process.env.SEORAK_CONTROL_DIR;
    process.env.SEORAK_CONTROL_DIR = resolved.controlDir;
    try {
      const paths = resolveEventLogPathContext(resolved.stateDir);
      const append = createHookEventAppender(paths);
      writeFileSync(resolved.lifecycle, "{}\n");
      await expect(
        append({
          kind: "session.prompt",
          eventId: "00000000-0000-4000-8000-000000000001",
          sessionId: "session-1",
          at: "2026-12-23T12:00:00.000Z",
        }),
      ).rejects.toThrow(/lifecycle record is invalid/);
      expect(existsSync(paths.events)).toBe(false);
    } finally {
      if (savedControlDir === undefined) delete process.env.SEORAK_CONTROL_DIR;
      else process.env.SEORAK_CONTROL_DIR = savedControlDir;
    }
  });
});

describe("the daemon's lease, looked at while it changes", () => {
  /** Run `action` between the two looks that one inspection takes at the daemon's lease. */
  function duringEachLook(action: () => void): void {
    let looks = 0;
    filesystem.before.inspect = (path) => {
      if (path !== resolved.daemonOwner || ++looks % 2 !== 0) return;
      const { inspect } = filesystem.before;
      delete filesystem.before.inspect;
      action();
      filesystem.before.inspect = inspect!;
    };
  }

  it("reads as absent when the daemon stops during the look", () => {
    duringEachLook(acquireDaemonLease(resolved));
    expect(daemonLeaseStatus(resolved)).toBe("absent");
  });

  it("reads as live when the next daemon takes over during the look", () => {
    const release = acquireDaemonLease(resolved);
    let handedOver = false;
    duringEachLook(() => {
      if (handedOver) return;
      handedOver = true;
      release();
      acquireDaemonLease(resolved);
    });
    expect(daemonLeaseStatus(resolved)).toBe("live");
  });

  it("reads as live, never as damaged, when it changes at every look", () => {
    let release = acquireDaemonLease(resolved);
    duringEachLook(() => {
      release();
      release = acquireDaemonLease(resolved);
    });
    expect(daemonLeaseStatus(resolved)).toBe("live");
  });
});
