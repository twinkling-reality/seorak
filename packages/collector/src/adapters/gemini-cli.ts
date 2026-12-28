/**
 * adapters/gemini-cli.ts — Gemini CLI hook adapter (`~/.gemini/settings.json`).
 *
 * Gemini CLI invokes command hooks with JSON on stdin (`SessionStart`, `BeforeAgent`,
 * `AfterTool`, `Notification`, `SessionEnd`) and requires every hook command to write
 * valid JSON (`{}`) to `process.stdout` before exiting (`stdoutJsonAck: true`).
 *
 * `Notification` comes before the dialog that asks for a permission, and nothing comes
 * with the answer: AfterTool ends the wait after a yes, and after a no only the next
 * `BeforeAgent`, which stands for the prompt that was typed.
 *
 * Tokens are recorded per assistant message in Gemini CLI's session chat files
 * (`~/.gemini/tmp/<project>/chats/session-*.json*`, and `chats/<session id>/*.jsonl` for
 * its subagents) as `tokens` + `model`: `cached` is a part of `input`, while `thoughts`
 * stands beside `output` and `tool` beside `input`. Because a single assistant turn can
 * fan out across multiple tool calls, `CAPABILITY_REGISTRY["gemini-cli"]` declares
 * `costScope: "session"` and cumulative totals ride `session.tokens`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { EVENT_MODEL_LIMIT } from "@seorak/types/event-validation";
import type { KnownToolName, SessionEndReason } from "@seorak/types";
import { captureSettings } from "../capture-settings.ts";
import { diffLineCounts, lineCount, type EditLineCounts } from "../edit-lines.ts";
import { fileIdentityForPath } from "../file-id.ts";
import { isPlainObject, nonNegInt } from "../json-guards.ts";
import { sanitizeToolName } from "../tool-name.ts";
import { readThroughCache, type ChatReplies } from "./gemini-chat-cache.ts";
import { geminiShellEnd, type ShellEnd } from "./gemini-shell.ts";
import {
  sanitizeAgentVersion,
  sanitizeModelId,
  sanitizeSessionId,
  type CanonicalInput,
  type CanonicalPhase,
  type CanonicalSessionTokenModel,
} from "./types.ts";

const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function hasGeminiArgvHint(): boolean {
  return process.argv.some((arg) => arg === "--seorak-agent=gemini-cli");
}

/**
 * True when `raw` came from Gemini CLI rather than Claude Code.
 *
 * Note: both Claude Code and Gemini CLI name their start/end hooks
 * `SessionStart` and `SessionEnd`, so `SessionStart` / `SessionEnd` match Gemini
 * ONLY when accompanied by a Gemini-specific field (`project_dir`, `gemini_version`,
 * a `.gemini` / `chats/session-*.json` `transcript_path`, `GEMINI_CLI=1`, or
 * the `--seorak-agent=gemini-cli` marker installed into `~/.gemini/settings.json`).
 * `AfterTool` is unique to Gemini CLI and matches unconditionally.
 */
export function isGeminiCliHookPayload(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  if (hasGeminiArgvHint() || process.env.GEMINI_CLI === "1") return true;
  if (raw.agent === "gemini-cli") return true;
  const eventName = str(raw.hook_event_name);
  if (
    eventName === "AfterTool" ||
    eventName === "BeforeTool" ||
    eventName === "BeforeAgent" ||
    eventName === "AfterAgent"
  ) {
    return true;
  }
  if (typeof raw.project_dir === "string") return true;
  if (typeof raw.gemini_version === "string") return true;
  const transcriptPath = str(raw.transcript_path);
  if (
    transcriptPath !== undefined &&
    (transcriptPath.includes("/.gemini/") ||
      transcriptPath.includes("\\.gemini\\") ||
      /(?:^|[\\/])chats[\\/]session-[^\\/]+\.jsonl?$/i.test(transcriptPath))
  ) {
    return true;
  }
  return false;
}

