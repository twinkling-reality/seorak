/** A stop that is seen at the nth look, counting from 1: what was at work before it is over. */
export function stoppedAtLook(nth: number): AbortSignal {
  let looks = 0;
  return {
    get aborted() {
      looks += 1;
      return looks >= nth;
    },
  } as AbortSignal;
}

/** A stop of the daemon that comes as soon as `done` is true, wherever the work is then. */
export function stoppedOnce(done: () => boolean): AbortSignal {
  const stop = new AbortController();
  const isAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;
  return Object.defineProperty(stop.signal, "aborted", {
    get() {
      if (!isAborted.call(stop.signal) && done()) stop.abort();
      return isAborted.call(stop.signal) as boolean;
    },
  });
}
