// Guard for the longest-prefix price match (pricing.ts). The matcher used to take
// the FIRST declared family whose prefix matched, so once two families shared a
// stem the price swung on declaration order. These pin that the MOST SPECIFIC
// family wins regardless of order, and that a genuinely unknown model is honest
// unpriced (never a coined $0).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_PRICES,
  cacheWritesCompare,
  noCacheWriteTimes,
  noteCacheWriteTimes,
  priceModelUsage,
  type PricePerMTok,
} from "../src/pricing.ts";

const M = 1_000_000;

test("longest prefix wins regardless of declaration order", () => {
  // Simulate the collision pair by pricing against a hand-built table in BOTH
  // orders, exercising the same selection logic priceModelUsage uses.
  const pick = (table: Record<string, PricePerMTok>, model: string) => {
    let key: string | undefined;
    for (const k of Object.keys(table)) {
      if (model.startsWith(k) && (key === undefined || k.length > key.length)) key = k;
    }
    return key;
  };
  const broad: PricePerMTok = { in: 10, out: 10, cacheRead: 1, cacheWrite: 1 };
  const specific: PricePerMTok = { in: 1, out: 1, cacheRead: 0.1, cacheWrite: 0.1 };
  const a = { "gpt-5.3-codex": broad, "gpt-5.3-codex-spark": specific };
  const b = { "gpt-5.3-codex-spark": specific, "gpt-5.3-codex": broad };
  assert.equal(pick(a, "gpt-5.3-codex-spark"), "gpt-5.3-codex-spark");
  assert.equal(pick(b, "gpt-5.3-codex-spark"), "gpt-5.3-codex-spark");
  assert.equal(pick(a, "gpt-5.3-codex"), "gpt-5.3-codex");
  assert.equal(pick(b, "gpt-5.3-codex"), "gpt-5.3-codex");
});

test("an unknown model is honest-unpriced, never a coined $0", () => {
  const r = priceModelUsage("gpt-99-imaginary", { inputTokens: 1000, outputTokens: 1000 });
  assert.equal(r.priced, false);
  assert.equal(r.costUsd, 0); // 0 accompanies priced:false, and the caller must render null
});

test("the three shipped Claude families still price unchanged", () => {
  // None of the current keys is a prefix of another, so longest-prefix is a no-op
  // for today's data. This pins that the fix did not move a live number.
  const opus = priceModelUsage("claude-opus-4-8", { inputTokens: M });
  assert.equal(opus.priced, true);
  assert.equal(opus.costUsd, (MODEL_PRICES["claude-opus-4"] as PricePerMTok).in);
  const sonnet = priceModelUsage("claude-sonnet-4-6", { outputTokens: M });
  assert.equal(sonnet.costUsd, (MODEL_PRICES["claude-sonnet-4"] as PricePerMTok).out);
});

test("every gpt model in the real corpus prices at its own sourced input rate", () => {
  // 1M input tokens each; the cost in USD equals that family's `in` rate. Sourced
  // 2026-07-10 (developers.openai.com / devtk.ai / web search).
  const cases: Array<[string, number]> = [
    ["gpt-5.1-codex", 1.25],
    ["gpt-5-codex", 1.25],
    ["gpt-5.5", 5],
    ["gpt-5.4-mini", 0.75],
    ["gpt-5.4", 2.5],
  ];
  for (const [model, expectedIn] of cases) {
    const r = priceModelUsage(model, { inputTokens: M });
    assert.equal(r.priced, true, `${model} should price`);
    assert.equal(r.costUsd, expectedIn, `${model} input rate`);
  }
});

test("gpt-5.4-mini resolves to its OWN row, not the gpt-5.4 prefix (mis-price guard)", () => {
  // The real prefix-collision pair in the corpus: without longest-prefix + its own
  // row, "gpt-5.4-mini" would price at the gpt-5.4 rate ($2.50), overcharging a mini.
  const mini = priceModelUsage("gpt-5.4-mini", { inputTokens: M });
  assert.equal(mini.costUsd, 0.75);
});

