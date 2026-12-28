/**
 * How a plane request folds a window without holding the thread that answers
 * requests: `serveProjection` ties the memo, the single flight, the projection
 * thread and the inline fallback together. `serveSessionRead` does the same for a
 * read of one session, and `serveAccounts` for the accounts, which have no memo and
 * share no build.
 *
 * It is its own module so that a file `local-plane.ts` imports can serve a fold
 * through it without an import cycle.
 */
import { createHash } from "node:crypto";
import { buildLocalAccountsSnapshot, type AccountsSnapshot } from "../accounts-snapshot.ts";
import {
  ProjectionMemo,
  projectionMemoKey,
} from "../local-projection-cache.ts";
import {
  ProjectionThread,
  ProjectionThreadClosedError,
} from "../local-projection-thread.ts";
import {
  LocalReplayTooLargeError,
  LocalSessionOutcomeTooLargeError,
} from "../local-projection.ts";
import type { ProjectionJob } from "../local-projection-worker.ts";
import { openLocalHistory } from "../local-store.ts";

export interface MemoizedProjection<T = unknown> {
  readonly value: T;
  readonly body: Buffer;
  readonly etag: string;
  /** The instant the fold was dated by, which is when it started. */
  readonly computedAtMs: number;
}

const projectionMemo = new ProjectionMemo<MemoizedProjection>();
const inFlightProjections = new Map<string, Promise<MemoizedProjection>>();
let projectionThread = new ProjectionThread();
let sessionReadThread = newSessionReadThread();
let openPlanes = 0;
let unsharedBuilds = 0;

/**
 * What the second worker costs, on a cloud Linux machine: 0.2 s to start, some 65 MB
 * while it is up, and after the replay of a session of 200,000 events some 550 MB, which
 * V8 keeps until the worker ends. So it ends soon after the last read.
 */
function newSessionReadThread(): ProjectionThread {
  return new ProjectionThread({ idleMs: 10_000 });
}

/**
 * Keep the projection threads for one open plane, and return what lets it go.
 *
 * The daemon can serve a loopback and a self-hosted plane from one process and
 * both fold on the same threads, so they end with the last plane rather than with
 * the first to close. New ones take their place at that moment, unspawned until
 * something asks them for a build, because a closed one never folds again and a
 * plane can start in the same process later.
 *
 * Letting go twice counts once.
 */
export function holdProjectionThread(): () => Promise<void> {
  openPlanes += 1;
  let released: Promise<void> | null = null;
  return () => (released ??= releaseProjectionThread());
}

async function releaseProjectionThread(): Promise<void> {
  openPlanes -= 1;
  if (openPlanes > 0) return;
  // The memo knows a history by its folder and its newest event number. The next
  // plane can find another history there that has got to the same number.
  projectionMemo.clear();
  const closing = [projectionThread, sessionReadThread];
  projectionThread = new ProjectionThread();
  sessionReadThread = newSessionReadThread();
  await Promise.all(closing.map((thread) => thread.close()));
}

function serializeProjection<T>(value: T, computedAtMs: number): MemoizedProjection<T> {
  const body = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  const digest = createHash("sha256").update(body).digest("hex").slice(0, 16);
  return { value, body, etag: `"${digest}"`, computedAtMs };
}

/**
 * `memo: false` is for an answer that belongs to one request: it is neither
 * remembered nor looked up, and no other request joins its build. Equal parameters
 * do not make two requests one: the store's clock never goes back, so on a machine
 * whose own clock is behind it, requests minutes apart name the same instant, and
 * the later one has to see what was captured in between.
 *
 * `job` and `inline` are called when their fold starts, with the instant it is then,
 * and not when the request arrives: see `ProjectionThread`. Whatever an answer says
 * about its own time has to come from the call that produced it, and the inline one
 * is made after the other has failed.
 */