function mapGeminiEndReason(raw: unknown): SessionEndReason {
  switch (raw) {
    case "exit":
    case "prompt_input_exit":
      return "prompt_input_exit";
    case "clear":
    case "resume":
    case "logout":
    case "bypass_permissions_disabled":
    case "other":
      return raw;
    default:
      return "other";
  }
}

export function mapGeminiToolName(
  rawName: string | undefined,
): KnownToolName | "mcp" | "other" {
  if (!rawName) return "other";
  if (rawName.startsWith("mcp_") || rawName.toLowerCase().startsWith("mcp:")) {
    return "mcp";
  }
  switch (rawName) {
    case "run_shell_command":
    case "shell":
    case "bash":
    case "Bash":
      return "Bash";
    case "replace":
    case "edit_file":
    case "edit":
    case "Edit":
      return "Edit";
    case "write_file":
    case "create_file":
    case "Write":
      return "Write";
    case "read_file":
    case "read_many_files":
    case "view_file":
    case "Read":
      return "Read";
    case "grep_search":
    case "search_file_content":
    case "grep":
    case "Grep":
      return "Grep";
    case "glob":
    case "find_by_name":
    case "list_directory":
    case "Glob":
      return "Glob";
    case "web_fetch":
    case "WebFetch":
      return "WebFetch";
    case "google_web_search":
    case "web_search":
    case "WebSearch":
      return "WebSearch";
    case "write_todos":
    case "TodoWrite":
      return "TodoWrite";
    case "delegate_to_agent":
    case "invoke_subagent":
    case "subagent":
    case "task":
    case "Task":
      return "Task";
    default:
      return sanitizeToolName(rawName);
  }
}

function resolveFilePath(
  rawPath: string | undefined,
  cwd: string | undefined,
): string | undefined {
  if (!rawPath || rawPath.length === 0) return undefined;
  if (isAbsolute(rawPath)) return normalize(rawPath);
  if (cwd && isAbsolute(cwd)) return normalize(resolve(cwd, rawPath));
  return rawPath;
}

function deriveGeminiEditLines(
  mappedTool: string,
  toolInput: Record<string, unknown> | undefined,
): EditLineCounts | undefined {
  if (!toolInput) return undefined;
  if (mappedTool === "Edit") {
    const oldStr =
      str(toolInput.old_string) ??
      str(toolInput.target) ??
      str(toolInput.oldText);
    const newStr =
      str(toolInput.new_string) ??
      str(toolInput.replacement) ??
      str(toolInput.newText);
    if (oldStr !== undefined && newStr !== undefined) {
      return diffLineCounts(oldStr, newStr);
    }
  }
  if (mappedTool === "Write") {
    const content = str(toolInput.content) ?? str(toolInput.file_text);
    if (content !== undefined) {
      return { added: lineCount(content), removed: 0 };
    }
  }
  return undefined;
}

function isGeminiChatTranscriptPath(path: string): boolean {
  return (
    path.includes("/.gemini/") ||
    path.includes("\\.gemini\\") ||
    /(?:^|[\\/])chats[\\/]session-[^\\/]+\.jsonl?$/i.test(path) ||
    /(?:^|[\\/])session-[^\\/]+\.jsonl?$/i.test(path)
  );
}

interface ChatFile {
  messages: Record<string, unknown>[];
  /** The model that a file of one JSON object names for all of its messages. */
  model: string | undefined;
}

/** One chat file, `"no rows"` when it holds no whole row yet, or undefined when it is missing
 *  or too large to read whole. A row that is cut off is left for the next read. */
