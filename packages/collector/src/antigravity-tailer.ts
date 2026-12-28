/**
 * antigravity-tailer.ts — passive daemon tailer over Google Antigravity
 * conversation transcripts (`~/.gemini/antigravity` and `~/.gemini/antigravity-cli`).
 *
 * Discovers `<root>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`,
 * enriches session lineage and workspace cwd from optional `<root>/conversation_summaries.db`
 * (`DatabaseSync(..., { readOnly: true })`), persists byte watermarks and running
 * token/integrity state in `~/.seorak/antigravity-tail.json`, and emits
 * deterministic `session.delta` + `session.integrity` once a session has been
 * idle for >= `ABANDONED_THRESHOLD_MS` (30 minutes), at EOF, in front of the tool
 * calls that were still running when it stopped, or in front of half a row.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, normalize, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { DatabaseSync } from "./sqlite.ts";
import {
  ABANDONED_THRESHOLD_MS,
  type AccountRef,
  type GitContext,
  type SessionEvent,
} from "@seorak/types";
import {
  canonicalizeConfigDir,
  registeredAntigravityRoots,
} from "./accounts-registry.ts";
import {
  antigravityEventId,
  antigravityRowAt,
  antigravityRowKey,
  buildAntigravitySessionIntegrity,
  initialAntigravityFileState,
  antigravityLineSteps,
  parseAntigravityTranscriptLine,
  parseWorkspaceUriToCwd,
  settleAntigravityCalls,
  type AntigravityCallResult,
  type AntigravityConversationMetadata,
  type AntigravityFileState,
  type AntigravityModelTokens,
  type AntigravityPendingToolCall,
} from "./adapters/antigravity.ts";
import { addReading, EndsOfTick, endsAQuarter, repoAtEnd } from "./adapters/passive.ts";
import {
  sanitizeSessionId,
} from "./adapters/types.ts";
import { appendEvents, checkEmittable } from "./append.ts";
import {
  capturedSessions,
  forgetCapturedSessions,
  rowsWrittenOver,
  wentOnSince,
  type RowIds,
} from "./captured-sessions.ts";
import { readHeldCheck } from "./command-line/held-check.ts";
import { EmitAllowlistError } from "./emit.ts";
import { positiveIntOr } from "./env-numbers.ts";
import { readTailedReceipt } from "./integrity/receipt.ts";
import { awaitSteps, locateRepo, momentumEnabled } from "./git.ts";
import { finiteNonNeg, isPlainObject } from "./json-guards.ts";
import { readLiveMachineFullState } from "./machine-hardware.ts";
import { findEnclosingGitToplevel } from "./machine-observer.ts";
import { collectorDir, resolveEventLogPathContext } from "./paths.ts";
import { loadRegistry, registerRepo } from "./registry.ts";
import { diffAtEnd, noteEnd, noteRow, readDiffWhenQuiet } from "./tail-diff.ts";
import {
  READ_WINDOW_CAP_BYTES,
  addFollower,
  countsByWireModel,
  HELD_CALL_LIMIT_MS,
  areCounts,
  isLiveRow,
  isDate,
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

const MAX_ROWS_PER_TICK = positiveIntOr(
  process.env.SEORAK_ANTIGRAVITY_MAX_ROWS_PER_TICK,
  500,
);
const LIVE_GRACE_MS = 30 * 60 * 1000;
const READ_WINDOW_BYTES = 4 * 1024 * 1024;

/** Transcripts whose stuck cursor is logged. The condition recurs on every tick, so it
 *  logs once, and again only after the transcript was read on. In-memory: a daemon
 *  restart re-logs once, which is acceptable. Pruned with the file's state. */
const stuckLogged = new Set<string>();

/** How long new conversations wait for `conversation_summaries.db` while another program
 *  has it locked. A conversation gets its parent and repo from there when it starts, and
 *  only then. */
const SUMMARIES_WAIT_MS = 5 * 60 * 1000;

/** Since when the summaries of a root are locked. In-memory: a restart waits again. */
const summariesLockedSince = new Map<string, number>();

export const ANTIGRAVITY_TAIL_STATE_VERSION = 1;

export interface AntigravityTailFileEntry extends AntigravityFileState, FileCursor {}

export interface AntigravityTailState {
  version: number;
  activatedAt: string;
  /** Whether the history was asked for the transcripts that were written off. An older build
   *  wrote off recorded ones too, when it lost its state. */
  askedForSkipped?: boolean;
  files: Record<string, AntigravityTailFileEntry>;
  /** Parent lineage edges inferred from invoke_subagent, swarm, and run_workflow tool calls. */
  inferredParents?: Record<string, string>;
  /** Known workspace cwds per conversationId for fallback child inheritance. */
  inferredCwds?: Record<string, string>;
}

export interface AntigravityTailOptions {
  /** Override Antigravity root directories for hermetic tests. */
  antigravityDirs?: readonly string[];
  /** Override watermark state file path (defaults to `<SEORAK_DIR>/antigravity-tail.json`). */
  statePath?: string;
  /** Override collector state directory for event appends. */
  collectorDirectory?: string;
  /** Override current timestamp (ISO string or epoch ms). */
  nowIso?: string;
  nowMs?: number;
  /** Explicit activation timestamp for testing historical cutoffs. */
  activatedAt?: string;
  /** Ends the poll after the transcript it is at. The next poll reads the rest. */
  signal?: AbortSignal;
  /** Told when a transcript has rows left that the next poll can read at once. */
  onRowsLeft?: () => void;
  /** Told when rows wait for git or for the history. */
  onHeldUp?: () => void;
}

