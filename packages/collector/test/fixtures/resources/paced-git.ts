/**
 * A git that takes a set time on a clock only the test moves, for the tests
 * of a row's one git deadline (git-evidence.ts gitCaller). Each call's budget
 * is recorded, so a test asserts the exact time every call started with, and
 * no assertion reads wall time: a busy machine slows real git, never the
 * test's clock.
 */
import { runGit } from "../../../src/resources/git.ts";
import type { GitEvidenceSources } from "../../../src/resources/git-evidence.ts";

/** Real git's own timeout here: long enough that it only has to answer at all. */
export const REAL_GIT_TIMEOUT_MS = 60_000;

export interface ManualClock {
  now: () => number;
  advance: (ms: number) => void;
}

/** A clock that moves only when `advance` moves it. */
export function manualClock(start = 1_000_000): ManualClock {
  let at = start;
  return {
    now: () => at,
    advance: (ms) => {
      at += ms;
    },
  };
}

export interface PacedCall {
  dir: string;
  args: readonly string[];
  /** The budget gitCaller gave this call: what the row's deadline had left. */
  timeoutMs: number;
}

export interface PacedGit {
  run: GitEvidenceSources["run"];
  /** Every call that ran, in order. A call made at or past the deadline never gets here. */
  calls: () => PacedCall[];
  timeouts: () => number[];
}

/**
 * Stands in for a git that takes `takesMs` on `clock`, for each call `paced`
 * picks (every call when none is given). A paced call given less than that is
 * cut off at its timeout: the clock moves by the timeout and the answer is
 * null. One given enough is asked of real git, and the clock moves by
 * `takesMs`. A call not paced is asked of real git and takes no time.
 */
export function pacedGit(clock: ManualClock, takesMs: number, paced: (dir: string, args: readonly string[]) => boolean = () => true): PacedGit {
  const calls: PacedCall[] = [];
  return {
    async run(dir, args, options) {
      calls.push({ dir, args, timeoutMs: options.timeoutMs });
      const slow = paced(dir, args);
      if (slow && options.timeoutMs < takesMs) {
        clock.advance(options.timeoutMs);
        return null;
      }
      const answer = await runGit(dir, args, { ...options, timeoutMs: REAL_GIT_TIMEOUT_MS });
      if (slow) clock.advance(takesMs);
      return answer;
    },
    calls: () => [...calls],
    timeouts: () => calls.map((call) => call.timeoutMs),
  };
}
