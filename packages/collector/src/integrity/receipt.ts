/**
 * receipt.ts -- Deterministic Run Verification Receipt and circular edit-thrash
 * computation over a session's event stream (ADR 010).
 *
 * Pure and content-free: evaluates chronological event ordering, verification
 * outcomes, and salted file identities without inspecting raw source text.
 */
import {
  CALLS_DATED_AT_END,
  VERIFICATION_CHECK_KINDS,
  type RunVerificationReceipt,
  type RunVerificationStatus,
  type SessionEvent,
  type SessionHygieneFacts,
  type ToolCallEvent,
  type ToolResultCapability,
  type VerificationCheckKind,
} from "@seorak/types";
import { eventTimeMs } from "../local-store/event-time.ts";
import { EDIT_TOOL_NAME_LIST, hasHygieneWarning } from "../receipt-facts.ts";

const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set(EDIT_TOOL_NAME_LIST);

const VERIFICATION_KIND_SET: ReadonlySet<string> = new Set(
  VERIFICATION_CHECK_KINDS,
);

/**
 * Returns true when `toolName` belongs to the file-modifying edit tool family.
 */
export function classifyEditToolName(toolName: string): boolean {
  return EDIT_TOOL_NAMES.has(toolName);
}

/**
 * Empty hygiene facts structure when no git diff was observable.
 */
export function emptySessionHygieneFacts(
  editThrashFiles = 0,
): SessionHygieneFacts {
  return {
    diffInspected: false,
    testFilesDeleted: 0,
    testCasesDeleted: 0,
    skipsAdded: 0,
    suppressionsAdded: 0,
    editThrashFiles: Math.max(0, Math.trunc(editThrashFiles)),
    assertionsWeakened: 0,
    gateFilesModified: 0,
    emptyCatchesAdded: 0,
  };
}

function isVerificationKind(value: unknown): value is VerificationCheckKind {
  return typeof value === "string" && VERIFICATION_KIND_SET.has(value);
}

/**
 * Resolve a verification tool call's pass/fail outcome:
 * - `true` when explicitly passed (`verificationPassed === true` and `errored !== true`,
 *   or `verificationPassed === undefined` and `errored === false`)
 * - `false` when explicitly failed (`verificationPassed === false` or `errored === true`)
 * - `null` when pass/fail is unknown (neither `verificationPassed` nor `errored` is boolean)
 */
export function resolveVerificationCallOutcome(
  event: Pick<ReceiptCall, "errored" | "verificationPassed">,
): boolean | null {
  if (typeof event.verificationPassed === "boolean") {
    if (event.verificationPassed && event.errored !== true) return true;
    return false;
  }
  if (event.errored === false) return true;
  if (event.errored === true) return false;
  return null;
}

/**
 * The result of a call that is a check, or null when it is none or does not say. Every
 * stat of checks reads it here, so that none contradicts the receipt of the run. The
 * hosted worker keeps its own copy in `eventlog/payload.ts`.
 */
export function checkResult(
  event: Pick<ReceiptCall, "errored" | "verificationPassed"> & {
    verificationKind?: string | undefined;
  },
): boolean | null {
  return event.verificationKind === undefined ? null : resolveVerificationCallOutcome(event);
}

/**
 * Whether a call is a check whose result is unknown, so that it says nothing about errors
 * either. A count of errors passes it over: it hides no number that other calls give.
 */
export function isCheckWithoutResult(
  event: Pick<ReceiptCall, "errored" | "verificationPassed"> & {
    verificationKind?: string | undefined;
  },
): boolean {
  return event.verificationKind !== undefined && resolveVerificationCallOutcome(event) === null;
}

/** One call of a run, cut to what the rule and its order need, so a long run fits in memory. */
type HeldCall = ReceiptCall & { atMs: number; eventId: string; durationMs: number | undefined };

function compareChronological(
  a: HeldCall,
  b: HeldCall,
  preserveSameTimestampOrder: boolean,
): number {
  // One instant spelled two ways is one instant: the spelling must not order the calls.
  if (Number.isFinite(a.atMs) && Number.isFinite(b.atMs) && a.atMs !== b.atMs) {
    return a.atMs - b.atMs;
  }
  if (preserveSameTimestampOrder) return 0;
  return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
}

