/**
 * survival.ts — the LINE-SURVIVAL emitter. "Did the work LAST?", the deepest honest
 * outcome signal, now derived from GIT ATTRIBUTION rather than from a session's window
 * (HEAD-TO-HEAD, Tier 2).
 *
 * WHAT CHANGED, AND WHY IT MATTERS:
 *
 *   BEFORE  session.end (a CLAUDE HOOK) recorded EVERY commit landed between the
 *           session's start HEAD and its end HEAD, plus EVERY file in them, and blamed
 *           the session's remembered branch. Two things were wrong with that. It was
 *           only correct while exactly ONE agent existed — a session got credit for the
 *           human's files and for the other agent's files, because it credited everything
 *           in its time window. And it required a session END, which Codex does not have,
 *           so Codex could have no outcomes at all.
 *
 *   NOW     the daemon's commit watcher attributes each (commit × file) to whichever
 *           agent's tool.call touched that file since the file's previous commit
 *           (attribution.ts), and THAT is what a session is credited with. The clock
 *           starts when the work LANDED, not when a chat ended (ADR-H3).
 *
 *   Result: survival is tool-independent. Git does not care which tool wrote a line, and
 *   neither does this file any more.
 *
 * PRIVACY (CAPTURE-PRINCIPLE): shas, branch names, the toplevel, and repo-relative paths
 * live ONLY in the pending cursor. The event carries the salted repoId, COUNTS, a closed
 * fate/rung enum, SALTED commit ids (never shas), and the basename label only under the
 * default-OFF `repoLabels` opt-in.
 *
 * Honest-empty / no-fabrication:
 *   - A session with no attributed lines gets no record, so no event.
 *   - A TRANSIENT git failure at sweep time leaves the record for a retry — never a
 *     guessed value. A determinable-but-unknown outcome emits `fate: "unknown"`, which is
 *     EXCLUDED from the rate rather than counted as a death.
 *   - A repo that git cannot read at sweep time emits nothing, and its record waits until it
 *     expires. A failed git, a disk that is off, a moved folder and a removed worktree all
 *     look the same from here, and in none of them is the work gone. After the last two the
 *     next session in the repo registers the folder in which it is then checked.
 *     A record of several repositories is graded on those that are there meanwhile, and
 *     again on all of them when the others are back.
 *   - The record OUTLIVES its emit (see `emittedEventId`), because a session's attributed
 *     set can still grow after it has been graded once.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  LINE_SURVIVAL_RUNGS,
  type LineSurvivalCommit,
  type LineSurvivalRung,
  type SessionLineSurvivalEvent,
} from "@seorak/types";
import { EVENT_LINE_SURVIVAL_COMMIT_LIMIT } from "@seorak/types/event-validation";
import type { SessionAttribution, SessionFile } from "./attribution.ts";
import { captureSettings } from "./capture-settings.ts";
import { sortOutHanging } from "./folder-answer.ts";
import { keepDamaged, readTextIfExists } from "./fs-utils.ts";
import {
  captureSurvivalByBranch,
  readGitContext,
  type LineSurvivalResult,
  saltedHash,
} from "./git.ts";
import { LEDGER_RETENTION_DAYS } from "./ledger.ts";
import { survivalPendingDir, survivalPendingPath } from "./paths.ts";
import { loadRegistry, type RepoRegistry, repoIsGone } from "./registry.ts";

/** Default maturation age for each discrete rung ladder step. */
function rungMinAgeDays(rung: LineSurvivalRung, minAge3d: number): number {
  switch (rung) {
    case "3d":
      return minAge3d;
    case "7d":
      return 7;
    case "30d":
      return 30;
  }
}

/** Bounds `commits[]` on the wire; mirrors the shared event contract's cap. Observed
 *  maximum on real data is 14 commits for one session, so this is far past reality. */
const PENDING_COMMIT_CAP = EVENT_LINE_SURVIVAL_COMMIT_LIMIT;

/**
 * How long an emitted record is KEPT so a late commit can still merge into it. Tied to the
 * ledger's touch horizon on purpose, not coincidence: a commit can only attribute to a
 * session while that session's file touches are still IN the ledger, so once a record's
 * newest commit is older than the horizon, its attributed set can never grow again and
 * there is nothing left to say about it. Pruning earlier would risk a late commit forming a
 * thin second record that latest-wins would let REPLACE the full one.
 */
const PENDING_RETENTION_DAYS = LEDGER_RETENTION_DAYS;

const DEFAULT_SURVIVAL_AGE_DAYS = 3;

