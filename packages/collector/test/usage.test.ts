/**
 * usage.test.ts — per-model accumulation + the silent-zero (unpriced model) fix.
 *
 * consumeUsageSince now returns { delta, models[] }: it buckets each assistant
 * transcript row by its model id, prices PRICED models, and EXCLUDES unpriced
 * cost from the headline delta (a model not in the price table contributes its
 * tokens but no fabricated $0 — its honest-empty marker becomes
 * ModelRollup.costUsd=null at the worker). These tests prove that split, and that
 * toToolCall projects only the four allowlisted per-model keys with no content
 * leak.
 *
 * fs-sandboxed: SEORAK_DIR is pointed at a fresh temp dir per test so the
 * transcript cursor never collides; the transcript fixture is written there.
 */
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolCallEvent } from "@seorak/types";
import { parseClaudeCodeHook } from "../src/adapters/claude-code.ts";
import { checkEmittable } from "../src/append.ts";
import { assertEmitSafe } from "../src/emit.ts";
import { toSessionEnd, toToolCall } from "../src/hooks.ts";
import { sessionCursorDatabasePath } from "../src/paths.ts";
import { readTranscriptSessionCursor } from "../src/session-cursors.ts";
import { consumeUsageSince } from "../src/usage.ts";

/** Parse a raw Claude Code hook payload into the canonical input the builders now
 *  consume (the per-tool parsing moved behind the adapter seam). */
const cc = (raw: Record<string, unknown>) => {
  const parsed = parseClaudeCodeHook(raw);
  if (parsed === undefined) throw new Error("expected valid Claude Code hook payload");
  return parsed;
};

