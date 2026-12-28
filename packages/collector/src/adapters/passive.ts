/**
 * adapters/passive.ts: what the passive tailers share, the ids of their events and what git
 * says of a session's folder when it begins and when its end is inferred. No hook calls it, so
 * none has to load it. The daemon awaits those questions, with `stop`.
 */
import { createHash } from "node:crypto";
import { ABANDONED_THRESHOLD_MS, type GitContext, type SessionDeltaEvent, type SessionEvent } from "@seorak/types";
import { checkEmittable } from "../append.ts";
import { captureSettings } from "../capture-settings.ts";
import { storedRepoOf } from "../captured-sessions.ts";
import { isFolder } from "../fs-utils.ts";
import {
  branchSteps,
  commitsBetweenSteps,
  contentGuardSteps,
  contextSteps,
  githubRepositorySteps,
  type GitSteps,
  headAtSteps,
  ifStepsAnswered,
  locateFolder,
  momentumEnabled,
  momentumIgnoreGlobs,
  readOrCreateSalt,
  STATUS_LIMIT_MS,
  uncommittedSteps,
  watchSteps,
} from "../git.ts";
import { collectorDir } from "../paths.ts";
import { loadRegistry, registerRepo } from "../registry.ts";

/**
 * Deterministic, machine-salted UUIDv5-formatted event id for passive tailers.
 * Same `(namespace, sessionId, anchor)` on the same machine produces the exact
 * same event id across restarts and re-tails.
 */
