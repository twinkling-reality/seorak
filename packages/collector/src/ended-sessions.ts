/**
 * ended-sessions.ts: which repositories had a session that ended just now, or a turn of one, or
 * that did anything else and has a HEAD that moved, so that the daemon credits their commits then
 * and not only in its hourly sweep. A worktree is often removed once its work is merged, by
 * whoever looked at it or by the session itself, also within one turn. Where it was squashed,
 * nothing that is left says which commits the work was in, unless they were credited before.
 */
import { setTimeout as delay } from "node:timers/promises";
import { newestEventSeq, reposOfSessions } from "./local-store/events.ts";
import { openLocalHistory } from "./local-store/schema.ts";
import { loadRegistry } from "./registry.ts";
import { headLogs } from "./work-folders.ts";

/** How long a look waits for what else is reported with the end of a session. */
const SETTLE_MS = 1_000;

/** How many times as long as the last credit took it rests after it, so that sessions that end
 *  one after another, as those of a script, cost no more than a tenth of the time. The end of a
 *  session, after which its worktree can be removed, and a turn in a repository that was not in
 *  the last credit wait for a tenth of that, so with those it can be half of the time. */
const REST = 10;

/** No longer than this, because a credit can take long only by waiting for a sweep. */
const LONGEST_REST_MS = 60_000;

/** Credits the repositories with these ids, or all there are. */
type Credit = (repoIds: ReadonlySet<string> | null) => Promise<void>;

export class EndedSessions {
  readonly #credit: Credit;
  readonly #settleMs: number;
  readonly #longestRestMs: number;
  /** The newest event of the last look. Null before the first. */
  #seen: number | null = null;
  /** Repository to its HEAD logs just before it was last credited here. */
  readonly #heads = new Map<string, string>();
  #isAsked = false;
  /** The repositories to credit next, null for all, and whether that is urgent. */
  #due: Set<string> | null = new Set();
  #isUrgent = false;
  /** Those of the last credit, when it was over and the rest after it, in ms. */
  #last: { repoIds: Set<string> | null; at: number; restMs: number } = {
    repoIds: null,
    at: -Infinity,
    restMs: 0,
  };
  #atWork: Promise<void> | undefined;

  constructor(
    credit: Credit,
    {
      settleMs = SETTLE_MS,
      longestRestMs = LONGEST_REST_MS,
    }: { settleMs?: number; longestRestMs?: number } = {},
  ) {
    this.#credit = credit;
    this.#settleMs = settleMs;
    this.#longestRestMs = longestRestMs;
  }

  /** Credit the repositories of what sessions did since the last look, or all of them in
   *  the first, because sessions also end while no daemon runs. While one look is at work this
   *  asks it to look again and returns the same promise. Resolves when there is nothing left
   *  to do. */
  look(signal: AbortSignal): Promise<void> {
    this.#isAsked = true;
    this.#atWork ??= this.#work(signal).finally(() => {
      this.#atWork = undefined;
    });
    return this.#atWork;
  }

  async #work(signal: AbortSignal): Promise<void> {
    while ((this.#isAsked || this.#due?.size !== 0) && (await rest(this.#settleMs, signal))) {
      if (this.#isAsked) await this.#note();
      if (this.#due?.size === 0) continue;
      const restMs = this.#isUrgent ? this.#last.restMs / REST : this.#last.restMs;
      if (performance.now() - this.#last.at < restMs) continue;
      const repoIds = this.#due;
      this.#due = new Set();
      this.#isUrgent = false;
      const began = performance.now();
      await this.#credit(repoIds);
      const at = performance.now();
      this.#last = { repoIds, at, restMs: Math.min((at - began) * REST, this.#longestRestMs) };
    }
  }

  /** Add what sessions did since the last time to what is due. */
  async #note(): Promise<void> {
    this.#isAsked = false;
    const active = this.#active();
    if (active === null) this.#due = null;
    for (const { repoId, hasEnded, isOver } of active ?? allRepos()) {
      const heads = await headLogs(repoId);
      const before = this.#heads.get(repoId);
      this.#heads.set(repoId, heads);
      if (!hasEnded && (before === undefined || heads === before)) continue;
      this.#due?.add(repoId);
      this.#isUrgent ||= isOver || this.#last.repoIds?.has(repoId) === false;
    }
  }

  /** The repositories in which sessions did something since the last look, null when that is not
   *  known. */
  #active(): ReturnType<typeof reposOfSessions> | null {
    const database = openLocalHistory();
    try {
      const newest = newestEventSeq(database);
      const seen = this.#seen;
      this.#seen = newest;
      // The numbers only go back when the history was replaced.
      return seen !== null && newest >= seen ? reposOfSessions(database, seen) : null;
    } finally {
      database.close();
    }
  }
}

const allRepos = (): ReturnType<typeof reposOfSessions> =>
  Object.keys(loadRegistry()).map((repoId) => ({ repoId, hasEnded: true, isOver: true }));

/** Wait for `ms`. False once `signal` is aborted. */
async function rest(ms: number, signal: AbortSignal): Promise<boolean> {
  try {
    await delay(ms, undefined, { signal });
    return true;
  } catch {
    return false;
  }
}