// One priced (claude-sonnet-4-x → in the PRICES table) and one UNPRICED (gpt-5)
// assistant row. priced cost = 1000*3 + 200*15 = 6000 µ-units → $0.006.
const TRANSCRIPT_LINES = [
  JSON.stringify({
    type: "assistant",
    uuid: "u1",
    message: {
      model: "claude-sonnet-4-6",
      usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }),
  JSON.stringify({
    type: "assistant",
    uuid: "u2",
    message: { model: "gpt-5", usage: { input_tokens: 500, output_tokens: 50 } },
  }),
];

let dir: string;
let transcriptPath: string;
let savedDir: string | undefined;

beforeEach(() => {
  savedDir = process.env.SEORAK_DIR;
  dir = mkdtempSync(join(tmpdir(), "seorak-usage-"));
  process.env.SEORAK_DIR = dir;
  transcriptPath = join(dir, "transcript.jsonl");
  writeFileSync(transcriptPath, TRANSCRIPT_LINES.join("\n") + "\n", "utf8");
});

afterEach(() => {
  if (savedDir === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = savedDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("consumeUsageSince — per-model buckets + unpriced split", () => {
  it("sums tokens across models but only PRICED cost into the headline delta", () => {
    const { delta, models } = consumeUsageSince("sess-a", transcriptPath);
    expect(delta.inputTokens).toBe(1500);
    expect(delta.outputTokens).toBe(250);
    // gpt-5 (unpriced) contributes ZERO cost — no silent $0 inflation.
    expect(delta.costUsd).toBeCloseTo(0.006, 6);

    expect(models).toHaveLength(2);
    const sonnet = models.find((m) => m.model === "claude-sonnet-4-6")!;
    const gpt = models.find((m) => m.model === "gpt-5")!;
    expect(sonnet.priced).toBe(true);
    expect(sonnet.costUsd).toBeCloseTo(0.006, 6);
    expect(sonnet.inputTokens).toBe(1000);
    // Unpriced model: priced=false, costUsd 0 (surfaces as ModelRollup null at worker).
    expect(gpt.priced).toBe(false);
    expect(gpt.costUsd).toBe(0);
    expect(gpt.inputTokens).toBe(500);
  });

  it("returns honest-empty {delta zero, models []} for a missing transcript", () => {
    const { delta, models } = consumeUsageSince("sess-missing", join(dir, "nope.jsonl"));
    expect(models).toEqual([]);
    expect(delta.costUsd).toBe(0);
    expect(delta.inputTokens).toBe(0);
  });

  it("retains the cursor across session end so a resumed transcript is not recounted", () => {
    const first = consumeUsageSince("sess-resume", transcriptPath);
    expect(first.delta.inputTokens).toBe(1500);
    expect(consumeUsageSince("sess-resume", transcriptPath).delta.inputTokens).toBe(0);

    expect(
      toSessionEnd(
        cc({
          session_id: "sess-resume",
          hook_event_name: "SessionEnd",
          reason: "other",
        }),
      ),
    ).toBeDefined();
    appendFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "assistant",
        uuid: "u3",
        message: {
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 25, output_tokens: 5 },
        },
      })}\n`,
      "utf8",
    );

    const resumed = consumeUsageSince("sess-resume", transcriptPath);
    expect(resumed.delta.inputTokens).toBe(25);
    expect(resumed.delta.outputTokens).toBe(5);
  });

  it("imports one legacy cursor before reading and removes it only after commit", () => {
    const legacyPath = join(dir, "cursor-sess-legacy");
    writeFileSync(legacyPath, "u1", "utf8");

    const result = consumeUsageSince("sess-legacy", transcriptPath);
    expect(result.delta.inputTokens).toBe(500);
    expect(result.delta.outputTokens).toBe(50);
    expect(existsSync(legacyPath)).toBe(false);
    expect(existsSync(sessionCursorDatabasePath())).toBe(true);
    expect(
      readdirSync(dir).filter(
        (name) => name.startsWith("cursor-") || name.startsWith("gitcursor-"),
      ),
    ).toEqual([]);
  });

  // Opus 4.x list price is $5/$25 per MTok (cacheRead 0.5, cacheWrite 6.25) — the
  // current rate, NOT the pre-4.6 $15/$75. This pins the µ-per-MTok → USD scaling
  // so a regression back to the old (3×-inflated) Opus price fails loudly: the
  // headline cost is the product's core number and an Opus-heavy session is the
  // common case. Resolves via the "claude-opus-4" PREFIX from the full model id.
  it("prices claude-opus-4-8 at the current $5/$25 rate (regression guard for the 3× inflation)", () => {
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: "assistant",
        uuid: "o1",
        message: {
          model: "claude-opus-4-8",
          usage: {
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_input_tokens: 4000,
            cache_creation_input_tokens: 0,
          },
        },
      }) + "\n",
      "utf8",
    );
    const { delta, models } = consumeUsageSince("sess-opus", transcriptPath);
    // (1000*5 + 200*25 + 4000*0.5) / 1e6 = (5000 + 5000 + 2000) / 1e6 = 0.012.
    // The old $15/$75/$1.5 table would yield 0.036 — this assertion catches that.
    expect(delta.costUsd).toBeCloseTo(0.012, 6);
    const opus = models.find((m) => m.model === "claude-opus-4-8")!;
    expect(opus.priced).toBe(true);
    expect(opus.costUsd).toBeCloseTo(0.012, 6);
  });

  // Coverage guard (prices verified current 2026-06-05): the model ids actually in
  // use must all resolve to a PRICED family via the prefix table. Prices are
  // matched by family prefix, so any 4.x minor is covered automatically — but a new
  // MAJOR family (or a renamed id) would silently fall through to priced=false and
  // quietly UNDERCOUNT the headline cost. This fails loudly the moment a model the
  // product expects to price shows up unpriced, so the table never rots unnoticed.
  it("prices every current-generation model id (no silent unpriced fall-through)", () => {
    const CURRENT_MODEL_IDS = [
      "claude-opus-4-8",
      "claude-opus-4-7",
      "claude-sonnet-4-6",
      "claude-haiku-4-5",
    ];
    writeFileSync(
      transcriptPath,
      CURRENT_MODEL_IDS.map((model, i) =>
        JSON.stringify({
          type: "assistant",
          uuid: `m${i}`,
          message: { model, usage: { input_tokens: 1000, output_tokens: 100 } },
        }),
      ).join("\n") + "\n",
      "utf8",
    );
    const { models } = consumeUsageSince("sess-coverage", transcriptPath);
    for (const id of CURRENT_MODEL_IDS) {
      const bucket = models.find((m) => m.model === id);
      expect(bucket, `${id} should be in the result`).toBeDefined();
      expect(bucket!.priced, `${id} must be PRICED — update PRICES if this fails`).toBe(true);
      expect(bucket!.costUsd).toBeGreaterThan(0);
    }
  });

  it("names each model as the event schema takes it, and none for a row without tokens", () => {
    const row = (uuid: string, model: string, inputTokens: number) =>
      JSON.stringify({
        type: "assistant",
        uuid,
        message: { model, usage: { input_tokens: inputTokens, output_tokens: 0 } },
      });
    writeFileSync(
      transcriptPath,
      [
        row("n1", "claude-sonnet-4-6", 1000),
        // Claude Code writes this row when an API error ends the turn.
        row("n2", "<synthetic>", 0),
        row("n3", "gpt-oss:20b", 300),
        row("n4", "anthropic/claude-sonnet-4-6", 2000),
        row("n5", "a model with spaces", 40),
      ].join("\n") + "\n",
      "utf8",
    );
    const event = toToolCall(cc({
      session_id: "sess-names",
      tool_name: "Read",
      hook_event_name: "PostToolUse",
      transcript_path: transcriptPath,
    }))!;
    expect(() => checkEmittable(event)).not.toThrow();
    expect(event).toMatchObject({
      inputTokens: 3340,
      models: [
        { model: "claude-sonnet-4-6", inputTokens: 3000 },
        { model: "gpt-oss-20b", inputTokens: 300, costUsd: 0 },
        { model: "unknown", inputTokens: 40, costUsd: 0 },
      ],
    });
  });

  it("tracks lastByteOffset across UTF-8 rows and falls back cleanly on file rewrite or truncation", () => {
    const row1 = JSON.stringify({
      type: "assistant",
      uuid: "utf8-1",
      text: "café — résumé 🚀",
      message: {
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 100, output_tokens: 10 },
      },
    });
    const row2 = JSON.stringify({
      type: "assistant",
      uuid: "utf8-2",
      text: "日本語テスト",
      message: {
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 200, output_tokens: 20 },
      },
    });
    writeFileSync(transcriptPath, `${row1}\n${row2}\n`, "utf8");

    const first = consumeUsageSince("sess-offset", transcriptPath);
    expect(first.delta.inputTokens).toBe(300);
    const savedCursor = readTranscriptSessionCursor("sess-offset");
    expect(savedCursor).toEqual({
      uuid: "utf8-2",
      lastByteOffset: Buffer.byteLength(`${row1}\n`, "utf8"),
    });

    // Append a third row; reading from lastByteOffset collects only row3.
    const row3 = JSON.stringify({
      type: "assistant",
      uuid: "utf8-3",
      message: {
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 50, output_tokens: 5 },
      },
    });
    appendFileSync(transcriptPath, `${row3}\n`, "utf8");
    const second = consumeUsageSince("sess-offset", transcriptPath);
    expect(second.delta.inputTokens).toBe(50);
    expect(readTranscriptSessionCursor("sess-offset")).toEqual({
      uuid: "utf8-3",
      lastByteOffset: Buffer.byteLength(`${row1}\n${row2}\n`, "utf8"),
    });

    // Rewrite the transcript so utf8-3 shifts to byte 0 and a new utf8-4 follows.
    // The offset anchor check detects the mismatch and falls back to byte 0.
    const row4 = JSON.stringify({
      type: "assistant",
      uuid: "utf8-4",
      message: {
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 75, output_tokens: 7 },
      },
    });
    writeFileSync(transcriptPath, `${row3}\n${row4}\n`, "utf8");
    const afterRewrite = consumeUsageSince("sess-offset", transcriptPath);
    expect(afterRewrite.delta.inputTokens).toBe(75);
    expect(readTranscriptSessionCursor("sess-offset")).toEqual({
      uuid: "utf8-4",
      lastByteOffset: Buffer.byteLength(`${row3}\n`, "utf8"),
    });
  });
});

describe("toToolCall — emits only the 4 allowlisted per-model keys, no content leak", () => {
  it("populates models[] and survives assertEmitSafe", () => {
    const event = toToolCall(cc({
      session_id: "sess-b",
      tool_name: "Read",
      hook_event_name: "PostToolUse",
      transcript_path: transcriptPath,
    })) as ToolCallEvent;

    expect(event).toBeDefined();
    expect(Array.isArray(event.models)).toBe(true);
    expect(event.models).toHaveLength(2);
    for (const m of event.models!) {
      // The 6 allowlisted per-model accounting keys (cache tokens added for option-C
      // worker repricing); nothing else (no internal `priced` flag, no content).
      expect(Object.keys(m).sort()).toEqual([
        "cacheReadTokens",
        "cacheWriteTokens",
        "costUsd",
        "inputTokens",
        "model",
        "outputTokens",
      ]);
    }
    const gpt = event.models!.find((m) => m.model === "gpt-5");
    expect(gpt!.costUsd).toBe(0); // unpriced → 0 on the wire → null at the worker
    // The internal `priced` flag must NOT ride on the wire.
    expect(event.models![0]).not.toHaveProperty("priced");
    expect(() => assertEmitSafe(event)).not.toThrow();
  });

  it("omits models entirely (absent, not []) when the delta has no rows", () => {
    const event = toToolCall(cc({
      session_id: "sess-c",
      tool_name: "Read",
      hook_event_name: "PostToolUse",
      transcript_path: join(dir, "nope.jsonl"),
    })) as ToolCallEvent;
    expect(event).toBeDefined();
    expect(event.models).toBeUndefined();
  });
});
