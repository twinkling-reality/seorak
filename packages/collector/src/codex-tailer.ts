/**
 * codex-tailer.ts — the daemon-hosted tail loop over Codex rollout files
 * (capability contract: docs/specs/multi-tool.md).
 *
 * Each tick: discover `rollout-*.jsonl` under the Codex sessions root, read
 * every file's NEW complete lines from its persisted byte cursor, hand each
 * line to the adapter (adapters/codex.ts), append the resulting events
 * DURABLY, and only then advance + persist the cursor — the survival.ts
 * append-then-prune contract. A crash anywhere re-reads at worst one file's
 * batch, and the deterministic event ids collapse the re-emit on the worker's
 * `event_id` PK, so a re-tail is a no-op, never a double count.
 *
 * ACTIVATION CUTOFF (ADR-T3): the first tick ever persists `activatedAt`; a
 * file first discovered with mtime older than that is marked done (cursor at
 * EOF, skip) and never emits. Without this, the first run would flood ~100
 * long-dead sessions into the live reducer and the intervention cron would
 * push `went_cold` for work that ended weeks ago — fabricated attention.
 * The cutoff is a capture boundary, not an id input: every emitted id stays a
 * pure file-coordinate function, so the boundary can never cause a duplicate.
 * (Consequence, accepted: a pre-activation thread RESUMED later grows a
 * skipped file and stays uncaptured — an undercount, the honest direction.)
 *
 * BOUNDED BY CONSTRUCTION: at most MAX_ROWS_PER_TICK rows per file per tick
 * (a 45MB live-file backlog drains across ticks instead of producing one
 * mega-batch), reads happen in a bounded window that grows only when a single
 * line exceeds it, and the whole loop is a no-op when the Codex root does not
 * exist. Kill switch: SEORAK_CODEX=0 (checked by the daemon INSIDE the tick,
 * so the future capture-settings toggle slots in without a restart).
 *
 * PRIVACY: this module never inspects payloads — parsing and scrubbing live in
 * the adapter's total drop-by-default table; appendEvent's allowlist tripwire
 * is the runtime backstop. The state file holds absolute rollout paths as keys
 * and stays under ~/.seorak (local only, honors SEORAK_DIR).
 */
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, normalize, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  ABANDONED_THRESHOLD_MS,
  type GitContext,
  type SessionEvent,
} from "@seorak/types";
import {
  buildCodexSessionIntegrity,
  codexRowTimes,
  initialCodexFileState,
  parseRolloutLine,
  rolloutLineSteps,
  isUnstored,
  releaseAbandonedCalls,
  type CodexFileState,
  type CodexModelTokens,
  type CodexPendingCall,
  type CodexWaitingCall,
  type CodexTokenTotals,
} from "./adapters/codex.ts";
import { addReading, EndsOfTick, endsAQuarter, repoAtEnd } from "./adapters/passive.ts";
import { wireModelId } from "./adapters/types.ts";
import {
  canonicalizeConfigDir,
  registeredCodexSessionRoots,
} from "./accounts-registry.ts";
import { appendEvents, checkEmittable } from "./append.ts";
import {
  capturedSessions,
  forgetCapturedSessions,
  rowsWrittenOver,
  StoredEvents,
  storedEventIds,
  wentOnSince,
  type RowIds,
} from "./captured-sessions.ts";
import { codexEventId, codexRolloutEventId } from "./codex-event-id.ts";
import { isCheckKind, readHeldCheck, readOtherKinds } from "./command-line/held-check.ts";
import { EmitAllowlistError } from "./emit.ts";
import { positiveIntOr } from "./env-numbers.ts";
import { countsTowardReceipt, readTailedReceipt } from "./integrity/receipt.ts";
import { awaitSteps } from "./git.ts";
import { finiteNonNeg, isPlainObject } from "./json-guards.ts";
import { readLiveMachineFullState } from "./machine-hardware.ts";
import { codexTailStatePath, collectorDir } from "./paths.ts";
import {
  READ_WINDOW_CAP_BYTES,
  addFollower,
  countsByWireModel,
  HELD_CALL_LIMIT_MS,
  areCounts,
  isDate,
  isLiveRow,
  isTextOrNull,
  isWholeEntry,
  carriedOver,
  isLocked,
  isOlderCopy,
  passLongRow,
  longerOne,
  lateReceiptAt,
  isUnread,
  keepsPlace,
  markOf,
  passOver,
  readFileCursor,
  readTailState,
  rollBack,
  startOverWhenCut,
  type FileCursor,
} from "./tail-state.ts";

/** Rows handed to the adapter per file per tick — the backlog drain rate. */
const MAX_ROWS_PER_TICK = positiveIntOr(process.env.SEORAK_CODEX_MAX_ROWS_PER_TICK, 500);

/** A file whose last write landed within this window BEFORE activation is
 *  treated as live, not historical: the canonical first run starts the daemon
 *  while a Codex session is generating, and that file's mtime necessarily
 *  predates the just-minted activation by seconds (review finding — ADR-T3's
 *  "modified after activation" branch was unreachable for pre-existing files).
 *  30 minutes mirrors the worker reaper's idle window: one constant meaning
 *  "still plausibly a live session". */
const LIVE_GRACE_MS = 30 * 60 * 1000;
/** Initial read window; doubles (up to the cap) only when a single rollout
 *  line is longer than the window (observed rows average ~1KB; image-bearing
 *  rows can reach MBs). */
const READ_WINDOW_BYTES = 4 * 1024 * 1024;

/** Rollouts whose stuck cursor is logged. The condition recurs on every tick, so it logs
 *  once, and again only after the file was read on. In-memory: a daemon restart logs it
 *  once more. Pruned with the file's state. */
const stuckLogged = new Set<string>();

/**
 * The extra-roots setting: more Codex sessions roots to tail BESIDE the primary
 * one, never instead of it. A launcher that runs Codex under a `CODEX_HOME` of
 * its own writes rollouts outside `~/.codex/sessions` (ADR 007 section 4), and
 * this is how the owner points the daemon at them.
 *
 * Additive on purpose. A replacement list would make leaving out the developer's
 * own root a silent capture loss, and would make the value a launcher recommends
 * depend on whether this owner ever moved `SEORAK_CODEX_DIR`.
 */
export const CODEX_EXTRA_DIRS_ENV = "SEORAK_CODEX_EXTRA_DIRS";

/** The one wildcard: a path SEGMENT that is exactly `*` matches every
 *  directory at that level whose name does not start with a dot. That is the
 *  "directory of homes" shape, a `*` segment between the homes directory and
 *  each home's `sessions`, and nothing more: no
 *  partial-segment globs, no `**`, no `?` or brackets, so an entry can never
 *  reach further than its owner can read off it. */
const ROOT_WILDCARD = "*";
const GLOB_CHARS = /[*?[\]{}]/;

export interface CodexExtraDirs {
  /** Accepted entries, normalized, de-duplicated, in the order given. */
  entries: string[];
  /** Entries refused as given: relative, or a glob other than a whole `*`
   *  segment. Never silently dropped: `seorak setup` refuses them and the
   *  daemon logs them. */
  rejected: string[];
}

/** Parse the colon-separated extra-roots list. PURE. Empty items (a leading,
 *  trailing, or doubled colon) are ignored, like an empty PATH item would be
 *  if it did not mean the current directory, which here it must not. */
export function parseCodexExtraDirs(raw: string | null | undefined): CodexExtraDirs {
  const entries: string[] = [];
  const rejected: string[] = [];
  for (const item of (raw ?? "").split(":")) {
    const trimmed = item.trim();
    if (trimmed === "") continue;
    if (!isAbsolute(trimmed)) {
      rejected.push(trimmed);
      continue;
    }
    let entry = normalize(trimmed);
    if (entry.length > 1 && entry.endsWith(sep)) entry = entry.slice(0, -1);
    const badSegment = entry
      .split(sep)
      .some((segment) => segment !== ROOT_WILDCARD && GLOB_CHARS.test(segment));
    if (badSegment) {
      rejected.push(trimmed);
      continue;
    }
    if (!entries.includes(entry)) entries.push(entry);
  }
  return { entries, rejected };
}

