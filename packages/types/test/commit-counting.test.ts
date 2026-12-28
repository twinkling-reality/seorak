import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { countsFromFirstStart } from "../src/commit-counting.ts";

describe("countsFromFirstStart", () => {
  it("is true for the ids that a tailer derives from what it read", () => {
    // Codex: a salted hash. Antigravity and OpenCode: a name-based UUID.
    assert.equal(countsFromFirstStart(createHash("sha256").update("codex").digest("hex")), true);
    assert.equal(countsFromFirstStart("2ed6657d-e927-568b-95e1-2665a8aea6a2"), true);
  });

  it("is false for the random id of a hook, and for an id of any other shape", () => {
    for (let index = 0; index < 50; index += 1) {
      assert.equal(countsFromFirstStart(randomUUID()), false);
    }
    for (const id of [
      "",
      "session-delta-1",
      "a".repeat(63),
      "a".repeat(65),
      "A".repeat(64),
      `${"a".repeat(64)}\n`,
      "2ed6657d-e927-568b-c5e1-2665a8aea6a2",
      "2ed6657de927568b95e12665a8aea6a2",
    ]) {
      assert.equal(countsFromFirstStart(id), false, JSON.stringify(id));
    }
  });
});
