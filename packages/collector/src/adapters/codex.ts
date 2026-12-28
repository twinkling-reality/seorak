/**
 * adapters/codex.ts — the Codex rollout adapter. Capability contract:
 * docs/specs/multi-tool.md.
 *
 * Codex is observed by TAILING its append-only rollout JSONL
 * (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`), not by hooks, so this
 * adapter's surface is `parseRolloutLine`: one raw rollout line in, 0..n
 * ready-to-append events out, driven by the daemon's tailer (codex-tailer.ts).
 *
 * SCRUB-BY-CONSTRUCTION (ADR-T4) — the load-bearing shape of this module: the
 * rollout vocabulary is handled by a TOTAL table whose default is drop. Every
 * observed row type is enumerated — the emitting ones and the dropped ones,
 * each dropped one with the content it carries named — and an UNKNOWN type
 * (format drift; Codex minors change the vocabulary) falls through to the same
 * drop. Handlers lift ONLY counts, closed enums, salted ids, and the row's own
 * timestamp. Content read locally to derive (a unified_diff to count lines, an
 * absolute path to salt-hash, a branch name to classify) is discarded inside
 * the handler. The emit.ts allowlist stays the runtime backstop.
 *
 * DETERMINISM (ADR-5/T2): every eventId is `codexRolloutEventId(sessionId,
 * fileBasename, byteOffset)` — a pure function of the row's file coordinate —
 * so a re-tail after any crash collapses on the worker's `event_id` PK. The
 * one per-SESSION event (session.start) anchors on the byte offset of the
 * file's FIRST session_meta row, which the tailer persists in the per-file
 * state: a duplicate meta (observed: up to 18 per file, all one session id)
 * or a mid-file restart can therefore never mint a second start id.
 *
 * DEFERRED TOOL CALLS (ADR-C13): a `tool.call` is emitted at its RESULT row, not at
 * its call row, because the result is the only row that knows how the call went and an
 * append-only log has no UPDATE (re-emitting with `errored` added is a silent no-op on
 * the worker's PK and a double count in KV). The call is held in `pendingCalls` keyed
 * by the rollout's `call_id` — Codex fans out up to 8 calls at once, so a single-slot
 * design would be wrong — and its event id stays anchored on the CALL's byte offset, so
 * every id is byte-identical to the one the pre-Phase-3 adapter minted. This also aligns
 * Codex with Claude, whose `tool.call` already fires on PostToolUse, after the call ran.
 *
 * HONEST-EMPTY (ADR-T6, as amended by CODEX-CAPTURE): tokens and cost ship on the
 * `session.tokens` carrier (ADR-C2). `errored` ships on SHELL calls (ADR-C5), read from the
 * exec header or the end row of the command and never from the command's own stdout, which
 * could otherwise fabricate an error against itself. A patch that was not applied carries
 * `errored: true`, so that it counts as no edit, and an applied one `errored: false`: with
 * one leg alone the rate of patches would read 0% or 100%. One gap stays: a patch of a
 * code mode script whose text did not match leaves no row but the script's own output.
 * Everywhere else it stays ABSENT, and absent is not false: the worker's rate keys on
 * PRESENCE, so an unobservable call lands in neither leg. NO session.end, ever: Codex writes
 * no end record, so `endReason` stays false permanently and the worker's reaper closes
 * silent sessions (CAPABILITY-CONTRACT ADR-11). A turn_aborted is a TURN abort, not a
 * session end.
 */
import { isAbsolute, normalize, resolve } from "node:path";
import {
  resolveCapabilities,
  type GitContext,
  type ResolvedSessionCapabilities,
  type SessionCompactEvent,
  type SessionEvent,
  type SessionIntegrityEvent,
  type SessionPromptEvent,
  type SessionStartEvent,
  type ToolCallEvent,
  type VerificationCheckKind,
} from "@seorak/types";
import { classifyBranchWorkType } from "../branch-work-type.ts";
import { captureSettings } from "../capture-settings.ts";
import { codexEventId, codexQuotaEventId, codexRolloutEventId } from "../codex-event-id.ts";
import {
  lineCount,
  unifiedDiffLineCounts,
  type EditLineCounts,
} from "../edit-lines.ts";
import { AGENT_VERSION_SHAPE } from "../emit.ts";
import { fileIdentityForPath } from "../file-id.ts";
import { finishSteps, type GitSteps, momentumEnabled } from "../git.ts";
import {
  callResultFields,
  heldCheckResult,
  holdCheck,
  type HeldCheck,
} from "../command-line/held-check.ts";
import {
  addCallToReceipt,
  classifyEditToolName,
  countsTowardReceipt,
  emptyRunReceiptState,
  receiptFromState,
  type ReceiptCall,
  type RunReceiptState,
} from "../integrity/receipt.ts";
import { isPlainObject, isoInstant, resetInstant } from "../json-guards.ts";
import { folderAtStart, keepStart, type SessionFolder, type SessionRepo } from "./passive.ts";
import { countsOf, wireModelId } from "./types.ts";

/**
 * Per-file tail state, owned + persisted by the tailer (codex-tailer.ts) and
 * MUTATED here as rows reveal the file's identity. Persisting it beside the
 * byte cursor is what keeps session.start emission idempotent across daemon
 * restarts (see module header). All fields are LOCAL — nothing here ships.
 */
export interface CodexFileState {
  /** The file's session id, from its FIRST session_meta payload.id. One file is
   *  one session/thread (verified: 121/121 metas match their filename uuid; the
   *  18-meta file carries ONE id). null until a meta row is seen. */
  sessionId: string | null;
  /** Byte offset of that first meta row — the session.start id anchor. */
  startOffset: number | null;
  /** Whether session.start for this file was handed to the tailer already. */
  startEmitted: boolean;
  /** Never emit from this file: a subagent thread (ADR-T7 — its work folds
   *  into the parent at D5; emitting it as its own session would inflate Codex
   *  session counts against Claude's within-session subagents), a pre-activation
   *  file (ADR-T3), or a meta so malformed the file cannot be attributed. */
  skip: boolean;
  /** The model named by the most recent `turn_context` row. Token deltas accrue to
   *  THIS model (CODEX-CAPTURE ADR-C2): a session can switch models mid-flight, and
   *  `token_count` rows name no model of their own, so the active model is the only
   *  honest attribution the file offers. null until a turn_context is seen. */
  activeModel: string | null;
  /** The previous cumulative `total_token_usage` reading, for the delta walk. null
   *  before the first reading, which is then its own delta (from zero). */
  prevTokens: CodexTokenTotals | null;
  /** Cumulative, DE-INCLUDED, per-model session totals. This is the session.tokens
   *  payload, held across ticks and persisted with the byte cursor so a restart
   *  resumes the running total instead of restarting it. */
  tokensByModel: Record<string, CodexModelTokens>;
  /** Tool calls seen but NOT YET EMITTED, keyed by the rollout's own `call_id`
   *  (CODEX-CAPTURE ADR-C13). A Codex `tool.call` is emitted at its RESULT row, because
   *  that is the only row that knows how the call went, and an append-only log has no
   *  UPDATE. Persisted with the byte cursor: a tick boundary routinely falls between a
   *  call and its result, and losing this map would strand the call unemitted. */
  pendingCalls: Record<string, CodexPendingCall>;
  /** Optional parent session/thread id when this rollout was spawned or forked. */
  parentSessionId?: string;
  /** Optional root session/thread id anchoring the multi-agent DAG. */
  rootSessionId?: string;
  /** Optional non-negative depth in the multi-agent DAG. */
  depth?: number;
  /** Working directory from `session_meta.cwd` (LOCAL ONLY, never shipped). */
  cwd?: string;
  /** Timestamp of the most recent parsed row in this rollout. */
  lastActivityAt?: string;
  /** Byte offset at which inferred idle `session.delta` + `session.integrity` last fired. */
  inferredEndOffset?: number;
  /** Start HEAD sha recorded at `session_meta` when momentum is on (LOCAL ONLY). */
  startSha?: string | null;
  /** Git context recorded at `session_meta` when momentum is on. */
  startGitContext?: GitContext;
  /** What this session's emitted calls earned toward its receipt. Null when a build
   *  that kept no such state read part of the file: that part is unknown until the
   *  tailer has read it again, and a session gets no receipt without it. */
  receipt: RunReceiptState | null;
  /** Calls that began after a check that is still running, kept out of `receipt` until
   *  that check has its result, because a receipt is earned in the order calls began. */
  waitingCalls: CodexWaitingCall[];
  /** Set by the first `item_completed` row: this CLI reports the end of a command in a
   *  row of its own, so one that outlives its result row is held until that row comes. */
  itemRows?: true;
  /** How many rows ended an item of a kind that this adapter does not know, by kind. */
  unknownItems?: Record<string, number>;
  /** When the newest edit counted in `receipt` was made. */
  lastEditAt?: string;
}

/** What the receipt needs of one emitted call, with the time the call began. */
export type CodexWaitingCall = ReceiptCall & { at: string };

export interface CodexSessionLineage {
  parentSessionId?: string;
  rootSessionId?: string;
  depth?: number;
}

/**
 * Extract multi-agent DAG lineage from a Codex `session_meta` payload when
 * `parent_thread_id`, `forked_from_id`, `root_thread_id`, or nested
 * `source.subagent.thread_spawn` metadata is present.
 */