/**
 * How long one sweep may go on blaming, in milliseconds.
 *
 * Blame is awaited, so the daemon goes on meanwhile, but it keeps a processor busy. The look
 * at the state of the checkout before it holds the event loop, for about 0.2 s with 3,000
 * files, and each command after that for a few milliseconds. Measured on this repository on a
 * 4-core cloud Linux machine (2026-12-24): a blame costs 0.4 to 0.7 s on average over the 20
 * largest source files, 1.3 s at most, and 0.4 to 0.5 s over the 100 largest, and a matured
 * record blames EVERY file it attributed, so a batch that matures together can take tens of
 * seconds.
 *
 * A time budget rather than a record count, because the cost per record is not
 * knowable in advance: it depends on file size, repository age and how many
 * files that session touched. The budget is checked BEFORE starting a record, so
 * one slow record can overrun it but a second cannot begin.
 *
 * Nothing is lost when the budget runs out. An unblamed record stays on disk as
 * pending and the next sweep begins with it (`lastBlamed`), and records that finish
 * set `emittedEventId` and are skipped from then on.
 */
const DEFAULT_SURVIVAL_BLAME_BUDGET_MS = 2_000;

export function survivalBlameBudgetMs(): number {
  const raw = process.env.SEORAK_SURVIVAL_BLAME_BUDGET_MS;
  if (!raw) return DEFAULT_SURVIVAL_BLAME_BUDGET_MS;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_SURVIVAL_BLAME_BUDGET_MS;
}
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Where to ask git about a commit. LOCAL ONLY. */
export interface CommitPlace {
  repoId: string;
  repoLabel: string;
  toplevel: string;
  branch: string | null;
}

/** One commit a session's attributed work landed in. LOCAL ONLY — the sha and the paths
 *  never leave this machine; only counts and the SALTED commit id ship. */
export interface PendingCommit {
  sha: string;
  /** Total non-ignored added lines in the commit (every file). Coverage denominator. */
  added: number;
  /** Of those, lines in files 2+ agents edited — owned by nobody. */
  contested: number;
  /** THIS session's attributed files in this commit. */
  files: SessionFile[];
  /** Where it is, unless that is where the record says. A session can work in two
   *  repositories, and on two branches of one. */
  place?: CommitPlace;
}

/**
 * The per-session attribution-pending record. LOCAL ONLY: `toplevel`, `branch`, the
 * `sha`s and the `path`s NEVER leave the machine — only the derived COUNTS, enums, and
 * salted ids do.
 */
export interface AttributionPending {
  /** Bumped from the retired session-window shape. A v1 record fails to parse and is
   *  pruned on the first new sweep — its session is re-derived from the commit walk. */
  version: 2;
  sessionId: string;
  /** LOCAL. The worker joins agent via the KV session map (ADR-H5), never off this. */
  agent: string;
  repoId: string;
  repoLabel: string;
  toplevel: string;
  /** The branch HEAD was on when the work was observed — the PREFERRED blame ref. Null is
   *  fine: ADR-H0's precedence then resolves the ref by CONTAINMENT, which is the honest
   *  question anyway ("does this work still exist?"). */
  branch: string | null;
  commits: PendingCommit[];
  /** Commits whose credit another commit has now, on the way to a record that may have
   *  them. No record on the disk has this. */
  replaced?: string[];
  /** Whether a commit of the saved record is left out, as its numbers cannot be. Never saved. */
  lost?: true;
  /** Whether a commit was lost so and other credit has come since. What was sent before the loss
   *  has more in it, so that is not sent again. */
  isShort?: true;
  /** Newest attributed commit time (epoch ms). The maturation clock starts HERE (ADR-H3),
   *  which is precisely what decouples survival from `session.end`. */
  lastCommitAt: number;
  /** Legacy single-rung eventId (kept in sync with emittedEventIds["3d"] for backwards
   *  compatibility with on-disk cursors written before multi-rung sweeps). */
  emittedEventId?: string;
  /** Per-rung eventIds of the last sweep this record emitted.
   *
   *  This is what lets the record OUTLIVE its emit, and it has to: a file a session
   *  touched can be committed days later, so its attributed set GROWS. Pruning on emit
   *  would make that late commit form a fresh record holding ONLY the late commits — and
   *  since the worker dedups latest-wins on (sessionId, rung), the thin row would REPLACE
   *  the full one and the session's earlier lines would vanish. Keeping the record means
   *  the late commit merges into the whole set and re-emits the union.
   *
   *  It is also the "already said this" guard: an unchanged set re-derives the SAME
   *  eventId for each matured rung, so the sweep skips it and never re-blames a session it
   *  has already graded at that horizon. */
  emittedEventIds?: Partial<Record<LineSurvivalRung, string>>;
}

function normalizeEmittedEventIds(
  raw: Partial<AttributionPending>,
): Partial<Record<LineSurvivalRung, string>> {
  const out: Partial<Record<LineSurvivalRung, string>> = {};
  if (raw.emittedEventIds && typeof raw.emittedEventIds === "object") {
    for (const rung of LINE_SURVIVAL_RUNGS) {
      const val = raw.emittedEventIds[rung];
      if (typeof val === "string" && val.length > 0) {
        out[rung] = val;
      }
    }
  }
  if (typeof raw.emittedEventId === "string" && raw.emittedEventId.length > 0 && !out["3d"]) {
    out["3d"] = raw.emittedEventId;
  }
  return out;
}

