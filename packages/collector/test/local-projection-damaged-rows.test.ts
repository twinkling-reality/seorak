/**
 * A stored row that is valid JSON and no valid event. The history keeps such a row for
 * good, so a fold that throws on one shows no board at all until the row has left the
 * window. It is left out instead, as every other row that does not parse.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildLocalDeveloperModel, buildLocalOverview } from "../src/local-projection.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { FIXTURE_NOW, localHistoryFixture, machineFixture } from "./support/local-history-fixture.ts";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-damaged-"));
  appendLocalEvents([...localHistoryFixture(), ...machineFixture()], directory, FIXTURE_NOW);
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

const history = <T>(use: (database: ReturnType<typeof openLocalHistory>) => T): T => {
  const database = openLocalHistory(directory);
  try {
    return use(database);
  } finally {
    database.close();
  }
};

const board = () => ({
  overview: buildLocalOverview({ directory, nowMs: FIXTURE_NOW, rangeDays: 7 }),
  model: buildLocalDeveloperModel({ directory, nowMs: FIXTURE_NOW, rangeDays: 7, repoId: null }),
});

/** The newest row of a kind that has the field, which the current window holds. */
function newest(kind: string, field: string): string {
  return history((database) => (database
    .prepare(
      `SELECT event_id FROM local_event
        WHERE kind = ? AND json_type(payload_json, ?) IS NOT NULL ORDER BY at DESC LIMIT 1`,
    )
    .get(kind, `$.${field}`) as { event_id: string }).event_id);
}

const COUNTS = '"inputTokens":1,"outputTokens":1,"cacheReadTokens":0,"cacheWriteTokens":0';

it.each([
  ["tool.call", "models", "null"],
  ["tool.call", "models", '"x"'],
  ["tool.call", "models", "[null]"],
  ["tool.call", "models", `[{${COUNTS}}]`],
  ["tool.call", "models", `[{"model":7,${COUNTS}}]`],
  ["tool.call", "models", '[{"model":"claude-opus-4-5","inputTokens":"9"}]'],
  ["tool.call", "models", `[{"model":"claude-opus-4-5",${COUNTS},"cacheWrite1hTokens":"9"}]`],
  ["session.tokens", "models", "[null]"],
  ["session.tokens", "models", `[{${COUNTS}}]`],
  ["machine.load", "bucket", "null"],
  ["machine.load", "hardware", "null"],
  ["machine.load", "byProject", "null"],
  ["machine.load", "byAgent", "[null]"],
  ["machine.load", "saturationWindows", '"x"'],
])("leaves out a %s whose %s is %s", (kind, field, damage) => {
  const eventId = newest(kind, field);
  history((database) => database
    .prepare("UPDATE local_event SET payload_json = json_set(payload_json, ?, json(?)) WHERE event_id = ?")
    .run(`$.${field}`, damage, eventId));
  const damaged = board();
  // As if its payload said nothing at all.
  history((database) => database
    .prepare("UPDATE local_event SET payload_json = '{}' WHERE event_id = ?").run(eventId));
  expect(damaged).toEqual(board());
});
