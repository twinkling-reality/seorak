/**
 * What the tool-use hook builds: tool.call, with the verification and undo kinds
 * its command classifies to.
 */
import type { SessionEvent, UndoKind } from "@seorak/types";
import { SESSION_ID_SHAPE, type CanonicalInput } from "../adapters/types.ts";
import { checkResult, undoKindOf, type CheckResult } from "../command-line/check-result.ts";
import { callResultFields } from "../command-line/held-check.ts";
import { consumeUsageSince } from "../usage.ts";
import { newCountedEventId, newEventId, newUnreadEventId, nowIso } from "./envelope.ts";

export function toToolCall(input: CanonicalInput): SessionEvent | undefined {
  if (!input.sessionId || !SESSION_ID_SHAPE.test(input.sessionId) || !input.toolName) {
    return undefined;
  }
  const agent = input.agent ?? "claude-code";
  const usage =
    agent === "claude-code"
      ? consumeUsageSince(
          input.sessionId,
          input.transcriptPath,
          input.toolUseId,
          input.subagentId,
        )
      : {
          delta: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0,
          },
          models: [],
          known: false,
        };
  const { delta, models, known, toolCallStartedAtMs } = usage;
  const eventAt = nowIso();
  let durationMs: number | undefined;
  if (
    typeof input.durationMs === "number" &&
    Number.isFinite(input.durationMs) &&
    input.durationMs >= 0 &&
    input.durationMs <= 86_400_000
  ) {
    durationMs = Math.round(input.durationMs);
  } else if (
    input.durationMs !== null &&
    // Counted from the reply, it also holds the calls in front. The receipt compares two such
    // durations of one agent, never those of two, so a subagent's call has none.
    input.subagentId === undefined &&
    typeof toolCallStartedAtMs === "number" &&
    Number.isFinite(toolCallStartedAtMs)
  ) {
    const elapsed = Math.round(Date.parse(eventAt) - toolCallStartedAtMs);
    if (elapsed >= 0 && elapsed <= 86_400_000) durationMs = elapsed;
  }
  const { errored, ...verification } = callResultFields(verificationOf(input), input.errored);
  // Within-session undo: reuse the Bash command already lifted for verification;
  // classify to a closed enum and discard (the command string never ships).
  const undoKind =
    input.commandEnd === "not-run" || input.commandEnd === "not-started"
      ? undefined
      : classifyUndo(input.verificationCommand);
  const spawnedSessionId =
    typeof input.spawnedSessionId === "string" && SESSION_ID_SHAPE.test(input.spawnedSessionId)
      ? input.spawnedSessionId
      : undefined;
  return {
    kind: "tool.call",
    eventId:
      agent !== "claude-code"
        ? newEventId()
        : known
          ? newCountedEventId(input.sessionId, input.subagentId)
          : newUnreadEventId(),
    sessionId: input.sessionId,
    at: eventAt,
    toolName: input.toolName,
    inputTokens: delta.inputTokens,
    outputTokens: delta.outputTokens,
    cacheReadTokens: delta.cacheReadTokens,
    cacheWriteTokens: delta.cacheWriteTokens,
    costUsd: delta.costUsd,
    // The adapter derives this from its native failure signal (Claude Code:
    // PostToolUseFailure).
    //
    // ABSENT, never coerced to false. `errored: false` asserts "this call was
    // OBSERVED to succeed", which an adapter may only claim when it can see BOTH
    // legs of the outcome. Claude Code can (PostToolUse => success,
    // PostToolUseFailure => failure), so this is unchanged for it. A one-leg
    // adapter must leave `errored` undefined: coercing to false would report a
    // confident 0% error rate for a tool with no error data at all. The worker
    // already keys on PRESENCE (`typeof errored !== "boolean"` => errorCount
    // null, unless the call is a check without a result), so an absent flag reads
    // honest-empty end to end.
    ...(typeof errored === "boolean" ? { errored } : {}),
    // Line delta, ALREADY derived by the adapter from its native edit payload
    // (counts only — the strings never left the adapter). Absent for non-edit
    // tools and failed calls, keeping the honest-empty contract.
    ...(input.editLines !== undefined
      ? { linesAdded: input.editLines.added, linesRemoved: input.editLines.removed }
      : {}),
    // Salted file identity, ALREADY derived by the adapter (file-id.ts) — ids
    // are 64-hex hashes, labels are basenames riding only under the fileLabels
    // opt-in. The path never reached this builder.
    ...(input.file !== undefined
      ? {
          fileId: input.file.fileId,
          dirId: input.file.dirId,
          ...(input.file.fileCategory !== undefined
            ? { fileCategory: input.file.fileCategory }
            : {}),
          ...(input.file.fileLanguage !== undefined
            ? { fileLanguage: input.file.fileLanguage }
            : {}),
          ...(input.file.fileLabel !== undefined ? { fileLabel: input.file.fileLabel } : {}),
          ...(input.file.dirLabel !== undefined ? { dirLabel: input.file.dirLabel } : {}),
        }
      : {}),
    // Per-model breakdown of this delta. Only the allowlisted accounting keys are
    // projected (the internal `priced` flag stays local);
    // an unpriced model's costUsd is 0, surfacing as ModelRollup.costUsd=null at
    // the worker. Omitted entirely (absent, not []) when the delta has no rows.
    ...(models.length > 0
      ? {
          models: models.map((m) => ({
            model: m.model,
            inputTokens: m.inputTokens,
            outputTokens: m.outputTokens,
            // Per-model cache split so the worker can re-price from tokens alone
            // (option C) — cache is a large share of a cached Claude session.
            cacheReadTokens: m.cacheReadTokens,
            cacheWriteTokens: m.cacheWriteTokens,
            ...(m.cacheWrite1hTokens !== undefined
              ? { cacheWrite1hTokens: m.cacheWrite1hTokens }
              : {}),
            costUsd: m.costUsd,
          })),
        }
      : {}),
    // Verification signal: kind + pass/fail ONLY; the command string was read to
    // classify and immediately discarded (never stored — content stays local).
    ...verification,
    // Within-session undo kind (enum only; the command was read + discarded above).
    ...(undoKind !== undefined ? { undoKind } : {}),
    ...(spawnedSessionId !== undefined ? { spawnedSessionId } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

/**
 * The within-session work discard a command line runs, or undefined. Only genuine
 * "changed back" actions of git count: a plain `git checkout <branch>` is a switch, and
 * a commit message that mentions a reset is a message. The command is the input only;
 * the caller discards it and emits just the enum.
 */
export function classifyUndo(command: string | undefined): UndoKind | undefined {
  return typeof command === "string" ? undoKindOf(command) : undefined;
}

/**
 * The check a tool call ran and its result. The command lives only as the input here
 * and is never put on the event (the emit allowlist is the backstop).
 *
 * An adapter that cannot observe BOTH outcomes of a command leaves `commandEnd` out, and
 * the check is stored without a result: with only the failures observable the pass rate
 * would sit at 0, with only the successes at a fabricated 100%.
 */
function verificationOf(input: CanonicalInput): CheckResult | undefined {
  if (typeof input.verificationCommand !== "string" || input.commandEnd === "not-run") {
    return undefined;
  }
  // A declined command ends the same way as a check that passed in silence, so nobody can
  // tell that one ran, and the 0 proves no check in the line.
  if (input.commandEnd === "silent-zero") {
    const { kind, passed, unresolved } = checkResult(input.verificationCommand, 0, input.errexit) ?? {};
    return {
      ...(kind !== undefined && passed !== true ? { kind } : {}),
      ...(unresolved !== undefined ? { unresolved } : {}),
    };
  }
  return checkResult(
    input.verificationCommand,
    input.commandEnd ?? "unknown",
    input.errexit,
  );
}
