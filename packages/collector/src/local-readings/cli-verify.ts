/**
 * The verification answer for one run, for `seorak verify` and the loopback plane.
 * Apart from `verification.ts` because it also reads the working tree it runs in,
 * which the private query never does.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  ABANDONED_THRESHOLD_MS,
  VERIFICATION_CHECK_KINDS,
  WAITING_ABANDONED_THRESHOLD_MS,
  type PrivateResourceReadiness,
  type PrivateVerifyHandoffReadiness,
  type RunVerificationReceipt,
  type RunVerificationStatus,
  type SessionHygieneFacts,
  type ToolCallEvent,
  type VerificationCheckKind,
  type VerifyAdvisoryReason,
  type VerifyBlockingReason,
} from "@seorak/types";
import {
  GIT_WAS_SILENT,
  ifGitAnswers,
  lookUpRepoIdentity,
  momentumEnabled,
  momentumIgnoreGlobs,
  peekSessionStartGit,
  sessionDiffBase,
  sessionsOfCheckout,
  type SessionsOfCheckout,
  uncommittedCounts,
  type UncommittedCounts,
} from "../git.ts";
import {
  type DiffUnread,
  inspectGitDiffHygiene,
  newFilesNotRead,
  runScope,
  runsThatWroteIn,
  writtenFilesOf,
  scanUnifiedDiffHygiene,
  whyDiffUnread,
} from "../integrity/index.ts";
import {
  checksWithoutResult,
  foldRunReceipt,
  hasPassingCheck,
  isAppliedEdit,
  openFailuresBehind,
  showsPassingChecks,
} from "../integrity/receipt.ts";
import { isReceiptOfElsewhere } from "../integrity/receipt-in-folder.ts";
import { COUNTED_CALL_SQL } from "../integrity/run-rows.ts";
import { closesDiff, hasEndedOutside, openWorkOf } from "../open-work.ts";
import { localSessionCapabilities } from "../local-projection.ts";
import {
  evaluateVerifyHandoffReadiness,
  readLocalResourceReadiness,
  type LocalResourceReadinessReader,
} from "../local-resource-readiness.ts";
import {
  DISPLAYABLE_SESSION_SQL,
  mapLocalSessionRow,
  type LocalSessionRow,
} from "../local-store.ts";
import { EVENT_TIME_SQL } from "../local-store/event-time.ts";
import { withExistingHistory, withReadSnapshot } from "./history.ts";
import {
  completeStoredReceipt,
  deriveRunVerificationReceiptFromToolCalls,
  foldRunVerificationRows,
  type RunVerificationRow,
} from "./verification.ts";
import { NO_USAGE_SHOWN } from "../usage-counting.ts";

/**
 * Pure, content-free diff hygiene classifier over unified git diff text.
 * Delegates to `scanUnifiedDiffHygiene` so CLI verification and collector hooks
 * share one exact rule set.
 */
export function inspectUnifiedDiffHygiene(
  diffText: string,
): Omit<SessionHygieneFacts, "editThrashFiles"> {
  const { editThrashFiles: _ignored, ...rest } = scanUnifiedDiffHygiene(diffText, 0);
  return rest;
}

/** What the end of a run can have said of its diff. */
const WORDS_OF_AN_END = ["empty", "commits_unknown", "refused", "hidden", "not_read"] as const satisfies DiffUnread[];

/** One active session in the checkout, judged as `--session <id>` would judge it. */
export interface CliVerifyActiveSession {
  sessionId: string;
  agent: string;
  /**
   * Null where "clean" would claim a verification nobody observed: the session
   * recorded no edit and no check result, or its agent's passing checks are not observable.
   */
  status: RunVerificationStatus | null;
  /** Null with `status`, unless something outside the run (a low disk) blocks it. */
  verdict: PrivateVerifyHandoffReadiness["verdict"] | null;
  blockingReasons: VerifyBlockingReason[];
  editCalls: number;
  verificationRunsTotal: number;
  passingChecksObservable: boolean;
  openFailures?: VerificationCheckKind[];
  unknownChecks?: VerificationCheckKind[];
  staleCheck?: VerificationCheckKind;
  diffUnread?: DiffUnread;
  /** The folder a run is recorded in that was started elsewhere and edited files of this checkout. */
  recordedIn?: string;
  /** Present only while the session waits for the answer to a permission prompt. */
  awaitingInput?: true;
}

