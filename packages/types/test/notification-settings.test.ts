import assert from "node:assert/strict";
import { test } from "node:test";
import { coerceNotificationSettings, foldMergedProjectSettings, settingsOfMergedProjects } from "../src/notification-settings.ts";

const [A, B, C, D] = ["a", "b", "c", "d"].map((letter) => letter.repeat(64)) as [string, string, string, string];

const LOUD = { muted: false, overrides: { cost_spike: { enabled: true } } };
const MUTED = { muted: true };

type Overrides = Record<string, typeof MUTED | typeof LOUD>;
const judged = (perProject: Overrides, byRepo: Record<string, string>) =>
  settingsOfMergedProjects(coerceNotificationSettings({ perProject }), { byRepo }).perProject;
const shown = (perProject: Overrides, byRepo: Record<string, string>, edited?: string[]) =>
  foldMergedProjectSettings(
    coerceNotificationSettings({ perProject }),
    { byRepo },
    edited && new Set(edited),
  ).perProject;

test("the target's own settings hold for all that is merged into it", () => {
  assert.deepEqual(judged({ [A]: MUTED, [B]: LOUD }, { [A]: B }), { [A]: LOUD, [B]: LOUD });
  assert.deepEqual(judged({ [B]: MUTED }, { [A]: B }), { [A]: MUTED, [B]: MUTED });
  assert.deepEqual(judged({ [C]: MUTED }, { [A]: B, [B]: C }), { [A]: MUTED, [B]: MUTED, [C]: MUTED });
});

test("the settings of a merged project hold for the target only when it has none", () => {
  assert.deepEqual(judged({ [A]: MUTED }, { [A]: B }), { [A]: MUTED, [B]: MUTED });
  // Two of them: the first id, so that every read says the same.
  assert.deepEqual(judged({ [C]: LOUD, [A]: MUTED }, { [C]: B, [A]: B }), {
    [A]: MUTED, [B]: MUTED, [C]: MUTED,
  });
});

test("nothing moves without a merge, for another project, or where the merges lead in a circle", () => {
  assert.deepEqual(judged({ [A]: MUTED }, {}), { [A]: MUTED });
  assert.deepEqual(judged({ [D]: MUTED }, { [A]: B }), { [D]: MUTED });
  assert.deepEqual(judged({ [A]: MUTED }, { [A]: B, [B]: A }), { [A]: MUTED });
});

test("a person sees one override for the project, and an edit starts from it", () => {
  assert.deepEqual(shown({ [A]: MUTED, [D]: LOUD }, { [A]: B }), { [B]: MUTED, [D]: LOUD });
  assert.deepEqual(shown({ [A]: MUTED, [B]: LOUD }, { [A]: B }), { [B]: LOUD });
  // A save folds only what it edits, and keeps the rest for an unmerge.
  assert.deepEqual(shown({ [A]: MUTED, [C]: MUTED }, { [A]: B, [C]: D }, [B]), { [B]: MUTED, [C]: MUTED });
});
