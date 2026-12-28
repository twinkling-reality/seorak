/** open-work-queries.test.ts: how the store finds the receipts and the starts of a long session. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openLocalHistory } from "../src/local-store/schema.ts";
import { openWorkOf } from "../src/open-work.ts";

it("finds the receipts and the starts of a session by a seek, not among all its calls", () => {
  const directory = mkdtempSync(join(tmpdir(), "seorak-open-work-"));
  const database = openLocalHistory(directory);
  try {
    const prepared = vi.spyOn(database, "prepare");
    openWorkOf(database, "session-1", "repo-1");
    const planOf = (kind: string) => {
      const sql = prepared.mock.calls.map(([text]) => text).find((text) => text.includes(`kind = '${kind}'`) && text.includes("payload_json"));
      return database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("session-1").map((step) => (step as { detail: string }).detail)[0];
    };
    expect(planOf("session.integrity")).toBe(
      "SEARCH local_event USING INDEX idx_local_event_session_kind_at (session_id=? AND kind=?)",
    );
    expect(planOf("session.start")).toBe(
      "SEARCH local_event USING INDEX idx_local_event_session_start_seq (session_id=?)",
    );
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