export function antigravityRoots(): string[] {
  const envRaw = process.env.SEORAK_ANTIGRAVITY_DIR;
  if (envRaw && envRaw.trim() !== "") {
    return envRaw
      .split(delimiter)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  const home = homedir();
  return [
    join(home, ".gemini", "antigravity"),
    join(home, ".gemini", "antigravity-cli"),
  ];
}

export function antigravityTailEnabled(): boolean {
  return process.env.SEORAK_ANTIGRAVITY !== "0";
}

export function antigravityTailStatePath(directory: string = collectorDir()): string {
  return join(directory, "antigravity-tail.json");
}

export function rehydratePendingToolCalls(raw: unknown): AntigravityPendingToolCall[] {
  if (!Array.isArray(raw)) return [];
  const out: AntigravityPendingToolCall[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    if (
      !finiteNonNeg(item.plannerOffset) ||
      !finiteNonNeg(item.callIndex) ||
      !isDate(item.at) ||
      typeof item.rawTool !== "string" ||
      typeof item.toolName !== "string"
    ) {
      continue;
    }
    const { verificationKind, check: saved, ...call } = item;
    const check = readHeldCheck(saved, verificationKind);
    out.push({
      ...(call as unknown as AntigravityPendingToolCall),
      ...(check !== undefined ? { check } : {}),
    });
  }
  return out;
}

/** An older build saved only whether the command failed. */
function commandEndOf(saved: Record<string, unknown>): Pick<AntigravityCallResult, "commandEnd"> {
  const { commandEnd, commandErrored } = saved;
  if (commandEnd === "failed" || Number.isInteger(commandEnd)) {
    return { commandEnd: commandEnd as number | "failed" };
  }
  return typeof commandErrored === "boolean" ? { commandEnd: commandErrored ? "failed" : 0 } : {};
}

function rehydrateCallResults(raw: unknown): AntigravityCallResult[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): AntigravityCallResult[] => {
    if (!isPlainObject(item) || typeof item.at !== "string") return [];
    if (typeof item.statusErrored !== "boolean") return [];
    const childIds = Array.isArray(item.childIds)
      ? item.childIds.flatMap((id) => sanitizeSessionId(id) ?? [])
      : [];
    return [
      {
        at: item.at,
        statusErrored: item.statusErrored,
        ...(typeof item.step === "number" ? { step: item.step } : {}),
        ...commandEndOf(item),
        ...(childIds.length > 0 ? { childIds } : {}),
      },
    ];
  });
}

const VALID_GIT_CONTEXTS = new Set([
  "no-repo",
  "clean",
  "dirty-at-start",
  "detached",
  "no-remote",
]);

const TOKEN_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens"] as const;

const isWholeList = (raw: unknown, read: (raw: unknown) => unknown[]): boolean =>
  Array.isArray(raw) && read(raw).length === raw.length;

/** Whether a build can have written this entry. */
const isWhole = (raw: Record<string, unknown>): boolean =>
  isWholeEntry(
    raw,
    {
      lastActivityAt: (value) => value === null || isDate(value),
      tokensByModel: (value) => areCounts(value, TOKEN_FIELDS),
      pendingToolCalls: (value) => isWholeList(value, rehydratePendingToolCalls),
    },
    {
      callResults: (value) => isWholeList(value, rehydrateCallResults),
      startGitContext: (value) => VALID_GIT_CONTEXTS.has(value as string),
    },
  );

/** <brain>/<conversation-id>/.system_generated/logs/transcript.jsonl */
const idOfTranscript = (path: string): string => basename(dirname(dirname(dirname(path))));

interface LoadedState {
  state: AntigravityTailState;
  reset: boolean;
  /** Whether an entry was left out because it is damaged. */
  damaged: boolean;
}

function readState(statePath: string, defaultActivatedAt: string): LoadedState {
  const fresh = (): LoadedState => ({
    state: {
      version: ANTIGRAVITY_TAIL_STATE_VERSION,
      activatedAt: defaultActivatedAt,
      askedForSkipped: true,
      files: {},
      inferredParents: {},
      inferredCwds: {},
    },
    reset: true,
    damaged: false,
  });

  const parsed = readTailState(statePath);
  if (parsed === undefined) return fresh();

  if (
    parsed.version !== ANTIGRAVITY_TAIL_STATE_VERSION ||
    typeof parsed.activatedAt !== "string" ||
    !Number.isFinite(Date.parse(parsed.activatedAt)) ||
    !isPlainObject(parsed.files)
  ) {
    return fresh();
  }

  const files: Record<string, AntigravityTailFileEntry> = {};
  let damaged = false;
  for (const [filePath, val] of Object.entries(parsed.files)) {
    if (!isPlainObject(val) || !isWhole(val)) {
      forgetCapturedSessions(statePath); // it is looked for in the history
      damaged = true;
      continue;
    }
    const entry: AntigravityTailFileEntry = {
      offset: val.offset as number,
      sessionId: typeof val.sessionId === "string" ? val.sessionId : null,
      startOffset: finiteNonNeg(val.startOffset) ? val.startOffset : null,
      startEmitted: val.startEmitted === true,
      skip: val.skip === true,
      lastActivityAt: typeof val.lastActivityAt === "string" ? val.lastActivityAt : null,
      tokensByModel: countsByWireModel<AntigravityModelTokens>(val.tokensByModel, TOKEN_FIELDS),
      pendingToolCalls: rehydratePendingToolCalls(val.pendingToolCalls),
      callResults: rehydrateCallResults(val.callResults),
      receipt: readTailedReceipt(val.receipt, isUnread(val)),
      ...readFileCursor(val),
    };
    if (typeof val.cwd === "string") entry.cwd = val.cwd;
    if (typeof val.startSha === "string" || val.startSha === null) {
      entry.startSha = val.startSha;
    }
    if (typeof val.startGitContext === "string" && VALID_GIT_CONTEXTS.has(val.startGitContext)) {
      entry.startGitContext = val.startGitContext as GitContext;
    }
    files[filePath] = entry;
  }

  const inferredParents: Record<string, string> = {};
  if (isPlainObject(parsed.inferredParents)) {
    for (const [childKey, parentVal] of Object.entries(parsed.inferredParents)) {
      const childId = sanitizeSessionId(childKey);
      const parentId = sanitizeSessionId(parentVal);
      if (childId && parentId && childId !== parentId) {
        inferredParents[childId] = parentId;
      }
    }
  }

  const inferredCwds: Record<string, string> = {};
  if (isPlainObject(parsed.inferredCwds)) {
    for (const [convKey, cwdVal] of Object.entries(parsed.inferredCwds)) {
      const convId = sanitizeSessionId(convKey);
      if (convId && typeof cwdVal === "string" && cwdVal.length > 0) {
        inferredCwds[convId] = cwdVal;
      }
    }
  }

  return {
    state: {
      version: ANTIGRAVITY_TAIL_STATE_VERSION,
      activatedAt: parsed.activatedAt,
      askedForSkipped: parsed.askedForSkipped === true,
      files,
      inferredParents,
      inferredCwds,
    },
    reset: false,
    damaged,
  };
}

