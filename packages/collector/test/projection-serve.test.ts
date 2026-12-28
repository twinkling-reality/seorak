/**
 * What the plane does with its projection thread when a plane closes.
 *
 * One thread serves every plane in the process, so who closes it and what
 * happens to a build it had not finished are decided here and nowhere else. The
 * worker is a real one. The test only holds back its messages, because a build
 * that is in flight by luck of timing is not a case, and counts the overview
 * folds this thread runs, because an inline fold answers the same bytes and is
 * otherwise invisible.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import type { SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addOrUpdateAccountProfile } from "../src/accounts-registry.ts";
import { buildLocalAccountsSnapshot } from "../src/accounts-snapshot.ts";
import { startLocalPlane, type StartedLocalPlane } from "../src/local-plane.ts";
import { buildLocalOverview } from "../src/local-projection.ts";
import { ProjectionThread } from "../src/local-projection-thread.ts";
import { appendLocalEvent, openLocalHistory } from "../src/local-store.ts";
import { localHistoryDatabasePath } from "../src/paths.ts";
import { freePort } from "./support/free-port.ts";
import { localHistoryFixture } from "./support/local-history-fixture.ts";

const threads = vi.hoisted(() => ({
  /** Every projection worker this process spawned, oldest first. */
  spawned: [] as Worker[],
  /** Builds sent to a worker that has not been given them, or null to send them on. */
  held: null as (() => void)[] | null,
  /** What `terminate` waits for before it ends the worker. */
  untilTerminate: null as Promise<void> | null,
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
    override async terminate(): Promise<number> {
      await threads.untilTerminate;
      return await super.terminate();
    }
  }
  return { ...actual, Worker: HeldWorker };
});

vi.mock("../src/local-projection.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/local-projection.ts")>();
  return { ...actual, buildLocalOverview: vi.fn(actual.buildLocalOverview) };
});

vi.mock("../src/accounts-snapshot.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/accounts-snapshot.ts")>();
  return { ...actual, buildLocalAccountsSnapshot: vi.fn(actual.buildLocalAccountsSnapshot) };
});

/** Folds that ran on this thread. The worker loads its own copy of the module. */
const foldsHere = () => vi.mocked(buildLocalOverview).mock.calls.length;
/** A worker's `threadId` is -1 once it has exited. */
const running = () => threads.spawned.filter((worker) => worker.threadId !== -1);

let directory: string;
const open = new Set<StartedLocalPlane>();

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-projection-serve-"));
  openLocalHistory(directory).close();
  threads.spawned.length = 0;
  threads.held = null;
  threads.untilTerminate = null;
  vi.mocked(buildLocalOverview).mockClear();
  vi.mocked(buildLocalAccountsSnapshot).mockClear();
  asked.mockClear();
});

afterEach(async () => {
  release();
  for (const plane of open) await close(plane);
  rmSync(directory, { recursive: true, force: true });
});

async function start(): Promise<StartedLocalPlane> {
  const plane = await startLocalPlane({
    port: await freePort(),
    directory,
    assetsDirectory: null,
  });
  open.add(plane);
  return plane;
}

async function close(plane: StartedLocalPlane): Promise<void> {
  open.delete(plane);
  await plane.close();
}

/** The status the plane answered with, or null when it dropped the connection. */
async function overview(plane: StartedLocalPlane, days: number): Promise<number | null> {
  try {
    const response = await fetch(`${plane.url}/overview?days=${days}`);
    await response.arrayBuffer();
    return response.status;
  } catch {
    return null;
  }
}

function hold(): void {
  threads.held = [];
}

function release(): void {
  const held = threads.held ?? [];
  threads.held = null;
  for (const send of held) send();
}

/** However long it takes: a worker gets its first build once it has loaded. */
async function untilHeld(builds: number): Promise<void> {
  while (threads.held?.length !== builds) await nextTurn();
}

/** Builds asked of the thread. One is with the worker, and the rest wait behind it. */
const asked = vi.spyOn(ProjectionThread.prototype, "build");

async function untilAsked(builds: number): Promise<void> {
  while (asked.mock.calls.length !== builds) await nextTurn();
}

