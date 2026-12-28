/**
 * adapters/antigravity.ts — Google Antigravity passive transcript adapter.
 *
 * Parses rows from `<root>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
 * paired with optional metadata from `<root>/conversation_summaries.db`.
 *
 * Token accounting:
 *   Antigravity `PLANNER_RESPONSE` rows carry PER-STEP (non-cumulative) and
 *   CACHE-EXCLUSIVE `input_tokens`, `output_tokens`, and `cache_read_tokens`
 *   (cache reads are NEVER subtracted from `input_tokens`). The tailer accumulates
 *   running per-model totals in `state.tokensByModel` and emits `session.tokens`.
 *
 * Pairing calls with results:
 *   `PLANNER_RESPONSE.tool_calls` are sanitized immediately into content-free metadata
 *   slots, and the `GENERIC` rows that follow are their results. No row names the call it
 *   answers, and calls of one response run side by side, so for more than one call the
 *   order of the results proves nothing. The results are collected until all have come or
 *   the next step begins. A call then gets a result only when it would be the same
 *   whichever row were its own; otherwise it is stored without one.
 *
 * Tool results:
 *   A `run_command` result is its exit code, from the line that opens the text. An error
 *   status without one says that the tool failed, which can be before the command began or
 *   when its time was up: the call is then an error, but one that certainly ran a check
 *   has no known result. A finished row that names neither
 *   has no known result, so the call leaves out `errored` and
 *   `verificationPassed`. Every other tool is judged by its status.
 */
import { dirname, isAbsolute, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  CAPABILITY_REGISTRY,
  INTEGRITY_EVENT_LIMITS,
  VERIFICATION_CHECK_KINDS,
  type FileCategory,
  type FileLanguage,
  type GitContext,
  type KnownToolName,
  type SessionEvent,
  type SessionHygieneFacts,
  type SessionIntegrityEvent,
  type SessionStartEvent,
  type ToolCallEvent,
  type UndoKind,
} from "@seorak/types";
import { EVENT_MODEL_LIMIT } from "@seorak/types/event-validation";
import { classifyBranchWorkType } from "../branch-work-type.ts";
import { captureSettings } from "../capture-settings.ts";
import {
  diffLineCounts,
  lineCount,
  sumEditLineCounts,
  type EditLineCounts,
} from "../edit-lines.ts";
import { fileIdentityForPath } from "../file-id.ts";
import { finishSteps, type GitSteps } from "../git.ts";
import type { LineEnd } from "../command-line/check-result.ts";
import {
  callResultFields,
  heldCheckResult,
  holdCheck,
  type CallResultFields,
  type HeldCheck,
} from "../command-line/held-check.ts";
import { classifyUndo } from "../hooks.ts";
import {
  addCallToReceipt,
  emptyRunReceiptState,
  receiptFromState,
  type RunReceiptState,
} from "../integrity/receipt.ts";
import { isPlainObject, isoInstant, nonNegInt } from "../json-guards.ts";
import { folderAtStart, keepStart, type SessionRepo } from "./passive.ts";
import { sanitizeToolName } from "../tool-name.ts";
import { deterministicTailEventId } from "./passive.ts";
import {
  countsOf,
  sanitizeAgentVersion,
  sanitizeModelId,
  sanitizeSessionId,
} from "./types.ts";

export interface AntigravityConversationMetadata {
  conversationId: string;
  cwd?: string;
  parentSessionId?: string;
  rootSessionId?: string;
  depth?: number;
  status?: string;
}

export interface AntigravityModelTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface AntigravityPendingToolCall {
  plannerOffset: number;
  callIndex: number;
  /** The step of the response, whose results all have a higher one. */
  plannerStep?: number;
  /** How many calls the response made. Absent in state that an older build wrote. */
  batchSize?: number;
  /** `cuts` of the file when the response was read. */
  cuts?: number;
  at: string;
  rawTool: string;
  toolName: KnownToolName | "mcp" | "other";
  spawnsChildren?: boolean;
  /** What each end of the command says about a check in it. The command is not kept. */
  check?: HeldCheck;
  undoKind?: UndoKind;
  editLines?: EditLineCounts;
  file?: {
    fileId: string;
    dirId: string;
    fileCategory?: FileCategory;
    fileLanguage?: FileLanguage;
    fileLabel?: string;
    dirLabel?: string;
  };
}