/** Maturation window in days (SEORAK_SURVIVAL_AGE_DAYS, default 3). A bad value falls back
 *  to the default rather than throwing. The rung LABEL stays "3d" regardless — the window
 *  is WHEN the first check fires; the rung is its stable identity. */
export function survivalAgeDays(): number {
  const raw = process.env.SEORAK_SURVIVAL_AGE_DAYS;
  if (!raw) return DEFAULT_SURVIVAL_AGE_DAYS;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_SURVIVAL_AGE_DAYS;
}

/** Sum of a record's attributed lines — the survival DENOMINATOR. */
export function pendingLinesAuthored(pending: Pick<AttributionPending, "commits">): number {
  let total = 0;
  for (const commit of pending.commits) {
    for (const file of commit.files) total += file.added;
  }
  return total;
}

/** Read one pending record, or null on a missing/OLD-VERSION file. A v1 record
 *  (the retired session-window shape) returns null here and the caller prunes it — its
 *  session is re-derived, more accurately, by the commit walk. "unreadable" means that
 *  the file is there and cannot be read, which says nothing about what it holds, "newer" that a
 *  later version of Seorak wrote it, and "damaged" that it is no record, as when it was cut off. */
export function readPending(
  path: string,
): AttributionPending | "unreadable" | "newer" | "damaged" | null {
  let text: string | null;
  try {
    text = readTextIfExists(path);
  } catch {
    return "unreadable";
  }
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "damaged";
  }
  const version = (value as { version?: unknown } | null)?.version;
  if (version === 1) return null;
  if (typeof version === "number" && version > 2) return "newer";
  return parsePending(value) ?? "damaged";
}

function parsePlace(value: unknown): CommitPlace | null {
  const p = (value ?? {}) as Partial<CommitPlace>;
  if (
    typeof p.repoId !== "string" ||
    typeof p.repoLabel !== "string" ||
    typeof p.toplevel !== "string"
  ) {
    return null;
  }
  return {
    repoId: p.repoId,
    repoLabel: p.repoLabel,
    toplevel: p.toplevel,
    branch: typeof p.branch === "string" ? p.branch : null,
  };
}

/** Where a commit of a record is. */
function placeOf(record: CommitPlace, commit: PendingCommit): CommitPlace {
  if (commit.place !== undefined) return commit.place;
  const { repoId, repoLabel, toplevel, branch } = record;
  return { repoId, repoLabel, toplevel, branch };
}

/** Commit to file to the session that has the credit for it, for all of `repoId` that the
 *  records say. Null for a file that two have. */
export async function creditOnRecord(repoId: string): Promise<Map<string, Map<string, string | null>>> {
  const credit = new Map<string, Map<string, string | null>>();
  const dir = survivalPendingDir();
  let names: string[] = [];
  try {
    if (existsSync(dir)) names = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    // The records cannot be looked through, and then nobody is on them.
  }
  for (const name of names) {
    await nextTurn();
    const record = readPending(join(dir, name));
    if (record === null || typeof record === "string") continue;
    for (const commit of record.commits) {
      if (placeOf(record, commit).repoId !== repoId) continue;
      const files = credit.get(commit.sha) ?? new Map<string, string | null>();
      for (const { path } of commit.files) {
        files.set(path, files.has(path) ? null : record.sessionId);
      }
      credit.set(commit.sha, files);
    }
  }
  return credit;
}

/** The commits of `from`, for a record that is somewhere else. */
function movedTo(record: CommitPlace, from: AttributionPending): PendingCommit[] {
  return from.commits.map((commit) => {
    const { place: _place, ...rest } = commit;
    const place = placeOf(from, commit);
    const same =
      place.repoId === record.repoId &&
      place.toplevel === record.toplevel &&
      place.branch === record.branch;
    return same ? rest : { ...rest, place };
  });
}

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const isSessionFile = (file: Partial<SessionFile> | null): boolean =>
  typeof file?.path === "string" &&
  isCount(file.added) &&
  (file.left === undefined ||
    (Array.isArray(file.left) &&
      file.left.every((each) => typeof each?.sha === "string" && typeof each.path === "string")));

/** The record that was saved as `value`, or null when it is none. A commit in it whose numbers
 *  cannot be is left out and `lost`: which of them is wrong is not known, and no event may have
 *  them. PURE. */
