/**
 * Owns a worker thread that builds the local plane's projections.
 *
 * Three properties matter here, and each is a decision rather than a default.
 *
 * ONE persistent worker, spawned on first use. Spawning costs tens of
 * milliseconds and loading the projection module costs more, so a worker per
 * request would hand back a slice of what moving off the main thread just won.
 * A single worker also serialises builds, which is what we want: two concurrent
 * folds over the same 244MB history would compete for the same pages.
 *
 * The plane has two of these: one for windows, and one for the reads of one session,
 * which would otherwise wait seconds behind a 90-day window for an answer that takes a
 * tenth of one. That one is given an `idleMs`, and ends once it has had nothing to do
 * for that long, because a thread costs about 36 MB and few people read runs all day.
 *
 * SINGLE-FLIGHT by key. The dashboard polls every 30s, but several widgets and
 * several tabs can ask at once, and a build outlasts the gap between them. Two
 * callers asking the same question share one build instead of queueing two.
 *
 * FALLS BACK INLINE ON FAILURE, never on slowness. If the worker cannot spawn,
 * errors, exits, or never says that it listens, the caller builds on the main
 * thread exactly as it did before this file existed. That is a return to the old behaviour rather than an
 * outage, which is the right way for an optimisation to fail. Slowness is waited
 * out instead, for the reason recorded below. A thread that was closed is not a
 * failure either: it rejects with `ProjectionThreadClosedError`, so a caller can
 * drop the build instead of folding it in the middle of a shutdown.
 */

import { existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
  LocalReplayTooLargeError,
  LocalSessionOutcomeTooLargeError,
} from "./local-projection.ts";
import { historyUpgradeAllowed } from "./local-store/schema.ts";
import { collectorPackageRoot } from "./package-layout.ts";
import type {
  ProjectionJob,
  ProjectionWorkerRequest,
  ProjectionWorkerResponse,
  ProjectionWorkerMessage,
} from "./local-projection-worker.ts";

/**
 * There is deliberately NO build timeout.
 *
 * The first version had one, at 30s, after which the caller rebuilt inline. That
 * is worse than having no worker at all, and it was measured: while the codex
 * tailer was saturating this process with I/O, a 7-day overview waited out the
 * whole timeout and THEN folded again on the main thread, so the request passed
 * 60s where an inline-only build would have answered sooner. A timeout on a
 * slow-but-progressing build converts slowness into duplicated work.
 *
 * The fallback therefore fires on FAILURE and never on slowness. A worker that
 * cannot spawn, that errors, or that exits fails its pending requests at once
 * and those callers build inline. A worker that is merely slow is waited for,
 * because it is going to produce the answer and racing it wins nothing. Nor does a
 * worker that hangs in a fold look any different from here, and the same fold on this
 * thread would hang the capture as well.
 *
 * Loading is another matter, because it folds nothing. The worker's file can be of
 * another version than this process, when a package is installed under a running
 * daemon, and the one of 0.3.0 never says that it is ready. Loading takes 0.2 to 0.5 s
 * on a cloud Linux machine. After a worker that did not get ready, builds go inline at
 * once for a while, so that only one of them in ten minutes waits this long.
 */
const READY_MS = 15_000;
const RETRY_AFTER_MS = 10 * 60_000;

/**
 * Where the worker entry actually lives, which is not the same place twice.
 *
 * `new Worker(new URL("./local-projection-worker.ts", import.meta.url))` is the
 * obvious spelling and it is wrong for the shipped package. esbuild does not
 * follow `new Worker(new URL(...))`, so that file is never emitted, and in a
 * bundle `import.meta.url` points into `dist/chunks/` rather than at a sibling
 * of the source. The published collector would have spawned nothing, fallen back
 * inline through the catch below, and looked exactly like a working build while
 * doing none of this. So the entry is resolved from the package root the same
 * way `collectorExecutableDirectory` resolves hooks and the daemon, and the
 * build emits `local-projection-worker` as its own entry point.
 *
 * Returns null when neither layout has it, which the caller treats as "no
 * worker" and answers inline.
 */