/** Every configured root entry, the primary first. The primary is overridable
 *  for tests/sandboxes (SEORAK_CODEX_DIR), like SEORAK_DIR for the collector's
 *  own state, and its activation cutoff is the state's top-level `activatedAt`.
 *  An extra entry equal to the primary is dropped, so it can never claim a
 *  second activation. */
export function codexRootEntries(env: NodeJS.ProcessEnv = process.env): {
  primary: string;
  extras: string[];
  rejected: string[];
} {
  const primary = normalize(env.SEORAK_CODEX_DIR ?? join(homedir(), ".codex", "sessions"));
  const { entries, rejected } = parseCodexExtraDirs(env[CODEX_EXTRA_DIRS_ENV]);
  return { primary, extras: entries.filter((e) => e !== primary), rejected };
}

/**
 * Expand one entry into the concrete directories it names right now, plus the
 * prefixes whose listing FAILED along the way. A failed listing is "unknown",
 * never "empty": the sweep must not prune cursors under it (see
 * discoverRolloutFiles). An entry with no wildcard expands to itself.
 *
 * Re-run every tick, so a home created while the daemon runs is a new concrete
 * root on the next tick, with no restart and no watcher.
 */
export function expandCodexRootEntry(entry: string): { roots: string[]; unlisted: string[] } {
  const segments = entry.split(sep).filter((s) => s !== "");
  let bases: string[] = [sep];
  const unlisted: string[] = [];
  for (const segment of segments) {
    if (segment !== ROOT_WILDCARD) {
      bases = bases.map((b) => join(b, segment));
      continue;
    }
    const next: string[] = [];
    for (const base of bases) {
      let names;
      try {
        names = readdirSync(base, { withFileTypes: true });
      } catch {
        unlisted.push(base);
        continue;
      }
      for (const d of names) {
        if (d.name.startsWith(".")) continue;
        const child = join(base, d.name);
        let isDir = d.isDirectory();
        if (!isDir && d.isSymbolicLink()) {
          try {
            isDir = statSync(child).isDirectory();
          } catch {
            isDir = false;
          }
        }
        if (isDir) next.push(child);
      }
    }
    bases = next.sort();
  }
  return { roots: bases, unlisted };
}

/** Extra-root entries already logged as refused, so a bad setting is reported
 *  once per daemon process rather than on every tick. */
const rejectedLogged = new Set<string>();

/** The tail kill switch (ADR-T9): on unless SEORAK_CODEX=0. Checked inside the
 *  daemon's tick so flipping it never needs a restart. */
export function codexTailEnabled(): boolean {
  return process.env.SEORAK_CODEX !== "0";
}

/** Per-file persisted entry: the byte cursor + the adapter's session state.
 *  They persist TOGETHER (ADR-T2): the cursor without the state would re-emit
 *  session.start with a fresh offset after a mid-file restart. */
export interface CodexTailFileEntry extends CodexFileState, FileCursor {
  /** The name in the ids of its events, once it was looked up for a file whose own name has
   *  something behind the UUID. */
  nameInIds?: string;
}

/**
 * The on-disk shape version of codex-tail.json, stamped by writeState on every
 * write. Exactly this version loads; anything else is refused rather than
 * guessed, because a wrong cursor interpretation can skip unread bytes or
 * re-emit different content at an already-used coordinate.
 */
export const CODEX_TAIL_STATE_VERSION = 1;

export interface CodexTailState {
  /** On-disk shape version. Exactly CODEX_TAIL_STATE_VERSION loads. */
  version: number;
  /** First-ever tick time: the activation cutoff (ADR-T3) for the PRIMARY
   *  root. */
  activatedAt: string;
  /**
   * The activation cutoff of each EXTRA root entry, keyed by the entry exactly
   * as configured (a `*` entry is one key, not one per home). Minted the first
   * tick the entry is watched, because ADR-T3's flood is the same flood when a
   * root is added months after the first run: without its own cutoff, every
   * session that root holds since the primary's activation would arrive as live
   * work at once.
   *
   * Additive, so the shape version is unchanged: an older build ignores the
   * field and drops it on its next write. That costs only re-minting here, which
   * classifies more files historical (an undercount, the honest direction),
   * never a re-emit, because files already tailed keep their cursors.
   */
  roots?: Record<string, string>;
  /** Whether the history was asked for the transcripts that were written off. An older build
   *  wrote off recorded ones too, when it lost its state. */
  askedForSkipped?: boolean;
  /** Keyed by ABSOLUTE rollout path (local only; never emitted). */
  files: Record<string, CodexTailFileEntry>;
}

const finiteNonNegative = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Rehydrate the cumulative watermark. Any malformed field drops the WHOLE reading to
 *  null rather than a partial one: a half-restored watermark would compute the next
 *  delta against a wrong base, which is worse than restarting the walk. */
function readPrevTokens(raw: unknown): CodexTokenTotals | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Partial<CodexTokenTotals>;
  if (
    !finiteNonNegative(t.input) ||
    !finiteNonNegative(t.cachedInput) ||
    !finiteNonNegative(t.output) ||
    !finiteNonNegative(t.total)
  ) {
    return null;
  }
  return { input: t.input, cachedInput: t.cachedInput, output: t.output, total: t.total };
}

/**
 * Rehydrate the held-but-unemitted tool calls (CODEX-CAPTURE ADR-C13).
 *
 * This MUST survive a restart. A tick boundary routinely falls between a call row and its
 * result row (the tailer reads at most MAX_ROWS_PER_TICK rows per file per tick, and a
 * live file is still being written), so dropping this map on reload would strand every
 * in-flight call: its call row is already behind the cursor and will never be re-read, and
 * its result row would arrive to find no pending entry and emit nothing. Those tool calls
 * would be lost outright.
 *
 * A malformed entry is dropped individually rather than poisoning the map. A dropped entry
 * costs exactly one unstamped tool call, which is an undercount; a coerced one would mint
 * an event at a fabricated byte offset, which is a wrong event id forever.
 */
function readPendingCalls(raw: unknown): Record<string, CodexPendingCall> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, CodexPendingCall> = {};
  for (const [callId, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === null || typeof v !== "object" || Array.isArray(v)) continue;
    const c = v as Partial<CodexPendingCall> & { verificationKind?: unknown };
    if (!finiteNonNegative(c.offset)) continue;
    if (typeof c.at !== "string" || !Number.isFinite(Date.parse(c.at))) continue;
    if (c.toolName !== "Shell" && c.toolName !== "ApplyPatch" && c.toolName !== "other") {
      continue;
    }
    const item: CodexPendingCall = { offset: c.offset, at: c.at, toolName: c.toolName };
    const check = readHeldCheck(c.check, c.verificationKind ?? c.givenUpKind);
    if (check !== undefined) item.check = check;
    if (isCheckKind(c.givenUpKind)) item.givenUpKind = c.givenUpKind;
    if (c.overtaken === true) item.overtaken = true;
    if (typeof c.key === "string") item.key = c.key;
    if (c.yielded === true) item.yielded = true;
    if (c.script === true) item.script = true;
    if (c.reported === true) item.reported = true;
    if (c.released === true) item.released = true;
    out[callId] = item;
  }
  return out;
}

/** The held calls, or null when one of them does not round-trip: the receipt would then
 *  miss a call without saying so. */