export type { DiffUnread } from "../integrity/index.ts";

export interface CliVerifyResult {
  sessionId: string;
  agent: string;
  repoLabel: string;
  status: RunVerificationStatus;
  readyToFinish: boolean;
  blockingReasons: VerifyBlockingReason[];
  advisoryReasons: VerifyAdvisoryReason[];
  handoff: PrivateVerifyHandoffReadiness;
  resources: PrivateResourceReadiness;
  receipt: RunVerificationReceipt;
  uncommitted: UncommittedCounts | null;
  /**
   * The checkout or folder that was asked about, present only when it has no recorded
   * session and this is therefore the newest run recorded elsewhere.
   */
  noSessionIn?: string;
  /**
   * The checkout that was asked about, present only when the run was recorded under
   * another folder name, such as the one the folder had before it was renamed.
   */
  askedIn?: string;
  /**
   * False when the run's agent reports no passing check, absent otherwise. Its open
   * edits then prove no missing check, and its "clean" no passed one.
   */
  passingChecksObservable?: boolean;
  /** The checks that failed with no pass recorded since, absent when there is none. */
  openFailures?: VerificationCheckKind[];
  /** The checks without a known result (`checksWithoutResult`), absent when there is none. */
  unknownChecks?: VerificationCheckKind[];
  /**
   * The check whose last pass did not see the receipt's `unverifiedEditsAfterCheck`,
   * absent when there is none or that check has failed since.
   */
  staleCheck?: VerificationCheckKind;
  /** Beside `diff_not_inspected`, why. Absent where nothing on this machine tells. */
  diffUnread?: DiffUnread;
  /**
   * How many files that git does not track were changed since the run began and are not read,
   * because no edit on record says that the run wrote them, or they are too large. Absent when
   * there is none, null when git did not name such files.
   */
  newFilesNotRead?: number | null;
  /**
   * Every active session in the checkout, newest first. Present only when no
   * session was named and one besides the newest is active.
   */
  activeSessions?: CliVerifyActiveSession[];
}

/** One session's stored rows, read at the same instant as every other session's. */
interface StoredRun {
  row: LocalSessionRow;
  evidence: RunVerificationRow[];
  passingChecksObservable: boolean;
}

/** Whether `--strict` fails for this session. A diff that nobody can or may read, or that is empty, does
 *  not fail it, or a run without a known first commit could never pass. */
export function failsStrict({ handoff, readyToFinish, diffUnread }: CliVerifyResult): boolean {
  const couldBeRead = diffUnread === "not_read" || diffUnread === "elsewhere";
  return handoff.verdict === "blocked" || !readyToFinish || couldBeRead;
}

/**
 * Which session the verdict is about when several are active: lowest wins, and the
 * newest breaks a tie. Every session that `--strict` would fail alone outranks every
 * one it would pass, so the verdict cannot read ready while any of them is not.
 */
function headlineRank(result: CliVerifyResult): number {
  const { receipt, handoff } = result;
  if (receipt.status === "unverified" || receipt.status === "stale_verification") return 0;
  if (handoff.verdict === "blocked") return 1;
  if (failsStrict(result)) return 2;
  return receipt.editCalls > 0 ? 3 : 4;
}

/**
 * The checks behind a receipt's verdict. A stored receipt keeps the verdict of the rule
 * it was stored under, so a check is named only where the receipt itself says as much.
 */
function checksBehind(
  receipt: RunVerificationReceipt,
  toolCalls: readonly ToolCallEvent[],
  agent: string,
): Pick<CliVerifyResult, "openFailures" | "staleCheck"> {
  const state = foldRunReceipt(toolCalls, { preserveSameTimestampOrder: true, agent });
  const openFailures = openFailuresBehind(receipt, toolCalls);
  const strongestPassed = VERIFICATION_CHECK_KINDS.find(
    (kind) => state.editsSincePass[kind] !== undefined,
  );
  const stale =
    strongestPassed !== undefined &&
    !openFailures.includes(strongestPassed) &&
    receipt.unverifiedEditsAfterCheck > 0 &&
    receipt.unverifiedEditsAfterCheck === state.editsSincePass[strongestPassed];
  return {
    ...(openFailures.length > 0 ? { openFailures } : {}),
    ...(stale ? { staleCheck: strongestPassed } : {}),
  };
}