export function extractCodexSessionLineage(
  payload: Record<string, unknown>,
): CodexSessionLineage {
  const source = isPlainObject(payload.source) ? payload.source : undefined;
  const subagent =
    source && isPlainObject(source.subagent) ? source.subagent : undefined;
  const threadSpawn =
    subagent && isPlainObject(subagent.thread_spawn)
      ? subagent.thread_spawn
      : undefined;
  const parentSessionId =
    str(payload.parent_thread_id) ??
    str(payload.forked_from_id) ??
    (threadSpawn ? str(threadSpawn.parent_thread_id) : undefined);
  const rootSessionId =
    str(payload.root_thread_id) ??
    (threadSpawn ? str(threadSpawn.root_thread_id) : undefined) ??
    parentSessionId;
  const rawDepth =
    num(payload.depth) ?? (threadSpawn ? num(threadSpawn.depth) : undefined);
  const depth =
    rawDepth !== undefined && Number.isInteger(rawDepth) && rawDepth >= 0
      ? rawDepth
      : parentSessionId !== undefined
        ? 1
        : undefined;
  return {
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    ...(rootSessionId !== undefined ? { rootSessionId } : {}),
    ...(depth !== undefined ? { depth } : {}),
  };
}

/**
 * A tool call waiting for its result row.
 *
 * Both fields are the CALL's coordinates, never the result's, and that is the load-bearing
 * detail of ADR-C13: the event id stays `codexRolloutEventId(sessionId, basename, offset)`
 * over the CALL's offset, so every id this adapter mints is byte-identical to the one the
 * pre-Phase-3 adapter would have minted for the same row. A re-tail re-derives the same ids
 * and the worker's PK collapses them, and the four Codex sessions already in D1 keep theirs.
 * Anchoring on the result row instead would mint a SECOND id for a call already logged under
 * a different one, which the PK cannot collapse.
 */
export interface CodexPendingCall {
  /** The file key when the call was read, for its id. A cut since then changes the key. */
  key?: string;
  /** Byte offset of the CALL row. The event-id anchor. */
  offset: number;
  /** The CALL's own timestamp. A tool.call's `at` is when the call HAPPENED, not when it
   *  returned, so deferring emission moves no row across a day boundary in the trends. */
  at: string;
  toolName: CodexToolName;
  /** What each end of the command says about a check in it. The command is not kept. */
  check?: HeldCheck;
  /** The kind of a check that was counted, as unknown, before it ended. */
  givenUpKind?: VerificationCheckKind;
  /** A newer check of that kind has a result, so this one no longer changes the receipt. */
  overtaken?: true;
  /** The result row came while the command was still running in the background. */
  yielded?: true;
  /** A script of code mode, whose own commands are reported while it runs. */
  script?: true;
  /** A command or patch was reported while the script ran. Those are the calls then, and
   *  the script around them is none, as other agents write no row for such a thing. */
  reported?: true;
  /** A patch that was stored after a day, without a result. It can still wait for its
   *  approval, and its end row must not store it again then. */
  released?: true;
}

/** The three tool buckets this adapter emits. `Shell` carries `errored` when its exit code
 *  is known, `ApplyPatch` when it is known whether the patch was applied (ADR-C5). */
export type CodexToolName = "Shell" | "ApplyPatch" | "other";

/**
 * The most calls this adapter will hold unemitted for one file. Codex fans out: the corpus
 * shows up to **8** calls in flight at once, and 37% of calls are issued while another is
 * still pending, so this cannot be a single slot (F16). 64 is 8x the observed ceiling.
 *
 * On overflow the OLDEST pending call is emitted UNSTAMPED rather than dropped, so the worst
 * case degrades to exactly the pre-Phase-3 behaviour (a tool.call with no `errored`) instead
 * of to a missing tool call. It also bounds the persisted state, which is the other reason
 * a cap exists at all.
 */
export const MAX_PENDING_CALLS = 64;

/** One raw cumulative reading, exactly as Codex reports it (cache-INCLUSIVE input,
 *  reasoning-INCLUSIVE output). Kept raw so the monotonicity + reconciliation guards
 *  can check the SOURCE's own arithmetic before we transform it. */
export interface CodexTokenTotals {
  input: number;
  cachedInput: number;
  output: number;
  total: number;
}

/** Per-model running totals in Seorak's CACHE-EXCLUSIVE vocabulary. */
export interface CodexModelTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

/** Fresh state for a newly-discovered rollout file. */
export function initialCodexFileState(): CodexFileState {
  return {
    sessionId: null,
    startOffset: null,
    startEmitted: false,
    skip: false,
    activeModel: null,
    prevTokens: null,
    tokensByModel: {},
    pendingCalls: {},
    receipt: emptyRunReceiptState(),
    waitingCalls: [],
  };
}

const AGENT = "codex" as const;

/**
 * The oldest Codex CLI version whose rollout vocabulary this adapter reads.
 *
 * MEASURED 2026-07-27 over the whole local corpus: 410 rollout files, 259,332 rows, 22
 * distinct `session_meta.cli_version` values from 0.46.0 to 0.146.0-alpha.3.1. Three
 * version-specific shapes this adapter used to read are all confined BELOW this floor —
 * quota slots stating their reset as a relative `resets_in_seconds` (3,580 slots, every
 * one on 0.46.0), the 299/10079 window pair (2,140 slots, every one on 0.46.0), and the
 * JSON envelope carrying a shell exit code as `metadata.exit_code` (1,878 rows, 764 on
 * 0.46.0 and 1,114 on 0.58.0). Zero of any of them on 0.116.0 or on the 20 versions after
 * it, so 0.116.0 is the oldest version observed to emit NONE of the retired shapes.
 *
 * THE EVIDENCE IS ASYMMETRIC AND THE FLOOR DOES NOT OVERSTATE IT. 0.116.0 through 0.125.0
 * contributed 219 rows to the corpus and ZERO tool-result rows and ZERO `rate_limits`
 * rows, so they are UN-CONTRADICTED rather than positively proven: nothing in them emits
 * a retired shape because nothing in them emits either shape at all. Positive proof of the
 * modern text result shape (a header terminated by an `Output:\n` marker) starts at
 * 0.128.0, which is where the first tool-result rows in the corpus appear.
 *
 * THE CONSEQUENCE, PRECISELY. Below the floor this adapter reads NOTHING version-specific.
 * A below-floor session's shell results carry no `errored` stamp and its `rate_limits`
 * rows produce no quota window. Both are honest ABSENCE, never a guess: an unstamped call
 * lands in NEITHER leg of the error rate, and a window we did not read simply does not
 * appear. Capture of sessions, prompts, tool calls, and tokens is unaffected — those ride
 * shapes every observed version writes — and the file is never skipped for its version.
 */
export const CODEX_MIN_SUPPORTED_CLI_VERSION = "0.116.0";

/**
 * The leading numeric dot-triple of a version string, or null when it does not start with
 * one. A prerelease suffix is IGNORED: `0.145.0-alpha.18` compares as 0.145.0, because a
 * prerelease speaks its release's rollout vocabulary (2 of the 22 observed version strings
 * carry a suffix) and ordering alphas against releases is a precision nothing here needs.
 */