/** What a finished `GENERIC` row says, without naming the call it says it of. */
export interface AntigravityCallResult {
  at: string;
  step?: number;
  /** How the command ended, by its exit code. Absent when the row holds none. */
  commandEnd?: Exclude<LineEnd, "unknown">;
  /** Whether the tool failed. */
  statusErrored: boolean;
  /** The conversations the row names, read only when the response spawned some. */
  childIds?: string[];
}

export interface AntigravityFileState {
  sessionId: string | null;
  startOffset: number | null;
  startEmitted: boolean;
  skip: boolean;
  cwd?: string;
  startSha?: string | null;
  startGitContext?: GitContext;
  lastActivityAt: string | null;
  inferredEndOffset?: number;
  tokensByModel: Record<string, AntigravityModelTokens>;
  /** The calls of the newest response, until all their results have come. */
  pendingToolCalls: AntigravityPendingToolCall[];
  callResults: AntigravityCallResult[];
  /** How often the transcript was cut or replaced (`FileCursor`). */
  cuts?: number;
  /** What this session's emitted calls earned toward its receipt. Null when a build
   *  that kept no such state read part of the log: that part is unknown until the
   *  tailer has read it again, and a session gets no receipt without it. */
  receipt: RunReceiptState | null;
}

export function initialAntigravityFileState(): AntigravityFileState {
  return {
    sessionId: null,
    startOffset: null,
    startEmitted: false,
    skip: false,
    lastActivityAt: null,
    tokensByModel: {},
    pendingToolCalls: [],
    callResults: [],
    receipt: emptyRunReceiptState(),
  };
}

export function antigravityEventId(
  sessionId: string,
  anchor: string | number,
): string {
  return deterministicTailEventId("antigravity", sessionId, anchor);
}

