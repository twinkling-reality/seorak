/**
 * adapters/opencode.ts — OpenCode 2.0+ passive SQLite adapter (`opencode.db`).
 *
 * Maps `session_v2` metadata + `session_message` rows into deterministic,
 * content-free `SessionEvent`s (`session.start`, `session.prompt`, `session.tokens`,
 * `tool.call`, `session.delta`, `session.integrity`).
 *
 * A shell block's result is its exit code. The `error` status without one says that the
 * tool failed, which can be before the command began or when its time was up: the call is
 * then an error, but a check has no known result. A `completed` block without an exit code
 * has no known result, so the call leaves out `errored` and `verificationPassed`. Every
 * other tool is judged by its status.
 */
import { isAbsolute, normalize, resolve } from "node:path";
import {
  CAPABILITY_REGISTRY,
  countedOnceEventId,
  type GitContext,
  type KnownToolName,
  type SessionEvent,
  type SessionHygieneFacts,
  type SessionIntegrityEvent,
  type SessionStartEvent,
  type ToolCallEvent,
} from "@seorak/types";
import { EVENT_MODEL_LIMIT } from "@seorak/types/event-validation";
import { classifyBranchWorkType } from "../branch-work-type.ts";
import { captureSettings } from "../capture-settings.ts";
import {
  diffLineCounts,
  lineCount,
  sumEditLineCounts,
  unifiedDiffLineCounts,
  type EditLineCounts,
} from "../edit-lines.ts";
import { fileIdentityForPath } from "../file-id.ts";
import type { GitSteps } from "../git.ts";
import { checkResult, type CheckResult, type LineEnd } from "../command-line/check-result.ts";
import { callResultFields } from "../command-line/held-check.ts";
import { classifyUndo } from "../hooks.ts";
import {
  addCallToReceipt,
  classifyEditToolName,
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

export interface OpenCodeSessionMeta {
  sessionId: string;
  directory: string;
  agentVersion: string;
  parentSessionId?: string;
  rootSessionId?: string;
  depth?: number;
  /** Set for a fork: its rows from before this time are copies of the original's. */
  forkedAt?: string;
  createdAt: string;
  updatedAt: string | null;
  idleAt: string | null;
  idleOutcome?: string;
}

export interface OpenCodeModelTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface OpenCodeSessionState {
  sessionId: string;
  startEmitted: boolean;
  lastSeq: number;
  directory?: string;
  startSha?: string | null;
  startGitContext?: GitContext;
  lastActivityAt: string | null;
  inferredEndSeq?: number;
  tokensByModel: Record<string, OpenCodeModelTokens>;
  /** `tokensByModel` has each reply up to `lastSeq` once. An older Seorak, which lost some
   *  replies and gave a fork those of its parent, does not write this, and the rows are then
   *  counted again. False when some of those are gone, which stays so. */
  countedOnce?: boolean;
  /** What this session's emitted calls earned toward its receipt. Null when a build
   *  that kept no such state read part of the log: that part is unknown until the
   *  tailer has read it again, and a session gets no receipt without it. */
  receipt: RunReceiptState | null;
}

export function initialOpenCodeSessionState(sessionId: string): OpenCodeSessionState {
  return {
    sessionId,
    startEmitted: false,
    lastSeq: -1,
    lastActivityAt: null,
    tokensByModel: {},
    countedOnce: true,
    receipt: emptyRunReceiptState(),
  };
}

export function opencodeEventId(
  sessionId: string,
  anchor: string | number,
): string {
  return deterministicTailEventId("opencode", sessionId, anchor);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function normalizeOpenCodeTimestamp(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e11 ? raw * 1000 : raw;
    return isoInstant(ms);
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        const ms = n < 1e11 ? n * 1000 : n;
        return isoInstant(ms);
      }
    }
    return isoInstant(Date.parse(trimmed));
  }
  return null;
}

