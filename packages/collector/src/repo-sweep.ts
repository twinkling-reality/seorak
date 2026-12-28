/**
 * repo-sweep.ts: the daemon's hourly walk over every registered repository. It measures
 * each one's momentum, credits newly landed commits to the sessions whose work is in
 * them, and checks how many of the lines credited earlier have survived. The commits of a
 * repository are also credited on their own, soon after a session in it has ended.
 */
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import type { GitMomentumEvent } from "@seorak/types";
import { NoAnswer } from "./answer-limit.ts";
import { appendEvent, writeOwedLines } from "./append.ts";
import {
  type CommitWatchState,
  type RepoAttribution,
  creditCommits,
  forgetOldRepos,
  isSavedState,
  landedCommits,
  type LandedCommits,
  loadWatchState,
  otherFolder,
  renameRepo,
  saveWatchState,
  SWEEP_COUNTS_MS,
  WAITS_FOR_SWEEPS,
} from "./commit-watcher.ts";
import { folderAnswers } from "./folder-answer.ts";
import { lstatOrNull, NewerFile } from "./fs-utils.ts";
import { momentumEnabled, readGitContext, readGitMomentum } from "./git.ts";
import { ledgerOnHold, ledgerSize, newestTouch, syncLedger } from "./ledger.ts";
import { newestMomentum } from "./local-store/events.ts";
import { openLocalHistory } from "./local-store/schema.ts";
import { commitWatchStatePath, ledgerPath, survivalPendingDir, survivalPendingPath } from "./paths.ts";
import {
  forgetRepo,
  loadRegistry,
  registerConfiguredRepos,
  registerRepo,
  repoIsGone,
  type RepoRegistry,
  type RepoRegistryEntry,
} from "./registry.ts";
import { hasOwnSalt } from "./salt.ts";
import {
  type AttributionPending,
  markPendingEmitted,
  pendingExpired,
  readPending,
  recordAttributionPending,
  sweepAttributedSurvival,
} from "./survival.ts";
import { lookAtFolders } from "./undone-edits.ts";

/** The sessionId stamped on daemon-swept momentum events. Stable + synthetic: the
 *  worker reducer skips git.momentum and repoMomentum ignores sessionId, so this
 *  never pollutes per-session state — it just labels the provenance. */
const DAEMON_SESSION_ID = "daemon-momentum";

/** How long the other repositories wait for what git says about one. */
const READ_REPO_MS = 5_000;

/** How many that take longer go on beside each other. The next that does is waited for: many at
 *  once would slow each other down until git has no time left to answer. */
const SLOW_AT_ONCE = 2;

/** How long one sweep measures momentum. What it has no time for goes first in the next. */
const MOMENTUM_BUDGET_MS = 30_000;

/** How long a look for begun sessions waits for more of them, as when a script begins many. */
const SETTLE_MS = 1_000;

/** How many times as long as its momentum took a repository rests before it is measured for
 *  another start, so that sessions that begin one after another, as those of a script, cost
 *  little. */
const REST = 10;

/** No longer than this, so that a page has it soon after each start, also when git is slow. */
const LONGEST_REST_MS = 30_000;

/**
 * One registered repo's `git.momentum` (reusing buildGitMomentum), or undefined when there
 * is nothing to say about it. An entry whose path is no longer a git repo (moved/deleted)
 * is PRUNED, or gets the path of another folder that has the repo. A repo git cannot read is
 * only skipped, so a momentary timeout never drops a live repo. While commit-watch.json cannot
 * be read this throws for an entry whose folder is gone, on purpose: the entry stays, because
 * only that file says whether another folder has the repo.
 */