/** A place in the transcript inside event ids. After a cut another row can stand there. */
export function antigravityRowKey(offset: number, cuts: number | undefined): string {
  return cuts === undefined ? String(offset) : `${offset}~${cuts}`;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function parseWorkspaceUriToCwd(workspaceUrisJson: unknown): string | undefined {
  if (typeof workspaceUrisJson !== "string" || workspaceUrisJson.trim() === "") {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(workspaceUrisJson);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  for (const item of parsed) {
    if (typeof item !== "string" || item.length === 0) continue;
    if (item.startsWith("file://")) {
      try {
        return fileURLToPath(item);
      } catch {
        continue;
      }
    }
    if (isAbsolute(item)) return normalize(item);
  }
  return undefined;
}

function normalizeIsoInstant(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e11 ? raw * 1000 : raw;
    return isoInstant(ms);
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    return isoInstant(Date.parse(raw));
  }
  return null;
}

/** The time of a row, under which its events are stored. */
export function antigravityRowAt(row: Record<string, unknown>): string | null {
  return normalizeIsoInstant(row.created_at ?? row.timestamp ?? row.updated_at);
}

export function mapAntigravityToolName(
  rawName: string,
): KnownToolName | "mcp" | "other" {
  if (rawName.startsWith("mcp__") || rawName.toLowerCase().startsWith("mcp:")) {
    return "mcp";
  }
  switch (rawName) {
    case "run_command":
      return "Bash";
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
      return "Edit";
    case "write_file":
      return "Write";
    case "read_file":
    case "view_file":
    case "view_file_outline":
    case "view_code_item":
      return "Read";
    case "grep_search":
      return "Grep";
    case "find_by_name":
    case "list_dir":
      return "Glob";
    case "call_mcp_tool":
    case "list_resources":
    case "read_resource":
      return "mcp";
    case "invoke_subagent":
    case "swarm":
    case "run_workflow":
      return "Task";
    case "search_web":
      return "WebSearch";
    case "read_url_content":
      return "WebFetch";
    default:
      return sanitizeToolName(rawName);
  }
}

function parseArgsObject(rawArgs: unknown): Record<string, unknown> {
  if (isPlainObject(rawArgs)) return rawArgs;
  if (typeof rawArgs === "string") {
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

function resolveToolFilePath(
  rawPath: string | undefined,
  cwd: string | undefined,
): string | undefined {
  if (!rawPath || rawPath.length === 0) return undefined;
  if (rawPath.startsWith("file://")) {
    try {
      return fileURLToPath(rawPath);
    } catch {
      return undefined;
    }
  }
  if (isAbsolute(rawPath)) return normalize(rawPath);
  if (cwd && isAbsolute(cwd)) return normalize(resolve(cwd, rawPath));
  return rawPath;
}

function deriveAntigravityEditLines(
  rawTool: string,
  args: Record<string, unknown>,
): EditLineCounts | undefined {
  if (rawTool === "edit_file" || rawTool === "replace_file_content") {
    const target = str(args.Target) ?? str(args.TargetContent) ?? str(args.old_string);
    const replacement =
      str(args.Replacement) ?? str(args.ReplacementContent) ?? str(args.new_string);
    if (target !== undefined && replacement !== undefined) {
      return diffLineCounts(target, replacement);
    }
  }
  if (rawTool === "multi_replace_file_content" && Array.isArray(args.ReplacementChunks)) {
    const parts: EditLineCounts[] = [];
    for (const chunk of args.ReplacementChunks) {
      if (!isPlainObject(chunk)) continue;
      const target = str(chunk.TargetContent) ?? str(chunk.Target);
      const replacement = str(chunk.ReplacementContent) ?? str(chunk.Replacement);
      if (target !== undefined && replacement !== undefined) {
        parts.push(diffLineCounts(target, replacement));
      }
    }
    return parts.length > 0 ? sumEditLineCounts(parts) : undefined;
  }
  if (rawTool === "write_file") {
    const content = str(args.Content) ?? str(args.content);
    if (content !== undefined) {
      return { added: lineCount(content), removed: 0 };
    }
  }
  return undefined;
}

/**
 * The line that opens the result of a command, in front of its output: `Command exited with
 * code 0.` in Google's hook documentation, `The command exited with code 1.` and the older
 * `The command failed with exit code: 1` in transcripts others have read. Only the times of
 * the call may stand before it. Anywhere later it is something that the command printed.
 */
const COMMAND_EXIT_CODE_RE =
  /^\s*(?:(?:Created|Completed) At: [\dTZ:.+-]+[ \t\r]*\n\s*)*(?:(?:The command|Command) exited with code|The command failed with exit code:(?! 0\b)) (-?\d+)\.?[ \t]*(?:\r?\n|$)/;
const SPAWNING_RAW_TOOLS: ReadonlySet<string> = new Set([
  "invoke_subagent",
  "swarm",
  "run_workflow",
]);

const SINGLE_CONVERSATION_ID_KEYS: readonly string[] = [
  "conversationId",
  "conversation_id",
  "childConversationId",
  "child_conversation_id",
  "workerConversationId",
  "worker_conversation_id",
  "subagentConversationId",
  "subagent_conversation_id",
  "spawnedSessionId",
  "spawned_session_id",
];

const ARRAY_CONVERSATION_ID_KEYS: readonly string[] = [
  "conversationIds",
  "conversation_ids",
  "childConversationIds",
  "child_conversation_ids",
  "workerConversationIds",
  "worker_conversation_ids",
  "subagentConversationIds",
  "subagent_conversation_ids",
  "spawnedSessionIds",
  "spawned_session_ids",
];

const NESTED_SPAWN_CONTAINER_KEYS: readonly string[] = [
  "workers",
  "agents",
  "subagents",
  "children",
  "tasks",
  "runs",
  "steps",
  "results",
  "members",
  "nodes",
  "data",
  "output",
  "payload",
];

const WORKER_ITEM_CONTAINER_KEYS: ReadonlySet<string> = new Set([
  "workers",
  "agents",
  "subagents",
  "children",
  "members",
  "runs",
]);

const JSON_CONVERSATION_ID_RE =
  /"(?:conversationId|conversation_id|childConversationId|child_conversation_id|workerConversationId|worker_conversation_id|subagentConversationId|subagent_conversation_id|spawnedSessionId|spawned_session_id)"\s*:\s*"([A-Za-z0-9][A-Za-z0-9._:-]{7,127})"/g;

const CONVERSATION_URI_RE =
  /\bconversation:\/\/([A-Za-z0-9][A-Za-z0-9._:-]{7,127})\b/g;

const KV_CONVERSATION_ID_RE =
  /\b(?:conversationId|conversation_id|childConversationId|workerConversationId|subagentConversationId)\s*[:=]\s*["']?([A-Za-z0-9][A-Za-z0-9._:-]{7,127})["']?/g;

const MAX_SPAWN_WALK_DEPTH = 6;
const MAX_SPAWN_WALK_NODES = 256;

function extractGenericContentText(row: Record<string, unknown>): string | undefined {
  if (typeof row.content === "string") return row.content;
  if (typeof row.output === "string") return row.output;
  if (isPlainObject(row.content)) {
    if (typeof row.content.output === "string") return row.content.output;
    try {
      return JSON.stringify(row.content);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function collectConversationIdsFromValue(
  value: unknown,
  selfSessionId: string,
  out: string[],
  seen: Set<string>,
  budget: { remaining: number },
  depth: number,
  insideWorkerContainer: boolean,
): void {
  if (
    value === null ||
    value === undefined ||
    depth > MAX_SPAWN_WALK_DEPTH ||
    budget.remaining <= 0 ||
    out.length >= INTEGRITY_EVENT_LIMITS.maxSpawnedSessionIds
  ) {
    return;
  }
  budget.remaining -= 1;

  const pushId = (raw: unknown): void => {
    if (out.length >= INTEGRITY_EVENT_LIMITS.maxSpawnedSessionIds) return;
    if (typeof raw !== "string") return;
    const sanitized = sanitizeSessionId(raw);
    if (!sanitized || sanitized === selfSessionId || seen.has(sanitized)) return;
    seen.add(sanitized);
    out.push(sanitized);
  };

  if (typeof value === "string") {
    const trimmed = value.trim();
    let parsedJson = false;
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        parsedJson = true;
        collectConversationIdsFromValue(
          parsed,
          selfSessionId,
          out,
          seen,
          budget,
          depth + 1,
          insideWorkerContainer,
        );
      } catch {
        // Fall through to plain-text scanning below.
      }
    }
    if (!parsedJson && trimmed.length > 0) {
      collectConversationIdsFromText(value, selfSessionId, out, seen);
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      if (out.length >= INTEGRITY_EVENT_LIMITS.maxSpawnedSessionIds) break;
      collectConversationIdsFromValue(
        item,
        selfSessionId,
        out,
        seen,
        budget,
        depth + 1,
        insideWorkerContainer,
      );
    }
    return;
  }

  if (!isPlainObject(value)) return;

  for (const key of SINGLE_CONVERSATION_ID_KEYS) {
    if (typeof value[key] === "string") {
      pushId(value[key]);
    }
  }
  if (insideWorkerContainer) {
    if (typeof value.sessionId === "string") pushId(value.sessionId);
    if (typeof value.session_id === "string") pushId(value.session_id);
  }
  for (const key of ARRAY_CONVERSATION_ID_KEYS) {
    const arr = value[key];
    if (Array.isArray(arr)) {
      for (const entry of arr) pushId(entry);
    }
  }
  for (const key of NESTED_SPAWN_CONTAINER_KEYS) {
    if (value[key] !== undefined) {
      collectConversationIdsFromValue(
        value[key],
        selfSessionId,
        out,
        seen,
        budget,
        depth + 1,
        insideWorkerContainer || WORKER_ITEM_CONTAINER_KEYS.has(key),
      );
    }
  }
}

function collectConversationIdsFromText(
  text: string,
  selfSessionId: string,
  out: string[],
  seen: Set<string>,
): void {
  const pushId = (raw: string | undefined): void => {
    if (out.length >= INTEGRITY_EVENT_LIMITS.maxSpawnedSessionIds) return;
    if (!raw) return;
    const sanitized = sanitizeSessionId(raw);
    if (!sanitized || sanitized === selfSessionId || seen.has(sanitized)) return;
    seen.add(sanitized);
    out.push(sanitized);
  };

  for (const re of [JSON_CONVERSATION_ID_RE, CONVERSATION_URI_RE, KV_CONVERSATION_ID_RE]) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      pushId(match[1]);
      if (out.length >= INTEGRITY_EVENT_LIMITS.maxSpawnedSessionIds) return;
    }
  }
}

export function extractSpawnedConversationIds(
  row: Record<string, unknown>,
  selfSessionId: string,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const budget = { remaining: MAX_SPAWN_WALK_NODES };

  if (row.content !== undefined) {
    collectConversationIdsFromValue(row.content, selfSessionId, out, seen, budget, 0, false);
  }
  if (row.output !== undefined) {
    collectConversationIdsFromValue(row.output, selfSessionId, out, seen, budget, 0, false);
  }
  if (row.result !== undefined) {
    collectConversationIdsFromValue(row.result, selfSessionId, out, seen, budget, 0, false);
  }

  const text = extractGenericContentText(row);
  if (text) {
    collectConversationIdsFromText(text, selfSessionId, out, seen);
  }
  return out;
}

function* antigravitySessionStart(
  sessionId: string,
  at: string,
  startOffset: number,
  meta: AntigravityConversationMetadata | undefined,
  agentVersionRaw: unknown,
  state: AntigravityFileState,
  stop: AbortSignal | undefined,
): GitSteps<SessionStartEvent | null> {
  const cwd = meta?.cwd ?? state.cwd ?? "";
  if (cwd) state.cwd = cwd;
  const folder = yield* folderAtStart(cwd, at, state, { sessionId, branch: true }, stop);
  if (folder === null) return null;
  keepStart(state, folder);
  const { repo, branch, githubRepository } = folder;
  const branchWorkType = branch ? classifyBranchWorkType(branch) : undefined;

  const parentSessionId = meta?.parentSessionId;
  const rootSessionId = meta?.rootSessionId;
  const depth =
    parentSessionId !== undefined &&
    typeof meta?.depth === "number" &&
    Number.isInteger(meta.depth) &&
    meta.depth >= 0 &&
    meta.depth <= 64
      ? meta.depth
      : parentSessionId !== undefined
        ? 1
        : undefined;

  return {
    kind: "session.start",
    eventId: antigravityEventId(sessionId, `start:${startOffset}`),
    sessionId,
    at,
    ...repo,
    agent: "antigravity",
    agentVersion: sanitizeAgentVersion(agentVersionRaw),
    capabilities: CAPABILITY_REGISTRY.antigravity!,
    ...(branchWorkType !== undefined ? { branchWorkType } : {}),
    ...(githubRepository !== null ? { githubRepository } : {}),
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    ...(rootSessionId !== undefined ? { rootSessionId } : {}),
    ...(depth !== undefined ? { depth } : {}),
  };
}

export interface AntigravityParsedLineResult {
  events: SessionEvent[];
  /** True when this row is an in-flight `GENERIC` row (`status === "RUNNING"`). */
  genericRunning: boolean;
  /** Where the row edits files, while the folder of the conversation is not known. */
  editedFolders?: string[];
}

/**
 * Parse one JSONL row from `transcript.jsonl` into 0..n `SessionEvent`s.
 */
export function parseAntigravityTranscriptLine(
  line: string,
  byteOffset: number,
  conversationId: string,
  state: AntigravityFileState,
  metadata?: AntigravityConversationMetadata,
): AntigravityParsedLineResult {
  return finishSteps(antigravityLineSteps(line, byteOffset, conversationId, state, metadata))!;
}

/** `parseAntigravityTranscriptLine` for the daemon, which awaits git with `stop`. Null once that
 *  is aborted while git was asked. `state` is half changed then, and the row has to be read again. */
export function* antigravityLineSteps(
  line: string,
  byteOffset: number,
  conversationId: string,
  state: AntigravityFileState,
  metadata?: AntigravityConversationMetadata,
  stop?: AbortSignal,
): GitSteps<AntigravityParsedLineResult | null> {
  if (state.skip) return { events: [], genericRunning: false };
  const validSessionId = sanitizeSessionId(conversationId);
  if (!validSessionId) {
    state.skip = true;
    return { events: [], genericRunning: false };
  }

  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return { events: [], genericRunning: false };
  }
  if (!isPlainObject(row)) return { events: [], genericRunning: false };

  const rowType = str(row.type);
  if (!rowType) return { events: [], genericRunning: false };

  if (rowType === "GENERIC" && row.status === "RUNNING") {
    return { events: [], genericRunning: true };
  }

  const at =
    antigravityRowAt(row) ??
    state.lastActivityAt;
  if (!at) return { events: [], genericRunning: false };

  if (state.lastActivityAt === null || at > state.lastActivityAt) state.lastActivityAt = at;
  if (metadata?.cwd && !state.cwd) {
    state.cwd = metadata.cwd;
  }

  const events: SessionEvent[] = [];
  if (state.sessionId === null) {
    state.sessionId = validSessionId;
    state.startOffset = byteOffset;
  }
  if (!state.startEmitted) {
    const startOffset = state.startOffset ?? byteOffset;
    const start = yield* antigravitySessionStart(
      validSessionId,
      at,
      startOffset,
      metadata,
      row.agent_version ?? row.version,
      state,
      stop,
    );
    if (start === null) return null;
    events.push(start);
  }

  const rowKey = antigravityRowKey(byteOffset, state.cuts);
  const step =
    typeof row.step_index === "number" && Number.isInteger(row.step_index)
      ? row.step_index
      : undefined;

  if (rowType === "USER_INPUT") {
    events.push(...settleAntigravityCalls(validSessionId, state));
    const stepAnchor = step !== undefined ? `${rowKey}:step:${step}` : rowKey;
    events.push({
      kind: "session.prompt",
      eventId: antigravityEventId(validSessionId, `prompt:${stepAnchor}`),
      sessionId: validSessionId,
      at,
    });
    return { events, genericRunning: false };
  }

  if (rowType === "PLANNER_RESPONSE") {
    events.push(...settleAntigravityCalls(validSessionId, state));
    // Per-step, cache-exclusive token counts. Do NOT subtract cache_read_tokens!
    const usageObj = isPlainObject(row.usage) ? row.usage : row;
    const stepInput = nonNegInt(row.input_tokens ?? usageObj.input_tokens);
    const stepOutput = nonNegInt(row.output_tokens ?? usageObj.output_tokens);
    const stepCacheRead = nonNegInt(
      row.cache_read_tokens ?? usageObj.cache_read_tokens,
    );
    if (stepInput > 0 || stepOutput > 0 || stepCacheRead > 0) {
      const model = sanitizeModelId(row.model ?? usageObj.model);
      const acc = countsOf(state.tokensByModel, model) ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
      };
      acc.inputTokens += stepInput;
      acc.outputTokens += stepOutput;
      acc.cacheReadTokens += stepCacheRead;
      state.tokensByModel[model] = acc;

      const models = Object.keys(state.tokensByModel)
        .sort()
        .slice(0, EVENT_MODEL_LIMIT)
        .map((m) => ({
          model: m,
          ...state.tokensByModel[m]!,
          cacheWriteTokens: 0,
        }))
        .filter(
          (m) => m.inputTokens > 0 || m.outputTokens > 0 || m.cacheReadTokens > 0,
        );
      if (models.length > 0) {
        events.push({
          kind: "session.tokens",
          eventId: antigravityEventId(validSessionId, `tokens:${rowKey}`),
          sessionId: validSessionId,
          at,
          models,
        });
      }
    }

    // Queue sanitized tool calls for positional pairing with following GENERIC rows.
    if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
      const settings = captureSettings();
      const pending: AntigravityPendingToolCall[] = [];
      const editedFolders = new Set<string>();
      for (let i = 0; i < row.tool_calls.length; i++) {
        const tc = row.tool_calls[i];
        if (!isPlainObject(tc)) continue;
        const rawTool = str(tc.name);
        if (!rawTool) continue;
        const toolName = mapAntigravityToolName(rawTool);
        const args = parseArgsObject(tc.args ?? tc.arguments);

        const item: AntigravityPendingToolCall = {
          plannerOffset: byteOffset,
          callIndex: i,
          batchSize: row.tool_calls.length,
          ...(step !== undefined ? { plannerStep: step } : {}),
          ...(state.cuts !== undefined ? { cuts: state.cuts } : {}),
          at,
          rawTool,
          toolName,
        };

        if (rawTool === "invoke_subagent" || rawTool === "run_workflow") {
          item.spawnsChildren = true;
        } else if (rawTool === "swarm") {
          item.spawnsChildren = args.action === undefined || args.action === "add";
        }

        if (rawTool === "run_command") {
          const commandLine = str(args.CommandLine) ?? str(args.command);
          if (commandLine !== undefined) {
            const check = holdCheck(commandLine, "unknown");
            if (check !== undefined) item.check = check;
            const uk = classifyUndo(commandLine);
            if (uk !== undefined) item.undoKind = uk;
          }
        }

        if (
          rawTool === "edit_file" ||
          rawTool === "replace_file_content" ||
          rawTool === "multi_replace_file_content" ||
          rawTool === "write_file"
        ) {
          const rawPath = str(args.Path) ?? str(args.TargetFile) ?? str(args.path);
          const resolved = resolveToolFilePath(rawPath, state.cwd);
          if (!state.cwd && resolved !== undefined && isAbsolute(resolved)) {
            editedFolders.add(dirname(resolved));
          }
          if (settings.lineCounts) {
            const editLines = deriveAntigravityEditLines(rawTool, args);
            if (editLines !== undefined) item.editLines = editLines;
          }
          if (settings.fileSignals && resolved !== undefined) {
            item.file = fileIdentityForPath(resolved, settings.fileLabels);
          }
        }

        pending.push(item);
      }
      state.pendingToolCalls = pending;
      if (editedFolders.size > 0) {
        return { events, genericRunning: false, editedFolders: [...editedFolders] };
      }
    }

    return { events, genericRunning: false };
  }

  if (rowType === "GENERIC") {
    const first = state.pendingToolCalls[0];
    if (first === undefined) return { events, genericRunning: false };
    // A command that went to the background can end after the next response began.
    if (step !== undefined && first.plannerStep !== undefined && step <= first.plannerStep) {
      return { events, genericRunning: false };
    }

    const result = readCallResult(row, at, step, validSessionId, state.pendingToolCalls);
    const sameStep =
      step === undefined ? -1 : state.callResults.findIndex((other) => other.step === step);
    if (sameStep === -1) state.callResults.push(result);
    else state.callResults[sameStep] = result;

    if (state.callResults.length >= (first.batchSize ?? state.pendingToolCalls.length)) {
      events.push(...settleAntigravityCalls(validSessionId, state));
    }
    return { events, genericRunning: false };
  }

  return { events, genericRunning: false };
}