/** What the record cannot show about a run, in words that no "clean" may stand without. */
export function notSeen(run: { nothingSeen: boolean; passingChecksObservable: boolean }): string[] {
  return [
    ...(run.nothingSeen ? ["no edits or check results recorded"] : []),
    ...(run.passingChecksObservable ? [] : ["passing checks not observable"]),
  ];
}

/** What the record cannot show about the run of one verdict. */
export function notSeenIn({
  receipt,
  passingChecksObservable = true,
}: Pick<CliVerifyResult, "receipt" | "passingChecksObservable">): string[] {
  const nothingSeen = receipt.editCalls === 0 && receipt.lastVerificationPassed === null;
  return notSeen({ nothingSeen, passingChecksObservable });
}

function describeActiveSession({
  sessionId,
  agent,
  handoff,
  receipt,
  passingChecksObservable = true,
  openFailures,
  unknownChecks,
  staleCheck,
  diffUnread,
}: CliVerifyResult): CliVerifyActiveSession {
  const unproven = receipt.status === "clean" && notSeenIn({ receipt, passingChecksObservable }).length > 0;
  return {
    sessionId,
    agent,
    status: unproven ? null : receipt.status,
    verdict: unproven && handoff.verdict !== "blocked" ? null : handoff.verdict,
    blockingReasons: [...handoff.blockingReasons],
    editCalls: receipt.editCalls,
    verificationRunsTotal: receipt.verificationRunsTotal,
    passingChecksObservable,
    ...(openFailures === undefined ? {} : { openFailures }),
    ...(unknownChecks === undefined ? {} : { unknownChecks }),
    ...(staleCheck === undefined ? {} : { staleCheck }),
    ...(diffUnread === undefined ? {} : { diffUnread }),
  };
}

function sessionNamed(database: DatabaseSync, sessionId: string): LocalSessionRow | null {
  const raw = database
    .prepare(
      `SELECT * FROM local_session
        WHERE session_id = ? AND ${DISPLAYABLE_SESSION_SQL}`,
    )
    .get(sessionId) as Record<string, unknown> | undefined;
  return raw ? mapLocalSessionRow(raw, NO_USAGE_SHOWN) : null;
}

type Checkout = ReturnType<typeof lookUpRepoIdentity>;

/** The sessions that count as made in the checkout by its own record, whatever they are stored
 *  under: it left a diff open there, it made an edit there and began in another folder, or its repository
 *  has another id since, as after an amend of the first commit. */
function sessionsByRecord(
  database: DatabaseSync,
  checkout: Checkout | null,
  { begun, leftOpen, editedAt }: SessionsOfCheckout,
): ReadonlySet<string> {
  const others = [...begun].filter((sessionId) => {
    const row = sessionNamed(database, sessionId);
    return row !== null && (row.repoId !== checkout?.repoId || editedAt.has(sessionId));
  });
  return new Set([...leftOpen, ...others]);
}

/** Whether a run counts as made in `checkout`, as far as its repository and label tell. */
function madeIn(checkout: Checkout | null, row: LocalSessionRow): boolean {
  return (
    checkout !== null && goesOnIn(checkout, row) && !checkout.removed.includes(row.repoLabel)
  );
}

/**
 * Whether an active run may be going on in `checkout`. A folder that is gone while its run
 * is active was more likely renamed than removed, so such a run can block this checkout,
 * though it can never be the one that passes it.
 */
function goesOnIn(checkout: Checkout | null, row: LocalSessionRow): boolean {
  return (
    checkout !== null &&
    checkout.repoId === row.repoId &&
    !checkout.standing.includes(row.repoLabel)
  );
}

/** The newest of the session that the store gives for the checkout and those of its records. One
 *  that also worked in another folder is as old as its last edit in this one. */
function newestSessionHere(
  database: DatabaseSync,
  checkout: Checkout | null,
  byRecord: ReadonlySet<string>,
  editedAt: SessionsOfCheckout["editedAt"],
): LocalSessionRow | null {
  const lastHere = ({ sessionId, lastEventAt }: LocalSessionRow) => editedAt.get(sessionId) ?? lastEventAt;
  const newest = newestSession(database, checkout);
  const rows = [...byRecord].flatMap((sessionId) => sessionNamed(database, sessionId) ?? []);
  if (newest !== null && madeIn(checkout, newest)) rows.push(newest);
  return rows.sort((one, other) => lastHere(other).localeCompare(lastHere(one)))[0] ?? newest;
}