export function parsePending(value: unknown): AttributionPending | null {
  const p = (value ?? {}) as Partial<AttributionPending>;
  if (
    p.version !== 2 ||
    typeof p.sessionId !== "string" ||
    typeof p.agent !== "string" ||
    typeof p.repoId !== "string" ||
    typeof p.repoLabel !== "string" ||
    typeof p.toplevel !== "string" ||
    typeof p.lastCommitAt !== "number" ||
    !Array.isArray(p.commits)
  ) {
    return null;
  }
  const commits: PendingCommit[] = [];
  for (const raw of p.commits) {
    if (
      typeof raw?.sha !== "string" ||
      !isCount(raw.added) ||
      !isCount(raw.contested) ||
      !Array.isArray(raw.files) ||
      !raw.files.every(isSessionFile) ||
      pendingLinesAuthored({ commits: [raw] }) + raw.contested > raw.added
    ) {
      continue;
    }
    const place = parsePlace(raw.place);
    commits.push({
      sha: raw.sha,
      added: raw.added,
      contested: raw.contested,
      files: raw.files,
      ...(place === null ? {} : { place }),
    });
  }
  const replaced = Array.isArray(p.replaced)
    ? p.replaced.filter((sha) => typeof sha === "string")
    : [];
  const emittedEventIds = normalizeEmittedEventIds(p);
  const hasEmitted = Object.keys(emittedEventIds).length > 0;
  return {
    version: 2,
    sessionId: p.sessionId,
    agent: p.agent,
    repoId: p.repoId,
    repoLabel: p.repoLabel,
    toplevel: p.toplevel,
    branch: typeof p.branch === "string" ? p.branch : null,
    commits,
    ...(commits.length < p.commits.length ? { lost: true } : {}),
    ...(replaced.length > 0 ? { replaced } : {}),
    ...(p.isShort === true ? { isShort: true } : {}),
    lastCommitAt: p.lastCommitAt,
    ...(emittedEventIds["3d"] !== undefined ? { emittedEventId: emittedEventIds["3d"] } : {}),
    ...(hasEmitted ? { emittedEventIds } : {}),
  };
}

/** Persist a record atomically (flushed tmp + rename): a torn write would reset a whole
 *  session's attribution. Returns whether it did. The commit walk does not re-derive what
 *  could not be written, because it walks each commit once. */
