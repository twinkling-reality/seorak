/**
 * adapters/types.ts — the tool-agnostic CANONICAL input and shared adapter primitives.
 *
 * Each capture source parses its native payload into normalized metadata before
 * lifecycle builders see it. Claude Code, Gemini CLI, and Cursor feed the hook
 * pipeline; Codex, Antigravity, and OpenCode run passive tailers.
 *
 * CONTENT vs METADATA — the PRIVACY guardrail holds here too:
 *
 *   - `phase`, `sessionId`, `cwd`, `toolName`, `endReason`, and
 *     `transcriptPath` are METADATA: a phase enum, ids, a cwd consumed LOCALLY
 *     ONLY (git cwd + salted repoId/basename repoLabel derivation + repo
 *     registration — never emitted), an end-reason string, and a local file
 *     path read to extract token COUNTS.
 *   - `verificationCommand` is CONTENT (a raw shell command). It rides on the
 *     canonical input ONLY so the adapter's classifier can read it; the builder
 *     classifies it into an enum and DISCARDS the string. It is NEVER copied onto
 *     an event, and the emit.ts allowlist is the runtime backstop.
 *   - `errored` and `commandEnd` come from the agent's own failure outcome. Where an
 *     agent hands over an exit code only as text (Claude Code, Gemini CLI, Cursor), the
 *     adapter matches that one line or field in memory and keeps the number.
 *
 * Honest-empty: a field the tool cannot supply is `undefined`, never a stand-in
 * value. The builders treat absent as unknown (e.g. an absent verification result
 * stays out of the pass-rate denominator).
 */
import type { FileCategory, FileLanguage, SessionCompactTrigger } from "@seorak/types";
import type { Errexit, LineEnd } from "../command-line/check-result.ts";
import { AGENT_VERSION_SHAPE, MODEL_ID_SHAPE } from "../emit.ts";

/** Bounded, slash-free session identifier shape accepted across all adapters. */
export const SESSION_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

export function sanitizeSessionId(raw: unknown): string | undefined {
  return typeof raw === "string" && SESSION_ID_SHAPE.test(raw) ? raw : undefined;
}

export function sanitizeAgentVersion(raw: unknown): string {
  return typeof raw === "string" && AGENT_VERSION_SHAPE.test(raw) ? raw : "unknown";
}

/**
 * A vendor's model name as an event may carry it, or undefined when it has no such
 * form. A colon becomes a dash, as in the ingest SDK: every Ollama tag carries one
 * (`gpt-oss:20b`), and the event schema refuses the whole event over it.
 */
export function wireModelId(raw: string): string | undefined {
  const model = raw.replaceAll(":", "-");
  return MODEL_ID_SHAPE.test(model) ? model : undefined;
}

/**
 * `wireModelId` for a vendor that puts a provider or `models/` before the name:
 * only what follows the last `/` is kept. `"unknown"` when that has no wire form.
 */
export function sanitizeModelId(raw: unknown): string {
  if (typeof raw !== "string") return "unknown";
  const trimmed = raw.trim();
  return wireModelId(trimmed.slice(trimmed.lastIndexOf("/") + 1)) ?? "unknown";
}

/** What `counts` has for a model. One can be named like a member of every object, as
 *  "constructor", and a sum on that is no number and changes every object. */
export function countsOf<Counts>(counts: Record<string, Counts>, model: string): Counts | undefined {
  return Object.hasOwn(counts, model) ? counts[model] : undefined;
}

/** The lifecycle phase, normalized across tools. Each tool fires its own native
 *  hooks; the adapter maps them onto exactly these. */
export type CanonicalPhase =
  | "start"
  | "toolUse"
  | "toolUseFailure"
  | "end"
  | "notification"
  | "userPrompt"
  | "turnEnd"
  | "compact";

export type HookAgentId = "claude-code" | "gemini-cli" | "cursor";