/** What the rule reads from one `tool.call`. */
export type ReceiptCall = Pick<ToolCallEvent, "toolName"> & {
  [Field in
    | "alsoPassedKinds"
    | "unresolvedKinds"
    | "errored"
    | "fileId"
    | "verificationKind"
    | "verificationPassed"]?:
    | ToolCallEvent[Field]
    | undefined;
};

/**
 * Everything the rule remembers of the calls it has seen. It grows with the number
 * of distinct files a run edited, not with its calls, and it survives JSON, so a
 * tailer can hold it in its state file between two ticks.
 */
export interface RunReceiptState {
  editCalls: number;
  verificationRunsTotal: number;
  verificationRunsPassed: number;
  /** The last known outcome of each kind. A failure stays until that kind passes. */
  lastOutcomes: Partial<Record<VerificationCheckKind, boolean>>;
  /** The edits that the last pass of each kind did not see, also when it failed later. */
  editsSincePass: Partial<Record<VerificationCheckKind, number>>;
  /** The number of times a failed check or a move to another file broke the editing. */
  breaks: number;
  lastEditedFile: string | null;
  /** Per edited file: its edits that a break set apart, and the breaks at its last one. */
  editedFiles: Record<string, { episodes: number; breaks: number }>;
}

export function emptyRunReceiptState(): RunReceiptState {
  return {
    editCalls: 0,
    verificationRunsTotal: 0,
    verificationRunsPassed: 0,
    lastOutcomes: {},
    editsSincePass: {},
    breaks: 0,
    lastEditedFile: null,
    editedFiles: {},
  };
}

/** Whether a call moves the state at all. */
export function countsTowardReceipt(call: ReceiptCall): boolean {
  return isVerificationKind(call.verificationKind) || isAppliedEdit(call);
}

/** Whether a reader of a run needs the call: it counts, or it leaves a check without a result. */
export function isEvidence(call: ReceiptCall): boolean {
  return countsTowardReceipt(call) || call.unresolvedKinds !== undefined;
}

export function isAppliedEdit(call: ReceiptCall): boolean {
  return classifyEditToolName(call.toolName) && call.errored !== true;
}

/**
 * Add a run's next call, in order. This is the one place that says what an edit or a
 * check does to a receipt: the session-end hook, the tailers and the live reads all
 * come through here, so the same calls in the same order get the same verdict from each.
 * The hosted worker keeps its own copy (ADR 003), held to this one by
 * `private-query-parity:test`.
 *
 * `editsDuring` is the number of the edits before a passed check that began after it did,
 * so that it leaves them open.
 */
export function addCallToReceipt(
  state: RunReceiptState,
  call: ReceiptCall,
  editsDuring = 0,
): void {
  if (isVerificationKind(call.verificationKind)) {
    const passes = (kind: VerificationCheckKind): void => {
      state.lastOutcomes[kind] = true;
      // An earlier pass of the kind can have covered some of them.
      state.editsSincePass[kind] = Math.min(editsDuring, state.editsSincePass[kind] ?? editsDuring);
    };
    state.verificationRunsTotal += 1;
    const outcome = resolveVerificationCallOutcome(call);
    if (outcome === true) {
      state.verificationRunsPassed += 1;
      passes(call.verificationKind);
    } else if (outcome === false) {
      state.lastOutcomes[call.verificationKind] = false;
      state.breaks += 1;
    }
    // No runs of their own: they end an open failure and see the edits before them.
    for (const kind of call.alsoPassedKinds ?? []) passes(kind);
  }

  if (!isAppliedEdit(call)) return;
  state.editCalls += 1;
  for (const kind of VERIFICATION_CHECK_KINDS) {
    const edits = state.editsSincePass[kind];
    if (edits !== undefined) state.editsSincePass[kind] = edits + 1;
  }
  const { fileId } = call;
  if (fileId === undefined || fileId.length === 0) return;
  if (state.lastEditedFile !== fileId) state.breaks += 1;
  state.lastEditedFile = fileId;
  const file = state.editedFiles[fileId];
  if (file === undefined) {
    state.editedFiles[fileId] = { episodes: 1, breaks: state.breaks };
  } else if (file.breaks !== state.breaks) {
    file.episodes += 1;
    file.breaks = state.breaks;
  }
}

