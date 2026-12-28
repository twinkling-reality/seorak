/**
 * What `seorak reclaim` says for every code a run, a request or an item can
 * end with (ADR 011 decision 8d): plain words in sentence case, never an
 * internal name. Each table is held whole by `satisfies`, so a new code
 * without words fails the type check.
 *
 * The code tables hold phrases with no closing period, which the CLI puts
 * together into sentences. The refusals and the copies below them are whole
 * sentences, printed as they are.
 *
 * Pure data: type-only imports, no runtime import, no path, nothing that is
 * not publish-safe text.
 *
 * A request's outcome, its reason, why an item was left, and the census copy
 * are the words the web says too for a row's last outcome, so they live in
 * `packages/types` (resource-words.ts) and are re-exported here. The checks
 * below hold that each still has words for every code the runner and the
 * audit can record: a code added to either side alone fails the type check.
 */
import type { AuditLine, MemberSkipReason, RequestReason } from "./actions/audit.ts";
import type { ReclaimRunResult, RequestSummary } from "./actions/runner.ts";
import type {
  MEMBER_SKIP_WORDS,
  REQUEST_OUTCOME_WORDS,
  REQUEST_REASON_WORDS,
  ResourceActionRefusalReason,
  ResourceFixAction,
} from "@seorak/types";

export { GIT_RUNNING_COPY, MEMBER_SKIP_WORDS, REQUEST_OUTCOME_WORDS, REQUEST_REASON_WORDS } from "@seorak/types";

/** True only when `A` and `B` are the same set of codes. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** Names a check that `tsc` refuses unless it holds. */
type Holds<T extends true> = T;
export type RequestOutcomeWordsHeld = Holds<Same<keyof typeof REQUEST_OUTCOME_WORDS, RequestSummary["outcome"]>>;
export type RequestReasonWordsHeld = Holds<Same<keyof typeof REQUEST_REASON_WORDS, RequestReason>>;
export type MemberSkipWordsHeld = Holds<Same<keyof typeof MEMBER_SKIP_WORDS, MemberSkipReason>>;

/**
 * How a request ended in a dry run, which acted on nothing: what a run would
 * do, never that it was done. `in_flight` already says what holds now.
 */
export const DRY_RUN_OUTCOME_WORDS = {
  done: "A run would carry this out",
  skipped: "A run would skip this",
  expired: "Expired, so a run would close it out unacted on",
  invalid: "A run would refuse this",
  bounded: "A run would stop here at a run bound, and leave what it did not reach as it was",
  abandoned: "A run would close this out unacted on: an earlier run took it and stopped",
  failed: "The dry run could not finish checking this",
  in_flight: "A run in progress holds this request. A run started now would be refused",
} as const satisfies Record<RequestSummary["outcome"], string>;

/** What happened to one item. */
export const MEMBER_OUTCOME_WORDS = {
  removed: "Removed",
  partial: "Partly removed",
  trashed: "Moved to the Trash",
  pruned: "Pruned by the tool's own command",
  skipped: "Left as it was",
} as const satisfies Record<Extract<AuditLine, { phase: "after" }>["outcome"], string>;

/**
 * Why a run did not start. `locked` is said so only when a live run holds the
 * lock; a lock no live run holds is `LOCKED_NOT_LIVE`.
 */
export const REFUSED_WORDS = {
  disabled: "Actions are turned off in this shell's environment, so nothing ran.",
  daemon: "A run cannot start inside the collector's background service, so nothing ran.",
  locked: "Another run is in progress, so this one did not start.",
  actions_unavailable: "The runner's folders or records cannot be used, so nothing ran.",
  max_refused: "A bound asked for is not one this run may take, so nothing ran.",
} as const satisfies Record<NonNullable<ReclaimRunResult["refused"]>, string>;

/**
 * A run refused `locked` where no live run holds the lock (`liveRun` false).
 * The run made its own folders before it met the lock, so it says that
 * nothing was removed, never that nothing changed.
 */
export const LOCKED_NOT_LIVE =
  "The run lock is there, no live run holds it, and it could not be replaced, so this run did not start. Nothing was removed.";

/** Every dry run, first. */
export const DRY_RUN_COPY =
  "Dry run: nothing was taken from the queue and nothing changed. Each request is counted as if no earlier one had acted, so these counts are at most what a run would do. It did not check that the audit can be written, so a real run may still stop there.";

/** A dry run that found a live run holding the lock. */
export const LIVE_RUN_DRY_COPY =
  "A run is in progress now: a run started now would be refused. Requests it took are shown as in progress, and queued ones may be taken by it first.";

