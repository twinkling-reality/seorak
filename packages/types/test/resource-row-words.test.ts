import assert from "node:assert/strict";
import { test } from "node:test";

import { formatBytes, groupLine, lastOutcomeWords, readGroup, readLastOutcome, rowOffer, rowSize, type ResourceRow } from "@seorak/types";

const MIB = 1024 ** 2;

/** Only what these words read of a row: its private bytes and its group. */
function row(privateBytes: number | null, group: unknown): ResourceRow {
  return { bytes: { private: privateBytes, apparent: null, measuredAt: null }, group } as unknown as ResourceRow;
}

// The web's Footprint list and `seorak reclaim plan` say a row's size and its group's counts with these.
test("a size is not measured, a size, or at least a size while any entry is unmeasured or the counts cannot be read", () => {
  assert.equal(rowSize(row(null, null)), "not measured");
  assert.equal(rowSize(row(null, { members: 3, measuredMembers: 1, eligible: null, eligibleBytes: null })), "not measured");
  assert.equal(rowSize(row(5 * MIB, null)), "5 MB");
  assert.equal(rowSize(row(5 * MIB, { members: 4, measuredMembers: 4, eligible: 0, eligibleBytes: 0 })), "5 MB");
  assert.equal(rowSize(row(5_000_000_000, { members: 10, measuredMembers: 3, eligible: 2, eligibleBytes: 1_000_000_000 })), "at least 4.7 GB");
  assert.equal(rowSize(row(5 * MIB, { members: 3 })), "at least 5 MB");
});

const enUS = (count: number) => count.toLocaleString("en-US");

test("a group's line says its entries, how many are measured, and how many are reclaimable with their bytes", () => {
  assert.equal(groupLine(row(1, null), { count: enUS }), null);
  assert.equal(groupLine(row(1, { members: 31_511, measuredMembers: 15_577, eligible: 12_040, eligibleBytes: 1_000_000_000 }), { count: enUS }), `31,511 entries, 15,577 measured, 12,040 reclaimable (${formatBytes(1_000_000_000)})`);
  assert.equal(groupLine(row(1, { members: 1, measuredMembers: 1, eligible: 1, eligibleBytes: 2 * MIB }), { count: enUS }), "1 entry, 1 measured, 1 reclaimable (2 MB)");
  assert.equal(groupLine(row(1, { members: 46, measuredMembers: 46, eligible: 0, eligibleBytes: 0 }), { count: enUS }), "46 entries, 46 measured, none reclaimable");
  // Where the plane could not establish the count, nothing is said of it, never a zero.
  assert.equal(groupLine(row(1, { members: 2_204, measuredMembers: 1_930, eligible: null, eligibleBytes: null }), { count: enUS }), "2,204 entries, 1,930 measured");
  assert.equal(groupLine(row(1, {}), { count: enUS }), "Entry counts not readable here");
});

test("a group's counts are said by the formatter a surface passes, every one of them; with none, in the runtime's own locale", () => {
  const counts = { members: 31_511, measuredMembers: 15_577, eligible: 12_040, eligibleBytes: 1_000_000_000 };
  const size = formatBytes(1_000_000_000);
  // The CLI passes en-US, as every other count it prints; the web passes none, and says counts in the browser's locale.
  assert.equal(groupLine(row(1, counts), { count: (count) => `<${count}>` }), `<31511> entries, <15577> measured, <12040> reclaimable (${size})`);
  assert.equal(groupLine(row(1, { ...counts, eligible: null, eligibleBytes: null }), { count: (count) => `<${count}>` }), "<31511> entries, <15577> measured");
  assert.equal(groupLine(row(1, counts), { count: (count) => count.toLocaleString("de-DE") }), `31.511 entries, 15.577 measured, 12.040 reclaimable (${size})`);
  assert.equal(groupLine(row(1, counts)), `${(31_511).toLocaleString()} entries, ${(15_577).toLocaleString()} measured, ${(12_040).toLocaleString()} reclaimable (${size})`);
  // Handed to map, the index in the options' place is ignored, never called.
  assert.deepEqual([row(1, counts), row(1, null)].map(groupLine as (row: ResourceRow) => string | null), [groupLine(row(1, counts)), null]);
  // One entry is singular by the count, never by how it is formatted.
  assert.equal(groupLine(row(1, { members: 1, measuredMembers: 0, eligible: null, eligibleBytes: null }), { count: () => "one" }), "one entry, one measured");
});

