/**
 * adapters/cursor.ts — Cursor 1.7+ hook adapter (`~/.cursor/hooks.json`).
 *
 * Cursor hooks send JSON over stdin with `cursor_version`, `conversation_id`,
 * `workspace_roots`, and camelCase `hook_event_name` values (`sessionStart`,
 * `postToolUse`, `postToolUseFailure`, `afterFileEdit`, `sessionEnd`).
 *
 * Cursor sends some calls twice, and each is stored from one of the two:
 *   - a shell command from `postToolUse*`, which has its exit code. `afterShellExecution`
 *     has none in any version.
 *   - an edit from `afterFileEdit`, which has the changed lines. `postToolUse` has the
 *     whole new file, for a replaced line too.
 *   - a subagent from `postToolUse` of Task, which has the child session. `subagentStart`
 *     has the id of the call.
 *
 * Cursor exposes zero token or cost telemetry locally (`CAPABILITY_REGISTRY.cursor`
 * declares `hasTokens: false, cost: "none"`), so `toToolCall` emits schema-zero
 * token/cost fields that `canPriceWork` excludes from all dollar aggregates.
 *
 * PRIVACY: raw file paths, diff strings, shell commands, and outputs are read
 * locally only to derive salted file ids, line counts, and closed verification
 * enums, then immediately discarded.
 */