function readChatFile(path: string): ChatFile | "no rows" | undefined {
  let rawText: string;
  try {
    if (!existsSync(path)) return undefined;
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_TRANSCRIPT_BYTES) {
      return undefined;
    }
    rawText = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }

  const messages: Record<string, unknown>[] = [];
  let model: string | undefined;

  const trimmed = rawText.trim();
  if (!trimmed) return "no rows";

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainObject(parsed)) {
      model = str(parsed.model);
      if (Array.isArray(parsed.messages)) {
        for (const msg of parsed.messages) {
          if (isPlainObject(msg)) messages.push(msg);
        }
      }
    } else if (Array.isArray(parsed)) {
      for (const msg of parsed) {
        if (isPlainObject(msg)) messages.push(msg);
      }
    }
  } catch {
    let wholeRows = 0;
    // Support newline-delimited JSONL chat logs as well (`session-*.jsonl`).
    for (const line of trimmed.split("\n")) {
      const lineTrimmed = line.trim();
      if (!lineTrimmed) continue;
      try {
        const row: unknown = JSON.parse(lineTrimmed);
        if (!isPlainObject(row)) continue;
        wholeRows += 1;
        if (Array.isArray(row.messages)) {
          model = str(row.model) ?? model;
          for (const msg of row.messages) {
            if (isPlainObject(msg)) messages.push(msg);
          }
        } else {
          messages.push(row);
        }
      } catch {
        continue;
      }
    }
    if (wholeRows === 0) return "no rows";
  }
  return { messages, model };
}

/** What each reply of a chat file used. Gemini CLI writes a reply again, under the same id,
 *  whenever its tokens or its tool calls change, so the last row of an id counts. */
function repliesOf({ messages, model }: ChatFile): ChatReplies {
  const replies: ChatReplies = new Map();
  for (const [index, msg] of messages.entries()) {
    const tokens = isPlainObject(msg.tokens) ? msg.tokens : undefined;
    if (!tokens) continue;
    const cached = nonNegInt(tokens.cached ?? tokens.cacheRead ?? tokens.cache_read_tokens);
    const named = msg.model ?? model;
    replies.set(str(msg.id) ?? index, {
      model: named === undefined ? null : sanitizeModelId(named),
      // The prompt holds the cached part. What tools gave back to the model stands beside it.
      inputTokens: Math.max(0, nonNegInt(tokens.input) - cached) + nonNegInt(tokens.tool),
      outputTokens: nonNegInt(tokens.output) + nonNegInt(tokens.thoughts),
      cacheReadTokens: cached,
    });
  }
  return replies;
}

/**
 * The replies in the chat files of a session's subagents, by file, or undefined when one of
 * them or their folder cannot be read. Gemini CLI names that folder after the session and
 * puts it beside the session's own file, which holds nothing of them.
 */
function readSubagentReplies(
  transcriptPath: string,
  sessionId: string | undefined,
): Map<string, ChatReplies> | undefined {
  if (sessionId === undefined) return new Map();
  const folder = join(dirname(transcriptPath), sessionId.replace(/[^a-zA-Z0-9_-]/g, "_"));
  let paths: string[];
  try {
    paths = readdirSync(folder)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(folder, name));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? new Map() : undefined;
  }
  const replies = readThroughCache(folder, paths, (path) => {
    const chat = readChatFile(path);
    // A subagent's file only grows, so without a row it has held no reply yet.
    return chat === "no rows" ? new Map() : chat && repliesOf(chat);
  });
  return replies && new Map(paths.map((path, index) => [path, replies[index]!]));
}

/**
 * Read cumulative per-model token totals of a Gemini CLI session from its chat file
 * (`~/.gemini/tmp/<hash>/chats/session-*.json` or `.jsonl`) and those of its subagents.
 *
 * An id counts once across all of these files. A reply that was rewound was used all the same.
 *
 * Content (`content`, `thoughts`, tool payloads) is NEVER lifted; only per-message
 * `tokens` and sanitized `model` names are summed.
 */