export function mapOpenCodeToolName(
  rawTool: string,
): KnownToolName | "mcp" | "other" {
  const lower = rawTool.toLowerCase();
  if (lower.startsWith("mcp__") || lower.startsWith("mcp:") || lower.startsWith("mcp_")) {
    return "mcp";
  }
  switch (lower) {
    case "bash":
    case "shell":
      return "Bash";
    case "edit":
      return "Edit";
    case "multiedit":
    case "multi_edit":
      return "MultiEdit";
    case "write":
      return "Write";
    case "patch":
    case "apply_patch":
      return "ApplyPatch";
    case "read":
      return "Read";
    case "grep":
      return "Grep";
    case "glob":
    case "list":
    case "ls":
      return "Glob";
    case "webfetch":
    case "web_fetch":
      return "WebFetch";
    case "websearch":
    case "web_search":
      return "WebSearch";
    case "todowrite":
    case "todo_write":
      return "TodoWrite";
    case "task":
    case "subagent":
      return "Task";
    default:
      return sanitizeToolName(rawTool);
  }
}

function resolveOpenCodePath(
  rawPath: string | undefined,
  directory: string | undefined,
): string | undefined {
  if (!rawPath || rawPath.length === 0) return undefined;
  if (isAbsolute(rawPath)) return normalize(rawPath);
  if (directory && isAbsolute(directory)) return normalize(resolve(directory, rawPath));
  return rawPath;
}

function deriveOpenCodeEditLines(
  mappedTool: string,
  input: Record<string, unknown>,
  metadata: Record<string, unknown> | undefined,
): EditLineCounts | undefined {
  if (mappedTool === "Edit" || mappedTool === "MultiEdit") {
    if (Array.isArray(input.edits)) {
      const parts: EditLineCounts[] = [];
      for (const edit of input.edits) {
        if (!isPlainObject(edit)) continue;
        const oldStr = str(edit.oldString) ?? str(edit.old_string);
        const newStr = str(edit.newString) ?? str(edit.new_string);
        if (oldStr !== undefined && newStr !== undefined) {
          parts.push(diffLineCounts(oldStr, newStr));
        }
      }
      if (parts.length > 0) return sumEditLineCounts(parts);
    }
    const oldStr = str(input.oldString) ?? str(input.old_string);
    const newStr = str(input.newString) ?? str(input.new_string);
    if (oldStr !== undefined && newStr !== undefined) {
      return diffLineCounts(oldStr, newStr);
    }
    const diff = str(metadata?.diff) ?? str(input.diff);
    if (diff !== undefined) {
      return unifiedDiffLineCounts(diff);
    }
  }
  if (mappedTool === "Write") {
    const content = str(input.content) ?? str(input.file_text);
    if (content !== undefined) {
      return { added: lineCount(content), removed: 0 };
    }
  }
  if (mappedTool === "ApplyPatch") {
    const patchText = str(input.patchText) ?? str(input.patch) ?? str(metadata?.diff);
    if (patchText !== undefined) {
      return unifiedDiffLineCounts(patchText);
    }
  }
  return undefined;
}

interface OpenCodePatchTarget {
  resolvedPath: string;
  editLines?: EditLineCounts;
}