function writeState(statePath: string, state: AntigravityTailState): void {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify({ ...state, version: ANTIGRAVITY_TAIL_STATE_VERSION }),
    { encoding: "utf8", flush: true }, // a power cut would leave the file empty
  );
  renameSync(tmp, statePath);
}

interface RawSummaryRow {
  conversation_id?: unknown;
  workspace_uris?: unknown;
  parent_conversation_id?: unknown;
  nesting_depth?: unknown;
  status?: unknown;
}

/**
 * Read conversation metadata from `<root>/conversation_summaries.db` strictly
 * read-only. Returns an empty map if the database is absent or uses a different schema,
 * and NULL when another program has it locked: what it holds is then unknown.
 */
function readConversationSummaries(
  root: string,
): Map<string, AntigravityConversationMetadata> | null {
  const result = new Map<string, AntigravityConversationMetadata>();
  const dbPath = join(root, "conversation_summaries.db");
  if (!existsSync(dbPath)) return result;

  let db: DatabaseSync | undefined;
  let rows: RawSummaryRow[] = [];
  try {
    const readOnlyOptions = {
      readOnly: true,
    } as unknown as ConstructorParameters<typeof DatabaseSync>[1];
    db = new DatabaseSync(dbPath, readOnlyOptions);
    rows = db
      .prepare(
        "SELECT conversation_id, workspace_uris, parent_conversation_id, nesting_depth, status FROM conversation_summaries",
      )
      .all() as RawSummaryRow[];
  } catch (error) {
    return isLocked(error) ? null : result;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on read-only handle.
    }
  }

  const byId = new Map<
    string,
    {
      cwd?: string;
      parentId?: string;
      nestingDepth?: number;
      status?: string;
    }
  >();

  for (const row of rows) {
    const id = sanitizeSessionId(row.conversation_id);
    if (!id) continue;
    const cwd = parseWorkspaceUriToCwd(row.workspace_uris);
    const parentId = sanitizeSessionId(row.parent_conversation_id);
    const nestingDepth =
      typeof row.nesting_depth === "number" &&
      Number.isInteger(row.nesting_depth) &&
      row.nesting_depth >= 0
        ? row.nesting_depth
        : undefined;
    const status = typeof row.status === "string" ? row.status : undefined;
    byId.set(id, {
      ...(cwd !== undefined ? { cwd } : {}),
      ...(parentId !== undefined && parentId !== id ? { parentId } : {}),
      ...(nestingDepth !== undefined ? { nestingDepth } : {}),
      ...(status !== undefined ? { status } : {}),
    });
  }

  for (const [id, info] of byId.entries()) {
    const meta: AntigravityConversationMetadata = { conversationId: id };
    if (info.status !== undefined) meta.status = info.status;

    // Walk parent chain to resolve rootSessionId, depth, and fallback workspace cwd.
    let resolvedCwd = info.cwd;
    if (info.parentId !== undefined) {
      meta.parentSessionId = info.parentId;
      const visited = new Set<string>([id]);
      let cursor: string | undefined = info.parentId;
      let rootId = info.parentId;
      let walkedDepth = 0;
      while (cursor !== undefined && !visited.has(cursor) && walkedDepth < 64) {
        visited.add(cursor);
        walkedDepth += 1;
        rootId = cursor;
        const parentRow = byId.get(cursor);
        if (!parentRow) break;
        if (resolvedCwd === undefined && parentRow.cwd !== undefined) {
          resolvedCwd = parentRow.cwd;
        }
        cursor = parentRow.parentId;
      }
      meta.rootSessionId = rootId;
      meta.depth =
        info.nestingDepth !== undefined && info.nestingDepth > 0
          ? info.nestingDepth
          : walkedDepth;
    }
    if (resolvedCwd !== undefined) meta.cwd = resolvedCwd;
    result.set(id, meta);
  }

  return result;
}

interface DiscoveredTranscript {
  conversationId: string;
  transcriptPath: string;
  root: string;
  metadata?: AntigravityConversationMetadata;
}

/** A transcript row's own time in epoch ms, or undefined when it carries none. */
function rowTimestampMs(row: Record<string, unknown>): number | undefined {
  const at = antigravityRowAt(row);
  return at === null ? undefined : Date.parse(at);
}

function peekFirstTimestampMs(path: string): number {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(4096);
    const read = readSync(fd, buf, 0, buf.length, 0);
    if (read <= 0) return Number.POSITIVE_INFINITY;
    const chunk = buf.subarray(0, read).toString("utf8");
    const nl = chunk.indexOf("\n");
    const firstLine = nl >= 0 ? chunk.slice(0, nl) : chunk;
    const parsed = JSON.parse(firstLine) as Record<string, unknown>;
    return rowTimestampMs(parsed) ?? Number.POSITIVE_INFINITY;
  } catch {
    // Ignore parse/read errors on partial first lines; fallback to mtime ordering.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
  return Number.POSITIVE_INFINITY;
}

function resolveEffectiveMetadata(
  conversationId: string,
  summaryById: ReadonlyMap<string, AntigravityConversationMetadata>,
  inferredParents: Readonly<Record<string, string>>,
  inferredCwds: Readonly<Record<string, string>>,
): AntigravityConversationMetadata | undefined {
  const summary = summaryById.get(conversationId);
  const directParent =
    summary?.parentSessionId ??
    (inferredParents[conversationId] !== conversationId
      ? inferredParents[conversationId]
      : undefined);

  let resolvedCwd = summary?.cwd ?? inferredCwds[conversationId];
  let rootSessionId = summary?.rootSessionId;
  let depth = summary?.depth;

  if (directParent !== undefined) {
    const visited = new Set<string>([conversationId]);
    let cursor: string | undefined = directParent;
    let walkedRoot = directParent;
    let walkedDepth = 0;
    while (cursor !== undefined && !visited.has(cursor) && walkedDepth < 64) {
      visited.add(cursor);
      walkedDepth += 1;
      walkedRoot = cursor;
      const parentSummary = summaryById.get(cursor);
      if (resolvedCwd === undefined) {
        resolvedCwd = parentSummary?.cwd ?? inferredCwds[cursor];
      }
      cursor = parentSummary?.parentSessionId ?? inferredParents[cursor];
    }
    if (rootSessionId === undefined) rootSessionId = walkedRoot;
    if (depth === undefined) depth = walkedDepth;
  }

  if (
    summary === undefined &&
    directParent === undefined &&
    resolvedCwd === undefined
  ) {
    return undefined;
  }

  return {
    conversationId,
    ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
    ...(directParent !== undefined ? { parentSessionId: directParent } : {}),
    ...(rootSessionId !== undefined ? { rootSessionId } : {}),
    ...(depth !== undefined ? { depth } : {}),
    ...(summary?.status !== undefined ? { status: summary.status } : {}),
  };
}

