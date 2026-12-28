import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Runs when a fold has read the event log and has not applied it yet. */
const log = vi.hoisted(() => ({ onRead: async (): Promise<void> => {} }));

vi.mock("../src/log-reader.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/log-reader.ts")>();
  return {
    ...real,
    readEventsFrom: async (...from: Parameters<typeof real.readEventsFrom>) => {
      const read = await real.readEventsFrom(...from);
      await log.onRead();
      return read;
    },
  };
});

const { agentsTouching, emptyLedger, loadLedger, resetLedgerCache, saveLedger, syncLedger } =
  await import("../src/ledger.ts");
const { compactAcknowledgedEventLog } = await import("../src/event-log.ts");
const { eventsLogPath, ledgerBackupPath, ledgerPath } = await import("../src/paths.ts");

let saved: string | undefined;
const made: string[] = [];

function useDirectory(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-ledger-cache-"));
  made.push(dir);
  process.env.SEORAK_DIR = dir;
  return dir;
}

beforeEach(() => {
  saved = process.env.SEORAK_DIR;
  resetLedgerCache();
});

afterEach(() => {
  if (saved === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = saved;
  resetLedgerCache();
  log.onRead = async () => {};
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("saveLedger rotation", () => {
  it("still refuses to promote a torn current file to backup by default", () => {
    useDirectory();
    const first = emptyLedger();
    first.offset = 10;
    expect(saveLedger(first)).toBe(true);

    // A current file that cannot be parsed must not become the fallback: the
    // whole point of the backup is that it is known-good.
    writeFileSync(ledgerPath(), "{torn", "utf8");
    const second = emptyLedger();
    second.offset = 20;
    expect(saveLedger(second)).toBe(true);
    expect(existsSync(ledgerBackupPath())).toBe(false);
    expect(JSON.parse(readFileSync(ledgerPath(), "utf8")).offset).toBe(20);
  });

  it("rotates normally when the caller vouches for the current file", () => {
    useDirectory();
    const first = emptyLedger();
    first.offset = 10;
    expect(saveLedger(first)).toBe(true);

    const second = emptyLedger();
    second.offset = 20;
    // The caller wrote and fsynced the current file, so the re-parse is skipped.
    // The rotation itself must be unchanged.
    expect(saveLedger(second, true)).toBe(true);
    expect(JSON.parse(readFileSync(ledgerBackupPath(), "utf8")).offset).toBe(10);
    expect(JSON.parse(readFileSync(ledgerPath(), "utf8")).offset).toBe(20);
  });
});

describe("the working-ledger cache", () => {
  it("does not carry one directory's ledger into another", async () => {
    const first = useDirectory();
    writeFileSync(join(first, "events.jsonl"), "");
    const a = await syncLedger(Date.now());
    a.agents["from-first"] = "claude-code";

    // A new SEORAK_DIR is a different ledger. A cache that ignored the path
    // would hand this one the previous directory's offsets and agents.
    const second = useDirectory();
    expect(second).not.toBe(first);
    writeFileSync(join(second, "events.jsonl"), "");
    const b = await syncLedger(Date.now());
    expect(b.agents["from-first"]).toBeUndefined();
  });

  it("leaves loadLedger reading disk, because it is the recovery path", () => {
    useDirectory();
    const first = emptyLedger();
    first.offset = 10;
    expect(saveLedger(first)).toBe(true);
    const second = emptyLedger();
    second.offset = 20;
    expect(saveLedger(second)).toBe(true);

    // Corrupt the current file. loadLedger must still fall back to the previous
    // durable checkpoint rather than answering from anything held in memory.
    writeFileSync(ledgerPath(), "{torn", "utf8");
    expect(loadLedger().offset).toBe(10);
  });
});

describe("a fold and its callers", () => {
  function append(event: object): void {
    const row = { sessionId: "s", at: new Date().toISOString(), ...event };
    writeFileSync(eventsLogPath(), `${JSON.stringify(row)}\n`, { flag: "a" });
  }

  /** One more edit at the end of the event log. */
  function appendEdit(fileId: string): void {
    append({
      kind: "tool.call", eventId: `edit-${fileId}`, toolName: "Edit",
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      costUsd: 0, errored: false, fileId: fileId.repeat(64), dirId: "d".repeat(64),
    });
  }

  it("gives a caller every edit in the log when it calls, also during another's fold", async () => {
    useDirectory();
    appendEdit("a");
    let second: ReturnType<typeof syncLedger> | undefined;
    log.onRead = async () => {
      log.onRead = async () => {};
      appendEdit("b");
      second = syncLedger(Date.now());
    };
    await syncLedger(Date.now());
    expect(Object.keys((await second!).touches).sort()).toEqual(["a".repeat(64), "b".repeat(64)]);
  });

  it("remembers whose session it is that has started and not edited yet", async () => {
    useDirectory();
    // The file as a version without `started` leaves it.
    writeFileSync(
      ledgerPath(),
      JSON.stringify({ version: 2, generation: 0, offset: 0, agents: {}, touches: {} }),
    );
    for (const sessionId of ["s", "another"]) {
      append({
        kind: "session.start", eventId: `start-${sessionId}`, sessionId, agent: "codex",
        agentVersion: "1", repoId: "0".repeat(64), repoLabel: "r",
      });
      await syncLedger(Date.now());
      resetLedgerCache(); // as after a restart
    }

    appendEdit("a");
    const ledger = await syncLedger(Date.now());
    expect(agentsTouching(ledger, "a".repeat(64), 0, Date.now())).toMatchObject([
      { sessionId: "s", agent: "codex" },
    ]);
  });

  it("reads the log once more from its top after a version that forgot who had started", async () => {
    useDirectory();
    append({
      kind: "session.start", eventId: "start", agent: "codex",
      agentVersion: "1", repoId: "0".repeat(64), repoLabel: "r",
    });
    const offset = readFileSync(eventsLogPath()).length;
    writeFileSync(
      ledgerPath(),
      JSON.stringify({ version: 2, generation: 0, offset, agents: {}, touches: {} }),
    );
    appendEdit("a");
    const { agents, touches } = await syncLedger(Date.now());
    expect(agents).toEqual({ s: "codex" });
    expect(touches["a".repeat(64)]).toHaveLength(1);
    // Only once: the next checkpoint says who had started.
    resetLedgerCache();
    expect(loadLedger().offset).toBe(readFileSync(eventsLogPath()).length);
  });

  it("writes nothing for a caller that needs no checkpoint, and all of it for the next that does", async () => {
    useDirectory();
    appendEdit("a");
    await syncLedger(Date.now());
    const checkpoint = readFileSync(ledgerPath(), "utf8");
    appendEdit("b");
    expect(Object.keys((await syncLedger(Date.now(), { saves: false })).touches)).toEqual(["a".repeat(64), "b".repeat(64)]);
    expect(readFileSync(ledgerPath(), "utf8")).toBe(checkpoint);
    resetLedgerCache(); // as after a crash
    expect(Object.keys((await syncLedger(Date.now(), { saves: false })).touches)).toEqual(["a".repeat(64), "b".repeat(64)]);
    expect(readFileSync(ledgerPath(), "utf8")).toBe(checkpoint);
    // Nothing is new in the log, and still it has to be on the disk now.
    const { offset } = await syncLedger(Date.now());
    expect(loadLedger()).toMatchObject({ offset, touches: { ["a".repeat(64)]: [{}], ["b".repeat(64)]: [{}] } });
  });

  it("still notices that the log was replaced after a checkpoint that had nothing new to hold", async () => {
    useDirectory();
    appendEdit("a");
    await syncLedger(Date.now(), { saves: false });
    await syncLedger(Date.now());
    resetLedgerCache(); // as after a restart
    rmSync(eventsLogPath());
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const fileId of ["b", "c"]) appendEdit(fileId);
    const { touches } = await syncLedger(Date.now());
    expect(Object.keys(touches).map(([letter]) => letter)).toEqual(["a", "b", "c"]);
    expect(warned).toHaveBeenCalledOnce();
    warned.mockRestore();
  });

  it("writes what was folded from a log of the same length as the one before it", async () => {
    useDirectory();
    appendEdit("a");
    await syncLedger(Date.now());
    rmSync(eventsLogPath());
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    appendEdit("b");
    await syncLedger(Date.now(), { saves: false });
    await syncLedger(Date.now());
    warned.mockRestore();
    expect(Object.keys(loadLedger().touches).map(([letter]) => letter)).toEqual(["a", "b"]);
  });

  /** The log goes, as when the daemon has shipped and folded all of it. */
  async function dropLog(): Promise<void> {
    const { offset } = await syncLedger(Date.now(), { saves: "both" });
    const dropped = await compactAcknowledgedEventLog({
      shippingOffset: offset, attributionOffset: offset, minimumBytes: 1,
    });
    expect(dropped.compacted).toBe(true);
  }

  it.each(["ledger.json", "ledger.previous.json"])("keeps the edits of a log that is gone when %s is damaged", async (name) => {
    const directory = useDirectory();
    for (const fileId of ["a", "b"]) {
      appendEdit(fileId);
      await syncLedger(Date.now());
    }
    await dropLog();

    writeFileSync(join(directory, name), "{");
    resetLedgerCache(); // as after a restart
    appendEdit("c");
    const { touches } = await syncLedger(Date.now());
    expect(Object.keys(touches).map(([letter]) => letter)).toEqual(["a", "b", "c"]);
  });

  it("calls no log replaced that Seorak dropped itself", async () => {
    useDirectory();
    appendEdit("a");
    await dropLog();
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    await syncLedger(Date.now(), { saves: false }); // Nothing is new yet.
    appendEdit("b");
    await syncLedger(Date.now());
    expect(warned).not.toHaveBeenCalled();
    warned.mockRestore();
  });

  it("goes back to the checkpoint when what was folded since cannot be written", async () => {
    useDirectory();
    appendEdit("a");
    const { offset } = await syncLedger(Date.now());
    appendEdit("b");
    const held = await syncLedger(Date.now(), { saves: false });
    expect(held.offset).toBeGreaterThan(offset);
    mkdirSync(`${ledgerPath()}.tmp`);
    await expect(syncLedger(Date.now())).rejects.toThrow("persist");
    expect(held.offset).toBe(offset);
    rmSync(`${ledgerPath()}.tmp`, { recursive: true });
    expect(Object.keys((await syncLedger(Date.now())).touches)).toEqual(["a".repeat(64), "b".repeat(64)]);
  });

  it("leaves no offset in a caller's hands that is not on the disk", async () => {
    useDirectory();
    appendEdit("a");
    const ledger = await syncLedger(Date.now());
    const { offset } = loadLedger();
    expect(ledger.offset).toBe(offset);

    appendEdit("b");
    mkdirSync(`${ledgerPath()}.tmp`);
    await expect(syncLedger(Date.now())).rejects.toThrow("failed to persist");
    expect(loadLedger().offset).toBe(offset);
    expect(ledger.offset).toBe(offset);
  });
});