/**
 * Count the files a run came back to at least twice, each time after a failed check or
 * an edit to another file: a circular edit-fix loop, seen without any raw content.
 * Several edits to one file in a row are one episode.
 */
export function editThrashFilesOf(state: RunReceiptState): number {
  let files = 0;
  for (const file of Object.values(state.editedFiles)) {
    if (file.episodes >= 3) files += 1;
  }
  return files;
}

/** The kinds whose last known outcome is a failure: each one stays open until it passes. */
export function openFailuresOf(state: RunReceiptState): VerificationCheckKind[] {
  return VERIFICATION_CHECK_KINDS.filter((kind) => state.lastOutcomes[kind] === false);
}

/**
 * How long after the beginning of a check an edit still counts as made before it. The hook
 * that tells of an edit fires after it, and a busy machine starts a hook late.
 */
const HOOK_DELAY_MS = 1000;

/**
 * The edits in front of the check at `index` that began after it did. Only an agent that
 * dates a call at its end has them there. The duration of a check can also be counted from
 * the reply that asked for it. An edit of the same reply then began before the check by its
 * own duration, and one without a duration stays covered.
 */
function editsDuringCheck(
  calls: readonly HeldCall[],
  index: number,
  agent: string | undefined,
): number {
  const check = calls[index]!;
  const timed = CALLS_DATED_AT_END.get(agent ?? "");
  if (timed === undefined || check.durationMs === undefined || !isVerificationKind(check.verificationKind)) {
    return 0;
  }
  const seenUntil = check.atMs - check.durationMs + HOOK_DELAY_MS;
  let edits = 0;
  for (let before = index - 1; before >= 0 && calls[before]!.atMs > seenUntil; before -= 1) {
    const call = calls[before]!;
    if (!isAppliedEdit(call)) continue;
    const tookMs = call.durationMs ?? (timed === "not-edits" ? 0 : Infinity);
    if (call.atMs - tookMs > seenUntil) edits += 1;
  }
  return edits;
}

/**
 * What a reader of a whole run says of its calls: whether they come in the order they were
 * stored, and which agent made them, which tells what their times mean.
 */
export interface RunReceiptOptions {
  preserveSameTimestampOrder?: boolean;
  agent?: string;
}

/** A run's edits and checks in the order they happened, whatever order they arrive in. */
function orderedCalls(events: Iterable<SessionEvent>, options?: RunReceiptOptions): HeldCall[] {
  const preserveOrder = options?.preserveSameTimestampOrder === true;
  const calls: HeldCall[] = [];
  for (const event of events) {
    if (event.kind !== "tool.call" || !isEvidence(event)) continue;
    const { at, eventId, toolName, errored, fileId, durationMs, unresolvedKinds } = event;
    const { verificationKind, verificationPassed, alsoPassedKinds } = event;
    calls.push({
      atMs: eventTimeMs(at),
      eventId,
      toolName,
      errored,
      fileId,
      verificationKind,
      verificationPassed,
      durationMs,
      alsoPassedKinds,
      unresolvedKinds,
    });
  }
  return calls.sort((a, b) => compareChronological(a, b, preserveOrder));
}

export function foldRunReceipt(
  events: Iterable<SessionEvent>,
  options?: RunReceiptOptions,
): RunReceiptState {
  const calls = orderedCalls(events, options);
  const state = emptyRunReceiptState();
  calls.forEach((call, index) => {
    addCallToReceipt(state, call, editsDuringCheck(calls, index, options?.agent));
  });
  return state;
}

const count = (value: number | undefined): number => Math.max(0, Math.trunc(value ?? 0));

/** Whether some kind of check passed. A line can prove one beside a run without a result. */
export function hasPassingCheck(
  receipt: Pick<RunVerificationReceipt, "verificationRunsPassed" | "verifiedKinds">,
): boolean {
  return receipt.verificationRunsPassed > 0 || receipt.verifiedKinds.length > 0;
}

