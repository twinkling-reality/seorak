import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { SessionEvent } from "@seorak/types";
import {
  localSpendToday,
  localSpendTodayByProject,
} from "../src/local-intervention/store-reads.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { call, newId, oldId, snapshot, start, unreadId } from "./support/usage-events.ts";

const REPO = "a".repeat(64);
const OTHER_REPO = "b".repeat(64);
const MILLION = 1_000_000;
const MILLION_USD = 5;
const TODAY = "2026-08-02T00:00:00.000Z";
const NOW = "2026-08-02T12:00:00.000Z";
const yesterday = (hour: number): string => new Date(Date.UTC(2026, 7, 1, hour)).toISOString();
const today = (hour: number): string => new Date(Date.UTC(2026, 7, 2, hour)).toISOString();

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function spend(...events: SessionEvent[]) {
  const directory = mkdtempSync(join(tmpdir(), "seorak-spend-today-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  const database = openLocalHistory(directory);
  try {
    const byProject = localSpendTodayByProject(database, TODAY, NOW);
    expect(localSpendToday(database, TODAY, NOW)).toBe(byProject.totalUsd);
    return {
      totalUsd: byProject.totalUsd,
      projects: byProject.projects.map(({ repoId, costUsd }) => [repoId, costUsd]),
    };
  } finally {
    database.close();
  }
}

it("counts of a session that began yesterday only what it used today", () => {
  expect(
    spend(
      start("s", yesterday(20), REPO),
      call("s", newId(1), yesterday(21), 10 * MILLION),
      call("s", newId(2), today(1), MILLION),
      start("t", today(2), OTHER_REPO),
      call("t", newId(3), today(3), 2 * MILLION),
    ),
  ).toEqual({
    totalUsd: 3 * MILLION_USD,
    projects: [
      [REPO, MILLION_USD],
      [OTHER_REPO, 2 * MILLION_USD],
    ],
  });
});

it("lists no project's share beside a call of today whose usage could not be read", () => {
  const unreadAt = (when: string) =>
    spend(
      start("s", yesterday(20), REPO),
      call("s", unreadId(1), when, 0, { models: undefined }),
      call("s", newId(2), today(3), MILLION),
    );
  expect(unreadAt(yesterday(21))).toEqual({ totalUsd: MILLION_USD, projects: [[REPO, MILLION_USD]] });
  expect(unreadAt(today(2))).toEqual({ totalUsd: MILLION_USD, projects: [] });
});

it("counts a call that was made this very moment", () => {
  const events = [
    start("s", yesterday(20), REPO),
    call("s", newId(1), today(1), MILLION),
    call("s", newId(2), NOW, MILLION),
  ];
  expect(spend(...events).totalUsd).toBe(2 * MILLION_USD);
});

it("counts of a running total only what it grew by today", () => {
  expect(
    spend(
      start("s", yesterday(20), REPO, "codex"),
      snapshot("s", oldId(1), yesterday(21), 10 * MILLION),
      call("s", oldId(2), today(1), 0, { models: undefined }),
      snapshot("s", oldId(3), today(2), 12 * MILLION),
    ),
  ).toEqual({ totalUsd: 2 * MILLION_USD, projects: [[REPO, 2 * MILLION_USD]] });
});

it("counts a talk that goes on after midnight without a tool call", () => {
  const talk = [
    start("s", yesterday(20), REPO, "codex"),
    call("s", oldId(1), yesterday(21), 0, { models: undefined }),
    snapshot("s", oldId(2), yesterday(22), 10 * MILLION),
  ];
  expect(spend(...talk).totalUsd).toBeNull();
  expect(
    spend(
      ...talk,
      snapshot("s", oldId(3), today(1), 12 * MILLION),
      start("t", today(2), OTHER_REPO),
      call("t", newId(4), today(3), MILLION),
    ),
  ).toEqual({
    totalUsd: 3 * MILLION_USD,
    projects: [
      [REPO, 2 * MILLION_USD],
      [OTHER_REPO, MILLION_USD],
    ],
  });
});

it("does not call it $0 when only usage that is left out was used today", () => {
  expect(spend(start("s", today(1), REPO), call("s", oldId(1), today(2), MILLION))).toEqual({
    totalUsd: null,
    projects: [],
  });
});

it("lists the projects of today when only usage of yesterday is left out", () => {
  expect(
    spend(
      start("s", yesterday(20), REPO),
      call("s", oldId(1), yesterday(21), 10 * MILLION),
      call("s", newId(2), today(1), MILLION),
    ),
  ).toEqual({ totalUsd: MILLION_USD, projects: [[REPO, MILLION_USD]] });
});

it("counts a session once whose calls carry the usage that its running total holds too", () => {
  expect(
    spend(
      start("s", yesterday(20), REPO, "codex"),
      snapshot("s", oldId(1), yesterday(21), 10 * MILLION),
      call("s", oldId(2), today(1), MILLION),
      snapshot("s", oldId(3), today(2), 12 * MILLION),
    ),
  ).toEqual({ totalUsd: 2 * MILLION_USD, projects: [[REPO, 2 * MILLION_USD]] });
});
