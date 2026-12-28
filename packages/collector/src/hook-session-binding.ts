/**
 * What the SessionStart hook keeps beside a session on this machine and never puts
 * on an event: the launcher label and the host agent's pid. They stay out of
 * `./hook-append.ts` because every hook loads that module, and no other hook needs
 * the machine store or the `ps` reader.
 */
import { collectorCaptureRevoked } from "./collector-lifecycle.ts";
import { hookLauncherLabel } from "./hook-capture.ts";
import { recordLocalSessionPid } from "./local-machine-store.ts";
import { recordLocalSessionLauncher } from "./local-store/events.ts";
import {
  resolveEventLogPathContext,
  type EventLogPathContext,
} from "./paths.ts";
import {
  resolveHookHostAgentPid,
  type QueryPsPid,
} from "./session-pid.ts";

/**
 * Record the `SEORAK_LAUNCHER` label for a session whose `session.start` was just
 * appended. A no-op when no valid label is set or capture has been revoked.
 *
 * Unlike an event append, a failure here is contained completely: the label is
 * attribution, not a measurement, and a session that loses it reads as unlabeled
 * (unknown), which is still true. Failing the host's SessionStart over it would
 * trade a real session for a label.
 */
export function recordHookSessionLauncher(
  sessionId: string,
  paths: EventLogPathContext = resolveEventLogPathContext(),
): boolean {
  const label = hookLauncherLabel();
  if (label === undefined || collectorCaptureRevoked(paths.directory)) return false;
  try {
    return recordLocalSessionLauncher(sessionId, label, paths.directory);
  } catch {
    return false;
  }
}

/**
 * Record the host agent process `(pid, startedAtMs)` when `SessionStart` fires,
 * stepping past the transient `sh -c` the host runs the hook through. A resume
 * in a fresh process replaces the prior pid. Contained like the launcher label:
 * a session that loses its pid still counts as load, only unjoined.
 *
 * SessionStart only, so that PostToolUse runs no `ps`. A session that predates
 * this binding is joined by the daemon's unique host-process match instead.
 */
export function recordHookSessionPid(
  sessionId: string,
  paths: EventLogPathContext = resolveEventLogPathContext(),
  options?: { ppid?: number; nowMs?: number; queryPid?: QueryPsPid },
): boolean {
  if (collectorCaptureRevoked(paths.directory)) return false;
  try {
    const resolved = resolveHookHostAgentPid(options);
    if (resolved === null) return false;
    return recordLocalSessionPid(
      {
        sessionId,
        pid: resolved.pid,
        startedAtMs: resolved.startedAtMs,
        source: "hook",
      },
      {
        directory: paths.directory,
        ...(options?.nowMs === undefined ? {} : { nowMs: options.nowMs }),
        replaceExisting: true,
      },
    );
  } catch {
    return false;
  }
}
