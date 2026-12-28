import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ACTION_EFFECT,
  CONFIRM_WORDS,
  FIX_LABELS,
  FIX_VIA_EFFECT,
  fixLabel,
  REASON_WORDS,
  RESOURCE_ACTIONS,
  RESOURCE_FIX_ACTIONS,
  RESOURCE_FIX_VIAS,
  RESOURCE_REASONS,
  RESOURCE_STATES,
  STATE_WORDS,
  toolWords,
} from "@seorak/types";

// The words the web's Footprint section and `seorak reclaim plan` both say for a row.
test("every state, reason, fix and action has words, and only those", () => {
  assert.deepEqual(Object.keys(STATE_WORDS).sort(), [...RESOURCE_STATES].sort());
  assert.deepEqual(Object.keys(REASON_WORDS).sort(), [...RESOURCE_REASONS].sort());
  assert.deepEqual(Object.keys(FIX_LABELS).sort(), [...RESOURCE_FIX_ACTIONS].sort());
  assert.deepEqual(Object.keys(ACTION_EFFECT).sort(), [...RESOURCE_ACTIONS].sort());
  assert.deepEqual(Object.keys(CONFIRM_WORDS).sort(), [...RESOURCE_ACTIONS].sort());
});

test("every entry is plain words in sentence case, with no internal name", () => {
  for (const [code, text] of [
    ...Object.entries(STATE_WORDS),
    ...Object.entries(REASON_WORDS),
    ...Object.entries(FIX_LABELS),
    ...Object.entries(ACTION_EFFECT),
    ...Object.entries(CONFIRM_WORDS),
  ]) {
    assert.match(text, /^[A-Z]/, `${code} starts in capitals`);
    assert.doesNotMatch(text, /[_`]/, `${code} names no code`);
    assert.doesNotMatch(text, /\bjunk\b/i, `${code} calls nothing junk`);
    assert.doesNotMatch(text, /\u2014/, `${code} uses no em dash`);
  }
  for (const [code, text] of [...Object.entries(ACTION_EFFECT), ...Object.entries(CONFIRM_WORDS)]) {
    assert.match(text, /\.$/, `${code} is a whole sentence`);
  }
});

// Moved from the web word for word (U7c Q10), so plan names a fix as the list's button does.
test("a clean the tool's own prune carries out is named for its tool; every other fix as FIX_LABELS names it; no fix, no label", () => {
  assert.equal(fixLabel({ tool: "uv", fix: "clean", fixVia: "tool_prune" }), "Prune with uv");
  assert.equal(fixLabel({ tool: "xcode", fix: "clean", fixVia: "tool_prune" }), "Prune with Xcode");
  assert.equal(fixLabel({ tool: "some-tool", fix: "clean", fixVia: "tool_prune" }), "Prune with some-tool");
  for (const fix of RESOURCE_FIX_ACTIONS) assert.equal(fixLabel({ tool: "uv", fix, fixVia: null }), FIX_LABELS[fix]);
  assert.equal(fixLabel({ tool: "uv", fix: "trash", fixVia: "tool_prune" }), FIX_LABELS.trash);
  assert.equal(fixLabel({ tool: "uv", fix: null, fixVia: "tool_prune" }), null);
});

test("what a fix carried out by a tool's prune does is said for every way, and never claims what it freed", () => {
  assert.deepEqual(Object.keys(FIX_VIA_EFFECT).sort(), [...RESOURCE_FIX_VIAS].sort());
  assert.equal(
    FIX_VIA_EFFECT.tool_prune,
    "Runs the tool's own prune on this folder. It removes only what the tool no longer uses, and the tool fetches anything it needs again. The new size shows at the next measure, within a day.",
  );
});

test("a tool is said by its name, and one with no words as it is", () => {
  assert.equal(toolWords("claude-code"), "Claude Code");
  assert.equal(toolWords("gemini-cli"), "Gemini CLI");
  assert.equal(toolWords("test-harness"), "test harness");
  assert.equal(toolWords("unknown"), "unknown tool");
  assert.equal(toolWords("a-new-tool"), "a-new-tool");
  // Only its own keys: a name every object inherits is a tool with no words, said as it is.
  for (const inherited of ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"]) assert.equal(toolWords(inherited), inherited);
});