function parsePatchSections(patchText: string): Array<{ rawPath: string; editLines: EditLineCounts }> {
  const sections: Array<{ rawPath: string; editLines: EditLineCounts }> = [];
  const lines = patchText.split("\n");
  let currentPath: string | null = null;
  let currentMode: "update" | "add" | "delete" | null = null;
  let added = 0;
  let removed = 0;

  const flush = () => {
    if (currentPath !== null && currentMode !== null) {
      sections.push({ rawPath: currentPath, editLines: { added, removed } });
    }
    currentPath = null;
    currentMode = null;
    added = 0;
    removed = 0;
  };

  let sawCodexMarkers = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const header = /^\*\*\* (Update|Add|Delete) File:\s+(.+)$/.exec(trimmed);
    if (header?.[1] && header[2]) {
      sawCodexMarkers = true;
      flush();
      const verb = header[1];
      currentMode = verb === "Add" ? "add" : verb === "Delete" ? "delete" : "update";
      currentPath = header[2].trim();
      continue;
    }
    if (!sawCodexMarkers || currentPath === null) continue;
    const moveMatch = /^\*\*\* Move to:\s+(.+)$/.exec(trimmed);
    if (moveMatch?.[1]) {
      currentPath = moveMatch[1].trim();
      continue;
    }
    if (trimmed.startsWith("***")) continue;
    if (currentMode === "add") {
      if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) added += 1;
    } else if (currentMode === "delete") {
      if (rawLine.startsWith("-") && !rawLine.startsWith("---")) removed += 1;
    } else {
      if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) added += 1;
      else if (rawLine.startsWith("-") && !rawLine.startsWith("---")) removed += 1;
    }
  }
  flush();
  if (sawCodexMarkers) return sections;

  // Fallback: standard multi-file unified diff (`diff --git` or `---`/`+++` headers).
  let diffPath: string | null = null;
  let diffLines: string[] = [];
  const flushDiff = () => {
    if (diffPath !== null && diffPath !== "/dev/null") {
      sections.push({
        rawPath: diffPath,
        editLines: unifiedDiffLineCounts(diffLines.join("\n")),
      });
    }
    diffPath = null;
    diffLines = [];
  };

  for (const rawLine of lines) {
    const gitHeader = /^diff --git a\/(.+) b\/(.+)$/.exec(rawLine);
    if (gitHeader?.[2]) {
      flushDiff();
      diffPath = gitHeader[2].trim();
      continue;
    }
    if (rawLine.startsWith("+++ ")) {
      const plusPath = rawLine.slice(4).trim();
      if (plusPath !== "/dev/null") {
        const stripped = plusPath.startsWith("b/") ? plusPath.slice(2) : plusPath;
        if (diffPath === null) diffPath = stripped;
        else diffPath = stripped;
      }
      continue;
    }
    if (rawLine.startsWith("--- ")) {
      const minusPath = rawLine.slice(4).trim();
      if (diffPath === null && minusPath !== "/dev/null") {
        diffPath = minusPath.startsWith("a/") ? minusPath.slice(2) : minusPath;
      }
      continue;
    }
    if (diffPath !== null) {
      diffLines.push(rawLine);
    }
  }
  flushDiff();
  return sections;
}

