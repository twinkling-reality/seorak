/**
 * log-reader.test.ts — the daemon's offset / crash-recovery semantics.
 *
 * Exercises the durable read position over the active event-log generation
 * (no daemon boot): full read + offset advance, resume-after-ship (the offset
 * gates re-reads), partial-last-line safety (a half-written append is re-read
 * intact), atomic offset write, corrupt offset fallback, and the shrunken-log
 * (truncated/recreated) re-read from the top.
 *
 * fs-sandboxed: SEORAK_DIR points at a fresh temp dir per test so the log +
 * offset files never collide.
 */
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBatchSchema } from "@seorak/types/event-validation";
import { appendEvent } from "../src/append.ts";
import { acknowledgeLocalEventMirror } from "../src/compact-sync.ts";
import { readCurrentEventRejections } from "../src/event-rejections.ts";
import { drainEventQueue } from "../src/ingest-queue.ts";
import { resetLedgerCache, syncLedger } from "../src/ledger.ts";
import {
  readEventsFrom,
  readNextEventChunk,
  readOffset,
  writeOffset,
} from "../src/log-reader.ts";
import { eventsLogPath, ledgerPath, offsetPath } from "../src/paths.ts";

let dir: string;
let savedDir: string | undefined;

beforeEach(() => {
  savedDir = process.env.SEORAK_DIR;
  dir = mkdtempSync(join(tmpdir(), "seorak-log-"));
  process.env.SEORAK_DIR = dir;
});

