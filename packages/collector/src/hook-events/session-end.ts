/**
 * What the session-end hook builds: session.end, the git delta since the session
 * started, and the integrity receipt over its recorded events.
 */
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { SessionDeltaEvent, SessionEvent, SessionIntegrityEvent } from "@seorak/types";
import { SESSION_ID_SHAPE, type CanonicalInput } from "../adapters/types.ts";
import {
  addToStart,
  captureSessionDelta,
  type Checkout,
  diffShaOnRecord,
  diffsLeftOpen,
  editedWithoutStartIn,
  forgetSessionStartCount,
  forgetSessionStartGit,
  momentumEnabled,
  type OpenCheckout,
  uncountedElsewhere,
  type RecordedSessionStart,
  repoIdentity,
  checkoutOf,
  sessionDiffBase,
} from "../git.ts";
import { deriveSessionIntegrityEvent, whyDiffUnreadAtEnd, runScope } from "../integrity/index.ts";
import {
  hygieneOnRecord,
  runPayloadsIn,
  storedEventOf,
} from "../integrity/run-rows.ts";
import { openLocalHistory } from "../local-store/schema.ts";
import { closesDiff, hasEndedOutside, openWorkOf, openWorkOnRecord } from "../open-work.ts";
import { localHistoryDatabasePath } from "../paths.ts";
import { uncountedOf } from "./counted-delta.ts";
import { newEventId, nowIso } from "./envelope.ts";

export function toSessionEnd(input: CanonicalInput): SessionEvent | undefined {
  if (!input.sessionId || input.phase !== "end") return undefined;
  return {
    kind: "session.end",
    eventId: newEventId(),
    sessionId: input.sessionId,
    at: nowIso(),
    // The adapter already mapped the native reason to the SessionEndEvent enum;
    // default to "other" (a real bucket) when absent.
    reason: parseReason(input.endReason),
  };
}

/**
 * Whether the session did nothing since its receipt, so that this end repeats the one that
 * made it. Gemini CLI ends an interactive session two or three times in a row. The repeated
 * end would replace what the first one measured with a delta that knows no commits and a
 * receipt that saw none.
 */
export function endedAlready(sessionId: string | undefined): boolean {
  if (!sessionId || !existsSync(localHistoryDatabasePath())) return false;
  try {
    const db = openLocalHistory();
    try {
      const newest = db
        .prepare(
          `SELECT kind FROM local_event
            WHERE session_id = ?
              AND kind IN ('session.integrity', 'session.start', 'session.prompt', 'tool.call',
                           'session.turn', 'session.compact')
            ORDER BY local_seq DESC LIMIT 1`,
        )
        .get(sessionId) as { kind?: unknown } | undefined;
      return newest?.kind === "session.integrity";
    } finally {
      db.close();
    }
  } catch {
    return false; // The end is then stored as any other.
  }
}

/**
 * The delta that a repeated end still owes: the first one had a start and could not count from
 * it. A start whose commits are all on record is used up, for an end can be killed in between.
 */
export function toOwedDelta(
  input: CanonicalInput,
  start: RecordedSessionStart | null,
): SessionDeltaEvent | undefined {
  if (!input.sessionId || !start?.startSha) return undefined;
  const delta = toSessionDelta(input, start);
  if (delta?.commitsLanded === undefined) return undefined;
  const db = openLocalHistory();
  try {
    const isStored = db.prepare("SELECT 1 FROM local_event WHERE event_id = ?").get(delta.eventId);
    if (isStored === undefined) return delta;
  } finally {
    db.close();
  }
  forgetCountedStart(input.sessionId, start, delta.repoId);
  return undefined;
}

/** Forget a start that a repeated end has counted from. Only such a start tells the receipt of an end
 *  outside any repository from one of this checkout, so what is left of it says so. */
export function forgetCountedStart(sessionId: string, start: RecordedSessionStart, countedIn: string): void {
  const db = openLocalHistory();
  let left = start;
  try {
    if (hasEndedOutside(db, sessionId, start)) {
      left = { ...start, hasMoved: true, storedThrough: openWorkOf(db, sessionId, null).storedThrough };
    }
  } finally {
    db.close();
  }
  forgetSessionStartCount(sessionId, left, countedIn);
}

/**
 * toSessionDelta(input, start): the session-bounded git delta event (item 3), built at
 * session.end from the start + the end working-tree state. undefined when
 * momentum is disabled, cwd is not a repo, git could not say what is uncommitted, or
 * identity is unresolvable. COUNTS +
 * ids/enum only — no sha, no path, no diff.
 */
