import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendEvent, appendEvents } from "../src/append.ts";
import {
  appendEventLine,
  compactAcknowledgedEventLog,
  EventLogLockTimeoutError,
  readEventLogGeneration,
  recoverAcknowledgedEventLogs,
  withEventLogLock,
} from "../src/event-log.ts";
import {
  journalEventRejection,
  readCurrentEventRejections,
} from "../src/event-rejections.ts";
import {
  emptyLedger,
  loadLedger,
  resetLedgerCache,
  saveLedger,
  syncLedger,
} from "../src/ledger.ts";
import { appendLocalEvent, appendLocalEvents } from "../src/local-store/events.ts";
import { importLegacyEventLog } from "../src/local-store/legacy-import.ts";
import { openLocalHistory } from "../src/local-store/schema.ts";
import {
  readNextEventChunk,
  writeOffset,
} from "../src/log-reader.ts";
import {
  acknowledgedEventsLogPath,
  eventRejectionCheckpointPath,
  eventsLogPath,
  ledgerPath,
  resolveEventLogPathContext,
} from "../src/paths.ts";

/** What another process does between making the lock folder and signing it. */
const beforeSigning = vi.hoisted(() => ({ act: null as (() => void) | null }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      if (String(args[0]).includes(join("events.lock", "owner-"))) {
        const act = beforeSigning.act;
        beforeSigning.act = null;
        act?.();
      }
      return fs.open(...args);
    },
  };
});

/** Some file systems do not say when a file was made. Node then answers 0. */
const creationTime = vi.hoisted(() => ({ unknown: false }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    statSync: (...args: Parameters<typeof fs.statSync>) => {
      const stat = fs.statSync(...args);
      if (creationTime.unknown && stat !== undefined) stat.birthtimeMs = 0;
      return stat;
    },
  };
});

const DEAD_PID = 2_147_483_647;

let directory: string;
let savedDirectory: string | undefined;

beforeEach(() => {
  savedDirectory = process.env.SEORAK_DIR;
  directory = mkdtempSync(join(tmpdir(), "seorak-event-retention-"));
  process.env.SEORAK_DIR = directory;
});

afterEach(() => {
  beforeSigning.act = null;
  creationTime.unknown = false;
  if (savedDirectory === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = savedDirectory;
  rmSync(directory, { recursive: true, force: true });
});

function prompt(index: number) {
  return {
    kind: "session.prompt" as const,
    eventId: `event-${index}`,
    sessionId: "session-1",
    at: "2026-07-27T12:00:00.000Z",
  };
}

function lineOf(index: number): string {
  return `${JSON.stringify(prompt(index))}\n`;
}

function ownerText(pid: number): string {
  return JSON.stringify({ version: 1, pid, token: "other", at: Date.now() });
}

function changedAt(path: string, offsetMs: number): void {
  const at = (Date.now() + offsetMs) / 1000;
  utimesSync(path, at, at);
}

function eventIdsOnDisk(): string[] {
  if (!existsSync(eventsLogPath())) return [];
  return readFileSync(eventsLogPath(), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { eventId: string }).eventId);
}

