/**
 * tokens-by-model-name.test.ts: a model can have any name, also that of a member every object
 * has. Its tokens are counted like those of any other, and nothing else changes.
 */
import type { SessionEvent } from "@seorak/types";
import { describe, expect, it } from "vitest";
import { initialAntigravityFileState, parseAntigravityTranscriptLine } from "../src/adapters/antigravity.ts";
import { initialCodexFileState, parseRolloutLine } from "../src/adapters/codex.ts";
import { initialOpenCodeSessionState, parseOpenCodeMessageRow } from "../src/adapters/opencode.ts";
import { checkEmittable } from "../src/append.ts";
import { countsByWireModel } from "../src/tail-state.ts";

const AT = "2026-12-01T10:00:00.000Z";
const NAMES = ["constructor", "toString", "valueOf", "gpt-5.5"];

const usedBy = (events: SessionEvent[]): unknown[] => {
  for (const event of events) expect(() => checkEmittable(event)).not.toThrow();
  return events.flatMap((event) => (event.kind === "session.tokens" ? [event.models] : []));
};
const used = (model: string, times: number) => [
  { model, inputTokens: 10 * times, outputTokens: 4 * times, cacheReadTokens: 0, cacheWriteTokens: 0 },
];

describe("the tokens of a model by any name", () => {
  it.each(NAMES)("are counted for Codex when it is %s", (model) => {
    const state = initialCodexFileState();
    const row = (type: string, payload: unknown) => JSON.stringify({ timestamp: AT, type, payload });
    const count = (times: number) =>
      row("event_msg", { type: "token_count", info: { total_token_usage: { input_tokens: 10 * times, cached_input_tokens: 0, output_tokens: 4 * times, total_tokens: 14 * times } } });
    const lines = [
      row("session_meta", { id: "019f0000-0000-7000-8000-000000000001", cwd: "/nowhere", cli_version: "0.141.0" }),
      row("turn_context", { model }),
      count(1),
      count(2),
    ];
    const events = lines.flatMap((line, index) => parseRolloutLine(line, index * 1000, "rollout-2026-12-01T10-00-00-019f0000-0000-7000-8000-000000000001.jsonl", state));
    expect(usedBy(events)).toEqual([used(model, 1), used(model, 2)]);
  });

  it.each(NAMES)("are counted for Antigravity when it is %s", (model) => {
    const state = initialAntigravityFileState();
    const events = [0, 1].flatMap((step_index) => {
      const row = { type: "PLANNER_RESPONSE", step_index, created_at: AT, model, input_tokens: 10, output_tokens: 4 };
      return parseAntigravityTranscriptLine(JSON.stringify(row), step_index * 1000, "conversation", state).events;
    });
    expect(usedBy(events)).toEqual([used(model, 1), used(model, 2)]);
  });

  it.each(NAMES)("are counted for OpenCode when it is %s", (model) => {
    const state = initialOpenCodeSessionState("ses_1");
    const meta = { sessionId: "ses_1", directory: "/nowhere", agentVersion: "1.0.0", createdAt: AT, updatedAt: AT, idleAt: null };
    const time = { created: Date.parse(AT), completed: Date.parse(AT) };
    const events = [1, 2].flatMap((seq) => {
      const data = { model: { id: model }, time, tokens: { input: 10, output: 4 } };
      return parseOpenCodeMessageRow({ seq, type: "assistant", data, time_created: Date.parse(AT) }, meta, state).events;
    });
    expect(usedBy(events)).toEqual([used(model, 1), used(model, 2)]);
  });

  it.each(NAMES)("are read from a saved state when it is %s", (model) => {
    const counts = countsByWireModel<{ inputTokens: number }>({ [model]: { inputTokens: 3 } }, ["inputTokens"]);
    expect(JSON.parse(JSON.stringify(counts))).toEqual({ [model]: { inputTokens: 3 } });
  });
});