afterEach(() => {
  if (savedDir === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = savedDir;
  rmSync(dir, { recursive: true, force: true });
});

/** Append a complete JSONL event line (with the terminating newline). */
function appendLine(obj: unknown): void {
  appendFileSync(eventsLogPath(), JSON.stringify(obj) + "\n", "utf8");
}

function prompt(eventId: string): Record<string, string> {
  return {
    kind: "session.prompt",
    eventId,
    sessionId: "s1",
    at: "2026-07-27T12:00:00.000Z",
  };
}

const readChunk = () =>
  readNextEventChunk({
    collectorVersion: "0.0.0",
    deviceId: "device-1",
  });

describe("current event chunk reader — offset + crash recovery", () => {
  it("reads all complete events and advances the offset past them", async () => {
    appendLine(prompt("e1"));
    appendLine(prompt("e2"));

    const { batch, nextOffset } = await readChunk();
    expect(batch.events).toHaveLength(2);
    expect(batch.events.map((event) => event.eventId)).toEqual(["e1", "e2"]);
    expect(nextOffset).toBeGreaterThan(0);
  });

  it("does not re-read events once the offset is persisted; resumes from new ones", async () => {
    appendLine(prompt("e1"));
    const first = await readChunk();
    await writeOffset(first.nextOffset); // simulate a successful ship + ack

    // Nothing new yet → empty, offset unchanged (no double-ship).
    const stable = await readChunk();
    expect(stable.batch.events).toHaveLength(0);
    expect(stable.nextOffset).toBe(first.nextOffset);

    // A new event after the offset is the only thing returned.
    appendLine(prompt("e2"));
    const resumed = await readChunk();
    expect(resumed.batch.events.map((event) => event.eventId)).toEqual(["e2"]);
  });

  it("sends a machine row of a replaced device id in a batch of that device, and goes on", async () => {
    const load = (eventId: string, deviceId: string) => ({
      kind: "machine.load",
      eventId,
      sessionId: `machine:${deviceId}`,
      at: "2026-07-27T12:00:00.000Z",
      deviceId,
      bucket: "2026-07-27T12:00:00.000Z",
      hardware: { chip: null, physicalCores: null, logicalCores: 4, memoryBytes: 16e9, platform: "linux", arch: "x64" },
      latestLoad1m: 1,
      latestSwapUsedBytes: 0,
      observedSeconds: 60,
      saturatedSeconds: 0,
      peakLoad1m: 1,
      peakAt: "2026-07-27T12:00:00.000Z",
      peakSwapBytes: 0,
      unattributedCoreSeconds: 0,
      byProject: [],
      byAgent: [],
      saturationWindows: [],
    });
    for (const line of [prompt("e1"), load("old", "device-0"), prompt("e2"), load("new", "device-1")]) {
      appendLine(line);
    }
    const sent: Array<[string, string[]]> = [];
    for (;;) {
      const { batch, nextOffset, rejected } = await readChunk();
      expect(rejected).toBe(0);
      if (batch.events.length === 0) break;
      expect(EventBatchSchema.safeParse(batch).success).toBe(true);
      sent.push([batch.deviceId, batch.events.map((event) => event.eventId)]);
      await writeOffset(nextOffset);
    }
    expect(sent).toEqual([
      ["device-1", ["e1"]],
      ["device-0", ["old", "e2"]],
      ["device-1", ["new"]],
    ]);
  });

  it("leaves a partial trailing line unconsumed, then re-reads it intact once completed", async () => {
    appendLine(prompt("e1"));
    // A crash mid-append: a JSON fragment with NO terminating newline.
    appendFileSync(eventsLogPath(), '{"kind":"session.prompt","eventId":"e2"', "utf8");

    const partial = await readChunk();
    // Only the one complete line is consumed; the fragment is not counted.
    expect(partial.batch.events.map((event) => event.eventId)).toEqual(["e1"]);
    await writeOffset(partial.nextOffset);

    // The hook finishes writing the line (the rest + newline).
    appendFileSync(
      eventsLogPath(),
      ',"sessionId":"s1","at":"2026-07-27T12:00:00.000Z"}\n',
      "utf8",
    );
    const completed = await readChunk();
    expect(completed.batch.events.map((event) => event.eventId)).toEqual(["e2"]);
  });

  it("writes the offset atomically (round-trips, no .tmp left behind)", async () => {
    await writeOffset(4096);
    expect(await readOffset()).toBe(4096);
    // The temp file used for the atomic rename must not linger.
    expect(existsSync(`${offsetPath()}.tmp`)).toBe(false);
    const leftovers = readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("falls back to 0 on a corrupt/negative offset", async () => {
    // A torn/garbage offset file coerces to 0 (re-read whole log) rather than NaN.
    writeFileSync(offsetPath(), "not-a-number", "utf8");
    expect(await readOffset()).toBe(0);
  });

  it("does not retain the retired generationless numeric cursor format", async () => {
    writeFileSync(offsetPath(), "4096", "utf8");
    expect(await readOffset()).toBe(0);
  });

  it("re-reads from the top when the log shrank below the offset (truncated/recreated)", async () => {
    // The old behavior read a shrunken log as nothing-new FOREVER, silently
    // stranding every row below the stale offset. The recovery is a full
    // re-read: worker ingest is idempotent by eventId, so a re-ship never
    // double-counts. One warning line marks the reset.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      appendLine(prompt("e1"));
      await writeOffset(10_000); // stale: far past the recreated file's size
      const { batch, nextOffset } = await readChunk();
      expect(batch.events.map((event) => event.eventId)).toEqual(["e1"]);
      expect(nextOffset).toBeGreaterThan(0);
      expect(nextOffset).toBeLessThan(10_000);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("shrank below the read offset"));
    } finally {
      warn.mockRestore();
    }
  });

  it("returns empty (not a throw) when the log file does not exist yet", async () => {
    const { batch, nextOffset } = await readChunk();
    expect(batch.events).toEqual([]);
    expect(nextOffset).toBe(0);
  });
});

describe("a log that was replaced and has grown as long as the old one was", () => {
  const edit = (eventId: string, fileId: string, second: number) => ({
    kind: "tool.call" as const,
    eventId,
    sessionId: "s1",
    at: new Date(Date.UTC(2026, 6, 27, 12, 0, second)).toISOString(),
    toolName: "Edit",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    fileId: fileId.repeat(64),
  });
  const old = [1, 2, 3].map((n) => edit(`old-${n}`, "a", n));
  const replacement = [4, 5, 6, 7].map((n) => edit(`new-${n}`, "b", n));
  const nowMs = Date.UTC(2026, 6, 27, 13);

  /** Everything the daemon posts until it has nothing left. */
  async function drain(): Promise<string[]> {
    const posted: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      const batch = JSON.parse(init.body) as { events: Array<{ eventId: string }> };
      posted.push(...batch.events.map((event) => event.eventId));
      return new Response("{}", { status: 200 });
    });
    await drainEventQueue({
      workerUrl: "http://127.0.0.1:9",
      collectorVersion: "0.0.0",
      deviceId: "device-1",
    });
    return posted;
  }

  beforeEach(() => {
    resetLedgerCache();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ["deleted", () => unlinkSync(eventsLogPath())],
    ["emptied in place", () => truncateSync(eventsLogPath())],
    ["moved away", () => renameSync(eventsLogPath(), join(dir, "events.old.jsonl"))],
  ])("is sent and credited from its top when the old one was %s", async (_how, act) => {
    for (const event of old) await appendEvent(event);
    await drain();
    await syncLedger(nowMs);
    act();
    for (const event of replacement) await appendEvent(event);

    expect(await drain()).toEqual(["new-4", "new-5", "new-6", "new-7"]);
    resetLedgerCache(); // as after a start of the daemon
    expect((await syncLedger(nowMs)).touches["b".repeat(64)]).toHaveLength(4);
    expect(await drain()).toEqual([]);
  });

  it("is not read again when it only moved to another disk or came out of a backup", async () => {
    for (const event of old) await appendEvent(event);
    await drain();
    await syncLedger(nowMs);
    const content = readFileSync(eventsLogPath());
    unlinkSync(eventsLogPath());
    writeFileSync(eventsLogPath(), content);
    await appendEvent(replacement[0]!);

    expect(await drain()).toEqual(["new-4"]);
    await syncLedger(nowMs);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["nothing was refused", ""],
    ["a record at its top was refused", "also not json\n"],
  ])("is read on past a refused record when in the old log %s", async (_what, refused) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(eventsLogPath(), refused, "utf8");
    for (const event of old) await appendEvent(event);
    await drain();
    writeFileSync(eventsLogPath(), "not-json\n", "utf8");
    await appendEvent(replacement[0]!);
    expect(await drain()).toEqual(["new-4"]);
  });

  it("is read on past a refused record when one far down in the old log was refused", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const event of old) await appendEvent(event);
    await drain();
    appendFileSync(eventsLogPath(), "not-json\n", "utf8");
    await drain();
    writeFileSync(eventsLogPath(), "not-json\n", "utf8");
    await appendEvent(replacement[0]!);
    expect(await drain()).toEqual(["new-4"]);
  });

  it("is read on when it was replaced after a refused record and before anything was sent", async () => {
    const refused = (text: string) => appendFileSync(eventsLogPath(), `${text}\n`, "utf8");
    refused("not JSON");
    appendLine(prompt("old"));
    expect((await readChunk()).rejected).toBe(1); // and the hosted side could not be reached

    unlinkSync(eventsLogPath());
    refused("neither is this line");
    appendLine(prompt("new"));
    const { batch, rejected } = await readChunk();
    expect(batch.events.map((event) => event.eventId)).toEqual(["new"]);
    expect(rejected).toBe(1);
    expect((await readChunk()).batch.events).toHaveLength(1);
    expect(await readCurrentEventRejections()).toMatchObject({ kind: "current", count: 2 });
  });

  it("counts each refused record once when one of them does not fit the ones before", async () => {
    const refused = (...lines: string[]) =>
      writeFileSync(eventsLogPath(), lines.map((line) => `${line}\n`).join(""), "utf8");
    const same = Array.from({ length: 127 }, () => "x");
    refused(...same, "old");
    expect((await readChunk()).rejected).toBe(128);
    refused(...same, "other");
    expect((await readChunk()).rejected).toBe(128);
    await readChunk();
    expect(await readCurrentEventRejections()).toMatchObject({ count: 129 });
    // The window is full, and has nothing in the place of the only refused record.
    refused(JSON.stringify(prompt("e".repeat(200))), "x");
    const { batch, rejected } = await readChunk();
    expect([batch.events.length, rejected]).toEqual([1, 1]);
    expect(await readCurrentEventRejections()).toMatchObject({ count: 130 });
    // What stands further on and fits is still known.
    refused("no", "x");
    await readChunk();
    expect(await readCurrentEventRejections()).toMatchObject({ count: 132 });
    refused("{}", "x");
    await readChunk();
    expect(await readCurrentEventRejections()).toMatchObject({ count: 133 });
    // A full window that stands further on as a whole.
    refused(JSON.stringify(prompt("e".repeat(200))), ...same, "x");
    await readChunk();
    const { count } = (await readCurrentEventRejections()) as { count: number };
    refused("{}", JSON.stringify(prompt("e")));
    expect((await readChunk()).batch.events).toHaveLength(1);
    expect(await readCurrentEventRejections()).toMatchObject({ count: count + 1 });
  });

  it("counts a refused record of the next chunk once, though the cursor was lost before", async () => {
    const line = (text: string) => appendFileSync(eventsLogPath(), `${text}\n`, "utf8");
    line("first");
    for (let n = 0; n < 128; n += 1) appendLine(prompt(`e${n}`));
    line("second");
    await writeOffset((await readChunk()).nextOffset);
    expect((await readChunk()).rejected).toBe(1);

    unlinkSync(offsetPath());
    await writeOffset((await readChunk()).nextOffset);
    expect((await readChunk()).rejected).toBe(1);
    // "first" twice, because its chunk had been acknowledged, and "second" once.
    expect(await readCurrentEventRejections()).toMatchObject({ count: 3 });
  });

  it("is read from its top past a refused record when the cursor is gone, and counts it once", async () => {
    appendLine(prompt("e1"));
    await writeOffset((await readChunk()).nextOffset);
    appendFileSync(eventsLogPath(), "not JSON\n", "utf8");
    appendLine(prompt("e2"));
    expect((await readChunk()).rejected).toBe(1);

    unlinkSync(offsetPath());
    const { batch } = await readChunk();
    expect(batch.events.map((event) => event.eventId)).toEqual(["e1", "e2"]);
    expect(await readCurrentEventRejections()).toMatchObject({ count: 1 });
  });

  it("is not suspected after an acknowledgement that found a cut line at its end", async () => {
    for (const event of old) await appendEvent(event);
    const next = `${JSON.stringify(replacement[0])}\n`;
    appendFileSync(eventsLogPath(), next.slice(0, 40), "utf8");
    await acknowledgeLocalEventMirror(dir);
    appendFileSync(eventsLogPath(), next.slice(40), "utf8");
    expect(await drain()).toEqual(["new-4"]);
  });

  it("is not suspected while the same file only grows, also with cursors from before", async () => {
    for (const event of old) await appendEvent(event);
    await drain();
    await syncLedger(nowMs);
    for (const path of [offsetPath(), ledgerPath()]) {
      const { digestBefore, ...earlier } = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      expect(digestBefore).toEqual(expect.any(String));
      writeFileSync(path, JSON.stringify(earlier), "utf8");
    }
    resetLedgerCache();
    await appendEvent(replacement[0]!);
    expect(await drain()).toEqual(["new-4"]);
    await syncLedger(nowMs);
    expect(console.warn).not.toHaveBeenCalled();
  });
});

it("counts a line that was cut inside a character as long as it is in the log", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const start = Buffer.from('{"repoLabel":"m\u00fcller"}');
  appendFileSync(eventsLogPath(), Buffer.concat([start.subarray(0, start.indexOf(0xc3) + 1), Buffer.from("\n")]));
  const { nextOffset } = await readEventsFrom(0);
  expect(nextOffset).toBe(statSync(eventsLogPath()).size);
});
