/**
 * A signal for one request: it aborts with `parent`, or after `timeoutMs` with the error
 * of `AbortSignal.timeout`.
 *
 * `AbortSignal.any([parent, AbortSignal.timeout(ms)])` does the same, but Node keeps a
 * reference to each such signal for as long as `parent` lives, and the signal itself too
 * when a listener is left on it. The parent here lives as long as the daemon. This one
 * lets go of `parent` when its time is over, also when the request ended long before:
 * nobody has to say when the last byte of an answer was read.
 */
export function signalWithTimeout(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  if (parent === undefined) return AbortSignal.timeout(timeoutMs);
  if (parent.aborted) return parent;
  const controller = new AbortController();
  const onParentAbort = (): void => {
    clearTimeout(timer);
    controller.abort(parent.reason);
  };
  const timer = setTimeout(() => {
    parent.removeEventListener("abort", onParentAbort);
    controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  }, timeoutMs);
  // Like AbortSignal.timeout: a time limit alone keeps no process alive.
  timer.unref();
  parent.addEventListener("abort", onParentAbort, { once: true });
  return controller.signal;
}
