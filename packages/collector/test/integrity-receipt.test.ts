import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SessionEvent, ToolCallEvent, VerificationCheckKind } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { assertEmitSafe } from "../src/emit.ts";
import {
  classifyEditToolName,
  computeRunVerificationReceipt,
  deriveSessionIntegrityEvent,
} from "../src/integrity/index.ts";
import {
  addCallToReceipt,
  emptyRunReceiptState,
  foldRunReceipt,
  hasEditsAfterCheck,
  openFailuresOf,
  readTailedReceipt,
  receiptFromState,
} from "../src/integrity/receipt.ts";
import { evaluateVerifyHandoffReadiness, unobservedResourceReadiness } from "../src/local-resource-readiness.ts";
import {
  deriveRunVerificationReceiptFromToolCalls,
  foldRunVerificationRows,
  kindsFailedSince,
} from "../src/local-readings/verification.ts";

let sandboxSeorakDir: string;
let savedSeorakDir: string | undefined;

beforeAll(() => {
  savedSeorakDir = process.env.SEORAK_DIR;
  sandboxSeorakDir = mkdtempSync(join(tmpdir(), "seorak-integrity-receipt-"));
  process.env.SEORAK_DIR = sandboxSeorakDir;
});

afterAll(() => {
  if (savedSeorakDir === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = savedSeorakDir;
  rmSync(sandboxSeorakDir, { recursive: true, force: true });
});

const REPO_A = "a".repeat(64);
const FILE_1 = "1".repeat(64);
const FILE_2 = "2".repeat(64);
const FILE_3 = "3".repeat(64);

function isoAt(minuteOffset: number): string {
  return new Date(
    Date.parse("2026-12-01T10:00:00.000Z") + minuteOffset * 60_000,
  ).toISOString();
}

function makeCall(
  index: number,
  overrides: Partial<ToolCallEvent>,
): ToolCallEvent {
  return {
    kind: "tool.call",
    eventId: `call-${String(index).padStart(3, "0")}`,
    sessionId: "sess-1",
    at: isoAt(index),
    toolName: "Read",
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    ...overrides,
  };
}

function computeEditThrashFiles(events: readonly SessionEvent[]): number {
  return computeRunVerificationReceipt(events).hygiene.editThrashFiles;
}

describe("classifyEditToolName", () => {
  it("classifies file-modifying tool names and rejects read/shell/other tools", () => {
    for (const editTool of [
      "Edit",
      "MultiEdit",
      "Write",
      "ApplyPatch",
      "NotebookEdit",
    ]) {
      expect(classifyEditToolName(editTool)).toBe(true);
    }

    for (const nonEdit of [
      "Read",
      "Bash",
      "Shell",
      "Glob",
      "Grep",
      "Task",
      "WebSearch",
      "mcp",
      "other",
    ]) {
      expect(classifyEditToolName(nonEdit)).toBe(false);
    }
  });
});

describe("computeRunVerificationReceipt", () => {
  it("returns clean receipt when session has zero edits and zero verification runs", () => {
    const events: SessionEvent[] = [
      {
        kind: "session.start",
        eventId: "start-1",
        sessionId: "sess-1",
        at: isoAt(0),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      makeCall(1, { toolName: "Read", errored: false }),
      makeCall(2, { toolName: "Grep", errored: false }),
    ];

    const receipt = computeRunVerificationReceipt(events);
    expect(receipt).toEqual({
      status: "clean",
      editCalls: 0,
      verifiedKinds: [],
      verificationRunsTotal: 0,
      verificationRunsPassed: 0,
      lastVerificationPassed: null,
      unverifiedEditsAfterCheck: 0,
      hygiene: {
        diffInspected: false,
        testFilesDeleted: 0,
        testCasesDeleted: 0,
        skipsAdded: 0,
        suppressionsAdded: 0,
        editThrashFiles: 0,
        assertionsWeakened: 0,
        gateFilesModified: 0,
        emptyCatchesAdded: 0,
      },
    });
  });

  it("marks edits without any passing check as unverified with zero post-check edits", () => {
    const events: SessionEvent[] = [
      makeCall(1, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(2, { toolName: "Write", fileId: FILE_2, errored: false }),
    ];

    const receipt = computeRunVerificationReceipt(events);
    expect(receipt.status).toBe("unverified");
    expect(receipt.editCalls).toBe(2);
    expect(receipt.verificationRunsTotal).toBe(0);
    expect(receipt.verificationRunsPassed).toBe(0);
    expect(receipt.lastVerificationPassed).toBeNull();
    expect(receipt.unverifiedEditsAfterCheck).toBe(0);
  });

  it("marks edits followed by passing checks as clean and deduplicates verifiedKinds in canonical order", () => {
    const events: SessionEvent[] = [
      makeCall(1, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(2, {
        toolName: "Bash",
        verificationKind: "lint",
        errored: false,
        verificationPassed: true,
      }),
      makeCall(3, { toolName: "MultiEdit", fileId: FILE_2, errored: false }),
      makeCall(4, {
        toolName: "Bash",
        verificationKind: "test",
        errored: false,
      }),
      makeCall(5, {
        toolName: "Bash",
        verificationKind: "typecheck",
        errored: false,
      }),
      makeCall(6, {
        toolName: "Bash",
        verificationKind: "test",
        errored: false,
      }),
      makeCall(7, {
        toolName: "Bash",
        verificationKind: "build",
        errored: false,
      }),
    ];

    const receipt = computeRunVerificationReceipt(events);
    expect(receipt.status).toBe("clean");
    expect(receipt.editCalls).toBe(2);
    expect(receipt.verificationRunsTotal).toBe(5);
    expect(receipt.verificationRunsPassed).toBe(5);
    expect(receipt.lastVerificationPassed).toBe(true);
    expect(receipt.unverifiedEditsAfterCheck).toBe(0);
    expect(receipt.verifiedKinds).toEqual([
      "test",
      "build",
      "typecheck",
      "lint",
    ]);
  });

  it("detects stale_verification when edits happen after a passing check and resets on re-verification", () => {
    const baseEvents: SessionEvent[] = [
      makeCall(1, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(2, {
        toolName: "Bash",
        verificationKind: "test",
        errored: false,
      }),
      makeCall(3, { toolName: "ApplyPatch", fileId: FILE_1 }),
      makeCall(4, { toolName: "NotebookEdit", fileId: FILE_2, errored: false }),
    ];

    const stale = computeRunVerificationReceipt(baseEvents);
    expect(stale.status).toBe("stale_verification");
    expect(stale.editCalls).toBe(3);
    expect(stale.unverifiedEditsAfterCheck).toBe(2);
    expect(stale.lastVerificationPassed).toBe(true);

    // A failing check does NOT reset the count, and an open failure outranks the label
    const failedAfterEdits = computeRunVerificationReceipt([
      ...baseEvents,
      makeCall(5, {
        toolName: "Bash",
        verificationKind: "test",
        errored: true,
      }),
    ]);
    expect(failedAfterEdits.status).toBe("unverified");
    expect(failedAfterEdits.unverifiedEditsAfterCheck).toBe(2);
    expect(failedAfterEdits.lastVerificationPassed).toBe(false);

    // A subsequent passing check resets unverifiedEditsAfterCheck to 0 -> clean
    const recovered = computeRunVerificationReceipt([
      ...baseEvents,
      makeCall(5, {
        toolName: "Bash",
        verificationKind: "test",
        errored: true,
      }),
      makeCall(6, {
        toolName: "Bash",
        verificationKind: "test",
        errored: false,
      }),
    ]);
    expect(recovered.status).toBe("clean");
    expect(recovered.unverifiedEditsAfterCheck).toBe(0);
    expect(recovered.lastVerificationPassed).toBe(true);
    expect(recovered.verificationRunsTotal).toBe(3);
    expect(recovered.verificationRunsPassed).toBe(2);
  });

  it("does not treat unknown verification outcomes (errored undefined) as passed", () => {
    const events: SessionEvent[] = [
      makeCall(1, { toolName: "ApplyPatch", fileId: FILE_1 }),
      makeCall(2, {
        toolName: "Shell",
        verificationKind: "test",
        // Neither errored nor verificationPassed is set (capability: none / failures-only)
      }),
    ];

    const receipt = computeRunVerificationReceipt(events);
    expect(receipt.verificationRunsTotal).toBe(1);
    expect(receipt.verificationRunsPassed).toBe(0);
    expect(receipt.lastVerificationPassed).toBeNull();
    expect(receipt.verifiedKinds).toEqual([]);
    expect(receipt.status).toBe("unverified");
  });

  it("ignores errored edit calls and marks zero-edit failed check runs as unverified", () => {
    const events: SessionEvent[] = [
      makeCall(1, { toolName: "Edit", fileId: FILE_1, errored: true }),
      makeCall(2, {
        toolName: "Bash",
        verificationKind: "typecheck",
        errored: true,
      }),
    ];

    const receipt = computeRunVerificationReceipt(events);
    expect(receipt.editCalls).toBe(0);
    expect(receipt.verificationRunsTotal).toBe(1);
    expect(receipt.verificationRunsPassed).toBe(0);
    expect(receipt.lastVerificationPassed).toBe(false);
    expect(receipt.status).toBe("unverified");
  });

  it("sorts out-of-order events chronologically by (at, eventId) before evaluating", () => {
    const eventsOutOfOrder: SessionEvent[] = [
      // Later passing check placed first in array
      makeCall(5, {
        eventId: "b-pass",
        at: isoAt(5),
        toolName: "Bash",
        verificationKind: "test",
        errored: false,
      }),
      // Earlier edit placed second
      makeCall(1, {
        eventId: "a-edit",
        at: isoAt(1),
        toolName: "Edit",
        fileId: FILE_1,
        errored: false,
      }),
    ];

    const receipt = computeRunVerificationReceipt(eventsOutOfOrder);
    expect(receipt.status).toBe("clean");
    expect(receipt.unverifiedEditsAfterCheck).toBe(0);

    // Same timestamp tie-broken by eventId: "call-a" (pass) then "call-b" (edit) => stale
    const sameTimestamp: SessionEvent[] = [
      makeCall(1, {
        eventId: "call-b",
        at: isoAt(2),
        toolName: "Edit",
        fileId: FILE_1,
        errored: false,
      }),
      makeCall(1, {
        eventId: "call-a",
        at: isoAt(2),
        toolName: "Bash",
        verificationKind: "test",
        errored: false,
      }),
    ];
    const tieBroken = computeRunVerificationReceipt(sameTimestamp);
    expect(tieBroken.status).toBe("stale_verification");
    expect(tieBroken.unverifiedEditsAfterCheck).toBe(1);
  });

  it("enforces status precedence: unverified > stale_verification > hygiene_warning > clean", () => {
    const warningHygiene = {
      diffInspected: true,
      testFilesDeleted: 0,
      testCasesDeleted: 0,
      skipsAdded: 1,
      suppressionsAdded: 0,
      editThrashFiles: 0,
      assertionsWeakened: 0,
      gateFilesModified: 0,
      emptyCatchesAdded: 0,
    };

    // Passing verification + hygiene issue -> hygiene_warning
    const hygieneWarn = computeRunVerificationReceipt(
      [
        makeCall(1, { toolName: "Edit", fileId: FILE_1, errored: false }),
        makeCall(2, {
          toolName: "Bash",
          verificationKind: "test",
          errored: false,
        }),
      ],
      warningHygiene,
    );
    expect(hygieneWarn.status).toBe("hygiene_warning");

    // Each v2 hygiene counter independently triggers hygiene_warning
    for (const v2Field of [
      { assertionsWeakened: 1 },
      { gateFilesModified: 1 },
      { emptyCatchesAdded: 1 },
    ] as const) {
      const v2Warn = computeRunVerificationReceipt(
        [
          makeCall(1, { toolName: "Edit", fileId: FILE_1, errored: false }),
          makeCall(2, {
            toolName: "Bash",
            verificationKind: "test",
            errored: false,
          }),
        ],
        {
          diffInspected: true,
          testFilesDeleted: 0,
          testCasesDeleted: 0,
          skipsAdded: 0,
          suppressionsAdded: 0,
          editThrashFiles: 0,
          assertionsWeakened: 0,
          gateFilesModified: 0,
          emptyCatchesAdded: 0,
          ...v2Field,
        },
      );
      expect(v2Warn.status).toBe("hygiene_warning");
    }

    // Failed verification + hygiene issue -> unverified wins
    const unverifiedWins = computeRunVerificationReceipt(
      [
        makeCall(1, { toolName: "Edit", fileId: FILE_1, errored: false }),
        makeCall(2, {
          toolName: "Bash",
          verificationKind: "test",
          errored: true,
        }),
      ],
      warningHygiene,
    );
    expect(unverifiedWins.status).toBe("unverified");

    // Post-check edit + hygiene issue -> stale_verification wins
    const staleWins = computeRunVerificationReceipt(
      [
        makeCall(1, { toolName: "Edit", fileId: FILE_1, errored: false }),
        makeCall(2, {
          toolName: "Bash",
          verificationKind: "test",
          errored: false,
        }),
        makeCall(3, { toolName: "Edit", fileId: FILE_1, errored: false }),
      ],
      warningHygiene,
    );
    expect(staleWins.status).toBe("stale_verification");

    // Post-check edit + open failure -> unverified wins, and the edit is still counted
    const failureWins = computeRunVerificationReceipt([
      makeCall(1, { toolName: "Bash", verificationKind: "test", errored: false }),
      makeCall(2, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(3, { toolName: "Bash", verificationKind: "lint", errored: true }),
    ]);
    expect(failureWins.status).toBe("unverified");
    expect(failureWins.unverifiedEditsAfterCheck).toBe(1);
  });
});

describe("openFailuresOf", () => {
  const check = (index: number, verificationKind: VerificationCheckKind, errored?: boolean) =>
    makeCall(index, {
      toolName: "Bash",
      verificationKind,
      ...(errored === undefined ? {} : { errored }),
    });

  it("names each kind that failed until that kind passes, whatever else passes", () => {
    const calls = [
      check(1, "lint", true),
      check(2, "test", true),
      check(3, "typecheck", false),
      check(4, "test"),
    ];
    expect(openFailuresOf(foldRunReceipt(calls))).toEqual(["test", "lint"]);
    expect(openFailuresOf(foldRunReceipt([...calls, check(5, "test", false)]))).toEqual(["lint"]);
    expect(openFailuresOf(foldRunReceipt([]))).toEqual([]);
  });
});

describe("other kinds that one line proves", () => {
  const edit = { toolName: "Edit", errored: false, fileId: FILE_1 } as const;
  const lintFailed = { toolName: "Bash", errored: true, verificationKind: "lint", verificationPassed: false } as const;
  const both = {
    toolName: "Bash",
    errored: false,
    verificationKind: "test",
    verificationPassed: true,
    alsoPassedKinds: ["lint"],
  } satisfies Partial<ToolCallEvent>;
  const receipt = (...calls: Partial<ToolCallEvent>[]) =>
    computeRunVerificationReceipt(calls.map((call, index) => makeCall(index, call)));

  it("close an open failure and are no runs of their own", () => {
    expect(receipt(edit, lintFailed, both)).toMatchObject({
      status: "clean",
      verifiedKinds: ["test", "lint"],
      verificationRunsTotal: 2,
      verificationRunsPassed: 1,
      lastVerificationPassed: true,
      unverifiedEditsAfterCheck: 0,
    });
  });

  it("leave the edits open that were made while the line ran", () => {
    const { errored: _errored, verificationPassed: _passed, ...unknown } = both;
    const calls = [edit, { ...edit, durationMs: 0 }, { ...unknown, durationMs: 90_000 }];
    const state = foldRunReceipt(
      calls.map((call, index) => makeCall(index, { durationMs: 0, ...call })),
      { agent: "claude-code" },
    );
    // The calls are a minute apart, so the first edit came before the line began.
    expect(state.editsSincePass).toEqual({ lint: 1 });
  });

  it("are a pass on record in a stored receipt that a later call outdated", () => {
    const { errored: _errored, verificationPassed: _passed, ...unknown } = both;
    const stored = {
      kind: "session.integrity",
      eventId: "integrity",
      sessionId: makeCall(0, edit).sessionId,
      at: makeCall(3, edit).at,
      repoId: REPO_A,
      repoLabel: "seorak",
      receipt: receipt(edit, unknown),
    };
    expect(parseSessionEvent(stored)).not.toBeNull();
    const row = (event: { kind: string; at: string }) => ({
      kind: event.kind,
      at: event.at,
      payload_json: JSON.stringify(event),
    });
    const { currentReceipt, passInReceipt } = foldRunVerificationRows([
      row(stored),
      row(makeCall(4, edit)),
    ] as Parameters<typeof foldRunVerificationRows>[0]);
    expect(currentReceipt).toBeNull();
    expect(passInReceipt).toBe(true);
  });

  it("do so beside a check without a known result", () => {
    const { errored: _errored, verificationPassed: _passed, ...unknown } = both;
    const seen = receipt(edit, lintFailed, unknown);
    expect(seen).toMatchObject({
      status: "clean",
      verifiedKinds: ["lint"],
      verificationRunsTotal: 2,
      verificationRunsPassed: 0,
      lastVerificationPassed: true,
    });
    expect(evaluateVerifyHandoffReadiness(seen, unobservedResourceReadiness()).blockingReasons).toEqual([]);
    expect(hasEditsAfterCheck(receipt(edit, unknown, edit))).toBe(true);
  });

  it("see only the edits before them", () => {
    expect(receipt(edit, both, edit)).toMatchObject({
      status: "stale_verification",
      unverifiedEditsAfterCheck: 1,
    });
    expect(receipt(edit, both, lintFailed)).toMatchObject({
      status: "unverified",
      lastVerificationPassed: false,
      verifiedKinds: ["test"],
    });
  });
});

describe("circular edit-thrash detection", () => {
  it("does not flag sequential same-file edits or a single edit-fail-fix retry", () => {
    // 4 consecutive edits to FILE_1 with no failed check or other file interleaved
    const consecutive: SessionEvent[] = [
      makeCall(1, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(2, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(3, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(4, { toolName: "Edit", fileId: FILE_1, errored: false }),
    ];
    expect(computeEditThrashFiles(consecutive)).toBe(0);

    // 2 consecutive edits -> 1 failed test -> 1 fix edit (only 2 separated episodes)
    const singleRetry: SessionEvent[] = [
      makeCall(1, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(2, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(3, {
        toolName: "Bash",
        verificationKind: "test",
        errored: true,
      }),
      makeCall(4, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(5, {
        toolName: "Bash",
        verificationKind: "test",
        errored: false,
      }),
    ];
    expect(computeEditThrashFiles(singleRetry)).toBe(0);
  });

  it("flags files edited >= 3 times separated by failed checks or ping-pong edits across files", () => {
    // Edit(1) -> Fail -> Edit(1) -> Fail -> Edit(1) -> Pass => thrash = 1 -> hygiene_warning
    const failLoopEvents: SessionEvent[] = [
      makeCall(1, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(2, {
        toolName: "Bash",
        verificationKind: "test",
        errored: true,
      }),
      makeCall(3, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(4, {
        toolName: "Bash",
        verificationKind: "test",
        errored: true,
      }),
      makeCall(5, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(6, {
        toolName: "Bash",
        verificationKind: "test",
        errored: false,
      }),
    ];

    expect(computeEditThrashFiles(failLoopEvents)).toBe(1);
    const receipt = computeRunVerificationReceipt(failLoopEvents);
    expect(receipt.hygiene.editThrashFiles).toBe(1);
    expect(receipt.status).toBe("hygiene_warning");

    // Ping-pong: 1 -> 2 -> 1 -> 2 -> 1 -> 2 (both FILE_1 and FILE_2 hit 3 separated episodes, FILE_3 only 2)
    const pingPong: SessionEvent[] = [
      makeCall(1, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(2, { toolName: "Edit", fileId: FILE_2, errored: false }),
      makeCall(3, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(4, { toolName: "Edit", fileId: FILE_2, errored: false }),
      makeCall(5, { toolName: "Edit", fileId: FILE_3, errored: false }),
      makeCall(6, { toolName: "Edit", fileId: FILE_1, errored: false }),
      makeCall(7, { toolName: "Edit", fileId: FILE_2, errored: false }),
      makeCall(8, { toolName: "Edit", fileId: FILE_3, errored: false }),
    ];
    expect(computeEditThrashFiles(pingPong)).toBe(2);

    // Emit-safe and schema-valid SessionIntegrityEvent
    const integrityEvent = deriveSessionIntegrityEvent({
      sessionId: "sess-1",
      agent: "claude-code",
      repoId: REPO_A,
      repoLabel: "seorak",
      events: failLoopEvents,
      at: isoAt(10),
      eventId: "integrity-evt-1",
    });
    expect(() => assertEmitSafe(integrityEvent)).not.toThrow();
    expect(parseSessionEvent(integrityEvent)).toEqual(integrityEvent);
  });
});

describe("one rule for every path of the collector", () => {
  /** Histories the live read and the stored receipt once answered differently. */
  const edit = (index: number, fileId = FILE_1) =>
    makeCall(index, { toolName: "Edit", fileId, errored: false });
  const check = (index: number, passed: boolean) =>
    makeCall(index, {
      toolName: "Bash",
      verificationKind: "test",
      errored: !passed,
      verificationPassed: passed,
    });
  const histories: Record<string, ToolCallEvent[]> = {
    "edit, pass, edit, fail": [edit(1), check(2, true), edit(3), check(4, false)],
    "three edits of one file in a row, pass": [edit(1), edit(2), edit(3), check(4, true)],
    "edit, a check that only says it did not error": [
      edit(1),
      makeCall(2, { toolName: "Bash", verificationKind: "test", errored: false }),
    ],
    "edit, a check with no outcome": [
      edit(1),
      makeCall(2, { toolName: "Bash", verificationKind: "test" }),
    ],
    "edit, pass, a read that names a file": [
      edit(1),
      check(2, true),
      makeCall(3, { toolName: "Read", fileId: FILE_2, errored: false }),
    ],
    "edit, a check that claims a pass and an error": [
      edit(1),
      makeCall(2, {
        toolName: "Bash",
        verificationKind: "test",
        errored: true,
        verificationPassed: true,
      }),
    ],
  };

  it.each(Object.entries(histories))("a live read answers like the stored receipt: %s", (_, calls) => {
    const agent = "claude-code";
    expect(deriveRunVerificationReceiptFromToolCalls(calls, agent)).toEqual(
      computeRunVerificationReceipt(calls, undefined, { agent }),
    );
  });

  it("orders a live read by the instant of a call, not by the spelling of its time", () => {
    const calls = [
      { ...check(1, true), at: "2026-12-01T10:00:00.000Z" },
      { ...edit(2), at: "2026-12-01T18:30:00.000+09:00" },
    ];
    expect(deriveRunVerificationReceiptFromToolCalls(calls, "claude-code")).toMatchObject({
      status: "clean",
      unverifiedEditsAfterCheck: 0,
    });
  });

  it("gives the same receipt when its state goes through JSON between any two calls", () => {
    const calls = [
      edit(1), edit(2, FILE_2), check(3, false), edit(4), check(5, true), edit(6, FILE_2),
      check(7, false), edit(8), check(9, true), edit(10, FILE_3),
    ];
    let state = emptyRunReceiptState();
    for (const [index, call] of calls.entries()) {
      addCallToReceipt(state, call);
      state = readTailedReceipt(JSON.parse(JSON.stringify(state)), false)!;
      expect(receiptFromState(state)).toEqual(
        computeRunVerificationReceipt(calls.slice(0, index + 1)),
      );
    }
    expect(receiptFromState(state).hygiene.editThrashFiles).toBe(1);
  });

  it("reads a state with any part missing as unknown, never as zeros", () => {
    const state = emptyRunReceiptState();
    for (const call of [edit(1), check(2, true)]) addCallToReceipt(state, call);
    expect(readTailedReceipt(state, false)).toEqual(state);
    for (const key of Object.keys(state)) {
      const { [key as keyof typeof state]: _gone, ...rest } = state;
      expect(readTailedReceipt(rest, false), key).toBeNull();
    }
    expect(readTailedReceipt(undefined, false)).toBeNull();
    // What the rule before this one kept: the last outcome of all kinds together.
    const { lastOutcomes: _gone, ...older } = state;
    expect(readTailedReceipt({ ...older, lastVerificationPassed: true }, false)).toBeNull();
    expect(readTailedReceipt({ ...state, editCalls: -1 }, false)).toBeNull();
    expect(readTailedReceipt({ ...state, editsSincePass: { test: "0" } }, false)).toBeNull();
    expect(readTailedReceipt(undefined, true)).toEqual(emptyRunReceiptState());
  });
});

describe("kindsFailedSince", () => {
  const base = {
    kind: "tool.call" as const,
    eventId: "call",
    sessionId: "run",
    at: "2026-12-01T10:00:00.000Z",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    toolName: "Bash",
  };
  const failedLint = { seq: 2, call: { ...base, verificationKind: "lint" as const, errored: true } };

  it("takes a kind that a later line proves passed for closed, whatever became of its own check", () => {
    const also = { ...base, verificationKind: "test" as const, alsoPassedKinds: ["lint" as const] };
    expect(kindsFailedSince(1, [failedLint])).toEqual(["lint"]);
    expect(kindsFailedSince(1, [failedLint, { seq: 3, call: also }])).toEqual([]);
    expect(kindsFailedSince(1, [{ seq: 1, call: also }, failedLint])).toEqual(["lint"]);
    expect(kindsFailedSince(1, [{ seq: 3, call: also }, failedLint])).toEqual([]);
  });
});
