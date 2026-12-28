/**
 * The session list and a single session answer for one instant. Hooks keep storing events
 * while they read, and an event that lands between two reads belongs to all of the answer
 * or to none of it.
 */
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { SessionEvent } from "@seorak/types";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/** Runs before the read with the number `turn`, and counts the reads. */
const reading = vi.hoisted(() => ({ count: 0, turn: -1, between: (): void => {} }));

vi.mock(import("../src/local-store.ts"), async (importOriginal) => {
  const real = await importOriginal();
  const bound = (target: object, key: PropertyKey): unknown => {
    const value: unknown = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const watched = (database: DatabaseSync): DatabaseSync =>
    new Proxy(database, {
      get: (target, key) =>
        key !== "prepare"
          ? bound(target, key)
          : (sql: string) =>
              new Proxy(target.prepare(sql), {
                get: (statement, name) => {
                  const member = bound(statement, name);
                  if (name !== "all" && name !== "get" && name !== "iterate") return member;
                  return (...args: unknown[]) => {
                    if (reading.count++ === reading.turn) reading.between();
                    return (member as (...given: unknown[]) => unknown)(...args);
                  };
                },
              }),
    });
  return { ...real, openLocalHistory: (directory) => watched(real.openLocalHistory(directory)) };
});

const { buildLocalSessionPage, buildLocalSessionSummary } = await import("../src/local-projection/live.ts");
const { appendLocalEvents } = await import("../src/local-store/events.ts");

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const REPO = "a".repeat(64);
const event = (kind: string, minutesAgo: number, fields: object = {}): SessionEvent =>
  ({
    kind,
    eventId: `${kind}-${minutesAgo}`,
    sessionId: "works",
    at: new Date(NOW - minutesAgo * 60_000).toISOString(),
    ...fields,
  }) as SessionEvent;
const call = (toolName: string, minutesAgo: number): SessionEvent =>
  event("tool.call", minutesAgo, {
    toolName,
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.5,
  });

const root = mkdtempSync(join(tmpdir(), "seorak-session-snapshot-"));
const template = join(root, "template");
/** What a hook stores meanwhile: a call, and by it the account of the session. */
const store = (directory: string) =>
  appendLocalEvents([call("Bash", 1)], directory, NOW, "acct_0123456789abcdef0123456789abcdef");

beforeAll(() => {
  const start = { repoId: REPO, repoLabel: "alpha", agent: "claude-code", agentVersion: "1.0.0" };
  appendLocalEvents([event("session.start", 20, start), call("Read", 10)], template, NOW);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe.each([
  ["the session list", (directory: string) => buildLocalSessionPage({ directory, nowMs: NOW })],
  ["a single session", (directory: string) => buildLocalSessionSummary("works", { directory, nowMs: NOW })],
])("%s", (_name, read) => {
  let copies = 0;
  const copy = (): string => {
    const directory = join(root, `${_name}-${copies++}`);
    cpSync(template, directory, { recursive: true });
    return directory;
  };

  it("is that of before an event or of after it, whichever read the event comes in front of", () => {
    Object.assign(reading, { count: 0, turn: -1 });
    const before = read(copy());
    const reads = reading.count;
    const written = copy();
    store(written);
    const after = read(written);
    expect(after).not.toEqual(before);
    expect(reads).toBeGreaterThan(2);

    for (let turn = 0; turn < reads; turn++) {
      const directory = copy();
      Object.assign(reading, { count: 0, turn, between: () => store(directory) });
      expect([before, after], `before read ${turn}`).toContainEqual(read(directory));
    }
  });
});