interface RootListing {
  discovered: DiscoveredTranscript[];
  /** Folders and transcripts that could not be looked at (unmounted, unreadable). That is
   *  "unknown", NOT "gone", so the caller must not prune the cursors there. */
  unlisted: string[];
  summariesLocked: boolean;
}

function isAbsent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Every transcript under one brain folder. */
function discoverTranscriptsInRoot(root: string): RootListing {
  const brainDir = join(root, "brain");
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return { discovered: [], unlisted: [brainDir], summariesLocked: false };
  }

  const summaries = readConversationSummaries(root);
  const unlisted: string[] = [];
  const discovered: DiscoveredTranscript[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const conversationId = sanitizeSessionId(entry.name);
    if (!conversationId) continue;
    const transcriptPath = join(
      brainDir,
      conversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    try {
      statSync(transcriptPath);
    } catch (error) {
      if (!isAbsent(error)) unlisted.push(transcriptPath);
      continue;
    }
    const metadata = summaries?.get(conversationId);
    discovered.push({
      conversationId,
      transcriptPath,
      root,
      ...(metadata !== undefined ? { metadata } : {}),
    });
  }

  return { discovered, unlisted, summariesLocked: summaries === null };
}

interface ReadLine {
  text: string;
  raw: Buffer;
  offset: number;
  byteSpan: number;
}

/** `drained` says that no finished row is left behind `lines`. Half a row can be. */
function readCompleteLines(
  path: string,
  offset: number,
  size: number,
  maxRows: number,
): { lines: ReadLine[]; drained: boolean; stuck: boolean } {
  const remaining = size - offset;
  if (remaining <= 0) return { lines: [], drained: true, stuck: false };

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
      if (toRead >= remaining) return { lines: [], drained: true, stuck: false };
      if (window >= READ_WINDOW_CAP_BYTES) return { lines: [], drained: false, stuck: true };
      window *= 2;
      continue;
    }
    const lines: ReadLine[] = [];
    let lineStart = 0;
    while (lines.length < maxRows) {
      const nl = chunk.indexOf(0x0a, lineStart);
      if (nl === -1) break;
      lines.push({
        text: chunk.subarray(lineStart, nl).toString("utf8"),
        raw: chunk.subarray(lineStart, nl + 1),
        offset: offset + lineStart,
        byteSpan: nl - lineStart + 1,
      });
      lineStart = nl + 1;
    }
    return {
      lines,
      drained: toRead >= remaining && chunk.indexOf(0x0a, lineStart) === -1,
      stuck: false,
    };
  }
}

/** Where the cursor stands once `lines` are read. */
function restAfter(lines: readonly ReadLine[], offset: number): number {
  const last = lines.at(-1);
  return last === undefined ? offset : last.offset + last.byteSpan;
}

function parseRow(text: string): Record<string, unknown> {
  try {
    const row: unknown = JSON.parse(text);
    return isPlainObject(row) ? row : {};
  } catch {
    return {};
  }
}

/**
 * The first row of a tool call that still runs, or -1. Its result replaces the row or
 * comes in a later one of the same step, so the cursor stays in front of it. The next
 * response or prompt ends the wait: the agent went on without the result.
 */
function firstRunningRow(rows: readonly Record<string, unknown>[]): number {
  let first = -1;
  const stepsAfter = new Set<unknown>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const { type, status, step_index: step } = rows[i]!;
    if (type === "PLANNER_RESPONSE" || type === "USER_INPUT") break;
    if (type !== "GENERIC") continue;
    if (status === "RUNNING" && !stepsAfter.has(step)) first = i;
    if (step !== undefined) stepsAfter.add(step);
  }
  return first;
}

/**
 * Earn the receipt again from the rows before the cursor, for state that a build with
 * other counts, or none, left behind. The rows are parsed against a state of their own
 * and their events dropped: they are stored already. Nothing changes when a row cannot
 * be read, because a receipt over part of a run would claim to cover all of it.
 */
async function recountReceipt(
  path: string,
  conversationId: string,
  entry: AntigravityTailFileEntry,
  metadata: Parameters<typeof parseAntigravityTranscriptLine>[4],
): Promise<void> {
  if (entry.cuts !== undefined) return; // the file no longer holds every row of the run
  const counted = { ...initialAntigravityFileState(), startEmitted: true };
  try {
    for (let offset = 0; offset < entry.offset; ) {
      const { lines } = readCompleteLines(path, offset, entry.offset, MAX_ROWS_PER_TICK);
      const last = lines.at(-1);
      if (last === undefined) return;
      for (const line of lines) {
        parseAntigravityTranscriptLine(line.text, line.offset, conversationId, counted, metadata);
      }
      offset = last.offset + last.byteSpan;
      await nextTurn(); // the dashboard is answered between two parts
    }
  } catch (error) {
    console.error("[seorak/collector] antigravity tail: receipt not counted again", error);
    return;
  }
  entry.receipt = counted.receipt;
}

/** The ids of the events of a row, as the adapter makes them. */
const transcriptRowIds = (conversationId: string): RowIds => (_path, offset, text) => {
  const row = parseRow(text);
  const anchors: string[] = [];
  if (row.type === "USER_INPUT") {
    anchors.push(`prompt:${offset}`, `prompt:${offset}:step:${row.step_index}`);
  } else if (row.type === "PLANNER_RESPONSE") {
    anchors.push(`tokens:${offset}`);
    const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
    anchors.push(...calls.map((_, index) => `tool:${offset}:${index}`));
  }
  const atMs = rowTimestampMs(row);
  return {
    times: atMs === undefined ? [] : [atMs],
    ids: anchors.map((anchor) => antigravityEventId(conversationId, anchor)),
  };
};

/**
 * Register the repositories that hold `folders`, each with the time of the last edit in it.
 * One takes git several commands, so it is looked up once. Returns false when `stop` came
 * before the last one.
 */
