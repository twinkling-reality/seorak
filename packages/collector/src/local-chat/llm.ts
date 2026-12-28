import type { ChatGroundingMode, ChatHistoryTurn } from "@seorak/types";
import {
  defaultEndpointForProvider,
  DEFAULT_OPENAI_MODEL,
  defaultModelForProvider,
  type LocalChatConfigRecord,
} from "../local-chat-config.ts";
import {
  LOCAL_CHAT_MAX_CONTEXT_TOKENS,
  LOCAL_CHAT_MAX_OUTPUT_TOKENS,
  type GroundedDraft,
} from "./types.ts";

const PROVIDER_TIMEOUT_MS = 15_000;

export const LAYER_B_SYSTEM_PROMPT = [
  "You are Seorak's grounded stat assistant.",
  "Answer concisely in plain English (2-4 sentences) using ONLY the JSON facts provided below.",
  "Strict honesty rules:",
  "1. Never invent, extrapolate, or zero-fill any number that is null or absent in the JSON facts.",
  "2. Always hedge cost figures as token-derived estimates, never bills.",
  "3. Seorak is observe-only (ADR 008): never claim to control, kill, pause, or steer an agent.",
  "4. Where the facts hold usageCountedSince, some usage of that agent up to `since` is left out, because an older version counted it. Say so. A null cost or 0 tokens beside it means not measured. Give no reason that the deterministic answer does not give, and no ranking or share by cost or tokens that the deterministic answer does not give.",
  "5. Keep '(partial: ...)' and 'at least' where the deterministic answer has them: that figure is only the part that is known.",
  "6. Never use em dashes or middots. Prefer 'stat', 'watch', or 'reading' for measurements.",
].join("\n");

function estimateContextTokens(payload: string): number {
  return Math.ceil(Buffer.byteLength(payload, "utf8") / 3);
}

/** What the provider says about the request, so it is no outage. */
export class ModelRefusedError extends Error {}

function failure({ provider }: LocalChatConfigRecord, name: string, model: string, status: number): Error {
  if (![400, 401, 403, 404].includes(status)) return new Error(`${name} returned HTTP ${status}`);
  // As JSON, so that a control character in the name does not reach a terminal.
  const shown = JSON.stringify(model);
  const what =
    status === 404
      ? `${name} found no model ${shown} (HTTP 404).`
      : `${name} refused the request to the model ${shown} (HTTP ${status}). The key, the model, a setting sent with it or a spend limit can be the reason.`;
  const byDefault = defaultModelForProvider(provider);
  let hint = "";
  if (provider === "ollama") hint = status === 404 ? ", and Ollama has to pull it first" : "";
  else if (provider === "openai-compatible") hint = ", beside the endpoint";
  else if (model !== byDefault) hint = `, and an empty name there takes ${byDefault}`;
  return new ModelRefusedError(`${what} The model is set under Model in the dashboard's chat${hint}.`);
}

/** Newer models refuse `max_tokens` and a temperature, and thinking counts in this ceiling.
 *  Not every model takes the effort "none", so only the default gets it. Read 2026-12-25 on
 *  developers.openai.com/api/docs: guides/latest-model, models/gpt-6-luna. */
function openAiLimits(model: string): Record<string, unknown> {
  return {
    max_completion_tokens: LOCAL_CHAT_MAX_OUTPUT_TOKENS,
    ...(model === DEFAULT_OPENAI_MODEL ? { reasoning_effort: "none" } : {}),
  };
}

export async function synthesizeWithProvider(
  config: LocalChatConfigRecord,
  question: string,
  history: readonly ChatHistoryTurn[],
  draft: GroundedDraft,
  fetchImpl: typeof fetch,
): Promise<{ text: string; mode: ChatGroundingMode }> {
  const endpoint = config.endpoint ?? defaultEndpointForProvider(config.provider);
  const model = config.model ?? defaultModelForProvider(config.provider);
  if (!endpoint || !model) {
    throw new Error("Chat model provider is missing endpoint or model.");
  }
  if ((config.provider === "openai" || config.provider === "anthropic") && !config.apiKey) {
    throw new Error(`No API key stored for ${config.provider}.`);
  }

  const groundingBlob = JSON.stringify({
    deterministicAnswer: draft.content,
    citations: draft.citations.map((c) => ({
      label: c.label,
      value: c.value ?? "--",
      windowDays: c.windowDays ?? null,
    })),
    facts: draft.facts,
  });
  const historySlice = history.slice(-6).map((t) => ({
    role: t.role,
    content: t.content.slice(0, 400),
  }));
  const userContent = `Question: ${question}\n\nGrounded Seorak facts (JSON):\n${groundingBlob}`;
  const contextTokens = estimateContextTokens(
    LAYER_B_SYSTEM_PROMPT + JSON.stringify(historySlice) + userContent,
  );
  if (contextTokens > LOCAL_CHAT_MAX_CONTEXT_TOKENS) {
    throw new Error("Question context exceeded the 20,000 token ceiling.");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  try {
    if (config.provider === "ollama") {
      const res = await fetchImpl(`${endpoint}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          stream: false,
          options: { num_predict: LOCAL_CHAT_MAX_OUTPUT_TOKENS, temperature: 0.1 },
          messages: [
            { role: "system", content: LAYER_B_SYSTEM_PROMPT },
            ...historySlice,
            { role: "user", content: userContent },
          ],
        }),
      });
      if (!res.ok) throw failure(config, "Ollama", model, res.status);
      const body = (await res.json()) as { message?: { content?: unknown } };
      const text = typeof body.message?.content === "string" ? body.message.content.trim() : "";
      if (!text) throw new Error("Ollama returned an empty reply.");
      return { text, mode: "local-model" };
    }

    if (config.provider === "anthropic") {
      const res = await fetchImpl(`${endpoint}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": config.apiKey!,
          "anthropic-version": "2023-06-01",
        },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          // No temperature: Claude 4.7 and later refuse one (platform.claude.com, 2026-12-25).
          max_tokens: LOCAL_CHAT_MAX_OUTPUT_TOKENS,
          system: LAYER_B_SYSTEM_PROMPT,
          messages: [...historySlice, { role: "user", content: userContent }],
        }),
      });
      if (!res.ok) throw failure(config, "Anthropic", model, res.status);
      const body = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
      const text =
        body.content
          ?.filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("\n")
          .trim() ?? "";
      if (!text) throw new Error("Anthropic returned an empty reply.");
      return { text, mode: "byok" };
    }

    // With its regional hosts, as eu.api.openai.com.
    const isOpenAi = config.provider === "openai" || /(^|\.)api\.openai\.com$/.test(new URL(endpoint).hostname);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
    const res = await fetchImpl(`${endpoint}/chat/completions`, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        ...(isOpenAi
          ? openAiLimits(model)
          : { max_tokens: LOCAL_CHAT_MAX_OUTPUT_TOKENS, temperature: 0.1 }),
        messages: [
          { role: "system", content: LAYER_B_SYSTEM_PROMPT },
          ...historySlice,
          { role: "user", content: userContent },
        ],
      }),
    });
    if (!res.ok) throw failure(config, isOpenAi ? "OpenAI" : "The provider", model, res.status);
    const body = (await res.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const text =
      typeof body.choices?.[0]?.message?.content === "string"
        ? body.choices[0].message.content.trim()
        : "";
    if (!text) throw new Error("Provider returned an empty reply.");
    return {
      text,
      mode: config.provider === "openai" ? "byok" : "local-model",
    };
  } finally {
    clearTimeout(timer);
  }
}
