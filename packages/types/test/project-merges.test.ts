import assert from "node:assert/strict";
import { test } from "node:test";
import { makeCanonicalResolver, resolveCanonicalRepoId } from "../src/project-merges.ts";

const [A, B] = ["a".repeat(64), "b".repeat(64)];

test("an id that no merge names is its own, also one that every object has as a property", () => {
  const merges = { byRepo: { [A]: B } };
  for (const id of [B, "", "constructor", "toString", "__proto__"]) {
    assert.equal(resolveCanonicalRepoId(merges, id), id);
    assert.equal(makeCanonicalResolver(merges)(id), id);
  }
  assert.equal(resolveCanonicalRepoId(merges, A), B);
});

test("merges that lead in a circle name no project, so each id of it and before it keeps its own", () => {
  const [C, D] = ["c".repeat(64), "d".repeat(64)];
  const canonical = makeCanonicalResolver({ byRepo: { [A]: B, [B]: A, [C]: A, [D]: "e".repeat(64) } });
  for (const id of [A, B, C]) assert.equal(canonical(id), id);
  assert.equal(canonical(D), "e".repeat(64));
});