function versionTriple(raw: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (m === null) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/**
 * Whether a reported `cli_version` sorts below CODEX_MIN_SUPPORTED_CLI_VERSION.
 *
 * A version that is ABSENT, shape-rejected, or does not start with a dot-triple reads
 * FALSE, not "old": absence of a version is not evidence of an old one, and treating it as
 * one would warn on every future format the pin has not learned yet.
 */
function isBelowSupportedFloor(raw: unknown): boolean {
  return (compareVersion(raw, CODEX_MIN_SUPPORTED_CLI_VERSION) ?? 0) < 0;
}

/** Below, at or above 0 as `raw` is older than, equal to or newer than `version`; null when unreadable. */
function compareVersion(raw: unknown, version: string): number | null {
  if (typeof raw !== "string" || !AGENT_VERSION_SHAPE.test(raw)) return null;
  const seen = versionTriple(raw);
  const than = versionTriple(version);
  if (seen === null || than === null) return null;
  return seen[0] - than[0] || seen[1] - than[1] || seen[2] - than[2];
}

/** From this version on interactive shell work goes through scripts (code mode). */
const FIRST_SCRIPT_VERSION = "0.144.3";
/** From this version on the rollout has a row for each command that a script ran. */
const FIRST_ITEM_ROW_VERSION = "0.148.0";

/**
 * What a session of this CLI version can report. The registry says "none" of the results
 * of checks, because it speaks for a stored session that declares nothing, and those hold
 * none. The versions whose results this adapter reads declare "both". Between the two
 * versions above a check can run inside a script and leave no trace, so there a run
 * without a check on record proves nothing, and an unreadable version claims nothing.
 */
function codexCapabilities(cliVersion: unknown): ResolvedSessionCapabilities {
  const known = resolveCapabilities(AGENT);
  const since = (version: string): boolean => (compareVersion(cliVersion, version) ?? -1) >= 0;
  const readsResults =
    since(FIRST_ITEM_ROW_VERSION) ||
    (since(CODEX_MIN_SUPPORTED_CLI_VERSION) && !since(FIRST_SCRIPT_VERSION));
  return readsResults ? { ...known, verification: "both" } : known;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * parseRolloutLine(line, byteOffset, fileBasename, state) — one rollout line to
 * 0..n events. Deterministic for a given (file content, initial state): the
 * tailer re-running any suffix of a file reproduces the same events with the
 * same ids. Fault-soft: a malformed line yields [] (the tailer advances past
 * it; a corrupt line is not retried forever — the log-reader.ts policy).
 *
 * The TOTAL handler table (ADR-T4). Row vocabulary verified 2026-07-10 across
 * 103 files / 45,509 rows / 14 versions (0.46.0–0.142.5); every branch names
 * what it lifts or why it drops. A 2026-07-27 re-survey (410 files / 259,332
 * rows / 22 versions, 0.46.0–0.146.0-alpha.3.1) found row TYPES this table does
 * not name — top-level `world_state` and `inter_agent_communication_metadata`,
 * event_msg `sub_agent_activity` / `thread_settings_applied` /
 * `thread_goal_updated`, response_item `agent_message` — so the table is a DATED
 * SURVEY, not a closed set. Every one of them lands on the default drop, which
 * is the point of making the default drop. Versions BELOW
 * CODEX_MIN_SUPPORTED_CLI_VERSION still parse through this same table; what they
 * lose is named on that constant:
 *
 *   session_meta        → session.start (first only). Lifts id, timestamp,
 *                         cli_version, git.branch→enum; cwd is consumed LOCALLY
 *                         (salted repoId + basename + registry). DISCARDS
 *                         base_instructions/instructions (system prompt text),
 *                         dynamic_tools, git.repository_url (a remote URL —
 *                         content, never emitted), originator, everything else.
 *   event_msg
 *     patch_apply_end   → tool.call "ApplyPatch": edit-line COUNTS from the
 *                         changes map (unified_diff/content read + discarded),
 *                         salted file identity when EXACTLY one file. The
 *                         absolute-path keys and diff bodies never leave.
 *     user_message      → session.prompt, ENVELOPE ONLY (the message text,
 *                         images, text_elements are never read).
 *     token_count       → session.tokens: a CUMULATIVE, per-model snapshot of
 *                         `info.total_token_usage` (never `last_token_usage`,
 *                         whose zero-breakdown sentinel rows would price a
 *                         six-figure total at $0). Deltas are de-included and
 *                         attributed to the model `turn_context` last named. It
 *                         is session-scoped because the row carries NO call id
 *                         — per-call tokens would be a fabricated attribution.
 *     context_compacted → session.compact.
 *     item_completed    → the rows of CLI 0.148.0 and newer (surveyed 2026-12-24 with
 *                         0.142.5 to 0.180.0 against a local model server):
 *                         UserMessage → session.prompt, ContextCompaction →
 *                         session.compact, FileChange → as patch_apply_end,
 *                         CommandExecution → the exit code of a held Shell call, or a
 *                         Shell call of its own for a command that a code mode script
 *                         ran. The command is classified and discarded; its output and
 *                         cwd are never read. Any other item is dropped.
 *     task_started      → releases what an earlier turn left without a result.
 *     agent_message / agent_reasoning → dropped (prose).
 *     exec_command_end  → dropped (0.128-only; carries command/stdout/stderr/cwd).
 *     mcp_tool_call_end → dropped for now (invocation/result payloads; the
 *                         result leg is item 4's job).
 *     task_complete / turn_aborted / web_search_end /
 *     thread_rolled_back / error / image_generation_end
 *                       → dropped (lifecycle/UI chatter; task_complete carries
 *                         last_agent_message — prose).
 *   response_item
 *     function_call     → HELD (ADR-C13), keyed by call_id, emitted at its result
 *                         row; a row with NO call_id is dropped, because nothing
 *                         could ever match a result to it (0 of 43,522 observed).
 *                         exec_command|shell → "Shell"; any other name →
 *                         "other" (Codex dynamic tools are an OPEN vocabulary —
 *                         tap/exec/spawn_agent/… — and must never ship raw, the
 *                         mcp__ lesson). Arguments (cmd text, workdir) never read.
 *     custom_tool_call  → HELD. An apply_patch request is taken away by the end row of
 *                         the patch, and emitted with `errored` when its result row
 *                         comes first, because a patch that was not applied can have
 *                         no end row. Other custom tools are tool.call "other".
 *     function_call_output / custom_tool_call_output
 *                       → RELEASES the held call as a tool.call. On a patch, reads
 *                         whether it was applied. On a Shell call,
 *                         lifts the exit code from the HEADER preamble (never
 *                         from the command's own stdout, which could print the exit
 *                         line and fabricate an error against itself) and stamps
 *                         `errored`. Everything else about the row — stdout, stderr,
 *                         file paths, the command's output — is read for nothing and
 *                         discarded. A result whose header carries no exit code
 *                         (backgrounded process, sandbox refusal, aborted turn)
 *                         leaves `errored` ABSENT, which is neither leg of the rate.
 *     reasoning / message → dropped (prose, encrypted_content).
 *     ghost_snapshot    → dropped (ghost_commit lists UNTRACKED FILE PATHS —
 *                         `.env` by name — the densest path leak in the format).
 *     web_search_call / tool_search_call / tool_search_output /
 *     image_generation_call → dropped (queries/prose/binary).
 *   turn_context        → emits NOTHING; lifts `model` (shape-pinned) into the
 *                         file state as the ACTIVE MODEL that subsequent token
 *                         deltas accrue to. Its free-form keys (personality,
 *                         workspace_roots, …) stay unread.
 *   compacted           → dropped (embeds replaced transcript text wholesale).
 *   (anything else)     → dropped: format drift lands as silence, never a leak.
 */
export function parseRolloutLine(
  line: string,
  byteOffset: number,
  fileBasename: string,
  state: CodexFileState,
): SessionEvent[] {
  return finishSteps(rolloutLineSteps(line, byteOffset, fileBasename, state))!;
}

/** `parseRolloutLine` for the daemon, which awaits git with `stop`. Null once that is aborted
 *  while git was asked. `state` is half changed then, and the line has to be read again. */
export function* rolloutLineSteps(
  line: string,
  byteOffset: number,
  fileBasename: string,
  state: CodexFileState,
  stop?: AbortSignal,
): GitSteps<SessionEvent[] | null> {
  if (state.skip) return [];

  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isPlainObject(row)) return [];

  // The row's own timestamp becomes the event's `at`, so it must actually BE
  // one: an unparseable value is both a dishonest event time and a free-text
  // channel to the wire (review finding). Drop the row — no honest time, no event.
  const at = str(row.timestamp);
  if (at === undefined || isoInstant(Date.parse(at)) === null) return [];
  if (state.lastActivityAt === undefined || Date.parse(at) > Date.parse(state.lastActivityAt)) {
    state.lastActivityAt = at;
  }
  const payload = isPlainObject(row.payload) ? row.payload : {};

  switch (row.type) {
    case "session_meta":
      return yield* handleSessionMeta(payload, at, byteOffset, fileBasename, state, stop);
    // The model in force for the turns that follow. Emits NOTHING — it only moves the
    // token attribution pointer (CODEX-CAPTURE ADR-C2). Every other key on this row
    // (personality, workspace_roots, …) is free-form and stays unread.
    //
    // `turn_context.model` is free text from a tailed file and it SHIPS (it keys the
    // pricing table), so `wireModelId` holds it to the pin the emit backstop enforces.
    // A model that fails the pin CLEARS the pointer rather than leaving the previous
    // one in force: otherwise a session that switches from gpt-5.6-sol to a model we
    // cannot name would book the second model's tokens, at the first model's price,
    // under the first model's id.
    case "turn_context": {
      if ("model" in payload) {
        const model = str(payload.model);
        state.activeModel = model === undefined ? null : (wireModelId(model) ?? null);
      }
      return [];
    }
    case "event_msg": {
      if (state.sessionId === null) return []; // unattributable (no meta yet)
      if (payload.type === "patch_apply_end") {
        return handlePatchApplyEnd(payload, at, byteOffset, fileBasename, state.sessionId, state);
      }
      if (payload.type === "token_count") {
        return handleTokenCount(payload, at, byteOffset, fileBasename, state);
      }
      if (payload.type === "user_message") {
        return [promptEvent(state.sessionId, fileBasename, byteOffset, at)];
      }
      if (payload.type === "context_compacted") {
        return [compactEvent(state.sessionId, fileBasename, byteOffset, at)];
      }
      if (payload.type === "item_completed" && isPlainObject(payload.item)) {
        state.itemRows = true;
        return handleItemCompleted(payload, payload.item, at, byteOffset, fileBasename, state);
      }
      if (payload.type === "task_started") {
        return releaseAbandonedCalls(state, fileBasename);
      }
      return [];
    }
    case "response_item": {
      if (state.sessionId === null) return [];
      if (payload.type === "function_call") {
        const name = str(payload.name);
        if (name === undefined) return [];
        // `Shell` is exactly the two names whose result carries an exit code, and so
        // exactly the calls that can ever carry `errored` (ADR-C5). Everything else is
        // `other`: Codex's dynamic tools are an OPEN vocabulary (tap / exec / spawn_agent
        // / an arbitrary MCP server's verbs) and must never ship raw — the mcp__ lesson.
        //
        // `shell` is NOT a version-retired shape and the supported floor does not touch
        // it. It is a NAME in an open vocabulary, not a payload shape, so no version pin
        // can prove it will not be sent again; and misclassifying a shell call as `other`
        // would silently drop the one stampable error leg this adapter has.
        const toolName = name === "exec_command" || name === "shell" ? "Shell" : "other";
        const check = toolName === "Shell" ? holdRequestedCheck(payload.arguments) : undefined;
        return holdCall(state, payload.call_id, fileBasename, {
          offset: byteOffset,
          at,
          toolName,
          ...(check !== undefined ? { check } : {}),
        });
      }
      if (payload.type === "custom_tool_call") {
        const name = str(payload.name);
        if (name === undefined) return [];
        // The end row of a patch holds what it changed, and takes the request held here
        // with it. A patch that was not applied can have no end row at all: its request is
        // then released by its result row.
        return holdCall(state, payload.call_id, fileBasename, {
          offset: byteOffset,
          at,
          toolName: name === "apply_patch" ? "ApplyPatch" : "other",
          ...(name === "exec" ? { script: true as const } : {}),
        });
      }
      if (
        payload.type === "function_call_output" ||
        payload.type === "custom_tool_call_output"
      ) {
        return releaseCall(state, payload, fileBasename);
      }
      return [];
    }
    default:
      return [];
  }
}

/** agentVersion pin: the tool's version string must LOOK like one before it
 *  ships (a version field that grew a path or prose would otherwise be a
 *  free-text channel — review finding). Anything else reads "unknown". Shares
 *  emit's exported shape so the derivation and the emit pin cannot drift. */
function sanitizeVersion(raw: unknown): string {
  return typeof raw === "string" && AGENT_VERSION_SHAPE.test(raw) ? raw : "unknown";
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/**
 * ── The quota reader (CODEX-CAPTURE ADR-C15) ────────────────────────────────────────
 *
 * `token_count.rate_limits` carries OpenAI's own share-of-limit. Three things about its
 * shape are load-bearing, and all three were MEASURED rather than read off a doc — points
 * 1 and 3 over the 8,704-row corpus that designed this reader, point 2 re-measured over
 * the 259,332-row corpus of 2026-07-27 that set the supported-version floor:
 *
 * 1. THE SLOTS ARE A LIST, NOT A SCHEMA. `primary` is not "the 5-hour window"; it is
 *    "the first limit OpenAI chose to return". On CLI 0.144.1 it holds the WEEKLY window
 *    on 10.6% of rows (41 of 385) and the 5-hour one on the rest, and `secondary` is
 *    null on 43. An adapter that hardcodes primary=5h labels a weekly 2% as a 5-hourly
 *    2% on a ninth of recent rows. So we key on `window_minutes` and read both slots as
 *    an unordered pair. `primary` can also be null outright (a `limit_id: "premium"` row
 *    carries no windows at all), so neither slot may be dereferenced blindly.
 *
 * 2. THE RESET IS AN ABSOLUTE INSTANT, AND A SLOT WITHOUT ONE IS DROPPED. `resets_at` is
 *    UNIX SECONDS, not ISO. 0.46.0 instead shipped a relative `resets_in_seconds`, which
 *    this reader no longer speaks: measured 2026-07-27, all 3,580 slots carrying it are on
 *    0.46.0, below CODEX_MIN_SUPPORTED_CLI_VERSION, and no later version emits it. A
 *    window we cannot date is DROPPED rather than emitted: a percentage with no reset time
 *    cannot be told apart from the same percentage a week stale.
 *
 * 3. AN ABSENT WINDOW IS NOT A ZERO. In one real payload OpenAI reports the weekly
 *    window's emptiness as `0.0%` and the 5-hour window's emptiness by OMITTING it. Both
 *    encodings live in the same row, so absence is unexplained and `?? 0` would fabricate
 *    a measurement. A window we did not see simply does not appear.
 */

/**
 * The two window lengths this reader can name, EXACTLY. Measured 2026-07-27: the only
 * `window_minutes` values in the corpus that are not exactly 300 or 10080 are 0.46.0's
 * 299/10079 pair (2,140 slots, all below CODEX_MIN_SUPPORTED_CLI_VERSION) and a single `0`
 * on 0.144.5, which is not a window length at all. A tolerant rule and an exact rule drop
 * exactly the same rows at and above the floor, so the tolerance bought nothing and only
 * widened the range a future limit could be mistaken for.
 */
const CANONICAL_WINDOWS = [300, 10080] as const;

/**
 * The canonical window length this reading belongs to, or undefined when it matches none.
 *
 * EXACT MATCH, AND UNDEFINED IS A REAL ANSWER. A "closest match wins" rule would file a
 * future hourly or monthly limit under whichever of our two windows it happened to be
 * nearer, and put a confidently wrong number on the menu bar. A window we have no period
 * for is a window we cannot honestly name, so it is dropped until the contract learns it.
 * Fail closed.
 */
function canonicalWindowMinutes(windowMinutes: number): number | undefined {
  return CANONICAL_WINDOWS.find((w) => w === windowMinutes);
}

/** One slot (`primary` / `secondary`) → a dated, bucketed window, or null if unusable. */
function readQuotaWindow(slot: unknown): {
  windowMinutes: number;
  usedPercent: number;
  resetsAt: string;
} | null {
  if (!isPlainObject(slot)) return null; // null slot, or a `premium` row with no windows

  const rawWindow = num(slot.window_minutes);
  if (rawWindow === undefined) return null;
  const windowMinutes = canonicalWindowMinutes(rawWindow);
  if (windowMinutes === undefined) return null;

  const usedPercent = num(slot.used_percent);
  // An ABSENT percent is not a zero, and a percent outside 0..100 is the provider
  // contradicting itself. Refuse the reading in both cases rather than coerce a number we
  // do not have (or do not trust) into a plausible-looking gauge. Every slot in the corpus
  // carries `used_percent`, which is precisely why this guard needs a test: there is no
  // real row to catch a regression, so only the test stands between a future `?? 0` and a
  // fabricated "0% used".
  if (usedPercent === undefined || usedPercent < 0 || usedPercent > 100) return null;

  // resets_at is UNIX SECONDS, and it is the only reset this reader speaks. A slot without
  // one is a window we cannot date, which is the drop rule stated above, not a new one.
  const resetsAtSeconds = num(slot.resets_at);
  if (resetsAtSeconds === undefined) return null;

  const resetsAt = resetInstant(resetsAtSeconds * 1000);
  if (resetsAt === null) return null;

  return { windowMinutes, usedPercent, resetsAt };
}

/**
 * `rate_limits` → the windows of an `agent.quota` event, or [] when the row carries none
 * we can use. Both slots are read and DEDUPED by window: the reading is one snapshot, so
 * two slots naming the same window would be one fact twice (never observed in 8,659 rows
 * carrying both, and cheap to make impossible).
 */
export function readQuotaWindows(
  rateLimits: unknown,
): { windowMinutes: number; usedPercent: number; resetsAt: string }[] {
  if (!isPlainObject(rateLimits)) return [];
  const byWindow = new Map<number, { windowMinutes: number; usedPercent: number; resetsAt: string }>();
  for (const slotName of ["primary", "secondary"] as const) {
    const window = readQuotaWindow(rateLimits[slotName]);
    if (window !== null && !byWindow.has(window.windowMinutes)) {
      byWindow.set(window.windowMinutes, window);
    }
  }
  // Sorted so the same reading always serializes identically (a stable event body).
  return [...byWindow.values()].sort((a, b) => a.windowMinutes - b.windowMinutes);
}

/**
 * Where Codex's own header ends and the COMMAND'S OWN STDOUT begins. Everything after
 * this marker is content the command printed, and it is never read.
 */
const EXEC_BODY_MARKER = /(?:^|\n)Output:\n/;

/**
 * `Process exited with code N`, anchored as a COMPLETE line. Not a substring search:
 * a line that merely CONTAINS the phrase is not Codex's header line.
 */
const EXIT_LINE = /^Process exited with code (-?\d+)$/;
const WALL_TIME_LINE = /^Wall time:\s*([0-9]+(?:\.[0-9]+)?)\s*seconds?$/;

/** Parse Codex's exec header `Wall time: <sec> seconds` before `Output:\n` (content-free). */
export function shellWallTimeMs(output: unknown): number | undefined {
  if (typeof output !== "string") return undefined;
  const body = EXEC_BODY_MARKER.exec(output);
  if (body === null) return undefined;
  const header = output.slice(0, body.index);
  for (const line of header.split("\n")) {
    const match = WALL_TIME_LINE.exec(line.trim());
    if (match !== null) {
      const sec = Number(match[1]);
      if (Number.isFinite(sec) && sec >= 0) {
        const ms = Math.round(sec * 1000);
        if (ms <= 86_400_000) return ms;
      }
    }
  }
  return undefined;
}

/**
 * The exit code of a SHELL result, or null when the row does not honestly carry one
 * (CODEX-CAPTURE ADR-C5). Null contributes NOTHING: the call ends up in neither leg of
 * the error rate, which is what makes a partial error leg honest by construction.
 *
 * WHY THE HEADER, AND ONLY THE HEADER. An exec result looks like this:
 *
 *     Chunk ID: e314f8
 *     Wall time: 0.0972 seconds
 *     Process exited with code 0        <- Codex's word. THIS is what we read.
 *     Original token count: 2170
 *     Output:
 *     <the command's own stdout>        <- content. NEVER read.
 *
 * A command can print anything, including `Process exited with code 1`: `cat` a build log,
 * `echo` the phrase, grep a source file that mentions it. Scanning the whole result would
 * let the command FABRICATE an error against itself, which is the exact class of bug the
 * "never derive errors by string-matching output" rule exists to forbid. Splitting on the
 * body marker makes that impossible by construction rather than by luck. (Measured: 0 of
 * 7,121 shell bodies in the corpus contain the phrase today. That is an accident of what
 * happened to get run, and this guard does not depend on it staying true.)
 *
 * FAIL CLOSED. A result with no body marker at all (13 in-corpus) yields null, because
 * without the marker the header cannot be separated from the body, and a guess about which
 * half we are reading is not a measurement.
 *
 * ONE SHAPE, AND IT IS THE CURRENT ONE. A JSON envelope carrying the exit code as
 * `metadata.exit_code` used to be read here too. Measured 2026-07-27: 1,878 result rows in
 * the corpus carry that shape and every one is on 0.46.0 (764) or 0.58.0 (1,114) — zero on
 * 0.116.0 and on all 20 versions after it. It served only versions below
 * CODEX_MIN_SUPPORTED_CLI_VERSION, so it is gone, and a non-string output is now simply a
 * result we cannot read: null, absent, neither leg.
 */
export function shellExitCode(output: unknown): number | null {
  if (typeof output !== "string") return null;

  const body = EXEC_BODY_MARKER.exec(output);
  if (body === null) return null; // no marker -> cannot tell header from body -> refuse
  const header = output.slice(0, body.index);
  for (const line of header.split("\n")) {
    const match = EXIT_LINE.exec(line.trim());
    if (match !== null) {
      const code = Number(match[1]);
      return Number.isInteger(code) ? code : null;
    }
  }
  // No exit line in the header. The observed reasons are all honest absences: the process
  // was BACKGROUNDED ("Process running with session ID N"), the sandbox refused the command,
  // or the user aborted the turn. None of them is a failed call, and none of them is a
  // passed one.
  return null;
}

/** Whether the header says that the command went on in the background. */
function stillRunning(output: unknown): boolean {
  if (typeof output !== "string") return false;
  const body = EXEC_BODY_MARKER.exec(output);
  const header = body === null ? output : output.slice(0, body.index);
  return /^Process running with session ID \d+$/m.test(header);
}

/**
 * One cumulative reading, validated against the SOURCE's own arithmetic before we
 * transform it (CODEX-CAPTURE ADR-C3). Returns null when the row does not reconcile,
 * and a null contributes NOTHING: an undercount is honest, a coerced number is not.
 *
 * Two properties are checked, both verified true on 686/686 real usage rows:
 *   input >= cachedInput   — because input is cache-INCLUSIVE, so the cache read is a
 *                            SUBSET of it. If this inverts, de-inclusion would go
 *                            negative and mint a negative token count.
 *   total == input + output — the proof that `output` already CONTAINS its reasoning
 *                            tokens (so we must NOT subtract them) and that no fifth
 *                            billable bucket is hiding in the row.
 *
 * That second check is also what quarantines the `last_token_usage` sentinel: 26 rows
 * in the corpus carry an all-zero breakdown with a large non-zero total (157,138 on
 * one), always right after a `turn_aborted`. We never read that field — we read
 * `total_token_usage`, which has no such shape — but the guard means that even if a
 * future Codex put that shape HERE, it would be dropped rather than priced at $0.
 */
function readTotals(usage: Record<string, unknown>): CodexTokenTotals | null {
  const input = num(usage.input_tokens);
  const cachedInput = num(usage.cached_input_tokens);
  const output = num(usage.output_tokens);
  const total = num(usage.total_tokens);
  if (input === undefined || cachedInput === undefined) return null;
  if (output === undefined || total === undefined) return null;
  if (input < 0 || cachedInput < 0 || output < 0) return null;
  if (input < cachedInput) return null;
  if (total !== input + output) return null;
  return { input, cachedInput, output, total };
}

const ZERO_TOTALS: CodexTokenTotals = { input: 0, cachedInput: 0, output: 0, total: 0 };

/**
 * token_count → a CUMULATIVE, per-model `session.tokens` snapshot (CODEX-CAPTURE
 * ADR-C2/C3/C4). Reads `info.total_token_usage` ONLY, never `last_token_usage`.
 *
 * THE DELTA WALK. `total_token_usage` is the session's running total, and it is
 * monotonic in every component (verified: zero decreases across all 109 local
 * rollouts). Subtracting the previous reading gives THIS turn's usage, which we
 * attribute to the model that `turn_context` last named. Walking deltas is what makes
 * a multi-model session priceable: the cumulative totals alone blend the models
 * together and cannot be un-blended after the fact.
 *
 * THE DE-INCLUSION. Codex's `input_tokens` INCLUDES `cached_input_tokens`; Seorak's
 * `inputTokens` excludes cache reads (Claude's convention). Copying the fields across
 * would count the cached tokens twice and fabricate a cache-reuse ratio out of the
 * double count. De-including the DELTAS is equivalent to delta-ing the de-included
 * values, since subtraction distributes, so it is done once, here.
 *
 * `reasoning_output_tokens` is deliberately NOT subtracted from output: the
 * `total == input + output` identity proves it is already inside `output`, and the
 * vendor bills it as output.
 *
 * Emits nothing until a model has actually consumed tokens, so a session that opened
 * but never billed carries no snapshot rather than a row of zeros.
 */
function handleTokenCount(
  payload: Record<string, unknown>,
  at: string,
  byteOffset: number,
  fileBasename: string,
  state: CodexFileState,
): SessionEvent[] {
  const sessionId = state.sessionId;
  if (sessionId === null) return [];

  // ── THE QUOTA READING IS BUILT FIRST, AND THAT ORDER IS THE DESIGN ──────────────
  // `rate_limits` rides the same row as the token totals, so hanging it off the
  // `session.tokens` event below looks natural and is wrong. Every `return []` after
  // this point exists for a TOKEN reason — chiefly "no token movement", because Codex
  // re-emits `token_count` with unchanged cumulative totals — and the ACCOUNT quota is
  // fresh on those rows regardless. Measured over the real corpus: emitting quota behind
  // those guards would have silently dropped 2,272 of 8,718 readings (26.1%).
  //
  // Two events, two ids. `codexQuotaEventId` uses its own namespace token because both
  // events come from the same (session, file, byteOffset), and sharing an id would make
  // `INSERT OR IGNORE` drop one of them with nothing failing anywhere.
  const events: SessionEvent[] = [];
  const quotaWindows = readQuotaWindows(payload.rate_limits);
  if (quotaWindows.length > 0) {
    events.push({
      kind: "agent.quota",
      eventId: codexQuotaEventId(sessionId, fileBasename, byteOffset),
      sessionId,
      at,
      tool: "codex",
      windows: quotaWindows,
    });
  }

  const info = isPlainObject(payload.info) ? payload.info : undefined;
  if (info === undefined) return events; // 25 rows in-corpus carry an empty `info`.
  const usage = isPlainObject(info.total_token_usage) ? info.total_token_usage : undefined;
  if (usage === undefined) return events;

  const totals = readTotals(usage);
  if (totals === null) return events;

  const prev = state.prevTokens ?? ZERO_TOTALS;
  const dInput = totals.input - prev.input;
  const dCached = totals.cachedInput - prev.cachedInput;
  const dOutput = totals.output - prev.output;

  // Resync the walk to the source's own series even when we refuse the delta, so one
  // anomalous reading cannot poison every reading after it. (A non-advancing cursor
  // would compute the NEXT delta against a stale base and compound the error.)
  state.prevTokens = totals;

  // A negative component means the source contradicted its own monotonicity, and a
  // negative de-included input (cache read growing faster than input) means the cache
  // read stopped being a subset of the input. Neither has ever been observed in 6,388
  // real turns. If either happens, this turn contributes nothing: an undercount is a
  // measurement error, a negative token count is a fabrication.
  const dInputExclusive = dInput - dCached;
  if (dInput < 0 || dCached < 0 || dOutput < 0 || dInputExclusive < 0) return events;
  if (dInputExclusive === 0 && dCached === 0 && dOutput === 0) return events;

  // No turn_context yet means no honest model to attribute these tokens to. Never seen
  // (0 of 6,388 turns), and if it happens we drop the tokens rather than invent a model
  // or invent an "unknown" one that would then need a price.
  const model = state.activeModel;
  if (model === null) return events;

  const acc = countsOf(state.tokensByModel, model) ?? {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
  };
  acc.inputTokens += dInputExclusive;
  acc.cacheReadTokens += dCached;
  acc.outputTokens += dOutput;
  state.tokensByModel[model] = acc;

  // The snapshot is the WHOLE running total, every model, re-emitted. Sorted so the
  // same state always serializes to the same payload (a stable event body for a stable
  // event id). A model that has consumed nothing is absent, never a zero row.
  const models = Object.keys(state.tokensByModel)
    .sort()
    .map((m) => ({ model: m, ...state.tokensByModel[m]!, cacheWriteTokens: 0 }))
    .filter((m) => m.inputTokens > 0 || m.outputTokens > 0 || m.cacheReadTokens > 0);
  if (models.length === 0) return events;

  return [
    ...events,
    {
      kind: "session.tokens",
      eventId: codexRolloutEventId(sessionId, fileBasename, byteOffset),
      sessionId,
      at,
      models,
    },
  ];
}

/**
 * The first session_meta names the file's session; later ones are duplicates
 * (window/resume re-emissions of the SAME id) and are normally dropped. A meta
 * whose id differs from the recorded one would mean the one-file-one-session
 * invariant broke upstream — the file keeps its FIRST identity and the new
 * rows stay attributed to it (deterministic either way; the drift shows up in
 * the next corpus survey, not as a mis-keyed event).
 *
 * START RE-EMISSION (review finding, the lost-start crash window): this
 * function no longer flips `startEmitted` — the TAILER sets it only after the
 * session.start is DURABLY appended. If a prior tick recorded the identity but
 * the append failed (state persisted, cursor not advanced), the re-read meta
 * arrives here with `sessionId` already set and `startEmitted` still false:
 * rebuild the start anchored on the PERSISTED `startOffset`, so the retry
 * carries the exact same event id as the lost attempt.
 */
function* handleSessionMeta(
  payload: Record<string, unknown>,
  at: string,
  byteOffset: number,
  fileBasename: string,
  state: CodexFileState,
  stop: AbortSignal | undefined,
): GitSteps<SessionEvent[] | null> {
  const sessionId = str(payload.id);
  const cwd = str(payload.cwd);

  if (state.sessionId !== null) {
    // Duplicate meta. Normally silence — unless the start itself is still owed
    // (append failed after the identity was recorded): re-emit it, anchored on
    // the ORIGINAL meta's offset so the id is identical to the lost attempt.
    if (state.startEmitted || state.sessionId !== sessionId || state.startOffset === null) {
      return [];
    }
    const folder = yield* folderAtStart(cwd ?? "", at, state, { sessionId: state.sessionId, branch: false }, stop);
    if (folder === null) return null;
    return [buildSessionStart(payload, at, state.startOffset, fileBasename, state.sessionId, folder)];
  }

  if (sessionId === undefined || cwd === undefined) {
    // Cannot attribute a session or a repo — nothing this file emits later
    // could be honest, so mark it skipped rather than half-capture it.
    state.skip = true;
    return [];
  }

  // Machine-initiated threads are skipped, deterministically (ADR-T7), and they
  // are recognised by their FORK FIELDS, not by the free-form `thread_source`
  // label. A fork COPIES parent history, and tailing it re-emits that history
  // under a new session id, a cross-session double count the event-id PK cannot
  // collapse; a subagent's work folds into its parent. Over the 367-rollout local
  // corpus of 2026-09-29, every thread of either kind carries `parent_thread_id`
  // and a `source.subagent` object (200 also carry `forked_from_id`), whatever
  // its thread_source says ("subagent", "guardian_review"). Labels WITHOUT those
  // fields ("chatgpt_handoff", "agent_created_thread", an orchestrator's own tag
  // such as "halcyonic") start from an empty history and are real work, so they
  // count. `thread_source: "subagent"` still skips on its own, as a belt.
  const source = payload.source;
  const lineage = extractCodexSessionLineage(payload);
  if (lineage.parentSessionId !== undefined) {
    state.parentSessionId = lineage.parentSessionId;
  }
  if (lineage.rootSessionId !== undefined) {
    state.rootSessionId = lineage.rootSessionId;
  }
  if (lineage.depth !== undefined) {
    state.depth = lineage.depth;
  }
  const isMachineThread =
    payload.thread_source === "subagent" ||
    str(payload.forked_from_id) !== undefined ||
    str(payload.parent_thread_id) !== undefined ||
    (isPlainObject(source) && "subagent" in source);

  state.sessionId = sessionId;
  state.startOffset = byteOffset;
  state.cwd = cwd;
  if (isMachineThread) {
    state.skip = true;
    return [];
  }

  // cwd is consumed LOCALLY: salted repoId + basename label, and registering
  // the repo so the daemon's momentum sweep covers it (git momentum is
  // tool-independent, so the Codex repo gets it for free). The path never ships.
  const folder = yield* folderAtStart(cwd, at, state, { sessionId, branch: false }, stop);
  if (folder === null) return null;
  keepStart(state, folder);

  // A below-floor version captures FINE, minus the two measurements this adapter no longer
  // reads for it (CODEX_MIN_SUPPORTED_CLI_VERSION), and the resulting events look exactly
  // like a modern session's with those fields absent. The daemon log is the only place a
  // degraded capture can announce itself, so it does — once, here, on the FIRST meta of the
  // file. The duplicate-meta branch above returns before reaching this line, so a resumed
  // or re-emitted meta cannot repeat it, and the warning changes nothing: no event is
  // added, dropped, re-shaped, or re-keyed by it.
  if (isBelowSupportedFloor(payload.cli_version)) {
    console.warn(
      `[seorak] codex ${sanitizeVersion(payload.cli_version)} is below the supported rollout floor ${CODEX_MIN_SUPPORTED_CLI_VERSION}. This session captures with no shell error stamp and no quota window; sessions, prompts, tool calls, and tokens are unaffected.`,
    );
  }

  return [buildSessionStart(payload, at, byteOffset, fileBasename, sessionId, folder)];
}

/** Build the session.start (shared by first emission and the owed-start retry).
 *  Anchored on the FIRST meta's byte offset — persisted as `startOffset` — so a
 *  re-tail or retry from any point re-derives this exact id. */
function buildSessionStart(
  payload: Record<string, unknown>,
  at: string,
  startOffset: number,
  fileBasename: string,
  sessionId: string,
  { repo, githubRepository }: SessionFolder,
): SessionStartEvent {
  // Work-type from the branch RECORDED IN THE META (Codex wrote it at session
  // start — honest even when the tail runs hours later and the repo has moved
  // on). Classified to the closed enum; the branch string is discarded. Same
  // momentum gate as the Claude builder.
  const branch = momentumEnabled()
    ? str(isPlainObject(payload.git) ? payload.git.branch : undefined)
    : undefined;
  const branchWorkType = branch ? classifyBranchWorkType(branch) : undefined;

  return {
    kind: "session.start",
    eventId: codexRolloutEventId(sessionId, fileBasename, startOffset),
    sessionId,
    at,
    ...repo,
    agent: AGENT,
    // The tool's own word (session_meta.cli_version), e.g. "0.142.5", pinned to
    // a version SHAPE — the per-version capability future keys on this. Never
    // an env guess, never free text.
    agentVersion: sanitizeVersion(payload.cli_version),
    capabilities: codexCapabilities(payload.cli_version),
    ...(branchWorkType !== undefined ? { branchWorkType } : {}),
    ...(githubRepository !== null ? { githubRepository } : {}),
  };
}

function deriveChangeLineCounts(change: unknown): EditLineCounts | undefined {
  if (!isPlainObject(change)) return undefined;
  const diff = str(change.unified_diff);
  const content = str(change.content);
  if (change.type === "update" && diff !== undefined) {
    return unifiedDiffLineCounts(diff);
  }
  if (change.type === "add" && content !== undefined) {
    return { added: lineCount(content), removed: 0 };
  }
  if (change.type === "delete" && content !== undefined) {
    return { added: 0, removed: lineCount(content) };
  }
  return undefined;
}

function resolveCodexFilePath(rawPath: string, cwd: string | undefined): string {
  if (rawPath.length === 0) return rawPath;
  if (isAbsolute(rawPath)) return normalize(rawPath);
  if (cwd && isAbsolute(cwd)) return normalize(resolve(cwd, rawPath));
  return rawPath;
}

function holdRequestedCheck(rawArgs: unknown): HeldCheck | undefined {
  let parsed: Record<string, unknown> | undefined;
  if (isPlainObject(rawArgs)) {
    parsed = rawArgs;
  } else if (typeof rawArgs === "string" && rawArgs.trim().startsWith("{")) {
    try {
      const obj: unknown = JSON.parse(rawArgs);
      if (isPlainObject(obj)) parsed = obj;
    } catch {
      return undefined;
    }
  }
  if (!parsed) return undefined;
  let commandText: string | undefined;
  if (typeof parsed.cmd === "string") {
    commandText = parsed.cmd;
  } else if (typeof parsed.command === "string") {
    commandText = parsed.command;
  } else if (Array.isArray(parsed.command)) {
    commandText = quotedLine(parsed.command);
  }
  if (!commandText) return undefined;
  const ownShell = typeof parsed.shell === "string" && /(?:^|\/)(?:da)?sh$/.test(parsed.shell);
  return holdCheck(ownShell ? quotedLine([parsed.shell, "-c", commandText]) : commandText);
}

/** An argument list as a line. Quoted, so that `["bash", "-lc", "npm test"]` stays one script. */
function quotedLine(parts: readonly unknown[]): string {
  return parts
    .filter((part): part is string => typeof part === "string")
    .map((part) => `'${part.replaceAll("'", "'\\''")}'`)
    .join(" ");
}

/**
 * The end of an item, which CLI 0.148.0 and newer write in place of `user_message`,
 * `patch_apply_end` and `context_compacted`. An older thread that a newer CLI goes on
 * with keeps the older rows, so both are read; no version was seen to write both.
 */
function handleItemCompleted(
  payload: Record<string, unknown>,
  item: Record<string, unknown>,
  at: string,
  byteOffset: number,
  fileBasename: string,
  state: CodexFileState,
): SessionEvent[] {
  const sessionId = state.sessionId;
  if (sessionId === null) return [];
  switch (item.type) {
    case "UserMessage":
      return [promptEvent(sessionId, fileBasename, byteOffset, at)];
    case "ContextCompaction":
      return [compactEvent(sessionId, fileBasename, byteOffset, at)];
    case "FileChange":
      return handlePatchApplyEnd(
        { call_id: item.id, success: item.status === "completed", changes: item.changes },
        at,
        byteOffset,
        fileBasename,
        sessionId,
        state,
      );
    case "CommandExecution":
      return handleCommandEnd(payload, item, at, byteOffset, fileBasename, state);
    default:
      noteUnknownItem(state, item.type);
      return [];
  }
}

/** Kinds of items that end without an event. Those with a call have rows of their own. */
const ITEMS_WITHOUT_EVENT: ReadonlySet<string> = new Set([
  "AgentMessage",
  "CollabAgentToolCall",
  "DynamicToolCall",
  "EnteredReviewMode",
  "ExitedReviewMode",
  "Extension",
  "FunctionCallOutput",
  "HookPrompt",
  "ImageGeneration",
  "ImageView",
  "McpToolCall",
  "Plan",
  "Reasoning",
  "SubAgentActivity",
  "WebSearch",
]);

const MAX_UNKNOWN_KINDS = 16;

/** Count a kind of item that a newer Codex brought, for `seorak status` to name it. Only a
 *  plain word is kept, because the name comes from the transcript. */
function noteUnknownItem(state: CodexFileState, type: unknown): void {
  if (typeof type === "string" && ITEMS_WITHOUT_EVENT.has(type)) return;
  const kind = typeof type === "string" && /^[A-Za-z]{1,40}$/.test(type) ? type : "unnamed";
  const counts = (state.unknownItems ??= {});
  const rows = Object.hasOwn(counts, kind) ? counts[kind]! : 0;
  if (rows > 0 || Object.keys(counts).length < MAX_UNKNOWN_KINDS) counts[kind] = rows + 1;
}

/** A command that a script of code mode ran has no request or result row of its own. */
const SCRIPT_COMMAND_ID = /^exec-/;

/** When a command of a script began. Its end row is the only one it has. */
function scriptCommandAt(payload: Record<string, unknown>, endedAt: string): string {
  const startedAt = isoInstant(num(payload.started_at_ms) ?? Number.NaN);
  return startedAt !== null && Date.parse(startedAt) <= Date.parse(endedAt) ? startedAt : endedAt;
}

/** The times under which the events that hold this row's offset in their id can be stored. */
export function codexRowTimes(row: Record<string, unknown>): string[] {
  const at = str(row.timestamp);
  if (at === undefined || isoInstant(Date.parse(at)) === null) return [];
  return isPlainObject(row.payload) ? [at, scriptCommandAt(row.payload, at)] : [at];
}

/**
 * The end of a command, with the exit code. It gives a held call its result. A command of
 * a script is a call of its own. Any other id was emitted when its result row came.
 */
function handleCommandEnd(
  payload: Record<string, unknown>,
  item: Record<string, unknown>,
  at: string,
  byteOffset: number,
  fileBasename: string,
  state: CodexFileState,
): SessionEvent[] {
  const sessionId = state.sessionId;
  const id = str(item.id);
  if (sessionId === null || id === undefined) return [];
  const pending = state.pendingCalls[id];
  const durationMs = itemDurationMs(item.duration);

  if (pending !== undefined) {
    // Without an exit code the command never started. Its result row says so.
    if (typeof item.exit_code !== "number") return [];
    delete state.pendingCalls[id];
    return [
      emitShellCall(state, fileBasename, pending, {
        exitCode: commandExitCode(item.exit_code, pending.yielded === true),
        durationMs,
      }),
    ];
  }
  if (!SCRIPT_COMMAND_ID.test(id)) return [];
  noteScriptWork(state);

  const check = holdFinishedCheck(item.command);
  return [
    emitShellCall(
      state,
      fileBasename,
      {
        offset: byteOffset,
        at: scriptCommandAt(payload, at),
        toolName: "Shell",
        ...(check !== undefined ? { check } : {}),
      },
      { exitCode: commandExitCode(item.exit_code, true), durationMs },
    ),
  ];
}

/** No row names the script that a command belongs to, so each one that runs counts. */
function noteScriptWork(state: CodexFileState): void {
  for (const pending of Object.values(state.pendingCalls)) {
    if (pending.script === true) pending.reported = true;
  }
}

const SIGKILL_EXIT_CODE = 137;

/**
 * The exit code of a finished command, or null when it says nothing about the command:
 * Codex writes -1 for one it interrupted, and kills one that is still in the background
 * when the program ends.
 */
function commandExitCode(raw: unknown, mayBeBackground: boolean): number | null {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) return null;
  return mayBeBackground && raw === SIGKILL_EXIT_CODE ? null : raw;
}

function itemDurationMs(raw: unknown): number | undefined {
  if (!isPlainObject(raw)) return undefined;
  const secs = num(raw.secs);
  const nanos = num(raw.nanos);
  if (secs === undefined || nanos === undefined) return undefined;
  const ms = Math.round(secs * 1000 + nanos / 1e6);
  return ms >= 0 && ms <= 86_400_000 ? ms : undefined;
}

/** `["/bin/bash", "-lc", "npm test"]`: the last part is the command when a shell runs it. */
function holdFinishedCheck(command: unknown): HeldCheck | undefined {
  if (!Array.isArray(command)) return undefined;
  const parts = command.filter((part): part is string => typeof part === "string");
  // Another `sh` may read the line in its own way, which only the whole command tells.
  const viaShell =
    parts.length === 3 && /(?:^|[/\\])(?:ba|z)sh(?:\.exe)?$/.test(parts[0]!) && /^-l?c$/.test(parts[1]!);
  return holdCheck(viaShell ? parts[2]! : quotedLine(parts));
}

function promptEvent(
  sessionId: string,
  fileBasename: string,
  byteOffset: number,
  at: string,
): SessionPromptEvent {
  return {
    kind: "session.prompt",
    eventId: codexRolloutEventId(sessionId, fileBasename, byteOffset),
    sessionId,
    at,
  };
}

function compactEvent(
  sessionId: string,
  fileBasename: string,
  byteOffset: number,
  at: string,
): SessionCompactEvent {
  return {
    kind: "session.compact",
    eventId: codexRolloutEventId(sessionId, fileBasename, byteOffset),
    sessionId,
    at,
    trigger: "auto",
  };
}

/**
 * patch_apply_end → per-file `ApplyPatch` `tool.call` events when multiple files
 * are modified (`codexEventId` with `patch:${i}`), and a single `ApplyPatch`
 * anchored on `codexRolloutEventId` when 0 or 1 file is modified. This preserves
 * 100% of single-file coordinates while giving multi-file Codex patches full
 * salted `fileId` attribution for `ledger.ts` line survival and collision tracking.
 */
function handlePatchApplyEnd(
  payload: Record<string, unknown>,
  at: string,
  byteOffset: number,
  fileBasename: string,
  sessionId: string,
  state: CodexFileState,
): SessionEvent[] {
  const callId = str(payload.call_id);
  if (callId !== undefined) {
    const stored = state.pendingCalls[callId]?.released === true;
    delete state.pendingCalls[callId];
    if (stored) return [];
    if (SCRIPT_COMMAND_ID.test(callId)) noteScriptWork(state);
  }
  if (payload.success !== true) {
    const refused = bareToolCall(sessionId, fileBasename, byteOffset, at, "ApplyPatch");
    refused.errored = true;
    return [countCall(state, refused)];
  }
  // A patch that changed no file is a call, but no edit for the receipt to count.
  if (!isPlainObject(payload.changes)) {
    return [bareToolCall(sessionId, fileBasename, byteOffset, at, "ApplyPatch")];
  }

  const settings = captureSettings();
  const sortedPaths = Object.keys(payload.changes).sort();
  if (sortedPaths.length === 0) {
    return [bareToolCall(sessionId, fileBasename, byteOffset, at, "ApplyPatch")];
  }

  const events: SessionEvent[] = [];
  const isMultiFile = sortedPaths.length > 1;

  for (let i = 0; i < sortedPaths.length; i++) {
    const filePath = sortedPaths[i]!;
    const resolvedPath = resolveCodexFilePath(filePath, state.cwd);
    const change = payload.changes[filePath];
    const call: ToolCallEvent = isMultiFile
      ? {
          kind: "tool.call",
          eventId: codexEventId(sessionId, `${fileBasename}:${byteOffset}:patch:${i}`),
          sessionId,
          at,
          toolName: "ApplyPatch",
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
        }
      : bareToolCall(sessionId, fileBasename, byteOffset, at, "ApplyPatch");
    call.errored = false;

    if (settings.lineCounts) {
      const counts = deriveChangeLineCounts(change);
      if (counts !== undefined) {
        call.linesAdded = counts.added;
        call.linesRemoved = counts.removed;
      }
    }

    if (settings.fileSignals && resolvedPath.length > 0) {
      const identity = fileIdentityForPath(resolvedPath, settings.fileLabels);
      call.fileId = identity.fileId;
      call.dirId = identity.dirId;
      if (identity.fileCategory !== undefined) call.fileCategory = identity.fileCategory;
      if (identity.fileLanguage !== undefined) call.fileLanguage = identity.fileLanguage;
      if (identity.fileLabel !== undefined) call.fileLabel = identity.fileLabel;
      if (identity.dirLabel !== undefined) call.dirLabel = identity.dirLabel;
    }

    events.push(countCall(state, call));
  }

  return events;
}

/**
 * A tool call, seen but NOT emitted (ADR-C13). It is held until its result row arrives,
 * because the result is the only row that knows whether the call failed and an append-only
 * log has no UPDATE: re-emitting the call later with `errored` added is a silent no-op on
 * the worker's `event_id` PK (`INSERT OR IGNORE` keeps the unstamped row, with no error and
 * no warning) AND a double count in KV, whose reducer does not dedupe by event id.
 *
 * Returns any call EVICTED to make room, emitted unstamped.
 */
function holdCall(
  state: CodexFileState,
  rawCallId: unknown,
  fileBasename: string,
  call: CodexPendingCall,
): SessionEvent[] {
  const sessionId = state.sessionId;
  if (sessionId === null) return [];

  const callId = str(rawCallId);
  if (callId === undefined) return [];

  const evicted = evictOldestIfFull(state, fileBasename);
  state.pendingCalls[callId] = { ...call, key: fileBasename };
  return evicted;
}

/**
 * The result row. This is where a Codex tool.call is finally emitted, carrying `errored`
 * when its header gave us an exit code to carry.
 */
function releaseCall(
  state: CodexFileState,
  payload: Record<string, unknown>,
  fileBasename: string,
): SessionEvent[] {
  const sessionId = state.sessionId;
  if (sessionId === null) return [];

  const callId = str(payload.call_id);
  if (callId === undefined) return [];

  const pending = state.pendingCalls[callId];
  if (pending === undefined) return [];
  if (pending.toolName === "Shell" && state.itemRows && stillRunning(payload.output)) {
    pending.yielded = true;
    return [];
  }
  delete state.pendingCalls[callId];

  if (pending.toolName === "Shell") {
    return [
      emitShellCall(state, fileBasename, pending, {
        exitCode: shellExitCode(payload.output),
        // For a command that goes on, the time is how long Codex waited for it.
        durationMs: stillRunning(payload.output) ? undefined : shellWallTimeMs(payload.output),
      }),
    ];
  }
  if (pending.toolName !== "ApplyPatch" || pending.released === true) {
    return emitWithoutResult(state, fileBasename, pending);
  }
  const call = heldToolCall(sessionId, fileBasename, pending);
  const errored = patchErrored(payload.output);
  if (errored !== undefined) call.errored = errored;
  return [countCall(state, call)];
}

function heldToolCall(
  sessionId: string,
  fileBasename: string,
  held: CodexPendingCall,
): ToolCallEvent {
  return bareToolCall(sessionId, held.key ?? fileBasename, held.offset, held.at, held.toolName);
}

/** Emit a shell command with what is known of its end. No exit code leaves the result open. */
function emitShellCall(
  state: CodexFileState,
  fileBasename: string,
  held: CodexPendingCall,
  end: { exitCode: number | null; durationMs: number | undefined },
): ToolCallEvent {
  const call = heldToolCall(state.sessionId!, fileBasename, held);
  if (end.durationMs !== undefined) call.durationMs = end.durationMs;
  const check = heldCheckResult(held.check, end.exitCode ?? "unknown");
  Object.assign(
    call,
    callResultFields(check, end.exitCode === null ? undefined : end.exitCode !== 0),
  );
  if (held.givenUpKind === undefined) return countCall(state, call);
  if (check?.kind === undefined || state.receipt === null) return call;
  // One that could also have been no check was not counted when it was given up on.
  if (held.check?.unknown?.kind === undefined) {
    addCallToReceipt(state.receipt, { toolName: call.toolName, verificationKind: check.kind });
  }
  // A failure is open however late it is known. A late pass says nothing about the edits
  // that no longer wait for it.
  if (check.passed === false && held.overtaken !== true) {
    state.receipt.lastOutcomes[check.kind] = false;
  }
  return call;
}

/**
 * Whether a patch without an end row was refused. `Exit code: 0` opens the result of an
 * applied one, and of no other. One that was interrupted may have been applied.
 */
function patchErrored(output: unknown): boolean | undefined {
  if (typeof output !== "string" || /^aborted\b/i.test(output)) return undefined;
  return !/^Exit code: 0(?:\n|$)/.test(output);
}

/**
 * Emit every held call that can get no result any more, without one: the next turn began,
 * or the program ended a day ago. A call is held for its result, never lost for want of it.
 */
export function releaseAbandonedCalls(
  state: CodexFileState,
  fileBasename: string,
  programMayRun = false,
): SessionEvent[] {
  const held = Object.entries(state.pendingCalls).sort(([, a], [, b]) => a.offset - b.offset);
  state.pendingCalls = {};
  return held.flatMap(([callId, call]) => {
    if (programMayRun && call.toolName === "ApplyPatch") {
      state.pendingCalls[callId] = { ...call, released: true };
    }
    return emitWithoutResult(state, fileBasename, call);
  });
}

/** Whether a held call still has to be stored. */
export function isUnstored(held: CodexPendingCall): boolean {
  return held.reported !== true && held.released !== true;
}

function emitWithoutResult(
  state: CodexFileState,
  fileBasename: string,
  held: CodexPendingCall,
): ToolCallEvent[] {
  if (!isUnstored(held)) return [];
  if (held.toolName === "Shell") {
    return [emitShellCall(state, fileBasename, held, { exitCode: null, durationMs: undefined })];
  }
  return [countCall(state, heldToolCall(state.sessionId!, fileBasename, held))];
}

export function buildCodexSessionIntegrity(
  sessionId: string,
  fileKey: string,
  offset: number,
  at: string,
  state: CodexFileState,
  repo: SessionRepo,
): SessionIntegrityEvent | null {
  if (state.receipt === null) return null;
  // A call that is still held was made. Its patch may have been applied.
  const settled = structuredClone(state);
  releaseAbandonedCalls(settled, fileKey);
  countWaiting(settled);
  const receipt = settled.receipt!;
  return {
    kind: "session.integrity",
    eventId: codexEventId(sessionId, `${fileKey}:integrity:${offset}`),
    sessionId,
    at,
    ...repo,
    receipt: receiptFromState(receipt),
  };
}

/**
 * Make room in the pending map by emitting the OLDEST held call, unstamped.
 *
 * This is the safety valve, and its whole job is to make the worst case a DEGRADED call
 * rather than a MISSING one: a call whose result row never arrives (a SIGKILL between the
 * two rows) would otherwise sit in the persisted state forever and never be emitted at all.
 * Measured: 0 of 9,315 calls in the corpus failed to get a result, so this should never
 * fire; it exists because "should never" is not "cannot".
 *
 * Oldest is by BYTE OFFSET, not by map insertion order, so the choice survives a state
 * round-trip through JSON and stays deterministic under a re-tail.
 */
function evictOldestIfFull(state: CodexFileState, fileBasename: string): SessionEvent[] {
  const entries = Object.entries(state.pendingCalls);
  if (entries.length < MAX_PENDING_CALLS) return [];

  let oldestId = entries[0]![0];
  let oldest = entries[0]![1];
  for (const [id, call] of entries) {
    if (call.offset < oldest.offset) {
      oldestId = id;
      oldest = call;
    }
  }
  delete state.pendingCalls[oldestId];
  return emitWithoutResult(state, fileBasename, oldest);
}

/** Calls held behind a running check before it is given up on. */
export const MAX_WAITING_CALLS = 256;

/**
 * Count a call toward the session's receipt and hand it back to be emitted.
 *
 * A call is emitted when it ends but dated when it began, so an edit made while a test
 * runs is emitted first. The test did not see that edit, so the edit waits here for the
 * test's result and is counted after it.
 */
function countCall(state: CodexFileState, call: ToolCallEvent): ToolCallEvent {
  if (state.receipt === null) return call;
  const counted: CodexWaitingCall = {
    at: call.at,
    toolName: call.toolName,
    ...(call.errored !== undefined ? { errored: call.errored } : {}),
    ...(call.fileId !== undefined ? { fileId: call.fileId } : {}),
    ...(call.verificationKind !== undefined ? { verificationKind: call.verificationKind } : {}),
    ...(call.alsoPassedKinds !== undefined ? { alsoPassedKinds: call.alsoPassedKinds } : {}),
  };
  if (!countsTowardReceipt(counted)) return call;
  state.waitingCalls.push(counted);
  countWaiting(state);
  return call;
}

/** Count the waiting calls that no running check keeps back. */
function countWaiting(state: CodexFileState): void {
  const { receipt, waitingCalls } = state;
  if (receipt === null) return;
  let running = oldestRunningCheck(state);
  if (running !== undefined && waitingCalls.length > MAX_WAITING_CALLS) {
    // No more calls can be held for it, so a check counts with an unknown outcome.
    const { check } = running;
    const unknownKind = check?.unknown?.kind;
    if (unknownKind !== undefined) {
      waitingCalls.push({ at: running.at, toolName: "Shell", verificationKind: unknownKind });
    }
    const kind = check?.failed?.kind ?? unknownKind ?? check?.zero?.kind;
    if (kind !== undefined) running.givenUpKind = kind;
    delete running.script;
    running = oldestRunningCheck(state);
  }
  waitingCalls.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const until = running === undefined ? Infinity : Date.parse(running.at);
  while (waitingCalls.length > 0 && Date.parse(waitingCalls[0]!.at) <= until) {
    const next = waitingCalls.shift()!;
    if (classifyEditToolName(next.toolName) && next.errored !== true) {
      state.lastEditAt = next.at;
    } else if (
      (next.errored === false || next.alsoPassedKinds !== undefined) &&
      state.lastEditAt !== undefined &&
      Date.parse(next.at) < Date.parse(state.lastEditAt)
    ) {
      // A check that began before an edit that is counted already cannot vouch for it.
      delete next.errored;
      delete next.alsoPassedKinds;
    }
    addCallToReceipt(receipt, next);
    if (next.verificationKind !== undefined && next.errored !== undefined) {
      overtakeGivenUp(state, next.verificationKind);
    }
    for (const kind of next.alsoPassedKinds ?? []) overtakeGivenUp(state, kind);
  }
}

/** A newer check of the same kind has a result, so an older one can no longer change it. */
function overtakeGivenUp(state: CodexFileState, kind: VerificationCheckKind): void {
  for (const pending of Object.values(state.pendingCalls)) {
    if (pending.givenUpKind === kind) pending.overtaken = true;
  }
}

/** The oldest call that runs a check, or a script that may run one. */
function oldestRunningCheck(state: CodexFileState): CodexPendingCall | undefined {
  let oldest: CodexPendingCall | undefined;
  for (const pending of Object.values(state.pendingCalls)) {
    const { zero, failed, unknown } = pending.check ?? {};
    // One that only leaves a check without a result does not count, whatever its end.
    const mayCheck =
      (zero?.kind ?? failed?.kind ?? unknown?.kind) !== undefined && pending.givenUpKind === undefined;
    if (!mayCheck && pending.script !== true) continue;
    if (oldest === undefined || Date.parse(pending.at) < Date.parse(oldest.at)) oldest = pending;
  }
  return oldest;
}

/**
 * The minimal honest Codex tool.call. Token/cost fields are the schema-required
 * zeros a KV-legacy row also carries. What keeps them honest is the cost scope,
 * not the registry: Codex declares `costScope: 'session'`, so `pricesPerCall`
 * refuses these rows in every per-call dollar aggregate and the real money rides
 * the `session.tokens` carrier (ADR-C12).
 *
 * `errored` is ABSENT here and added only where a row tells how the call ended: an exit
 * code, or whether a patch was applied. Absent is not "false": the worker's rate keys on PRESENCE (`errorRateFromRows`),
 * so a call with no observable result lands in NEITHER leg and can never pull the rate
 * toward a fabricated 0%.
 */
function bareToolCall(
  sessionId: string,
  fileBasename: string,
  byteOffset: number,
  at: string,
  toolName: CodexToolName,
): ToolCallEvent {
  return {
    kind: "tool.call",
    eventId: codexRolloutEventId(sessionId, fileBasename, byteOffset),
    sessionId,
    at,
    toolName,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  };
}