describe("closing a plane", () => {
  it("leaves a build in flight to the thread while another plane is open", async () => {
    const first = await start();
    const second = await start();
    hold();
    const answer = overview(second, 7);
    await untilHeld(1);

    await close(first);
    release();

    expect(await answer).toBe(200);
    expect(await overview(second, 30)).toBe(200);
    expect(foldsHere()).toBe(0);
    expect(threads.spawned).toHaveLength(1);
  });

  it("drops a build in flight at the last close instead of folding it here", async () => {
    const plane = await start();
    hold();
    const answer = overview(plane, 7);
    await untilHeld(1);

    await close(plane);
    await nextTurn();

    expect(await answer).toBeNull();
    expect(foldsHere()).toBe(0);
    expect(threads.spawned).toHaveLength(1);
    expect(running()).toEqual([]);
  });

  it("drops every build when two planes close at the same moment, and ends the one thread", async () => {
    const first = await start();
    const second = await start();
    hold();
    const answers = [overview(first, 7), overview(second, 30)];
    await untilAsked(2);

    await Promise.all([close(first), close(second)]);
    await nextTurn();

    expect(await Promise.all(answers)).toEqual([null, null]);
    expect(foldsHere()).toBe(0);
    expect(threads.spawned).toHaveLength(1);
    expect(running()).toEqual([]);
  });

  it("counts a plane out once, however often it is closed", async () => {
    const first = await start();
    const second = await start();
    expect(await overview(second, 7)).toBe(200);

    await close(first);
    await expect(first.close()).rejects.toThrow(/not running/);

    expect(running()).toHaveLength(1);
    expect(await overview(second, 30)).toBe(200);
    expect(foldsHere()).toBe(0);
    expect(threads.spawned).toHaveLength(1);
  });

  it("counts a plane out when its server was closed underneath it", async () => {
    const first = await start();
    const second = await start();
    expect(await overview(second, 7)).toBe(200);

    first.server.close();
    await expect(close(first)).rejects.toThrow(/not running/);
    expect(running()).toHaveLength(1);

    await close(second);
    expect(running()).toEqual([]);
  });

  it("still folds here when the worker dies under an open plane", async () => {
    const plane = await start();
    hold();
    const answer = overview(plane, 7);
    await untilHeld(1);

    await threads.spawned[0]!.terminate();

    expect(await answer).toBe(200);
    expect(foldsHere()).toBe(1);
  });

  it("folds here in the zone that was asked for", async () => {
    const plane = await start();
    hold();
    const answer = fetch(`${plane.url}/overview?days=7&timeZone=Asia/Seoul`);
    await untilHeld(1);
    await threads.spawned[0]!.terminate();
    expect(await (await answer).json()).toHaveProperty("dayList.timeZone", "Asia/Seoul");
    expect(foldsHere()).toBe(1);
  });
});

