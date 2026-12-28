import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

/**
 * What the daemon's heartbeat file says: the epoch-ms of the beat, and while old events
 * are imported how much of their log is read. The percent stands as two decimals of the
 * number (`1798104843201.42`), because a `seorak status` from before it was there reads the
 * file with `Number` and would take any other text for no heartbeat at all. That the
 * dashboard is not up stands as a third decimal, which one that knows the percent skips.
 */
export interface Beat {
  writtenMs: number;
  importedPercent?: number;
  /** The daemon runs, but could not open the port of the dashboard. */
  dashboardIsDown?: boolean;
}

const DASHBOARD_IS_DOWN = ".001";

/** How often the daemon beats, also while it imports, so `seorak status` can detect a
 *  wedged daemon (launchd KeepAlive restarts only on EXIT, never on a hang). */
export const HEARTBEAT_INTERVAL_MS = 30_000;

export function beatText({ writtenMs, importedPercent, dashboardIsDown }: Beat): string {
  return importedPercent === undefined
    ? `${writtenMs}${dashboardIsDown === true ? DASHBOARD_IS_DOWN : ""}`
    : `${writtenMs}.${String(importedPercent).padStart(2, "0")}`;
}

export function parseBeat(text: string): Beat | null {
  const value = Number(text.trim());
  if (!Number.isFinite(value)) return null;
  if (text.trim().endsWith(DASHBOARD_IS_DOWN)) {
    return { writtenMs: Math.floor(value), dashboardIsDown: true };
  }
  const importing = /^(\d+)\.(\d\d)$/.exec(text.trim());
  return importing === null
    ? { writtenMs: value }
    : { writtenMs: Number(importing[1]), importedPercent: Number(importing[2]) };
}

/** Longer than the daemon takes to write a beat. */
const REREAD_MS = 10;

/**
 * What the daemon last wrote to its heartbeat file, or null when absent or unparseable.
 * The CONTENT (not the mtime) is the timestamp, so an unrelated touch can't masquerade as
 * a live beat. The daemon writes the file in place, so one that does not hold a whole time
 * is read once more before it counts.
 */
export async function readBeat(path: string): Promise<Beat | null> {
  try {
    const text = readFileSync(path, "utf8");
    if (/^\d{13}/.test(text)) return parseBeat(text);
    await delay(REREAD_MS);
    return parseBeat(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Tells of an import at its first call and then once an interval, for a caller that has
 * just stored a part. None before that: a daemon that fails at every start would otherwise
 * look alive.
 */
export function importBeats(
  beat: (importedPercent: number) => Promise<void>,
  now: () => number = () => performance.now(),
): (read: number, size: number) => Promise<void> {
  let last: number | null = null;
  return async (read, size) => {
    if (last !== null && now() - last < HEARTBEAT_INTERVAL_MS) return;
    last = now();
    await beat(Math.min(99, Math.floor((100 * read) / size)));
  };
}