import { isAbsolute, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { KnownToolName, SessionEndReason } from "@seorak/types";
import { captureSettings } from "../capture-settings.ts";
import {
  diffLineCounts,
  sumEditLineCounts,
  type EditLineCounts,
} from "../edit-lines.ts";
import { fileIdentityForPath } from "../file-id.ts";
import { isPlainObject } from "../json-guards.ts";
import { sanitizeToolName } from "../tool-name.ts";
import {
  sanitizeAgentVersion,
  sanitizeModelId,
  sanitizeSessionId,
  type CanonicalInput,
  type CanonicalPhase,
} from "./types.ts";

const CURSOR_HOOK_EVENTS = new Set([
  "sessionStart",
  "postToolUse",
  "postToolUseFailure",
  "afterFileEdit",
  "afterShellExecution",
  "subagentStart",
  "subagentStop",
  "sessionEnd",
  "beforeSubmitPrompt",
  "stop",
]);

/** The last line of a shell that did not find the program or the folder. */
const NOT_FOUND = /(?:^|\n)(?:\/\S*\/)?(?:ba|z|da)?sh:[^\n]*(?:not found|No such file or directory)[^\n]*$/;
/** What Cursor says of a command that it did not run. */
const REFUSED =
  /^(?:Command rejected$|Command is not allowed|Command blocked: |Denied: |Failed to spawn command)/;
const EDITS = new Set(["Edit", "MultiEdit", "Write"]);

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * True when `raw` carries Cursor 1.7+ hook markers (`cursor_version`,
 * `conversation_id` + `workspace_roots`, or a Cursor camelCase hook event).
 */
export function isCursorHookPayload(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  if (process.argv.some((arg) => arg === "--seorak-agent=cursor")) return true;
  if (typeof raw.cursor_version === "string") return true;
  if (
    typeof raw.hook_event_name === "string" &&
    CURSOR_HOOK_EVENTS.has(raw.hook_event_name)
  ) {
    return true;
  }
  if (
    typeof raw.conversation_id === "string" &&
    (Array.isArray(raw.workspace_roots) ||
      Array.isArray(raw.edits) ||
      typeof raw.generation_id === "string")
  ) {
    return true;
  }
  return false;
}

function resolveWorkspaceRoot(raw: Record<string, unknown>): string | undefined {
  const roots = raw.workspace_roots;
  const first =
    Array.isArray(roots) && typeof roots[0] === "string"
      ? roots[0]
      : str(raw.cwd);
  if (!first || first.length === 0) return undefined;
  if (first.startsWith("file://")) {
    try {
      return fileURLToPath(first);
    } catch {
      return undefined;
    }
  }
  return first;
}

function resolveEditPath(rawPath: string | undefined, cwd: string | undefined): string | undefined {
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

function mapCursorEndReason(raw: unknown): SessionEndReason {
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

function mapCursorToolName(rawName: string | undefined): KnownToolName | "mcp" | "other" {
  if (!rawName) return "other";
  if (rawName.startsWith("mcp__") || rawName.toLowerCase().startsWith("mcp:")) {
    return "mcp";
  }
  switch (rawName) {
    case "Shell":
    case "Bash":
    case "shell":
    case "bash":
    case "run_terminal_cmd":
      return "Bash";
    case "Edit":
    case "StrReplace":
    case "edit_file":
    case "replace":
      return "Edit";
    case "MultiEdit":
    case "multi_edit":
      return "MultiEdit";
    case "Write":
    case "Delete":
    case "write_file":
    case "create_file":
      return "Write";
    case "Read":
    case "read_file":
      return "Read";
    case "Grep":
    case "grep":
    case "ripgrep":
      return "Grep";
    case "Glob":
    case "glob":
    case "file_search":
    case "list_dir":
      return "Glob";
    case "WebFetch":
    case "web_fetch":
      return "WebFetch";
    case "WebSearch":
    case "web_search":
      return "WebSearch";
    case "TodoWrite":
    case "todo_write":
      return "TodoWrite";
    case "NotebookEdit":
    case "edit_notebook":
      return "NotebookEdit";
    case "Task":
    case "Subagent":
    case "subagent":
      return "Task";
    default:
      return sanitizeToolName(rawName);
  }
}

function deriveCursorEditsDelta(edits: unknown): EditLineCounts | undefined {
  if (!Array.isArray(edits)) return undefined;
  const parts: EditLineCounts[] = [];
  for (const item of edits) {
    if (!isPlainObject(item)) continue;
    const oldStr = str(item.old_string) ?? str(item.oldText);
    const newStr = str(item.new_string) ?? str(item.newText);
    if (oldStr === undefined || newStr === undefined) continue;
    parts.push(diffLineCounts(oldStr, newStr));
  }
  return parts.length > 0 ? sumEditLineCounts(parts) : undefined;
}

/** The JSON text Cursor hands over as `tool_output`, or undefined when it is no object. */
function parseToolOutput(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How a shell command ended. Before the middle of 2026 a command that failed came through
 * `postToolUse` with its `exitCode`, since then through `postToolUseFailure` without one.
 */
function cursorShellEnd(
  raw: Record<string, unknown>,
  toolInput: Record<string, unknown> | undefined,
  failed: boolean,
): Pick<CanonicalInput, "commandEnd" | "errored" | "durationMs"> {
  if (failed) {
    // `error_message` is the output of the command, or a sentence of Cursor in its place.
    const message = str(raw.error_message) ?? "";
    const code = /^Command failed with exit code (\d+)$/.exec(message)?.[1];
    if (raw.failure_type === "permission_denied" || raw.duration === 0 || REFUSED.test(message)) {
      return { commandEnd: "not-run", errored: true };
    }
    if (NOT_FOUND.test(message)) return { commandEnd: "not-started", errored: true };
    if (raw.failure_type === "timeout" || raw.is_interrupt === true) {
      return { commandEnd: "unknown", errored: true };
    }
    return { commandEnd: code === undefined ? "failed" : Number(code), errored: true };
  }
  const output = parseToolOutput(raw.tool_output);
  const code = output?.exitCode;
  if (typeof code !== "number") {
    // Only a command that was started in the background has a shell id.
    return output?.shell_id === undefined
      ? { commandEnd: "unknown" }
      : { commandEnd: "unknown", errored: false, durationMs: null };
  }
  if (code !== 0) return { commandEnd: code, errored: true };
  // A command that outlives its time goes on in the background and is told as 0.
  if (
    typeof toolInput?.timeout === "number" &&
    typeof raw.duration === "number" &&
    raw.duration >= toolInput.timeout
  ) {
    return { commandEnd: "unknown", durationMs: null };
  }
  // A command that was declined or blocked is told as 0 without output too, by some
  // versions and settings, like one that passed in silence.
  return { commandEnd: output?.output === "" ? "silent-zero" : 0, errored: false };
}

function resolveCursorEventKind(
  raw: Record<string, unknown>,
  fallbackPhase?: CanonicalPhase,
): string | undefined {
  const explicit = str(raw.hook_event_name);
  if (explicit) return explicit;
  if (Array.isArray(raw.edits) && typeof raw.file_path === "string") {
    return "afterFileEdit";
  }
  switch (fallbackPhase) {
    case "start":
      return "sessionStart";
    case "end":
      return "sessionEnd";
    case "toolUse":
      return typeof raw.tool_name === "string" ? "postToolUse" : undefined;
    case "toolUseFailure":
      return typeof raw.tool_name === "string" ? "postToolUseFailure" : undefined;
    case "userPrompt":
      return "beforeSubmitPrompt";
    case "turnEnd":
      return "stop";
    default:
      return undefined;
  }
}

export function parseCursorHook(
  raw: unknown,
  fallbackPhase?: CanonicalPhase,
): CanonicalInput | undefined {
  if (!isPlainObject(raw)) return undefined;
  const eventName = resolveCursorEventKind(raw, fallbackPhase);
  if (!eventName) return undefined;

  const sessionId = sanitizeSessionId(raw.conversation_id ?? raw.session_id);
  const cwd = resolveWorkspaceRoot(raw);
  const agentVersion = sanitizeAgentVersion(raw.cursor_version);
  const rawModel = str(raw.model);
  const model = rawModel !== undefined ? sanitizeModelId(rawModel) : undefined;

  const parentSessionId = sanitizeSessionId(
    raw.parent_conversation_id ?? raw.parent_session_id,
  );
  const rootSessionId =
    sanitizeSessionId(raw.root_conversation_id ?? raw.root_session_id) ??
    parentSessionId;
  const rawDepth = raw.nesting_depth ?? raw.depth;
  const depth =
    typeof rawDepth === "number" && Number.isInteger(rawDepth) && rawDepth >= 0 && rawDepth <= 64
      ? rawDepth
      : parentSessionId !== undefined
        ? 1
        : undefined;

  const attachCommon = (base: CanonicalInput): CanonicalInput => {
    base.agent = "cursor";
    base.agentVersion = agentVersion;
    if (sessionId !== undefined) base.sessionId = sessionId;
    if (cwd !== undefined) base.cwd = cwd;
    if (model !== undefined && model !== "unknown") base.model = model;
    if (parentSessionId !== undefined) base.parentSessionId = parentSessionId;
    if (rootSessionId !== undefined) base.rootSessionId = rootSessionId;
    if (depth !== undefined) base.depth = depth;
    return base;
  };

  switch (eventName) {
    case "sessionStart":
      return attachCommon({ phase: "start" });

    case "sessionEnd":
      return attachCommon({
        phase: "end",
        endReason: mapCursorEndReason(raw.reason),
      });

    case "beforeSubmitPrompt":
      return attachCommon({ phase: "userPrompt" });

    case "stop": {
      const status = str(raw.status);
      return attachCommon({
        phase: "turnEnd",
        turnOutcome: status === "error" ? "failed" : "completed",
      });
    }

    case "afterFileEdit": {
      const settings = captureSettings();
      const canonical = attachCommon({
        phase: "toolUse",
        toolName: "Edit",
        errored: false,
      });
      if (settings.lineCounts) {
        const editLines = deriveCursorEditsDelta(raw.edits);
        if (editLines !== undefined) canonical.editLines = editLines;
      }
      if (settings.fileSignals) {
        const resolved = resolveEditPath(str(raw.file_path), cwd);
        if (resolved !== undefined) {
          canonical.file = fileIdentityForPath(resolved, settings.fileLabels);
        }
      }
      return canonical;
    }

    case "postToolUse":
    case "postToolUseFailure": {
      const failed = eventName === "postToolUseFailure";
      const rawToolName = str(raw.tool_name);
      // Still this event. Undefined would call it one that no hook captures.
      if (rawToolName === undefined) {
        return attachCommon({ phase: failed ? "toolUseFailure" : "toolUse" });
      }
      const mappedTool = mapCursorToolName(rawToolName);
      const toolInput = isPlainObject(raw.tool_input) ? raw.tool_input : undefined;
      // `afterFileEdit` stores the edit. It does not fire for a deleted file.
      if (!failed && EDITS.has(mappedTool) && rawToolName !== "Delete") return undefined;
      const canonical = attachCommon({
        phase: failed ? "toolUseFailure" : "toolUse",
        toolName: mappedTool,
        ...(mappedTool === "Bash"
          ? cursorShellEnd(raw, toolInput, failed)
          : { errored: failed }),
      });
      const rawDuration = raw.duration_ms ?? raw.duration;
      if (
        canonical.durationMs !== null &&
        typeof rawDuration === "number" &&
        Number.isFinite(rawDuration) &&
        rawDuration >= 0 &&
        rawDuration <= 86_400_000
      ) {
        canonical.durationMs = Math.round(rawDuration);
      }

      if (mappedTool === "Bash") {
        const cmd = str(toolInput?.command) ?? str(raw.command);
        if (cmd !== undefined) {
          canonical.verificationCommand = cmd;
          canonical.errexit = "unknown";
        }
      }

      if (mappedTool === "Task") {
        const childId = sanitizeSessionId(parseToolOutput(raw.tool_output)?.agentId);
        if (childId !== undefined) canonical.spawnedSessionId = childId;
      }

      if (!failed && EDITS.has(mappedTool)) {
        const settings = captureSettings();
        if (settings.fileSignals) {
          const rawFilePath =
            str(toolInput?.file_path) ??
            str(toolInput?.path) ??
            str(toolInput?.target_file);
          const resolved = resolveEditPath(rawFilePath, cwd);
          if (resolved !== undefined) {
            canonical.file = fileIdentityForPath(resolved, settings.fileLabels);
          }
        }
      }
      return canonical;
    }

    default:
      return undefined;
  }
}