export function projectionWorkerEntry(
  moduleUrl: string = import.meta.url,
): string | null {
  let packageRoot: string;
  try {
    packageRoot = collectorPackageRoot(moduleUrl);
  } catch {
    return null;
  }
  const modulePath = relative(packageRoot, fileURLToPath(moduleUrl));
  const bundled =
    modulePath === "dist" || modulePath.startsWith(`dist${sep}`);
  const candidate = bundled
    ? join(packageRoot, "dist", "local-projection-worker.mjs")
    : join(packageRoot, "src", "local-projection-worker.ts");
  return existsSync(candidate) ? candidate : null;
}

/** What a build asks of the worker, made when the worker is free to start on it. */
export type ProjectionJobAtStart = () => ProjectionJob;

interface Build {
  job: ProjectionJobAtStart;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** The thread was closed on purpose, before or while it held this build. */
export class ProjectionThreadClosedError extends Error {
  constructor() {
    super("projection thread closed");
    this.name = "ProjectionThreadClosedError";
  }
}

/** The error the worker met, as this thread would have met it. */
function workerError(response: ProjectionWorkerResponse & { ok: false }): Error {
  const { message, tooLarge } = response;
  if (tooLarge === undefined) return new Error(message);
  const TooLargeError =
    tooLarge.kind === "replay" ? LocalReplayTooLargeError : LocalSessionOutcomeTooLargeError;
  return new TooLargeError(tooLarge.projectedRows, tooLarge.rowBudget);
}

/**
 * One worker and the queue in front of it. The queue is kept on this side, and a
 * worker is given one job at a time, because a job names the instant its window ends
 * at. A fold leaves out a session whose newest event is later than that, so a job
 * made when it was asked for, and folded after a wait, would lose every session that
 * went on working meanwhile.
 *
 * The price is one message each way between two builds, during which the worker is
 * idle. While this thread is busy with something else, that takes as long as it does.
 */
export class ProjectionThread {
  #worker: Worker | null = null;
  /** Whether that worker has loaded and listens. */
  #ready = false;
  /** Runs while that worker loads. */
  #loading: NodeJS.Timeout | null = null;
  /** No worker is started before this, on the clock of `performance.now()`. */
  #retryAtMs = 0;
  readonly #readyMs: number;
  #nextId = 1;
  readonly #waiting: Build[] = [];
  /** The one build the worker has. */
  #running: (Build & { id: number }) | null = null;
  readonly #inFlight = new Map<string, Promise<unknown>>();
  readonly #idleMs: number | null;
  #idle: NodeJS.Timeout | null = null;
  #closed = false;

  constructor(options: { idleMs?: number; readyMs?: number } = {}) {
    this.#idleMs = options.idleMs ?? null;
    this.#readyMs = options.readyMs ?? READY_MS;
  }

