/**
 * shared-turn.ts: work that several parts of the daemon ask for and that must not run twice at
 * once. Whoever asks while it runs needs a run that begins later, and one serves them all.
 */
export function shareTurn<T>(work: () => Promise<T>): () => Promise<T> {
  let latest: Promise<unknown> = Promise.resolve();
  let waiting: Promise<T> | undefined;
  return () => {
    if (waiting !== undefined) return waiting;
    const turn = latest.then(() => {
      waiting = undefined;
      return work();
    });
    waiting = turn;
    latest = turn.catch(() => {}); // the one who asked hears of it
    return turn;
  };
}
