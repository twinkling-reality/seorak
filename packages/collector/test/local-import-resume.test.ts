import { appendFileSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendLocalEvent, importLegacyEventLog, openLocalHistory } from "../src/local-store.ts";

vi.mock("node:timers/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:timers/promises")>();
  return { ...real, setTimeout: vi.fn(real.setTimeout) };
});

let dir: string;
let log: string;

function event(id: string, sessionId = "s1"): string {
  return `${JSON.stringify({
    kind: "tool.call",
    eventId: id.padEnd(64, "0"),
    sessionId,
    at: "2026-09-09T12:00:00.000Z",
    toolName: "other",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  })}\n`;
}

function countEvents(): number {
  const database = openLocalHistory(dir);
  try {
    const row = database
      .prepare("SELECT COUNT(*) AS n FROM local_event")
      .get() as { n: number };
    return row.n;
  } finally {
    database.close();
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seorak-import-resume-"));
  log = join(dir, "events.jsonl");
  writeFileSync(join(dir, "events.generation"), "3");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("importLegacyEventLog resume", () => {
  it("imports the log once, then skips it entirely", async () => {
    writeFileSync(log, event("a") + event("b"));
    const first = await importLegacyEventLog(log, dir);
    expect(first.accepted).toBe(2);
    expect(first.skipped).toBe(false);

    const second = await importLegacyEventLog(log, dir);
    expect(second.skipped).toBe(true);
    expect(second.accepted).toBe(0);
    expect(countEvents()).toBe(2);
  });

  it("imports only what was appended since the last run", async () => {
    writeFileSync(log, event("a"));
    expect((await importLegacyEventLog(log, dir)).accepted).toBe(1);
    appendFileSync(log, event("b"));
    const resumed = await importLegacyEventLog(log, dir);
    expect(resumed.accepted).toBe(1);
    expect(countEvents()).toBe(2);
  });

  it("leaves a partial trailing line for the next run rather than losing it", async () => {
    writeFileSync(log, event("a"));
    await importLegacyEventLog(log, dir);
    // A hook mid-append: bytes with no terminating newline yet.
    appendFileSync(log, '{"kind":"tool.call","eventId":"bb');
    const partial = await importLegacyEventLog(log, dir);
    expect(partial.accepted).toBe(0);
    expect(partial.rejected).toBe(0);

    // The rest of that line arrives; now it must be imported, not skipped.
    const rest = event("bb").slice('{"kind":"tool.call","eventId":"bb'.length);
    appendFileSync(log, rest);
    expect((await importLegacyEventLog(log, dir)).accepted).toBe(1);
    expect(countEvents()).toBe(2);
  });

  it("re-reads from zero when the generation changes, because the bytes are new", async () => {
    writeFileSync(log, event("a") + event("b"));
    expect((await importLegacyEventLog(log, dir)).accepted).toBe(2);

    // A compaction renames the log away, writes an empty one and bumps the
    // generation. The replacement here holds DIFFERENT events at offsets the
    // old cursor already covered.
    writeFileSync(join(dir, "events.generation"), "4");
    writeFileSync(log, event("c") + event("d"));
    const after = await importLegacyEventLog(log, dir);
    expect(after.accepted).toBe(2);
    expect(countEvents()).toBe(4);
  });

  it("re-reads from zero when the log is shorter than the recorded offset", async () => {
    writeFileSync(log, event("a") + event("b"));
    expect((await importLegacyEventLog(log, dir)).accepted).toBe(2);
    // Truncated in place without a generation bump: the offset is no longer
    // meaningful, so resuming from it would skip real rows.
    writeFileSync(log, event("c"));
    expect((await importLegacyEventLog(log, dir)).accepted).toBe(1);
  });

  it("counts an unparseable line as rejected and still advances past it", async () => {
    writeFileSync(log, "not json\n" + event("a"));
    const result = await importLegacyEventLog(log, dir);
    expect(result.rejected).toBe(1);
    expect(result.accepted).toBe(1);
    // The bad line must not be re-read forever.
    expect((await importLegacyEventLog(log, dir)).skipped).toBe(true);
  });

  it("reports a missing log as skipped rather than failing", async () => {
    expect(await importLegacyEventLog(join(dir, "absent.jsonl"), dir)).toMatchObject({
      skipped: true,
      accepted: 0,
    });
  });
});

describe("importLegacyEventLog of a long log", () => {
  const LINES = 1_700;
  const ids = Array.from({ length: LINES }, (_, index) => `n${index}x`);
  /** What the history holds of the log now, and the position it would go on from. */
  function progress(): { stored: number; bytes: number } {
    const database = openLocalHistory(dir);
    try {
      return database
        .prepare(
          `SELECT (SELECT COUNT(*) FROM local_event WHERE session_id = 's1') AS stored,
                  COALESCE((SELECT bytes FROM local_import_state), 0) AS bytes`,
        )
        .get() as { stored: number; bytes: number };
    } finally {
      database.close();
    }
  }
  const bytesOf = (lines: number): number => Buffer.byteLength(ids.slice(0, lines).map((id) => event(id)).join(""));
  /** Runs `look` in every turn that the import gives away. */
  async function importWatched(look: () => void, signal?: AbortSignal) {
    let over = false;
    const done = importLegacyEventLog(log, dir, signal);
    void Promise.resolve(done).finally(() => (over = true));
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      if (over) return await done;
      look();
    }
  }

  beforeEach(() => writeFileSync(log, ids.map((id) => event(id)).join("")));

  it("lets another writer in between, and always stores its position with its rows", async () => {
    const seen = new Set<number>();
    const result = await importWatched(() => {
      const { stored, bytes } = progress();
      expect(bytes).toBe(bytesOf(stored));
      if (seen.has(stored)) return;
      seen.add(stored);
      appendLocalEvent({ ...JSON.parse(event(`live${stored}`, "s2")) }, dir);
    });
    expect([...seen]).toEqual([500, 1_000, 1_500]);
    expect(result).toMatchObject({ accepted: LINES, rejected: 0, skipped: false });
    expect(progress()).toEqual({ stored: LINES, bytes: bytesOf(LINES) });
    expect(countEvents()).toBe(LINES + 3);
  });

  it("goes on after the lines it stored when it was stopped, and reads none twice", async () => {
    const stop = new AbortController();
    const first = await importWatched(() => stop.abort(), stop.signal);
    expect(first.accepted).toBe(500);
    expect(progress()).toEqual({ stored: 500, bytes: bytesOf(500) });
    expect((await importLegacyEventLog(log, dir)).accepted).toBe(LINES - 500);
    expect(progress().stored).toBe(LINES);
  });

  it("waits for nobody between two transactions when no hook holds the event log's lock", async () => {
    vi.mocked(delay).mockClear();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      expect((await importLegacyEventLog(log, dir)).accepted).toBe(LINES);
    } finally {
      clock.mockRestore();
    }
    expect(delay).not.toHaveBeenCalled();
  });

  // One that waits for the history without the event log's lock is not seen. SQLite asks again
  // for it after 100 ms at most, and a hook that could not get the lock waits one second.
  it("lets go for longer than 100 ms every half second, for a writer without the lock", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const realDelay = vi.mocked(delay).getMockImplementation()!;
    const letGoAt: number[] = [];
    vi.mocked(delay).mockImplementation(async (ms) => {
      expect(ms).toBeGreaterThan(100);
      letGoAt.push(progress().stored);
    });
    try {
      await importLegacyEventLog(log, dir, undefined, async () => void (now += 300));
    } finally {
      vi.mocked(delay).mockImplementation(realDelay);
      clock.mockRestore();
    }
    expect(letGoAt).toEqual([1_000]);
    expect(progress().stored).toBe(LINES);
  });

  it("stays out while hooks hold the event log's lock one after the other", async () => {
    const lock = join(dir, "events.lock");
    mkdirSync(lock);
    const storedWhileHeld: number[] = [];
    const hooks = (async () => {
      for (let hook = 0; hook < 5; hook += 1) {
        if (hook > 0) {
          // The next hook asks for the lock every 10 ms.
          await delay(8);
          mkdirSync(lock);
        }
        await delay(60);
        storedWhileHeld.push(progress().stored);
        rmdirSync(lock);
      }
    })();
    await importLegacyEventLog(log, dir);
    await hooks;
    expect(storedWhileHeld).toEqual([500, 500, 500, 500, 500]);
    expect(progress().stored).toBe(LINES);
  });

  it("waits only once for a lock that a dead process left", async () => {
    mkdirSync(join(dir, "events.lock"));
    const pauses = new Map<number, { from: number; to: number }>();
    const result = await importWatched(() => {
      const now = performance.now();
      const { stored } = progress();
      pauses.set(stored, { from: pauses.get(stored)?.from ?? now, to: now });
    });
    expect(result.accepted).toBe(LINES);
    // A full wait is 1.5 seconds.
    expect([...pauses.values()].map(({ from, to }) => to - from > 1_000)).toEqual([true, false, false]);
  });

  /** The history as hooks leave it: every line's event is stored, and the position stands where the last start left it. */
  function storedByHooks(but: readonly number[] = []): void {
    writeFileSync(log, "");
    for (const [index, id] of ids.entries()) {
      if (!but.includes(index)) appendLocalEvent(JSON.parse(event(id)), dir);
      appendFileSync(log, event(id));
    }
  }

  it("writes once for lines whose events are all stored, and waits for no hook", async () => {
    storedByHooks();
    const seen = new Set<number>();
    // Hooks that follow each other without a pause.
    const lock = join(dir, "events.lock");
    mkdirSync(lock);
    const hooks = setInterval(() => {
      rmdirSync(lock);
      mkdirSync(lock);
    }, 2);
    const begun = performance.now();
    const result = await importWatched(() => seen.add(progress().bytes));
    clearInterval(hooks);
    expect(performance.now() - begun).toBeLessThan(1_400);
    expect(result).toMatchObject({ accepted: 0, rejected: 0, skipped: false });
    expect([...seen].filter((bytes) => bytes !== bytesOf(LINES))).toEqual([0]);
    expect(progress()).toEqual({ stored: LINES, bytes: bytesOf(LINES) });
    expect(await importLegacyEventLog(log, dir)).toMatchObject({ skipped: true });
  });

  it("stores the few that are missing between stored ones, and counts a line that is no event", async () => {
    storedByHooks([3, 700, 1_699]);
    appendFileSync(log, "not json\n");
    expect(await importLegacyEventLog(log, dir)).toMatchObject({ accepted: 3, rejected: 1 });
    expect(progress()).toEqual({ stored: LINES, bytes: bytesOf(LINES) + 9 });
  });

  it("goes on from before the lines whose events it had not stored when it was stopped", async () => {
    storedByHooks([10, 1_200]);
    const stop = new AbortController();
    let turns = 0;
    await importWatched(() => { if ((turns += 1) === 2) stop.abort(); }, stop.signal);
    const stopped = progress();
    expect(stopped.bytes).toBeLessThan(bytesOf(LINES));
    expect(stopped.stored === LINES - 2 ? stopped.bytes <= bytesOf(10) : stopped.bytes >= bytesOf(11)).toBe(true);
    await importLegacyEventLog(log, dir);
    expect(progress()).toEqual({ stored: LINES, bytes: bytesOf(LINES) });
  });

  it("never stands after a line whose event is missing, and counts a repeated or bad line once", async () => {
    // Fewer than one transaction holds in each 500 lines, and more than it holds in two of them.
    const gaps = ids.map((_, index) => index).filter((index) => index % 500 >= 100 && index % 500 < 400);
    storedByHooks(gaps);
    const text = `not json\n${ids.map((id) => event(id)).join("")}${event(ids[1_650]!)}nor this\n`;
    writeFileSync(log, text);
    const positions = new Set<number>();
    const result = await importWatched(() => {
      const { bytes } = progress();
      if (positions.has(bytes)) return;
      positions.add(bytes);
      const database = openLocalHistory(dir);
      try {
        const stored = new Set(database.prepare("SELECT event_id AS id FROM local_event").all().map((row) => (row as { id: string }).id));
        const before = text.slice(0, bytes).split("\n").filter((line) => line.startsWith("{"));
        expect(before.filter((line) => !stored.has((JSON.parse(line) as { eventId: string }).eventId))).toEqual([]);
      } finally {
        database.close();
      }
    });
    // It was looked at between two transactions too.
    expect([...positions].some((bytes) => bytes > 0 && bytes < Buffer.byteLength(text))).toBe(true);
    expect(result).toMatchObject({ accepted: gaps.length, rejected: 2 });
    const database = openLocalHistory(dir);
    try {
      expect(database.prepare("SELECT accepted, rejected, bytes FROM local_import_state").get())
        .toEqual({ accepted: gaps.length, rejected: 2, bytes: Buffer.byteLength(text) });
      expect(database.prepare("SELECT tool_call_count AS calls FROM local_session WHERE session_id = 's1'").get())
        .toEqual({ calls: LINES });
    } finally {
      database.close();
    }
  });

  it("tells how far it is only between two transactions, with the event log free and that part stored", async () => {
    writeFileSync(log, ids.map((id) => event(id)).join(""));
    const heard: number[] = [];
    const tell = async (read: number, size: number): Promise<void> => {
      heard.push(read);
      expect(size).toBe(bytesOf(LINES));
      expect(progress().bytes).toBe(read);
      // Another connection can write, so no transaction is open.
      const database = openLocalHistory(dir);
      try {
        database.exec("BEGIN IMMEDIATE; COMMIT");
      } finally {
        database.close();
      }
    };
    await importLegacyEventLog(log, dir, undefined, tell);
    expect(heard).toEqual([bytesOf(500), bytesOf(1_000), bytesOf(1_500)]);
    appendFileSync(log, event("one-more"));
    await importLegacyEventLog(log, dir, undefined, tell);
    expect(heard).toHaveLength(3);
  });
});
