import { setTimeout as delay } from "node:timers/promises";

/** An older daemon that is slow to leave has let go of the port after a few seconds. */
const FIRST_PAUSE_MS = 1_000;
/** Another program can keep it for hours. */
const LONGEST_PAUSE_MS = 30_000;

export function isPortTaken(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "EADDRINUSE";
}

/**
 * What `open` gives once the port it found taken is free, or null when `signal` comes
 * first. Any other failure than a taken port is the caller's.
 */
export async function openWhenFree<T>(
  open: () => Promise<T>,
  signal: AbortSignal,
  pause: (ms: number) => Promise<void> = (ms) => delay(ms, undefined, { signal }),
): Promise<T | null> {
  for (let ms = FIRST_PAUSE_MS; ; ms = Math.min(2 * ms, LONGEST_PAUSE_MS)) {
    try {
      await pause(ms);
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    }
    if (signal.aborted) return null;
    try {
      return await open();
    } catch (error) {
      if (!isPortTaken(error)) throw error;
    }
  }
}