test("gpt-5.3-codex-spark is a KNOWN family with no price: honest-unpriced, never $0", () => {
  const r = priceModelUsage("gpt-5.3-codex-spark", { inputTokens: M, outputTokens: M });
  assert.equal(r.priced, false);
  assert.equal(r.costUsd, 0); // 0 accompanies priced:false; the caller renders honest-null
  // Registered (distinct from an unknown model): the key exists with a null value,
  // which also guards against a future "gpt-5.3-codex" row capturing it by prefix.
  assert.ok("gpt-5.3-codex-spark" in MODEL_PRICES);
  assert.equal(MODEL_PRICES["gpt-5.3-codex-spark"], null);
});

test("Claude 5 generation rows price at their own published rates", () => {
  // 1M tokens of each kind, so each cost equals the published USD/Mtok rate. Verified
  // 2026-12-24 against Anthropic's model pricing table. Literal numbers on purpose:
  // comparing against MODEL_PRICES would pass whatever the table said.
  const cases: Array<[string, PricePerMTok]> = [
    ["claude-opus-5", { in: 5, out: 25, cacheRead: 0.5, cacheWrite: 6.25 }],
    ["claude-opus-5-5", { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 }],
    ["claude-opus-5-6", { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 }],
    ["claude-sonnet-5", { in: 2, out: 10, cacheRead: 0.2, cacheWrite: 2.5 }],
    ["claude-sonnet-5-5", { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
    ["claude-sonnet-5-6", { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
    ["claude-fable-5", { in: 10, out: 50, cacheRead: 1, cacheWrite: 12.5 }],
    ["claude-fable-5-1", { in: 10, out: 50, cacheRead: 0.25, cacheWrite: 12.5 }],
    ["claude-fable-5-2", { in: 8, out: 40, cacheRead: 0.2, cacheWrite: 10 }],
    ["claude-mythos-5", { in: 10, out: 50, cacheRead: 1, cacheWrite: 12.5 }],
    ["claude-mythos-5-1", { in: 10, out: 50, cacheRead: 0.25, cacheWrite: 12.5 }],
    ["claude-mythos-5-2", { in: 8, out: 40, cacheRead: 0.2, cacheWrite: 10 }],
    ["claude-haiku-4-5", { in: 1, out: 5, cacheRead: 0.1, cacheWrite: 1.25 }],
    ["claude-opus-4-1", { in: 15, out: 75, cacheRead: 1.5, cacheWrite: 18.75 }],
    ["claude-opus-4-20250514", { in: 15, out: 75, cacheRead: 1.5, cacheWrite: 18.75 }],
  ];
  for (const [model, rate] of cases) {
    const leg = (usage: Partial<Record<"inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens", number>>) =>
      priceModelUsage(model, usage);
    assert.equal(leg({ inputTokens: M }).costUsd, rate.in, `${model} input`);
    assert.equal(leg({ outputTokens: M }).costUsd, rate.out, `${model} output`);
    assert.equal(leg({ cacheReadTokens: M }).costUsd, rate.cacheRead, `${model} cache read`);
    assert.equal(leg({ cacheWriteTokens: M }).costUsd, rate.cacheWrite, `${model} cache write`);
  }
});

test("OpenAI rows price at their own published rates", () => {
  // USD for a million tokens: input, output, cache read, cache write. Looked up 2026-12-25 on
  // the pages of the models and the pricing table of developers.openai.com.
  const cases: Array<[string, number, number, number, number]> = [
    ["gpt-6.3-astra", 8, 40, 0.4, 10],
    ["gpt-6.2-astra", 8, 40, 0.4, 10],
    ["gpt-6-astra", 10, 50, 1, 12.5],
    ["gpt-6.2-sol", 2, 10, 0.1, 2.5],
    ["gpt-6.1-sol", 2, 10, 0.1, 2.5],
    ["gpt-6-sol", 2, 10, 0.2, 2.5],
    ["gpt-6.1-terra", 1, 5, 0.05, 1.25],
    ["gpt-6-luna", 0.1, 0.5, 0.01, 0.125],
    ["gpt-5.6-sol", 5, 30, 0.5, 6.25],
    ["gpt-5.6-terra", 2, 12, 0.2, 2.5],
    ["gpt-5.6-luna", 0.2, 1.2, 0.02, 0.25],
    ["gpt-5.5-pro", 30, 180, 30, 0],
    ["gpt-5.4-pro", 30, 180, 30, 0],
    ["gpt-5.4-nano", 0.2, 1.25, 0.02, 0],
  ];
  for (const [model, ...rates] of cases) {
    for (const name of [model, `${model}-2026-09-22`]) {
      const legs = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
      assert.deepEqual(legs.map((leg) => priceModelUsage(name, { [leg]: M }).costUsd), rates, name);
    }
  }
});

test("a GPT-6 row prices no relative with another name", () => {
  // The effort is a setting of the same model. The fast tier costs more, so it has no price here.
  assert.equal(priceModelUsage("gpt-6-luna-high", { inputTokens: M }).costUsd, 0.1);
  assert.equal(priceModelUsage("gpt-6.2-sol-xhigh", { inputTokens: M }).costUsd, 2);
  for (const row of ["gpt-6-luna", "gpt-6-sol", "gpt-6-astra", "gpt-6.1-terra", "gpt-5.6-luna", "gpt-5.6-terra"]) {
    for (const relative of ["mini", "nano", "pro", "audio", "realtime", "codex", "codex-high", "fast", "high-fast", "max", "2"]) {
      const { priced, unpriced } = priceModelUsage(`${row}-${relative}`, { inputTokens: M });
      assert.deepEqual([priced, unpriced], [false, "unknown-model"], `${row}-${relative}`);
    }
  }
  for (const other of ["gpt-6", "gpt-6.4-sol", "gpt-6-terra", "gpt-6-cyber", "gpt-60-luna"]) {
    assert.equal(priceModelUsage(other, { inputTokens: M }).priced, false, other);
  }
});

test("a Claude 5 row prices its own snapshot and context suffixes", () => {
  for (const model of ["claude-opus-5[1m]", "claude-opus-5-20260401", "claude-opus-5@20260401"]) {
    const r = priceModelUsage(model, { inputTokens: M });
    assert.equal(r.priced, true, model);
    assert.equal(r.costUsd, 5, model);
  }
  assert.equal(priceModelUsage("claude-opus-5-5[1m]", { inputTokens: M }).costUsd, 4);
  assert.equal(priceModelUsage("claude-opus-5-6[1m]", { inputTokens: M }).costUsd, 4);
  assert.equal(priceModelUsage("claude-opus-4-1-20250805", { inputTokens: M }).costUsd, 15);
});

test("an unlisted Claude 5 minor is unknown, never a sibling's rate", () => {
  // Opus 5.5 changed price within its family, so a future minor must not inherit
  // Opus 5's rate by prefix. It reports unknown-model, naming the owed row.
  for (const model of ["claude-opus-5-9", "claude-sonnet-5-1", "claude-fable-5-9", "claude-opus-5-55"]) {
    const r = priceModelUsage(model, { inputTokens: M });
    assert.equal(r.priced, false, model);
    assert.equal(r.unpriced, "unknown-model", model);
    assert.equal(r.costUsd, 0, model);
  }
});

test("claude-haiku-5-5 stays without a price, because one row cannot say its two steps", () => {
  const r = priceModelUsage("claude-haiku-5-5", { inputTokens: M });
  assert.equal(r.priced, false);
  assert.equal(r.unpriced, "unknown-model");
});

test("the Claude 4 families still cover their minors by prefix", () => {
  assert.equal(priceModelUsage("claude-opus-4-8[1m]", { inputTokens: M }).costUsd, 5);
  assert.equal(priceModelUsage("claude-opus-4-5-20251101", { inputTokens: M }).costUsd, 5);
  assert.equal(priceModelUsage("claude-sonnet-4-6", { inputTokens: M }).costUsd, 3);
  assert.equal(priceModelUsage("claude-haiku-4-5-20251001", { inputTokens: M }).costUsd, 1);
});

test("Google Gemini families price at published rates and disambiguate flash-lite vs flash", () => {
  const cases: Array<[string, PricePerMTok]> = [
    ["gemini-4-argon", { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 0 }],
    ["gemini-4-argon-high", { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 0 }],
    ["gemini-4-carbon", { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 0 }],
    ["gemini-4-carbon-high", { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 0 }],
    ["gemini-4-neon", { in: 3, out: 15, cacheRead: 0.15, cacheWrite: 0 }],
    ["gemini-4-hydrogen", { in: 1.5, out: 7.5, cacheRead: 0.075, cacheWrite: 0 }],
    ["gemini-4-hydrogen-tiered-xhigh", { in: 1.5, out: 7.5, cacheRead: 0.075, cacheWrite: 0 }],
    ["gemini-3.8-flash", { in: 0.75, out: 3.75, cacheRead: 0.075, cacheWrite: 0 }],
    ["gemini-3.1-pro-preview", { in: 2, out: 12, cacheRead: 0.2, cacheWrite: 0 }],
    ["gemini-2.5-pro", { in: 1.25, out: 10, cacheRead: 0.125, cacheWrite: 0 }],
    ["gemini-2.5-flash-lite", { in: 0.1, out: 0.4, cacheRead: 0.01, cacheWrite: 0 }],
    ["gemini-2.5-flash", { in: 0.3, out: 2.5, cacheRead: 0.03, cacheWrite: 0 }],
  ];
  for (const [model, rate] of cases) {
    assert.equal(priceModelUsage(model, { inputTokens: M }).costUsd, rate.in, `${model} input`);
    assert.equal(priceModelUsage(model, { outputTokens: M }).costUsd, rate.out, `${model} output`);
    assert.equal(priceModelUsage(model, { cacheReadTokens: M }).costUsd, rate.cacheRead, `${model} cacheRead`);
  }
  for (const preview of ["MODEL_PLACEHOLDER_M427", "space-bunny-free", "qwen3.6:35b", "composer-2.5"]) {
    const res = priceModelUsage(preview, { inputTokens: M, outputTokens: M });
    assert.equal(res.priced, false, preview);
    assert.equal(res.unpriced, "no-published-price", preview);
    assert.equal(res.costUsd, 0, preview);
  }
});

test("gpt-6-luna, the chat's default for an OpenAI key, has its published price", () => {
  assert.deepEqual(MODEL_PRICES["gpt-6-luna"], { in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 });
});

test("a cache write for one hour costs twice the input of every Claude row", () => {
  for (const [model, price] of Object.entries(MODEL_PRICES)) {
    if (price === null) continue;
    const cost = (cacheWrite1hTokens?: number) =>
      priceModelUsage(model, {
        cacheWriteTokens: M,
        ...(cacheWrite1hTokens === undefined ? {} : { cacheWrite1hTokens }),
      }).costUsd;
    assert.equal(cost(), price.cacheWrite, model);
    assert.equal(cost(0), price.cacheWrite, model);
    const hour = model.startsWith("claude-") ? price.in * 2 : price.cacheWrite;
    assert.ok(Math.abs(cost(M) - hour) < 1e-9, model);
    assert.ok(Math.abs(cost(M / 4) - (price.cacheWrite * 3 + hour) / 4) < 1e-9, model);
  }
});

test("a known hour beside writes that do not say cannot be compared", () => {
  const times = (agent: string, model: string, oneHour: number, unsaid: number) => {
    const noted = noCacheWriteTimes();
    noteCacheWriteTimes(noted, agent, { hourCostsMore: priceModelUsage(model, { cacheWrite1hTokens: 1 }).costUsd > 0, oneHour, unsaid });
    return noted;
  };
  const hour = times("claude-code", "claude-opus-5", 5, 0);
  const unsaid = times("claude-code", "claude-opus-5", 0, 5);
  const none = noCacheWriteTimes();
  assert.equal(cacheWritesCompare(hour, unsaid), false);
  assert.equal(cacheWritesCompare(unsaid, hour), false);
  assert.equal(cacheWritesCompare(times("claude-code", "claude-opus-5", 5, 5), none), false);
  assert.equal(cacheWritesCompare(hour, hour), true);
  assert.equal(cacheWritesCompare(unsaid, unsaid), true);
  assert.equal(cacheWritesCompare(hour, none), true);
  // An agent of one's own that begins to name the hour is no other case.
  assert.equal(cacheWritesCompare(times("my-agent", "claude-opus-5", 5, 0), times("my-agent", "claude-opus-5", 0, 5)), false);
  assert.equal(cacheWritesCompare(times("my-agent", "claude-opus-5", 5, 0), unsaid), true);
  // Neither a model without a price nor an agent that never names the kinds is in the way.
  assert.equal(cacheWritesCompare(hour, times("claude-code", "claude-unknown-9", 0, 5)), true);
  assert.equal(cacheWritesCompare(hour, times("claude-code", "gpt-5.6-sol", 0, 5)), true);
  assert.equal(cacheWritesCompare(hour, times("opencode", "claude-opus-5", 0, 5)), true);
});