export function readGeminiSessionTokens(
  transcriptPath: string | undefined,
  sessionId?: string,
  fallbackModel?: string,
): CanonicalSessionTokenModel[] | undefined {
  if (!transcriptPath || !isGeminiChatTranscriptPath(transcriptPath)) {
    return undefined;
  }

  const chat = readChatFile(transcriptPath);
  // The session's own file can be one JSON object that is being written anew.
  if (chat === undefined || chat === "no rows") return undefined;
  // Without one of its files the total would read as that of a session that used less.
  const ofSubagents = readSubagentReplies(transcriptPath, sessionId);
  if (ofSubagents === undefined) return undefined;
  const replies = new Map<string, CanonicalSessionTokenModel>();
  for (const [path, ofFile] of [[transcriptPath, repliesOf(chat)] as const, ...ofSubagents]) {
    for (const [id, { model, ...used }] of ofFile) {
      replies.set(typeof id === "string" ? id : `${path}#${id}`, {
        model: model ?? sanitizeModelId(fallbackModel),
        ...used,
        cacheWriteTokens: 0,
      });
    }
  }

  const byModel = new Map<string, CanonicalSessionTokenModel>();
  for (const reply of replies.values()) {
    if (reply.inputTokens + reply.outputTokens + reply.cacheReadTokens === 0) continue;
    const total = byModel.get(reply.model);
    if (total === undefined) {
      byModel.set(reply.model, reply);
      continue;
    }
    total.inputTokens += reply.inputTokens;
    total.outputTokens += reply.outputTokens;
    total.cacheReadTokens += reply.cacheReadTokens;
  }

  const out = [...byModel.values()]
    .sort((a, b) => a.model.localeCompare(b.model))
    .slice(0, EVENT_MODEL_LIMIT);

  return out.length > 0 ? out : undefined;
}

function resolveGeminiPhase(
  raw: Record<string, unknown>,
  fallbackPhase?: CanonicalPhase,
): "start" | "tool" | "end" | "userPrompt" | "notification" | undefined {
  const eventName = str(raw.hook_event_name);
  switch (eventName) {
    case "SessionStart":
      return "start";
    case "AfterTool":
      return "tool";
    case "SessionEnd":
      return "end";
    case "BeforeAgent":
      return "userPrompt";
    case "Notification":
      return "notification";
    default:
      if (eventName !== undefined) return undefined;
      break;
  }
  if (typeof raw.tool_name === "string" || isPlainObject(raw.tool_response)) {
    if (fallbackPhase === undefined || fallbackPhase === "toolUse" || fallbackPhase === "toolUseFailure") {
      return "tool";
    }
  }
  switch (fallbackPhase) {
    case "start":
      return "start";
    case "end":
      return "end";
    case "userPrompt":
      return "userPrompt";
    case "notification":
      return "notification";
    default:
      return undefined;
  }
}

