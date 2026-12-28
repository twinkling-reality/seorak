/**
 * tail-diff.ts: what the diff says about a run that a passive tailer (Antigravity,
 * OpenCode) follows. No such run tells the daemon that it ended, so its diff is read while
 * the conversation is quiet and kept in memory until the inferred end stores it.
 */
import {
  ABANDONED_THRESHOLD_MS,
  IDLE_THRESHOLD_MS,
  SESSION_ACTIVE_GAP_MS,
  type SessionHygieneFacts,
} from "@seorak/types";
import { forgetSessionStartGit, GIT_WAS_SILENT, momentumEnabled, readSessionStartGit } from "./git.ts";
import { readGitDiffHygiene, type WordOfAnEnd } from "./integrity/diff-hygiene.ts";
import { runScope } from "./integrity/new-files.ts";
import { hasHygieneWarning } from "./receipt-facts.ts";
import { HELD_CALL_LIMIT_MS } from "./tail-state.ts";

/** A conversation as its tailer knows it at one read position. */
interface TailedRun {
  sessionId: string;
  cwd: string | undefined;
  /** The edits that its receipt counts. Undefined when nobody counted them. */
  edits: number | undefined;
  /** Whether a call of the run has no result yet. */
  open: boolean;
}

/** What this daemon knows of the diff of one conversation. */
interface RunDiff {
  /** The time of the first row that no clean reading covers. */
  since?: string;
  /** The edits that the last clean end counted, and those of the last inspected one. */
  cleanEdits: number;
  inspectedEdits: number;
  /** The newest row noted, and the newest one that a clean end covers. */
  newest: string;
  cleanUntil?: string;
  /** Whether an end was stored after the newest row. */
  ended: boolean;
  /** What the diff said while the conversation was quiet at one read position. */
  reading?: { position: number; hygiene: SessionHygieneFacts; why?: WordOfAnEnd };
  /** The newest position that was to be read. Without a reading of it git was silent. */
  askedAt?: number;
}

/** In memory only: a restarted daemon does not know where an edited run began. */
const runs = new Map<string, RunDiff>();

/** The readings of one tick begin within 4 s of git, so that they end within 10 s. */
const GIT_MS_IN_A_TICK = 4_000;
let spent = { tickMs: Number.NaN, gitMs: 0 };

/**
 * Note a row that was read: the first that no clean reading covers begins the next diff. A
 * row that is read a second time, after its file or the tail state was lost, begins none.
 * Git knows where HEAD was only by the second, so a commit of the same one counts as older.
 */
export function noteRow(
  id: string,
  before: { at: string | null | undefined; edits: number | undefined },
  at: string | null | undefined,
): void {
  const run = runs.get(id);
  // After a cut, other rows can end at the same position.
  delete run?.reading;
  // A row without a time of its own cannot say where HEAD was.
  if (!at || at === before.at) return;
  if (run === undefined) {
    if (before.edits !== 0) return;
    runs.set(id, { since: at, cleanEdits: 0, inspectedEdits: 0, newest: at, ended: false });
    return;
  }
  if (run.cleanUntil !== undefined && Date.parse(at) <= Date.parse(run.cleanUntil)) return;
  if (!run.ended && Date.parse(at) - Date.parse(run.newest) >= ABANDONED_THRESHOLD_MS) {
    // An end was due before this row and nobody inferred it, because the daemon was off or
    // asleep. What happened in the folder meanwhile is not the work of this conversation.
    if (before.edits !== run.inspectedEdits) {
      runs.delete(id);
      return;
    }
    // Every edit so far is inspected. Only a shortcut that was found keeps its beginning.
    if (run.cleanEdits === run.inspectedEdits) delete run.since;
  }
  run.since ??= at;
  run.newest = at;
  run.ended = false;
}

/**
 * Read the diff of a run that has just gone quiet, once at each read position, and again at
 * the next poll where git did not answer. The inferred
 * end comes 30 minutes later, and by then the folder holds other work as well. A run with an
 * open call is still at work.
 */
