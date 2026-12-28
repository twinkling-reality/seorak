/**
 * transcript-catch-up.ts: how the daemon reads a transcript that is far behind, as when Seorak
 * is set up beside an open thread. A poll takes a bounded number of rows from each, so that one
 * batch holds the loop only briefly. The next batch does not wait for the next poll.
 */
import { setTimeout as delay } from "node:timers/promises";

/** The pause between two batches, for the hooks and for what else the daemon does. */
const PAUSE_MS = 1_000;

/** What one batch of all transcripts left behind. */
export interface Batch {
  /** Rows that the next batch can read at once. */
  rowsLeft: boolean;
  /** Rows that wait for something: a git that was silent, or a store that did not take them. */
  isHeldUp: boolean;
}

/** Run `readBatch` until it leaves no rows behind that the next one could read, or `signal` ends it.
 *  Resolves to whether all rows are read then. */
export async function readUntilCaughtUp(
  readBatch: () => Promise<Batch>,
  signal: AbortSignal,
  pauseMs = PAUSE_MS,
): Promise<boolean> {
  while (true) {
    const { rowsLeft, isHeldUp } = await readBatch();
    if (!rowsLeft) return !isHeldUp;
    try {
      await delay(pauseMs, undefined, { signal });
    } catch {
      return false;
    }
  }
}
