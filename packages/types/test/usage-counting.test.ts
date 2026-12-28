import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  countedOnceEventId,
  isCountedOnce,
  isFurtherCallOfReply,
  subagentKeyOf,
  uncountedShapes,
  unreadUsageEventId,
  usageCountedSinceText,
  usageCounts,
} from "../src/usage-counting.ts";

const UUID = "3f2b8c1e-7a44-4d0b-9c1f-5e6a7b8c9d0e";
/** What the OpenCode reader made from a hash. */
const HASHED = "3f2b8c1e-7a44-5d0b-9c1f-5e6a7b8c9d0e";

test("an event of Claude Code with a bare UUID was counted the old way, a marked one was not", () => {
  assert.equal(usageCounts("claude-code", "tool.call", UUID), false);
  assert.equal(usageCounts("claude-code", "tool.call", countedOnceEventId(UUID)), true);
  assert.equal(usageCounts("claude-code", "tool.call", countedOnceEventId(UUID, "1a2b3c4d")), true);
});

test("Gemini CLI and OpenCode carry their usage on snapshots, each with its own shape of id", () => {
  assert.equal(usageCounts("gemini-cli", "session.tokens", UUID), false);
  assert.equal(usageCounts("gemini-cli", "session.tokens", HASHED), true);
  assert.equal(usageCounts("opencode", "session.tokens", HASHED), false);
  assert.equal(usageCounts("opencode", "session.tokens", UUID), true);
  for (const agent of ["gemini-cli", "opencode"]) {
    assert.equal(usageCounts(agent, "session.tokens", countedOnceEventId(HASHED)), true);
    assert.equal(usageCounts(agent, "tool.call", UUID), true);
    assert.equal(usageCounts(agent, "tool.call", HASHED), true);
  }
  assert.equal(usageCounts("claude-code", "tool.call", HASHED), true);
  assert.equal(usageCounts("claude-code", "session.tokens", UUID), true);
});

test("a session whose agent nobody knows can hold usage of any of the old writers", () => {
  for (const agent of ["unknown", null, undefined]) {
    assert.equal(usageCounts(agent, "tool.call", UUID), false);
    assert.equal(usageCounts(agent, "tool.call", countedOnceEventId(UUID)), true);
    assert.equal(usageCounts(agent, "session.tokens", UUID), false);
    assert.equal(usageCounts(agent, "session.tokens", HASHED), false);
    assert.equal(usageCounts(agent, "session.tokens", countedOnceEventId(HASHED)), true);
  }
});

test("only the kind that carries an agent's usage is asked", () => {
  for (const kind of ["session.start", "session.prompt", "session.end", "session.delta"]) {
    assert.equal(usageCounts("claude-code", kind, UUID), true);
    assert.equal(usageCounts("unknown", kind, UUID), true);
  }
});

test("every other agent counts, whatever its ids look like", () => {
  for (const agent of ["codex", "antigravity", "cursor", "langgraph", "my-agent"]) {
    assert.equal(usageCounts(agent, "tool.call", UUID), true);
    assert.equal(usageCounts(agent, "session.tokens", UUID), true);
  }
});

test("an id that no Seorak ever minted for a hook is somebody else's own measurement", () => {
  for (const id of ["a".repeat(64), "run-17/step-4", "u2", "toolu_01ABC", `ext-${UUID}`, `x${UUID}`, `${UUID}x`]) {
    assert.equal(usageCounts("claude-code", "tool.call", id), true, id);
  }
});

test("the mark says which subagent made a call, and nothing else does", () => {
  assert.equal(countedOnceEventId(UUID), `u2-${UUID}`);
  assert.equal(countedOnceEventId(UUID, "1a2b3c4d"), `u2-s1a2b3c4d-${UUID}`);
  assert.equal(subagentKeyOf(countedOnceEventId(UUID, "1a2b3c4d")), "1a2b3c4d");
  assert.equal(subagentKeyOf(countedOnceEventId(UUID)), undefined);
  assert.equal(subagentKeyOf(UUID), undefined);
  assert.equal(subagentKeyOf("s1a2b3c4d"), undefined);
});

test("only a marked event says that a call without new usage belongs to a reply already counted", () => {
  assert.equal(isCountedOnce(countedOnceEventId(UUID)), true);
  assert.equal(isCountedOnce(countedOnceEventId(UUID, "1a2b3c4d")), true);
  assert.equal(isCountedOnce(UUID), false);
  assert.equal(isCountedOnce("a".repeat(64)), false);
});

test("a further call of a reply is marked, names a model and brings no tokens of any kind", () => {
  const none = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const models = [{ model: "claude-opus-4-1", ...none, costUsd: 0 }];
  const isFurther = (eventId: string, tokens = {}) =>
    isFurtherCallOfReply({ eventId, ...none, ...tokens, models });
  assert.equal(isFurther(countedOnceEventId(UUID)), true);
  assert.equal(isFurther(countedOnceEventId(UUID, "1a2b3c4d")), true);
  assert.equal(isFurther(UUID), false);
  assert.equal(isFurther(unreadUsageEventId(UUID)), false);
  for (const kind of Object.keys(none)) {
    assert.equal(isFurther(countedOnceEventId(UUID), { [kind]: 1 }), false, kind);
  }
  assert.equal(isFurtherCallOfReply({ eventId: countedOnceEventId(UUID), ...none }), false);
});

test("a call whose usage could not be read is neither counted once nor an old writer's", () => {
  const id = unreadUsageEventId(UUID);
  assert.equal(isCountedOnce(id), false);
  assert.equal(usageCounts("claude-code", "tool.call", id), true);
});

test("the SQL patterns find the same ids as the function", () => {
  const database = new DatabaseSync(":memory:");
  const like = database.prepare("SELECT ? LIKE ? AS uncounted");
  for (const agent of ["claude-code", "gemini-cli", "opencode", "unknown", "codex"]) {
    for (const kind of ["tool.call", "session.tokens"]) {
      for (const id of [
        UUID,
        UUID.toUpperCase(),
        HASHED,
        countedOnceEventId(UUID),
        countedOnceEventId(UUID, "1a2b3c4d"),
        "a".repeat(64),
        `x${UUID}`,
        `${UUID}x`,
        "run-17/step-4",
      ]) {
        const uncounted = uncountedShapes(agent)
          .filter((shape) => shape.kind === kind)
          .some(({ idLike }) => {
            assert.ok(idLike.length <= 50);
            return (like.get(id, idLike) as { uncounted: number }).uncounted === 1;
          });
        assert.equal(!uncounted, usageCounts(agent, kind, id), `${agent} ${kind} ${id}`);
      }
    }
  }
  database.close();
});

test("the sentence names the agent, the time, and how many sessions have usage left out", () => {
  const time = (at: string) => at.slice(0, 16).replace("T", " ");
  const entry = { agent: "claude-code", since: "2026-12-20T14:02:00.000Z", sessions: 3 };
  assert.equal(
    usageCountedSinceText(entry, time),
    "Some Claude Code usage up to 2026-12-20 14:02 was counted by an older version and is left out (3 sessions). No later Claude Code usage is left out for this reason.",
  );
  assert.equal(
    usageCountedSinceText({ ...entry, agent: "unknown", sessions: 1 }, time),
    "Some usage of sessions without a known agent up to 2026-12-20 14:02 was counted by an older version and is left out (1 session). No later usage of sessions without a known agent is left out for this reason.",
  );
  assert.equal(
    usageCountedSinceText({ ...entry, sessions: 0 }, time),
    "Some Claude Code usage up to 2026-12-20 14:02 was counted by an older version and is left out of the comparison. None of it is in this period.",
  );
});