export function toSessionDelta(
  input: CanonicalInput,
  start: RecordedSessionStart | null,
): SessionDeltaEvent | undefined {
  if (!momentumEnabled() || !input.sessionId) return undefined;
  const cwd = input.cwd ?? process.cwd();
  const identity = repoIdentity(cwd);
  const counts = captureSessionDelta(cwd, start);
  if (!identity || !counts) return undefined;
  // A delta without a count takes a new id, or the count of the next end would be ignored.
  const counted =
    start && counts.commitsLanded !== undefined
      ? uncountedOf(input.sessionId, start, {
          cwd,
          repoId: identity.repoId,
          commitsLanded: counts.commitsLanded,
        })
      : null;
  const { eventId, commitsLanded } = counted ?? { eventId: newEventId(), commitsLanded: undefined };
  return {
    kind: "session.delta",
    eventId,
    sessionId: input.sessionId,
    at: nowIso(),
    repoId: identity.repoId,
    repoLabel: identity.repoLabel,
    gitContext: counts.gitContext,
    startGitContext: counts.startGitContext,
    headMoved: counts.headMoved || (commitsLanded ?? 0) > 0,
    filesTouchedUncommitted: counts.filesTouchedUncommitted,
    linesAddedUncommitted: counts.linesAddedUncommitted,
    linesDeletedUncommitted: counts.linesDeletedUncommitted,
    generatedLinesExcludedUncommitted: counts.generatedLinesExcludedUncommitted,
    ...(commitsLanded === undefined ? {} : { commitsLanded }),
  };
}

/**
 * What the receipt reads of the whole recorded session, however long it was: its starts,
 * its git deltas, its edits and its checks.
 */
function* recordedRun(
  db: DatabaseSync,
  sessionId: string,
  delta: SessionDeltaEvent | undefined,
): Generator<SessionEvent> {
  let isDeltaStored = false;
  for (const payload of runPayloadsIn(db, sessionId, ["session.start", "session.delta"])) {
    const event = storedEventOf(payload);
    if (event === null) continue;
    if (event.eventId === delta?.eventId) isDeltaStored = true;
    yield event;
  }
  if (delta !== undefined && !isDeltaStored) yield delta;
}

/** Where the diff of this end begins, and whether it has edits to hold. */
export interface OpenDiff {
  baseSha: string | null;
  edited?: boolean | undefined;
  /** When the work in it began. */
  since?: string | null | undefined;
  storedThrough?: number | null;
  checkout?: Checkout | null;
  editedAt?: string | undefined;
  openElsewhere?: OpenCheckout[];
  /** Why the diff is not inspected, where that is known by now: git capture is off, git did not
   *  say where it begins, or the end before this one said why and the run did nothing since. */
  diffUnread?: string | undefined;
}

function reasonOnRecord(
  sessionId: string,
  start: RecordedSessionStart | null,
  here: { repoId: string | null; cwd: string },
): string | undefined {
  if (start === null || !existsSync(localHistoryDatabasePath())) return undefined;
  const db = openLocalHistory();
  try {
    if (hygieneOnRecord(db, sessionId, start, here)?.diffInspected !== false) return undefined;
    // An end outside any repository left no word, and its work is not here any more.
    return start.diffUnread ?? (here.repoId === null ? undefined : "not_read");
  } finally {
    db.close();
  }
}

/** `seorak verify` asks the same while the session is open. */
export function toOpenDiff(
  input: CanonicalInput,
  start: RecordedSessionStart | null,
  delta: SessionDeltaEvent | undefined,
): OpenDiff {
  const { sessionId, cwd = process.cwd() } = input;
  if (!sessionId) return { baseSha: null };
  if (!momentumEnabled()) {
    // Nothing is read now, and the diff still begins where this start says.
    const { storedThrough, checkout, editedAt, openElsewhere } = start ?? {};
    return {
      baseSha: start && diffShaOnRecord(start),
      storedThrough: storedThrough ?? null,
      checkout: checkout ?? null,
      editedAt,
      openElsewhere: openElsewhere ?? [],
      diffUnread: "not_read",
    };
  }
  const repoId = delta?.repoId ?? null;
  const work = openWorkOnRecord(sessionId, repoId);
  const checkout = checkoutOf(cwd);
  const base = sessionDiffBase(cwd, repoId, start, work);
  return {
    baseSha: base?.sha ?? null,
    edited: work?.hasEdits,
    since: base?.since,
    storedThrough: work?.storedThrough ?? null,
    checkout,
    editedAt: editedWithoutStartIn(start, checkout),
    openElsewhere: diffsLeftOpen(start, checkout, work?.closings ?? []),
    diffUnread:
      reasonOnRecord(sessionId, start, { repoId, cwd }) ?? (base === null ? "not_read" : undefined),
  };
}

/**
 * Derive a deterministic `session.integrity` receipt at hook session end from
 * the session's recorded event stream, local git diff hygiene, and 24h rescue
 * history in `history.sqlite`. Returns undefined on a missing or invalid session
 * id. A history that cannot be read throws, so that the hook reports the receipt
 * it lost; git that cannot be read only leaves its part of the receipt empty.
 */