/**
 * The newest session made in the checkout, one under a former name of its folder last, or
 * else of its repository, or else of any repository.
 */
function newestSession(
  database: DatabaseSync,
  checkout: Checkout | null,
): LocalSessionRow | null {
  const raw =
    (checkout === null
      ? undefined
      : database
          .prepare(
            `SELECT * FROM local_session
              WHERE repo_id = ? AND ${DISPLAYABLE_SESSION_SQL}
              ORDER BY repo_label IN (SELECT value FROM json_each(?)) ASC,
                       repo_label IN (SELECT value FROM json_each(?)) ASC,
                       last_event_at DESC, session_id ASC
              LIMIT 1`,
          )
          .get(
            checkout.repoId,
            JSON.stringify([...checkout.standing, ...checkout.removed]),
            JSON.stringify(checkout.formerNames),
          )) ??
    database
      .prepare(
        `SELECT * FROM local_session
          WHERE ${DISPLAYABLE_SESSION_SQL}
          ORDER BY last_event_at DESC, session_id ASC
          LIMIT 1`,
      )
      .get();
  return raw ? mapLocalSessionRow(raw as Record<string, unknown>, NO_USAGE_SHOWN) : null;
}

/**
 * Sessions still running in the checkout `newest` ran in, or that its record puts there, newest
 * first. A typed prompt counts as activity, because the agent's first call after it can take
 * minutes. A session that waits for the developer is silent for as long as they are away, so it counts for as
 * long as the live board keeps it.
 */
function activeSessionsInCheckout(
  database: DatabaseSync,
  newest: LocalSessionRow,
  checkout: Checkout | null,
  byRecord: ReadonlySet<string>,
  nowMs: number,
): LocalSessionRow[] {
  const here = byRecord.has(newest.sessionId) || madeIn(checkout, newest);
  return activeSessions(database, here ? checkout!.repoId : newest.repoId, here ? byRecord : new Set(), nowMs).filter(
    (row) => (here ? byRecord.has(row.sessionId) || goesOnIn(checkout, row) : row.repoLabel === newest.repoLabel),
  );
}

/** Sessions still running that are stored under `repoId`, or under any for null, and the `named` ones. */
function activeSessions(
  database: DatabaseSync,
  repoId: string | null,
  named: ReadonlySet<string>,
  nowMs: number,
): LocalSessionRow[] {
  const rows = database
    .prepare(
      `SELECT local_session.* FROM local_session
         LEFT JOIN local_session_prompt AS prompt USING (session_id)
        WHERE ${repoId === null ? "last_event_at > ?4 AND ?1 IS NULL AND ?2 IS NOT NULL" : "(repo_id = ?1 OR session_id IN (SELECT value FROM json_each(?2)))"}
          AND (ended_at IS NULL OR last_event_at > ended_at)
          AND (MAX(last_event_at, COALESCE(prompt.prompted_at, '')) > ?3
            OR (awaiting_input = 1 AND last_event_at > ?4))
          AND ${DISPLAYABLE_SESSION_SQL}
        ORDER BY last_event_at DESC, session_id ASC`,
    )
    .all(
      repoId,
      JSON.stringify([...named]),
      new Date(nowMs - ABANDONED_THRESHOLD_MS).toISOString(),
      new Date(nowMs - WAITING_ABANDONED_THRESHOLD_MS).toISOString(),
    ) as Array<Record<string, unknown>>;
  // Resumed: an older build kept the end, and an end stored late sets it again.
  const workAfterEnd = database.prepare(
    `SELECT 1 FROM local_event
      WHERE session_id = ? AND kind IN ('session.start', 'tool.call') AND ${EVENT_TIME_SQL} > ?
      LIMIT 1`,
  );
  return rows
    .map((row) => mapLocalSessionRow(row, NO_USAGE_SHOWN))
    .filter((row) => row.endedAt === null || workAfterEnd.get(row.sessionId, row.endedAt) !== undefined);
}

