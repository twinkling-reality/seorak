/**
 * Which processes belong to an app a catalog entry names, as the ledger and
 * the runner both judge them (ADR 011, `app_not_running` and
 * `app_restarted_since_staged`). One definition, so what the List calls "not
 * running" is what a run checks again.
 *
 * Names are command descriptors as the process sanitizer makes them: the
 * app's slug (`cursor`), or the slug and a role (`cursor:helper`,
 * `cursor:gpu`). Pure: no filesystem, no process table, no scanner state.
 * Callers pass a snapshot they took.
 */
import type { ProcessRecord, ProcessSnapshot } from "./platform/types.ts";

/**
 * A process's start time comes from `ps` elapsed time, good to about a
 * second; a start this close to a staged update's time, either way, says
 * nothing about which came first.
 */
export const RESTART_MARGIN_MS = 2_000;

/**
 * Whether a sanitized command descriptor is the app `name`, in any role:
 * the name itself, or the name followed by `:` (a role) or `-` (a renamed
 * copy such as `cursor-2`, a truncated helper such as `cursor-helper-r`, or a
 * companion such as `cursor-agent`). It errs toward running: a process that
 * may be the app holds its rows back.
 */
export function appProcessMatches(command: string, name: string): boolean {
  return name.length > 0 && (command === name || command.startsWith(`${name}:`) || command.startsWith(`${name}-`));
}

/** The processes in `snapshot` that are any of the named apps. */
export function appProcessesIn(snapshot: ProcessSnapshot, names: readonly string[]): ProcessRecord[] {
  return snapshot.processes.filter((process) => names.some((name) => appProcessMatches(process.command, name)));
}

/** Whether any of the named apps is running; null without a snapshot or without a name to look for. */
export function appRunning(snapshot: ProcessSnapshot | null, names: readonly string[]): boolean | null {
  if (snapshot === null || names.length === 0) return null;
  return appProcessesIn(snapshot, names).length > 0;
}

/**
 * Whether the app has restarted since an update was staged at `stagedAtMs`:
 * every one of its processes started more than RESTART_MARGIN_MS after it.
 * False when one started earlier. Null when one started within the margin
 * either way, when none is running (nothing says it restarted), without a
 * snapshot, or without a name to look for.
 */
export function appRestartedSince(snapshot: ProcessSnapshot | null, names: readonly string[], stagedAtMs: number): boolean | null {
  if (snapshot === null || names.length === 0 || !Number.isFinite(stagedAtMs)) return null;
  const processes = appProcessesIn(snapshot, names);
  if (processes.length === 0) return null;
  let unsure = false;
  for (const process of processes) {
    const after = process.startedAtMs - stagedAtMs;
    if (!Number.isFinite(after)) unsure = true;
    else if (after < -RESTART_MARGIN_MS) return false;
    else if (after <= RESTART_MARGIN_MS) unsure = true;
  }
  return unsure ? null : true;
}