async function registerEditedRepos(
  folders: ReadonlyMap<string, string>,
  stop: AbortSignal,
): Promise<boolean> {
  if (!momentumEnabled()) return true;
  const toplevels = new Map<string, string>();
  for (const [folder, at] of folders) {
    try {
      const toplevel = findEnclosingGitToplevel(realpathSync.native(folder));
      if (toplevel !== null && at > (toplevels.get(toplevel) ?? "")) toplevels.set(toplevel, at);
    } catch {
      // The folder is gone, and git cannot be asked in it.
    }
  }
  for (const [toplevel, at] of toplevels) {
    const before = loadRegistry();
    const located = await awaitSteps(locateRepo(toplevel, stop));
    if (stop.aborted) return false;
    if (located !== null && momentumEnabled()) registerRepo(located, at, before);
  }
  return true;
}

export async function pollAntigravityOnce(
  options: AntigravityTailOptions = {},
): Promise<number> {
  const stop = options.signal ?? new AbortController().signal;
  const nowMs =
    options.nowMs ??
    (options.nowIso !== undefined ? Date.parse(options.nowIso) : Date.now());
  const nowIso =
    options.nowIso ?? new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();

  const targetCollectorDir = options.collectorDirectory ?? collectorDir();
  const statePath = options.statePath ?? antigravityTailStatePath(targetCollectorDir);
  const logPaths = resolveEventLogPathContext(targetCollectorDir);
  const registeredRoots = registeredAntigravityRoots(targetCollectorDir);
  const roots = (() => {
    const base = options.antigravityDirs ? [...options.antigravityDirs] : antigravityRoots();
    if (options.antigravityDirs) return base;
    const merged = new Set(base);
    for (const profile of registeredRoots) {
      merged.add(profile.configDir);
    }
    return [...merged];
  })();
  const sortedRegisteredRoots = [...registeredRoots].sort(
    (a, b) => b.configDir.length - a.configDir.length,
  );
  const resolveAntigravityAccountRef = (transcriptPath: string): AccountRef | undefined => {
    const canonicalPath = canonicalizeConfigDir(transcriptPath);
    for (const profile of sortedRegisteredRoots) {
      const canonicalDir = canonicalizeConfigDir(profile.configDir);
      if (
        canonicalPath === canonicalDir ||
        canonicalPath.startsWith(`${canonicalDir}${sep}`)
      ) {
        return profile.accountRef;
      }
    }
    return undefined;
  };

  const defaultActivatedAt =
    options.activatedAt ??
    (options.antigravityDirs !== undefined ? "1970-01-01T00:00:00.000Z" : nowIso);

  const { state, reset, damaged } = readState(statePath, defaultActivatedAt);
  const activatedAtMs = Date.parse(state.activatedAt);
  const unlisted: string[] = [];
  let dirty = reset || damaged;
  let emitted = 0;
  let rowsLeft = false;
  const ends = new EndsOfTick();
  // Transcripts that a re-minted activation turned into history: a capture loss
  // for any that were mid-tail, so the reset is logged with their number.
  let resetSkipped = 0;
  let resetCaptured = 0;
  if (reset) forgetCapturedSessions(statePath);

  const inferredParents = (state.inferredParents ??= {});
  const inferredCwds = (state.inferredCwds ??= {});
  const summaryById = new Map<string, AntigravityConversationMetadata>();
  const discoveredAll: DiscoveredTranscript[] = [];
  const waitingRoots = new Set<string>();
  let summariesUnknown = false;
  for (const root of roots) {
    const found = discoverTranscriptsInRoot(root);
    unlisted.push(...found.unlisted);
    if (found.summariesLocked) {
      const since = summariesLockedSince.get(root) ?? nowMs;
      summariesLockedSince.set(root, since);
      summariesUnknown = true;
      if (nowMs - since < SUMMARIES_WAIT_MS) waitingRoots.add(root);
    } else {
      summariesLockedSince.delete(root);
    }
    for (const item of found.discovered) {
      if (item.metadata !== undefined) {
        summaryById.set(item.conversationId, item.metadata);
      }
      discoveredAll.push(item);
    }
  }

  // Process already-started transcripts first (so active parents tail newly
  // appended GENERIC spawn results before newly discovered children emit
  // session.start), then order by known depth, first transcript timestamp, and ID.
  const sortOrder = new Map<
    string,
    { startedRank: number; depth: number; firstTs: number }
  >();
  for (const item of discoveredAll) {
    const eff = resolveEffectiveMetadata(
      item.conversationId,
      summaryById,
      inferredParents,
      inferredCwds,
    );
    const existing = state.files[item.transcriptPath];
    // A skipped transcript emits nothing, so its place in the order is not worth
    // opening it on every tick.
    const firstTs = existing?.skip
      ? Number.POSITIVE_INFINITY
      : peekFirstTimestampMs(item.transcriptPath);
    sortOrder.set(item.transcriptPath, {
      startedRank: existing?.startEmitted ? 0 : 1,
      depth: eff?.depth ?? (eff?.parentSessionId ? 1 : 0),
      firstTs: Number.isFinite(firstTs) ? firstTs : Number.POSITIVE_INFINITY,
    });
  }
  discoveredAll.sort((a, b) => {
    const sa = sortOrder.get(a.transcriptPath)!;
    const sb = sortOrder.get(b.transcriptPath)!;
    return (
      sa.startedRank - sb.startedRank ||
      sa.depth - sb.depth ||
      sa.firstTs - sb.firstTs ||
      (a.conversationId < b.conversationId
        ? -1
        : a.conversationId > b.conversationId
          ? 1
          : 0)
    );
  });

  // Every transcript that exists, also those that a stop leaves for the next poll.
  const seen = new Set(discoveredAll.map((item) => item.transcriptPath));

  let captured = new Map<string, number>();
  if (
    state.askedForSkipped !== true ||
    discoveredAll.some((item) => state.files[item.transcriptPath] === undefined)
  ) {
    try {
      if (state.askedForSkipped !== true) forgetCapturedSessions(statePath);
      captured = capturedSessions(statePath, targetCollectorDir, "antigravity");
      if (state.askedForSkipped !== true) {
        // They are read on like those of a lost state.
        for (const [path, { skip }] of Object.entries(state.files)) {
          if (skip && captured.has(idOfTranscript(path))) delete state.files[path];
        }
        state.askedForSkipped = true;
        dirty = true;
      }
    } catch (error) {
      // Without the history no event can be stored either. The next poll begins again here, with
      // the activation of this one: a later one would leave out what ran now and is quiet then.
      console.error("[seorak/collector] antigravity tail: the local history cannot be read", error);
      try {
        if (reset) writeState(statePath, state);
      } catch (unsaved) {
        console.error("[seorak/collector] antigravity tail: state persist failed", unsaved);
      }
      options.onHeldUp?.();
      return 0;
    }
  }

  // Never one under a root whose listing failed this tick. One root's bad listing protects
  // only that root.
  const underUnlisted = (path: string): boolean =>
    unlisted.some((unknown) => path === unknown || path.startsWith(unknown + sep));
  const isGone = (path: string): boolean => !seen.has(path) && !underUnlisted(path);
  const followers: Parameters<typeof addFollower<AntigravityTailFileEntry>>[0] = new Map();
  for (const [path, entry] of Object.entries(state.files)) {
    if (entry.sessionId !== null) addFollower(followers, entry.sessionId, path, entry);
  }

  for (const item of discoveredAll) {
    const { conversationId, transcriptPath } = item;
    const metadata = resolveEffectiveMetadata(
      conversationId,
      summaryById,
      inferredParents,
      inferredCwds,
    );

    let mtimeMs: number;
    let size: number;
    try {
      const st = statSync(transcriptPath);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      continue;
    }

    let entry = state.files[transcriptPath];
    const isNew = entry === undefined;
    if (waitingRoots.has(item.root) && !entry?.startEmitted && !entry?.skip) {
      options.onHeldUp?.();
      continue;
    }
    if (!entry) {
      const historical =
        !Number.isFinite(activatedAtMs) || mtimeMs < activatedAtMs - LIVE_GRACE_MS;
      const others = followers.get(conversationId) ?? [];
      try {
        const carried = carriedOver(others, transcriptPath, size, isGone);
        const isStored = captured.has(conversationId) || others.some((other) => !other.entry.skip);
        const lost = isStored && carried === undefined;
        const unread = lost && wentOnSince(captured.get(conversationId), mtimeMs);
        if (lost && historical && !unread) {
          // When it is resumed it is no longer idle, and is read again from its first row: the
          // ids of its events are the same, so nothing is stored twice.
          if (reset) resetCaptured += 1;
          continue;
        }
        if (lost && options.signal?.aborted) continue;
        const compare = (file: string): Promise<number | null> =>
          rowsWrittenOver(targetCollectorDir, conversationId, file, [], transcriptRowIds(conversationId), options.signal);
        const writtenOver = lost ? await compare(transcriptPath) : 0;
        const longer = writtenOver === null ? longerOne(others, transcriptPath, size, isGone) : undefined;
        const givenUp = writtenOver === null && (longer === undefined || (await compare(longer)) !== 0);
        if (lost && options.signal?.aborted) continue;
        if (writtenOver) {
          console.error(
            `[seorak/collector] antigravity tail: ${writtenOver} stored rows of ${conversationId} were written over since; those that stand there now are left out`,
          );
        }
        if (givenUp) {
          console.error(
            `[seorak/collector] antigravity tail: ${conversationId} was cut since it was captured, and the state that would tell its new rows from the stored ones is lost; not reading on`,
          );
        }
        if (carried?.movedFrom !== undefined) delete state.files[carried.movedFrom];
        entry =
          carried?.entry ??
          ((historical && !unread) || givenUp
            ? { ...initialAntigravityFileState(), skip: true, offset: size }
            : { ...initialAntigravityFileState(), offset: 0 });
      } catch (error) {
        if (isLocked(error)) options.onHeldUp?.();
        console.error("[seorak/collector] antigravity tail failed", error);
        continue;
      }
      if (entry.skip && reset) resetSkipped += 1;
      state.files[transcriptPath] = entry;
      addFollower(followers, conversationId, transcriptPath, entry);
      dirty = true;
    }
    if (entry.goneSince !== undefined) {
      delete entry.goneSince;
      dirty = true;
    }
    // Only after what is new was dated: by the next poll a transcript from before the
    // activation can have been resumed, and would be read from its first byte.
    if (options.signal?.aborted) continue;

    if (entry.skip) {
      if (size > entry.offset) {
        entry.offset = size;
        dirty = true;
      }
      continue;
    }

    if (metadata?.cwd && !entry.cwd) {
      entry.cwd = metadata.cwd;
      dirty = true;
    }

    try {
      if (startOverWhenCut(transcriptPath, size, entry, entry.lastActivityAt ?? nowIso, isNew)) {
        dirty = true;
        console.error(
          `[seorak/collector] antigravity tail: ${conversationId} was cut or replaced (size ${size}); reading on behind the last row that was read`,
        );
      }
    } catch (error) {
      console.error("[seorak/collector] antigravity tail failed", error);
      continue;
    }

    // Set once every finished row is read, but for those from the first tool call that
    // still runs.
    let caughtUp = size === entry.offset;
    let newestHeldMs = Number.NEGATIVE_INFINITY;
    let gaveUp = false;
    const endedBefore = entry.inferredEndOffset === entry.offset;

    if (size > entry.offset) {
      try {
        const { lines, drained, stuck } = readCompleteLines(
          transcriptPath,
          entry.offset,
          size,
          entry.reread === undefined ? MAX_ROWS_PER_TICK : Number.POSITIVE_INFINITY,
        );
        if (stuck) {
          if (await passLongRow(transcriptPath, entry, size, `antigravity tail: ${conversationId}`)) {
            dirty = true;
            if (entry.offset < size) rowsLeft = true;
            stuckLogged.delete(transcriptPath);
          } else if (!stuckLogged.has(transcriptPath)) {
            stuckLogged.add(transcriptPath);
            console.error(
              `[seorak/collector] antigravity tail: no line boundary within ${READ_WINDOW_CAP_BYTES} bytes of ${conversationId}, leaving cursor put`,
            );
          }
          continue;
        }

        const rows = lines.map((line) => parseRow(line.text));
        let stopAtIndex = lines.length;
        const running = drained ? firstRunningRow(rows) : -1;
        if (running !== -1) {
          let newestMs = Date.parse(entry.lastActivityAt ?? "") || -Infinity;
          rows.forEach((row, i) => {
            const rowMs = rowTimestampMs(row) ?? -Infinity;
            newestMs = Math.max(newestMs, rowMs);
            if (i >= running) newestHeldMs = Math.max(newestHeldMs, rowMs);
          });
          gaveUp = nowMs - newestMs >= HELD_CALL_LIMIT_MS && Number.isFinite(newestMs);
          if (!gaveUp) stopAtIndex = running;
        }

        const beforeBatch = structuredClone(entry);
        const batch: SessionEvent[] = [];
        const folders = new Map<string, string>();
        let pendingTokens: SessionEvent | null = null;
        let committedOffset = entry.offset;
        let committedRow: Buffer | undefined;
        let startInBatch = false;
        let newRows = 0;

        for (let i = 0; i < stopAtIndex; i++) {
          const line = lines[i]!;
          if (passOver(entry, line, rowTimestampMs(rows[i]!))) {
            committedOffset = line.offset + line.byteSpan;
            committedRow = line.raw;
            continue;
          }
          // Only the rows that are passed over cost so little that a poll can take a whole window.
          if (++newRows > MAX_ROWS_PER_TICK) {
            gaveUp = false; // the call that still runs is behind this row
            break;
          }
          const beforeLine = structuredClone(entry);
          const parsed = await awaitSteps(
            antigravityLineSteps(line.text, line.offset, conversationId, entry, metadata, stop),
          );
          if (parsed === null) {
            // Git was silent, or ended with the daemon. The next poll reads this row again.
            rollBack(entry, beforeLine);
            options.onHeldUp?.();
            break;
          }
          const { events, editedFolders = [] } = parsed;

          const accepted: SessionEvent[] = [];
          let lineTokens: SessionEvent | null = pendingTokens;
          let lineStart = false;
          let refused = false;

          for (const event of events) {
            if (event.kind === "session.tokens") {
              lineTokens = event;
              continue;
            }
            let candidate = event;
            if (candidate.kind === "session.start") {
              if (candidate.accountRef === undefined) {
                const accountRef = resolveAntigravityAccountRef(transcriptPath);
                if (accountRef !== undefined) {
                  candidate = { ...candidate, accountRef };
                }
              }
              if (
                candidate.startedIntoFullMachine === undefined &&
                isLiveRow(candidate.at, nowMs)
              ) {
                const startedIntoFullMachine = readLiveMachineFullState();
                if (startedIntoFullMachine !== undefined) {
                  candidate = { ...candidate, startedIntoFullMachine };
                }
              }
            }
            try {
              checkEmittable(candidate);
            } catch (error) {
              if (error instanceof EmitAllowlistError) {
                console.error(`[seorak/collector] antigravity tail: ${error.message}`);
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
            rollBack(entry, beforeLine);
            break;
          }

          if (endsAQuarter(pendingTokens, lineTokens)) addReading(batch, pendingTokens, "antigravity");
          batch.push(...accepted);
          for (const folder of editedFolders) folders.set(folder, entry.lastActivityAt ?? nowIso);
          pendingTokens = lineTokens;
          if (lineStart) {
            startInBatch = true;
            entry.startEmitted = true;
          }
          noteRow(
            transcriptPath,
            { at: beforeLine.lastActivityAt, edits: beforeLine.receipt?.editCalls },
            entry.lastActivityAt,
          );
          if (entry.cwd && inferredCwds[conversationId] !== entry.cwd) {
            inferredCwds[conversationId] = entry.cwd;
            dirty = true;
          }
          for (const acceptedEvent of accepted) {
            if (acceptedEvent.kind !== "tool.call") continue;
            const spawnedList: string[] = [];
            if (acceptedEvent.spawnedSessionId) {
              spawnedList.push(acceptedEvent.spawnedSessionId);
            }
            if (Array.isArray(acceptedEvent.spawnedSessionIds)) {
              for (const childId of acceptedEvent.spawnedSessionIds) {
                if (!spawnedList.includes(childId)) spawnedList.push(childId);
              }
            }
            for (const childId of spawnedList) {
              if (
                childId !== conversationId &&
                inferredParents[childId] === undefined
              ) {
                inferredParents[childId] = conversationId;
                dirty = true;
              }
            }
          }
          committedOffset = line.offset + line.byteSpan;
          committedRow = line.raw;
        }

        addReading(batch, pendingTokens, "antigravity");

        if (!(await registerEditedRepos(folders, stop))) {
          rollBack(entry, beforeBatch);
          continue;
        }

        if (batch.length > 0) {
          const transcriptAccountRef = resolveAntigravityAccountRef(transcriptPath);
          try {
            await appendEvents(
              batch,
              logPaths,
              transcriptAccountRef !== undefined
                ? { fallbackAccountRef: transcriptAccountRef }
                : undefined,
            );
          } catch (error) {
            rollBack(entry, beforeBatch);
            console.error("[seorak/collector] antigravity tail: append failed", error);
            options.onHeldUp?.();
            continue;
          }
          emitted += batch.length;
        }

        if (committedOffset !== beforeBatch.offset || startInBatch) {
          entry.offset = committedOffset;
          if (committedRow !== undefined) entry.mark = markOf(committedRow);
          // Giving up on a call is no news from the program, so its end stays behind it.
          if (gaveUp && endedBefore) entry.inferredEndOffset = entry.offset;
          dirty = true;
        }
        const rest = lines[stopAtIndex]?.offset ?? restAfter(lines, entry.offset);
        caughtUp = drained && entry.offset === rest;
        if (!caughtUp && entry.offset !== beforeBatch.offset) {
          rowsLeft = true;
          await nextTurn(); // also after a batch without an event, which waited for nothing
        }
      } catch (error) {
        console.error("[seorak/collector] antigravity tail failed", error);
        continue;
      }
    }
    stuckLogged.delete(transcriptPath);

    // Inferred idle completion when every finished row is read and the transcript
    // has been idle >= ABANDONED_THRESHOLD_MS (30m). A RUNNING tool call at its end
    // is activity from the time it began, but cannot put this off for good: a
    // session killed during the call never writes the finished row. The cursor
    // stays in front of it, so a call that was only slow is still tailed later.
    if (
      caughtUp &&
      entry.startEmitted &&
      entry.sessionId !== null &&
      entry.lastActivityAt !== null
    ) {
      const halfRow = newestHeldMs === Number.NEGATIVE_INFINITY && size > entry.offset;
      // Half a row at the end is activity too, and only the file's own time dates it.
      const lastMs = Math.max(
        Date.parse(entry.lastActivityAt),
        newestHeldMs,
        halfRow ? mtimeMs : Number.NEGATIVE_INFINITY,
      );
      const quietMs = nowMs - lastMs;
      const ended = entry.inferredEndOffset === entry.offset;
      const unanswered = entry.pendingToolCalls.length > 0;
      const releaseDue = quietMs >= HELD_CALL_LIMIT_MS && (unanswered || gaveUp);
      const killed = halfRow || newestHeldMs !== Number.NEGATIVE_INFINITY;
      const open = killed || unanswered;
      const tailed = { sessionId: entry.sessionId, cwd: entry.cwd, edits: entry.receipt?.editCalls, open };
      await readDiffWhenQuiet(transcriptPath, entry.offset, tailed, quietMs, {
        nowMs,
        signal: options.signal,
      });
      if (
        quietMs >= ABANDONED_THRESHOLD_MS &&
        (!ended || releaseDue) &&
        !isOlderCopy(state.files, transcriptPath)
      ) {
        const beforeEnd = structuredClone(entry);
        const endAt = nowIso;
        // The last row of a killed session does not say when it ended. Found late, it gets no
        // delta, because the commits since are not all its own.
        const foundLate = killed && quietMs >= ABANDONED_THRESHOLD_MS + LIVE_GRACE_MS;
        const asked = await awaitSteps(
          repoAtEnd(
            entry.cwd,
            entry.sessionId,
            ended || foundLate
              ? undefined
              : {
                  sessionId: entry.sessionId,
                  eventId: antigravityEventId(entry.sessionId, `delta:${antigravityRowKey(entry.offset, entry.cuts)}`),
                  at: endAt,
                  ...(entry.startSha !== undefined ? { startSha: entry.startSha } : {}),
                  ...(entry.startGitContext !== undefined
                    ? { startGitContext: entry.startGitContext }
                    : {}),
                  quietSinceMs: lastMs,
                  open,
                },
            ends,
            stop,
          ),
        );
        if (asked === null) continue; // the next poll ends it
        const { repo, delta } = asked;
        // Before the release, so that what is released counts too.
        if (entry.receipt === null) {
          await recountReceipt(transcriptPath, conversationId, entry, metadata);
        }
        const idleEvents: SessionEvent[] = releaseDue
          ? settleAntigravityCalls(entry.sessionId, entry)
          : [];
        if (delta !== undefined) idleEvents.push(delta);
        const integrity = buildAntigravitySessionIntegrity(
          entry.sessionId,
          entry.offset,
          ended || foundLate ? lateReceiptAt(lastMs, ended) : endAt,
          entry,
          repo,
          ended,
          diffAtEnd(transcriptPath, entry.offset, tailed),
        );
        if (integrity !== null) idleEvents.push(integrity);

        const validIdle: SessionEvent[] = [];
        for (const ev of idleEvents) {
          try {
            checkEmittable(ev);
            validIdle.push(ev);
          } catch (error) {
            console.error(
              `[seorak/collector] antigravity idle event refused: ${(error as Error).message}`,
            );
          }
        }
        if (validIdle.length > 0 || idleEvents.length === 0) {
          try {
            await appendEvents(validIdle, logPaths);
            entry.inferredEndOffset = entry.offset;
            noteEnd(transcriptPath, entry.offset, tailed, quietMs);
            emitted += validIdle.length;
            dirty = true;
          } catch (error) {
            rollBack(entry, beforeEnd);
            console.error(
              "[seorak/collector] antigravity tail: idle append failed",
              error,
            );
          }
        }
      }
    }
  }

  // Prune the cursors of transcripts that no longer exist (a deleted conversation, a root
  // taken out of the setting), after some days in which they can come back.
  const keptIds = new Set<string>();
  const present = new Set(discoveredAll.map((item) => item.conversationId));
  for (const [filePath, entry] of Object.entries(state.files)) {
    if (seen.has(filePath)) continue;
    const standsElsewhere = present.has(entry.sessionId ?? "");
    const others = (followers.get(entry.sessionId ?? "") ?? []).filter((other) => !isGone(other.path)).map((other) => other.entry);
    const isWatched = roots.some((root) => filePath.startsWith(root + sep));
    const isKept = underUnlisted(filePath) || keepsPlace(entry, nowMs, { others, standsElsewhere, isWatched });
    if (isKept) {
      keptIds.add(idOfTranscript(filePath));
      if (underUnlisted(filePath) || entry.goneSince !== undefined) continue;
      entry.goneSince = nowIso;
      dirty = true;
      continue;
    }
    delete state.files[filePath];
    // It can come back, and what was stored of it is then known only to the history.
    forgetCapturedSessions(statePath);
    stuckLogged.delete(filePath);
    dirty = true;
  }

  const retainedIds = new Set<string>(keptIds);
  for (const item of discoveredAll) {
    retainedIds.add(item.conversationId);
  }
  // The transcript of a child can appear many ticks after the call that spawned it.
  for (const [childId, parentId] of Object.entries(inferredParents)) {
    if (retainedIds.has(parentId)) retainedIds.add(childId);
  }
  const queue = [...retainedIds];
  let head = 0;
  while (head < queue.length) {
    const id = queue[head++]!;
    const parentId =
      summaryById.get(id)?.parentSessionId ?? inferredParents[id];
    if (parentId && !retainedIds.has(parentId)) {
      retainedIds.add(parentId);
      queue.push(parentId);
    }
  }

  for (const childId of Object.keys(inferredParents)) {
    if (!retainedIds.has(childId) && !summariesUnknown) {
      delete inferredParents[childId];
      dirty = true;
    }
  }
  for (const convId of Object.keys(inferredCwds)) {
    if (!retainedIds.has(convId) && !summariesUnknown) {
      delete inferredCwds[convId];
      dirty = true;
    }
  }

  if (dirty) {
    try {
      writeState(statePath, state);
      // Only once saved, or the next poll would read the same rows again. Every batch that
      // leaves rows behind has moved a cursor, so there is always something to save.
      if (rowsLeft) options.onRowsLeft?.();
      // Only once saved: a reset that cannot be saved comes back on every tick.
      if (reset) {
        const readOn =
          resetCaptured === 0 ? "" : `, ${resetCaptured} captured before and read on when resumed`;
        console.warn(
          `[seorak/collector] antigravity tail: state reset, ${resetSkipped} idle file(s) classified historical${readOn}`,
        );
      }
    } catch (error) {
      console.error("[seorak/collector] antigravity tail: state persist failed", error);
      if (rowsLeft) options.onHeldUp?.();
    }
  }

  return emitted;
}
