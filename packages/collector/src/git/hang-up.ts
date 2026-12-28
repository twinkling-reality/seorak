/**
 * hang-up.ts: a git that ended because its terminal was closed.
 *
 * A closed terminal sends SIGHUP to every process in it. The hook that ends a session lives
 * on, and without an answer from git it would store that nothing was changed.
 */

/** How often a git that only reads runs again when SIGHUP ended it. The terminal and its shell
 *  can each send one. */
const RUNS_AGAIN = 2;

export function pastHangUps<R extends { signal: string | null }>(run: () => R): R {
  let result = run();
  for (let again = 0; again < RUNS_AGAIN && result.signal === "SIGHUP"; again++) result = run();
  return result;
}

/** The same for a git that is awaited. `start` runs it, and calls `again` when SIGHUP ended it.
 *  That says whether it runs once more. */
export function startPastHangUps(start: (again: () => boolean) => void): void {
  let left = RUNS_AGAIN;
  const again = (): boolean => {
    if (left === 0) return false;
    left -= 1;
    try {
      start(again);
      return true;
    } catch {
      return false; // It could not be started.
    }
  };
  start(again);
}