function readWaitingCalls(raw: unknown, unread: boolean): CodexWaitingCall[] | null {
  if (!Array.isArray(raw)) return unread ? [] : null;
  const out: CodexWaitingCall[] = [];
  for (const v of raw as unknown[]) {
    if (v === null || typeof v !== "object") return null;
    const c = v as Partial<CodexWaitingCall>;
    if (
      typeof c.at !== "string" ||
      !Number.isFinite(Date.parse(c.at)) ||
      typeof c.toolName !== "string" ||
      (c.errored !== undefined && typeof c.errored !== "boolean") ||
      (c.fileId !== undefined && typeof c.fileId !== "string") ||
      !countsTowardReceipt({ ...c, toolName: c.toolName })
    ) {
      return null;
    }
    const others =
      c.errored === true ? [] : readOtherKinds(c.alsoPassedKinds, c.verificationKind);
    out.push({
      at: c.at,
      toolName: c.toolName,
      ...(c.errored !== undefined ? { errored: c.errored } : {}),
      ...(c.fileId !== undefined ? { fileId: c.fileId } : {}),
      ...(c.verificationKind !== undefined ? { verificationKind: c.verificationKind } : {}),
      ...(others.length > 0 ? { alsoPassedKinds: others } : {}),
    });
  }
  return out;
}

const VALID_GIT_CONTEXTS = new Set([
  "no-repo",
  "clean",
  "dirty-at-start",
  "detached",
  "no-remote",
]);

const TOKEN_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens"] as const;

/** Whether a build can have written this entry. */
const isWhole = (raw: Record<string, unknown>): boolean =>
  isWholeEntry(
    raw,
    {
      activeModel: isTextOrNull,
      prevTokens: (value) => value === null || readPrevTokens(value) !== null,
      tokensByModel: (value) => areCounts(value, TOKEN_FIELDS),
      pendingCalls: (value) =>
        isPlainObject(value) && Object.keys(readPendingCalls(value)).length === Object.keys(value).length,
    },
    {
      parentSessionId: (value) => typeof value === "string",
      rootSessionId: (value) => typeof value === "string",
      depth: finiteNonNeg,
      lastActivityAt: isDate,
      startGitContext: (value) => VALID_GIT_CONTEXTS.has(value as string),
      nameInIds: (value) => typeof value === "string",
    },
  );

/** Rehydrate the per-file map. An entry that is not whole is dropped: a coerced cursor would
 *  either re-emit at wrong coordinates or skip unread bytes, and the history says how far the
 *  file was read. */
function readFileEntries(raw: Record<string, unknown>): Record<string, CodexTailFileEntry> {
  const files: Record<string, CodexTailFileEntry> = {};
  for (const [path, value] of Object.entries(raw)) {
    if (!isPlainObject(value) || !isWhole(value)) continue;
    const e = value as Partial<CodexTailFileEntry> & { offset: number };
    const entry: CodexTailFileEntry = {
      offset: e.offset,
      sessionId: typeof e.sessionId === "string" ? e.sessionId : null,
      startOffset: typeof e.startOffset === "number" ? e.startOffset : null,
      startEmitted: e.startEmitted === true,
      skip: e.skip === true,
      // The token walk MUST survive a restart (CODEX-CAPTURE ADR-C2). Losing
      // `prevTokens` mid-file would make the next reading's delta the session's WHOLE
      // cumulative total, and losing `tokensByModel` would then bank all of it against
      // whichever model happens to be active at resume — silently re-attributing every
      // token an earlier model spent. These three fields are the walk.
      activeModel: typeof e.activeModel === "string" ? (wireModelId(e.activeModel) ?? null) : null,
      prevTokens: readPrevTokens(e.prevTokens),
      tokensByModel: countsByWireModel<CodexModelTokens>(e.tokensByModel, TOKEN_FIELDS),
      // Held tool calls (ADR-C13). Absent on a state file written before Phase 3,
      // which reads as {} — correct, because those files' in-flight calls were
      // ALREADY emitted (unstamped) by the pre-Phase-3 adapter at their call row.
      // Their result rows arrive to find no pending entry and emit nothing, which is
      // exactly right: the tool.call is already in D1 and re-emitting would duplicate
      // it. The upgrade costs no call, only the `errored` flag on whatever was in
      // flight at the moment the daemon restarted.
      pendingCalls: readPendingCalls(e.pendingCalls),
      receipt: readTailedReceipt(e.receipt, isUnread(e)),
      waitingCalls: [],
      ...readFileCursor(e as Record<string, unknown>),
    };
    const waitingCalls = readWaitingCalls(e.waitingCalls, isUnread(e));
    if (waitingCalls === null) entry.receipt = null;
    else entry.waitingCalls = waitingCalls;
    if (typeof e.parentSessionId === "string") entry.parentSessionId = e.parentSessionId;
    if (typeof e.rootSessionId === "string") entry.rootSessionId = e.rootSessionId;
    if (typeof e.depth === "number" && Number.isInteger(e.depth) && e.depth >= 0) {
      entry.depth = e.depth;
    }
    if (typeof e.cwd === "string") entry.cwd = e.cwd;
    if (typeof e.lastActivityAt === "string" && Number.isFinite(Date.parse(e.lastActivityAt))) {
      entry.lastActivityAt = e.lastActivityAt;
    }
    if (e.itemRows === true) entry.itemRows = true;
    const unknownItems = readUnknownItems(e.unknownItems);
    if (unknownItems !== undefined) entry.unknownItems = unknownItems;
    if (typeof e.lastEditAt === "string" && Number.isFinite(Date.parse(e.lastEditAt))) {
      entry.lastEditAt = e.lastEditAt;
    }
    if (typeof e.startSha === "string" || e.startSha === null) entry.startSha = e.startSha;
    if (typeof e.startGitContext === "string" && VALID_GIT_CONTEXTS.has(e.startGitContext)) {
      entry.startGitContext = e.startGitContext as GitContext;
    }
    if (typeof e.nameInIds === "string") entry.nameInIds = e.nameInIds;
    files[path] = entry;
  }
  return files;
}

function readUnknownItems(raw: unknown): Record<string, number> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const counts = Object.entries(raw).filter(
    (count): count is [string, number] => /^[A-Za-z]{1,40}$/.test(count[0]) && finiteNonNeg(count[1]),
  );
  return counts.length === 0 ? undefined : Object.fromEntries(counts);
}

/** The kinds of items in every followed transcript that this build does not know, with the
 *  number of their rows. Empty when the state cannot be read: `seorak status` only reports. */
export function unknownCodexItems(): Record<string, number> {
  const total = new Map<string, number>();
  try {
    const files = readTailState(codexTailStatePath())?.files;
    for (const entry of Object.values(isPlainObject(files) ? files : {})) {
      const counts = isPlainObject(entry) ? readUnknownItems(entry.unknownItems) : undefined;
      for (const [kind, rows] of Object.entries(counts ?? {})) total.set(kind, (total.get(kind) ?? 0) + rows);
    }
  } catch {
    return {};
  }
  return Object.fromEntries(total);
}

/** A SHORT label for an unrecognized `version`, for the reset warning. Bounded
 *  and JSON-quoted because the value comes from a file this build has already
 *  decided it cannot read: an unbounded string would land verbatim in the
 *  daemon log. */
function versionLabel(raw: unknown): string {
  if (raw === undefined) return "missing";
  const text = JSON.stringify(raw) ?? String(raw);
  return text.length > 32 ? `${text.slice(0, 32)}...` : text;
}

interface LoadedState {
  state: CodexTailState;
  /** The state had to be RE-MINTED. The caller must persist it this tick. */
  reset: boolean;
  /** Set only when the reset was caused by a `version` this build does not
   *  understand, so the warning can say WHICH one rather than reading as a
   *  generic corruption. */
  unrecognizedVersion: string | null;
}

