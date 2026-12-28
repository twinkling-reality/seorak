/**
 * Builders that read the canonical input and nothing else: no git, no history, no
 * transcript.
 */
import type {
  SessionCompactEvent,
  SessionNotificationEvent,
  SessionPromptEvent,
  SessionTokensEvent,
  SessionTurnEvent,
} from "@seorak/types";
import { EVENT_MODEL_LIMIT } from "@seorak/types/event-validation";
import { SESSION_ID_SHAPE, type CanonicalInput } from "../adapters/types.ts";
import { newCountedEventId, newEventId, nowIso } from "./envelope.ts";

export function toSessionTokens(input: CanonicalInput): SessionTokensEvent | undefined {
  if (
    !input.sessionId ||
    !SESSION_ID_SHAPE.test(input.sessionId) ||
    !input.sessionTokens ||
    input.sessionTokens.length === 0
  ) {
    return undefined;
  }
  return {
    kind: "session.tokens",
    eventId: newCountedEventId(input.sessionId),
    sessionId: input.sessionId,
    at: input.sessionTokensAt ?? nowIso(),
    models: input.sessionTokens.slice(0, EVENT_MODEL_LIMIT).map((m) => ({
      model: m.model,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cacheReadTokens: m.cacheReadTokens,
      cacheWriteTokens: m.cacheWriteTokens,
    })),
  };
}

/**
 * toSessionNotification(input) — the live-ambient "needs you" signal, built
 * from the Claude Code `Notification` hook. ENUM ONLY: it carries the
 * notificationType (permission_prompt | idle_prompt | other) and NOTHING else from the
 * notification — the `message` text is CONTENT and is never read or emitted (the
 * emit-allowlist is the runtime backstop). undefined when the payload omits a session
 * id or a notification type (the builder never fabricates one).
 */
export function toSessionNotification(
  input: CanonicalInput,
): SessionNotificationEvent | undefined {
  if (!input.sessionId || !input.notificationType) return undefined;
  return {
    kind: "session.notification",
    eventId: newEventId(),
    sessionId: input.sessionId,
    at: nowIso(),
    notificationType: input.notificationType,
  };
}

/**
 * toSessionTurn(input): how a turn ended, from Claude Code's Stop (completed) or
 * StopFailure (failed) hook. ENUM ONLY: the outcome comes from which hook fired, and
 * the error, its details, and the last message are never read. undefined for any
 * other phase or a payload without a session id.
 */
export function toSessionTurn(input: CanonicalInput): SessionTurnEvent | undefined {
  if (!input.sessionId || input.phase !== "turnEnd" || !input.turnOutcome) return undefined;
  return {
    kind: "session.turn",
    eventId: newEventId(),
    sessionId: input.sessionId,
    at: nowIso(),
    outcome: input.turnOutcome,
  };
}

/**
 * toSessionPrompt(input) — the human-steering tick (CAPTURE-FOUNDATION ADR-CF8),
 * built from the UserPromptSubmit hook. ENVELOPE ONLY: it mints an eventId +
 * timestamp and copies the sessionId — the prompt TEXT is CONTENT and is never
 * read (the input carries `prompt` but nothing reads it; the emit envelope-only
 * key-check is the runtime backstop). undefined when the payload omits a session id.
 */
export function toSessionPrompt(input: CanonicalInput): SessionPromptEvent | undefined {
  if (!input.sessionId) return undefined;
  return {
    kind: "session.prompt",
    eventId: newEventId(),
    sessionId: input.sessionId,
    at: nowIso(),
  };
}

/**
 * toSessionCompact(input) - content-free context compaction boundary marker.
 * Envelope plus optional closed trigger enum only; never carries summary text.
 */
export function toSessionCompact(input: CanonicalInput): SessionCompactEvent | undefined {
  if (!input.sessionId || !SESSION_ID_SHAPE.test(input.sessionId) || input.phase !== "compact") {
    return undefined;
  }
  return {
    kind: "session.compact",
    eventId: newEventId(),
    sessionId: input.sessionId,
    at: nowIso(),
    ...(input.compactTrigger !== undefined ? { trigger: input.compactTrigger } : {}),
  };
}