function extractOpenCodePatchTargets(
  input: Record<string, unknown>,
  metadata: Record<string, unknown> | undefined,
  directory: string | undefined,
): OpenCodePatchTarget[] {
  const patchText = str(input.patchText) ?? str(input.patch) ?? str(metadata?.diff);
  const parsedSections = patchText ? parsePatchSections(patchText) : [];
  const countsByResolved = new Map<string, EditLineCounts>();
  const sectionResolvedOrder: string[] = [];
  for (const section of parsedSections) {
    const resolved = resolveOpenCodePath(section.rawPath, directory);
    if (!resolved) continue;
    const prev = countsByResolved.get(resolved);
    if (prev) {
      countsByResolved.set(resolved, {
        added: prev.added + section.editLines.added,
        removed: prev.removed + section.editLines.removed,
      });
    } else {
      countsByResolved.set(resolved, section.editLines);
      sectionResolvedOrder.push(resolved);
    }
  }

  const byResolved = new Map<string, OpenCodePatchTarget>();
  const upsertTarget = (rawPath: string | undefined, counts: EditLineCounts | undefined) => {
    const resolved = resolveOpenCodePath(rawPath, directory);
    if (!resolved) return;
    const existing = byResolved.get(resolved);
    const mergedCounts =
      counts !== undefined && existing?.editLines !== undefined
        ? {
            added: existing.editLines.added + counts.added,
            removed: existing.editLines.removed + counts.removed,
          }
        : (counts ?? existing?.editLines);
    byResolved.set(resolved, {
      resolvedPath: resolved,
      ...(mergedCounts !== undefined ? { editLines: mergedCounts } : {}),
    });
  };

  if (Array.isArray(metadata?.files) && metadata.files.length > 0) {
    for (const item of metadata.files) {
      if (typeof item === "string") {
        const resolved = resolveOpenCodePath(item, directory);
        upsertTarget(item, resolved ? countsByResolved.get(resolved) : undefined);
      } else if (isPlainObject(item)) {
        const rawPath =
          str(item.movePath) ??
          str(item.filePath) ??
          str(item.relativePath) ??
          str(item.path) ??
          str(item.file);
        const resolved = resolveOpenCodePath(rawPath, directory);
        let counts: EditLineCounts | undefined;
        if (typeof item.additions === "number" || typeof item.deletions === "number") {
          counts = { added: nonNegInt(item.additions), removed: nonNegInt(item.deletions) };
        } else if (typeof item.added === "number" || typeof item.removed === "number") {
          counts = { added: nonNegInt(item.added), removed: nonNegInt(item.removed) };
        } else if (typeof item.diff === "string") {
          counts = unifiedDiffLineCounts(item.diff);
        } else if (resolved) {
          counts = countsByResolved.get(resolved);
        }
        upsertTarget(rawPath, counts);
      }
    }
  } else if (sectionResolvedOrder.length > 0) {
    for (const resolved of sectionResolvedOrder) {
      byResolved.set(resolved, {
        resolvedPath: resolved,
        ...(countsByResolved.get(resolved) !== undefined
          ? { editLines: countsByResolved.get(resolved)! }
          : {}),
      });
    }
  } else {
    const explicit =
      str(input.filePath) ??
      str(input.file_path) ??
      str(input.path) ??
      str(metadata?.filePath) ??
      str(metadata?.file_path);
    if (explicit) {
      upsertTarget(explicit, deriveOpenCodeEditLines("ApplyPatch", input, metadata));
    }
  }

  return [...byResolved.values()].sort((a, b) =>
    a.resolvedPath < b.resolvedPath ? -1 : a.resolvedPath > b.resolvedPath ? 1 : 0,
  );
}

function extractSingleEditPath(
  input: Record<string, unknown>,
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  const explicit =
    str(input.filePath) ??
    str(input.file_path) ??
    str(input.path) ??
    str(metadata?.filePath) ??
    str(metadata?.file_path);
  if (explicit) return explicit;

  const files = metadata?.files;
  if (Array.isArray(files) && files.length === 1) {
    const first = files[0];
    if (typeof first === "string") return first;
    if (isPlainObject(first)) {
      return (
        str(first.filePath) ?? str(first.relativePath) ?? str(first.path) ?? str(first.file)
      );
    }
  }
  return undefined;
}

/** The start of a session. The daemon awaits git with `stop`, and gets null once that is
 *  aborted. */
export function* openCodeSessionStart(
  meta: OpenCodeSessionMeta,
  state: OpenCodeSessionState,
  stop?: AbortSignal,
): GitSteps<SessionStartEvent | null> {
  const cwd = meta.directory;
  const folder = yield* folderAtStart(cwd, meta.createdAt, state, { sessionId: meta.sessionId, branch: true }, stop);
  if (folder === null) return null;
  if (cwd) state.directory = cwd;
  keepStart(state, folder);
  const { repo, branch, githubRepository } = folder;
  const branchWorkType = branch ? classifyBranchWorkType(branch) : undefined;

  return {
    kind: "session.start",
    eventId: opencodeEventId(meta.sessionId, "start"),
    sessionId: meta.sessionId,
    at: meta.createdAt,
    ...repo,
    agent: "opencode",
    agentVersion: sanitizeAgentVersion(meta.agentVersion),
    capabilities: CAPABILITY_REGISTRY.opencode!,
    ...(branchWorkType !== undefined ? { branchWorkType } : {}),
    ...(githubRepository !== null ? { githubRepository } : {}),
    ...(meta.parentSessionId !== undefined
      ? { parentSessionId: meta.parentSessionId }
      : {}),
    ...(meta.rootSessionId !== undefined ? { rootSessionId: meta.rootSessionId } : {}),
    ...(meta.depth !== undefined ? { depth: meta.depth } : {}),
  };
}

