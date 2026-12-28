/**
 * git-answers.ts: what a sweep does when git gives no answer, as on a machine that is busy. A
 * commit is walked once and a branch that lost commits is looked at once, so an answer that
 * did not come must not be read as "there is nothing". The sweep of the repository ends there,
 * passes nothing, and the next one asks again.
 *
 * What git refuses, as a commit that is not there any more, is an answer. A git that is too
 * slow in every sweep is not waited for without end: then the repository would get no credit.
 */
import { NoAnswer } from "./answer-limit.ts";

export class GitAnswers {
  /** How often the sweep went on without an answer. */
  missed = 0;
  readonly #most: number;
  readonly #stop: AbortSignal;

  /** The sweep goes on without `most` answers and ends at the next that does not come. Once
   *  `stop` is aborted, every question ends it. */
  constructor(most: number, stop: AbortSignal) {
    this.#most = most;
    this.#stop = stop;
  }

  /** What `read` says, null when git refuses it twice. */
  async ask<T>(read: (stop: AbortSignal) => Promise<T | null>): Promise<T | null> {
    try {
      for (const _time of ["first", "second"]) {
        const answer = await read(this.#stop);
        if (answer !== null) return answer;
      }
      return null;
    } catch (error) {
      if (!(error instanceof NoAnswer)) throw error;
      this.goWithout();
      return null;
    }
  }

  /** For what the credit would be wrong without. End the sweep here, unless git has been waited for long enough. */
  goWithout(): void {
    if (this.missed >= this.#most || this.#stop.aborted) throw new NoAnswer("git did not answer");
    this.missed += 1;
  }
}
