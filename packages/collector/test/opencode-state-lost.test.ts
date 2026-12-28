/**
 * opencode-state-lost.test.ts: opencode-tail.json is damaged or gone. The daemon then begins
 * anew, and must neither store a row twice nor give up a session that it captured before.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openLocalHistory } from "../src/local-store.ts";
import { pollOpenCodeOnce } from "../src/opencode-tailer.ts";

/** The files that a power cut empties: no flush has taken their content to the disk. */
const unflushed = vi.hoisted(() => new Set<string>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeFileSync: (path: string, text: string, options?: { flush?: boolean }) => {
      actual.writeFileSync(path, text, options as object);
      if (options?.flush !== true) unflushed.add(path);
    },
    renameSync: (from: string, to: string) => {
      actual.renameSync(from, to);
      if (unflushed.delete(from)) unflushed.add(to);
    },
  };
});

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-01T12:00:00.000Z");
let root: string;
let path: string;
let opencode: DatabaseSync;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seorak-opencode-lost-"));
  path = join(root, "opencode-tail.json");
  vi.stubEnv("SEORAK_DIR", root);
  // Not `dbPath`, with which every session counts as live.
  vi.stubEnv("SEORAK_OPENCODE_DB", join(root, "opencode.db"));
  opencode = new DatabaseSync(join(root, "opencode.db"));
  opencode.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, version TEXT, parent_id TEXT,
      fork_session_id TEXT, time_created INTEGER, time_updated INTEGER, time_idle INTEGER, idle_outcome TEXT);
    CREATE TABLE session_message (session_id TEXT, seq INTEGER, type TEXT, data TEXT,
      time_created INTEGER, PRIMARY KEY (session_id, seq));
  `);
  unflushed.clear();
});

afterEach(() => {
  opencode.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function startSession(id: string, at: number): void {
  opencode
    .prepare("INSERT INTO session_v2 VALUES (?, ?, '2.1.0', NULL, NULL, ?, ?, NULL, NULL)")
    .run(id, root, at, at);
}

/** A finished reply that ran one command. */
function reply(id: string, seq: number, at: number): void {
  const data = {
    modelID: "anthropic/claude-sonnet-4-5",
    time: { completed: at },
    tokens: { input: 100, output: 10, cache: { read: 0, write: 0 } },
    content: [{ type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls" } } }],
  };
  opencode.prepare("INSERT INTO session_message VALUES (?, ?, 'assistant', ?, ?)").run(id, seq, JSON.stringify(data), at);
  opencode.prepare("UPDATE session_v2 SET time_updated = ? WHERE id = ?").run(at, id);
}

const poll = (nowMs: number) => pollOpenCodeOnce({ collectorDirectory: root, nowMs });

function stored(kind: string, session: string): number {
  const history = openLocalHistory(root);
  try {
    const row = history
      .prepare("SELECT COUNT(*) AS n FROM local_event WHERE kind = ? AND session_id = ?")
      .get(kind, session) as { n: number };
    return row.n;
  } finally {
    history.close();
  }
}

const loseState = {
  "is damaged": () => writeFileSync(path, '{"version":1,"sess'),
  "is gone": () => rmSync(path),
};

it.each(Object.entries(loseState))("reads on in a captured session when the state %s", async (_, lose) => {
  startSession("never_captured", T0 - 120 * MINUTE);
  reply("never_captured", 1, T0 - 120 * MINUTE);
  await poll(T0);
  startSession("captured", T0);
  reply("captured", 1, T0);
  await poll(T0 + MINUTE);
  await poll(T0 + 60 * MINUTE);
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  lose();
  // Nothing new was written, so nothing is read again.
  expect(await poll(T0 + 300 * MINUTE)).toBe(0);
  expect(await poll(T0 + 300.5 * MINUTE)).toBe(0);
  expect(warned.mock.calls.flat().join()).toContain("opencode tail: state reset");
  reply("captured", 2, T0 + 301 * MINUTE);
  await poll(T0 + 302 * MINUTE);

  expect(stored("tool.call", "captured")).toBe(2);
  expect(stored("session.start", "captured")).toBe(1);
  expect(stored("session.integrity", "captured")).toBe(1);
  expect(stored("tool.call", "never_captured")).toBe(0);
});

it("reads a session to its end after the loss that went on while the daemon stood still", async () => {
  startSession("captured", T0);
  reply("captured", 1, T0);
  await poll(T0 + MINUTE);
  reply("captured", 2, T0 + 10 * MINUTE);
  rmSync(path);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await poll(T0 + 300 * MINUTE);
  await poll(T0 + 301 * MINUTE);
  expect(stored("tool.call", "captured")).toBe(2);
  expect(stored("session.integrity", "captured")).toBe(1);
});

it("keeps the state through a power cut", async () => {
  startSession("captured", T0);
  reply("captured", 1, T0);
  await poll(T0 + MINUTE);
  for (const file of unflushed) if (existsSync(file)) truncateSync(file);
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ sessions: { captured: { lastSeq: 1 } } });
});

it("stores no row twice when the salt of the event ids is lost too", async () => {
  startSession("captured", T0);
  reply("captured", 1, T0);
  await poll(T0 + MINUTE);
  await poll(T0 + 60 * MINUTE);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  rmSync(path);
  // The salt is kept in memory, so the loss shows in a daemon that starts anew.
  rmSync(join(root, "repo-salt"));
  vi.resetModules();
  const restarted = await import("../src/opencode-tailer.ts");
  const pollAnew = (nowMs: number) => restarted.pollOpenCodeOnce({ collectorDirectory: root, nowMs });
  await pollAnew(T0 + 300 * MINUTE);
  reply("captured", 2, T0 + 301 * MINUTE);
  await pollAnew(T0 + 302 * MINUTE);
  expect(stored("tool.call", "captured")).toBe(1);
  expect(stored("session.start", "captured")).toBe(1);
});