async function measureMomentum(
  repoId: string,
  entry: RepoRegistryEntry,
  nowIso: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<GitMomentumEvent | undefined> {
  if (!(await folderAnswers(entry.toplevel))) return undefined;
  const context = await readGitContext(entry.toplevel, signal);
  if (context === null || context === "no-repo") {
    if (!repoIsGone(entry.toplevel)) return undefined;
    try {
      const moved = await movedEntry(repoId, entry, loadWatchState(), signal);
      if (moved !== null && !repoIsGone(moved.toplevel)) {
        return await measureMomentum(repoId, moved, nowIso, signal);
      }
      if (moved === null && !signal.aborted) forgetRepo(repoId, entry);
    } catch (error) {
      if (!(error instanceof NoAnswer)) throw error; // silence does not say that the repo is gone
    }
    return undefined;
  }
  if (!momentumEnabled()) return undefined;
  return await readGitMomentum(entry.toplevel, DAEMON_SESSION_ID, randomUUID(), nowIso, context, signal);
}

/** Register another folder that has the repo of an entry whose own is gone, and return the new
 *  entry, which is that of a session that began there meanwhile when there is one. Null when
 *  there is no other folder. Throws `NoAnswer` when git does not say, or once `stop` is aborted. */
async function movedEntry(
  repoId: string,
  entry: RepoRegistryEntry,
  state: CommitWatchState,
  stop: AbortSignal,
): Promise<RepoRegistryEntry | null> {
  const located = await otherFolder(repoId, state.repos[repoId], stop);
  // Whoever removed the repo meanwhile does not want it back.
  if (located === null || loadRegistry()[repoId] === undefined) return null;
  registerRepo(located, entry.lastSeenAt, { [repoId]: entry });
  return loadRegistry()[repoId] ?? null;
}

/** Each registered id to the one that its folder has now. The id changes when the history of a
 *  folder is begun anew or its first commit is amended, and the next session registers the
 *  folder a second time. */
function currentIds(registry: RepoRegistry): Map<string, string> {
  const newest = new Map<string, string>();
  for (const [repoId, entry] of Object.entries(registry)) {
    if (typeof entry?.toplevel !== "string") continue; // the walk says that it cannot be used
    const other = newest.get(entry.toplevel);
    if (other === undefined || registry[other]!.lastSeenAt <= entry.lastSeenAt) {
      newest.set(entry.toplevel, repoId);
    }
  }
  return new Map(
    Object.entries(registry).map(([repoId, entry]) => [repoId, newest.get(entry?.toplevel) ?? repoId]),
  );
}

/**
 * One commit-attribution tick (HEAD-TO-HEAD Tier 2): fold the file-touch ledger forward,
 * attribute every newly-landed commit's files to whichever agent edited them, and record
 * what each session is owed. It EMITS NOTHING — it seeds the records that mature on their
 * own commit clock and are swept into `session.linesurvival` below.
 *
 * This is the machinery that replaces `session.end` as the outcome trigger, and is what
 * makes survival tool-independent: git does not care which tool wrote a line.
 *
 * No cursor and no record changes on the disk before the one write that has every cursor
 * and what every session is owed. Whatever ends the tick before that, a stop included, the
 * next one walks the same commits as if for the first time.
 *
 * `readEdits` says whether the commits can be credited now. Those that cannot stay for a later tick.
 *
 * With `only` it walks these repositories and no other, and leaves the checkpoint of the edits
 * to the next sweep.
 *
 * What git takes long to say about one repository is left in `slow` for a later call, and the
 * others get their credit without it.
 *
 * Never throws: attribution is an observer, and must not be able to take down the sweep
 * that ships events. A failure here degrades to a log line, and one that is about a single
 * repo costs the others nothing.
 *
 * The log line reports ALL THREE coverage buckets on purpose. `attributed` alone would
 * imply a completeness the capture does not have — a large share of committed lines trace
 * to no agent at all (hand edits, script-written files, capture gaps), and that is a fact
 * to publish, not to hide.
 */
async function runAttributionSweep(
  nowIso: string,
  readEdits: () => Promise<boolean>,
  signal: AbortSignal = new AbortController().signal,
  only: ReadonlySet<string> | null = null,
  slow: Map<string, SlowRead> = new Map(),
  readRepoMs = READ_REPO_MS,
): Promise<void> {
  try {
    // No edit would be found under the ids of its own, and the commits would count as looked at.
    if (hasOwnSalt()) return;
    const nowMs = Date.parse(nowIso);
    const state = loadWatchState();
    const results: RepoAttribution[] = [];
    const failures: unknown[] = [];
    let landed: { repoId: string; entry: RepoRegistryEntry; commits: LandedCommits }[] = [];
    let unanswered = 0;
    const registry = loadRegistry();
    const current = currentIds(registry);
    for (const [older, repoId] of current) {
      if (older === repoId || state.repos[older] === undefined) continue;
      renameRepo(state, older, repoId);
      // An answer that began before does not know what was joined. It is asked for again.
      for (const id of [older, repoId]) slow.delete(id);
    }
    // A session that began under an older id still has it.
    const wanted = only === null ? null : new Set([...only].map((repoId) => current.get(repoId)));
    for (const [repoId, registered] of Object.entries(registry)) {
      if (current.get(repoId) !== repoId || (wanted !== null && !wanted.has(repoId))) continue;
      await nextTurn();
      if (signal.aborted) return;
      try {
        if (!(await folderAnswers(registered.toplevel))) {
          unanswered += 1;
          continue;
        }
        const entry =
          (repoIsGone(registered.toplevel)
            ? await movedEntry(repoId, registered, state, signal)
            : null) ?? registered;
        if (signal.aborted) return;
        const known = slow.get(repoId);
        const { reading, waits } = known ?? askWhatLanded(repoId, entry, state, nowMs, signal);
        const isFull = known === undefined && slow.size >= SLOW_AT_ONCE;
        const isOver = isFull || (await atMost(known === undefined ? readRepoMs : 0, reading));
        if (signal.aborted) return;
        if (!isOver) {
          slow.set(repoId, { reading, waits, isAskedAgain: known !== undefined });
          continue;
        }
        slow.delete(repoId);
        const commits = await reading;
        if (signal.aborted) return;
        state.waits = { ...state.waits, ...waits };
        if (waits[repoId] === undefined) delete state.waits[repoId];
        if (commits !== null) landed.push({ repoId, entry, commits });
        else if (!repoIsGone(entry.toplevel)) unanswered += 1;
      } catch (error) {
        if (error instanceof NoAnswer) unanswered += 1;
        else failures.push(error);
      }
    }
    // The edits only now that the commits are known. A hook writes an edit to the event log
    // before its agent can commit it, but that may have been only a moment ago. The edits of
    // an agent without hooks are in its transcript, and nobody has read that far yet.
    if (landed.some(({ commits }) => commits.commits.length > 0)) {
      const isRead = await readEdits();
      if (signal.aborted) return;
      if (!isRead) {
        landed = landed.filter(({ commits }) => commits.commits.length === 0);
        console.error("[seorak/collector] attribution waits for transcripts that are not read to their end");
      }
      // An edit that a hook could only store, as it could not get the log's lock.
      await writeOwedLines().catch((error: unknown) => {
        console.error("[seorak/collector] attribution could not write the lines that are owed", error);
      });
      if (signal.aborted) return;
    }
    const ledger = await syncLedger(nowMs, { saves: only === null });
    const edited = newestTouch(ledger);
    for (const { repoId, entry, commits } of landed) {
      await nextTurn();
      const { live, looksBefore, next } = commits;
      next.looks = await lookAtFolders(live, looksBefore, edited, signal);
      if (signal.aborted) return;
      try {
        // The clock again: a commit can be younger than the sweep that finds it.
        const now = Math.max(nowMs, Date.now());
        const credited = creditCommits(state, repoId, entry, commits, ledger, now);
        if (credited !== null) results.push(credited);
      } catch (error) {
        failures.push(error);
      }
    }
    if (unanswered > 0) {
      console.error(
        `[seorak/collector] attribution got no answer from git for ${unanswered} repo(s); the next sweep tries again`,
      );
    }
    const unreadable = landed.reduce((sum, { commits }) => sum + commits.unreadable, 0);
    if (unreadable > 0) {
      console.error(
        `[seorak/collector] attribution passed ${unreadable} commit(s) that git takes too long to read`,
      );
    }
    if (failures.length > 0) {
      console.error(
        `[seorak/collector] attribution could not walk ${failures.length} repo(s); the next sweep tries again`,
        failures[0],
      );
    }
    forgetOldRepos(state, new Set(Object.keys(registry)), nowMs);
    if (!isSavedState(state)) saveWatchState(state);
    await recordOwed(state, nowMs);

    if (results.length === 0) return;
    const size = ledgerSize(ledger);
    for (const repo of results) {
      const byAgent = Object.entries(repo.coverage.byAgent)
        .sort((a, b) => b[1] - a[1])
        .map(([agent, lines]) => `${agent} ${lines}`)
        .join(", ");
      const total =
        Object.values(repo.coverage.byAgent).reduce((a, b) => a + b, 0) +
        repo.coverage.contested +
        repo.coverage.unattributed;
      console.log(
        `[seorak/collector] attribution ${repo.repoLabel}: ${repo.commitsWalked} commit(s), ` +
          `${total} added line(s) → attributed {${byAgent || "none"}}, ` +
          `contested ${repo.coverage.contested}, yours ${repo.coverage.unattributed}; ` +
          `${repo.sessions.length} session(s) credited ` +
          `[ledger ${size.touches} touches / ${size.files} files]`,
      );
    }
  } catch (error) {
    if (!(error instanceof NewerFile)) {
      console.error("[seorak/collector] attribution sweep failed", error);
    } else if (!saidNewer.has(error.message)) {
      saidNewer.add(error.message);
      console.error(`[seorak/collector] ${error.message}, so new commits go without credit`);
    }
  }
}

/** What was said about files of a newer version. Once in a process, as they are met at the end of
 *  every turn. */
const saidNewer = new Set<string>();

/** The files that `runAttributionSweep` stops at because they cannot be read, or because a newer
 *  Seorak wrote them. It changes nothing then: what they hold is nowhere else, and the commits
 *  are still there in a later sweep. */
export function creditFilesOnHold(): { unreadable: string[]; newer: string[] } {
  const files = { unreadable: [] as string[], newer: [] as string[] };
  const note = (path: string, error: unknown): void => {
    (error instanceof NewerFile ? files.newer : files.unreadable).push(path);
  };
  try {
    loadWatchState({ leaves: true });
  } catch (error) {
    note(commitWatchStatePath(), error);
  }
  const ledger = ledgerOnHold();
  if (ledger !== null) note(ledger.path, ledger.error);
  return files;
}

/** What keeps those files, and the records of what sessions are owed, from being written: each
 *  arrives as a `.tmp` that is renamed in their folder. A look only, so a full disk is not seen. */
export function unwritableCreditFiles(): string[] {
  const records = owedRecords();
  const files = [commitWatchStatePath(), ledgerPath(), ...records];
  const blocked = files.flatMap((path) => {
    // A record is added to, so it must be read first.
    const paths = records.includes(path) && readPending(path) === "unreadable" ? [path] : [];
    const temporary = lstatOrNull(`${path}.tmp`);
    if (temporary !== null && (temporary.isDirectory() || !mayWrite(`${path}.tmp`))) paths.push(`${path}.tmp`);
    return paths;
  });
  const folders = [...files.map((path) => dirname(path)), survivalPendingDir()];
  return [...new Set([...blocked, ...folders.filter((path) => existsSync(path) && !mayWrite(path))])];
}

/** Where the credit belongs that a sweep could not write, one for each session. */
export function owedRecords(): string[] {
  try {
    return loadWatchState({ leaves: true }).owed.map(({ sessionId }) => survivalPendingPath(sessionId));
  } catch {
    return []; // `creditFilesOnHold` names it
  }
}

function mayWrite(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** How long a sweep waits for the transcripts to be read. Without that, one that never ends,
 *  as on a disk that hangs, would end all credit. */
const READ_EDITS_MS = 60_000;

/** Wait for `work`, but no longer than `ms`. Whether it is over. */
async function atMost(ms: number, work: Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<false>((resolve) => {
    timer = setTimeout(resolve, ms, false);
  });
  try {
    return await Promise.race([work.then(() => true), limit]);
  } finally {
    clearTimeout(timer);
  }
}

const NOTHING_UNREAD = { sweeps: 0, at: Number.NEGATIVE_INFINITY };

/** Read the edits for no longer than that. False when some were left by then. */
async function readInTime(
  readEdits: NonNullable<SweepOptions["readEdits"]>,
  signal: AbortSignal = new AbortController().signal,
): Promise<boolean> {
  const limit = new AbortController();
  const isOver = new Promise<boolean>((resolve) => {
    limit.signal.addEventListener("abort", () => resolve(false));
  });
  const timer = setTimeout(() => limit.abort(), READ_EDITS_MS);
  try {
    return await Promise.race([readEdits(AbortSignal.any([signal, limit.signal])), isOver]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Move what sessions are owed into their survival records. What cannot be written stays
 * owed and is tried again in the next tick, until the record would have expired. Doing it
 * twice changes nothing, so it does not matter where this is interrupted.
 *
 * A daemon that is told to stop finishes this first. It is one small write a session, and
 * an older version of the daemon, if that is started next, drops what is still owed.
 */
async function recordOwed(state: CommitWatchState, nowMs: number): Promise<void> {
  if (state.owed.length === 0) return;
  const unwritten: AttributionPending[] = [];
  for (const pending of state.owed) {
    await nextTurn();
    if (recordAttributionPending(pending)) continue;
    // One that only takes commits away has no age.
    if (pending.commits.length === 0 || !pendingExpired(pending, nowMs)) unwritten.push(pending);
  }
  saveWatchState({ ...state, owed: unwritten });
  if (unwritten.length > 0) {
    console.error(
      `[seorak/collector] attribution could not write ${unwritten.length} credit(s) to survival records; the next sweep tries again`,
    );
  }
}

/** When a repo was measured, for which start of a session, and until when it rests. */
interface Measured {
  at: number;
  startedAt: string | undefined;
  restsUntil: number;
}

/** What git is still asked about a repository, and whether that was wanted once more since. */
interface SlowRead {
  reading: Promise<LandedCommits | null>;
  /** How long the repository waited for git, of its own: the state can be saved before the end. */
  waits: NonNullable<CommitWatchState["waits"]>;
  isAskedAgain: boolean;
}

function askWhatLanded(
  repoId: string,
  entry: RepoRegistryEntry,
  { repos, waits: saved }: CommitWatchState,
  nowMs: number,
  signal: AbortSignal,
): Omit<SlowRead, "isAskedAgain"> {
  const waited = saved?.[repoId];
  const waits = waited === undefined ? {} : { [repoId]: waited };
  return { reading: landedCommits(repoId, entry, repos[repoId], nowMs, signal, waits), waits };
}

export interface SweepOptions {
  signal?: AbortSignal;
  /** Is given the credit of a repository that the others did not wait for. */
  later?: (credit: Promise<void>) => void;
  /** Puts the edits of agents that are only polled into the event log, until `limit` is aborted.
   *  Resolves to whether none is left. */
  readEdits?: (limit: AbortSignal) => Promise<boolean>;
}

/**
 * The sweep over every registered repository.
 *
 * Every git command is awaited, so the rest of the daemon goes on meanwhile: the capture ticks,
 * the answers of the local plane, the signal handlers, and hooks beside it. What one of them can
 * change is read again after a wait. Between two commands the sweep reads and writes files and
 * goes through what git said, so registering, measuring and attributing also give the event loop
 * back before each repository, and checking survival before each record and each file. Once
 * `signal` is aborted the command that runs is ended, and the sweep with it.
 */
export class RepoSweep {
  /** The repos the last sweep had no time to measure, by id, longest waiting first. */
  #unmeasured: string[] = [];

  /** The last work begun here. Two at once would write over each other's cursors. */
  #latest: Promise<unknown> = Promise.resolve();

  /** How each repo was measured last. Null until the history was asked. */
  #measured: Map<string, Measured> | null = null;

  #measuring: Promise<number> | undefined;

  /** The sweeps in a row whose commits waited because edits were left, and when the last was
   *  counted, as for a git that does not answer. */
  #unread = NOTHING_UNREAD;

  /** By repository. */
  readonly #slow = new Map<string, SlowRead>();

  readonly #readRepoMs: number;
  readonly #settleMs: number;
  readonly #longestRestMs: number;

  constructor({
    readRepoMs = READ_REPO_MS,
    settleMs = SETTLE_MS,
    longestRestMs = LONGEST_REST_MS,
  }: { readRepoMs?: number; settleMs?: number; longestRestMs?: number } = {}) {
    this.#readRepoMs = readRepoMs;
    this.#settleMs = settleMs;
    this.#longestRestMs = longestRestMs;
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.#latest.then(work);
    this.#latest = turn.catch(() => {});
    return turn;
  }

  /** Read the edits, and say whether commits can be credited then: when all are read, or when
   *  enough sweeps have waited for that. */
  async #mayCredit(
    readEdits: SweepOptions["readEdits"] = async () => true,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (await readInTime(readEdits, signal)) {
      this.#unread = NOTHING_UNREAD;
      return true;
    }
    const { sweeps, at } = this.#unread;
    const now = Date.now();
    if (Math.abs(now - at) < SWEEP_COUNTS_MS) return false; // the clock can have been set back
    if (sweeps >= WAITS_FOR_SWEEPS) return true; // also in the next ones, until all is read
    this.#unread = { sweeps: sweeps + 1, at: now };
    return false;
  }

  /** Credit the commits that landed in `repoIds`, or in all repositories, and do nothing else
   *  of a sweep. */
  async credit(
    repoIds: ReadonlySet<string> | null,
    options: SweepOptions = {},
  ): Promise<void> {
    await this.#inTurn(async () => {
      if (options.signal?.aborted) return;
      await this.#creditNow(new Date().toISOString(), repoIds, options);
    });
  }

  async #creditNow(
    nowIso: string,
    repoIds: ReadonlySet<string> | null,
    options: SweepOptions,
  ): Promise<void> {
    const { signal, later = () => {}, readEdits } = options;
    const before = new Set([...this.#slow.values()].map(({ reading }) => reading));
    const mayCredit = (): Promise<boolean> => this.#mayCredit(readEdits, signal);
    await runAttributionSweep(nowIso, mayCredit, signal, repoIds, this.#slow, this.#readRepoMs);
    for (const [repoId, { reading }] of this.#slow) {
      if (!before.has(reading)) later(this.#creditSlow(repoId, reading, options));
    }
  }

  async #creditSlow(repoId: string, reading: SlowRead["reading"], options: SweepOptions): Promise<void> {
    const commits = await reading.catch(() => null); // the credit names the error
    const read = this.#slow.get(repoId);
    await this.credit(new Set([repoId]), options);
    // It is still there after an error, and when the repository is not registered any more.
    if (this.#slow.get(repoId)?.reading === reading) this.#slow.delete(repoId);
    // What landed while git was asked is not in what it said.
    if (read?.isAskedAgain && commits !== null) await this.credit(new Set([repoId]), options);
  }

  /**
   * Record the momentum of each registered repo in which a session began since it was measured
   * last. The start hook does not, because the agent waits for it and git needs seconds for the
   * week of a busy repository. Whoever asks while it is at work gets the same promise. Resolves
   * to how many events it appended.
   *
   * It does not wait for a sweep, which can take minutes: it changes nothing that one keeps.
   */
  measureSeen(signal: AbortSignal): Promise<number> {
    this.#measuring ??= this.#measureSeen(signal).finally(() => {
      this.#measuring = undefined;
    });
    return this.#measuring;
  }

  async #measureSeen(signal: AbortSignal): Promise<number> {
    await delay(this.#settleMs, undefined, { signal }).catch(() => {});
    let recorded = 0;
    while (!signal.aborted && momentumEnabled()) {
      const next = this.#nextSeen();
      if (next === null) break;
      const [repoId, entry] = next;
      const began = performance.now();
      const at = new Date().toISOString();
      const before = this.#measuredUntil().get(repoId);
      const measured = this.#markMeasured(repoId, entry, at);
      try {
        const event = await measureMomentum(repoId, entry, at, signal);
        if (event !== undefined) {
          await appendEvent(event);
          recorded += 1;
        }
      } catch (error) {
        // Measured again after the rest.
        measured.at = before?.at ?? Number.NEGATIVE_INFINITY;
        measured.startedAt = before?.startedAt;
        console.error("[seorak/collector] could not record the momentum of a repo", error);
      }
      const now = performance.now();
      measured.restsUntil = now + Math.min((now - began) * REST, this.#longestRestMs);
      await nextTurn();
    }
    return recorded;
  }

  /** The repo with the newest start that is not measured yet, null when there is none. A start
   *  can be dated ahead of this clock, and is one start all the same. */
  #nextSeen(): [string, RepoRegistryEntry] | null {
    const now = performance.now();
    let newest: [string, RepoRegistryEntry] | null = null;
    for (const [repoId, entry] of Object.entries(loadRegistry())) {
      const started = Date.parse(entry?.startedAt ?? "");
      if (Number.isNaN(started) || typeof entry.toplevel !== "string") continue;
      const last = this.#measuredUntil().get(repoId);
      if (last !== undefined) {
        if (started <= last.at || entry.startedAt === last.startedAt || now < last.restsUntil) continue;
      }
      if (newest === null || started > Date.parse(newest[1].startedAt!)) newest = [repoId, entry];
    }
    return newest;
  }

  #measuredUntil(): Map<string, Measured> {
    if (this.#measured === null) {
      const database = openLocalHistory();
      try {
        this.#measured = new Map(
          newestMomentum(database, DAEMON_SESSION_ID)
            .map(({ repoId, at }): [string, Measured] => [
              repoId,
              { at: Date.parse(at), startedAt: undefined, restsUntil: 0 },
            ])
            // From before the clock was put back it says nothing about the starts since.
            .filter(([, { at }]) => at <= Date.now()),
        );
      } finally {
        database.close();
      }
    }
    return this.#measured;
  }

  #markMeasured(repoId: string, entry: RepoRegistryEntry, at: string): Measured {
    const measured: Measured = { at: Date.parse(at), startedAt: entry?.startedAt, restsUntil: 0 };
    this.#measuredUntil().set(repoId, measured);
    return measured;
  }

  /** One sweep. Returns how many events it appended. */
  async tick(options: SweepOptions & { budgetMs?: number } = {}): Promise<number> {
    return await this.#inTurn(() => this.#sweep(options));
  }

  async #sweep(options: SweepOptions & { budgetMs?: number }): Promise<number> {
    const { signal, budgetMs = MOMENTUM_BUDGET_MS } = options;
    const sweepNow = new Date().toISOString();
    // Re-read the user repo-config each tick so edits are picked up live.
    await registerConfiguredRepos(sweepNow, signal);
    const swept = await this.#sweepMomentum(sweepNow, budgetMs, signal);
    if (signal?.aborted) return swept;

    // Attribution FIRST: it folds the ledger and records what each session is owed, so a
    // session whose newest commit just landed is graded against its complete set rather
    // than a stale one.
    await this.#creditNow(sweepNow, null, options);
    if (signal?.aborted) return swept;

    // Line-survival sweep: re-check matured sessions' locally-stored commits via
    // on-branch blame and emit session.linesurvival COUNTS (shas/branch/paths never
    // ship). Append DURABLY, THEN mark the record emitted — so a crash in between loses
    // nothing (it re-emits next sweep under the same deterministic eventId, which the D1
    // PK collapses). Same timer; appended events ride the watch→flush path.
    const survived = await sweepAttributedSurvival(sweepNow, signal);
    const failures: unknown[] = [];
    for (const { event, pendingPath } of survived) {
      try {
        await appendEvent(event);
      } catch (error) {
        failures.push(error); // it stays owed, and is no reason to hold up the others
        continue;
      }
      markPendingEmitted(pendingPath, event.rung, event.eventId);
    }
    const emitted = survived.length - failures.length;
    if (emitted > 0) {
      console.log(`[seorak/collector] survival sweep emitted ${emitted} session check(s)`);
    }
    if (failures.length > 0) {
      console.error(
        `[seorak/collector] ${failures.length} session check(s) could not be recorded; the next sweep tries again`,
        failures[0],
      );
    }
    return swept + emitted;
  }

  /**
   * Record the registered repos' momentum, each as soon as it is measured, for as long as
   * the budget lasts and for one repo at least. Returns how many events that were. A repo
   * that cannot be recorded costs the others nothing.
   */
  async #sweepMomentum(
    nowIso: string,
    budgetMs: number,
    signal: AbortSignal | undefined,
  ): Promise<number> {
    const registry = loadRegistry();
    const order = new Set([
      ...this.#unmeasured.filter((repoId) => repoId in registry),
      ...Object.keys(registry),
    ]);
    const deadline = performance.now() + budgetMs;
    let recorded = 0;
    const failures: unknown[] = [];
    for (const repoId of order) {
      await nextTurn();
      if (signal?.aborted) break;
      order.delete(repoId);
      try {
        // The history says it to the first look for begun sessions.
        if (this.#measured !== null) this.#markMeasured(repoId, registry[repoId]!, nowIso);
        const event = await measureMomentum(repoId, registry[repoId]!, nowIso, signal);
        if (event !== undefined) {
          await appendEvent(event);
          recorded += 1;
        }
      } catch (error) {
        failures.push(error);
      }
      if (performance.now() >= deadline) break;
    }
    this.#unmeasured = [...order];
    if (recorded > 0) {
      console.log(`[seorak/collector] momentum sweep emitted ${recorded} repo snapshot(s)`);
    }
    if (failures.length > 0) {
      console.error(
        `[seorak/collector] momentum sweep could not record ${failures.length} repo snapshot(s)`,
        failures[0],
      );
    }
    if (order.size > 0 && !signal?.aborted) {
      console.log(
        `[seorak/collector] momentum sweep ran out of time; ${order.size} repo(s) go first in the next one`,
      );
    }
    return recorded;
  }
}