test("a group is read only as its four whole counts, consistent with each other; any other shape is unreadable", () => {
  assert.equal(readGroup(row(1, null)), null);
  assert.deepEqual(readGroup(row(1, { members: 3, measuredMembers: 2, eligible: 1, eligibleBytes: 7 })), { members: 3, measuredMembers: 2, eligible: 1, eligibleBytes: 7 });
  assert.deepEqual(readGroup(row(1, { members: 3, measuredMembers: 3, eligible: 3, eligibleBytes: 0 })), { members: 3, measuredMembers: 3, eligible: 3, eligibleBytes: 0 });
  for (const group of [
    undefined,
    "group",
    3,
    [],
    {},
    { members: 3 },
    { members: 3, measuredMembers: 1, eligible: 1, eligibleBytes: 10, oldestBornAt: 1 },
    { members: 2, measuredMembers: 3, eligible: null, eligibleBytes: null },
    { members: 3, measuredMembers: 1, eligible: 2, eligibleBytes: 10 },
    { members: 3, measuredMembers: 1, eligible: 0, eligibleBytes: 10 },
    { members: 3, measuredMembers: 1, eligible: null, eligibleBytes: 10 },
    { members: 3, measuredMembers: 1, eligible: 1, eligibleBytes: null },
    { members: 3.5, measuredMembers: 1, eligible: null, eligibleBytes: null },
    { members: -1, measuredMembers: 0, eligible: null, eligibleBytes: null },
    { members: "3", measuredMembers: 1, eligible: null, eligibleBytes: null },
    { members: 2 ** 53, measuredMembers: 1, eligible: null, eligibleBytes: null },
    { members: 3, measuredMembers: 1, eligible: 1, eligibleBytes: Number.NaN },
  ]) {
    assert.equal(readGroup(row(1, group)), "unreadable", JSON.stringify(group));
  }
});

// How a row's last fix request ended: the plane serves codes, and both surfaces say them with these.
const outcomeRow = (lastOutcome: unknown, present = true): ResourceRow =>
  (present ? { lastOutcome } : {}) as unknown as ResourceRow;
const AT = "2026-12-10T09:00:00.000Z";

test("a served outcome reads as its codes, as none, or as unreadable for any other shape", () => {
  const skipped = { at: AT, outcome: "skipped", reason: null, left: ["git_running"] };
  assert.deepEqual(readLastOutcome(outcomeRow(skipped)), skipped);
  assert.deepEqual(readLastOutcome(outcomeRow({ at: "2026-12-10T09:00:00Z", outcome: "done", reason: null, left: [] })), {
    at: "2026-12-10T09:00:00Z",
    outcome: "done",
    reason: null,
    left: [],
  });
  assert.deepEqual(readLastOutcome(outcomeRow({ at: AT, outcome: "bounded", reason: "item_limit", left: [] })), { at: AT, outcome: "bounded", reason: "item_limit", left: [] });
  // None recorded, and a plane too old to serve the field, both read as none.
  assert.equal(readLastOutcome(outcomeRow(null)), null);
  assert.equal(readLastOutcome(outcomeRow(undefined, false)), null);
  // Sparse arrays in `left` must be rejected as unreadable rather than yielding undefined entries.
  const sparseOnly: unknown[] = [];
  sparseOnly.length = 1;
  const sparseTail: unknown[] = ["git_running"];
  sparseTail.length = 2;
  // Anything else is unreadable, never a guess: a newer plane's code, non-ISO timestamps, and sparse arrays included.
  for (const shape of [
    "skipped",
    [],
    { ...skipped, outcome: "paused" },
    { ...skipped, reason: "a_new_reason" },
    { ...skipped, left: ["a_new_skip"] },
    { ...skipped, left: ["git_running", "git_running"] },
    { ...skipped, left: "git_running" },
    { ...skipped, left: sparseOnly },
    { ...skipped, left: sparseTail },
    { ...skipped, at: "yesterday" },
    { ...skipped, at: 1_765_357_200_000 },
    { ...skipped, at: "2026-13-40T00:00:00.000Z" },
    { ...skipped, at: "2026-12-10T09:00:00+00:00" },
    { ...skipped, at: "Tue, 15 Dec 2026 15:48:48 GMT (/Users/victim/secret/alpha/.git/index.lock req_99999999999999999999999999999999 \u001b[31mANSI\u001b[0m)" },
    { ...skipped, at: "Dec 10 2026 (\n/Users/victim/secret)" },
    { at: AT, outcome: "skipped", left: [] },
    { ...skipped, bytesFreed: 0 },
    { ...skipped, outcome: "in_flight" },
    { ...skipped, outcome: "toString" },
    { ...skipped, reason: "constructor" },
  ]) {
    assert.equal(readLastOutcome(outcomeRow(shape)), "unreadable", JSON.stringify(shape));
  }
  assert.equal(
    lastOutcomeWords(outcomeRow({ at: AT, outcome: "done", reason: null, left: sparseOnly })),
    "An outcome this version of Seorak has no words for.",
  );
});