export interface CanonicalSessionTokenModel {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * CanonicalInput — the normalized shape the lifecycle builders consume. Produced
 * by a capture-source parser; the builders NEVER see the raw tool payload.
 */
export interface CanonicalInput {
  /** Which lifecycle moment this is, normalized. */
  phase: CanonicalPhase;
  /** Hook-emitting agent identity; defaults to `"claude-code"` in builders. */
  agent?: HookAgentId;
  /** Sanitized agent version string when reported by the hook payload. */
  agentVersion?: string;
  /** Optional sanitized model identifier when reported on the hook payload. */
  model?: string;
  /** Optional parent session id for spawned subagent runs. */
  parentSessionId?: string;
  /** Optional root session id anchoring a multi-agent tree. */
  rootSessionId?: string;
  /** Optional non-negative depth in a multi-agent tree. */
  depth?: number;
  /** Optional opaque salted accountRef (`acct_<32 hex>`) resolved locally from hook profile. */
  accountRef?: string;
  /** Optional child session id spawned by a Task/subagent tool call. */
  spawnedSessionId?: string;
  /** True when the host CLI requires `{}` JSON written to stdout (Gemini CLI). */
  stdoutJsonAck?: boolean;
  /** Cumulative per-model token snapshot for session-costed hook agents (Gemini CLI). */
  sessionTokens?: CanonicalSessionTokenModel[];
  /** When `sessionTokens` was read. The hook can wait before it stores them. */
  sessionTokensAt?: string;
  /** The session id from the tool, or undefined when the payload omits it (the
   *  builder drops events without a valid sessionId). */
  sessionId?: string;
  /** Working directory — consumed LOCALLY only: as a git cwd, to derive the
   *  session.start repoId (salted hash) + repoLabel (basename), and to register
   *  the repo for the daemon momentum sweep. The absolute path is NEVER emitted —
   *  session.start carries repoId + repoLabel, not the cwd. */
  cwd?: string;
  /** The tool/function name for a toolUse/toolUseFailure phase (Read/Edit/Bash…). */
  toolName?: string;
  /** Local transcript/log path the adapter reads to recover token COUNTS. Read
   *  for counts only; the path itself is never emitted. */
  transcriptPath?: string;
  /** The subagent that made the call, when it was not the main agent (Claude Code),
   *  as the tool names it. Local-only: it finds the subagent's own transcript, whose
   *  reader checks its shape; never emitted. */
  subagentId?: string;
  /** SessionEnd reason, ALREADY mapped by the adapter to the SessionEndEvent enum
   *  (clear|resume|logout|prompt_input_exit|bypass_permissions_disabled|other). */
  endReason?: string;
  /** start phase only: the context was compacted and the running session goes on. */
  afterCompaction?: boolean;
  /** Whether THIS tool call failed, derived by the adapter from its native
   *  failure outcome. Absent when nothing tells, and when the phase is
   *  not a tool call. */
  errored?: boolean;
  /** A Bash/shell command string for verification classification. CONTENT —
   *  classified into an enum by the builder then discarded; NEVER emitted. Absent
   *  for tools that do not expose raw commands. */
  verificationCommand?: string;
  /** How the shell command itself ended, when the adapter knows more than `errored`
   *  tells: its exit code, "failed" without a code, "unknown" (still running, cut off,
   *  or not told), "not-started" (a program or a folder was not there, by its last words),
   *  "not-run" (denied, so no check ran and nothing was undone), or "silent-zero" (told
   *  as 0 without output, which can also be a command that was declined). */
  commandEnd?: LineEnd | "not-run" | "silent-zero";
  /** What `set -e` does in `verificationCommand`. Absent: it holds. */
  errexit?: Errexit;
  /** Line delta of an edit-tool call, ALREADY derived by the adapter from its
   *  native payload (edit-lines.ts: LCS diff of old/new strings, content line
   *  count for writes). COUNTS only — the strings were read locally and
   *  discarded inside the adapter; the builder copies these numbers onto the
   *  event verbatim. Absent — never {0,0} — for non-edit tools, failed calls
   *  (the edit never applied), and tools that cannot supply it. */
  editLines?: { added: number; removed: number };
  /** Salted file identity of an edit-family call, ALREADY derived by the
   *  adapter (file-id.ts: sha256(machine salt + path), labels = basenames only
   *  and only under the fileLabels opt-in). The path was read locally and
   *  discarded inside the adapter. Absent for non-edit tools, failed calls, and
   *  when the fileSignals toggle is off. */
  file?: {
    fileId: string;
    dirId: string;
    /** Coarse file kind (closed enum), derived from the discarded path. */
    fileCategory?: FileCategory;
    /** Language family (closed enum), derived from the discarded path. */
    fileLanguage?: FileLanguage;
    fileLabel?: string;
    dirLabel?: string;
  };
  /** Notification phase only: the kind of notification, mapped by the adapter to a
   *  closed enum. METADATA — the notification `message` is CONTENT and is never read
   *  or carried. Drives the live-ambient needs-you glance. */
  notificationType?: "permission_prompt" | "idle_prompt" | "other";
  /** turnEnd phase only: how the turn ended, derived by the adapter from WHICH native
   *  hook fired, with zero payload parsing. The provider's error and any message are
   *  CONTENT or noise and are never read or carried. */
  turnOutcome?: "completed" | "failed";
  /** Optional local tool-call duration in milliseconds (non-negative int, <= 86,400,000).
   *  Null when the call returned while its work went on in the background: nobody saw how
   *  long that took, and the time of the call is only that of its launch. */
  durationMs?: number | null;
  /** Local-only tool invocation identifier used to match transcript timestamps; never emitted. */
  toolUseId?: string;
  /** Optional trigger enum for context compaction boundaries ("auto" | "manual"). */
  compactTrigger?: SessionCompactTrigger;
}