function readStoredRun(
  database: DatabaseSync,
  row: LocalSessionRow,
  nowIso: string,
): StoredRun {
  // Every edit and check the run stored: only the terminal and the loopback plane read
  // this, and both are owed the whole run. The oldest rows alone would rate it on old
  // evidence, and a call stored late can be dated before its session row, so there
  // is no LIMIT and no window. A long run is mostly other calls. They say only that a
  // stored receipt is out of date, which the last call of the run says for all of them.
  // Folded only after the snapshot, because a reader blocks every hook where SQLite
  // refuses WAL, and parsing a long run takes most of the time.
  const evidence = database.prepare(
    `SELECT kind, at, local_seq AS seq, payload_json FROM local_event
      WHERE session_id = ?
        AND (
          (kind = 'session.integrity' AND ${EVENT_TIME_SQL} <= ?)
          OR (kind = 'tool.call' AND (${COUNTED_CALL_SQL} OR local_seq = (
            SELECT local_seq FROM local_event
             WHERE session_id = ? AND kind = 'tool.call'
             ORDER BY ${EVENT_TIME_SQL} DESC, local_seq DESC
             LIMIT 1
          )))
        )
      ORDER BY ${EVENT_TIME_SQL}, local_seq`,
  ).all(row.sessionId, nowIso, row.sessionId) as unknown as RunVerificationRow[];
  const { verification } = localSessionCapabilities(database, row.sessionId);
  return {
    row,
    evidence,
    passingChecksObservable: showsPassingChecks(verification),
  };
}

/** The answer where the diff of a session that can be open here was not read. */
function withoutDiff(handoff: PrivateVerifyHandoffReadiness): PrivateVerifyHandoffReadiness {
  const { verdict, advisoryReasons } = handoff;
  return {
    ...handoff,
    verdict: verdict === "ready" ? "caution" : verdict,
    advisoryReasons: advisoryReasons.includes("diff_not_inspected")
      ? advisoryReasons
      : [...advisoryReasons, "diff_not_inspected"],
  };
}