function readCallResult(
  row: Record<string, unknown>,
  at: string,
  step: number | undefined,
  sessionId: string,
  calls: readonly AntigravityPendingToolCall[],
): AntigravityCallResult {
  const statusErrored = row.status === "ERROR" || row.status === "FAILED";
  const contentText = calls.some((call) => call.rawTool === "run_command")
    ? extractGenericContentText(row)
    : undefined;
  const exitCode = contentText ? COMMAND_EXIT_CODE_RE.exec(contentText)?.[1] : undefined;
  const commandEnd =
    exitCode === undefined ? undefined : Number(exitCode) || (statusErrored ? "failed" : 0);
  const childIds = calls.some(spawnsChildren) ? extractSpawnedConversationIds(row, sessionId) : [];
  return {
    at,
    ...(step !== undefined ? { step } : {}),
    ...(commandEnd !== undefined ? { commandEnd } : {}),
    statusErrored,
    ...(childIds.length > 0 ? { childIds } : {}),
  };
}

function spawnsChildren(call: AntigravityPendingToolCall): boolean {
  return call.spawnsChildren ?? SPAWNING_RAW_TOOLS.has(call.rawTool);
}

/**
 * Emit the calls of the newest response with what the collected rows prove of each. A
 * call whose result never came is emitted as well: it was made.
 */
