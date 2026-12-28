/**
 * whole-session-receipt.test.ts: the receipt that the session-end hook stores covers
 * every edit and check of the session, however many events it holds and in whatever
 * order they were stored.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NON_REPO_PROJECT_ID, type SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toSessionIntegrity } from "../src/hook-events/session-end.ts";
import { runPayloadsIn } from "../src/integrity/run-rows.ts";
import { buildCliVerify } from "../src/local-readings/cli-verify.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";

const RUN = "run-1";
const REPO = "a".repeat(64);
const NOW_MS = Date.parse("2026-12-10T12:00:00.000Z");
const at = (second: number): string => new Date(NOW_MS - 86_400_000 + second * 1000).toISOString();

let directory: string;
const saved = ["SEORAK_DIR", "SEORAK_MOMENTUM"].map((name) => [name, process.env[name]] as const);

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-whole-session-"));
  process.env.SEORAK_DIR = directory;
  process.env.SEORAK_MOMENTUM = "0";
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(directory, { recursive: true, force: true });
});

const start = (second: number, repoId = REPO, sessionId = RUN, agent = "claude-code") =>
  ({
    kind: "session.start",
    eventId: `${sessionId}-start-${second}`,
    sessionId,
    at: at(second),
    repoId,
    repoLabel: repoId === REPO ? "first" : "second",
    agent,
    agentVersion: "2.1.0",
  }) as SessionEvent;

const call = (second: number, fields: object, sessionId = RUN) =>
  ({
    kind: "tool.call",
    eventId: `${sessionId}-call-${second}`,
    sessionId,
    at: at(second),
    toolName: "Read",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    errored: false,
    ...fields,
  }) as SessionEvent;

const edit = (second: number, fileId = "b".repeat(64), sessionId = RUN) =>
  call(second, { toolName: "Edit", fileId }, sessionId);
const check = (second: number, passed: boolean, sessionId = RUN) =>
  call(second, { toolName: "Bash", verificationKind: "test", errored: !passed }, sessionId);

const append = (...events: SessionEvent[]) => appendLocalEvents(events, directory, NOW_MS);
const hookEvent = () => toSessionIntegrity({ phase: "end", sessionId: RUN, cwd: directory });
const verified = () => buildCliVerify({ sessionId: RUN, skipGit: true, directory, nowMs: NOW_MS });

describe("the receipt the session-end hook stores", () => {
  it.each([
    ["event", {}, 3],
    ["edit", { toolName: "Edit", fileId: "b".repeat(64) }, 10_103],
  ])("counts the edits and checks after the 10,000th %s", (_what, fields, editCalls) => {
    append(
      start(0),
      edit(1),
      check(2, true),
      ...Array.from({ length: 10_100 }, (_, index) => call(index + 3, fields)),
      edit(10_200),
      edit(10_201),
      check(10_202, false),
    );
    expect(hookEvent()?.receipt).toMatchObject({
      status: "unverified",
      editCalls,
      verificationRunsTotal: 2,
      verificationRunsPassed: 1,
      lastVerificationPassed: false,
      unverifiedEditsAfterCheck: editCalls - 1,
    });
  });

  it("goes by when things happened, not by when they were stored", () => {
    // The hooks of parallel calls store them in any order, and a resumed run starts twice.
    append(
      edit(5),
      check(3, true),
      { ...edit(1), at: at(1).replace(".000Z", "Z") },
      start(4, "c".repeat(64)),
      check(2, false),
      start(0),
    );
    expect(hookEvent()).toMatchObject({
      repoId: "c".repeat(64),
      repoLabel: "second",
      receipt: {
        status: "stale_verification",
        editCalls: 2,
        verificationRunsPassed: 1,
        unverifiedEditsAfterCheck: 1,
      },
    });
    expect(hookEvent()?.receipt).toEqual(verified()?.receipt);
  });

  it("belongs to no repository when the run stored no start and no delta", () => {
    append(edit(1), check(2, true));
    expect(hookEvent()).toMatchObject({ repoId: NON_REPO_PROJECT_ID, receipt: { status: "clean" } });
  });
});

describe("the rows of a run", () => {
  it("are read without the calls that nothing here looks at", () => {
    append(
      start(0),
      call(1, {}),
      edit(2),
      call(3, { toolName: "Bash" }),
      check(4, false),
      call(5, { toolName: "Bash", undoKind: "restore" }),
      start(0, REPO, "run-2"),
      edit(6, undefined, "run-2"),
    );
    const database = openLocalHistory(directory);
    try {
      const ids = (kinds: string[]) =>
        [...runPayloadsIn(database, RUN, kinds)].map((row) => (row as SessionEvent).eventId);
      expect(ids([])).toEqual(["run-1-call-2", "run-1-call-4", "run-1-call-5"]);
      expect(ids(["session.start"])[0]).toBe("run-1-start-0");
      const rows = runPayloadsIn(database, RUN, []);
      rows.next();
      append(edit(7));
      expect([...rows]).toHaveLength(2);
    } finally {
      database.close();
    }
  });
});
