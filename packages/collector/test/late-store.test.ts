/** late-store.test.ts: a hook that could not get the event log's lock stores its event in the history. */
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it } from "vitest";
import { storeWithoutLine } from "../src/append.ts";
import { openLocalHistory } from "../src/local-store.ts";
import { localHistoryDatabasePath, resolveEventLogPathContext } from "../src/paths.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seorak-late-store-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Several such hooks share the turns that an import gives, and each asks once in a turn.
it("waits longer than two turns of an import for the history", async () => {
  openLocalHistory(dir).close();
  const holder = new Worker(
    `const { DatabaseSync } = require("node:sqlite");
     const { parentPort, workerData } = require("node:worker_threads");
     const database = new DatabaseSync(workerData);
     database.exec("BEGIN IMMEDIATE");
     parentPort.postMessage("held");
     Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_400);
     database.exec("COMMIT");
     database.close();`,
    { eval: true, workerData: localHistoryDatabasePath(dir) },
  );
  const ended = once(holder, "exit");
  await once(holder, "message");
  const isStored = storeWithoutLine(
    { kind: "session.prompt", eventId: "late", sessionId: "s1", at: "2026-09-09T12:00:00.000Z" },
    resolveEventLogPathContext(dir),
  );
  await ended;
  expect(isStored).toBe(true);
  const database = openLocalHistory(dir);
  expect(database.prepare("SELECT event_id FROM local_event").all()).toHaveLength(1);
  database.close();
});
