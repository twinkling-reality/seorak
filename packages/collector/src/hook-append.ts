import type { AccountRef, SessionEvent } from "@seorak/types";
import { resolveHookAccountRef } from "./accounts/hook-ref.ts";
import type { CanonicalInput } from "./adapters/types.ts";
import { appendEvent, storeWithoutLine, type AppendLocalOptions } from "./append.ts";
import { recordCaptureFailure } from "./capture-failure.ts";
import {
  acquireHookCaptureLease,
  readCollectorCaptureRevocation,
  resolveCollectorLifecyclePaths,
} from "./collector-lifecycle.ts";
import { EventLogLockTimeoutError } from "./event-log.ts";
import { hookCaptureEnabled } from "./hook-capture.ts";
import {
  resolveEventLogPathContext,
  type EventLogPathContext,
} from "./paths.ts";
import { collectorDir } from "./paths.ts";

export type HookEventAppender = (
  event: SessionEvent,
  options?: AppendLocalOptions,
) => Promise<boolean>;

/**
 * Enter before parsing or deriving a hook event; held until process exit.
 *
 * The single gate every installed hook entry passes through, and therefore the
 * one place a refusal belongs: every hook executable calls this FIRST and exits
 * 0 on `null`, whichever event it is bound to. Refusing here rather than at the
 * appender is what keeps a refusal whole. A per-event check would let a
 * session start and never end, or record tool calls with no session, and a
 * half-captured session is worse than none.
 *
 * `SEORAK_CAPTURE=0` is checked before any path is resolved, so a refused
 * invocation reads no payload, shells out to no `git`, and does not so much as
 * create the collector state directory.
 *
 * `null` means opted out or purged, the only two ways a hook may quietly drop
 * the event it was run for. A lease that cannot be published is recorded as a
 * capture failure and stays a process failure.
 */
export async function acquireHookInvocationLease(): Promise<
  (() => void) | null
> {
  if (!hookCaptureEnabled()) return null;
  const directory = collectorDir();
  try {
    return await acquireHookCaptureLease(
      resolveCollectorLifecyclePaths(directory),
    );
  } catch (error) {
    await recordCaptureFailure(
      resolveEventLogPathContext(directory),
      "hook-lease-failed",
    ).catch(() => {});
    throw error;
  }
}

/**
 * Run what a hook does once it holds its lease. Reading the payload, deriving an
 * event from it, and appending it can each throw. The event is then gone, or is
 * in the history, which commits first, and as a rule gets its line in the event
 * log from the next writer. The process failure tells the host. The marker tells
 * the developer, who may never see the host's hook output.
 */
export async function recordingHookFailure(
  capture: () => Promise<void>,
): Promise<void> {
  try {
    await capture();
  } catch (error) {
    await recordCaptureFailure(resolveEventLogPathContext(), "hook-failed").catch(
      () => {},
    );
    throw error;
  }
}

/**
 * The event a builder made of the payload. A payload that names the event can
 * still lack what the event needs, and then the builder has nothing to return.
 * The host did send that event, so it must not end as quietly as input that
 * names no event at all.
 */
export function requireHookEvent<E extends SessionEvent>(event: E | undefined): E {
  if (event === undefined) {
    throw new Error(
      "hook input names an event but lacks a usable session id or another field it needs.",
    );
  }
  return event;
}

/**
 * One hook invocation owns one immutable collector path context. A lock timeout
 * is the only append failure a hook may contain: this event and the next ones go
 * to the history without their lines. When the history does not take them either,
 * it records a durable, content-free gap. Both let the host session continue.
 * Validation, permissions, and every other filesystem failure remain explicit
 * process failures.
 */
export function createHookEventAppender(
  paths: EventLogPathContext = resolveEventLogPathContext(),
): HookEventAppender {
  let timedOut = false;
  let lost = false;
  return async (
    event: SessionEvent,
    options?: AppendLocalOptions,
  ): Promise<boolean> => {
    // Not the fail-closed gate, which reads a broken record as a purge. A hook
    // that ends quietly has to know that it was one.
    if (lost || readCollectorCaptureRevocation(paths.directory)) return false;
    if (!timedOut) {
      try {
        await appendEvent(event, paths, options);
        return true;
      } catch (error) {
        if (!(error instanceof EventLogLockTimeoutError)) throw error;
        timedOut = true;
      }
    }
    if (storeWithoutLine(event, paths, options)) return true;
    lost = true;
    await recordCaptureFailure(paths, "event-log-lock-timeout");
    return false;
  };
}

/**
 * Resolve an optional opaque `accountRef` for non-start hook events so sessions
 * that started before profile registration are attributed in `local_session_account`
 * inside the same SQLite append transaction with zero extra DB opens.
 */
export function resolveHookFallbackAccountRef(
  input: Pick<CanonicalInput, "agent" | "accountRef" | "transcriptPath">,
  paths: EventLogPathContext = resolveEventLogPathContext(),
): AccountRef | undefined {
  if (input.accountRef) return input.accountRef;
  try {
    return resolveHookAccountRef({
      agent: input.agent ?? "claude-code",
      argv: process.argv,
      env: process.env,
      ...(input.transcriptPath !== undefined ? { transcriptPath: input.transcriptPath } : {}),
      directory: paths.directory,
    });
  } catch {
    return undefined;
  }
}