/** The receipt a state earns, with the diff hygiene that only a git checkout can tell. */
export function receiptFromState(
  state: RunReceiptState,
  hygiene?: SessionHygieneFacts,
): RunVerificationReceipt {
  const thrash = editThrashFilesOf(state);
  const resolvedHygiene: SessionHygieneFacts =
    hygiene === undefined
      ? emptySessionHygieneFacts(thrash)
      : {
          diffInspected: hygiene.diffInspected,
          testFilesDeleted: count(hygiene.testFilesDeleted),
          testCasesDeleted: count(hygiene.testCasesDeleted),
          skipsAdded: count(hygiene.skipsAdded),
          suppressionsAdded: count(hygiene.suppressionsAdded),
          editThrashFiles: Math.max(thrash, count(hygiene.editThrashFiles)),
          assertionsWeakened: count(hygiene.assertionsWeakened),
          gateFilesModified: count(hygiene.gateFilesModified),
          emptyCatchesAdded: count(hygiene.emptyCatchesAdded),
        };

  const verifiedKinds = VERIFICATION_CHECK_KINDS.filter(
    (kind) => state.lastOutcomes[kind] === true,
  );
  const failureOpen = openFailuresOf(state).length > 0;
  // The kinds are listed strongest first, and a weaker check does not stand in for a
  // stronger one: a lint that passes says nothing about edits the tests have not seen.
  const strongestPassed = VERIFICATION_CHECK_KINDS.find(
    (kind) => state.editsSincePass[kind] !== undefined,
  );
  const unverifiedEditsAfterCheck =
    strongestPassed === undefined ? 0 : state.editsSincePass[strongestPassed]!;

  let status: RunVerificationStatus;
  if (failureOpen || (state.editCalls > 0 && strongestPassed === undefined)) {
    status = "unverified";
  } else if (unverifiedEditsAfterCheck > 0) {
    status = "stale_verification";
  } else if (hasHygieneWarning(resolvedHygiene)) {
    status = "hygiene_warning";
  } else {
    status = "clean";
  }

  return {
    status,
    editCalls: state.editCalls,
    verifiedKinds,
    verificationRunsTotal: state.verificationRunsTotal,
    verificationRunsPassed: state.verificationRunsPassed,
    lastVerificationPassed: failureOpen ? false : verifiedKinds.length > 0 ? true : null,
    unverifiedEditsAfterCheck,
    hygiene: resolvedHygiene,
  };
}

/**
 * The checks behind a receipt that says one is open, by the calls it rests on. None where
 * the receipt says of no failure, because a stored one keeps the verdict of its own rule,
 * and none where it counts more checks than the calls show: a hidden one can have failed as
 * well, or have passed since. The hosted worker keeps its own copy.
 */
export function openFailuresBehind(
  receipt: RunVerificationReceipt,
  calls: Iterable<SessionEvent>,
): VerificationCheckKind[] {
  if (receipt.lastVerificationPassed !== false) return [];
  const state = foldRunReceipt(calls, { preserveSameTimestampOrder: true });
  return state.verificationRunsTotal < receipt.verificationRunsTotal ? [] : openFailuresOf(state);
}

/**
 * The checks whose last run ended without a known result, as the tests of
 * `npm run lint && npm test | tail`, or that may have been what failed in a longer line. A
 * failure of the kind that is still open says more, so it is not named here then. The hosted
 * worker keeps its own copy.
 */
export function checksWithoutResult(calls: Iterable<SessionEvent>): VerificationCheckKind[] {
  const lastResults = new Map<VerificationCheckKind, boolean | null>();
  for (const call of orderedCalls(calls, { preserveSameTimestampOrder: true })) {
    const take = (kind: VerificationCheckKind, outcome: boolean | null): void => {
      if (outcome !== null || lastResults.get(kind) !== false) lastResults.set(kind, outcome);
    };
    if (isVerificationKind(call.verificationKind)) {
      take(call.verificationKind, resolveVerificationCallOutcome(call));
    }
    for (const kind of call.alsoPassedKinds ?? []) take(kind, true);
    for (const kind of call.unresolvedKinds ?? []) take(kind, null);
  }
  return VERIFICATION_CHECK_KINDS.filter((kind) => lastResults.get(kind) === null);
}

/**
 * Compute the deterministic `RunVerificationReceipt` from a session's events
 * and optional git diff hygiene facts.
 */
