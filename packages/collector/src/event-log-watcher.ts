/**
 * event-log-watcher.ts: wakes the daemon when something is appended to events.jsonl.
 *
 * Without a watcher the daemon delivers only at its regular drain, which is minutes later.
 * A watcher can fail: the system limits how many there are, and one that works can report
 * an error at any time. Neither may end the daemon. It can also go silent, because it
 * follows a file and not a path: once that file is deleted or replaced, it says nothing
 * about the one that hooks write to now. The daemon's keep-alive loop calls `check`, which
 * watches again after any of that.
 */
import { watch } from "node:fs";
import { lstatOrNull } from "./fs-utils.ts";

/** What is needed of `fs.watch`, so that a test can stand in for it. */
export type WatchFile = (path: string, onChange: (event: string) => void) => {
  on(event: "error", listener: (error: Error) => void): unknown;
  close(): void;
};

const watchFile: WatchFile = (path, onChange) => watch(path, { persistent: true }, onChange);

/** Which file is at `path`, null when that cannot be said. */
function fileAt(path: string): string | null {
  const stats = lstatOrNull(path);
  return stats === null ? null : `${stats.dev}:${stats.ino}`;
}

export class EventLogWatcher {
  readonly #path: string;
  readonly #onChange: () => void;
  readonly #watch: WatchFile;
  #watcher: ReturnType<WatchFile> | null = null;
  /** The file that the watcher follows, null when there is none to rely on. */
  #file: string | null = null;
  #failureReported = false;
  #closed = false;

  constructor(path: string, onChange: () => void, watch: WatchFile = watchFile) {
    this.#path = path;
    this.#onChange = onChange;
    this.#watch = watch;
  }

  /** Watch the file that is at the path now, in place of the one watched so far. When that
   *  fails, the next `check` tries again. */
  rebind(): void {
    this.#release();
    if (this.#closed) return;
    // Asked first: if the file is replaced before the watcher exists, `check` notices.
    const file = fileAt(this.#path);
    try {
      this.#watcher = this.#watch(this.#path, (event) => {
        // The file was deleted or renamed, and its inode number may already be in use again.
        if (event === "rename") this.#file = null;
        this.#onChange();
      });
      this.#watcher.on("error", (error) => this.#fail(error));
    } catch (error) {
      this.#fail(error);
      return;
    }
    this.#file = file;
    // Nobody has reported what was appended before.
    this.#onChange();
  }

  /** Watch again if the watcher has failed, or follows a file that is not at the path now. */
  check(): void {
    if (this.#file !== fileAt(this.#path)) {
      this.rebind();
    } else {
      this.#failureReported = false;
    }
  }

  /** End for good. A watcher holds the event loop open by itself. */
  close(): void {
    this.#closed = true;
    this.#release();
  }

  #release(): void {
    this.#watcher?.close();
    this.#watcher = null;
    this.#file = null;
  }

  /** Give the watcher up, and say so once until one has worked from a check to the next. */
  #fail(error: unknown): void {
    this.#release();
    if (this.#failureReported) return;
    this.#failureReported = true;
    console.error(
      "[seorak/collector] cannot watch the event log, so new events wait for the regular drain until it can",
      error,
    );
  }
}
