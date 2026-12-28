/**
 * model-id.test.ts: a model name is free text in a vendor's file, and the event
 * schema refuses a whole event, tokens included, over one name it does not take.
 */
import { parseSessionEvent } from "@seorak/types/event-validation";
import { describe, expect, it } from "vitest";
import { sanitizeModelId } from "../src/adapters/types.ts";
import { MODEL_ID_SHAPE } from "../src/emit.ts";

const storable = (model: string): boolean =>
  parseSessionEvent({
    kind: "session.tokens",
    eventId: "event-1",
    sessionId: "session-1",
    at: "2026-12-24T00:00:00.000Z",
    models: [
      { model, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ],
  }) !== null;

describe("model ids", () => {
  it.each([
    ["gpt-5.6-sol", true],
    ["gemini-4-carbon-high", true],
    ["MODEL_PLACEHOLDER_M12", true],
    ["a".repeat(64), true],
    ["a".repeat(65), false],
    ["gpt-oss:20b", false],
    ["anthropic/claude-sonnet-4-6", false],
    ["claude-opus-4-1@20250805", false],
    ["claude-opus-5-5[1m]", false],
    ["<synthetic>", false],
    ["-leading-dash", false],
    ["gpt 5", false],
    ["", false],
  ])("emit and the event schema give one verdict on %j", (model, allowed) => {
    expect(storable(model)).toBe(allowed);
    expect(MODEL_ID_SHAPE.test(model)).toBe(allowed);
  });

  it.each([
    ["claude-opus-5-5", "claude-opus-5-5"],
    [" claude-opus-5-5 ", "claude-opus-5-5"],
    ["anthropic/claude-sonnet-4-6", "claude-sonnet-4-6"],
    ["gpt-oss:20b", "gpt-oss-20b"],
    ["hf.co/unsloth/Qwen3-Coder-GGUF:Q4_K_M", "Qwen3-Coder-GGUF-Q4_K_M"],
    ["<synthetic>", "unknown"],
    ["models/", "unknown"],
    [undefined, "unknown"],
  ])("sanitizeModelId turns %j into %j, which the schema takes", (raw, expected) => {
    expect(sanitizeModelId(raw)).toBe(expected);
    expect(storable(expected)).toBe(true);
  });
});