export function deterministicTailEventId(
  namespace: string,
  sessionId: string,
  anchor: string | number,
): string {
  const salt = readOrCreateSalt();
  const digest = createHash("sha1")
    .update(salt)
    .update("\0")
    .update(namespace)
    .update("\0")
    .update(sessionId)
    .update("\0")
    .update(String(anchor))
    .digest();
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Which repository a session is in, by its salted id. */
export interface SessionRepo {
  repoId: string;
  repoLabel: string;
}

/** What git says of the folder a session begins in. LOCAL ONLY, but for the repository. */
export interface SessionFolder {
  repo: SessionRepo;
  /** Absent when the session has one already, and when momentum capture is off. */
  gitContext?: GitContext;
  /** Where HEAD was when the session began. Absent outside a repository. */
  startSha?: string | null;
  /** Null when nobody asked for it, too. */
  branch: string | null;
  /** Null unless the owner has turned `githubRepository` on. */
  githubRepository: string | null;
}

/** How often one start, or one end, of a session waits for the next poll of its tailer because
 *  git was silent. After that it goes on without an answer. */
const MOST_WAITS = 3;
/** One that comes sooner after the last is not counted. A tailer is asked several times a second
 *  while another conversation has rows left, and every half minute else. */
const WAIT_COUNTS_MS = 20_000;
/** In memory only: a restart counts from the start. */
const waits = new Map<string, { times: number; at: number }>();

function mayWait(turn: string): boolean {
  const { times, at } = waits.get(turn) ?? { times: 0, at: -Infinity };
  const now = performance.now();
  if (now - at < WAIT_COUNTS_MS) return true;
  if (times >= MOST_WAITS) return false;
  waits.set(turn, { times: times + 1, at: now });
  return true;
}

/**
 * Ask git about the folder of a session that began at `at`, and register its repository, so that
 * its momentum is recorded. What the owner has switched off while git was asked is left out. Null once
 * `stop` is aborted, and when git was silent: the answers may be missing any of it, and the
 * session has to be begun again. Only a look for changed files that takes too long is no reason,
 * as the next one would too.
 */
export function* folderAtStart(
  cwd: string,
  at: string,
  known: { startGitContext?: GitContext },
  { sessionId, branch: asksBranch }: { sessionId: string; branch: boolean },
  stop?: AbortSignal,
): GitSteps<SessionFolder | null> {
  const before = loadRegistry();
  const turn = `start ${sessionId}`;
  const found = yield* locateFolder(cwd, stop, () => mayWait(turn));
  if (found === null) return null;
  const { toplevel, ...repo } = found;
  const folder: SessionFolder = { repo, branch: null, githubRepository: null };
  let state: Pick<SessionFolder, "gitContext" | "startSha"> = {};
  let branch: string | null = null;
  if (cwd !== "" && momentumEnabled()) {
    if (toplevel !== null) registerRepo({ ...repo, toplevel }, at, before, { isStart: true });
    let isUnseen = false;
    const context =
      known.startGitContext === undefined
        ? yield* watchSteps(contextSteps(cwd, { stop, onUnseen: () => void (isUnseen = true) }))
        : { result: undefined, isWhole: true };
    const gitContext = context.result;
    const place = yield* watchSteps(placeSteps(cwd, at, { gitContext, asksBranch }, stop));
    const isWhole = place.isWhole && (context.isWhole || isUnseen);
    if (!isWhole && isFolder(cwd) && mayWait(turn)) return null;
    branch = place.result.branch;
    if (gitContext !== undefined) state = { gitContext, ...place.result.start };
  }
  waits.delete(turn);
  if (cwd !== "" && captureSettings().githubRepository) {
    const name = yield* githubRepositorySteps(cwd, stop);
    if (captureSettings().githubRepository) folder.githubRepository = name;
  }
  if (momentumEnabled()) Object.assign(folder, state, { branch });
  return stop?.aborted ? null : folder;
}

/** Where HEAD was at `at` in a repository, and the branch it is on, as far as each is wanted. */
function* placeSteps(
  cwd: string,
  at: string,
  { gitContext, asksBranch }: { gitContext: GitContext | undefined; asksBranch: boolean },
  stop: AbortSignal | undefined,
): GitSteps<{ start: { startSha?: string | null }; branch: string | null }> {
  const asksHead = gitContext !== undefined && gitContext !== "no-repo";
  const start = asksHead ? { startSha: (yield* headAtSteps(cwd, at, stop)).sha } : {};
  return { start, branch: asksBranch ? yield* branchSteps(cwd, stop) : null };
}

/** Keep in the state of a conversation what git said of its start. */
export function keepStart(
  state: { startGitContext?: GitContext; startSha?: string | null },
  { gitContext, startSha }: SessionFolder,
): void {
  if (gitContext !== undefined) state.startGitContext = gitContext;
  if (startSha !== undefined) state.startSha = startSha;
}

/** From here on an end was found late: a daemon that runs finds one after half of it. */
const LATE_END_MS = 2 * ABANDONED_THRESHOLD_MS;
/** By default git keeps the moves of HEAD to commits that are on no branch for so long. */
const REFLOG_KEPT_MS = 30 * 24 * 60 * 60_000;

/**
 * Where HEAD was when the wait for the end of a quiet conversation was over. HEAD as it is now
 * can hold commits of others from after that. null when nobody can say: the reflog does not,
 * or the end is found late and HEAD moved during the wait or a call was left open.
 */
function* headShaAtEnd(
  cwd: string,
  end: { quietSinceMs: number; open: boolean; at: string },
  stop: AbortSignal | undefined,
): GitSteps<string | null> {
  const shaAt = (ms: number) => headAtSteps(cwd, new Date(ms).toISOString(), stop);
  const { sha } = yield* shaAt(end.quietSinceMs + ABANDONED_THRESHOLD_MS);
  const foundAfterMs = Date.parse(end.at) - end.quietSinceMs;
  if (foundAfterMs < LATE_END_MS) return sha;
  if (end.open || foundAfterMs > REFLOG_KEPT_MS) return null;
  return (yield* shaAt(end.quietSinceMs)).sha === sha ? sha : null;
}

/** A session whose end is inferred, and what its start kept. */
export interface PassiveEnd {
  sessionId: string;
  eventId: string;
  at: string;
  startSha?: string | null;
  startGitContext?: GitContext;
  /** The last activity of the conversation. */
  quietSinceMs: number;
  /** Whether it was killed or a call of it has no result, so that more can have followed. */
  open: boolean;
}

/** An end that took longer than this is the last one of its tick. */
const LONG_END_MS = 2_000;

/** The ends of sessions in one tick of a tailer, which reads no other conversation while it waits
 *  for git. So a slow repository holds the others up for one end in each tick. */
export class EndsOfTick {
  isOver = false;
}

/**
 * Ask git about a session whose end is inferred: which repository it was in, and with `end`
 * its deterministic `session.delta`, from persisted passive-tailer git start state without
 * mutating `session-cursors.sqlite`. There is no delta when momentum capture is off, `cwd` is
 * not inside a git work tree or git gave no answer in `MOST_WAITS` polls and one more, or not in
 * `STATUS_LIMIT_MS`. Null once `stop` is aborted, in those polls, and when `tick` has had a long
 * end: the next one has to end the session.
 */
export function* repoAtEnd(
  cwd: string | undefined,
  sessionId: string,
  end: PassiveEnd | undefined,
  tick: EndsOfTick,
  stop?: AbortSignal,
): GitSteps<EndedIn | null> {
  if (tick.isOver) return null;
  // The conversation can go on after a wait, and then has another end.
  const turn = `end ${end?.eventId ?? sessionId}`;
  const began = performance.now();
  const { result, isWhole } = yield* watchSteps(endSteps(cwd, turn, end, stop));
  const tookMs = performance.now() - began;
  tick.isOver = tookMs > LONG_END_MS;
  if (result === null || stop?.aborted) return null;
  // Whoever had all the time there is would only take it again.
  if (!isWhole && tookMs < STATUS_LIMIT_MS && isFolder(cwd ?? "") && mayWait(turn)) return null;
  try {
    const repo = storedRepoOf(collectorDir(), sessionId) ?? result.repo;
    waits.delete(turn);
    return { ...result, repo };
  } catch (error) {
    console.error("[seorak/collector] the local history cannot be read for the end of a session", error);
    return null; // nor could it take the receipt
  }
}

interface EndedIn {
  /** Of the start, as for the receipt of a session with hooks. The folder can be gone since, or
   *  be another repository. */
  repo: SessionRepo;
  delta: SessionDeltaEvent | undefined;
}

function* endSteps(
  cwd: string | undefined,
  turn: string,
  end: PassiveEnd | undefined,
  stop: AbortSignal | undefined,
): GitSteps<EndedIn | null> {
  const found = yield* locateFolder(cwd ?? "", stop, () => mayWait(turn));
  if (found === null) return null;
  const { toplevel, ...repo } = found;
  const delta =
    end === undefined || !cwd || toplevel === null || !momentumEnabled()
      ? undefined
      : yield* deltaSteps(cwd, repo, end, stop);
  // It can have been switched off while git was asked.
  return { repo, delta: momentumEnabled() ? delta : undefined };
}

function* deltaSteps(
  cwd: string,
  { repoId, repoLabel }: SessionRepo,
  end: PassiveEnd,
  stop: AbortSignal | undefined,
): GitSteps<SessionDeltaEvent | undefined> {
  const found = yield* contentGuardSteps(cwd, stop);
  // Git reads the files three times below, and has one time for all.
  const until = performance.now() + STATUS_LIMIT_MS;
  const guard: typeof found = found && {
    ...found,
    read: {
      ...found.read,
      get limitMs() {
        return Math.max(until - performance.now(), LONG_END_MS);
      },
    },
  };
  const endContext = yield* ifStepsAnswered(contextSteps(cwd, { guard, stop }));
  if (endContext === null || endContext === "no-repo") return undefined;

  const endSha = yield* headShaAtEnd(cwd, end, stop);
  const uncommitted = yield* uncommittedSteps(momentumIgnoreGlobs(), guard);
  if (uncommitted === null) return undefined;

  let commitsLanded: number | undefined;
  let headMoved = false;
  if (end.startSha && endSha) {
    commitsLanded = (yield* commitsBetweenSteps(cwd, end.startSha, endSha, stop)) ?? undefined;
    headMoved = end.startSha !== endSha;
  }

  return {
    kind: "session.delta",
    eventId: end.eventId,
    sessionId: end.sessionId,
    at: end.at,
    repoId,
    repoLabel,
    gitContext: endContext,
    startGitContext: end.startGitContext ?? endContext,
    headMoved,
    filesTouchedUncommitted: uncommitted.filesTouched,
    linesAddedUncommitted: uncommitted.linesAdded,
    linesDeletedUncommitted: uncommitted.linesDeleted,
    generatedLinesExcludedUncommitted: uncommitted.generatedLinesExcluded,
    ...(commitsLanded === undefined ? {} : { commitsLanded }),
  };
}

/** Not a whole hour: a day begins at a quarter past in UTC where the clock is 5:45 ahead. */
const TOTAL_EVERY_MS = 15 * 60_000;

/**
 * Whether the running total `held` has to be stored although `next` holds all that it has. An
 * hour and a day get what the total grew by between two stored ones, so without the last of
 * each quarter all that was used since the one before would count for the time of `next`.
 */
export function endsAQuarter(held: SessionEvent | null, next: SessionEvent | null): held is SessionEvent {
  if (held === null || next === null) return false;
  const [from, to] = [held, next].map(({ at }) => Math.floor(Date.parse(at) / TOTAL_EVERY_MS));
  return from !== to;
}

/** Add a reading to `batch`, unless it is refused. The next reading holds what it had, so that
 *  is no reason to hold back the rows. */
export function addReading(batch: SessionEvent[], reading: SessionEvent | null, tail: string): void {
  if (reading === null) return;
  try {
    checkEmittable(reading);
    batch.push(reading);
  } catch (error) {
    console.error(`[seorak/collector] ${tail} tail: ${reading.kind} refused: ${(error as Error).message}`);
  }
}
