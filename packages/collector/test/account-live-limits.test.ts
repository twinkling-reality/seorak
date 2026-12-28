/**
 * account-live-limits.test.ts: the usage limits that the accounts page and the quota
 * notifications show are those of the preflight, from the same rows by the same rules.
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRIVATE_USAGE_LIMIT_ROW_BUDGET } from "@seorak/types";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildLocalAccountsSnapshot, readLiveAccountQuotaWindowsIn } from "../src/accounts-snapshot.ts";
import { openLocalHistory } from "../src/local-store.ts";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const ACCOUNT = `acct_${"c".repeat(32)}`;
const OTHER = `acct_${"d".repeat(32)}`;

let directory: string;
let history: DatabaseSync;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-account-limits-"));
  history = openLocalHistory(directory);
});

afterEach(() => {
  history.close();
  rmSync(directory, { recursive: true, force: true });
});

/** A weekly reading, stored with `at` as it is spelled here. */
function reading(eventId: string, at: string, accountRef: string, usedPercent: number): void {
  history
    .prepare("INSERT INTO local_event (event_id, session_id, kind, at, payload_json, captured_at) VALUES (?, 's', 'agent.quota', ?, ?, ?)")
    .run(
      eventId,
      at,
      JSON.stringify({
        kind: "agent.quota",
        eventId,
        tool: "codex",
        accountRef,
        windows: [{ windowMinutes: 10_080, usedPercent, resetsAt: "2026-12-24T00:00:00.000Z" }],
      }),
      at,
    );
}

/** What the notifications read, and what the accounts page shows. */
function shown(): { notified: unknown; page: unknown } {
  return {
    notified: readLiveAccountQuotaWindowsIn(history, NOW).map((row) => [row.accountRef, row.usedPercent]),
    page: buildLocalAccountsSnapshot({ directory, homeDir: directory, now: new Date(NOW) })
      .unidentifiedWindows.map(({ reading: { usedPercent, observedAt } }) => [usedPercent, observedAt]),
  };
}

it("shows the newest reading by its instant, 89 %, where the text of an older build's times gave 18.9 %", () => {
  reading("newest", "2026-12-20T00:37:18Z", ACCOUNT, 89);
  reading("older", "2026-12-20T00:50:49.000+01:00", ACCOUNT, 18.94);
  expect(shown()).toEqual({
    notified: [[ACCOUNT, 89]],
    page: [[89, "2026-12-20T00:37:18Z"]],
  });
});

it("leaves out a limit that an unread row can tie with, where it showed 90 % or 20 % by the order of the rows", () => {
  history.exec("BEGIN");
  for (let n = 1; n < PRIVATE_USAGE_LIMIT_ROW_BUDGET; n++) {
    reading(`busy-${n}`, new Date(NOW - n * 10_000).toISOString(), OTHER, 50);
  }
  const edge = "2026-12-19T12:00:00.000Z";
  reading("edge-1", edge, ACCOUNT, 20);
  history.exec("COMMIT");
  expect(shown().notified).toEqual([[ACCOUNT, 20], [OTHER, 50]]);
  reading("edge-2", edge, ACCOUNT, 90);
  expect(shown()).toMatchObject({ notified: [[OTHER, 50]], page: [[50, expect.any(String)]] });
});

it("rounds what it shows to a tenth", () => {
  reading("one", "2026-12-20T11:58:00.000Z", ACCOUNT, 33.349);
  expect(readLiveAccountQuotaWindowsIn(history, NOW)).toMatchObject([
    { usedPercent: 33.3, remainingUpperBoundPercent: 66.7, window: "weekly", freshness: "fresh" },
  ]);
});