test("an outcome is said as one line of sentences: how it ended, why, and why each item was left", () => {
  assert.equal(lastOutcomeWords(outcomeRow({ at: AT, outcome: "done", reason: null, left: [] })), "Done.");
  assert.equal(
    lastOutcomeWords(outcomeRow({ at: AT, outcome: "bounded", reason: "item_limit", left: ["in_use"] })),
    "Stopped at a run bound, and what it did not reach is left as it was. The run reached its item bound. In use right now.",
  );
  assert.equal(
    lastOutcomeWords(outcomeRow({ at: AT, outcome: "skipped", reason: "stale_fingerprint", left: [] })),
    "Skipped. It changed since the fix was asked for. Ask again from the footprint as it is now.",
  );
  // A git process kept the lock: what to do follows, as the run says it.
  assert.equal(
    lastOutcomeWords(outcomeRow({ at: AT, outcome: "skipped", reason: null, left: ["git_running"] })),
    "Skipped. A git process was running, so the lock was left in place. Git runs often while an agent runs its tests; run this again when none is.",
  );
  assert.equal(lastOutcomeWords(outcomeRow(null)), null);
  assert.equal(lastOutcomeWords(outcomeRow(undefined, false)), null);
  assert.equal(lastOutcomeWords(outcomeRow({ at: AT, outcome: "paused", reason: null, left: [] })), "An outcome this version of Seorak has no words for.");
});

// Shared pure offer rule read by both the web (rowButtons, rowRequest) and `seorak reclaim` (U7d Q9).
test("rowOffer decides what a served row offers: protected, unreadable groups, and bare needs_review offer nothing", () => {
  const base = {
    state: "safe",
    reasons: ["restores_from_lockfile"],
    fix: "clean",
    prevent: "auto",
    pending: null,
    group: null,
  } as unknown as ResourceRow;
  assert.deepEqual(rowOffer(base), { fix: "clean", prevent: "auto", reviewReasons: [], disabled: false });
  assert.deepEqual(rowOffer({ ...base, state: "needs_review", reasons: ["unmerged", "dirty"], fix: "trash", prevent: null }), {
    fix: "trash",
    prevent: null,
    reviewReasons: ["unmerged", "dirty"],
    disabled: false,
  });
  // Pending keeps the offered actions visible for disabled buttons, with disabled true.
  assert.deepEqual(rowOffer({ ...base, pending: { requestRef: `req_${"a".repeat(32)}`, queuedAt: AT } }), {
    fix: "clean",
    prevent: "auto",
    reviewReasons: [],
    disabled: true,
  });
  // Protected, unreadable group, and needs_review carrying no needs-review reason offer nothing and are disabled.
  assert.deepEqual(rowOffer({ ...base, state: "protected" }), { fix: null, prevent: null, reviewReasons: [], disabled: true });
  assert.deepEqual(rowOffer({ ...base, group: { members: 3 } } as unknown as ResourceRow), {
    fix: null,
    prevent: null,
    reviewReasons: [],
    disabled: true,
  });
  assert.deepEqual(rowOffer({ ...base, state: "needs_review", reasons: [] }), { fix: null, prevent: null, reviewReasons: [], disabled: true });
  assert.deepEqual(rowOffer({ ...base, state: "needs_review", reasons: ["source"] }), {
    fix: null,
    prevent: null,
    reviewReasons: [],
    disabled: true,
  });
  // A readable row with null fix and prevent offers neither without being marked disabled.
  assert.deepEqual(rowOffer({ ...base, state: "needs_review", reasons: ["recently_active"], fix: null, prevent: null }), {
    fix: null,
    prevent: null,
    reviewReasons: ["recently_active"],
    disabled: false,
  });
});