describe("acknowledged event-log rollover", () => {
  it("serializes concurrent hook appends without torn or missing records", async () => {
    await Promise.all(
      Array.from({ length: 100 }, (_, index) => appendEvent(prompt(index))),
    );
    const ids = eventIdsOnDisk();
    expect(ids).toHaveLength(100);
    expect(new Set(ids).size).toBe(100);
  });

  it.each(["closed", "open"])("stores events again after the history was read-only, with another connection %s", async (other) => {
    await appendEvent(prompt(1));
    const history = join(directory, "history.sqlite");
    const held = other === "open" ? openLocalHistory(directory) : null;
    try {
      chmodSync(history, 0o400);
      await expect(appendEvent(prompt(2))).rejects.toThrow(/readonly database/);
      chmodSync(history, 0o600);
      await appendEvent(prompt(3));
      expect(eventIdsOnDisk()).toEqual(["event-1", "event-3"]);
    } finally {
      held?.close();
    }
  });

  it("refuses rollover while either durable consumer is behind", async () => {
    await appendEvent(prompt(1));
    const size = statSync(eventsLogPath()).size;

    const shippingBehind = await compactAcknowledgedEventLog({
      shippingOffset: size - 1,
      attributionOffset: size,
      minimumBytes: 1,
    });
    expect(shippingBehind).toMatchObject({
      compacted: false,
      reason: "shipping-behind",
    });

    const attributionBehind = await compactAcknowledgedEventLog({
      shippingOffset: size,
      attributionOffset: size - 1,
      minimumBytes: 1,
    });
    expect(attributionBehind).toMatchObject({
      compacted: false,
      reason: "attribution-behind",
    });
    expect(eventIdsOnDisk()).toEqual(["event-1"]);
  });

  it("binds both cursors to a generation even when the new file has the same size", async () => {
    await appendEvent(prompt(1));
    const acknowledgedOffset = statSync(eventsLogPath()).size;
    await writeOffset(acknowledgedOffset);
    const firstLedger = await syncLedger(Date.parse("2026-07-27T13:00:00.000Z"));
    expect(firstLedger).toMatchObject({
      generation: 0,
      offset: acknowledgedOffset,
    });

    const result = await compactAcknowledgedEventLog({
      shippingOffset: acknowledgedOffset,
      attributionOffset: firstLedger.offset,
      minimumBytes: 1,
    });
    expect(result).toEqual({
      compacted: true,
      bytesReclaimed: acknowledgedOffset,
      generation: 1,
    });
    expect(statSync(eventsLogPath()).size).toBe(0);
    expect(await readEventLogGeneration()).toBe(1);
    await expect(writeOffset(acknowledgedOffset, 0)).rejects.toThrow(
      /generation changed/,
    );
    expect(
      readdirSync(directory).filter((name) =>
        name.startsWith("events.acknowledged."),
      ),
    ).toEqual([]);

    await appendEvent(prompt(2));
    expect(statSync(eventsLogPath()).size).toBe(acknowledgedOffset);
    const shipping = await readNextEventChunk({
      collectorVersion: "0.0.0",
      deviceId: "device-1",
    });
    expect(shipping.batch.events.map((event) => event.eventId)).toEqual([
      "event-2",
    ]);

    const attribution = await syncLedger(
      Date.parse("2026-07-27T13:01:00.000Z"),
    );
    expect(attribution).toMatchObject({
      generation: 1,
      offset: acknowledgedOffset,
    });
  });

  it("never drops appends racing an eligible rollover", async () => {
    await appendEvent(prompt(0));
    const acknowledgedOffset = statSync(eventsLogPath()).size;
    await Promise.all([
      compactAcknowledgedEventLog({
        shippingOffset: acknowledgedOffset,
        attributionOffset: acknowledgedOffset,
        minimumBytes: 1,
      }),
      ...Array.from({ length: 50 }, (_, index) =>
        appendEvent(prompt(index + 1)),
      ),
    ]);
    const ids = new Set(eventIdsOnDisk());
    for (let index = 1; index <= 50; index += 1) {
      expect(ids.has(`event-${index}`)).toBe(true);
    }
  });

  it("recovers a lock whose recorded owner is dead", async () => {
    const paths = resolveEventLogPathContext();
    mkdirSync(paths.lock, { mode: 0o700 });
    writeFileSync(
      join(paths.lock, "owner-dead.json"),
      JSON.stringify({
        version: 1,
        pid: 2_147_483_647,
        token: "dead",
        at: Date.now(),
      }),
      "utf8",
    );

    await appendEvent(prompt(7));
    expect(eventIdsOnDisk()).toEqual(["event-7"]);
    expect(existsSync(paths.lock)).toBe(false);
  });

  it("times out without stealing an old lock from a live owner", async () => {
    const paths = resolveEventLogPathContext();
    mkdirSync(paths.lock, { mode: 0o700 });
    const ownerPath = join(paths.lock, "owner-live.json");
    writeFileSync(
      ownerPath,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        token: "live",
        at: 0,
      }),
      "utf8",
    );

    await expect(
      appendEventLine(`${JSON.stringify(prompt(8))}\n`, paths, {
        waitMs: 20,
        retryMs: 1,
        staleMs: 0,
      }),
    ).rejects.toBeInstanceOf(EventLogLockTimeoutError);
    expect(existsSync(ownerPath)).toBe(true);
    expect(existsSync(paths.events)).toBe(false);
  });

  it.each([
    ["two seconds ago", -2_000],
    ["in the future, because the clock was set back", 60_000],
  ])("takes a lock folder that names nobody and was made %s", async (_when, offsetMs) => {
    const paths = resolveEventLogPathContext();
    mkdirSync(paths.lock, { mode: 0o700 });
    changedAt(paths.lock, offsetMs);

    await appendEventLine(lineOf(1), paths, { waitMs: 20, retryMs: 1 });
    expect(eventIdsOnDisk()).toEqual(["event-1"]);
    expect(existsSync(paths.lock)).toBe(false);
  });

  it("waits for a lock folder that names nobody yet and was made just now", async () => {
    const paths = resolveEventLogPathContext();
    mkdirSync(paths.lock, { mode: 0o700 });

    await expect(
      appendEventLine(lineOf(1), paths, { waitMs: 20, retryMs: 1 }),
    ).rejects.toBeInstanceOf(EventLogLockTimeoutError);
    expect(existsSync(paths.lock)).toBe(true);
    expect(existsSync(paths.events)).toBe(false);
  });

  it("starts again when its folder is taken away before it has signed", async () => {
    const paths = resolveEventLogPathContext();
    beforeSigning.act = () => rmdirSync(paths.lock);

    await appendEventLine(lineOf(1), paths, { waitMs: 1_000, retryMs: 1 });
    expect(eventIdsOnDisk()).toEqual(["event-1"]);
    expect(existsSync(paths.lock)).toBe(false);
  });

  it("does not work beside a living owner that signed the folder first", async () => {
    const paths = resolveEventLogPathContext();
    const successor = join(paths.lock, `owner-${process.pid}.successor.json`);
    beforeSigning.act = () => writeFileSync(successor, ownerText(process.pid), "utf8");
    const operation = vi.fn(async () => {});

    await expect(
      withEventLogLock(paths, operation, { waitMs: 20, retryMs: 1 }),
    ).rejects.toBeInstanceOf(EventLogLockTimeoutError);
    expect(operation).not.toHaveBeenCalled();
    expect(readdirSync(paths.lock)).toEqual([`owner-${process.pid}.successor.json`]);
  });

  it("works beside a file that the disk put next to its owner file", async () => {
    const paths = resolveEventLogPathContext();
    beforeSigning.act = () => writeFileSync(join(paths.lock, "._owner"), "", "utf8");
    await appendEventLine(lineOf(1), paths, { waitMs: 20, retryMs: 1 });
    expect(eventIdsOnDisk()).toEqual(["event-1"]);
  });

  it("knows a living owner by the name of its file while that has no text", async () => {
    const paths = resolveEventLogPathContext();
    mkdirSync(paths.lock, { mode: 0o700 });
    const ownerPath = join(paths.lock, `owner-${process.pid}.half.json`);
    writeFileSync(ownerPath, "", "utf8");
    changedAt(paths.lock, -2_000);

    await expect(
      appendEventLine(lineOf(1), paths, { waitMs: 20, retryMs: 1 }),
    ).rejects.toBeInstanceOf(EventLogLockTimeoutError);
    expect(existsSync(ownerPath)).toBe(true);

    // The text never came: a power cut took it, and the process id is somebody else's by now.
    changedAt(ownerPath, -31_000);
    changedAt(paths.lock, -31_000);
    await appendEventLine(lineOf(1), paths, { waitMs: 20, retryMs: 1 });
    expect(eventIdsOnDisk()).toEqual(["event-1"]);
  });

  it("takes the lock of a dead owner that wrote no text at once", async () => {
    const paths = resolveEventLogPathContext();
    mkdirSync(paths.lock, { mode: 0o700 });
    writeFileSync(join(paths.lock, `owner-${DEAD_PID}.half.json`), "", "utf8");

    await appendEventLine(lineOf(1), paths, { waitMs: 20, retryMs: 1 });
    expect(eventIdsOnDisk()).toEqual(["event-1"]);
  });

  it("reads no process id out of the random name an older collector gives its file", async () => {
    const paths = resolveEventLogPathContext();
    mkdirSync(paths.lock, { mode: 0o700 });
    const ownerPath = join(paths.lock, "owner-12345678-1234-4abc-8def-123456789012.json");
    writeFileSync(ownerPath, ownerText(process.pid), "utf8");

    await expect(
      appendEventLine(lineOf(1), paths, { waitMs: 20, retryMs: 1, staleMs: 0 }),
    ).rejects.toBeInstanceOf(EventLogLockTimeoutError);
    expect(existsSync(ownerPath)).toBe(true);
  });

  it("takes a link named like the lock that leads nowhere, or to something it leaves alone", async () => {
    const paths = resolveEventLogPathContext();
    symlinkSync(join(directory, "missing"), paths.lock);
    await appendEventLine(lineOf(1), paths, { waitMs: 200, retryMs: 1, staleMs: 0 });

    const elsewhere = join(directory, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "kept.txt"), "kept", "utf8");
    symlinkSync(elsewhere, paths.lock);
    await appendEventLine(lineOf(2), paths, { waitMs: 200, retryMs: 1, staleMs: 0 });

    writeFileSync(join(directory, "owner.json"), ownerText(process.pid), "utf8");
    symlinkSync(join(directory, "owner.json"), paths.lock);
    await appendEventLine(lineOf(3), paths, { waitMs: 200, retryMs: 1, staleMs: 0 });

    expect(eventIdsOnDisk()).toEqual(["event-1", "event-2", "event-3"]);
    expect(readFileSync(join(elsewhere, "kept.txt"), "utf8")).toBe("kept");
    expect(existsSync(paths.lock)).toBe(false);
  });

  it("puts a folder that somebody made in the lock folder aside, with what is in it", async () => {
    const paths = resolveEventLogPathContext();
    mkdirSync(join(paths.lock, "backup"), { recursive: true });
    writeFileSync(join(paths.lock, "backup", "kept.txt"), "kept", "utf8");
    // Not while somebody holds the lock.
    const living = join(paths.lock, `owner-${process.pid}.living.json`);
    writeFileSync(living, ownerText(process.pid), "utf8");
    changedAt(paths.lock, -2_000);
    await expect(
      appendEventLine(lineOf(1), paths, { waitMs: 20, retryMs: 1 }),
    ).rejects.toBeInstanceOf(EventLogLockTimeoutError);
    expect(readdirSync(paths.lock)).toHaveLength(2);
    unlinkSync(living);
    changedAt(paths.lock, -2_000);

    await appendEventLine(lineOf(1), paths, { waitMs: 200, retryMs: 1 });
    expect(eventIdsOnDisk()).toEqual(["event-1"]);
    expect(existsSync(paths.lock)).toBe(false);
    const aside = readdirSync(directory).filter((name) => name.startsWith("events.lock."));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(directory, aside[0]!, "kept.txt"), "utf8")).toBe("kept");
  });

  it.each([2_147_483_648, 1e15])("does not take the number %d for a living process", async (pid) => {
    const paths = resolveEventLogPathContext();
    for (const [index, owner] of ["owner-text.json", `owner-${pid}.half.json`].entries()) {
      mkdirSync(paths.lock, { mode: 0o700 });
      writeFileSync(join(paths.lock, owner), index === 0 ? ownerText(pid) : "", "utf8");
      changedAt(paths.lock, -2_000);
      await appendEventLine(lineOf(index), paths, { waitMs: 200, retryMs: 1 });
    }
    expect(eventIdsOnDisk()).toEqual(["event-0", "event-1"]);
  });

  it("tries once more after it freed a lock when its time was up, and not for ever", async () => {
    const paths = resolveEventLogPathContext();
    const leaveDeadLock = () => {
      mkdirSync(paths.lock, { recursive: true, mode: 0o700 });
      writeFileSync(join(paths.lock, `owner-${DEAD_PID}.left.json`), ownerText(DEAD_PID), "utf8");
    };
    leaveDeadLock();
    await appendEventLine(lineOf(1), paths, { waitMs: 0, retryMs: 1 });
    expect(eventIdsOnDisk()).toEqual(["event-1"]);

    // Whenever it makes the folder, another dead owner is in there first.
    leaveDeadLock();
    let turns = 0;
    const again = () => {
      turns += 1;
      leaveDeadLock();
      beforeSigning.act = turns < 20 ? again : null;
    };
    beforeSigning.act = again;
    await expect(
      appendEventLine(lineOf(2), paths, { waitMs: 0, retryMs: 1 }),
    ).rejects.toBeInstanceOf(EventLogLockTimeoutError);
    expect(turns).toBe(1);
  });

  it("takes a lock file without an owner that is dated in the future", async () => {
    const paths = resolveEventLogPathContext();
    writeFileSync(paths.lock, "", "utf8");
    changedAt(paths.lock, 3_600_000);
    await appendEventLine(lineOf(1), paths, { waitMs: 200, retryMs: 1 });
    expect(eventIdsOnDisk()).toEqual(["event-1"]);
  });

  it("stops waiting for a living owner on time while the clock is set back", async () => {
    const paths = resolveEventLogPathContext();
    mkdirSync(paths.lock, { mode: 0o700 });
    writeFileSync(join(paths.lock, `owner-${process.pid}.other.json`), ownerText(process.pid), "utf8");
    const stopped = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => stopped);
    try {
      const append = appendEventLine(lineOf(1), paths, { waitMs: 20, retryMs: 1 }).then(
        () => "appended",
        (error: unknown) => (error instanceof EventLogLockTimeoutError ? "timed out" : error),
      );
      const ended = await Promise.race([
        append,
        new Promise((resolve) => setTimeout(resolve, 1_000, "still waiting")),
      ]);
      clock.mockRestore();
      await append;
      expect(ended).toBe("timed out");
    } finally {
      clock.mockRestore();
    }
  });

  it("does not let a superseded owner remove its replacement lock", async () => {
    const paths = resolveEventLogPathContext();
    const replacement = join(paths.lock, "owner-replacement.json");
    await withEventLogLock(paths, async () => {
      const original = readdirSync(paths.lock)[0]!;
      expect(original.startsWith(`owner-${process.pid}.`)).toBe(true);
      unlinkSync(join(paths.lock, original));
      rmdirSync(paths.lock);
      mkdirSync(paths.lock, { mode: 0o700 });
      writeFileSync(
        replacement,
        JSON.stringify({
          version: 1,
          pid: process.pid,
          token: "replacement",
          at: Date.now(),
        }),
        "utf8",
      );
    });

    expect(existsSync(replacement)).toBe(true);
  });

  it("keeps a waiting append bound to its entry directory", async () => {
    const firstDirectory = directory;
    const firstPaths = resolveEventLogPathContext();
    mkdirSync(firstPaths.lock, { mode: 0o700 });
    const ownerPath = join(firstPaths.lock, "owner-live.json");
    writeFileSync(
      ownerPath,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        token: "live",
        at: Date.now(),
      }),
      "utf8",
    );
    const pending = appendEvent(prompt(9));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const secondDirectory = mkdtempSync(
      join(tmpdir(), "seorak-event-retention-next-"),
    );
    process.env.SEORAK_DIR = secondDirectory;
    unlinkSync(ownerPath);
    rmdirSync(firstPaths.lock);
    await pending;

    expect(
      readFileSync(join(firstDirectory, "events.jsonl"), "utf8"),
    ).toContain('"eventId":"event-9"');
    expect(existsSync(join(secondDirectory, "events.jsonl"))).toBe(false);
    rmSync(secondDirectory, { recursive: true, force: true });
    process.env.SEORAK_DIR = firstDirectory;
  });

  it("leaves no timed-out append that can bleed into the next fixture", async () => {
    const firstPaths = resolveEventLogPathContext();
    mkdirSync(firstPaths.lock, { mode: 0o700 });
    const ownerPath = join(firstPaths.lock, "owner-live.json");
    writeFileSync(
      ownerPath,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        token: "live",
        at: Date.now(),
      }),
      "utf8",
    );
    await expect(
      appendEventLine(`${JSON.stringify(prompt(10))}\n`, firstPaths, {
        waitMs: 20,
        retryMs: 1,
      }),
    ).rejects.toBeInstanceOf(EventLogLockTimeoutError);

    const secondDirectory = mkdtempSync(
      join(tmpdir(), "seorak-event-retention-following-"),
    );
    process.env.SEORAK_DIR = secondDirectory;
    unlinkSync(ownerPath);
    rmdirSync(firstPaths.lock);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(existsSync(join(secondDirectory, "events.jsonl"))).toBe(false);
    rmSync(secondDirectory, { recursive: true, force: true });
    process.env.SEORAK_DIR = firstPaths.directory;
  });

  it("finishes a crashed acknowledged-generation cleanup without replay", async () => {
    await journalEventRejection({
      generation: 0,
      chunkStartOffset: 0,
      offset: 0,
      nextOffset: 4,
      bytes: 3,
      reason: "invalid-json",
    });
    writeFileSync(acknowledgedEventsLogPath(4), "already consumed\n", "utf8");
    expect(await recoverAcknowledgedEventLogs()).toBe(1);
    expect(await readEventLogGeneration()).toBe(4);
    expect(existsSync(acknowledgedEventsLogPath(4))).toBe(false);
    await expect(readCurrentEventRejections()).resolves.toEqual({
      kind: "current",
      generation: 4,
      count: 0,
    });
    expect(
      JSON.parse(readFileSync(eventRejectionCheckpointPath(), "utf8")).history
        .byReason["invalid-json"],
    ).toEqual({ count: 1, bytes: 3 });
  });

  it("cannot classify a record across a generation change while waiting for the lock", async () => {
    const paths = resolveEventLogPathContext();
    writeFileSync(eventsLogPath(), "not-json\n", "utf8");
    let pending!: ReturnType<typeof readNextEventChunk>;
    await withEventLogLock(paths, async () => {
      pending = readNextEventChunk({
        collectorVersion: "0.0.0",
        deviceId: "device-1",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      writeFileSync(paths.generation, "1", "utf8");
    });

    await expect(pending).rejects.toThrow(/generation changed/);
    expect(existsSync(eventRejectionCheckpointPath())).toBe(false);
  });

  it("falls back to the previous durable attribution checkpoint", () => {
    const first = emptyLedger();
    first.offset = 10;
    first.agents["session-1"] = "claude-code";
    expect(saveLedger(first)).toBe(true);

    const second = emptyLedger();
    second.offset = 20;
    second.agents["session-2"] = "codex";
    expect(saveLedger(second)).toBe(true);
    writeFileSync(ledgerPath(), "{torn", "utf8");

    expect(loadLedger()).toEqual(first);
  });

  it("preserves events appended after compaction renames the retired log away (EEXIST)", async () => {
    await appendEvent(prompt(100));
    const acknowledgedOffset = statSync(eventsLogPath()).size;
    await writeOffset(acknowledgedOffset);
    const ledger = await syncLedger(Date.parse("2026-07-27T13:00:00.000Z"));
    const paths = resolveEventLogPathContext();

    const result = await compactAcknowledgedEventLog({
      shippingOffset: acknowledgedOffset,
      attributionOffset: ledger.offset,
      minimumBytes: 1,
      afterRotate: () => {
        // Simulate a concurrent writer creating events.jsonl before compaction finishes.
        writeFileSync(paths.events, `${JSON.stringify(prompt(101))}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
      },
    });

    expect(result).toEqual({
      compacted: true,
      bytesReclaimed: acknowledgedOffset,
      generation: 1,
    });
    expect(await readEventLogGeneration()).toBe(1);
    expect(eventIdsOnDisk()).toEqual(["event-101"]);
    expect(
      readdirSync(directory).filter((name) =>
        name.startsWith("events.acknowledged."),
      ),
    ).toEqual([]);

    const shipping = await readNextEventChunk({
      collectorVersion: "0.0.0",
      deviceId: "device-1",
    });
    expect(shipping.batch.events.map((event) => event.eventId)).toEqual([
      "event-101",
    ]);
    const attribution = await syncLedger(
      Date.parse("2026-07-27T13:01:00.000Z"),
    );
    expect(attribution.generation).toBe(1);
    expect(attribution.offset).toBe(statSync(eventsLogPath()).size);
  });

  it("never destroys newly appended events when generation persistence fails, and recovers deterministically", async () => {
    await appendEvent(prompt(200));
    const acknowledgedOffset = statSync(eventsLogPath()).size;
    await writeOffset(acknowledgedOffset);
    const ledger = await syncLedger(Date.parse("2026-07-27T13:00:00.000Z"));
    const paths = resolveEventLogPathContext();

    // Block atomic rename onto paths.generation with a non-empty directory while also
    // landing a newly appended event in paths.events right after the rotation rename.
    await expect(
      compactAcknowledgedEventLog({
        shippingOffset: acknowledgedOffset,
        attributionOffset: ledger.offset,
        minimumBytes: 1,
        afterRotate: () => {
          writeFileSync(paths.events, `${JSON.stringify(prompt(201))}\n`, {
            encoding: "utf8",
            mode: 0o600,
          });
          mkdirSync(paths.generation, { recursive: true });
          writeFileSync(join(paths.generation, "blocker"), "blocked", "utf8");
        },
      }),
    ).rejects.toThrow();

    // Newly appended event must survive untouched (never unlinked or overwritten by archive).
    expect(eventIdsOnDisk()).toEqual(["event-201"]);
    expect(existsSync(acknowledgedEventsLogPath(1))).toBe(true);
    expect(
      readdirSync(directory).filter((name) =>
        name.startsWith("events.generation.") && name.endsWith(".tmp"),
      ),
    ).toEqual([]);

    // Clear the injected fault and verify deterministic recovery.
    rmSync(paths.generation, { recursive: true, force: true });
    expect(await recoverAcknowledgedEventLogs()).toBe(1);
    expect(await readEventLogGeneration()).toBe(1);
    expect(existsSync(acknowledgedEventsLogPath(1))).toBe(false);
    expect(eventIdsOnDisk()).toEqual(["event-201"]);

    const shipping = await readNextEventChunk({
      collectorVersion: "0.0.0",
      deviceId: "device-1",
    });
    expect(shipping.batch.events.map((event) => event.eventId)).toEqual([
      "event-201",
    ]);
  });
});

/** A writer that died after the history had its events and before the log had their lines. */
function storedWithoutLine(...indexes: number[]): void {
  appendLocalEvents(indexes.map(prompt), directory);
}

describe("an event whose writer died before its line was written", () => {
  it("gets its line from the next writer, before that writer's own", async () => {
    await appendEvent(prompt(0));
    storedWithoutLine(1, 2);
    await appendEvent(prompt(3));
    await appendEvent(prompt(4));
    expect(eventIdsOnDisk()).toEqual([0, 1, 2, 3, 4].map((n) => `event-${n}`));
  });

  it("gets it also when more are owed than fit in the end of the log", async () => {
    const owed = Array.from({ length: 1_001 }, (_, index) => index + 1);
    await appendEvent(prompt(0));
    storedWithoutLine(...owed);
    await appendEvents([prompt(1_002), prompt(1_003)]);
    expect(eventIdsOnDisk()).toEqual([0, ...owed, 1_002, 1_003].map((n) => `event-${n}`));
  });

  it("gets the rest of a cut line at the end of a long log", async () => {
    const batch = Array.from({ length: 700 }, (_, index) => prompt(index));
    await appendEvents(batch);
    storedWithoutLine(1_000);
    appendFileSync(eventsLogPath(), lineOf(1_000).slice(0, 40));
    await appendEvent(prompt(1_001));
    expect(eventIdsOnDisk().slice(-3)).toEqual(["event-699", "event-1000", "event-1001"]);
  });

  it("gets one line when its own writer sends it again", async () => {
    await appendEvent(prompt(0));
    storedWithoutLine(1, 2);
    await appendEvents([prompt(1), prompt(2), prompt(3)]);
    expect(eventIdsOnDisk()).toEqual([0, 1, 2, 3].map((n) => `event-${n}`));
  });

  it.each([
    ["in its first bytes", 40],
    ["behind the id of its event", lineOf(1).length - 10],
    ["right before the line break", lineOf(1).length - 1],
  ])("gets the rest of a line that a full disk cut %s", async (_where, bytes) => {
    await appendEvent(prompt(0));
    storedWithoutLine(1);
    appendFileSync(eventsLogPath(), lineOf(1).slice(0, bytes));
    await appendEvent(prompt(2));

    expect(readFileSync(eventsLogPath(), "utf8")).toBe(lineOf(0) + lineOf(1) + lineOf(2));
    const chunk = await readNextEventChunk({ collectorVersion: "0.0.0", deviceId: "device-1" });
    expect(chunk.batch.events.map((event) => event.eventId)).toEqual([
      "event-0",
      "event-1",
      "event-2",
    ]);
    expect(chunk.rejected).toBe(0);
  });

  it("keeps the credit of the edits in its session", async () => {
    resetLedgerCache();
    const at = (second: number) => new Date(Date.UTC(2026, 6, 27, 12, 0, second)).toISOString();
    const edit = (second: number) => ({
      kind: "tool.call" as const,
      eventId: `edit-${second}`,
      sessionId: "session-1",
      at: at(second),
      toolName: "Edit",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      fileId: "a".repeat(64),
    });
    await appendEvent(prompt(0));
    appendLocalEvent(
      {
        kind: "session.start",
        eventId: "start",
        sessionId: "session-1",
        at: at(0),
        agent: "claude-code",
        agentVersion: "1",
        repoId: "0".repeat(64),
        repoLabel: "repository",
      },
      directory,
    );
    await appendEvent(edit(1));

    const ledger = await syncLedger(Date.UTC(2026, 6, 27, 13));
    expect(ledger.agents).toEqual({ "session-1": "claude-code" });
    expect(Object.keys(ledger.touches)).toHaveLength(1);
  });
});

describe("an append that owes no line", () => {
  it("starts on a line of its own after a cut line nobody can finish", async () => {
    await appendEvent(prompt(0));
    appendFileSync(eventsLogPath(), '{"kind":"tool.ca');
    await appendEvent(prompt(1));
    expect(readFileSync(eventsLogPath(), "utf8")).toBe(
      `${lineOf(0)}{"kind":"tool.ca\n${lineOf(1)}`,
    );
  });

  it("leaves a gap alone that a later line already follows, however far back that line is", async () => {
    const batch = Array.from({ length: 700 }, (_, index) => prompt(index));
    await appendEvents(batch);
    storedWithoutLine(1_000);
    appendLocalEvent(prompt(1_001), directory);
    appendFileSync(eventsLogPath(), lineOf(1_001));
    await appendEvents(batch);
    const before = eventIdsOnDisk();
    await appendEvent(prompt(1_002));
    expect(eventIdsOnDisk()).toEqual([...before, "event-1002"]);
  });

  it("adds nothing for an event that the import took from the middle of the log", async () => {
    const batch = Array.from({ length: 700 }, (_, index) => prompt(index));
    await appendEvents(batch);
    appendFileSync(eventsLogPath(), lineOf(1_000) + batch.map((event) => `${JSON.stringify(event)}\n`).join(""));
    await importLegacyEventLog(eventsLogPath(), directory);
    const before = eventIdsOnDisk();
    await appendEvent(prompt(1_001));
    expect(eventIdsOnDisk()).toEqual([...before, "event-1001"]);
  });

  it("leaves a stored event out that would not pass the check of its own writer today", async () => {
    await appendEvent(prompt(0));
    storedWithoutLine(1, 2);
    const database = new DatabaseSync(join(directory, "history.sqlite"));
    database
      .prepare("UPDATE local_event SET payload_json = json_set(payload_json, '$.prompt', 'private') WHERE event_id = 'event-1'")
      .run();
    database.close();
    await appendEvent(prompt(3));
    expect(eventIdsOnDisk()).toEqual(["event-0", "event-2", "event-3"]);
  });

  it.each([
    ["deleted", () => unlinkSync(eventsLogPath())],
    ["emptied", () => truncateSync(eventsLogPath())],
  ])("does not write the events of a log back that was %s", async (_how, act) => {
    await appendEvent(prompt(0));
    await appendEvent(prompt(1));
    act();
    await appendEvent(prompt(2));
    await appendEvent(prompt(3));
    expect(eventIdsOnDisk()).toEqual(["event-2", "event-3"]);
  });

  it.each([
    ["knows", false],
    ["does not know", true],
  ])(
    "does not write the events of a rolled over log back on a disk that %s when a file was made",
    async (_which, unknown) => {
      await appendEvents([prompt(0), prompt(1), prompt(2)]);
      const size = statSync(eventsLogPath()).size;
      await compactAcknowledgedEventLog({
        shippingOffset: size,
        attributionOffset: size,
        minimumBytes: 1,
      });
      creationTime.unknown = unknown;
      // A tailer sends its last batch again, so the new log begins with an old event.
      await appendEvent(prompt(0));
      await appendEvent(prompt(3));
      expect(eventIdsOnDisk()).toEqual(["event-0", "event-3"]);
    },
  );

  it("stores its event also when the log cannot be read", async () => {
    mkdirSync(eventsLogPath());
    await expect(appendEvent(prompt(0))).rejects.toMatchObject({ code: "EISDIR" });
    rmdirSync(eventsLogPath());
    expect(appendLocalEvent(prompt(0), directory)).toBe(false);
  });
});