export interface OpenCodeMessageRow {
  id?: unknown;
  seq: number;
  type: string;
  data: string | Record<string, unknown> | null;
  time_created: unknown;
  /** The row's blocks from `session_part`, where 2.4.6 and newer keep them. */
  parts?: readonly OpenCodePartRow[];
}

export interface OpenCodePartRow {
  ordinal: number;
  data: unknown;
}

export interface OpenCodeParsedMessage {
  events: SessionEvent[];
  /** The reply is still being written, or one of its tools runs. Nothing was read. */
  unfinished: boolean;
}

function parseObject(raw: unknown): Record<string, unknown> | undefined {
  if (isPlainObject(raw)) return raw;
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** One tool call of a reply, with the part of its event id that names it. */
interface OpenCodeToolBlock {
  key: string;
  block: Record<string, unknown>;
  /** A script whose own calls are listed behind it. It is no call of its own. */
  script?: true;
  /** The script that made this call. No time but its own is known. */
  calledBy?: Record<string, unknown>;
}

/**
 * The tool calls of a reply: in the row itself up to 2.0.x, in `session_part` since. An
 * `execute` block runs a script, and lists the tools the script called in its metadata,
 * with their input and status but without an exit code. Those are the calls then, and the
 * script around them is none, as other agents write no row for such a thing.
 */
function toolBlocksOf(
  data: Record<string, unknown>,
  parts: readonly OpenCodePartRow[],
): OpenCodeToolBlock[] {
  const inRow = [data.content, data.parts].find(
    (blocks): blocks is unknown[] => Array.isArray(blocks) && blocks.length > 0,
  );
  const blocks =
    inRow !== undefined
      ? inRow.map((block, index) => ({ key: String(index), block }))
      : parts.map((part) => ({ key: String(part.ordinal), block: parseObject(part.data) }));

  const out: OpenCodeToolBlock[] = [];
  for (const { key, block } of blocks) {
    if (!isPlainObject(block) || block.type !== "tool") continue;
    const blockState = isPlainObject(block.state) ? block.state : undefined;
    const metadata = isPlainObject(blockState?.metadata) ? blockState.metadata : undefined;
    if (!Array.isArray(metadata?.toolCalls) || metadata.toolCalls.length === 0) {
      out.push({ key, block });
      continue;
    }
    out.push({ key, block, script: true });
    metadata.toolCalls.forEach((nested: unknown, index) => {
      if (!isPlainObject(nested)) return;
      out.push({
        key: `${key}:call:${index}`,
        block: {
          type: "tool",
          name: nested.tool,
          state: { status: nested.status, input: nested.input },
        },
        calledBy: block,
      });
    });
  }
  return out;
}

/** When a call ran. The times stand on the block, or on its state in older rows. */
function toolTimes(block: Record<string, unknown>): { start?: number; end?: number } {
  const time = isPlainObject(block.time) ? block.time : {};
  const blockState = isPlainObject(block.state) ? block.state : {};
  const stateTime = isPlainObject(blockState.time) ? blockState.time : {};
  const start = time.ran ?? stateTime.start;
  const end = time.completed ?? stateTime.end;
  return {
    ...(typeof start === "number" ? { start } : {}),
    ...(typeof end === "number" ? { end } : {}),
  };
}

/**
 * The calls of a reply as a receipt has to count them. They can run side by side, so an
 * edit counts from its end and any other call from its start: a check vouches only for
 * the edits that were done when it began. A call without a time stays behind the one
 * before it.
 */
function inOrderOfEffect(blocks: readonly OpenCodeToolBlock[]): OpenCodeToolBlock[] {
  let before = -Infinity;
  return blocks
    .map((item) => {
      const edits = classifyEditToolName(
        mapOpenCodeToolName(str(item.block.tool) ?? str(item.block.name) ?? ""),
      );
      const { start, end } = toolTimes(item.calledBy ?? item.block);
      const at = edits ? end : start;
      before = at ?? before;
      return { item, at: before, afterChecks: edits && at !== undefined };
    })
    .sort((a, b) =>
      a.at === b.at ? Number(a.afterChecks) - Number(b.afterChecks) : a.at - b.at,
    )
    .map(({ item }) => item);
}

function toolDurationMs(block: Record<string, unknown>): number | undefined {
  const { start, end } = toolTimes(block);
  if (start === undefined || end === undefined) return undefined;
  const ms = Math.round(end - start);
  return ms >= 0 && ms <= 86_400_000 ? ms : undefined;
}

/**
 * Parse one `session_message` row into 0..n `SessionEvent`s, updating `state`.
 *
 * A reply is written step by step and its row changes until it is done, so an unfinished
 * one gives nothing. `final` reads it all the same, for a row that will not change any
 * more: a tool that still runs in it was killed, and has no known result.
 */
export function parseOpenCodeMessageRow(
  row: OpenCodeMessageRow,
  meta: OpenCodeSessionMeta,
  state: OpenCodeSessionState,
  final = false,
): OpenCodeParsedMessage {
  const at =
    normalizeOpenCodeTimestamp(row.time_created) ??
    state.lastActivityAt ??
    meta.createdAt;
  if (state.lastActivityAt === null || at > state.lastActivityAt) state.lastActivityAt = at;

  if (row.type === "user") {
    return {
      events: [
        {
          kind: "session.prompt",
          eventId: opencodeEventId(meta.sessionId, `prompt:${row.seq}`),
          sessionId: meta.sessionId,
          at,
        },
      ],
      unfinished: false,
    };
  }

  // A compaction is a reply too: it has a model and tokens, but no tools.
  if (row.type !== "assistant" && row.type !== "compaction") {
    return { events: [], unfinished: false };
  }

  const data = parseObject(row.data);
  if (data === undefined) return { events: [], unfinished: false };

  const blocks = toolBlocksOf(data, row.parts ?? []);
  const time = isPlainObject(data.time) ? data.time : undefined;
  const open =
    row.type === "compaction"
      ? data.status === "running"
      : (time !== undefined && time.completed === undefined) ||
        blocks.some(({ block }) => {
          const status = isPlainObject(block.state) ? str(block.state.status) : undefined;
          return time?.completed === undefined && (status === "pending" || status === "running");
        });
  if (open && !final) return { events: [], unfinished: true };

  const events: SessionEvent[] = [];

  // Token accumulation (`data.tokens`: input, output, reasoning, cache.read, cache.write).
  const rawModelObj = isPlainObject(data.model) ? data.model : undefined;
  const rawModel =
    rawModelObj?.id ??
    rawModelObj?.modelID ??
    data.modelID ??
    data.modelId ??
    (typeof data.model === "string" ? data.model : undefined);
  const model = sanitizeModelId(rawModel);

  const tokensObj = isPlainObject(data.tokens) ? data.tokens : undefined;
  if (tokensObj) {
    const cacheObj = isPlainObject(tokensObj.cache) ? tokensObj.cache : undefined;
    const input = nonNegInt(tokensObj.input);
    const output = nonNegInt(tokensObj.output) + nonNegInt(tokensObj.reasoning);
    const cacheRead = nonNegInt(cacheObj?.read ?? tokensObj.cacheRead);
    const cacheWrite = nonNegInt(cacheObj?.write ?? tokensObj.cacheWrite);

    if (input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0) {
      const acc = countsOf(state.tokensByModel, model) ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      acc.inputTokens += input;
      acc.outputTokens += output;
      acc.cacheReadTokens += cacheRead;
      acc.cacheWriteTokens += cacheWrite;
      state.tokensByModel[model] = acc;

      const models = Object.keys(state.tokensByModel)
        .sort()
        .slice(0, EVENT_MODEL_LIMIT)
        .map((m) => ({
          model: m,
          ...state.tokensByModel[m]!,
        }))
        .filter(
          (m) =>
            m.inputTokens > 0 ||
            m.outputTokens > 0 ||
            m.cacheReadTokens > 0 ||
            m.cacheWriteTokens > 0,
        );
      if (models.length > 0) {
        const eventId = opencodeEventId(meta.sessionId, `tokens:${row.seq}`);
        events.push({
          kind: "session.tokens",
          eventId: state.countedOnce === true ? countedOnceEventId(eventId) : eventId,
          sessionId: meta.sessionId,
          at,
          models,
        });
      }
    }
  }

  // Tool content blocks (`state.status` in `["completed", "error"]`).
  const settings = captureSettings();
  for (const { key, block, script } of inOrderOfEffect(blocks)) {
    const blockState = isPlainObject(block.state) ? block.state : undefined;
    if (!blockState || script === true) continue;
    const status = str(blockState.status);
    if (status !== "completed" && status !== "error" && status !== "running") continue;

    const rawTool = str(block.tool) ?? str(block.name);
    if (!rawTool) continue;
    const toolName = mapOpenCodeToolName(rawTool);
    const input = isPlainObject(blockState.input) ? blockState.input : {};
    const metadata = isPlainObject(blockState.metadata) ? blockState.metadata : undefined;
    const command =
      toolName === "Bash" ? (str(input.command) ?? str(input.cmd)) : undefined;

    let errored: boolean | undefined =
      status === "running" ? undefined : status === "error" || metadata?.error === true;
    let check: CheckResult | undefined;
    if (toolName === "Bash") {
      const exit = metadata?.exit ?? metadata?.exitCode ?? metadata?.exit_code;
      let end: LineEnd = "unknown";
      if (typeof exit === "number" && Number.isFinite(exit)) {
        end = errored === true && exit === 0 ? "failed" : exit;
        errored = end !== 0;
      } else if (errored === false) {
        // Killed, timed out or in the background: no result of the command.
        errored = undefined;
      }
      if (command !== undefined) check = checkResult(command, end);
    }
    const result = callResultFields(check, errored);
    const durationMs = toolDurationMs(block);

    const call: ToolCallEvent = {
      kind: "tool.call",
      eventId: opencodeEventId(meta.sessionId, `tool:${row.seq}:${key}`),
      sessionId: meta.sessionId,
      at,
      toolName,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      ...result,
      ...(durationMs !== undefined ? { durationMs } : {}),
    };

    if (command !== undefined) {
      const uk = classifyUndo(command);
      if (uk !== undefined) {
        call.undoKind = uk;
      }
    }

    if (errored === false && toolName === "ApplyPatch") {
      const directory = meta.directory || state.directory;
      const targets = extractOpenCodePatchTargets(input, metadata, directory);
      if (targets.length > 1) {
        for (let p = 0; p < targets.length; p++) {
          const target = targets[p]!;
          const patchCall: ToolCallEvent = {
            kind: "tool.call",
            eventId: opencodeEventId(meta.sessionId, `tool:${row.seq}:${key}:patch:${p}`),
            sessionId: meta.sessionId,
            at,
            toolName: "ApplyPatch",
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0,
            errored: false,
          };
          if (settings.lineCounts && target.editLines !== undefined) {
            patchCall.linesAdded = target.editLines.added;
            patchCall.linesRemoved = target.editLines.removed;
          }
          if (settings.fileSignals) {
            const fileIdentity = fileIdentityForPath(target.resolvedPath, settings.fileLabels);
            patchCall.fileId = fileIdentity.fileId;
            patchCall.dirId = fileIdentity.dirId;
            if (fileIdentity.fileCategory !== undefined) {
              patchCall.fileCategory = fileIdentity.fileCategory;
            }
            if (fileIdentity.fileLanguage !== undefined) {
              patchCall.fileLanguage = fileIdentity.fileLanguage;
            }
            if (fileIdentity.fileLabel !== undefined) {
              patchCall.fileLabel = fileIdentity.fileLabel;
            }
            if (fileIdentity.dirLabel !== undefined) {
              patchCall.dirLabel = fileIdentity.dirLabel;
            }
          }
          if (state.receipt !== null) addCallToReceipt(state.receipt, patchCall);
          events.push(patchCall);
        }
        continue;
      }

      if (settings.lineCounts) {
        const editLines =
          targets[0]?.editLines ?? deriveOpenCodeEditLines(toolName, input, metadata);
        if (editLines !== undefined) {
          call.linesAdded = editLines.added;
          call.linesRemoved = editLines.removed;
        }
      }
      if (settings.fileSignals && targets[0] !== undefined) {
        const fileIdentity = fileIdentityForPath(targets[0].resolvedPath, settings.fileLabels);
        call.fileId = fileIdentity.fileId;
        call.dirId = fileIdentity.dirId;
        if (fileIdentity.fileCategory !== undefined) {
          call.fileCategory = fileIdentity.fileCategory;
        }
        if (fileIdentity.fileLanguage !== undefined) {
          call.fileLanguage = fileIdentity.fileLanguage;
        }
        if (fileIdentity.fileLabel !== undefined) {
          call.fileLabel = fileIdentity.fileLabel;
        }
        if (fileIdentity.dirLabel !== undefined) {
          call.dirLabel = fileIdentity.dirLabel;
        }
      }
    } else if (
      errored === false &&
      (toolName === "Edit" || toolName === "MultiEdit" || toolName === "Write")
    ) {
      if (settings.lineCounts) {
        const editLines = deriveOpenCodeEditLines(toolName, input, metadata);
        if (editLines !== undefined) {
          call.linesAdded = editLines.added;
          call.linesRemoved = editLines.removed;
        }
      }
      if (settings.fileSignals) {
        const rawPath = extractSingleEditPath(input, metadata);
        const resolved = resolveOpenCodePath(rawPath, meta.directory || state.directory);
        if (resolved !== undefined) {
          const fileIdentity = fileIdentityForPath(resolved, settings.fileLabels);
          call.fileId = fileIdentity.fileId;
          call.dirId = fileIdentity.dirId;
          if (fileIdentity.fileCategory !== undefined) {
            call.fileCategory = fileIdentity.fileCategory;
          }
          if (fileIdentity.fileLanguage !== undefined) {
            call.fileLanguage = fileIdentity.fileLanguage;
          }
          if (fileIdentity.fileLabel !== undefined) {
            call.fileLabel = fileIdentity.fileLabel;
          }
          if (fileIdentity.dirLabel !== undefined) {
            call.dirLabel = fileIdentity.dirLabel;
          }
        }
      }
    }

    if (toolName === "Task") {
      const childId = sanitizeSessionId(
        metadata?.sessionId ??
          metadata?.sessionID ??
          metadata?.session_id ??
          input.sessionId ??
          input.sessionID ??
          input.session_id,
      );
      if (childId !== undefined) {
        call.spawnedSessionId = childId;
      }
    }

    if (state.receipt !== null) addCallToReceipt(state.receipt, call);
    events.push(call);
  }

  return { events, unfinished: false };
}

export function buildOpenCodeSessionIntegrity(
  sessionId: string,
  seq: number,
  at: string,
  state: OpenCodeSessionState,
  repo: SessionRepo,
  hygiene?: SessionHygieneFacts,
): SessionIntegrityEvent | null {
  if (state.receipt === null) return null;
  return {
    kind: "session.integrity",
    eventId: opencodeEventId(sessionId, `integrity:${seq}`),
    sessionId,
    at,
    ...repo,
    receipt: receiptFromState(state.receipt, hygiene),
  };
}