/**
 * Load the tail state. A version-CODEX_TAIL_STATE_VERSION file loads; a missing
 * or different version is refused; anything unparseable or shape-broken is
 * re-minted.
 *
 * `reset` is true when the state had to be re-minted (absent OR corrupt OR an
 * unparseable activatedAt OR an unrecognized version). The caller MUST persist a
 * reset state this tick — a corrupt file left in place would re-mint a LATER
 * activation every tick, silently sliding the cutoff forward past genuinely live
 * files (review finding). The activation validation is the fail-CLOSED leg: an
 * activatedAt that does not parse would otherwise make every historical file
 * read as live (NaN comparisons are false) — the exact first-activation flood
 * ADR-T3 exists to prevent. An unrecognized version fails closed the same way
 * and for a stronger reason: reading a shape written by newer software would be
 * a guess about field MEANING, and a wrong guess about `offset` re-emits at
 * wrong coordinates or skips unread bytes. The pre-publication unversioned
 * importer was retired after every supported install had written version 1;
 * accepting a missing version again would create an undocumented public
 * compatibility contract.
 */
function readState(nowIso: string): LoadedState {
  const reMinted = (unrecognizedVersion: string | null): LoadedState => ({
    state: { version: CODEX_TAIL_STATE_VERSION, activatedAt: nowIso, askedForSkipped: true, files: {} },
    reset: true,
    unrecognizedVersion,
  });

  const parsed = readTailState(codexTailStatePath());
  if (parsed === undefined) return reMinted(null);

  const version = parsed.version;
  if (version !== CODEX_TAIL_STATE_VERSION) {
    return reMinted(versionLabel(version));
  }
  const { activatedAt, files: rawFiles } = parsed;
  if (
    typeof activatedAt !== "string" ||
    !Number.isFinite(Date.parse(activatedAt)) ||
    rawFiles === null ||
    typeof rawFiles !== "object" ||
    Array.isArray(rawFiles)
  ) {
    return reMinted(null);
  }

  const files = readFileEntries(rawFiles as Record<string, unknown>);
  const roots = readRootActivations(parsed.roots);
  const askedForSkipped = parsed.askedForSkipped === true;
  const state: CodexTailState = { version: CODEX_TAIL_STATE_VERSION, activatedAt, askedForSkipped, files, roots };
  return { state, reset: false, unrecognizedVersion: null };
}

/** Rehydrate the extra roots' activations. An entry whose instant does not
 *  parse is dropped, and re-minted at the next tick: that fails CLOSED (more
 *  history skipped), where keeping a NaN would make every file read as live. */
function readRootActivations(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [entry, at] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof at === "string" && Number.isFinite(Date.parse(at))) out[entry] = at;
  }
  return out;
}

function writeState(state: CodexTailState): void {
  // Atomic tmp+rename (the writeOffset move): a crash mid-write leaves the
  // previous valid state, which only means a re-tail the PK absorbs. The version
  // is stamped HERE, so no caller can persist an unstamped state.
  const path = codexTailStatePath();
  const tmp = `${path}.tmp`;
  // An install with no extra roots writes no `roots` key at all, so its state
  // file stays byte-for-byte the shape every earlier build wrote.
  const { roots, ...rest } = state;
  const shaped = roots !== undefined && Object.keys(roots).length > 0 ? { ...rest, roots } : rest;
  writeFileSync(tmp, JSON.stringify({ ...shaped, version: CODEX_TAIL_STATE_VERSION }), {
    encoding: "utf8",
    flush: true, // a power cut would leave the file empty, and the tailer would begin anew
  });
  renameSync(tmp, path);
}

function persistState(state: CodexTailState): boolean {
  try {
    writeState(state);
    return true;
  } catch (error) {
    // A failed persist only means a re-tail next start; ids make it a no-op.
    console.error("[seorak/collector] codex tail: state persist failed", error);
    return false;
  }
}

/** Every rollout file under the dated YYYY/MM/DD tree. Returns NULL when the
 *  listing itself failed (root missing, unmounted, permission blip) — the
 *  caller must treat that as "unknown", NOT "empty": pruning per-file state on
 *  an empty-because-error listing would wipe every cursor on one bad tick and
 *  force a full re-tail (review finding). */
function discoverRolloutFiles(root: string): string[] | null {
  let names: string[];
  try {
    names = readdirSync(root, { recursive: true }) as string[];
  } catch {
    return null;
  }
  const files: string[] = [];
  for (const name of names) {
    const base = basename(name);
    if (base.startsWith("rollout-") && base.endsWith(".jsonl")) files.push(join(root, name));
  }
  return files;
}

/** One COMPLETE line read from the file, with the byte offset it starts at and
 *  its byte span INCLUDING the terminating newline. The span is measured on the
 *  raw bytes, never re-derived from the decoded string — a hypothetical
 *  invalid-UTF-8 byte would decode to U+FFFD and re-encode to a different
 *  length, silently drifting the cursor. */
interface ReadLine {
  text: string;
  raw: Buffer;
  offset: number;
  byteSpan: number;
}

/**
 * Read up to `maxRows` complete lines starting at `offset`. Complete-lines-only
 * (the log-reader.ts discipline): a trailing line with no "\n" yet is left for
 * the next tick, so a mid-append row is never half-parsed and never anchors an
 * event id on a partial line. The read window doubles only when no newline
 * fits inside it (one pathological multi-MB line), up to a hard cap — past the
 * cap the file is reported stuck rather than silently skipped.
 */
function readCompleteLines(
  path: string,
  offset: number,
  size: number,
  maxRows: number,
): { lines: ReadLine[]; stuck: boolean } {
  const remaining = size - offset;
  if (remaining <= 0) return { lines: [], stuck: false };

  let window = READ_WINDOW_BYTES;
  while (true) {
    const toRead = Math.min(remaining, window);
    const buf = Buffer.alloc(toRead);
    let read = 0;
    const fd = openSync(path, "r");
    try {
      read = readSync(fd, buf, 0, toRead, offset);
    } finally {
      closeSync(fd);
    }
    const chunk = buf.subarray(0, read);
    if (chunk.indexOf(0x0a) === -1) {
      // No complete line in the window.
      if (toRead >= remaining) return { lines: [], stuck: false }; // partial tail — wait
      if (window >= READ_WINDOW_CAP_BYTES) return { lines: [], stuck: true };
      window *= 2;
      continue;
    }
    const lines: ReadLine[] = [];
    let lineStart = 0;
    while (lines.length < maxRows) {
      const nl = chunk.indexOf(0x0a, lineStart);
      if (nl === -1) break; // incomplete remainder — next tick re-reads it
      lines.push({
        text: chunk.subarray(lineStart, nl).toString("utf8"),
        raw: chunk.subarray(lineStart, nl + 1),
        offset: offset + lineStart,
        byteSpan: nl - lineStart + 1,
      });
      lineStart = nl + 1;
    }
    return { lines, stuck: false };
  }
}

/** The name of a rollout, by which a copy beside the original ("... copy.jsonl",
 *  "... (1).jsonl") is known as the same. */
function rolloutName(path: string): string {
  const name = basename(path);
  const id = /^rollout-.*?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i.exec(name);
  return id === null ? name : `${id[0]}.jsonl`;
}

/**
 * The name of a rollout inside event ids. A copy goes by the original's name, so that a row of
 * both is one event, unless an older build stored it under its own. A row written after a cut
 * never gets the id of the row that stood at its offset before.
 */
function rolloutKey(path: string, entry: Pick<CodexTailFileEntry, "cuts" | "nameInIds">): string {
  const name = entry.nameInIds ?? rolloutName(path);
  return entry.cuts === undefined ? name : `${name}~${entry.cuts}`;
}

/** The session in a rollout's name, which is the one its first row names. */
function sessionIdOfName(path: string): string | undefined {
  return /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?=\.jsonl$)/i.exec(rolloutName(path))?.[0];
}

/** The rollouts without an entry that the history knows from before the state was lost, by
 *  the event of their first row, and that were not written to since. Each with the name that
 *  its ids have there: seorak 0.3.0 took the whole name of the file. */
const capturedRollouts = new Map<string, string>();

