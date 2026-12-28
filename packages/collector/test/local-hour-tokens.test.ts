/**
 * local-hour-tokens.test.ts: what an hour row holds for a session that reports its
 * running total. The hours of a session add up to the session.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { call as callEvent } from "./support/usage-events.ts";

const S = "codex-session";
const at = (hour: number, minute: number) =>
  new Date(Date.UTC(2026, 11, 1, hour, minute)).toISOString();
let next = 0;
const start: SessionEvent = {
  kind: "session.start",
  eventId: "start",
  sessionId: S,
  at: at(10, 0),
  repoId: "a".repeat(64),
  repoLabel: "atlas",
  agent: "codex",
  agentVersion: "0.151.0",
};
const total = (when: string, inputTokens: number, outputTokens = 0, model = "gpt-5.5"): SessionEvent => ({
  kind: "session.tokens",
  eventId: `tokens-${(next += 1)}`,
  sessionId: S,
  at: when,
  models: [{ model, inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 }],
});

describe("the hours of a session that reports a running total", () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "seorak-hour-tokens-"));
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  function stored(events: SessionEvent[], agent = "codex") {
    appendLocalEvents([{ ...start, agent } as SessionEvent], directory);
    for (const event of events) appendLocalEvents([event], directory);
    const database = openLocalHistory(directory);
    try {
      const hours = database
        .prepare("SELECT bucket, input_tokens, output_tokens, cost_usd FROM local_hour ORDER BY bucket")
        .all() as Array<{ bucket: string; input_tokens: number; output_tokens: number; cost_usd: number }>;
      const session = database
        .prepare("SELECT input_tokens, output_tokens, cost_usd FROM local_session")
        .get() as { input_tokens: number; output_tokens: number; cost_usd: number };
      const sum = (field: "input_tokens" | "output_tokens" | "cost_usd") =>
        hours.reduce((all, hour) => all + hour[field], 0);
      expect(sum("input_tokens")).toBe(session.input_tokens);
      expect(sum("output_tokens")).toBe(session.output_tokens);
      expect(sum("cost_usd")).toBeCloseTo(session.cost_usd, 10);
      return {
        input: hours.map((hour) => [Number(hour.bucket.slice(-2)), hour.input_tokens]),
        costUsd: session.cost_usd,
      };
    } finally {
      database.close();
    }
  }

  it("hold what the total grew by in them", () => {
    const { input, costUsd } = stored([total(at(10, 10), 100_000), total(at(11, 10), 120_000, 40)]);
    expect(input).toEqual([[10, 100_000], [11, 20_000]]);
    expect(costUsd).toBeGreaterThan(0);
  });

  it("add up within one hour", () => {
    expect(stored([total(at(10, 10), 100), total(at(10, 20), 250), total(at(10, 30), 300)]).input)
      .toEqual([[10, 300]]);
  });

  it("add nothing for a total that is sent again under another id", () => {
    expect(stored([total(at(10, 10), 100), total(at(11, 10), 100)]).input).toEqual([[10, 100], [11, 0]]);
  });

  it("add nothing when a total falls, and then all that it grows by from there", () => {
    const { input, costUsd } = stored([total(at(10, 10), 100), total(at(11, 10), 40), total(at(12, 10), 130), total(at(12, 20), 150)]);
    expect(input).toEqual([[10, 100], [11, 0], [12, 110]]);
    expect(costUsd).toBeCloseTo((210 * 5) / 1e6, 12);
  });

  it("hold what they do in order when an older total arrives late", () => {
    const totals = [total(at(10, 10), 100), total(at(11, 10), 40), total(at(12, 10), 130), total(at(12, 20), 150)];
    const [first, fallen, ...rest] = totals as [SessionEvent, SessionEvent, SessionEvent, SessionEvent];
    const inOrder = stored(totals);
    for (const events of [[fallen, first, ...rest], [first, ...rest, fallen], [...totals].reverse()]) {
      rmSync(directory, { recursive: true, force: true });
      const { input, costUsd } = stored(events);
      expect(input).toEqual(inOrder.input);
      expect(costUsd).toBeCloseTo(inOrder.costUsd, 12);
    }
  });

  it("keep what a model used that a later total does not name", () => {
    expect(
      stored([
        total(at(10, 10), 100),
        total(at(11, 10), 70, 0, "gpt-5.4-mini"),
        total(at(12, 10), 120),
      ]).input,
    ).toEqual([[10, 100], [11, 70], [12, 20]]);
  });

  it("count once what calls and a running total of one session both hold, the larger of the two", () => {
    const call = (when: string, tokens: number): SessionEvent =>
      callEvent(S, `call-${(next += 1)}`, when, tokens);
    expect(
      stored([call(at(10, 5), 60), total(at(10, 10), 100), call(at(11, 5), 30), total(at(11, 10), 20), total(at(12, 10), 70)], "my-agent")
        .input,
    ).toEqual([[10, 100], [11, 0], [12, 50]]);
  });

  it("stay as they were sent when a later marked total replaces none", () => {
    const revisions = () => {
      const database = openLocalHistory(directory);
      try {
        return database.prepare("SELECT revision FROM local_hour ORDER BY bucket").all().map((row) => (row as { revision: number }).revision);
      } finally {
        database.close();
      }
    };
    appendLocalEvents([start, { ...total(at(10, 10), 100), eventId: "u2-first" }], directory);
    const [before] = revisions();
    appendLocalEvents([{ ...total(at(11, 10), 300), eventId: "u2-second" }], directory);
    expect(revisions()[0]).toBe(before);
  });

  it("lose what a wrong OpenCode total added once it was counted again", () => {
    const id = (n: number) => `0000000${n}-7a44-5d0b-9c1f-5e6a7b8c9d0e`;
    const named = (eventId: string, when: string, input: number) => ({ ...total(when, input), eventId });
    expect(
      stored([
        named(id(1), at(10, 50), 700_000),
        named(id(2), at(11, 10), 900_000),
        named(`u2-${id(1)}`, at(10, 50), 400),
        named(`u2-${id(2)}`, at(11, 10), 1_000),
        named("u2-later", at(11, 40), 1_200),
      ], "opencode").input,
    ).toEqual([[10, 400], [11, 800]]);
    // In the other order too: the later total was counted again first.
    rmSync(directory, { recursive: true, force: true });
    expect(
      stored([
        named(id(1), at(10, 50), 700_000),
        named(id(2), at(11, 10), 900_000),
        named(`u2-${id(2)}`, at(11, 10), 1_000),
        named(`u2-${id(1)}`, at(10, 50), 400),
      ], "opencode").input,
    ).toEqual([[10, 400], [11, 600]]);
  });
});