export function computeRunVerificationReceipt(
  events: readonly SessionEvent[],
  hygiene?: SessionHygieneFacts,
  options?: RunReceiptOptions,
): RunVerificationReceipt {
  return receiptFromState(foldRunReceipt(events, options), hygiene);
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A stored state read back, or null when it is not a whole one. A count that is
 * missing is unknown, never 0: a state that lost its first half would rate the
 * second half alone, and call a run with unchecked edits clean.
 */
function readRunReceiptState(raw: unknown): RunReceiptState | null {
  if (
    !isRecord(raw) ||
    !isRecord(raw.lastOutcomes) ||
    !isRecord(raw.editsSincePass) ||
    !isRecord(raw.editedFiles)
  ) {
    return null;
  }
  if (
    !isCount(raw.editCalls) ||
    !isCount(raw.verificationRunsTotal) ||
    !isCount(raw.verificationRunsPassed) ||
    !isCount(raw.breaks) ||
    (raw.lastEditedFile !== null && typeof raw.lastEditedFile !== "string")
  ) {
    return null;
  }
  const lastOutcomes: RunReceiptState["lastOutcomes"] = {};
  for (const [kind, passed] of Object.entries(raw.lastOutcomes)) {
    if (!isVerificationKind(kind) || typeof passed !== "boolean") return null;
    lastOutcomes[kind] = passed;
  }
  const editsSincePass: RunReceiptState["editsSincePass"] = {};
  for (const [kind, edits] of Object.entries(raw.editsSincePass)) {
    if (!isVerificationKind(kind) || !isCount(edits)) return null;
    editsSincePass[kind] = edits;
  }
  const editedFiles: RunReceiptState["editedFiles"] = {};
  for (const [fileId, file] of Object.entries(raw.editedFiles)) {
    if (!isRecord(file) || !isCount(file.episodes) || !isCount(file.breaks)) return null;
    editedFiles[fileId] = { episodes: file.episodes, breaks: file.breaks };
  }
  return {
    editCalls: raw.editCalls,
    verificationRunsTotal: raw.verificationRunsTotal,
    verificationRunsPassed: raw.verificationRunsPassed,
    lastOutcomes,
    editsSincePass,
    breaks: raw.breaks,
    lastEditedFile: raw.lastEditedFile,
    editedFiles,
  };
}

/**
 * The state of a tailed log. A log no build has read from yet starts empty. One that
 * was read by a build that kept another state, or none, is unknown.
 */
export function readTailedReceipt(raw: unknown, unread: boolean): RunReceiptState | null {
  return readRunReceiptState(raw) ?? (unread ? emptyRunReceiptState() : null);
}

/**
 * True when a receipt says that edits followed a check. A receipt from outside can count
 * edits with no check behind them, or carry the stale label and no count, so the label
 * is enough and the count needs a pass or an open failure beside it.
 */
export function hasEditsAfterCheck(receipt: RunVerificationReceipt): boolean {
  if (receipt.status === "stale_verification") return true;
  return (
    receipt.unverifiedEditsAfterCheck > 0 &&
    (hasPassingCheck(receipt) || receipt.lastVerificationPassed === false)
  );
}

/**
 * True when a receipt reports diff hygiene or thrash. The label says so only for a run
 * with no worse trouble: an open failure or a stale check hides it there, not here.
 */
export function reportsHygiene(receipt: RunVerificationReceipt): boolean {
  return receipt.status === "hygiene_warning" || hasHygieneWarning(receipt.hygiene);
}

/** Whether an agent reports the checks that passed, so that a missing one means something. */
export function showsPassingChecks(verification: ToolResultCapability): boolean {
  return verification === "both" || verification === "passes-only";
}

/**
 * True when a clean rate may count this run: a check has a known result and the
 * agent does not report only one side of results, or the run has edits, ran no
 * check at all, and its agent can report both sides.
 */
export function countsInCleanRate(
  receipt: RunVerificationReceipt,
  verification: ToolResultCapability,
): boolean {
  if (receipt.lastVerificationPassed !== null) {
    return verification !== "passes-only" && verification !== "failures-only";
  }
  return (
    receipt.editCalls > 0 &&
    receipt.verificationRunsTotal === 0 &&
    verification === "both"
  );
}