function findCapturedRollouts(paths: readonly string[]): void {
  const starts: { path: string; name: string; id: string }[] = [];
  for (const path of paths) {
    const sessionId = sessionIdOfName(path);
    if (sessionId === undefined || capturedRollouts.has(path)) continue;
    for (const name of new Set([rolloutName(path), basename(path)])) {
      starts.push({ path, name, id: codexRolloutEventId(sessionId, name, 0) });
    }
  }
  if (starts.length === 0) return;
  const stored = storedEventIds(collectorDir(), starts.map(({ id }) => id));
  for (const { path, name, id } of starts) {
    if (stored.has(id) && !capturedRollouts.has(path)) capturedRollouts.set(path, name);
  }
}

/** Look up the name in the ids of the entries that an older build left without one. */
function nameEntries(files: Record<string, CodexTailFileEntry>): boolean {
  const unnamed = Object.keys(files).filter(
    (path) => files[path]!.nameInIds === undefined && !files[path]!.skip && basename(path) !== rolloutName(path),
  );
  findCapturedRollouts(unnamed);
  for (const path of unnamed) {
    files[path]!.nameInIds = capturedRollouts.get(path) ?? rolloutName(path);
    capturedRollouts.delete(path);
  }
  return unnamed.length > 0;
}

/** Drop the entries of written off rollouts that the history holds, so that they are read on
 *  like those of a lost state. */
function dropRecordedSkips(files: Record<string, CodexTailFileEntry>): void {
  const skipped = Object.keys(files).filter((path) => files[path]!.skip);
  findCapturedRollouts(skipped);
  for (const path of skipped) if (capturedRollouts.has(path)) delete files[path];
}

const rolloutRowIds: RowIds = (path, offset, text) => {
  const sessionId = sessionIdOfName(path)!;
  const key = capturedRollouts.get(path) ?? rolloutName(path);
  const row = parseRow(text);
  const ids = [codexRolloutEventId(sessionId, key, offset)];
  // A patch of more than one file is a call for each.
  const payload = isPlainObject(row.payload) ? row.payload : {};
  const changes = isPlainObject(payload.item) ? payload.item.changes : payload.changes;
  for (const index of Object.keys(isPlainObject(changes) ? changes : {}).keys()) {
    ids.push(codexEventId(sessionId, `${key}:${offset}:patch:${index}`));
  }
  return { times: codexRowTimes(row).map((at) => Date.parse(at)), ids };
};

/**
 * The call that this row ends, when it was a patch that had been given up on a day after it
 * began. The state says so, but not when it was lost since and the rows are read again. The
 * history then holds the call, and the patch must not be stored as another.
 */
function releaseStoredPatch(
  text: string,
  entry: CodexTailFileEntry,
  fileKey: string,
  nowMs: number,
  history: StoredEvents,
): SessionEvent[] {
  if (!Object.values(entry.pendingCalls).some((held) => held.toolName === "ApplyPatch")) return [];
  const row = parseRow(text);
  if (!isPlainObject(row.payload) || entry.sessionId === null) return [];
  const { type, item, call_id } = row.payload;
  const endedItem = isPlainObject(item) && item.type === "FileChange" ? item : undefined;
  // Its result row makes the event under the id of the call, as it did before.
  if (type !== "patch_apply_end" && endedItem === undefined) return [];
  const callId = endedItem === undefined ? call_id : endedItem.id;
  if (typeof callId !== "string") return [];
  const others = { ...entry.pendingCalls };
  const held = others[callId];
  delete others[callId];
  if (held?.toolName !== "ApplyPatch" || !isUnstored(held)) return [];
  if (nowMs - Date.parse(held.at) < HELD_CALL_LIMIT_MS) return [];
  const id = codexRolloutEventId(entry.sessionId, held.key ?? fileKey, held.offset);
  if (!history.has(id)) return [];
  entry.pendingCalls = { [callId]: held };
  const events = releaseAbandonedCalls(entry, fileKey, true);
  Object.assign(entry.pendingCalls, others);
  return events;
}

/**
 * Whether the history holds a patch of several files as one call. seorak 0.3.0 stored it so,
 * under the id of its row, and the calls of its files would stand beside that one.
 */
function isStoredAsOnePatch(
  events: readonly SessionEvent[],
  offset: number,
  fileKey: string,
  history: StoredEvents,
): boolean {
  const [first] = events;
  if (first?.kind !== "tool.call") return false;
  if (first.eventId !== codexEventId(first.sessionId, `${fileKey}:${offset}:patch:0`)) return false;
  return history.has(codexRolloutEventId(first.sessionId, fileKey, offset));
}

/** The session a `session_meta` row names, or undefined for any other row. */
function sessionIdOfMeta(row: Record<string, unknown>): string | undefined {
  if (row.type !== "session_meta" || !isPlainObject(row.payload)) return undefined;
  return typeof row.payload.id === "string" ? row.payload.id : undefined;
}

function parseRow(text: string): Record<string, unknown> {
  try {
    const row: unknown = JSON.parse(text);
    return isPlainObject(row) ? row : {};
  } catch {
    return {};
  }
}