export function toSessionIntegrity(
  input: CanonicalInput,
  options: Partial<Pick<OpenDiff, "baseSha" | "edited" | "since">> & {
    start?: RecordedSessionStart | null;
    delta?: SessionDeltaEvent;
  } = {},
): SessionIntegrityEvent | undefined {
  if (!input.sessionId || !SESSION_ID_SHAPE.test(input.sessionId) || input.phase !== "end") {
    return undefined;
  }
  const agent = input.agent ?? "claude-code";
  const gitRange = momentumEnabled()
    ? { cwd: input.cwd ?? process.cwd(), baseSha: options.baseSha ?? null, edited: options.edited, since: options.since }
    : {};
  const dbPath = localHistoryDatabasePath();
  if (!existsSync(dbPath)) {
    return deriveSessionIntegrityEvent({
      sessionId: input.sessionId,
      agent,
      repoId: options.delta?.repoId ?? null,
      repoLabel: options.delta?.repoLabel ?? null,
      events: options.delta ? [options.delta] : [],
      ...gitRange,
    });
  }
  const db = openLocalHistory();
  try {
    return deriveSessionIntegrityEvent({
      sessionId: input.sessionId,
      agent,
      repoId: options.delta?.repoId ?? null,
      repoLabel: options.delta?.repoLabel ?? null,
      events: recordedRun(db, input.sessionId, options.delta),
      preserveSameTimestampOrder: true,
      ...gitRange,
      // A run that did nothing since its last receipt has no newer diff of its own.
      hygiene: hygieneOnRecord(db, input.sessionId, options.start ?? null, {
        repoId: options.delta?.repoId ?? null,
        cwd: input.cwd ?? process.cwd(),
      }),
      db,
    });
  } finally {
    db.close();
  }
}

/**
 * Once the delta and the receipt of an end are stored, forget the start they were measured
 * from. Only a count uses a start up, and one that names no commit can never give a count. A
 * receipt that leaves the diff open keeps the commit it began at, for the next end, and why
 * nobody read it.
 */
export function forgetUsedStart(
  sessionId: string,
  start: RecordedSessionStart | null,
  stored: {
    cwd?: string | undefined;
    delta: SessionDeltaEvent | undefined;
    integrity: SessionIntegrityEvent | undefined;
    diff: OpenDiff;
  },
): void {
  const hasCounted = stored.delta?.commitsLanded !== undefined;
  const { baseSha, storedThrough = null, checkout = null, editedAt, openElsewhere = [] } = stored.diff;
  const isStillOwed = Boolean(start?.startSha) && !hasCounted;
  if (start && isStillOwed && (checkout === null || checkout.id !== start.checkout?.id)) {
    // An end in another checkout, or in none, says nothing of the diff that is open at this start,
    // and its receipt closes none.
    const work = stored.integrity && checkout && start.checkout ? openWorkOnRecord(sessionId, null) : null;
    if (work) addToStart(sessionId, start, { hasMoved: true, storedThrough: work.storedThrough });
    return;
  }
  const isDiffOpen = stored.integrity !== undefined && !closesDiff(stored.integrity.receipt);
  const repoId = stored.delta?.repoId ?? null;
  const diffSha = isDiffOpen ? baseSha : null;
  const isUnread = stored.integrity?.receipt.hygiene.diffInspected === false;
  const whyUnread =
    stored.diff.diffUnread ??
    (diffSha === null ? undefined : whyDiffUnreadAtEnd(
          stored.cwd ?? process.cwd(),
          diffSha,
          runScope(sessionId, stored.diff.since),
        ));
  const word = isUnread
    ? { diffUnread: whyUnread ?? null, receiptId: stored.integrity!.eventId }
    : {};
  if (start && isStillOwed) {
    // With git capture off nothing was asked, so this end has no word on the diff.
    if (isUnread && momentumEnabled()) addToStart(sessionId, start, word);
    return;
  }
  const uncounted = uncountedElsewhere(start, hasCounted ? repoId : undefined);
  forgetSessionStartGit(sessionId, start, {
    diffSha, repoId, storedThrough, checkout, editedAt, openElsewhere, uncounted, ...word,
  });
}

/**
 * Map a SessionEnd reason straight through when recognized, else DEFAULT to
 * "other" (a real bucket, never a fabricated value). The adapter already mapped
 * the native value to this enum; this is the builder-side safety net for an
 * unrecognized value. LIFECYCLE only — never a quality signal.
 */
function parseReason(raw: string | undefined): import("@seorak/types").SessionEndEvent["reason"] {
  switch (raw) {
    case "clear":
    case "resume":
    case "logout":
    case "prompt_input_exit":
    case "bypass_permissions_disabled":
    case "other":
      return raw;
    default:
      return "other";
  }
}
