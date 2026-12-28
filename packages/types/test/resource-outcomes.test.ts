import assert from "node:assert/strict";
import { test } from "node:test";

import {
  GIT_RUNNING_CENSUS,
  GIT_RUNNING_COPY,
  MEMBER_SKIP_WORDS,
  REQUEST_OUTCOME_WORDS,
  REQUEST_REASON_WORDS,
  RESOURCE_MEMBER_SKIP_REASONS,
  RESOURCE_REQUEST_OUTCOMES,
  RESOURCE_REQUEST_REASONS,
} from "@seorak/types";

// How a row's last fix request ended, as the plane serves it: a closed catalog of codes, in the order the runner's audit
// defines them (the collector pairs each with the audit's own union at compile time).
test("the served outcome codes are the audit's, in its order", () => {
  assert.deepEqual([...RESOURCE_REQUEST_OUTCOMES], ["done", "skipped", "expired", "invalid", "bounded", "abandoned", "failed"]);
  assert.deepEqual([...RESOURCE_REQUEST_REASONS], [
    "not_offered", "not_built", "ledger_unavailable", "gone", "stale_fingerprint", "protected", "state_changed", "unacknowledged",
    "owner_live", "expired", "invalid", "item_limit", "time_limit", "audit_unavailable", "lock_lost", "trash_unavailable", "error",
  ]);
  assert.equal(RESOURCE_MEMBER_SKIP_REASONS.length, 42);
  assert.equal(new Set(RESOURCE_MEMBER_SKIP_REASONS).size, 42);
  assert.equal(RESOURCE_MEMBER_SKIP_REASONS[0], "name_changed");
  assert.equal(RESOURCE_MEMBER_SKIP_REASONS.at(-1), "prune_timeout");
  assert.ok(RESOURCE_MEMBER_SKIP_REASONS.includes("git_running"));
});

// The words seorak reclaim says for these codes, moved here so the web says the same; each table holds every code.
test("every code has words, and nothing else does but a dry run's in_flight", () => {
  assert.deepEqual(Object.keys(REQUEST_OUTCOME_WORDS), [...RESOURCE_REQUEST_OUTCOMES, "in_flight"]);
  assert.deepEqual(Object.keys(REQUEST_REASON_WORDS), [...RESOURCE_REQUEST_REASONS]);
  assert.deepEqual(Object.keys(MEMBER_SKIP_WORDS), [...RESOURCE_MEMBER_SKIP_REASONS]);
  for (const table of [REQUEST_OUTCOME_WORDS, REQUEST_REASON_WORDS, MEMBER_SKIP_WORDS]) {
    for (const words of Object.values(table)) {
      assert.match(words, /^[A-Z]/);
      assert.doesNotMatch(words, /[.\s]$|_/);
    }
  }
  assert.equal(REQUEST_OUTCOME_WORDS.skipped, "Skipped");
  assert.equal(REQUEST_REASON_WORDS.time_limit, "The run reached its time bound");
  assert.equal(MEMBER_SKIP_WORDS.git_running, "A git process was running, so the lock was left in place");
});

test("the census copy a run says once is its first sentence, then what to do, which a row's outcome says too", () => {
  assert.equal(GIT_RUNNING_CENSUS, "Git runs often while an agent runs its tests; run this again when none is.");
  assert.equal(GIT_RUNNING_COPY, `A git process was running, so the locks were left in place. ${GIT_RUNNING_CENSUS}`);
});
