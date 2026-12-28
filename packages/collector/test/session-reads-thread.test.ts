/**
 * A read of one session, which can be long, while it is not finished.
 *
 * The replay of a session of 200,000 events held the thread that captures for 3.6
 * seconds, so these reads run on a worker. The worker here is a real one. The test
 * holds back its messages, and counts the reads this thread runs, because an inline
 * read answers the same and is otherwise invisible.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startLocalPlane, type StartedLocalPlane } from "../src/local-plane.ts";
import {
  buildLocalReplay,
  buildLocalSessionOutcome,
  LocalReplayTooLargeError,
  LocalSessionOutcomeTooLargeError,
} from "../src/local-projection.ts";
import { ProjectionThread } from "../src/local-projection-thread.ts";
import { buildCliVerify } from "../src/local-readings/cli-verify.ts";
import { openResourceStore } from "../src/resources/store.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { localHistoryFixture } from "./support/local-history-fixture.ts";

const threads = vi.hoisted(() => ({
  spawned: [] as Worker[],
  /** Builds sent to a worker that has not been given them, or null to send them on. */
  held: null as (() => void)[] | null,
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  class HeldWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      threads.spawned.push(this);
    }
    override postMessage(message: unknown): void {
      if (threads.held === null) super.postMessage(message);
      else threads.held.push(() => super.postMessage(message));
    }
  }
  return { ...actual, Worker: HeldWorker };
});

vi.mock("../src/local-readings/cli-verify.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/local-readings/cli-verify.ts")>();
  return { ...actual, buildCliVerify: vi.fn(actual.buildCliVerify) };
});

vi.mock("../src/local-projection.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/local-projection.ts")>();
  return {
    ...actual,
    buildLocalReplay: vi.fn(actual.buildLocalReplay),
    buildLocalSessionOutcome: vi.fn(actual.buildLocalSessionOutcome),
  };
});

const readsHere = () =>
  vi.mocked(buildLocalReplay).mock.calls.length +
  vi.mocked(buildLocalSessionOutcome).mock.calls.length +
  vi.mocked(buildCliVerify).mock.calls.length;

let directory: string;
let sessionId: string;
let plane: StartedLocalPlane;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "seorak-session-reads-"));
  const events = localHistoryFixture();
  appendLocalEvents(events, directory);
  sessionId = events[0]!.sessionId;
  threads.spawned.length = 0;
  threads.held = null;
  const probe = createServer();
  await new Promise<void>((ready) => probe.listen(0, "127.0.0.1", ready));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((closed) => probe.close(() => closed()));
  plane = await startLocalPlane({ port, directory, assetsDirectory: null });
  vi.clearAllMocks();
});

afterEach(async () => {
  release();
  if (plane.server.listening) await plane.close();
  rmSync(directory, { recursive: true, force: true });
});

function release(): void {
  const held = threads.held ?? [];
  threads.held = null;
  for (const send of held) send();
}

/** However long it takes: a worker gets its first build once it has loaded. */
async function untilHeld(builds: number): Promise<void> {
  while (threads.held?.length !== builds) await nextTurn();
}

const get = (path: string) => fetch(`${plane.url}${path}`);

/** The instant an outcome was worked out differs from read to read. */
const untimed = (value: unknown) => ({ ...(value as object), generatedAt: null });

const READS = [
  {
    name: "replay",
    path: () => `/replay/${sessionId}`,
    missing: "/replay/none",
    here: () => buildLocalReplay(sessionId, { directory }),
  },
  {
    name: "outcome",
    path: () => `/sessions/${sessionId}/outcome`,
    missing: "/sessions/none/outcome",
    here: () => buildLocalSessionOutcome(sessionId, { directory }),
  },
  {
    name: "verification",
    path: () => `/sessions/${sessionId}/verify`,
    missing: "/sessions/none/verify",
    here: () => buildCliVerify({ sessionId, directory, skipGit: true }),
  },
];