export async function serveProjection<T>(
  kind: ProjectionJob["kind"],
  directory: string | undefined,
  parameters: unknown,
  job: (nowMs: number) => ProjectionJob,
  inline: (nowMs: number) => T,
  options: { memo: boolean } = { memo: true },
): Promise<MemoizedProjection<T>> {
  const highWater = options.memo ? historyHighWater(directory) : null;
  const memoKey =
    highWater === null
      ? null
      : projectionMemoKey({ kind, directory, parameters, highWater });
  const coalesceKey = projectionMemoKey({
    kind,
    directory,
    parameters: options.memo ? parameters : { parameters, build: (unsharedBuilds += 1) },
    highWater: 0,
  });
  const nowMs = Date.now();
  if (memoKey !== null) {
    const hit = projectionMemo.get(memoKey, nowMs);
    if (hit !== null) return hit as MemoizedProjection<T>;
  }
  const existing = inFlightProjections.get(coalesceKey);
  if (existing !== undefined) {
    return (await existing) as MemoizedProjection<T>;
  }
  const buildPromise = (async (): Promise<MemoizedProjection> => {
    let value: T;
    let startedAtMs = nowMs;
    const atStart = () => (startedAtMs = Date.now());
    try {
      value = (await projectionThread.build(() => job(atStart()), coalesceKey)) as T;
    } catch (error) {
      // The last plane closed under this build, so nobody is waiting for it, and
      // folding it here would only hold up the rest of the shutdown.
      if (error instanceof ProjectionThreadClosedError) throw error;
      value = inline(atStart());
    }
    const serialized = serializeProjection(value, startedAtMs);
    if (memoKey !== null) {
      projectionMemo.set(memoKey, serialized.computedAtMs, serialized);
    }
    return serialized;
  })().finally(() => {
    if (inFlightProjections.get(coalesceKey) === buildPromise) {
      inFlightProjections.delete(coalesceKey);
    }
  });
  inFlightProjections.set(coalesceKey, buildPromise);
  return (await buildPromise) as MemoizedProjection<T>;
}

/**
 * One session's read, for the request that asked. A session over its row budget is
 * refused as the read itself refuses it, and is not read again here. It has a thread
 * of its own, so that it never waits for a window to fold.
 */
export async function serveSessionRead<T>(
  job: () => ProjectionJob & { sessionId: string },
  inline: () => T,
): Promise<T> {
  return await serveUnshared(job, inline);
}

/**
 * The accounts as they are when the read starts, so an answer to a change holds that
 * change. It goes to the thread of the session reads, where it waits for no window, but
 * for the session reads that were asked before it, and for a worker to start when the
 * last one has ended.
 */
export async function serveAccounts(
  options: { directory?: string; homeDir?: string },
  now: () => Date,
): Promise<AccountsSnapshot> {
  return await serveUnshared(
    () => ({
      kind: "accounts",
      directory: options.directory ?? null,
      homeDir: options.homeDir ?? null,
      nowMs: now().getTime(),
    }),
    () => buildLocalAccountsSnapshot({ ...options, now: now() }),
  );
}

async function serveUnshared<T>(job: () => ProjectionJob, inline: () => T): Promise<T> {
  try {
    return (await sessionReadThread.build(job, `unshared:${(unsharedBuilds += 1)}`)) as T;
  } catch (error) {
    if (
      error instanceof ProjectionThreadClosedError ||
      error instanceof LocalReplayTooLargeError ||
      error instanceof LocalSessionOutcomeTooLargeError
    ) {
      throw error;
    }
    return inline();
  }
}

function historyHighWater(directory: string | undefined): number | null {
  try {
    const database = openLocalHistory(directory);
    try {
      const row = database
        .prepare("SELECT COALESCE(MAX(local_seq), 0) AS high_water FROM local_event")
        .get() as { high_water?: unknown } | undefined;
      const value = Number(row?.high_water);
      return Number.isFinite(value) ? value : null;
    } finally {
      database.close();
    }
  } catch {
    return null;
  }
}