export function settleAntigravityCalls(
  sessionId: string,
  state: AntigravityFileState,
): ToolCallEvent[] {
  const { pendingToolCalls: calls, callResults: results, receipt } = state;
  state.pendingToolCalls = [];
  state.callResults = [];
  const first = calls[0];
  if (first === undefined) return [];

  // An older build took the calls out one by one, each with the row that came first.
  const whole = first.batchSize !== undefined || first.callIndex === 0;
  const complete = whole && results.length === (first.batchSize ?? calls.length);
  // A row that names a conversation answers a call that began one, unless there are more
  // or fewer such rows than such calls. Which of several calls began which child is not
  // certain. That this conversation began them is, and that is what the ids are read for.
  const spawning = calls.filter(spawnsChildren);
  const naming = results.filter((result) => result.childIds !== undefined);
  const named = complete && naming.length === spawning.length;

  return calls.map((pending) => {
    const outcomes = complete ? results.map((result) => outcomeOf(pending, result)) : [];
    const outcome = sharedOutcome(outcomes) ?? outcomeOf(pending);
    const only = complete && results.length === 1 ? results[0]! : undefined;
    const childIds = named ? (naming[spawning.indexOf(pending)]?.childIds ?? []) : [];
    const call = buildAntigravityToolCall(sessionId, pending, outcome, only?.at, childIds);
    if (receipt !== null) addCallToReceipt(receipt, call);
    return call;
  });
}

