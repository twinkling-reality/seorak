import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { buildLocalDeveloperModel } from "../src/local-projection.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { call, newId, oldId, snapshot, start } from "./support/usage-events.ts";

const NOW = Date.parse("2026-08-02T12:00:00.000Z");
const REPO = "a".repeat(64);
const OTHER_REPO = "b".repeat(64);
const at = (minute: number): string => new Date(NOW - 3_600_000 + minute * 60_000).toISOString();

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function portrait(events: SessionEvent[], repoId: string | null = null) {
  const directory = mkdtempSync(join(tmpdir(), "seorak-usage-portrait-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  return buildLocalDeveloperModel({ directory, nowMs: NOW, rangeDays: 7, repoId });
}

const mixed = [
  start("s", at(0), REPO),
  call("s", oldId(1), at(1), 1_000, { fileLanguage: "rust", errored: true }),
  call("s", newId(2), at(2), 10, { fileLanguage: "rust", errored: false }),
  start("clean", at(0), OTHER_REPO),
  call("clean", newId(3), at(3), 10),
];

it("counts the calls, the tokens and the cost of a model over the same calls", () => {
  const model = portrait(mixed);
  expect(model.tools.byModel).toMatchObject([{ calls: 2, tokensTotal: 20 }]);
  expect(model.usageCountedSince).toEqual([{ agent: "claude-code", since: at(1), sessions: 1 }]);
});

it("does not call it $0 when the only call that counts brought nothing new", () => {
  const { tools } = portrait([
    start("s", at(0), REPO),
    call("s", oldId(1), at(1), 1_000),
    call("s", newId(2), at(2), 0),
  ]);
  expect(tools.byModel).toMatchObject([{ calls: 1, tokensTotal: 0, costUsd: null }]);
});

it("keeps an old call in the tools, the languages and the errors", () => {
  const model = portrait(mixed);
  expect(model.tools.byTool).toMatchObject([{ tool: "Edit", calls: 3 }]);
  expect(model.identity!.fileLanguageMix).toEqual([{ language: "rust", calls: 2 }]);
  expect(model.tools.callStats).toMatchObject({ erroredCalls: 1, callsWithResult: 2 });
});

it("tells the portrait of one repository nothing about another one", () => {
  expect(portrait(mixed, OTHER_REPO)).not.toHaveProperty("usageCountedSince");
  expect(portrait(mixed, REPO).usageCountedSince).toHaveLength(1);
});

it("answers as before when nothing old is stored", () => {
  const events = [start("s", at(0), REPO), call("s", newId(1), at(1), 10)];
  const plain = events.map((event, index) => ({ ...event, eventId: `plain-${index}` }));
  expect(portrait(events)).toEqual(portrait(plain));
  expect(portrait(events)).not.toHaveProperty("usageCountedSince");
});

it("does not count in the focus a session that only started again in the window", () => {
  const day = 24 * 60;
  const { focus } = portrait([
    start("then", at(-9 * day), OTHER_REPO, "codex"),
    snapshot("then", newId(1), at(-8 * day), 10),
    start("then", at(-5 * day), OTHER_REPO, "codex", { eventId: "again" }),
    start("now", at(0), REPO),
    call("now", newId(2), at(1), 10),
  ]);
  expect(focus.projectFocus.map((row) => [row.repoId, row.sessions])).toEqual([[REPO, 1]]);
});