describe("the accounts", () => {
  type Answer = { status: number; labels: string[] };
  const readHere = () => vi.mocked(buildLocalAccountsSnapshot).mock.calls.length;
  const connect = () => {
    const configDir = join(directory, "claude-work");
    mkdirSync(configDir);
    return addOrUpdateAccountProfile({
      directory,
      agent: "claude-code",
      configDir,
      label: "Work",
      installHooks: false,
    }).profile.accountRef;
  };
  const labels = (value: { accounts: { label: string }[] }) =>
    value.accounts.map(({ label }) => label);
  const read = async (plane: StartedLocalPlane): Promise<Answer> => {
    const response = await fetch(`${plane.url}/accounts`);
    return { status: response.status, labels: labels((await response.json()) as Parameters<typeof labels>[0]) };
  };
  const csrf = async (plane: StartedLocalPlane): Promise<string> =>
    ((await (await fetch(`${plane.url}/auth/check`)).json()) as { csrfToken: string }).csrfToken;
  const change = async (plane: StartedLocalPlane, path: string, init: RequestInit) =>
    await fetch(`${plane.url}/accounts${path}`, {
      ...init,
      headers: {
        origin: plane.url,
        "content-type": "application/json",
        "x-seorak-csrf": await csrf(plane),
      },
    });

  it("are read by a worker, for a reader, after each change and for the chat", async () => {
    const ref = connect();
    const plane = await start();
    expect(await read(plane)).toEqual({ status: 200, labels: ["Work"] });

    const renamed = await change(plane, `/${ref}`, {
      method: "PATCH",
      body: JSON.stringify({ label: "Client" }),
    });
    expect(labels(((await renamed.json()) as { snapshot: never }).snapshot)).toEqual(["Client"]);

    const answer = await fetch(`${plane.url}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "How much quota do I have left?" }),
    });
    expect(((await answer.json()) as { groundedSources: string[] }).groundedSources).toContain(
      "/accounts",
    );

    const removed = await change(plane, `/${ref}`, { method: "DELETE" });
    expect(labels(((await removed.json()) as { snapshot: never }).snapshot)).toEqual([]);
    expect(readHere()).toBe(0);
  });

  it("wait for no overview", async () => {
    connect();
    const plane = await start();
    hold();
    const waiting = overview(plane, 90);
    await untilHeld(1);
    const [heldOverview] = threads.held!.splice(0);
    threads.held = null;
    expect(await read(plane)).toEqual({ status: 200, labels: ["Work"] });
    heldOverview!();
    expect(await waiting).toBe(200);
    expect(readHere()).toBe(0);
  });

  it("are read here when the worker died", async () => {
    connect();
    const plane = await start();
    hold();
    const answer = read(plane);
    await untilHeld(1);
    await threads.spawned[0]!.terminate();
    expect(await answer).toEqual({ status: 200, labels: ["Work"] });
    expect(readHere()).toBe(1);
  });

  it("do not call a change that was made a bad request when the plane closes", async () => {
    const ref = connect();
    const plane = await start();
    const rename = { method: "PATCH", body: JSON.stringify({ label: "Client" }) };
    expect((await change(plane, `/${ref}`, rename)).status).toBe(200);
    hold();
    const answer = change(plane, `/${ref}`, rename).then(
      ({ status }) => status,
      () => "dropped",
    );
    await untilHeld(1);
    await close(plane);
    expect([500, "dropped"]).toContain(await answer);
  });
});

describe("an overview that waited behind another", () => {
  const NOW = Date.parse("2026-09-09T12:00:00.000Z");
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const event = (kind: "session.start" | "tool.call", at: number) => {
    const found = localHistoryFixture().find((candidate) => candidate.kind === kind)!;
    appendLocalEvent(
      {
        ...found,
        eventId: `${kind}-${at}`,
        sessionId: "at-work",
        at: new Date(at).toISOString(),
      } as SessionEvent,
      directory,
    );
  };
  const read = async (plane: StartedLocalPlane, days: number) => {
    const response = await fetch(`${plane.url}/overview?days=${days}`);
    const { generatedAt, live } = (await response.json()) as {
      generatedAt: string;
      live: { sessionId: string }[];
    };
    return { generatedAt, live: live.map(({ sessionId }) => sessionId) };
  };

  it("keeps a session that went on working, and is dated by the start of its fold", async () => {
    event("session.start", NOW - 60_000);
    const plane = await start();
    hold();
    const ahead = read(plane, 90);
    await untilHeld(1);
    const waiting = read(plane, 7);
    await untilAsked(2);

    event("tool.call", NOW + 5_000);
    vi.setSystemTime(NOW + 10_000);
    release();

    await ahead;
    const answer = await waiting;
    expect(answer).toEqual({
      generatedAt: new Date(NOW + 10_000).toISOString(),
      live: ["at-work"],
    });
    // The first one asked after that event folds, and the next is told the same.
    await read(plane, 7);
    const folds = asked.mock.calls.length;
    expect(await read(plane, 7)).toEqual(answer);
    expect(asked).toHaveBeenCalledTimes(folds);
  });

  it("is dated by the start of the fold here when the worker died", async () => {
    event("session.start", NOW - 60_000);
    const plane = await start();
    hold();
    const waiting = read(plane, 7);
    await untilHeld(1);
    event("tool.call", NOW + 5_000);
    vi.setSystemTime(NOW + 10_000);
    await threads.spawned[0]!.terminate();

    expect(await waiting).toEqual({
      generatedAt: new Date(NOW + 10_000).toISOString(),
      live: ["at-work"],
    });
    expect(foldsHere()).toBe(1);
  });
});

describe("starting a plane after the last one closed", () => {
  it("reads the history that is there now, not what the closed plane remembered", async () => {
    // One live session, whose project says which history answered.
    const seed = (project: string) => {
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(localHistoryDatabasePath(directory) + suffix, { force: true });
      }
      const [session] = localHistoryFixture();
      appendLocalEvent(
        { ...session!, at: new Date().toISOString(), repoLabel: project } as SessionEvent,
        directory,
      );
    };
    const liveProjects = async (plane: StartedLocalPlane) => {
      const answer = await fetch(`${plane.url}/overview?days=7`);
      const { live } = (await answer.json()) as { live: { project: string }[] };
      return live.map((session) => session.project);
    };
    seed("before");
    const first = await start();
    expect(await liveProjects(first)).toEqual(["before"]);
    await close(first);

    // As many events as before, so the newest event has the same number.
    seed("after");
    expect(await liveProjects(await start())).toEqual(["after"]);
  });

  it("folds on a new thread", async () => {
    const first = await start();
    expect(await overview(first, 7)).toBe(200);
    await close(first);
    expect(running()).toEqual([]);

    const second = await start();
    expect(await overview(second, 30)).toBe(200);
    expect(foldsHere()).toBe(0);
    expect(threads.spawned).toHaveLength(2);
    expect(running()).toHaveLength(1);
  });

  it("does not wait on the old thread, or join the build it dropped", async () => {
    const first = await start();
    hold();
    const dropped = overview(first, 7);
    await untilHeld(1);
    let endFirst = () => {};
    threads.untilTerminate = new Promise((resolve) => (endFirst = resolve));
    const closing = close(first);
    expect(await dropped).toBeNull();
    await vi.waitFor(() => expect(first.server.listening).toBe(false));
    await nextTurn();
    threads.held = null;

    const second = await start();
    expect(await overview(second, 7)).toBe(200);
    expect(foldsHere()).toBe(0);
    expect(threads.spawned).toHaveLength(2);
    expect(running()).toHaveLength(2);

    endFirst();
    await closing;
    expect(running()).toEqual([threads.spawned[1]]);
  });
});

describe("a process whose planes have all closed", () => {
  it("exits by itself, after a dropped build and with another asked for since", async ({ signal }) => {
    const source = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
    // The last build is what a handler that outlives its socket does: nothing is
    // left to close the thread it starts, so that thread must not count. A file
    // rather than `-e`, whose flags a worker inherits and refuses to start with.
    const script = join(directory, "planes.mjs");
    writeFileSync(script, `
      import { syncBuiltinESMExports } from "node:module";
      import threads from "node:worker_threads";
      let spawned = 0;
      let delivering = true;
      threads.Worker = class extends threads.Worker {
        constructor(...args) {
          super(...args);
          spawned += 1;
          this.on("error", (error) => { throw error; });
        }
        postMessage(message) { if (delivering) super.postMessage(message); }
      };
      syncBuiltinESMExports();
      const { startLocalPlane } = await import(${source("../src/local-plane.ts")});
      const { serveProjection } = await import(${source("../src/local-plane/projection-serve.ts")});
      const plane = await startLocalPlane({ port: ${await freePort()}, assetsDirectory: null });
      const answered = await fetch(plane.url + "/overview?days=7");
      await answered.arrayBuffer();
      delivering = false;
      const closed = new Promise((resolve, reject) => {
        plane.server.once("request", () => plane.close().then(resolve, reject));
      });
      const dropped = await fetch(plane.url + "/overview?days=30").catch(() => "dropped");
      await closed;
      delivering = true;
      const directory = process.env.SEORAK_DIR;
      void serveProjection("overview", directory, { rangeDays: 90 }, (nowMs) => ({
        kind: "overview", directory, nowMs, rangeDays: 90, archivedRepoIds: [],
      }), () => { throw new Error("folded on the main thread"); });
      process.stdout.write([answered.status, dropped, spawned].join(" "));
    `);
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", script],
      {
        env: { ...process.env, SEORAK_DIR: directory, SEORAK_CONTROL_DIR: directory },
        stdio: ["ignore", "pipe", "pipe"],
        // Ends a process that never exits when this test times out. A shorter limit
        // of its own would mistake a slow start on a busy machine for that.
        signal,
        killSignal: "SIGKILL",
      },
    );
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    const [code, killedBy] = await once(child, "close");
    expect({ output, code, killedBy }).toEqual({
      output: "200 dropped 2",
      code: 0,
      killedBy: null,
    });
  });
});