/**
 * Before the locations a run's `journal_pruned` lines name (audit.ts): what
 * the run meant to drop from the remainder journal, recorded before the
 * rewrite. An intent, never that a location is gone: a rewrite that failed
 * leaves them, and the next run names them again.
 */
export const JOURNAL_PRUNED_COPY = "Leaving the list of set-aside locations:";

/** After the runs `log` shows, when rotated audit files failed the checks every reader makes; `{count}` is more than one. */
export const UNREADABLE_AUDIT_ONE = "1 earlier audit file could not be read, so its runs are not shown.";
export const UNREADABLE_AUDIT_MANY = "{count} earlier audit files could not be read, so their runs are not shown.";

/** Before the locations earlier runs set aside and could not finish removing. */
export const REMAINDERS_COPY =
  "Set aside by earlier runs that could not finish removing them. This run did not touch them, and Seorak does not remove them automatically:";

/** A run that reached its time bound before any request: before one, only the time bound stops a run. */
export const TIME_BOUND_FIRST = "The run reached its time bound before any request.";

/**
 * After a request that did not stop at a bound: only the time bound, checked
 * between requests, stops a run there.
 */
export const TIME_BOUND_REACHED = "The run reached its time bound.";

/** After a run that stopped at a bound, the requests it did not reach; `{count}` is more than one, in figures. */
export const STILL_QUEUED_ONE = "1 request was not reached and is still queued.";
export const STILL_QUEUED_MANY = "{count} requests were not reached and are still queued.";

/** Once, after a run in which a flag, an access rule or a failed set-aside kept an item. */
export const DOCTOR_POINTER = "seorak reclaim doctor shows which folders can stop the runner.";

/**
 * After a real run closed out a request an earlier run took: that run may have
 * acted on part of it before it stopped, and only the log says what it did.
 */
export const LOG_POINTER = "seorak reclaim log shows what an earlier run did before it stopped.";

// ---------------------------------------------------------------------------
// Queueing verbs (ADR 011, 8d, U7d)
// ---------------------------------------------------------------------------

/** Kebab-case terminal verbs to the fix action each queues; `stop` is unbuilt and has no verb. */
export const VERB_ACTIONS = {
  clean: "clean",
  trash: "trash",
  "remove-worktree": "remove_worktree",
  "clear-lock": "clear_lock",
} as const satisfies Record<string, Exclude<ResourceFixAction, "stop">>;

export type ReclaimQueueVerb = keyof typeof VERB_ACTIONS;

/** Why a queueing verb did not queue a request, in plain terminal sentences (never the plane's lowercase messages). */
export const QUEUE_REFUSED_WORDS = {
  invalid_request: "This fix request could not be accepted, so nothing was queued.",
  unknown_ref: "No item in the footprint matches that ref, so nothing was queued.",
  stale_fingerprint: "It changed while you were deciding. Run the command again to see it as it is now.",
  not_offered: "Seorak does not offer that fix for this item, so nothing was queued.",
  unacknowledged: "This item needs your review, and every reason must be acknowledged, so nothing was queued.",
  already_pending: "A fix is already queued for this item, so nothing new was queued.",
  inbox_full: "The queue is full. Run seorak reclaim run to clear it, then try again.",
  inbox_unavailable: "The queue folder cannot be used right now, so nothing was queued.",
  ledger_unavailable: "The footprint's ledger cannot be read right now, so nothing was queued.",
  actions_disabled: "Actions are turned off in this shell's environment, so nothing was queued.",
} as const satisfies Record<ResourceActionRefusalReason, string>;

/** Said when either stdin or stdout is not a terminal. */
export const NOT_A_TERMINAL = "This command needs a person at a terminal, so nothing was queued.";

/** Said when a known agent session marker is present in the shell environment; `{marker}` names it. */
export const AGENT_SESSION =
  "This shell carries the agent session marker {marker}, so nothing was queued. Run this command from a terminal no agent started.";

/** Said once a request is written to the action inbox; `{requestRef}` and `{expiresAt}` name its receipt. */
export const QUEUED = "Queued as {requestRef}. It expires at {expiresAt}.";

/** Said when the person declines or closes input at the confirmation prompt. */
export const NOT_QUEUED = "Nothing was queued.";

/** Said when `--ack` is given for a reclaimable item that owes no needs-review reason. */
export const ACK_NOT_NEEDED = "This item is reclaimable and takes no --ack reasons, so nothing was queued.";
