/**
 * `clean` through a tool's own prune (ADR 011 A2): the runner has checked the
 * item, and runs the one command `pruneCommand` (resources/prune-tool.ts)
 * names for it, once.
 *
 * The command is an argument array, never a shell string: a trusted binary's
 * real path, then its declaration's arguments with the item's own absolute
 * path pinned as one whole argument. It starts in `/`, in the minimal
 * environment (exec.ts: a fixed PATH, HOME and the C locale, nothing else of
 * the runner's), as a process group of its own that is killed whole at its
 * time bound. Its output is read only up to a cap, and never kept.
 *
 * Nothing here removes or measures anything: what the tool removed is its
 * own to know. A prune is never a drain (drained.ts), and the item's new size
 * shows at its next measure, within a day.
 *
 * A tool stopped at its bound leaves what it removed removed; uv writes its
 * cache so that the next prune finishes what one cut short.
 */
import { runCapture } from "../resources/platform/exec.ts";
import type { PruneCommand } from "../resources/prune-tool.ts";

/** How long one prune may run. The runner starts it only with this much still left of its budget. */
export const TOOL_PRUNE_TIMEOUT_MS = 30_000;

/** The most output a prune may write before it is stopped as failed. */
const PRUNE_OUTPUT_MAX_BYTES = 1024 * 1024;

/**
 * How much earlier than its bound a stopped tool still counts as stopped at
 * it: the timer runs on the event loop's cached clock, which can trail the
 * monotonic one by a millisecond or so.
 */
const TIMER_SLACK_MS = 5;

export type PruneResult =
  | { kind: "pruned"; exitStatus: 0 }
  | { kind: "prune_failed"; exitStatus: number | null; error: string }
  | { kind: "prune_timeout"; error: string };

/** Run `command` once, in at most `timeoutMs`, and say how it ended. */
export async function runPrune(command: PruneCommand, timeoutMs: number): Promise<PruneResult> {
  const started = performance.now();
  const answer = await runCapture(command.file, command.args, { timeoutMs, cwd: "/", maxBytes: PRUNE_OUTPUT_MAX_BYTES });
  if (answer === null) {
    if (performance.now() - started >= timeoutMs - TIMER_SLACK_MS) {
      return { kind: "prune_timeout", error: "the tool took longer than its bound and was stopped; what it removed stays removed" };
    }
    return { kind: "prune_failed", exitStatus: null, error: "the tool could not start, wrote past its output bound, or was killed before it exited" };
  }
  if (answer.status !== 0) return { kind: "prune_failed", exitStatus: answer.status, error: `the tool stopped with exit status ${answer.status}` };
  return { kind: "pruned", exitStatus: 0 };
}
