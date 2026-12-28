/**
 * hook-purge-race.test.ts: real hook processes against a real purge, with no
 * lock between them.
 *
 * Sixteen processes capture without pause until the purge revokes them. Every
 * event a hook was told is stored must be in the directory the purge deletes,
 * which proves the purge waited for that hook. After both sides are done only
 * the lifecycle record may exist. A state directory that comes back, a lease
 * left behind, or a hook that reports an event the purge never saw is the race
 * this file exists to catch.
 */
import { fork, type ChildProcess } from "node:child_process";
import { on, once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readCaptureFailure } from "../src/capture-failure.ts";
import {
  acquireCollectorLifecycleLock,
  activateCollectorState,
  advanceCollectorPurge,
  beginCollectorPurge,
  claimCollectorState,
  planCollectorPurge,
  purgeCollectorStateAfterHooks,
  resolveCollectorLifecyclePaths,
  type CollectorLifecyclePaths,
  type LifecycleEnvironment,
} from "../src/collector-lifecycle.ts";
import { openLocalHistory } from "../src/local-store/schema.ts";
import { resolveEventLogPathContext } from "../src/paths.ts";

const HOOKS = 16;
const ROUNDS = 8;
const PROBE = new URL("./support/hook-capture-probe.mjs", import.meta.url);

type ProbeMessage =
  | { kind: "ready" }
  | { kind: "capturing" }
  | { kind: "revoked"; captured: string[] }
  | { kind: "failed"; message: string };

interface Probe {
  child: ChildProcess;
  /** Queued, because two messages can arrive while the purge blocks this process. */
  messages: AsyncIterator<[ProbeMessage]>;
}

let root: string;
const probes: Probe[] = [];

async function nextMessage({ messages }: Probe): Promise<ProbeMessage> {
  const next = await messages.next();
  if (next.done === true) throw new Error("a hook probe exited early");
  return next.value[0];
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "seorak-hook-purge-race-"));
  for (let index = 0; index < HOOKS; index++) {
    const child = fork(PROBE, {
      execArgv: ["--experimental-strip-types", "--no-warnings"],
    });
    probes.push({
      child,
      messages: on(child, "message", { close: ["exit"] }) as AsyncIterator<[ProbeMessage]>,
    });
  }
  await Promise.all(probes.map(nextMessage));
});

afterAll(async () => {
  await Promise.all(
    probes.splice(0).map(async ({ child }) => {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }),
  );
  rmSync(root, { recursive: true, force: true });
});

function storedIds(directory: string): string[] {
  const history = openLocalHistory(directory);
  try {
    const rows = history.prepare("SELECT event_id FROM local_event").all();
    return rows.map((row) => String((row as { event_id: unknown }).event_id));
  } finally {
    history.close();
  }
}

/**
 * The steps of `seorak uninstall --purge`, without the machine-wide ones and
 * without the command's deadline, which a loaded machine could pass.
 */
async function purge(
  paths: CollectorLifecyclePaths,
  environment: LifecycleEnvironment,
): Promise<{ events: string[]; gap: string }> {
  let removed = { events: [] as string[], gap: "unread" };
  const release = acquireCollectorLifecycleLock(paths);
  try {
    planCollectorPurge(paths, environment);
    beginCollectorPurge(paths);
    advanceCollectorPurge(paths, "hooks-removed");
    const removeDirectory = (tombstone: string) => {
      const failure = readCaptureFailure(resolveEventLogPathContext(tombstone));
      removed = {
        // Not from the event log: a hook that waited in vain for it stores its event without a line.
        events: storedIds(tombstone),
        gap: failure.kind === "current" ? failure.snapshot.reason : failure.kind,
      };
      rmSync(tombstone, { recursive: true });
    };
    await expect(
      purgeCollectorStateAfterHooks(paths, environment, { removeDirectory }, Infinity),
    ).resolves.toBe("purged");
  } finally {
    release();
  }
  return removed;
}

describe("a purge against parallel hooks", () => {
  it("waits for every hook that captures and is never undone by one that does not", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const sandbox = join(root, `round-${round}`);
      const state = join(sandbox, "state");
      const control = join(sandbox, "control");
      const environment = { homeDir: join(sandbox, "home"), controlDir: control };
      mkdirSync(sandbox);
      const paths = resolveCollectorLifecyclePaths(state, environment);
      claimCollectorState(paths, environment);
      activateCollectorState(paths);

      const capturing = probes.map(nextMessage);
      probes.forEach(({ child }, index) =>
        child.send({ stateDir: state, controlDir: control, sessionId: `session-${index}` }),
      );
      // Later rounds start with fewer hooks known to be at work, so the purge
      // also meets hooks that are only just beginning.
      await Promise.all(capturing.slice(0, HOOKS - 2 * round));
      const finished = capturing.map(async (first, index) => {
        const message = await first;
        return message.kind === "capturing" ? nextMessage(probes[index]!) : message;
      });
      const removed = await purge(paths, environment);
      const outcomes = await Promise.all(finished);

      expect(outcomes.filter(({ kind }) => kind !== "revoked")).toEqual([]);
      const captured = outcomes.flatMap((outcome) =>
        outcome.kind === "revoked" ? outcome.captured : [],
      );
      expect(captured.length).toBeGreaterThan(0);
      expect(removed.events.sort()).toEqual(captured.sort());
      // A purge must make no hook record a gap. A machine that stalls one writer
      // for as long as the others wait for the event log still can.
      expect(["missing", "event-log-lock-timeout"]).toContain(removed.gap);
      expect(readdirSync(sandbox)).toEqual(["control"]);
      expect(readdirSync(control)).toEqual([`${paths.stateKey}.json`]);
    }
  });
});