function rowTimeMs(row: Record<string, unknown>): number | undefined {
  const ms = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Earn the receipt again from the rows before the cursor, for state that a build with
 * other counts, or none, left behind. The rows are parsed against a state of their own
 * and their events dropped: they are stored already. Nothing changes when a row cannot
 * be read, because a receipt over part of a run would claim to cover all of it.
 */
async function recountReceipt(path: string, entry: CodexTailFileEntry): Promise<void> {
  if (entry.cuts !== undefined) return; // the file no longer holds every row of the run
  const fileKey = rolloutKey(path, entry);
  // The session is known already, so its first row is not read as news again.
  const counted: CodexFileState = {
    ...initialCodexFileState(),
    sessionId: entry.sessionId,
    startOffset: entry.startOffset,
    startEmitted: true,
    ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
  };
  try {
    for (let offset = entry.startOffset ?? 0; offset < entry.offset; ) {
      const { lines } = readCompleteLines(path, offset, entry.offset, MAX_ROWS_PER_TICK);
      const last = lines.at(-1);
      if (last === undefined) return;
      for (const line of lines) parseRolloutLine(line.text, line.offset, fileKey, counted);
      offset = last.offset + last.byteSpan;
      await nextTurn(); // the dashboard is answered between two parts
    }
  } catch (error) {
    console.error("[seorak/collector] codex tail: receipt not counted again", error);
    return;
  }
  entry.receipt = counted.receipt;
  entry.waitingCalls = counted.waitingCalls;
  if (counted.lastEditAt !== undefined) entry.lastEditAt = counted.lastEditAt;
  for (const [callId, held] of Object.entries(entry.pendingCalls)) {
    const recounted = counted.pendingCalls[callId];
    if (recounted === undefined) continue;
    // A check that was given up on is counted already, so only the recount knows its kind.
    delete held.check;
    delete held.givenUpKind;
    delete held.overtaken;
    if (recounted.check !== undefined) held.check = recounted.check;
    if (recounted.givenUpKind !== undefined) held.givenUpKind = recounted.givenUpKind;
    if (recounted.overtaken === true) held.overtaken = true;
    if (recounted.script === true) held.script = true;
    if (recounted.reported === true) held.reported = true;
  }
}

/**
 * sweepCodexRollouts(nowIso, signal, onRowsLeft, onHeldUp): one tick. Returns the number of events durably
 * appended (the daemon schedules a flush when > 0). Never throws for per-file
 * problems: one unreadable file must not stall the others. `signal` ends it after the
 * file it is at, with the cursors saved; the next tick reads the rest. `onRowsLeft` is told
 * when a file has rows left that the next tick can read at once, and `onHeldUp` when rows wait
 * for git or for the history.
 */
export async function sweepCodexRollouts(
  nowIso: string,
  signal?: AbortSignal,
  onRowsLeft?: () => void,
  onHeldUp?: () => void,
): Promise<number> {
  const stop = signal ?? new AbortController().signal;
  const { primary, extras, rejected } = codexRootEntries();
  const registeredProfiles = registeredCodexSessionRoots();
  const accountRefByRoot = new Map<string, string>();
  const allExtras = [...extras];
  for (const profile of registeredProfiles) {
    const normalizedRoot = normalize(profile.sessionsRoot);
    accountRefByRoot.set(normalizedRoot, profile.accountRef);
    try {
      accountRefByRoot.set(canonicalizeConfigDir(normalizedRoot), profile.accountRef);
    } catch {
      // Ignore canonicalization errors on uncreated session roots.
    }
    if (normalizedRoot !== primary && !allExtras.includes(normalizedRoot)) {
      allExtras.push(normalizedRoot);
    }
  }
  const resolveRootAccountRef = (root: string): string | undefined => {
    const direct = accountRefByRoot.get(normalize(root));
    if (direct !== undefined) return direct;
    try {
      return accountRefByRoot.get(canonicalizeConfigDir(root));
    } catch {
      return undefined;
    }
  };
  for (const entry of rejected) {
    if (rejectedLogged.has(entry)) continue;
    rejectedLogged.add(entry);
    console.error(
      `[seorak/collector] codex tail: ignoring ${CODEX_EXTRA_DIRS_ENV} entry ${JSON.stringify(entry)} (must be an absolute path; the only wildcard is a whole "*" segment)`,
    );
  }
  // A reset (absent OR corrupt state) must persist THIS tick: leaving a corrupt
  // file in place would re-mint a later activation every tick, sliding the
  // cutoff forward past genuinely live files.
  const { state, reset, unrecognizedVersion } = readState(nowIso);
  const nowMs = Date.parse(nowIso);
  const seen = new Set<string>();
  let emitted = 0;
  let rowsLeft = false;
  const ends = new EndsOfTick();
  let dirty = reset;
  // A re-minted activation reclassifies every file idle past LIVE_GRACE_MS as
  // historical, which is a silent capture loss for anything that was mid-tail.
  // Counted here, logged once per reset tick below, so the loss is visible.
  let resetSkipped = 0;
  let resetCaptured = 0;
  if (reset) {
    capturedRollouts.clear();
    forgetCapturedSessions(codexTailStatePath());
  }

  // Each extra entry's own activation, minted the first tick it is watched.
  // Entries no longer configured are forgotten, so removing one and adding it
  // back later starts it fresh, like the cursors its files lose meanwhile.
  const rootActivations: Record<string, string> = {};
  for (const entry of allExtras) {
    const known = state.roots?.[entry];
    rootActivations[entry] = known ?? nowIso;
    if (known === undefined) dirty = true;
  }
  if (Object.keys(state.roots ?? {}).some((entry) => !(entry in rootActivations))) dirty = true;
  state.roots = rootActivations;

  // Discover every root's files, remembering which activation each file falls
  // under and which prefixes could not be listed. A file reachable from two
  // entries (nested or overlapping roots) belongs to the first, primary first.
  const unlisted: string[] = [];
  const watched: string[] = [];
  const discovered: { path: string; activatedAtMs: number; accountRef?: string }[] = [];
  for (const entry of [primary, ...allExtras]) {
    const entryActivatedMs = Date.parse(
      entry === primary ? state.activatedAt : rootActivations[entry]!,
    );
    const expanded = expandCodexRootEntry(entry);
    unlisted.push(...expanded.unlisted);
    watched.push(...expanded.roots);
    for (const root of expanded.roots) {
      const rootAccountRef = resolveRootAccountRef(root);
      const files = discoverRolloutFiles(root);
      if (files === null) {
        unlisted.push(root);
        continue;
      }
      for (const path of files) {
        if (seen.has(path)) continue;
        seen.add(path);
        discovered.push({
          path,
          activatedAtMs: entryActivatedMs,
          ...(rootAccountRef !== undefined ? { accountRef: rootAccountRef } : {}),
        });
      }
    }
  }

  try {
    if (state.askedForSkipped !== true) {
      dropRecordedSkips(state.files);
      state.askedForSkipped = true;
      dirty = true;
    }
    if (nameEntries(state.files)) dirty = true;
    findCapturedRollouts(discovered.map(({ path }) => path).filter((path) => !(path in state.files)));
  } catch (error) {
    // Without the history no event can be stored either. The next tick begins again here, with
    // the activation of this one: a later one would leave out what ran now and is quiet then.
    console.error("[seorak/collector] codex tail: the local history cannot be read", error);
    if (dirty) persistState(state);
    onHeldUp?.();
    return 0;
  }

  // A copy is read after the transcript it was taken from, whose cuts it takes over.
  discovered.sort((a, b) => Number(!(a.path in state.files)) - Number(!(b.path in state.files)));

  // Never one under a prefix whose listing failed this tick: an errored listing says nothing
  // about the files under it. One root's bad listing protects only that root.
  const underUnlisted = (path: string): boolean =>
    unlisted.some((prefix) => path === prefix || path.startsWith(prefix.endsWith(sep) ? prefix : prefix + sep));
  const isGone = (path: string): boolean => !seen.has(path) && !underUnlisted(path);
  const followers: Parameters<typeof addFollower<CodexTailFileEntry>>[0] = new Map();
  for (const [path, entry] of Object.entries(state.files)) {
    addFollower(followers, rolloutName(path), path, entry);
  }

  for (const { path, activatedAtMs: fileActivatedAtMs, accountRef: fileAccountRef } of discovered) {
    let mtimeMs: number;
    let size: number;
    try {
      const st = statSync(path);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      continue; // vanished between readdir and stat
    }

    let entry = state.files[path];
    const isNew = entry === undefined;
    if (!entry) {
      // ADR-T3: a file untouched since WELL BEFORE activation is history —
      // done, unread. The LIVE_GRACE window keeps the canonical first run
      // honest: a session generating at daemon start has an mtime seconds
      // before the just-minted activation and is one live session, tailed from
      // byte 0 (fully captured, its session_meta identity row included). An
      // unparseable activation fails CLOSED (historical), never open (flood).
      const historical =
        !Number.isFinite(fileActivatedAtMs) || mtimeMs < fileActivatedAtMs - LIVE_GRACE_MS;
      const rollout = rolloutName(path);
      const others = followers.get(rollout) ?? [];
      try {
        const carried = carriedOver(others, path, size, isGone);
        const lost = capturedRollouts.has(path) && carried === undefined;
        const unread =
          lost &&
          historical &&
          wentOnSince(
            capturedSessions(codexTailStatePath(), collectorDir(), "codex").get(sessionIdOfName(path)!),
            mtimeMs,
          );
        if (lost && historical && !unread) {
          // When it is resumed it is no longer idle, and is read again from its first row: the
          // ids of its events are the same, so nothing is stored twice.
          if (reset) resetCaptured += 1;
          continue;
        }
        if (lost && signal?.aborted) continue;
        let givenUp = false;
        if (lost) {
          const sessionId = sessionIdOfName(path)!;
          const siblings = discovered
            .map((file) => file.path)
            .filter((other) => sessionIdOfName(other) === sessionId && rolloutName(other) !== rollout);
          const compare = (file: string): Promise<number | null> =>
            rowsWrittenOver(collectorDir(), sessionId, file, siblings, rolloutRowIds, signal);
          const writtenOver = await compare(path);
          const longer = writtenOver === null ? longerOne(others, path, size, isGone) : undefined;
          givenUp = writtenOver === null && (longer === undefined || (await compare(longer)) !== 0);
          if (signal?.aborted) continue;
          if (writtenOver) {
            console.error(
              `[seorak/collector] codex tail: ${writtenOver} stored rows of ${basename(path)} were written over since; those that stand there now are left out`,
            );
          }
        }
        if (givenUp) {
          console.error(
            `[seorak/collector] codex tail: ${basename(path)} was cut since it was captured, and the state that would tell its new rows from the stored ones is lost; not reading on`,
          );
        }
        const nameInIds = capturedRollouts.get(path) ?? rollout;
        capturedRollouts.delete(path);
        if (carried?.movedFrom !== undefined) delete state.files[carried.movedFrom];
        entry =
          carried?.entry ??
          ((historical && !unread) || givenUp
            ? { ...initialCodexFileState(), skip: true, offset: size }
            : { ...initialCodexFileState(), offset: 0 });
        if (nameInIds !== rollout || basename(path) !== rollout) entry.nameInIds ??= nameInIds;
      } catch (error) {
        if (isLocked(error)) onHeldUp?.();
        console.error(`[seorak/collector] codex tail failed on ${basename(path)}`, error);
        continue;
      }
      if (entry.skip && reset) resetSkipped += 1;
      state.files[path] = entry;
      addFollower(followers, rollout, path, entry);
      dirty = true;
    }
    if (entry.goneSince !== undefined) {
      delete entry.goneSince;
      dirty = true;
    }
    // Only after what is new was dated: by the next tick a file from before the activation
    // can have been resumed, and would be read from its first byte.
    if (signal?.aborted) continue;

    if (entry.skip) {
      // Keep the cursor pinned to EOF so a resumed pre-activation file never
      // accumulates an unbounded "unread" gap in the accounting.
      if (size > entry.offset) {
        entry.offset = size;
        dirty = true;
      }
      continue;
    }
    let cut: boolean;
    try {
      cut = startOverWhenCut(path, size, entry, entry.lastActivityAt ?? nowIso, isNew);
    } catch (error) {
      console.error(`[seorak/collector] codex tail failed on ${basename(path)}`, error);
      continue;
    }
    if (cut) {
      dirty = true;
      console.error(
        `[seorak/collector] codex tail: ${basename(path)} was cut or replaced (size ${size}); reading on behind the last row that was read`,
      );
    }
    const fileKey = rolloutKey(path, entry);

    let fileEmitted = 0;
    // Set once every finished row is read. Only half a row can follow, and that is all a
    // program that was killed while it wrote leaves behind.
    let caughtUp = size === entry.offset;
    if (size > entry.offset) {
      const history = new StoredEvents(collectorDir());
      try {
        const { lines, stuck } = readCompleteLines(
          path,
          entry.offset,
          size,
          entry.reread === undefined ? MAX_ROWS_PER_TICK : Number.POSITIVE_INFINITY,
        );
        if (stuck) {
          if (await passLongRow(path, entry, size, `codex tail: ${basename(path)}`)) {
            dirty = true;
            if (entry.offset < size) rowsLeft = true;
            stuckLogged.delete(path);
          } else if (!stuckLogged.has(path)) {
            stuckLogged.add(path);
            console.error(
              `[seorak/collector] codex tail: no line boundary within ${READ_WINDOW_CAP_BYTES} bytes of ${basename(path)}, leaving cursor put`,
            );
          }
          continue;
        }
        stuckLogged.delete(path);
        caughtUp = lines.length === 0;
        // The whole batch commits as ONE unit (appendEvents: one lock, one SQLite
        // transaction, one JSONL write), so the per-row contracts are kept at the
        // batch boundary instead of per row:
        //   - the cursor moves only past rows whose every event is either in the
        //     committed batch or dropped by the allowlist, and only after it commits;
        //   - an EmitAllowlistError drops that event and the row still advances;
        //   - any other refusal stops the batch BEFORE that row, and a failed commit
        //     advances nothing at all this tick;
        //   - startEmitted is set when the start joins the batch, so the adapter
        //     does not re-emit it from a later meta row in the same batch, and it is
        //     rolled back with everything else if the commit fails.
        // The adapter mutates `entry` while it parses (held calls, the token walk,
        // the start flag), so a row that is not committed must not leave its
        // mutations behind: a persisted state that has already released a held
        // call would re-parse the result row into nothing. Each row is parsed
        // against a snapshot it can be rolled back to.
        const beforeBatch = structuredClone(entry);
        const batch: SessionEvent[] = [];
        // session.tokens is a CUMULATIVE snapshot, so within one batch every snapshot but the
        // LAST of each quarter of an hour is superseded by the next (CODEX-CAPTURE ADR-C2).
        // Emitting all of them would put ~59 rows per session into D1 where those few say as
        // much: a pure waste that bites hardest exactly when volume is highest (a first tail,
        // a catch-up, a state-loss replay). So they are coalesced, and each is anchored on the
        // byte offset of the row that produced it (still a pure file coordinate, so the id
        // stays deterministic).
        let pendingTokens: SessionEvent | null = null;
        // agent.quota is coalesced for the SAME reason (ADR-C15): it is a last-write-wins
        // account snapshot, so within one batch every reading but the last is superseded. This
        // is not merely a size optimization: superseding is what the fact MEANS, and the read
        // path only ever asks for the newest per (tool, window).
        //
        // It is a SEPARATE holder from pendingTokens, because the two events are emitted
        // independently: a `token_count` row with a fresh quota and no token movement yields
        // a quota event and no token snapshot at all, which is 26% of all rows.
        let pendingQuota: SessionEvent | null = null;
        let committedOffset = entry.offset;
        let committedRow: Buffer | undefined;
        let startInBatch = false;
        let otherSession = false;
        let newRows = 0;
        for (const line of lines) {
          if (entry.reread !== undefined) {
            const row = parseRow(line.text);
            const named = sessionIdOfMeta(row);
            otherSession = entry.sessionId !== null && named !== undefined && named !== entry.sessionId;
            if (otherSession) break;
            if (passOver(entry, line, rowTimeMs(row))) {
              committedOffset = line.offset + line.byteSpan;
              committedRow = line.raw;
              continue;
            }
          }
          // Only the rows that are passed over cost so little that a tick can take a whole window.
          if (++newRows > MAX_ROWS_PER_TICK) break;
          const beforeLine = structuredClone(entry);
          let events: SessionEvent[];
          try {
            const released = releaseStoredPatch(line.text, entry, fileKey, nowMs, history);
            const own = await awaitSteps(
              rolloutLineSteps(line.text, line.offset, fileKey, entry, stop),
            );
            if (own === null) {
              // Git was silent, or ended with the daemon. The next tick reads this row again.
              rollBack(entry, beforeLine);
              onHeldUp?.();
              break;
            }
            events = [...released, ...(isStoredAsOnePatch(own, line.offset, fileKey, history) ? [] : own)];
          } catch (error) {
            console.error("[seorak/collector] codex tail: the local history cannot be read", error);
            rollBack(entry, beforeLine);
            onHeldUp?.();
            break;
          }
          const accepted: SessionEvent[] = [];
          let lineTokens: SessionEvent | null = pendingTokens;
          let lineQuota: SessionEvent | null = pendingQuota;
          let lineStart = false;
          let refused = false;
          for (const event of events) {
            if (event.kind === "session.tokens") {
              lineTokens = event;
              continue;
            }
            if (event.kind === "agent.quota") {
              lineQuota =
                fileAccountRef !== undefined
                  ? { ...event, accountRef: fileAccountRef }
                  : event;
              continue;
            }
            let candidate = event;
            if (candidate.kind === "session.start" && fileAccountRef !== undefined) {
              candidate = { ...candidate, accountRef: fileAccountRef };
            }
            if (
              candidate.kind === "session.start" &&
              candidate.startedIntoFullMachine === undefined &&
              isLiveRow(candidate.at, nowMs)
            ) {
              const startedIntoFullMachine = readLiveMachineFullState();
              if (startedIntoFullMachine !== undefined) {
                candidate = { ...candidate, startedIntoFullMachine };
              }
            }
            try {
              checkEmittable(candidate);
            } catch (error) {
              if (error instanceof EmitAllowlistError) {
                // The tripwire caught a would-be leak: drop the event (nothing
                // shipped, the safe direction), advance past the row, and be LOUD.
                console.error(`[seorak/collector] codex tail: ${error.message}`);
                continue;
              }
              refused = true;
              break;
            }
            accepted.push(candidate);
            if (candidate.kind === "session.start") {
              lineStart = true;
            }
          }
          if (refused) {
            // Stop BEFORE this row, with the state it was parsed against: the
            // next tick re-parses it into the same events.
            rollBack(entry, beforeLine);
            break;
          }
          if (endsAQuarter(pendingTokens, lineTokens)) addReading(batch, pendingTokens, "codex");
          batch.push(...accepted);
          pendingTokens = lineTokens;
          pendingQuota = lineQuota;
          if (lineStart) {
            startInBatch = true;
            entry.startEmitted = true;
          }
          committedOffset = line.offset + line.byteSpan;
          committedRow = line.raw;
        }
        if (otherSession) {
          // Another conversation took the file's place. It is read from its first row.
          rollBack(entry, { ...initialCodexFileState(), offset: 0 });
          dirty = true;
          continue;
        }

        // The surviving snapshots ride the same commit, after the rows that fed
        // them, including when a refused row stopped the batch early: the cursor
        // still moves past the token rows before it, so dropping the snapshot here
        // would strand those tokens in the persisted accumulator until the
        // session's next token_count row. Both ids are file coordinates, so a
        // re-read re-derives them and the PK collapses the duplicate. A failed
        // commit rolls the walk back with everything else, so the next tick
        // re-derives the same snapshot rather than losing it.
        addReading(batch, pendingTokens, "codex");
        addReading(batch, pendingQuota, "codex");

        try {
          await appendEvents(
            batch,
            undefined,
            fileAccountRef !== undefined ? { fallbackAccountRef: fileAccountRef } : undefined,
          ); // durable BEFORE the cursor moves
        } catch (error) {
          // Disk trouble: none of the batch is durable. Roll the adapter state
          // back with the cursor, so the next tick re-parses every row into the
          // same events and the PK absorbs anything already shipped.
          rollBack(entry, beforeBatch);
          console.error(`[seorak/collector] codex tail: append failed on ${basename(path)}`, error);
          onHeldUp?.();
          continue;
        }
        fileEmitted = batch.length;
        if (committedOffset !== beforeBatch.offset || startInBatch) {
          entry.offset = committedOffset;
          if (committedRow !== undefined) entry.mark = markOf(committedRow);
          dirty = true;
        }
        if (committedOffset !== beforeBatch.offset && committedOffset < size) {
          rowsLeft = true;
          await nextTurn(); // also after a batch without an event, which waited for nothing
        }
      } catch (error) {
        console.error(`[seorak/collector] codex tail failed on ${basename(path)}`, error);
        continue;
      } finally {
        history.close();
      }
    }

    if (
      caughtUp &&
      entry.startEmitted &&
      entry.sessionId !== null &&
      entry.lastActivityAt !== undefined
    ) {
      // Half a row at the end is activity too, and only the file's own time dates it.
      const halfRow = size > entry.offset;
      const quietMs =
        nowMs - Math.max(Date.parse(entry.lastActivityAt), halfRow ? mtimeMs : -Infinity);
      const ended = entry.inferredEndOffset === entry.offset;
      const unanswered = Object.values(entry.pendingCalls).some(isUnstored);
      const releaseDue = quietMs >= HELD_CALL_LIMIT_MS && unanswered;
      if (
        quietMs >= ABANDONED_THRESHOLD_MS &&
        (!ended || releaseDue) &&
        !isOlderCopy(state.files, path)
      ) {
        const beforeEnd = structuredClone(entry);
        // The last row of a killed session does not say when it ended. Found late, it gets no
        // delta, because the commits since are not all its own.
        const foundLate = halfRow && quietMs >= ABANDONED_THRESHOLD_MS + LIVE_GRACE_MS;
        const asked = await awaitSteps(
          repoAtEnd(
            entry.cwd,
            entry.sessionId,
            ended || foundLate
              ? undefined
              : {
                  sessionId: entry.sessionId,
                  eventId: codexEventId(entry.sessionId, `${fileKey}:delta:${entry.offset}`),
                  at: nowIso,
                  ...(entry.startSha !== undefined ? { startSha: entry.startSha } : {}),
                  ...(entry.startGitContext !== undefined
                    ? { startGitContext: entry.startGitContext }
                    : {}),
                  quietSinceMs: nowMs - quietMs,
                  open: halfRow || unanswered,
                },
            ends,
            stop,
          ),
        );
        if (asked === null) {
          emitted += fileEmitted;
          continue; // the next tick ends it
        }
        const { repo, delta } = asked;
        // Before the release, so that what is released counts too.
        if (entry.receipt === null) await recountReceipt(path, entry);
        const idleEvents: SessionEvent[] = releaseDue
          ? releaseAbandonedCalls(entry, fileKey, true)
          : [];
        if (delta !== undefined) idleEvents.push(delta);
        const integrity = buildCodexSessionIntegrity(
          entry.sessionId,
          ended ? `${fileKey}:released` : fileKey,
          entry.offset,
          ended || foundLate ? lateReceiptAt(nowMs - quietMs, ended) : nowIso,
          entry,
          repo,
        );
        if (integrity !== null) idleEvents.push(integrity);

        const validIdle: SessionEvent[] = [];
        for (const ev of idleEvents) {
          try {
            checkEmittable(ev);
            validIdle.push(ev);
          } catch (error) {
            console.error(
              `[seorak/collector] codex tail: idle ${ev.kind} refused: ${(error as Error).message}`,
            );
          }
        }
        if (validIdle.length > 0 || idleEvents.length === 0) {
          try {
            await appendEvents(validIdle);
            entry.inferredEndOffset = entry.offset;
            fileEmitted += validIdle.length;
            dirty = true;
          } catch (error) {
            rollBack(entry, beforeEnd);
            console.error(
              `[seorak/collector] codex tail: idle append failed on ${basename(path)}`,
              error,
            );
          }
        }
      }
    }

    emitted += fileEmitted;
  }

  if (reset) {
    // An unrecognized version is named, because that reset is not corruption:
    // it is this build refusing to guess at a shape a newer writer produced, and
    // the version is the one fact that tells the reader which build to look at.
    const version =
      unrecognizedVersion === null ? "" : ` (unrecognized state version ${unrecognizedVersion})`;
    const readOn = resetCaptured === 0 ? "" : `, ${resetCaptured} captured before and read on when resumed`;
    console.warn(
      `[seorak/collector] codex tail: state reset${version}, ${resetSkipped} idle file(s) classified historical${readOn}`,
    );
  }

  // Prune the entries of files that no longer exist (Codex cleanups / user rm, a removed home,
  // a root taken out of the setting), after some days in which they can come back.
  const present = new Set([...seen].map(rolloutName));
  for (const [path, entry] of Object.entries(state.files)) {
    if (!isGone(path)) continue;
    const standsElsewhere = present.has(rolloutName(path));
    const others = (followers.get(rolloutName(path)) ?? []).filter((other) => !isGone(other.path)).map((other) => other.entry);
    const isWatched = watched.some((root) => path.startsWith(root.endsWith(sep) ? root : root + sep));
    if (keepsPlace(entry, nowMs, { others, standsElsewhere, isWatched })) {
      if (entry.goneSince !== undefined) continue;
      entry.goneSince = nowIso;
    } else {
      delete state.files[path];
      stuckLogged.delete(path);
    }
    dirty = true;
  }

  // Not while the cursors cannot be saved: the next tick would read the same rows again.
  const saved = !dirty || persistState(state);
  if (rowsLeft) (saved ? onRowsLeft : onHeldUp)?.();
  return emitted;
}