export function buildCliVerify(options: {
  sessionId?: string;
  cwd?: string;
  diffText?: string;
  /** When true, never spawn git subprocesses (used by the loopback HTTP plane). */
  skipGit?: boolean;
  directory?: string;
  nowMs?: number;
  readResources?: LocalResourceReadinessReader;
} = {}): CliVerifyResult | null {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const cwd = options.cwd ?? process.cwd();
  // Outside a repository a run is recorded under its folder, so that is looked up too.
  const checkout = options.skipGit ? null : lookUpRepoIdentity(cwd);
  // Without an answer of git a session that is not ready can be missing below.
  const found = ifGitAnswers(() => sessionsOfCheckout(checkout === null ? null : cwd));
  const recorded = found ?? sessionsOfCheckout(null);
  const { leftOpen } = recorded;

  return withExistingHistory(
    options.directory,
    (database) => {
      // One instant for every read of every session: the count decides whether a stored
      // receipt covers the run, so it may not miss a batch that the rows already hold.
      const { newest, active: activeHere, others, byRecord } = withReadSnapshot(database, () => {
        const byRecord = sessionsByRecord(database, checkout, recorded);
        const target =
          options.sessionId === undefined
            ? newestSessionHere(database, checkout, byRecord, recorded.editedAt)
            : sessionNamed(database, options.sessionId);
        const activeRows =
          target === null || options.sessionId !== undefined
            ? []
            : activeSessionsInCheckout(database, target, checkout, byRecord, nowMs);
        const newestRun = target && readStoredRun(database, target, nowIso);
        // One that was started in the folder above, say, names its files here and no folder.
        const isHere = target !== null && (byRecord.has(target.sessionId) || madeIn(checkout, target));
        const otherRows =
          isHere && options.sessionId === undefined
            ? activeSessions(database, null, new Set(), nowMs).filter(
                ({ sessionId }) => sessionId !== target.sessionId && activeRows.every((row) => row.sessionId !== sessionId),
              )
            : [];
        return {
          others: new Map(
            otherRows.map((row) => [
              readStoredRun(database, row, nowIso),
              new Set(writtenFilesOf(database, row.sessionId).lines.keys()),
            ]),
          ),
          byRecord,
          newest: newestRun,
          active: activeRows.map((row) =>
            row.sessionId === newestRun?.row.sessionId
              ? newestRun
              : readStoredRun(database, row, nowIso),
          ),
        };
      });
      if (newest === null) return null;

      const wroteIn = ifGitAnswers(() => runsThatWroteIn(cwd, others));
      const wroteHere = wroteIn ?? [];
      const isSilent = found === null || wroteIn === null;
      const active = [...activeHere, ...wroteHere];
      const visiting = new Set([...wroteHere].map(({ row }) => row.sessionId));
      const isOpenHere = ({ sessionId }: LocalSessionRow) => leftOpen.has(sessionId) || visiting.has(sessionId);

      // Every session judged below is of this one repository, so these are read once.
      // One that went on elsewhere is judged here while it has a diff open here.
      const repoIdOf = (row: LocalSessionRow) =>
        isOpenHere(row) ? checkout!.repoId : row.repoId;
      const isMadeHere = (row: LocalSessionRow) =>
        byRecord.has(row.sessionId) || madeIn(checkout, row);
      const inCheckout = isMadeHere(newest.row);
      const resources = (options.readResources ?? readLocalResourceReadiness)({
        ...(options.directory === undefined ? {} : { directory: options.directory }),
        now: new Date(nowMs),
        repoId: repoIdOf(newest.row),
        includeMachineWide: true,
      });
      const uncommitted = inCheckout
        ? uncommittedCounts(cwd, momentumIgnoreGlobs())
        : null;
      // Each session began at a commit of its own, as its end hook will say.
      const diffs = new Map<string, SessionHygieneFacts>();
      const inspectDiffOf = (row: LocalSessionRow) => {
        const { sessionId } = row;
        const repoId = repoIdOf(row);
        const work = openWorkOf(database, sessionId, repoId);
        const { hasEdits: edited } = work;
        const base = momentumEnabled()
          ? sessionDiffBase(cwd, repoId, peekSessionStartGit(sessionId), work)
          : null;
        const baseSha = base?.sha ?? null;
        const key = `${baseSha} ${edited} ${sessionId}`;
        const hygiene = diffs.get(key) ?? inspectGitDiffHygiene(cwd, { baseSha, edited, run: runScope(sessionId, base?.since, database) });
        diffs.set(key, hygiene);
        return hygiene;
      };

      const whyUnread = (
        row: LocalSessionRow,
        isStored: boolean,
        isAskedOfGit: boolean,
      ): DiffUnread | undefined => {
        const { sessionId } = row;
        const repoId = repoIdOf(row);
        const start = peekSessionStartGit(sessionId);
        // Since the end the files can have changed, so its own word counts.
        const said = start?.diffUnread;
        const atEnd = said === GIT_WAS_SILENT ? "not_read" : WORDS_OF_AN_END.find((word) => word === said);
        if (!inCheckout) {
          if (!isStored || hasEndedOutside(database, sessionId, start)) return "elsewhere";
          return atEnd ?? (start === null ? "unread_at_end" : undefined);
        }
        if (!momentumEnabled()) return "not_read";
        const work = openWorkOf(database, sessionId, repoId);
        const base = sessionDiffBase(cwd, repoId, start, work);
        if (base === null) return "not_read";
        const why = whyDiffUnread(cwd, base.sha, runScope(sessionId, base.since, database));
        if (!isStored || why === "base_unknown") return why;
        // The receipt of a Codex run never holds a diff, and has no start.
        if (start === null) return "unread_at_end";
        // An end outside any repository left no such word, and its work is not here any more.
        return atEnd ?? (isAskedOfGit ? "not_read" : why === "empty" ? why : undefined);
      };

      const judge = (run: StoredRun): CliVerifyResult => {
        const { row } = run;
        const madeUnder = leftOpen.has(row.sessionId) ? checkout!.repoLabel : row.repoLabel;
        const folded = foldRunVerificationRows(run.evidence);
        const { toolCalls, failedSince, passInReceipt } = folded;
        const start = peekSessionStartGit(row.sessionId);
        // A folder outside any repository has no diff, so there the word of every end counts.
        const askedIn =
          inCheckout && (uncommitted !== null || start?.startSha) ? { repoId: repoIdOf(row), cwd } : null;
        const receiptAtEnd =
          isOpenHere(row) || isReceiptOfElsewhere(database, row.sessionId, start, askedIn)
            ? null
            : folded.currentReceipt;
        const isRead = options.diffText === undefined && inCheckout;
        // An `empty` one was read, and what changed since is not the run's. Nor is what changed
        // before an inferred end was seen, whose word names no receipt.
        const wasUnread =
          receiptAtEnd?.hygiene.diffInspected === false &&
          (start?.diffUnread
            ? Boolean(start.receiptId) && start.diffUnread !== "empty"
            : hasEndedOutside(database, row.sessionId, start));
        const hygieneNow = isRead && (receiptAtEnd === null || wasUnread) ? inspectDiffOf(row) : undefined;
        // Where nobody can tell that the work is still here, a shortcut that is counts all the same.
        const showsShortcut = hygieneNow?.diffInspected === true && !closesDiff({ hygiene: hygieneNow });
        const currentReceipt = showsShortcut ? null : receiptAtEnd;
        const liveWorkingTreeHygiene = currentReceipt === null ? hygieneNow : undefined;
        const isDiffEmpty = options.diffText?.trim() === "" && toolCalls.some(isAppliedEdit);
        const diffHygiene =
          options.diffText !== undefined
            ? isDiffEmpty ? undefined : inspectUnifiedDiffHygiene(options.diffText)
            : liveWorkingTreeHygiene?.diffInspected
              ? liveWorkingTreeHygiene
              : undefined;
        const receipt =
          options.diffText === undefined && currentReceipt !== null
            ? completeStoredReceipt(currentReceipt, toolCalls, row.agent, failedSince)
            : deriveRunVerificationReceiptFromToolCalls(toolCalls, row.agent, diffHygiene);

        const unknownChecks = checksWithoutResult(toolCalls);
        const evaluated = evaluateVerifyHandoffReadiness(receipt, resources, unknownChecks);
        const handoff = isSilent ? withoutDiff(evaluated) : evaluated;
        const blockingReasons = [...handoff.blockingReasons];
        const advisoryReasons = [...handoff.advisoryReasons];
        const isAsked = inCheckout || (checkout !== null && options.sessionId !== undefined);
        const diffUnread = isDiffEmpty
          ? "empty"
          : isAsked && options.diffText === undefined && advisoryReasons.includes("diff_not_inspected")
            ? isSilent ? "not_read" : whyUnread(row, currentReceipt !== null, askedIn !== null)
            : undefined;
        const notRead =
          inCheckout && options.diffText === undefined && momentumEnabled()
            ? newFilesNotRead(cwd, runScope(row.sessionId, null, database).written)
            : 0;

        return {
          sessionId: row.sessionId,
          agent: row.agent,
          repoLabel: madeUnder,
          status: receipt.status,
          readyToFinish:
            blockingReasons.length === 0 && receipt.status === "clean" && unknownChecks.length === 0,
          blockingReasons,
          advisoryReasons,
          handoff,
          resources,
          receipt,
          uncommitted,
          ...(options.sessionId === undefined && checkout !== null && !inCheckout
            ? { noSessionIn: checkout.repoLabel }
            : {}),
          ...(options.sessionId === undefined && checkout !== null && inCheckout && checkout.repoLabel !== madeUnder
            ? { askedIn: checkout.repoLabel }
            : {}),
          // A pass that is on record was observed, whatever the agent declares.
          ...(run.passingChecksObservable || passInReceipt || hasPassingCheck(receipt)
            ? {}
            : { passingChecksObservable: false }),
          ...checksBehind(receipt, toolCalls, row.agent),
          ...(unknownChecks.length > 0 ? { unknownChecks } : {}),
          ...(diffUnread === undefined ? {} : { diffUnread }),
          ...(notRead === 0 ? {} : { newFilesNotRead: notRead }),
        };
      };

      const newestResult = judge(newest);
      if (active.every((run) => run === newest)) return newestResult;
      const judged = active.map((run) => (run === newest ? newestResult : judge(run)));
      const headline = judged.reduce(
        (best, result, index) =>
          headlineRank(result) < headlineRank(best) &&
          // `goesOnIn`: a run that was not made here may block this checkout, not pass it.
          (failsStrict(result) || !inCheckout || isMadeHere(active[index]!.row))
            ? result
            : best,
        newestResult,
      );
      return {
        ...headline,
        activeSessions: judged.map((result, index) => ({
          ...describeActiveSession(result),
          ...(visiting.has(result.sessionId) ? { recordedIn: result.repoLabel } : {}),
          ...(active[index]!.row.status === "needs-you" ? { awaitingInput: true } : {}),
        })),
      };
    },
    () => null,
  );
}
