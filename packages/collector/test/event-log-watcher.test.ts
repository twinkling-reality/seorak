/**
 * event-log-watcher.test.ts: the daemon goes on hearing of appended events after its
 * watcher of events.jsonl has failed or the file under it was replaced.
 */
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventLogWatcher, type WatchFile } from "../src/event-log-watcher.ts";

/** Any file will do where `fs.watch` is played. */
const SOME_FILE = fileURLToPath(import.meta.url);

/** Stands in for the watcher that `fs.watch` returns. */
class FakeWatcher extends EventEmitter {
  closed = false;
  close(): void {
    this.closed = true;
  }
}

describe("EventLogWatcher when a watcher fails", () => {
  let created: FakeWatcher[];
  /** The code that `fs.watch` throws for now. */
  let refused: string | undefined;
  const wake = vi.fn();
  const complain = vi.spyOn(console, "error");

  const watchFile: WatchFile = (path) => {
    if (refused) throw Object.assign(new Error(`${refused}: watch '${path}'`), { code: refused });
    const watcher = new FakeWatcher();
    created.push(watcher);
    return watcher;
  };
  const watching = (): number => created.filter(({ closed }) => !closed).length;

  beforeEach(() => {
    created = [];
    refused = undefined;
    wake.mockReset();
    complain.mockReset().mockImplementation(() => {});
  });

  it("lives through an error it reports and creates another at the next check", () => {
    const log = new EventLogWatcher(SOME_FILE, wake, watchFile);
    log.rebind();
    created[0]!.emit("error", new Error("EIO: i/o error, watch"));
    expect([created.length, watching()]).toEqual([1, 0]);

    log.check();
    expect([created.length, watching()]).toEqual([2, 1]);
  });

  it("lives without one that cannot be created and tries again at every check", () => {
    const log = new EventLogWatcher(SOME_FILE, wake, watchFile);
    refused = "EMFILE";
    log.rebind();
    log.check();
    expect(created).toEqual([]);

    refused = undefined;
    log.check();
    expect(watching()).toBe(1);

    // As after a rollover of the log.
    refused = "ENOSPC";
    log.rebind();
    expect(watching()).toBe(0);
    refused = undefined;
    log.check();
    expect(watching()).toBe(1);
  });

  it("wakes the daemon whenever it starts to watch, for what nobody has reported", () => {
    const log = new EventLogWatcher(SOME_FILE, wake, watchFile);
    refused = "EMFILE";
    log.rebind();
    log.check();
    expect(wake).not.toHaveBeenCalled();

    refused = undefined;
    log.check();
    expect(wake).toHaveBeenCalledTimes(1);
    log.rebind();
    expect(wake).toHaveBeenCalledTimes(2);
    expect([created.length, watching()]).toEqual([2, 1]);
  });

  it("says once per outage that it cannot watch", () => {
    const log = new EventLogWatcher(SOME_FILE, wake, watchFile);
    refused = "EMFILE";
    log.rebind();
    log.check();
    log.check();
    expect(complain).toHaveBeenCalledTimes(1);

    // One that breaks before the next check has not ended the outage.
    refused = undefined;
    log.check();
    created[0]!.emit("error", new Error("EIO: i/o error, watch"));
    expect(complain).toHaveBeenCalledTimes(1);

    log.check();
    log.check();
    created[1]!.emit("error", new Error("EIO: i/o error, watch"));
    expect(complain).toHaveBeenCalledTimes(2);
  });

  it("leaves a watcher alone that works", () => {
    const log = new EventLogWatcher(SOME_FILE, wake, watchFile);
    log.rebind();
    log.check();
    log.check();
    expect(created).toHaveLength(1);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("creates none after it was closed", () => {
    const log = new EventLogWatcher(SOME_FILE, wake, watchFile);
    log.rebind();
    log.close();
    log.rebind();
    log.check();
    expect([created.length, watching()]).toEqual([1, 0]);
  });
});

describe("EventLogWatcher when events.jsonl is another file now", () => {
  let root: string;
  let heard: number;
  let log: EventLogWatcher | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "seorak-event-log-"));
    heard = 0;
  });

  afterEach(() => {
    log?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it.each<[string, (path: string) => void]>([
    ["it was deleted and written again", (path) => {
      rmSync(path);
      writeFileSync(path, "");
    }],
    ["another was renamed to it", (path) => {
      writeFileSync(`${path}.new`, "");
      renameSync(`${path}.new`, path);
    }],
    ["its folder was moved away and created again", (path) => {
      renameSync(dirname(path), `${dirname(path)}.old`);
      mkdirSync(dirname(path));
      writeFileSync(path, "");
    }],
    ["its folder was deleted and created again", (path) => {
      rmSync(dirname(path), { recursive: true });
      mkdirSync(dirname(path));
      writeFileSync(path, "");
    }],
  ])("hears of appends from the next check on after %s", async (_what, replace) => {
    const path = join(root, "state", "events.jsonl");
    mkdirSync(dirname(path));
    writeFileSync(path, "one\n");
    log = new EventLogWatcher(path, () => { heard += 1; });
    log.rebind();
    replace(path);
    await delay(50);
    log.check();
    await delay(50);

    heard = 0;
    appendFileSync(path, "two\n");
    await vi.waitFor(() => expect(heard).toBeGreaterThan(0));
  });

  it("does not take a new file for the old one because it got the same inode number", () => {
    const path = join(root, "events.jsonl");
    writeFileSync(path, "");
    const reports: ((event: string) => void)[] = [];
    log = new EventLogWatcher(path, () => {}, (_path, onChange) => {
      reports.push(onChange as (event: string) => void);
      return new FakeWatcher();
    });
    log.rebind();
    reports[0]!("change");
    log.check();
    expect(reports).toHaveLength(1);
    // What node says when the file is deleted. The one at the path now has its number.
    reports[0]!("rename");
    log.check();
    expect(reports).toHaveLength(2);
  });
});
