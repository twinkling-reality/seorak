import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProjectionThread,
  ProjectionThreadClosedError,
  projectionWorkerEntry,
} from "../src/local-projection-thread.ts";
import { collectorPackageRoot } from "../src/package-layout.ts";
import { readLocalResourceReadiness } from "../src/local-resource-readiness.ts";
import { localHistoryState, withoutHistoryUpgrade } from "../src/local-store/schema.ts";
import { openLocalHistory } from "../src/local-store.ts";

/** Every worker the threads under test spawned, oldest first. The workers are real. */
const spawned = vi.hoisted(() => [] as Worker[]);
const spawning = vi.hoisted(() => ({ fails: false, entry: null as URL | null }));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      if (spawning.fails) throw new Error("no threads left");
      super(spawning.entry ?? args[0], ...args.slice(1) as []);
      spawned.push(this);
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

let dir: string;
let thread: ProjectionThread;

beforeEach(() => {
  spawned.length = 0;
  dir = mkdtempSync(join(tmpdir(), "seorak-projection-thread-"));
  // Create the schema up front so the worker folds a real, empty history rather
  // than racing the first open.
  openLocalHistory(dir).close();
  thread = new ProjectionThread();
});

afterEach(async () => {
  await thread.close();
  rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-09-09T12:00:00.000Z");

const request = (rangeDays: number): Parameters<ProjectionThread["build"]>[0] => () => ({
  kind: "overview",
  directory: dir,
  nowMs: NOW,
  rangeDays,
  archivedRepoIds: [],
  merges: { byRepo: {} },
  timeZone: null,
  isCalendar: false,
});

const reads = () => ({ directory: dir, sessionId: "session" });
const boundary = {
  requestedSince: "2026-06-11T12:00:00.000Z",
  requestedUntil: "2026-09-09T12:00:00.000Z",
  repoId: null,
  confidentialSince: null,
  confidentialUntil: null,
  restricted: false,
};

describe("ProjectionThread", () => {
  it("ends a worker that has had nothing to do, and starts another for the next build", async () => {
    await thread.close();
    thread = new ProjectionThread({ idleMs: 50 });
    // The first build ends while the second still runs, so it must not start the wait.
    await Promise.all([thread.build(request(7), "first"), thread.build(request(30), "second")]);
    expect(spawned).toHaveLength(1);
    await vi.waitFor(() => expect(spawned[0]!.threadId).toBe(-1));

    expect(await thread.build(request(7), "third")).toMatchObject({ rangeDays: 7 });
    expect(spawned).toHaveLength(2);
  });

  it("does not end a worker that got a build shortly before its time was up", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await thread.close();
      thread = new ProjectionThread({ idleMs: 50 });
      await thread.build(request(7), "first");
      const second = thread.build(request(30), "second");
      vi.advanceTimersByTime(60);
      expect(await second).toMatchObject({ rangeDays: 30 });
      expect(spawned).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps its worker when it is given no idle time", async () => {
    await thread.build(request(7), "first");
    await new Promise((wait) => setTimeout(wait, 150));
    await thread.build(request(7), "second");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.threadId).toBeGreaterThan(0);
  });

  it("builds an overview off the main thread", async () => {
    const snapshot = (await thread.build(request(7), "k7")) as {
      rangeDays: number;
      generatedAt: string;
    };
    expect(snapshot.rangeDays).toBe(7);
    expect(Number.isFinite(Date.parse(snapshot.generatedAt))).toBe(true);
  });

  it("does not keep the daemon from writing once a read-only history is writable again", async () => {
    const history = join(dir, "history.sqlite");
    chmodSync(history, 0o400);
    // Leaves a read-only `-shm` behind, which the worker then opens.
    openLocalHistory(dir).close();
    await thread.build(request(7), "k7");
    chmodSync(history, 0o600);
    const database = openLocalHistory(dir);
    try {
      expect(() => database.exec("CREATE TABLE written (id INTEGER)")).not.toThrow();
    } finally {
      database.close();
    }
  });

  it.each<[string, () => Parameters<ProjectionThread["build"]>[0]]>([
    ["overview", () => request(7)],
    ["replay", () => () => ({ ...reads(), kind: "replay", rowBudget: null, as: "body" })],
    ["outcome", () => () => ({ ...reads(), kind: "outcome", rowBudget: null, as: "body" })],
    [
      "verify",
      () => () => ({
        ...reads(),
        kind: "verify",
        nowMs: NOW,
        repoId: null,
        resources: readLocalResourceReadiness({
          directory: dir,
          repoId: null,
          now: new Date(NOW),
          includeMachineWide: true,
        }),
      }),
    ],
    ...(["outcome", "receipt"] as const).map(
      (of): [string, () => Parameters<ProjectionThread["build"]>[0]] => [
        `private ${of}`,
        () => () => ({ ...reads(), kind: "privateSession", nowMs: NOW, boundary, reading: { of } }),
      ],
    ),
  ])("leaves an older history as it is for a command that may not upgrade it: %s", async (_, job) => {
    const path = join(dir, "history.sqlite");
    rmSync(path);
    const old = new DatabaseSync(path);
    old.exec(readFileSync(new URL("./fixtures/history-schema/v8.sql", import.meta.url), "utf8"));
    old.close();
    await withoutHistoryUpgrade(async () => {
      await expect(thread.build(job(), "old")).rejects.toThrow("still at version 8");
    });
    expect(localHistoryState(dir)).toBe("outdated");
  });

  it("coalesces concurrent callers on one key into a single build", async () => {
    const a = thread.build(request(7), "same");
    const b = thread.build(request(7), "same");
    // Identity, not deep equality: the point is that ONE build ran and both
    // callers were handed its result.
    expect(a).toBe(b);
    await expect(a).resolves.toBeDefined();
  });

  it("does not coalesce different keys", async () => {
    const a = thread.build(request(7), "k7");
    const b = thread.build(request(30), "k30");
    expect(a).not.toBe(b);
    const [seven, thirty] = (await Promise.all([a, b])) as Array<{
      rangeDays: number;
    }>;
    expect(seven!.rangeDays).toBe(7);
    expect(thirty!.rangeDays).toBe(30);
  });

  it("releases a key once its build settles, so a later caller rebuilds", async () => {
    const first = thread.build(request(7), "k7");
    await first;
    const second = thread.build(request(7), "k7");
    expect(second).not.toBe(first);
    await expect(second).resolves.toBeDefined();
  });

  it("rejects a build asked for once closed as closed, not as a worker that failed", async () => {
    await thread.close();
    await expect(thread.build(request(7), "k7")).rejects.toBeInstanceOf(
      ProjectionThreadClosedError,
    );
  });

  it("rejects the builds it had not finished as closed, not as a worker that failed", async () => {
    const outcomes = Promise.allSettled([
      thread.build(request(7), "k7"),
      thread.build(request(30), "k30"),
    ]);
    await thread.close();
    for (const outcome of await outcomes) {
      expect(outcome).toEqual({
        status: "rejected",
        reason: expect.any(ProjectionThreadClosedError),
      });
    }
  });

  it("fails the builds of a worker that never says it is ready, and starts no other for a while", async () => {
    await thread.close();
    thread = new ProjectionThread({ readyMs: 100 });
    // The worker of 0.3.0, which a package installed under a running daemon can leave.
    spawning.entry = new URL(`data:text/javascript,${encodeURIComponent(
      'import { parentPort } from "node:worker_threads"; parentPort.on("message", () => {});',
    )}`);
    try {
      expect(await Promise.allSettled([
        thread.build(request(7), "k7"),
        thread.build(request(30), "k30"),
      ])).toMatchObject([
        { status: "rejected", reason: { message: "projection worker did not get ready" } },
        { status: "rejected", reason: { message: "projection worker did not get ready" } },
      ]);
      await vi.waitFor(() => expect(spawned[0]!.threadId).toBe(-1));
      await expect(thread.build(request(7), "k7")).rejects.toThrow("projection worker unavailable");
      expect(spawned).toHaveLength(1);
    } finally {
      spawning.entry = null;
    }
  });

  it("does not take a worker for one that hangs when this thread was busy while it loaded", async () => {
    await thread.close();
    thread = new ProjectionThread({ readyMs: 300 });
    const build = thread.build(request(7), "k7");
    // Until the worker, on its own thread, has long been ready.
    await new Promise(setImmediate);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4_000);
    expect(await build).toMatchObject({ rangeDays: 7 });
    expect(spawned).toHaveLength(1);
  });

  it("leaves the replacement's builds alone when the crashed worker exits", async () => {
    await thread.build(request(7), "k7");
    const [crashed] = spawned;
    // A crash is told twice: the error, then the exit. A build asked for in
    // between is already with the next worker when the exit arrives.
    const asked = new Promise<unknown>((resolve, reject) => {
      crashed!.once("error", () => {
        thread.build(request(30), "k30").then(resolve, reject);
      });
    });
    // The worker answers a job that throws. A message without one it cannot
    // answer, so this ends it the way an uncaught error does.
    crashed!.postMessage(null);

    await expect(asked).resolves.toMatchObject({ rangeDays: 30 });
    expect(spawned).toHaveLength(2);
  });

  it("makes a job when the worker is free to start on it, one at a time", async () => {
    const made: number[] = [];
    const [first, ...others] = [7, 30, 90].map((rangeDays) =>
      thread.build(() => {
        made.push(rangeDays);
        return request(rangeDays)();
      }, `k${rangeDays}`),
    );
    // Not even the first: the worker is still loading.
    expect(made).toEqual([]);
    await first;
    expect(made).toEqual([7, 30]);
    await Promise.all(others);
    expect(made).toEqual([7, 30, 90]);
    expect(spawned).toHaveLength(1);
  });

  it("gives what waited behind a crash to a replacement, and fails only the build it had", async () => {
    await thread.build(request(7), "k7");
    const given = thread.build(() => {
      // It meets this first, and ends before it gets to the job.
      spawned[0]!.postMessage(null);
      return request(30)();
    }, "k30");
    const waiting = thread.build(request(90), "k90");
    expect(await Promise.allSettled([given, waiting])).toMatchObject([
      { status: "rejected" },
      { status: "fulfilled", value: { rangeDays: 90 } },
    ]);
    expect(spawned).toHaveLength(2);
  });

  it("fails every build of a worker that never came up, instead of replacing it for ever", async () => {
    const outcomes = Promise.allSettled([
      thread.build(request(7), "k7"),
      thread.build(request(30), "k30"),
    ]);
    await spawned[0]!.terminate();
    expect(await outcomes).toMatchObject([{ status: "rejected" }, { status: "rejected" }]);
    expect(spawned).toHaveLength(1);
  });

  it("waits for a replacement to load, and does not replace one that never does", async () => {
    await thread.build(request(7), "k7");
    const given = thread.build(() => {
      spawned[0]!.postMessage(null);
      return request(30)();
    }, "k30");
    const made = vi.fn(request(90));
    const waiting = thread.build(made, "k90");
    const outcomes = Promise.allSettled([given, waiting]);
    await given.catch(() => {});
    expect(spawned).toHaveLength(2);
    expect(made).not.toHaveBeenCalled();
    await spawned[1]!.terminate();
    expect(await outcomes).toMatchObject([{ status: "rejected" }, { status: "rejected" }]);
    expect(spawned).toHaveLength(2);
  });

  it("fails every build that waits when there is no worker to be had", async () => {
    spawning.fails = true;
    try {
      expect(
        await Promise.allSettled([
          thread.build(request(7), "k7"),
          thread.build(request(30), "k30"),
        ]),
      ).toMatchObject([{ status: "rejected" }, { status: "rejected" }]);
    } finally {
      spawning.fails = false;
    }
  });

  it("fails a build whose job cannot be made, and goes on with the next", async () => {
    const outcomes = await Promise.allSettled([
      thread.build(() => {
        throw new Error("no job");
      }, "broken"),
      thread.build(request(7), "k7"),
    ]);
    expect(outcomes).toMatchObject([
      { status: "rejected", reason: new Error("no job") },
      { status: "fulfilled", value: { rangeDays: 7 } },
    ]);
  });

  it("close is idempotent", async () => {
    await thread.close();
    await expect(thread.close()).resolves.toBeUndefined();
  });
});

describe("projectionWorkerEntry", () => {
  const packageRoot = collectorPackageRoot();

  it("resolves the source entry from a src module, not a chunk-relative guess", () => {
    const entry = projectionWorkerEntry();
    expect(entry).toBe(join(packageRoot, "src", "local-projection-worker.ts"));
    expect(existsSync(entry!)).toBe(true);
  });

  it("resolves the built entry from a bundled chunk, which is the shipped layout", () => {
    const fromChunk = pathToFileURL(
      join(packageRoot, "dist", "chunks", "some-chunk-ABC123.mjs"),
    ).href;
    const built = join(packageRoot, "dist", "local-projection-worker.mjs");
    // Only assert the resolution when a build is present; the shape of the
    // answer is the contract, and an unbuilt checkout honestly has no dist.
    if (existsSync(built)) {
      expect(projectionWorkerEntry(fromChunk)).toBe(built);
    } else {
      expect(projectionWorkerEntry(fromChunk)).toBeNull();
    }
  });

  it("returns null rather than a path when the module is outside the package", () => {
    expect(projectionWorkerEntry(pathToFileURL("/x.mjs").href)).toBeNull();
  });
});
