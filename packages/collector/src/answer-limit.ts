/** Between two looks whether a tool still hands over its answer. */
const LOOK_MS = 10;
/** The longest time a tool gets past its limit, for as long as it hands over its answer. */
const HANDOVER_MS = 250;

/**
 * Calls `giveUp` once a tool has had `limitMs`, and returns what calls that off.
 *
 * The answer of a tool that was in time can still be on its way then: a timer that is due
 * runs before what came in while this thread was busy is read, and a tool with more to say
 * than the pipe holds had to wait for the thread. So at the limit what is there is read
 * first, and while more comes the tool goes on, for a quarter of a second at most.
 */
export function atLimit(limitMs: number, bytesRead: () => number, giveUp: () => void): () => void {
  let isOver = false;
  let timer = setTimeout(() => {
    const last = performance.now() + HANDOVER_MS;
    const look = (seen: number): void => {
      setImmediate(() =>
        setImmediate(() => {
          if (isOver) return;
          const bytes = bytesRead();
          if (bytes === seen || performance.now() >= last) giveUp();
          else timer = setTimeout(look, LOOK_MS, bytes);
        }),
      );
    };
    look(bytesRead());
  }, limitMs);
  return () => {
    isOver = true;
    clearTimeout(timer);
  };
}

/** Thrown for a command that was ended before it answered, where that must not pass for a no. */
export class NoAnswer extends Error {}
