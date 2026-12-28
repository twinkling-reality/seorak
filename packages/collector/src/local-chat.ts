/**
 * local-chat.ts — public facade for the two-tier grounded stat chat engine
 * (`./local-chat/{types,helpers,loaders,intents,synthesizers-ops,synthesizers-overview,planner,llm}`).
 */
import { randomUUID } from "node:crypto";
import type {
  ChatGroundingMode,
  ChatMessage,
  ChatRequest,
  ChatResponse,
} from "@seorak/types";
import { readLocalChatConfig } from "./local-chat-config.ts";
import { ModelRefusedError, synthesizeWithProvider } from "./local-chat/llm.ts";
import { planAndSynthesizeLocalChat } from "./local-chat/planner.ts";
import {
  LOCAL_CHAT_MAX_CONTEXT_TOKENS,
  LOCAL_CHAT_MAX_OUTPUT_TOKENS,
  type LocalChatOptions,
  type LocalChatReadAdapters,
} from "./local-chat/types.ts";

export {
  LOCAL_CHAT_MAX_CONTEXT_TOKENS,
  LOCAL_CHAT_MAX_OUTPUT_TOKENS,
  planAndSynthesizeLocalChat,
  type LocalChatOptions,
  type LocalChatReadAdapters,
};

export async function answerLocalChat(
  request: ChatRequest,
  options: LocalChatOptions,
): Promise<ChatResponse> {
  const nowMs = options.nowMs ?? Date.now();
  const conversationId = request.conversationId?.trim() || `local-${randomUUID().slice(0, 12)}`;
  const draft = await planAndSynthesizeLocalChat(request, options);

  let content = draft.content;
  let mode: ChatGroundingMode = "deterministic";
  let fallbackNote: string | undefined;

  const allowModel = options.allowModelSynthesis !== false;
  if (allowModel && draft.facts.kind !== "help" && draft.facts.kind !== "observe_only") {
    const config = options.configOverride ?? readLocalChatConfig(options.directory);
    if (config.provider !== "deterministic") {
      try {
        const synthesized = await synthesizeWithProvider(
          config,
          request.message.trim(),
          request.history ?? [],
          draft,
          options.adapters?.fetchImpl ?? fetch,
        );
        content = synthesized.text;
        mode = synthesized.mode;
      } catch (err) {
        const reason = err instanceof Error ? err.message : "provider error";
        fallbackNote =
          err instanceof ModelRefusedError
            ? `${reason} Answered directly from local stats.`
            : `Model unavailable (${reason}); answered directly from local stats.`;
      }
    }
  }

  const message: ChatMessage = {
    id: `chat-${randomUUID().slice(0, 12)}`,
    role: "assistant",
    content,
    ...(draft.citations.length > 0 ? { citations: draft.citations } : {}),
    createdAt: new Date(nowMs).toISOString(),
  };

  return {
    message,
    conversationId,
    mode,
    ...(draft.suggestedFollowUps.length > 0
      ? { suggestedFollowUps: draft.suggestedFollowUps }
      : {}),
    ...(draft.groundedSources.length > 0
      ? { groundedSources: draft.groundedSources }
      : {}),
    ...(fallbackNote !== undefined ? { fallbackNote } : {}),
  };
}