describe.each(READS)("the $name of one session", (read) => {
  it("leaves the thread free to answer another request, and answers what it read before", async () => {
    threads.held = [];
    const answer = get(read.path());
    await untilHeld(1);
    expect((await get("/health")).status).toBe(200);
    release();

    const response = await answer;
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const text = await response.text();
    expect(readsHere()).toBe(0);
    expect(text.endsWith("}\n")).toBe(true);
    expect(untimed(JSON.parse(text))).toEqual(untimed(JSON.parse(JSON.stringify(read.here()))));
  });

  it("answers 404 for a session that is not there", async () => {
    expect((await get(read.missing)).status).toBe(404);
    expect(readsHere()).toBe(0);
  });

  it("reads here when the worker dies", async () => {
    threads.held = [];
    const answer = get(read.path());
    await untilHeld(1);
    await threads.spawned[0]!.terminate();

    const response = await answer;
    expect(response.status).toBe(200);
    expect(untimed(await response.json())).toEqual(
      untimed(JSON.parse(JSON.stringify(read.here()))),
    );
    expect(readsHere()).toBe(2);
  });
});

it("verifies on the machine scan it was asked with, not on one that ends while it waits", async () => {
  const scanned = (completedAt: string) => {
    const opened = openResourceStore({ directory });
    if (!opened.ok) throw new Error(opened.reason);
    try {
      opened.store.writeState("pass", { completedAt }, completedAt);
    } finally {
      opened.store.close();
    }
  };
  const before = new Date(Date.now() - 60_000).toISOString();
  scanned(before);
  threads.held = [];
  const answer = get(`/sessions/${sessionId}/verify`);
  await untilHeld(1);
  scanned(new Date(Date.now() + 1_000).toISOString());
  release();

  const { resources } = (await (await answer).json()) as { resources: object };
  expect(resources).toMatchObject({ observed: true, stale: false, observedAt: before });
});

it("does not wait for a window that is still folding", async () => {
  threads.held = [];
  const overview = get("/overview?days=90");
  await untilHeld(1);
  const window = threads.held;
  threads.held = null;

  expect((await get(`/sessions/${sessionId}/verify`)).status).toBe(200);
  expect(readsHere()).toBe(0);
  // Two workers: on one, the read would have waited for the window to fold.
  expect(threads.spawned).toHaveLength(2);
  window[0]!();
  expect((await overview).status).toBe(200);
});

it("ends the worker of these reads ten seconds after the last one", async () => {
  const timers = vi.spyOn(globalThis, "setTimeout");
  try {
    expect((await get(`/replay/${sessionId}`)).status).toBe(200);
    const idle = timers.mock.calls.find(([, delay]) => delay === 10_000);
    idle![0]();
  } finally {
    timers.mockRestore();
  }
  await vi.waitFor(() => expect(threads.spawned[0]!.threadId).toBe(-1));
});

it("ends every worker with the plane, and answers no read here for it", async () => {
  threads.held = [];
  const answer = get(`/replay/${sessionId}`).catch(() => null);
  await untilHeld(1);
  const [worker] = threads.spawned;
  await plane.close();

  await vi.waitFor(() => expect(worker!.threadId).toBe(-1));
  await answer;
  expect(readsHere()).toBe(0);
});

it("tells a session over its row budget from a worker that failed", async () => {
  const thread = new ProjectionThread();
  try {
    const read = (kind: "replay" | "outcome") =>
      thread.build(() => ({ kind, directory, sessionId, rowBudget: 1, as: "body" }), kind);
    const refusal = { rowBudget: 1, projectedRows: expect.any(Number) };
    const replay = await read("replay").catch((error: unknown) => error);
    expect(replay).toBeInstanceOf(LocalReplayTooLargeError);
    expect(replay).toMatchObject(refusal);
    const outcome = await read("outcome").catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(LocalSessionOutcomeTooLargeError);
    expect(outcome).toMatchObject(refusal);
  } finally {
    await thread.close();
  }
});