function writePending(pending: AttributionPending): boolean {
  try {
    const path = survivalPendingPath(pending.sessionId);
    mkdirSync(survivalPendingDir(), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(pending), { encoding: "utf8", flush: true });
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

/**
 * `pending` on top of what the same session had before it.
 *
 * Merging is the correctness requirement, not an optimisation: a session's attributed
 * commit set legitimately GROWS, because a file it touched can be committed days after the
 * session ended. Each tick unions the new commits in and bumps the maturation clock to the
 * newest, so a matured record emits under an eventId keyed on the WHOLE sha set — a grown
 * attribution therefore lands as a new row that the worker's latest-wins dedup picks up,
 * rather than being swallowed by `INSERT OR IGNORE` (ADR-H10).
 *
 * `emittedEventIds` carries over from the existing record (the walk has no idea what was
 * already emitted). If the merge changed the sha set, the next sweep derives a different
 * id per matured rung, sees the mismatch, and re-emits the union. PURE.
 */
export function mergePending(
  existing: AttributionPending | null,
  pending: AttributionPending,
): AttributionPending {
  // What only takes commits away says nothing about where the others are.
  const { sessionId, agent, repoId, repoLabel, toplevel, branch } =
    pending.commits.length === 0 && existing !== null ? existing : pending;
  const bySha = new Map<string, PendingCommit>();
  if (existing !== null) {
    for (const commit of movedTo({ repoId, repoLabel, toplevel, branch }, existing)) {
      bySha.set(commit.sha, commit);
    }
  }
  for (const sha of pending.replaced ?? []) bySha.delete(sha);
  for (const commit of pending.commits) bySha.set(commit.sha, commit); // newest wins
  const replaced = [...new Set([...(existing?.replaced ?? []), ...(pending.replaced ?? [])])];

  // Overflow drops the OLDEST commits: `commits` is oldest-first, so the freshest evidence
  // is what a capped session keeps.
  const commits = [...bySha.values()].slice(-PENDING_COMMIT_CAP);

  const existingEmitted = existing ? normalizeEmittedEventIds(existing) : {};
  const incomingEmitted = normalizeEmittedEventIds(pending);
  const emittedEventIds: Partial<Record<LineSurvivalRung, string>> = {
    ...existingEmitted,
    ...incomingEmitted,
  };
  const hasEmitted = Object.keys(emittedEventIds).length > 0;
  return {
    version: 2,
    sessionId,
    agent,
    repoId,
    repoLabel,
    toplevel,
    branch,
    commits,
    ...(replaced.length > 0 ? { replaced } : {}),
    ...(existing?.lost || existing?.isShort ? { isShort: true } : {}),
    lastCommitAt: Math.max(pending.lastCommitAt, existing?.lastCommitAt ?? 0),
    ...(emittedEventIds["3d"] !== undefined ? { emittedEventId: emittedEventIds["3d"] } : {}),
    ...(hasEmitted ? { emittedEventIds } : {}),
  };
}

/** Whether the numbers of all that a record has cannot be. None is written without a commit. */
const hasNoCommit = (record: AttributionPending | null): boolean => record?.commits.length === 0;

/**
 * Merge a session's attribution into its record on the disk. Returns whether that is
 * done. A record that cannot be read is left alone, since a merge with nothing would drop what
 * it holds.
 */
export function recordAttributionPending(pending: AttributionPending): boolean {
  const found = readPending(survivalPendingPath(pending.sessionId));
  const existing = typeof found === "object" && hasNoCommit(found) ? "damaged" : found;
  if (existing === "unreadable" || existing === "newer") return false;
  // New credit takes the place of a damaged record, or it would wait for one that never heals.
  const { replaced: _replaced, ...merged } = mergePending(
    existing === "damaged" ? null : existing,
    pending,
  );
  if (existing === "damaged" && merged.commits.length === 0) return false; // a person can still repair it
  const path = survivalPendingPath(pending.sessionId);
  if (existing === "damaged" || existing?.lost) {
    try {
      keepDamaged(path);
    } catch {
      return false;
    }
  }
  if (merged.commits.length > 0) return writePending(merged);
  // Everything it had is somebody else's now, or in a commit that several agents share.
  if (existing === null) return true;
  prunePending(path);
  return !existsSync(path);
}

/**
 * Mark a record's rung as emitted under `eventId`. Called by the daemon AFTER the event is
 * durably appended, so a crash in between just re-emits next sweep — under the same
 * deterministic id, which the D1 PK collapses.
 *
 * Re-reads rather than mutating a stale in-memory copy: the commit walk runs in the same
 * tick and may have merged a new commit into this record since the sweep read it.
 */
export function markPendingEmitted(path: string, eventId: string): void;
export function markPendingEmitted(
  path: string,
  rung: LineSurvivalRung,
  eventId: string,
): void;
export function markPendingEmitted(
  path: string,
  rungOrEventId: string,
  maybeEventId?: string,
): void {
  const rung: LineSurvivalRung =
    maybeEventId !== undefined ? (rungOrEventId as LineSurvivalRung) : "3d";
  const eventId = maybeEventId !== undefined ? maybeEventId : rungOrEventId;
  unmarked.delete(`${path}\0${rung}`);
  const pending = readPending(path);
  if (pending === null || pending === "damaged" || pending === "newer") return;
  const marked = pending !== "unreadable" && !pending.lost && writeMark(path, pending, rung, eventId);
  if (!marked) unmarked.set(`${path}\0${rung}`, eventId);
}

/** Record and rung to the event that was sent for it and could not be marked, so that a disk
 *  that takes no more does not have it sent again in every sweep. */
const unmarked = new Map<string, string>();

function writeMark(
  path: string,
  pending: AttributionPending,
  rung: LineSurvivalRung,
  eventId: string,
): boolean {
  // An older version named the record of some ids in another way.
  if (path !== survivalPendingPath(pending.sessionId)) return false;
  const emittedEventIds: Partial<Record<LineSurvivalRung, string>> = {
    ...normalizeEmittedEventIds(pending),
    [rung]: eventId,
  };
  return writePending({
    ...pending,
    ...(emittedEventIds["3d"] !== undefined ? { emittedEventId: emittedEventIds["3d"] } : {}),
    emittedEventIds,
  });
}

/**
 * Turn one credited session from a commit walk into an attribution-pending record. PURE
 * (no I/O) so the mapping is unit-testable without a repo, and so the daemon's job stays a
 * loop rather than a translation layer.
 *
 * The commit cap bites HERE as well as at merge time: a session that landed more than
 * `PENDING_COMMIT_CAP` commits keeps its newest ones (the walk hands them oldest-first), so
 * an overflow loses the OLDEST evidence rather than the freshest.
 */
export function pendingFromAttribution(
  repo: { repoId: string; repoLabel: string; toplevel: string; branch: string | null },
  session: SessionAttribution,
): AttributionPending {
  const { repoId, repoLabel } = repo;
  const newest = session.commits.at(-1);
  const place = {
    repoId,
    repoLabel,
    toplevel: newest?.toplevel ?? repo.toplevel,
    branch: newest === undefined ? repo.branch : newest.branch,
  };
  const commits = session.commits.slice(-PENDING_COMMIT_CAP).map((c): PendingCommit => ({
    sha: c.sha,
    added: c.added,
    contested: c.contested,
    files: c.files,
    ...(c.toplevel === place.toplevel && c.branch === place.branch
      ? {}
      : { place: { repoId, repoLabel, toplevel: c.toplevel, branch: c.branch } }),
  }));
  return {
    version: 2,
    sessionId: session.sessionId,
    agent: session.agent,
    ...place,
    commits,
    lastCommitAt: session.lastCommitAt,
  };
}

/** Prune a pending cursor. Exported so the DAEMON prunes AFTER a durable append — a crash
 *  between emit and disk then loses nothing (the entry stays pending, and the
 *  deterministic eventId dedups the re-emit on the D1 PK). */
export function prunePending(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // a leftover pending file is harmless; it is re-evaluated next sweep.
  }
}

/** Whole days between two epoch-ms instants (floored, never negative). */
function ageDays(fromMs: number, nowMs: number): number {
  const days = Math.floor((nowMs - fromMs) / MS_PER_DAY);
  return days > 0 ? days : 0;
}

/** Whether a record is past the horizon within which its set can still grow. */
export function pendingExpired(pending: AttributionPending, nowMs: number): boolean {
  return ageDays(pending.lastCommitAt, nowMs) > PENDING_RETENTION_DAYS;
}

/** The records that cannot be graded and were named already. */
const named = new Set<string>();

/** Leave a record that is damaged where it is, for a person to repair, or a newer one for the
 *  Seorak that wrote it, as long as a whole one would be kept. What it holds is nowhere else. */
function keepUngraded(path: string, state: "damaged" | "newer", nowMs: number): void {
  try {
    if (ageDays(statSync(path).mtimeMs, nowMs) > PENDING_RETENTION_DAYS) prunePending(path);
  } catch {
    return; // it is gone, or the next sweep can say
  }
  if (named.has(path)) return;
  named.add(path);
  const what = state === "newer" ? "from a newer Seorak" : "damaged";
  console.error(`[seorak/collector] the survival record ${path} is ${what}, so its session is not graded`);
}

/** A matured entry's emittable event paired with the record path the daemon marks emitted
 *  AFTER it durably appends the event. */
export interface SweptLineSurvival {
  event: SessionLineSurvivalEvent;
  pendingPath: string;
}

/**
 * The deterministic eventId (ADR-H10). Versioned `v2` so it is DISTINCT from the retired
 * session-window mechanism's id: D1 is `INSERT OR IGNORE`, so re-emitting under the OLD
 * id would be silently dropped and the old, session-window-attributed counts would win
 * forever. The SHA SET is in the seed so a GROWN attribution produces a new row (which
 * latest-wins picks up) while an unchanged one collapses on the PK.
 *
 * Do NOT "fix" the collision by changing the RUNG instead: `(sessionId, rung)` is the
 * worker's read-dedup key, so a new rung makes the old and new rows DIFFERENT keys and the
 * session is COUNTED TWICE.
 */
export function survivalEventId(
  sessionId: string,
  shas: string[],
  rung: LineSurvivalRung = "3d",
): string {
  const set = [...new Set(shas)].sort().join(",");
  return saltedHash(`linesurvival\0v2\0${sessionId}\0${rung}\0${set}`);
}

/** The salted, non-reversible commit id that ships (never the sha). Namespaced so it
 *  cannot collide with a repoId/fileId hash of the same input. */
export function saltedCommitId(sha: string): string {
  return saltedHash(`commit\0${sha}`);
}

/** The record the last sweep blamed last. The next one goes on after it, because a file can
 *  be so large that git does not blame it in time, and its record would use up every sweep. */
let lastBlamed = "";

/** What git said about the commits of a record that are in one place. */
interface GradedPlace {
  place: CommitPlace;
  commits: PendingCommit[];
  ctx: SessionLineSurvivalEvent["gitContext"];
  result: LineSurvivalResult;
}

/** Record and rung to the event about a part of it, and which commits could be asked about then.
 *  While these are the same, git is not asked again. In memory only: a restart asks once. */
const partly = new Map<string, { eventId: string; asked: string }>();

/** After how many sweeps that a file had no blame in the check is stored as unknown. Git then
 *  answers other questions about that file, so an hour more changes little, and a check that
 *  waits for ever is missing from every count without a word. */
const BLAME_SWEEPS = 3;

/** Session to the events it was owed when git did not blame one of its files, and in how many
 *  sweeps in a row. In memory only: a restart counts from the start. */
const unanswered = new Map<string, { owed: string; sweeps: number }>();

/** The folder to ask about a place, or null while there is none. */
function folderOf(place: CommitPlace, registry: RepoRegistry): string | null {
  const toplevel = repoIsGone(place.toplevel) ? registry[place.repoId]?.toplevel : place.toplevel;
  return toplevel === undefined || repoIsGone(toplevel) ? null : toplevel;
}

/**
 * Check a record in every place it has commits in and on every branch there that has some, and
 * add up what is found. Work that cannot be found, while other work can, is left out of the
 * lines and commits that are counted, just as a record of nothing else has no rate. The
 * repository with most of the lines gives the event its name. Null when there is a place git
 * could not speak for, or none that is there. While only some are, those are counted and
 * `isPart` is true. `asked` says for which commits git was asked. A place with a file that git
 * does not blame is one it could not speak for, until that is so for `owed` in `BLAME_SWEEPS`
 * sweeps in a row. Then the fate of the work on that branch is unknown.
 */
async function gradeRecord(
  pending: AttributionPending,
  owed: string,
  registry: RepoRegistry,
  signal: AbortSignal | undefined,
): Promise<
  | (Pick<GradedPlace, "place" | "ctx" | "result"> & { counted: PendingCommit[]; isPart: boolean; asked: string })
  | null
> {
  const places = new Map<string, { place: CommitPlace; commits: PendingCommit[] }>();
  for (const commit of pending.commits) {
    const place = placeOf(pending, commit);
    const key = JSON.stringify([place.repoId, place.toplevel, place.branch]);
    const held = places.get(key);
    if (held === undefined) places.set(key, { place, commits: [commit] });
    else held.commits.push(commit);
  }

  const graded: GradedPlace[] = [];
  const away = new Set<PendingCommit>();
  let isUnanswered = false;
  for (const { place, commits } of places.values()) {
    const { away: silent } = await sortOutHanging([place.toplevel, registry[place.repoId]?.toplevel ?? place.toplevel]);
    if (silent.length > 0) return null;
    // Honest-empty gate: a repo that git cannot read emits nothing, now.
    const toplevel = folderOf(place, registry);
    if (toplevel === null) {
      for (const commit of commits) away.add(commit);
      continue;
    }
    await nextTurn();
    if (signal?.aborted) return null;
    const ctx = await readGitContext(toplevel, signal ?? new AbortController().signal);
    if (ctx === null || ctx === "no-repo") return null;

    const parts = await captureSurvivalByBranch(toplevel, place.branch, commits, signal);
    // TRANSIENT git failure, a stop, or a folder that went away meanwhile.
    if (parts === null || repoIsGone(toplevel)) return null;
    for (const { commits: some, result } of parts) {
      if (result === "unanswered") {
        isUnanswered = true;
        graded.push({ place, commits: some, ctx, result: { fate: "unknown", linesSurviving: 0, filesGoneFromTip: 0 } });
      } else graded.push({ place, commits: some, ctx, result });
    }
  }
  if (isUnanswered) {
    const held = unanswered.get(pending.sessionId);
    const sweeps = held?.owed === owed ? held.sweeps + 1 : 1;
    unanswered.set(pending.sessionId, { owed, sweeps });
    if (sweeps < BLAME_SWEEPS) return null;
  } else unanswered.delete(pending.sessionId);

  const found = graded.filter(({ result }) => result.fate !== "unreachable" && result.fate !== "unknown");
  const counted = found.length > 0 ? found : graded;
  const [most] = [...counted].sort((a, b) => pendingLinesAuthored(b) - pendingLinesAuthored(a));
  if (most === undefined) return null;
  const linesSurviving = counted.reduce((sum, { result }) => sum + result.linesSurviving, 0);
  return {
    place: most.place,
    ctx: most.ctx,
    counted: counted.flatMap(({ commits }) => commits),
    isPart: away.size > 0,
    asked: pending.commits.map((commit) => `${commit.sha} ${!away.has(commit)}`).join(),
    result: {
      fate: linesSurviving > 0 ? "retained" : most.result.fate,
      linesSurviving,
      filesGoneFromTip: counted.reduce((sum, { result }) => sum + result.filesGoneFromTip, 0),
    },
  };
}

/** After how many records that owe no check the event loop is given back: some 2 ms. */
const RECORDS_AT_ONCE = 50;

/**
 * sweepAttributedSurvival(nowIso, signal): the daemon sweep step. For each record with one or more
 * matured rungs (3d, 7d, 30d measured from its NEWEST attributed commit, ADR-H3) whose sha
 * set has changed since that rung was last emitted, blame each attributed file ONCE against
 * the commit it was attributed to and build one `session.linesurvival` per owed rung,
 * returned WITH its record path so the daemon marks each rung emitted only AFTER a durable
 * append.
 *
 * It gives the event loop back before each record that owes one and each file, and ends there once
 * `signal` is aborted. The record it is at then stays owed, and those before it are returned.
 */
export async function sweepAttributedSurvival(
  nowIso: string,
  signal?: AbortSignal,
): Promise<SweptLineSurvival[]> {
  const dir = survivalPendingDir();
  let names: string[];
  try {
    if (!existsSync(dir)) return [];
    names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  names.push(...names.splice(0, names.findIndex((name) => name > lastBlamed)));

  const nowMs = Date.parse(nowIso);
  const minAge3d = survivalAgeDays();
  const repoLabels = captureSettings().repoLabels;
  const registry = loadRegistry();
  const swept: SweptLineSurvival[] = [];
  // Measured against a monotonic clock, not `nowMs`: the caller's instant is the
  // event timestamp and may be minutes old by the time the sweep runs.
  let blameDeadline = performance.now() + survivalBlameBudgetMs();

  for (const [index, name] of names.entries()) {
    if (index % RECORDS_AT_ONCE === RECORDS_AT_ONCE - 1) {
      const from = performance.now();
      await nextTurn();
      if (signal?.aborted) break;
      blameDeadline += performance.now() - from;
    }
    const path = join(dir, name);
    const pending = readPending(path);
    if (pending === "unreadable") continue;
    if (pending === "damaged" || pending === "newer") {
      keepUngraded(path, pending, nowMs);
      continue;
    }
    if (!pending) {
      // A v1 record from the retired session-window mechanism. Prune so it stops being
      // scanned; the commit walk re-derives the session more accurately.
      prunePending(path);
      continue;
    }

    const age = ageDays(pending.lastCommitAt, nowMs);
    if (pendingExpired(pending, nowMs)) {
      prunePending(path);
      continue;
    }
    // Without the commit that is lost, what was sent already would be sent again with less.
    if (hasNoCommit(pending) || pending.lost) {
      keepUngraded(path, "damaged", nowMs);
      continue;
    }

    const shas = pending.commits.map((c) => c.sha);
    const canAsk = async (): Promise<string> => {
      const isThere = new Map<string, boolean>();
      const folders = pending.commits.flatMap((commit) => {
        const { repoId, toplevel } = placeOf(pending, commit);
        return [toplevel, registry[repoId]?.toplevel ?? toplevel];
      });
      const { away } = await sortOutHanging(folders);
      return pending.commits
        .map((commit) => {
          const place = placeOf(pending, commit);
          const key = `${place.repoId} ${place.toplevel}`;
          const isAway = [place.toplevel, registry[place.repoId]?.toplevel].some((folder) => folder && away.includes(folder));
          if (!isThere.has(key)) isThere.set(key, !isAway && folderOf(place, registry) !== null);
          return `${commit.sha} ${isThere.get(key)}`;
        })
        .join();
    };
    const owedRungs: Array<{ rung: LineSurvivalRung; eventId: string; priorId?: string }> = [];
    for (const rung of LINE_SURVIVAL_RUNGS) {
      if (age < rungMinAgeDays(rung, minAge3d)) continue;
      const eventId = survivalEventId(pending.sessionId, shas, rung);
      const priorId =
        pending.emittedEventIds?.[rung] ??
        (rung === "3d" ? pending.emittedEventId : undefined);
      if (eventId === priorId) continue; // same set at this horizon — no re-blame
      if (pending.isShort && priorId !== undefined) continue;
      if (unmarked.get(`${path}\0${rung}`) === eventId) {
        markPendingEmitted(path, rung, eventId); // sent already, and only that is not noted
        continue;
      }
      const part = partly.get(`${path}\0${rung}`);
      if (part !== undefined && part.eventId === priorId && part.asked === (await canAsk())) continue;
      owedRungs.push({ rung, eventId, ...(priorId === undefined ? {} : { priorId }) });
    }
    if (owedRungs.length === 0) continue;

    // Everything above is a file read and a comparison; everything below spawns
    // git. The time runs out here rather than mid-record, so the work already
    // done is not wasted; only a stop ends inside a record. Either leaves the
    // record exactly as it was found. The time is read before the loop is given
    // back: what others do there is not this sweep's to pay for, or a busy daemon
    // could keep it from its first record.
    if (performance.now() >= blameDeadline) break;
    await nextTurn();
    if (signal?.aborted) break;
    lastBlamed = name;

    const graded = await gradeRecord(
      pending,
      owedRungs.map(({ eventId }) => eventId).join(),
      registry,
      signal,
    );
    // Git could not say, or a stop: retry next sweep.
    if (graded === null) continue;
    const { ctx, result, place, counted, isPart, asked } = graded;
    const linesAuthored = pendingLinesAuthored({ commits: counted });
    const commits: LineSurvivalCommit[] = counted.map((c) => ({
      id: saltedCommitId(c.sha),
      added: c.added,
      contested: c.contested,
      authored: c.files.reduce((sum, f) => sum + f.added, 0),
    }));

    for (const { rung, eventId: wholeId, priorId } of owedRungs) {
      // An event about a part has the id of that part. The whole stays owed, and takes its place
      // when the other repository is there again.
      const eventId = isPart
        ? survivalEventId(pending.sessionId, counted.map((c) => c.sha), rung)
        : wholeId;
      if (isPart) partly.set(`${path}\0${rung}`, { eventId, asked });
      if (isPart && [priorId, unmarked.get(`${path}\0${rung}`)].includes(eventId)) continue;
      const event: SessionLineSurvivalEvent = {
        kind: "session.linesurvival",
        eventId,
        sessionId: pending.sessionId,
        at: nowIso,
        repoId: place.repoId,
        ...(repoLabels ? { repoLabel: place.repoLabel } : {}),
        gitContext: ctx,
        rung,
        fate: result.fate,
        commitsChecked: counted.length,
        linesAuthored,
        linesSurviving: result.linesSurviving,
        commits,
        filesGoneFromTip: result.filesGoneFromTip,
      };
      swept.push({ event, pendingPath: path });
    }
  }

  // The names can be switched off while git is at work, and nothing is written yet.
  if (!captureSettings().repoLabels) for (const { event } of swept) delete event.repoLabel;
  return swept;
}
