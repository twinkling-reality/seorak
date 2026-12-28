import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { SessionTokensEvent } from "@seorak/types";
import { RunningTotal } from "../src/local-projection/running-total.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { usageReading } from "../src/usage-counting.ts";
import { newId, oldHashedId, oldId, snapshot, start } from "./support/usage-events.ts";

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

const at = (minute: number): string => new Date(Date.UTC(2026, 7, 2, 10, minute)).toISOString();

/** What each snapshot adds, and whether usage up to it is missing. */
function steps(agent: string, ...snapshots: SessionTokensEvent[]): Array<[number, boolean]> {
  const directory = mkdtempSync(join(tmpdir(), "seorak-running-total-"));
  directories.push(directory);
  appendLocalEvents([start("s", at(0), "a".repeat(64), agent), ...snapshots], directory);
  const database = openLocalHistory(directory);
  try {
    const usage = usageReading(database);
    const total = new RunningTotal();
    return snapshots.map((event) => {
      const { growth, leftOut } = total.advance(usage.read(event), usage);
      return [growth.reduce((sum, { tokens }) => sum + tokens.input, 0), leftOut];
    });
  } finally {
    database.close();
  }
}

it("starts again at the first right snapshot after wrong ones", () => {
  expect(
    steps(
      "gemini-cli",
      snapshot("s", oldId(1), at(1), 500),
      snapshot("s", newId(2), at(2), 300),
      snapshot("s", newId(3), at(3), 340),
    ),
  ).toEqual([
    [0, true],
    [0, true],
    [40, false],
  ]);
});

it("does not read a wrong snapshot between two right ones as a total of 0", () => {
  expect(
    steps(
      "gemini-cli",
      snapshot("s", newId(1), at(1), 100),
      snapshot("s", oldId(2), at(2), 900),
      snapshot("s", newId(3), at(3), 300),
      snapshot("s", newId(4), at(4), 310),
    ),
  ).toEqual([
    [100, false],
    [0, true],
    [0, true],
    [10, false],
  ]);
});

it("passes over an old snapshot of OpenCode that a marked one stands for", () => {
  expect(
    steps(
      "opencode",
      snapshot("s", oldHashedId(1), at(1), 500),
      snapshot("s", `u2-${oldHashedId(1)}`, at(1), 100),
      snapshot("s", oldHashedId(2), at(2), 800),
      snapshot("s", `u2-${oldHashedId(2)}`, at(2), 160),
    ),
  ).toEqual([
    [0, false],
    [100, false],
    [0, false],
    [60, false],
  ]);
});

it("does not start again at an old snapshot of OpenCode that a marked one stands for", () => {
  expect(
    steps(
      "opencode",
      snapshot("s", oldHashedId(1), at(1), 500),
      snapshot("s", oldHashedId(2), at(2), 800),
      snapshot("s", `u2-${oldHashedId(2)}`, at(2), 160),
      snapshot("s", newId(3), at(3), 200),
    ),
  ).toEqual([
    [0, true],
    [0, false],
    [0, true],
    [40, false],
  ]);
});

it("counts a model that the total started again without from nothing", () => {
  expect(
    steps(
      "gemini-cli",
      snapshot("s", newId(1), at(1), 100, "one"),
      snapshot("s", oldId(2), at(2), 900, "one"),
      snapshot("s", newId(3), at(3), 300, "other"),
      snapshot("s", newId(4), at(4), 120, "one"),
    ),
  ).toEqual([
    [100, false],
    [0, true],
    [0, true],
    [120, false],
  ]);
});

it("reads Codex and Antigravity as before, whatever their ids look like", () => {
  for (const agent of ["codex", "antigravity"]) {
    expect(
      steps(agent, snapshot("s", oldId(1), at(1), 100), snapshot("s", oldHashedId(2), at(2), 130)),
    ).toEqual([
      [100, false],
      [30, false],
    ]);
  }
});