  /** Spawn on demand. A daemon that never serves an overview never pays for a
   *  second thread, and a worker that died is replaced on the next request. */
  #ensureWorker(): Worker | null {
    if (this.#worker !== null) return this.#worker;
    if (performance.now() < this.#retryAtMs) return null;
    const entry = projectionWorkerEntry();
    if (entry === null) return null;
    let worker: Worker;
    try {
      worker = new Worker(entry);
    } catch {
      return null;
    }
    worker.on("message", (message: ProjectionWorkerMessage) => {
      if (this.#worker !== worker) return;
      if ("ready" in message) {
        this.#ready = true;
        clearTimeout(this.#loading ?? undefined);
      } else if (this.#running?.id === message.id) {
        const { resolve, reject } = this.#running;
        this.#running = null;
        if (message.ok) resolve(message.value);
        else reject(workerError(message));
      }
      this.#startNext();
    });
    // A worker that errors or exits takes the build it had with it. Failing that
    // build explicitly is what lets its caller fall back inline. With no timeout,
    // this is the ONLY thing that ends a wait for an answer that is never coming,
    // so it must fire on both events rather than just on error. The second one
    // finds a replacement, or nothing, and has no say in it.
    const abandon = (reason: string): void => {
      if (this.#worker !== worker) return;
      const loaded = this.#ready;
      const running = this.#running;
      this.#worker = null;
      this.#ready = false;
      this.#running = null;
      clearTimeout(this.#loading ?? undefined);
      running?.reject(new Error(reason));
      // The builds behind it go to a replacement. A worker that never got as far as
      // listening would be replaced for ever, so there they fall back as well.
      if (loaded) this.#startNext();
      else this.#rejectWaiting(new Error(reason));
    };
    worker.on("error", (error) => abandon(error.message));
    worker.on("exit", () => abandon("projection worker exited"));
    this.#loading = setTimeout(() => {
      // This thread may have been busy for all that time, with the message waiting.
      setImmediate(() => {
        if (this.#worker !== worker || this.#ready) return;
        this.#retryAtMs = performance.now() + RETRY_AFTER_MS;
        abandon("projection worker did not get ready");
        void worker.terminate();
      });
    }, this.#readyMs).unref();
    // Do not hold the process open for this thread. The daemon's lifetime is
    // decided by its server and its timers, never by a cache warmer.
    worker.unref();
    this.#worker = worker;
    return worker;
  }

  /**
   * Build off the main thread. Rejects rather than throwing synchronously, so
   * every failure path reaches the caller's inline fallback the same way.
   */
  build(job: ProjectionJobAtStart, key: string): Promise<unknown> {
    const existing = this.#inFlight.get(key);
    if (existing !== undefined) return existing;
    const promise = this.#enqueue(job).finally(() => {
      this.#inFlight.delete(key);
      this.#endWhenIdle();
    });
    this.#inFlight.set(key, promise);
    return promise;
  }

  /** Nothing is lost with the worker: it holds no build then, and the next one spawns
   *  another. */
  #endWhenIdle(): void {
    if (this.#idleMs === null || this.#closed || !this.#isIdle()) return;
    clearTimeout(this.#idle ?? undefined);
    this.#idle = setTimeout(() => {
      if (!this.#isIdle()) return;
      const worker = this.#worker;
      this.#worker = null;
      this.#ready = false;
      void worker?.terminate();
    }, this.#idleMs).unref();
  }

  #isIdle(): boolean {
    return this.#running === null && this.#waiting.length === 0;
  }

  #enqueue(job: ProjectionJobAtStart): Promise<unknown> {
    if (this.#closed) return Promise.reject(new ProjectionThreadClosedError());
    clearTimeout(this.#idle ?? undefined);
    return new Promise<unknown>((resolve, reject) => {
      this.#waiting.push({ job, resolve, reject });
      this.#startNext();
    });
  }

  #startNext(): void {
    while (this.#running === null && this.#waiting.length > 0) {
      const worker = this.#ensureWorker();
      if (worker === null) {
        this.#rejectWaiting(new Error("projection worker unavailable"));
        return;
      }
      if (!this.#ready) return;
      const build = this.#waiting.shift()!;
      const id = this.#nextId++;
      try {
        const message: ProjectionWorkerRequest = {
          id,
          job: build.job(),
          mayUpgradeHistory: historyUpgradeAllowed(),
        };
        worker.postMessage(message);
        this.#running = { ...build, id };
      } catch (error) {
        build.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  #rejectWaiting(error: Error): void {
    for (const { reject } of this.#waiting.splice(0)) reject(error);
  }

  /** Shutdown seam. Idempotent, and safe to call with builds outstanding: they
   *  are rejected as closed here, before the exit handler can report the same
   *  builds as a worker that died and send their callers to fold inline. */
  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#idle ?? undefined);
    clearTimeout(this.#loading ?? undefined);
    const worker = this.#worker;
    this.#worker = null;
    this.#running?.reject(new ProjectionThreadClosedError());
    this.#running = null;
    this.#rejectWaiting(new ProjectionThreadClosedError());
    if (worker === null) return;
    await worker.terminate();
  }
}