export function parseGeminiCliHook(
  raw: unknown,
  fallbackPhase?: CanonicalPhase,
): CanonicalInput | undefined {
  if (!isPlainObject(raw)) return undefined;
  const kind = resolveGeminiPhase(raw, fallbackPhase);
  if (!kind) return undefined;

  const sessionId = sanitizeSessionId(raw.session_id);
  const cwd = str(raw.project_dir) ?? str(raw.cwd) ?? str(process.env.GEMINI_PROJECT_DIR);
  const agentVersion = sanitizeAgentVersion(
    raw.gemini_version ?? process.env.GEMINI_CLI_VERSION,
  );
  const transcriptPath = str(raw.transcript_path);
  const rawModel = str(raw.model);
  const sanitizedModel = rawModel !== undefined ? sanitizeModelId(rawModel) : undefined;

  const parentSessionId = sanitizeSessionId(raw.parent_session_id);
  const rootSessionId = sanitizeSessionId(raw.root_session_id) ?? parentSessionId;
  const rawDepth = raw.depth;
  const depth =
    typeof rawDepth === "number" && Number.isInteger(rawDepth) && rawDepth >= 0 && rawDepth <= 64
      ? rawDepth
      : parentSessionId !== undefined
        ? 1
        : undefined;

  const attachCommon = (base: CanonicalInput): CanonicalInput => {
    base.agent = "gemini-cli";
    base.agentVersion = agentVersion;
    base.stdoutJsonAck = true;
    if (sessionId !== undefined) base.sessionId = sessionId;
    if (cwd !== undefined) base.cwd = cwd;
    if (transcriptPath !== undefined) base.transcriptPath = transcriptPath;
    if (sanitizedModel !== undefined && sanitizedModel !== "unknown") {
      base.model = sanitizedModel;
    }
    if (parentSessionId !== undefined) base.parentSessionId = parentSessionId;
    if (rootSessionId !== undefined) base.rootSessionId = rootSessionId;
    if (depth !== undefined) base.depth = depth;
    return base;
  };

  /** With the time from before the read: another hook that reads more can store it first, and a
   *  total that then seems to fall counts again. */
  const attachTokens = (base: CanonicalInput): CanonicalInput => {
    const at = new Date().toISOString();
    const sessionTokens = readGeminiSessionTokens(transcriptPath, sessionId, sanitizedModel);
    if (sessionTokens !== undefined) {
      base.sessionTokens = sessionTokens;
      base.sessionTokensAt = at;
    }
    return base;
  };

  if (kind === "start") {
    return attachCommon({ phase: "start" });
  }

  if (kind === "end") {
    const canonical = attachCommon({
      phase: "end",
      endReason: mapGeminiEndReason(raw.reason),
    });
    return attachTokens(canonical);
  }

  if (kind === "userPrompt") {
    return attachCommon({ phase: "userPrompt" });
  }

  if (kind === "notification") {
    // `ToolPermission` is the one type there is. `message` and `details` hold the command
    // or the file it asks about: CONTENT, never read.
    return attachCommon({
      phase: "notification",
      notificationType:
        raw.notification_type === "ToolPermission" ? "permission_prompt" : "other",
    });
  }

  // AfterTool
  const rawToolName = str(raw.tool_name);
  // Still this event. Undefined would call it one that no hook captures.
  if (rawToolName === undefined) return attachCommon({ phase: "toolUse" });
  const mappedTool = mapGeminiToolName(rawToolName);
  const toolInput = isPlainObject(raw.tool_input) ? raw.tool_input : undefined;
  const toolResponse = isPlainObject(raw.tool_response) ? raw.tool_response : undefined;

  const end: ShellEnd =
    mappedTool === "Bash"
      ? geminiShellEnd(toolResponse)
      : { errored: Boolean(toolResponse?.error) };
  const errored = end.errored === true;

  const canonical = attachCommon({
    phase: errored ? "toolUseFailure" : "toolUse",
    toolName: mappedTool,
    ...end,
  });

  if (mappedTool === "Bash") {
    const command = str(toolInput?.command) ?? str(toolInput?.cmd);
    if (command !== undefined) canonical.verificationCommand = command;
  }

  if (mappedTool === "Task" && toolResponse) {
    const childId = sanitizeSessionId(
      toolResponse.session_id ?? toolResponse.conversationId ?? toolResponse.child_session_id,
    );
    if (childId !== undefined) {
      canonical.spawnedSessionId = childId;
    }
  }

  if (!errored) {
    const settings = captureSettings();
    if (settings.lineCounts) {
      const editLines = deriveGeminiEditLines(mappedTool, toolInput);
      if (editLines !== undefined) canonical.editLines = editLines;
    }
    if (settings.fileSignals && (mappedTool === "Edit" || mappedTool === "Write")) {
      const rawPath =
        str(toolInput?.file_path) ??
        str(toolInput?.path) ??
        str(toolInput?.target_file);
      const resolved = resolveFilePath(rawPath, cwd);
      if (resolved !== undefined) {
        canonical.file = fileIdentityForPath(resolved, settings.fileLabels);
      }
    }
  }

  return attachTokens(canonical);
}