/** What holds whichever of `outcomes` is the call's own, or undefined when they disagree.
 *  A check that one of them leaves without a result is without one. It names as many as the one
 *  that names the most, because a call that failed names only the strongest. */
function sharedOutcome(outcomes: readonly CallResultFields[]): CallResultFields | undefined {
  const [first, ...others] = outcomes.map(({ unresolvedKinds: _, ...known }) => known);
  if (first === undefined || !others.every((other) => isDeepStrictEqual(other, first))) return undefined;
  const open = VERIFICATION_CHECK_KINDS.filter((kind) =>
    outcomes.some(({ unresolvedKinds }) => unresolvedKinds?.includes(kind)),
  );
  const most = Math.max(...outcomes.map(({ unresolvedKinds }) => unresolvedKinds?.length ?? 0));
  return { ...first, ...(most > 0 ? { unresolvedKinds: open.slice(0, most) } : {}) };
}

/** How `call` ended, if `result` is its own, or without one when nothing tells. */
function outcomeOf(
  call: AntigravityPendingToolCall,
  result?: AntigravityCallResult,
): CallResultFields {
  if (call.rawTool !== "run_command") return callResultFields(undefined, result?.statusErrored);
  const end = result?.commandEnd;
  const errored = end !== undefined ? end !== 0 : result?.statusErrored === true || undefined;
  return callResultFields(heldCheckResult(call.check, end ?? "unknown"), errored);
}