export async function readDiffWhenQuiet(
  id: string,
  position: number,
  tailed: TailedRun,
  quietMs: number,
  tick: { nowMs: number; signal: AbortSignal | undefined },
): Promise<void> {
  if (!(quietMs >= IDLE_THRESHOLD_MS && quietMs <= SESSION_ACTIVE_GAP_MS)) return;
  const run = runs.get(id);
  if (run?.since === undefined || run.reading?.position === position) return;
  if (tailed.open || !tailed.edits || !tailed.cwd || !momentumEnabled()) return;
  run.askedAt = position;
  if (spent.tickMs !== tick.nowMs) spent = { tickMs: tick.nowMs, gitMs: 0 };
  if (tick.signal?.aborted || spent.gitMs >= GIT_MS_IN_A_TICK) return;
  const startedAt = performance.now();
  const edited = tailed.edits !== run.cleanEdits;
  let why: WordOfAnEnd | undefined;
  const scope = runScope(tailed.sessionId, run.since);
  const hygiene = await readGitDiffHygiene(tailed.cwd, run.since, edited, tick.signal, scope, (word) => {
    why = word;
  });
  spent.gitMs += performance.now() - startedAt;
  if (!tick.signal?.aborted && why !== GIT_WAS_SILENT) run.reading = { position, hygiene, ...(why && { why }) };
}

/** What the receipt of an end at `position` says of the diff. Undefined: not inspected. */
export function diffAtEnd(
  id: string,
  position: number,
  tailed: TailedRun,
): SessionHygieneFacts | undefined {
  const run = runs.get(id);
  // A call can be held in front of the position, so an older reading can stand there.
  if (tailed.open || run?.reading?.position !== position) return undefined;
  const { hygiene } = run.reading;
  // The run made no edit since its last clean end, so nobody knows whose work this shows.
  if (hasHygieneWarning(hygiene) && tailed.edits === run.cleanEdits) return undefined;
  return hygiene;
}

/**
 * Keep for `seorak verify` why the end at `position` has no diff, as an end hook does. Nothing
 * is kept of a run whose edits an earlier end has covered, nor where nobody asked git in the
 * quiet minutes, because the machine slept or the daemon began anew: what `verify` would read
 * now holds the work of others since.
 */
function recordWhyUnread(position: number, tailed: TailedRun, run: RunDiff | undefined): void {
  const reading = !tailed.open && run?.reading?.position === position ? run.reading : undefined;
  const isCovered = !tailed.edits || reading?.hygiene.diffInspected === true || tailed.edits === run?.cleanEdits;
  const wasSilent = !tailed.open && run?.askedAt === position;
  const why = !momentumEnabled() ? "not_read" : (reading?.why ?? (wasSilent ? GIT_WAS_SILENT : null));
  const start = readSessionStartGit(tailed.sessionId);
  forgetSessionStartGit(tailed.sessionId, start, isCovered || why === null ? null : { diffUnread: why });
}

/** Note that an end at `position` is stored. Only a clean one lets the next diff begin anew. */
export function noteEnd(id: string, position: number, tailed: TailedRun, quietMs: number): void {
  const run = runs.get(id);
  recordWhyUnread(position, tailed, run);
  if (run === undefined) return;
  run.ended = true;
  const edits = tailed.edits ?? 0;
  const hygiene =
    !tailed.open && run.reading?.position === position ? run.reading.hygiene : undefined;
  if (hygiene?.diffInspected === true) {
    run.inspectedEdits = edits;
    if (edits > 0 && !hasHygieneWarning(hygiene)) {
      const { newest } = run;
      const cleanUntil = newest;
      runs.set(id, { cleanEdits: edits, inspectedEdits: edits, newest, cleanUntil, ended: true });
    }
    return;
  }
  // Edits that nobody inspected stay in every later receipt of this conversation, so its diff
  // cannot be read whole any more. While a call is open the same work goes on, so it still can.
  const goesOn = tailed.open && quietMs < HELD_CALL_LIMIT_MS;
  if (!goesOn && (edits === 0 || edits !== run.inspectedEdits)) runs.delete(id);
}