function buildAntigravityToolCall(
  sessionId: string,
  pending: AntigravityPendingToolCall,
  outcome: CallResultFields,
  endAt: string | undefined,
  childIds: readonly string[],
): ToolCallEvent {
  const elapsedMs =
    endAt === undefined ? Number.NaN : Math.round(Date.parse(endAt) - Date.parse(pending.at));
  const durationMs = elapsedMs >= 0 && elapsedMs <= 86_400_000 ? elapsedMs : undefined;

  const call: ToolCallEvent = {
    kind: "tool.call",
    eventId: antigravityEventId(
      sessionId,
      `tool:${antigravityRowKey(pending.plannerOffset, pending.cuts)}:${pending.callIndex}`,
    ),
    sessionId,
    at: pending.at,
    toolName: pending.toolName,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    ...outcome,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };

  if (outcome.errored === false && pending.editLines !== undefined) {
    call.linesAdded = pending.editLines.added;
    call.linesRemoved = pending.editLines.removed;
  }
  if (outcome.errored === false && pending.file !== undefined) Object.assign(call, pending.file);

  if (pending.undoKind !== undefined) call.undoKind = pending.undoKind;

  if (childIds.length >= 1) call.spawnedSessionId = childIds[0]!;
  if (childIds.length >= 2) call.spawnedSessionIds = [...childIds];
  return call;
}

export function buildAntigravitySessionIntegrity(
  sessionId: string,
  offset: number,
  at: string,
  state: AntigravityFileState,
  repo: SessionRepo,
  released = false,
  hygiene?: SessionHygieneFacts,
): SessionIntegrityEvent | null {
  if (state.receipt === null) return null;
  // A call that still waits for its result was made. Its edit may have been too.
  const settled = structuredClone(state);
  settleAntigravityCalls(sessionId, settled);
  return {
    kind: "session.integrity",
    eventId: antigravityEventId(sessionId, `integrity:${antigravityRowKey(offset, state.cuts)}${released ? ":released" : ""}`),
    sessionId,
    at,
    ...repo,
    receipt: receiptFromState(settled.receipt!, hygiene),
  };
}
