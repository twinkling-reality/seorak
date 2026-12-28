/**
 * The permanent output pin for the two window folds, the overview and the
 * developer model.
 *
 * The parity tests say the folds agree with the worker, and only for the fields
 * the two planes share. Nothing said that a refactor of a fold leaves its answer
 * alone, down to the order of its rows and the last digit of a sum, and that is
 * the only thing a reader of the numbers cares about.
 *
 * Every digest below was recorded from the folds BEFORE they were restructured.
 * A change to how a fold reads or splits its work must leave all of them alone,
 * so a digest that moves is a number that moved: find out which one instead of
 * recording the new digest. Only a deliberate change to what a stat means, to the
 * shared price list, or to the snapshot contract may move them, and the digests
 * per field are there to show that nothing else moved with it. The bulk of the
 * history comes from the benchmark's generator, so what that seeds is pinned too.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  NON_REPO_PROJECT_ID,
  type MachineLoadEvent,
  type OverviewSnapshot,
  type SessionEvent,
  type SessionStartEvent,
  type ToolCallEvent,
  type UsagePartial,
} from "@seorak/types";
import { seedSyntheticLocalHistory } from "../scripts/bench-local-history-scale.mjs";
import {
  buildLocalDeveloperModelOn,
  buildLocalOverviewProjectionOn,
  type LocalOverviewProjection,
} from "../src/local-projection.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { storedAsRecorded } from "./support/stored-as-recorded.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RANGES = [7, 30, 90] as const;
type RangeDays = (typeof RANGES)[number];

/** Twenty past the hour, so that every window starts inside a machine hour. */
const NOW = Date.parse("2026-12-15T18:20:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

const SCRATCH_REPO = "1".repeat(64);
const DOWNLOADS_REPO = "2".repeat(64);
const ARCHIVED_REPO = "3".repeat(64);
const SWEPT_ONLY_REPO = "4".repeat(64);
const CARRIER_REPO = "5".repeat(64);
const NEVER_REPO_IDS = new Set([SCRATCH_REPO, DOWNLOADS_REPO]);
const ARCHIVED_REPO_IDS = new Set([ARCHIVED_REPO]);

/**
 * Takes every `partial` and `previousPartial` out of a finished answer and gives back the one of its period. The
 * recording is from before the fields, so its bytes go on pinning everything else.
 */
function liftMarks(snapshot: OverviewSnapshot): UsagePartial | null {
  const { partial = null } = snapshot.usage;
  const strip = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return;
    delete (value as { partial?: unknown }).partial;
    delete (value as { previousPartial?: unknown }).previousPartial;
    for (const item of Object.values(value)) strip(item);
  };
  strip(snapshot);
  return partial;
}

/* -------------------------------------------------------------------------- */
/* The cases the synthetic history lacks                                       */
/* -------------------------------------------------------------------------- */

let eventCounter = 0;
const nextId = (): string => `pin-${String(eventCounter++).padStart(5, "0")}`;

function start(
  sessionId: string,
  atMs: number,
  repoId: string,
  repoLabel: string,
  agent = "claude-code",
): SessionEvent {
  return {
    kind: "session.start",
    eventId: nextId(),
    sessionId,
    at: iso(atMs),
    repoId,
    repoLabel,
    agent,
    agentVersion: "1.0.0",
  };
}

function edit(sessionId: string, atMs: number, file: string, lines: number): SessionEvent {
  const usage = {
    inputTokens: 1_000 + lines,
    outputTokens: 210,
    cacheReadTokens: 333,
    cacheWriteTokens: 71,
    costUsd: 0.007,
  };
  return {
    kind: "tool.call",
    eventId: nextId(),
    sessionId,
    at: iso(atMs),
    toolName: "Edit",
    ...usage,
    errored: false,
    models: [{ model: "claude-sonnet-4-5", ...usage }],
    linesAdded: lines,
    linesRemoved: 1,
    fileId: createHash("sha256").update(`file:${file}`).digest("hex"),
    dirId: createHash("sha256").update("dir:pin").digest("hex"),
    fileCategory: "source",
    fileLabel: file,
    dirLabel: "pin",
    fileLanguage: "typescript",
  };
}

/** A call by a tool whose money rides the session carrier, so it carries none. */
function carrierCall(sessionId: string, atMs: number): SessionEvent {
  return {
    kind: "tool.call",
    eventId: nextId(),
    sessionId,
    at: iso(atMs),
    toolName: "Shell",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  };
}

/** A cumulative carrier snapshot over one priced and one unpriced model. */
function carrier(sessionId: string, atMs: number, step: number): SessionEvent {
  return {
    kind: "session.tokens",
    eventId: nextId(),
    sessionId,
    at: iso(atMs),
    models: [
      {
        model: "gpt-5.1-codex",
        inputTokens: 10_007 * step,
        outputTokens: 1_301 * step,
        cacheReadTokens: 2_503 * step,
        cacheWriteTokens: 0,
      },
      {
        model: "not-on-the-price-list",
        inputTokens: 503 * step,
        outputTokens: 101 * step,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    ],
  };
}

/** Sessions whose cumulative totals cross the first instant of a window. */
function carrierCases(): SessionEvent[] {
  const events: SessionEvent[] = [];
  // Twice each range too, because the prior window seeds its own totals.
  for (const days of [7, 14, 30, 60, 90, 180]) {
    const edgeMs = NOW - days * DAY;
    const straddling = `carrier-straddles-${days}d`;
    events.push(
      start(straddling, edgeMs - 2 * HOUR, CARRIER_REPO, "carrier", "codex"),
      carrierCall(straddling, edgeMs - 90 * MINUTE),
      carrier(straddling, edgeMs - HOUR, 1),
      carrierCall(straddling, edgeMs + 30 * MINUTE),
      carrier(straddling, edgeMs + 31 * MINUTE, 3),
      carrier(straddling, edgeMs + 40 * MINUTE, 4),
    );
    // Stopped before the window, and re-shipped its totals inside it.
    const reshipped = `carrier-reshipped-${days}d`;
    events.push(
      start(reshipped, edgeMs - 3 * HOUR, CARRIER_REPO, "carrier", "codex"),
      carrierCall(reshipped, edgeMs - 2 * HOUR),
      carrier(reshipped, edgeMs - 2 * HOUR, 2),
      carrier(reshipped, edgeMs + 5 * HOUR, 5),
    );
  }
  return events;
}

function projectCases(): SessionEvent[] {
  const events: SessionEvent[] = [];
  for (const [index, [repoId, label]] of [
    [SCRATCH_REPO, "scratch"],
    [DOWNLOADS_REPO, "downloads"],
    [ARCHIVED_REPO, "old-service"],
  ].entries()) {
    // One session in each window, and one in the 7 day prior window.
    for (const daysAgo of [2, 9, 25, 75]) {
      const id = `project-${label}-${daysAgo}`;
      const startMs = NOW - daysAgo * DAY - index * HOUR;
      events.push(
        start(id, startMs, repoId!, label!),
        edit(id, startMs + MINUTE, `${label}.ts`, 11 + index),
        edit(id, startMs + 2 * MINUTE, "shared.ts", 5),
        {
          kind: "session.end",
          eventId: nextId(),
          sessionId: id,
          at: iso(startMs + 10 * MINUTE),
          reason: "other",
        },
      );
    }
  }
  for (const daysAgo of [1, 2, 9, 40]) {
    for (const [repoId, repoLabel, commits] of [
      [ARCHIVED_REPO, "old-service", daysAgo],
      [SWEPT_ONLY_REPO, "swept-only", 0],
    ] as const) {
      events.push({
        kind: "git.momentum",
        eventId: nextId(),
        sessionId: "daemon-momentum",
        at: iso(NOW - daysAgo * DAY - 3 * HOUR),
        repoId,
        repoLabel,
        gitContext: "clean",
        windowDays: 7,
        commits,
        filesTouched: commits * 3,
        linesAdded: commits * 40,
        linesDeleted: commits * 7,
        generatedLinesExcluded: commits,
      });
    }
  }
  return events;
}

/** Waiting, compaction, and turns, with one session waiting across the 7 day edge. */
function waitingCases(): SessionEvent[] {
  return [
    ["waits-yesterday", NOW - DAY],
    ["waits-across-7d", NOW - 7 * DAY - 4 * MINUTE],
  ].flatMap(([id, startMs]): SessionEvent[] => {
    const sessionId = String(id);
    const step = (minutes: number) => ({
      eventId: nextId(),
      sessionId,
      at: iso(Number(startMs) + minutes * MINUTE),
    });
    return [
      start(sessionId, Number(startMs), CARRIER_REPO, "carrier"),
      { kind: "session.prompt", ...step(1) },
      edit(sessionId, Number(startMs) + 2 * MINUTE, "waits.ts", 9),
      { kind: "session.notification", ...step(3), notificationType: "permission_prompt" },
      edit(sessionId, Number(startMs) + 7 * MINUTE, "waits.ts", 4),
      { kind: "session.compact", ...step(8), trigger: "auto" },
      { kind: "session.turn", ...step(9), outcome: "completed" },
      { kind: "session.prompt", ...step(15) },
      edit(sessionId, Number(startMs) + 16 * MINUTE, "waits.ts", 2),
      { kind: "session.turn", ...step(17), outcome: "failed" },
      { kind: "session.end", ...step(18), reason: "logout" },
    ];
  });
}

function liveCases(): SessionEvent[] {
  return [
    start("live-stuck", NOW - 50 * MINUTE, ARCHIVED_REPO, "old-service"),
    edit("live-stuck", NOW - 12 * MINUTE, "stuck.ts", 3),
    start("live-active", NOW - 8 * MINUTE, SCRATCH_REPO, "scratch"),
    edit("live-active", NOW - 5_000, "active.ts", 6),
  ];
}

const STUDIO = "dev-studio";

function studioLoad(
  hourMs: number,
  atMs: number,
  weight: number,
  eventId = nextId(),
): MachineLoadEvent {
  return {
    kind: "machine.load",
    eventId,
    sessionId: `machine:${STUDIO}`,
    at: iso(atMs),
    deviceId: STUDIO,
    bucket: iso(hourMs),
    hardware: {
      chip: "AMD Ryzen 9 7950X",
      physicalCores: 16,
      logicalCores: 32,
      memoryBytes: 137_438_953_472,
      platform: "linux",
      arch: "x64",
    },
    latestLoad1m: weight,
    latestSwapUsedBytes: null,
    observedSeconds: 1_200,
    saturatedSeconds: 60,
    peakLoad1m: 30 + weight,
    peakAt: iso(atMs),
    peakSwapBytes: null,
    unattributedCoreSeconds: weight * 0.1,
    byProject: [SCRATCH_REPO, DOWNLOADS_REPO, SWEPT_ONLY_REPO].map((repoId, index) => ({
      repoId,
      repoLabel: ["scratch", "downloads", "caf\u00e9 \u6771\u4eac"][index]!,
      loggedCoreSeconds: weight * 0.7,
      unloggedCoreSeconds: weight * 0.2,
      peakCores: weight / (index + 1),
      peakMemoryBytes: index === 0 ? null : 1_000_000 * weight,
      saturatedSeconds: 30,
    })),
    byAgent: [{ agent: "claude-code", coreSeconds: weight * 0.7, peakCores: weight }],
    saturationWindows: [
      {
        startedAt: iso(atMs - MINUTE),
        endedAt: iso(atMs),
        durationSeconds: 60,
        peakLoad1m: 30 + weight,
        avgLoad1m: 33.3,
        peakSwapBytes: null,
        repoIds: [SCRATCH_REPO, SWEPT_ONLY_REPO],
        agents: ["claude-code"],
      },
    ],
  };
}

function studioCommand(
  run: string,
  startMs: number,
  atMs: number,
  endedAt: string | null,
): SessionEvent {
  return {
    kind: "machine.command",
    eventId: nextId(),
    sessionId: "live-stuck",
    at: iso(atMs),
    deviceId: STUDIO,
    commandRunId: run,
    command: "node:vitest",
    startedAt: iso(startMs),
    endedAt,
    durationSeconds: (atMs - startMs) / 1_000,
    avgCores: 6.3,
    peakCores: 9.1,
    peakMemoryBytes: 2_147_483_648,
    cpuCores: 32,
    load1mAtStart: 12.5,
    startedIntoFullMachine: true,
    ranDuringSaturation: true,
    repoId: DOWNLOADS_REPO,
    repoLabel: "downloads",
    joinedSessionId: "live-stuck",
    agent: "claude-code",
  };
}

/** A second computer, with the re-sends that decide which snapshot of an hour wins. */
function machineCases(): SessionEvent[] {
  const events: SessionEvent[] = [];
  for (const [index, days] of RANGES.entries()) {
    const edgeMs = NOW - days * DAY;
    const hourMs = Math.floor(edgeMs / HOUR) * HOUR;
    // The hour before the window, closed just inside the hour the window starts in.
    events.push(studioLoad(hourMs - HOUR, hourMs + 500, 900 + index));
    // The hour the window starts in, last sent before the window's first instant.
    events.push(studioLoad(hourMs, hourMs + 2 * MINUTE, 3 + index));
    events.push(studioLoad(hourMs, hourMs + 10 * MINUTE, 5 + index));
    if (days !== 30) events.push(studioLoad(hourMs, hourMs + HOUR - 1, 8 + index));
  }
  const recentHourMs = Math.floor(NOW / HOUR) * HOUR;
  // One instant sent twice, stored in both orders of event id.
  events.push(
    studioLoad(recentHourMs - 3 * HOUR, recentHourMs - 2 * HOUR - 1, 13, "tie-b"),
    studioLoad(recentHourMs - 3 * HOUR, recentHourMs - 2 * HOUR - 1, 17, "tie-a"),
    studioLoad(recentHourMs - 4 * HOUR, recentHourMs - 3 * HOUR - 1, 19, "tie-c"),
    studioLoad(recentHourMs - 4 * HOUR, recentHourMs - 3 * HOUR - 1, 23, "tie-d"),
  );
  // The newer snapshot stored first, and an hour closed after the next one opened.
  events.push(
    studioLoad(recentHourMs - 2 * HOUR, recentHourMs - HOUR + 700, 29),
    studioLoad(recentHourMs - HOUR, recentHourMs - HOUR + 600, 31),
    studioLoad(recentHourMs - 2 * HOUR, recentHourMs - 90 * MINUTE, 37),
  );
  const straddlingRunMs = NOW - 7 * DAY - 5 * MINUTE;
  events.push(
    studioCommand("run-across-7d", straddlingRunMs, straddlingRunMs, null),
    studioCommand(
      "run-across-7d",
      straddlingRunMs,
      straddlingRunMs + 9 * MINUTE,
      iso(straddlingRunMs + 9 * MINUTE),
    ),
    studioCommand("run-open", NOW - 6 * MINUTE, NOW - 6 * MINUTE, null),
  );
  return events;
}

/* -------------------------------------------------------------------------- */
/* A second history, small, of rows that leave something out                   */
/* -------------------------------------------------------------------------- */

const BOARD_REPO = "6".repeat(64);
const RECEIPT_REPO = "7".repeat(64);
const CODEX_REPO = "8".repeat(64);
const UNPRICED_REPO = "9".repeat(64);
const UNNAMED_REPO = "a".repeat(64);
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

const SHARED_FILE = {
  fileId: hash("file:shared"),
  dirId: hash("dir:shared"),
  linesAdded: 4,
  linesRemoved: 1,
};
const NAMED_SHARED_FILE = {
  ...SHARED_FILE,
  fileCategory: "source",
  fileLabel: "shared.ts",
  dirLabel: "lib",
} as const;
/** Named from its first edit, so the board's file stays the only one named late. */
const NAMED_FILE = {
  ...NAMED_SHARED_FILE,
  fileId: hash("file:named"),
  dirId: hash("dir:named"),
  fileLabel: "named.ts",
  dirLabel: "named",
} as const;

/** One call with the fields its case is about and nothing else. */
function call(
  sessionId: string,
  atMs: number,
  toolName: ToolCallEvent["toolName"],
  fields: Partial<ToolCallEvent> = {},
  model: string | null = "claude-sonnet-4-5",
): SessionEvent {
  const usage = {
    inputTokens: 1_000,
    outputTokens: 210,
    cacheReadTokens: 333,
    cacheWriteTokens: 71,
    costUsd: 0.007,
  };
  return {
    kind: "tool.call",
    eventId: nextId(),
    sessionId,
    at: iso(atMs),
    toolName,
    ...usage,
    ...(model === null ? {} : { models: [{ model, ...usage }] }),
    ...fields,
  };
}

/** Cumulative totals of one model: input, output, cache read, cache write. */
function totals(
  sessionId: string,
  atMs: number,
  model: string,
  [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens]: readonly [
    number,
    number,
    number,
    number,
  ],
): SessionEvent {
  return {
    kind: "session.tokens",
    eventId: nextId(),
    sessionId,
    at: iso(atMs),
    models: [{ model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }],
  };
}

function end(sessionId: string, atMs: number): SessionEvent {
  return { kind: "session.end", eventId: nextId(), sessionId, at: iso(atMs), reason: "logout" };
}

function receipt(sessionId: string, atMs: number, repoId: string): SessionEvent {
  return {
    kind: "session.integrity",
    eventId: nextId(),
    sessionId,
    at: iso(atMs),
    repoId,
    repoLabel: "receipts",
    receipt: {
      status: "clean",
      editCalls: 2,
      verifiedKinds: ["test"],
      verificationRunsTotal: 1,
      verificationRunsPassed: 1,
      lastVerificationPassed: true,
      unverifiedEditsAfterCheck: 0,
      hygiene: {
        diffInspected: true,
        testFilesDeleted: 0,
        testCasesDeleted: 0,
        skipsAdded: 0,
        suppressionsAdded: 0,
        editThrashFiles: 0,
        assertionsWeakened: 0,
        gateFilesModified: 0,
        emptyCatchesAdded: 0,
      },
    },
  };
}

/** Five sessions on one file. One of them names it, and edits before and after it do not. */
function boardCases(): SessionEvent[] {
  return [
    {
      ...start("board-now", NOW - 20 * MINUTE, BOARD_REPO, "board"),
      parentSessionId: "board-first",
      rootSessionId: "board-first",
      depth: 1,
    } as SessionEvent,
    call("board-now", NOW - 9 * MINUTE, "Edit", SHARED_FILE),
    // Its newest event is the instant of the read, which no window holds.
    {
      kind: "session.notification",
      eventId: nextId(),
      sessionId: "board-now",
      at: iso(NOW),
      notificationType: "idle_prompt",
    },
    start("board-first", NOW - 60 * MINUTE, BOARD_REPO, "board"),
    call("board-first", NOW - 30 * MINUTE, "Edit", SHARED_FILE),
    call("board-first", NOW - 2 * MINUTE, "Edit", SHARED_FILE),
    start("board-oldest", NOW - 50 * MINUTE, BOARD_REPO, "board"),
    call("board-oldest", NOW - 20 * MINUTE, "Edit", SHARED_FILE),
    start("board-second", NOW - 40 * MINUTE, BOARD_REPO, "board"),
    call("board-second", NOW - 5 * MINUTE, "Edit", NAMED_SHARED_FILE),
    // Totals from a tool whose money rides the call must not count on top of it.
    totals("board-second", NOW - 4 * MINUTE, "claude-sonnet-4-5", [80_000, 3_000, 0, 0]),
    call("board-second", NOW - 3 * MINUTE, "Edit", {
      ...NAMED_SHARED_FILE,
      fileLabel: "later-name.ts",
      dirLabel: "later-name",
    }),
    start("board-ended", NOW - 25 * MINUTE, BOARD_REPO, "board"),
    call("board-ended", NOW - 15 * MINUTE, "Edit", SHARED_FILE),
    end("board-ended", NOW - 12 * MINUTE),
  ];
}

/** Work that never said which repository it was in, in both windows. */
function noRepositoryCases(): SessionEvent[] {
  return [NOW - 2 * HOUR, NOW - 9 * DAY, NOW - 35 * DAY].flatMap((atMs) => [
    call("no-repository", atMs, "Read"),
    call("no-repository", atMs + MINUTE, "Edit", {
      fileId: hash("file:loose"),
      dirId: hash("dir:loose"),
      linesAdded: 3,
      linesRemoved: 0,
    }),
  ]);
}

function sparseCallCases(): SessionEvent[] {
  const id = "sparse-calls";
  const atMs = NOW - 26 * HOUR;
  return [
    start(id, atMs, RECEIPT_REPO, "receipts"),
    call(id, atMs + MINUTE, "Edit", { linesAdded: 7 }),
    call(id, atMs + 2 * MINUTE, "Edit", { linesRemoved: 5 }),
    call(id, atMs + 3 * MINUTE, "Edit", { fileId: hash("file:no-lines") }),
    call(id, atMs + 4 * MINUTE, "Bash", {}, null),
    call(id, atMs + 5 * MINUTE, "Bash", {}, "not-on-the-price-list"),
    call(id, atMs + 6 * MINUTE, "Bash", {}, "gpt-5.3-codex-spark"),
    call(id, atMs + 7 * MINUTE, "Bash", { verificationKind: "lint" }),
    end(id, atMs + 10 * MINUTE),
    // A notification after the end moves the last event past it.
    {
      kind: "session.notification",
      eventId: nextId(),
      sessionId: id,
      at: iso(atMs + 20 * MINUTE),
      notificationType: "other",
    },
    start("unpriced-before", NOW - 9 * DAY, UNPRICED_REPO, "unpriced"),
    call("unpriced-before", NOW - 9 * DAY + MINUTE, "Bash", {}, "not-on-the-price-list"),
    totals("unpriced-before", NOW - 9 * DAY + HOUR, "claude-sonnet-4-5", [70_000, 900, 0, 0]),
    start("priced-now", NOW - 2 * DAY, UNPRICED_REPO, "unpriced"),
    call("priced-now", NOW - 2 * DAY + MINUTE, "Bash"),
    // The oldest session of the project never learned its name.
    start("project-not-named", NOW - 10 * DAY, UNPRICED_REPO, ""),
    call("project-not-named", NOW - 10 * DAY + MINUTE, "Bash", { costUsd: 0 }, null),
    // Sessions that opened and measured nothing, one in each window.
    start("measured-nothing", NOW - 2 * DAY, RECEIPT_REPO, "receipts"),
    end("measured-nothing", NOW - 2 * DAY + MINUTE),
    start("measured-nothing-before", NOW - 9 * DAY, RECEIPT_REPO, "receipts"),
  ];
}

/** Receipts that outlive their session, and one that is the newest event of its project. */
function receiptCases(): SessionEvent[] {
  const edgeMs = NOW - 7 * DAY;
  return [
    start("receipt-last", NOW - 3 * HOUR, RECEIPT_REPO, "receipts"),
    call("receipt-last", NOW - 3 * HOUR + MINUTE, "Edit", NAMED_FILE),
    end("receipt-last", NOW - 3 * HOUR + 2 * MINUTE),
    receipt("receipt-last", NOW - 3 * HOUR + 5 * MINUTE, RECEIPT_REPO),
    start("receipt-after-the-session", edgeMs - 3 * HOUR, RECEIPT_REPO, "receipts"),
    call("receipt-after-the-session", edgeMs - 2 * HOUR, "Edit", NAMED_FILE),
    end("receipt-after-the-session", edgeMs - HOUR),
    receipt("receipt-after-the-session", edgeMs + HOUR, RECEIPT_REPO),
  ];
}

/** Session totals that repeat, grow in one leg, or come from a session that only reopened. */
function codexCases(): SessionEvent[] {
  const edgeMs = NOW - 7 * DAY;
  return [
    start("repeats-its-totals", edgeMs - 2 * HOUR, CODEX_REPO, "codex-work", "codex"),
    carrierCall("repeats-its-totals", edgeMs - 90 * MINUTE),
    totals("repeats-its-totals", edgeMs - HOUR, "gpt-5.1-codex", [9_000, 700, 1_100, 0]),
    carrierCall("repeats-its-totals", edgeMs + 30 * MINUTE),
    totals("repeats-its-totals", edgeMs + 31 * MINUTE, "gpt-5.1-codex", [9_000, 700, 1_100, 0]),
    start("grows-one-leg", NOW - 20 * HOUR, CODEX_REPO, "codex-work", "opencode"),
    carrierCall("grows-one-leg", NOW - 20 * HOUR + MINUTE),
    totals("grows-one-leg", NOW - 19 * HOUR, "claude-sonnet-4-5", [100, 50, 10, 0]),
    totals("grows-one-leg", NOW - 18 * HOUR, "claude-sonnet-4-5", [100, 50, 510, 0]),
    totals("grows-one-leg", NOW - 17 * HOUR, "claude-sonnet-4-5", [100, 90, 510, 0]),
    totals("grows-one-leg", NOW - 16 * HOUR, "claude-sonnet-4-5", [100, 90, 510, 40]),
    totals("grows-one-leg", NOW - 15 * HOUR, "claude-sonnet-4-5", [600, 90, 510, 40]),
    start("only-reopened", NOW - 9 * DAY, CODEX_REPO, "codex-work", "codex"),
    totals("only-reopened", NOW - 9 * DAY + HOUR, "gpt-5.1-codex", [5_000, 300, 0, 0]),
    start("only-reopened", NOW - 7 * HOUR, CODEX_REPO, "codex-work", "codex"),
    start("unpriced-totals", NOW - 9 * DAY, UNPRICED_REPO, "unpriced", "codex"),
    totals("unpriced-totals", NOW - 9 * DAY + HOUR, "not-on-the-price-list", [400, 30, 0, 0]),
    carrierCall("unpriced-totals", NOW - 2 * DAY),
    totals("unpriced-totals", NOW - 2 * DAY + MINUTE, "not-on-the-price-list", [900, 60, 0, 0]),
    totals("unpriced-totals", NOW - 2 * DAY + 2 * MINUTE, "gpt-5.3-codex-spark", [600, 20, 0, 0]),
  ];
}

/** Two starts that disagree about a session's parent, and tools that disagree about themselves. */
function declarationCases(): SessionEvent[] {
  const declare = (
    sessionId: string,
    atMs: number,
    agent: string,
    fields: Partial<SessionStartEvent>,
  ): SessionEvent => ({
    ...(start(sessionId, atMs, BOARD_REPO, "board", agent) as SessionStartEvent),
    ...fields,
  });
  const less = {
    hasTokens: true,
    hasCacheTokens: false,
    cost: "estimated",
    toolResult: "none",
  } as const;
  const more = { ...less, hasCacheTokens: true, toolResult: "both" } as const;
  const nothing = {
    hasTokens: false,
    hasCacheTokens: false,
    cost: "none",
    toolResult: "none",
    costScope: "session",
  } as const;
  return [
    declare("parent-named-late", NOW - 6 * HOUR, "claude-code", {}),
    declare("parent-named-late", NOW - 5 * HOUR, "claude-code", {
      parentSessionId: "receipt-last",
      rootSessionId: "receipt-last",
      depth: 1,
    }),
    call("parent-named-late", NOW - 5 * HOUR + MINUTE, "Edit", NAMED_FILE),
    declare("parent-changed", NOW - 6 * HOUR, "claude-code", {
      parentSessionId: "receipt-last",
      rootSessionId: "receipt-last",
      depth: 1,
    }),
    declare("parent-changed", NOW - 5 * HOUR, "claude-code", {
      parentSessionId: "parent-named-late",
      rootSessionId: "board-first",
      depth: 2,
    }),
    call("parent-changed", NOW - 5 * HOUR + MINUTE, "Edit", NAMED_FILE),
    declare("declares-less", NOW - 30 * HOUR, "gemini-cli", { capabilities: less }),
    carrierCall("declares-less", NOW - 30 * HOUR + MINUTE),
    declare("declares-more", NOW - 29 * HOUR, "gemini-cli", { capabilities: more }),
    carrierCall("declares-more", NOW - 29 * HOUR + MINUTE),
    declare("declares-nothing", NOW - 28 * HOUR, "house-agent", { capabilities: nothing }),
    carrierCall("declares-nothing", NOW - 28 * HOUR + MINUTE),
    totals("declares-nothing", NOW - 28 * HOUR + 2 * MINUTE, "gpt-5.1-codex", [3_000, 200, 900, 0]),
    start("unnamed-project", NOW - 27 * HOUR, UNNAMED_REPO, ""),
    call("unnamed-project", NOW - 27 * HOUR + MINUTE, "Bash"),
  ];
}

/** Sweeps and commits with one half missing, of a project that sorts before the one swept first. */
function commitCases(): SessionEvent[] {
  const sweep = (
    sessionId: string,
    atMs: number,
    repoId: string,
    repoLabel: string,
    commits: number,
    filesTouched: number,
  ): SessionEvent => ({
    kind: "git.momentum",
    eventId: nextId(),
    sessionId,
    at: iso(atMs),
    repoId,
    repoLabel,
    gitContext: "clean",
    windowDays: 7,
    commits,
    filesTouched,
    linesAdded: filesTouched * 11,
    linesDeleted: commits,
    generatedLinesExcluded: 0,
  });
  const delta = (sessionId: string, atMs: number, commitsLanded?: number): SessionEvent => ({
    kind: "session.delta",
    eventId: nextId(),
    sessionId,
    at: iso(atMs),
    repoId: RECEIPT_REPO,
    repoLabel: "receipts",
    gitContext: "clean",
    startGitContext: "clean",
    ...(commitsLanded === undefined ? {} : { commitsLanded }),
    headMoved: (commitsLanded ?? 0) > 0,
    filesTouchedUncommitted: 0,
    linesAddedUncommitted: 0,
    linesDeletedUncommitted: 0,
    generatedLinesExcludedUncommitted: 0,
  });
  return [
    sweep("daemon-momentum", NOW - 4 * DAY, RECEIPT_REPO, "receipts", 0, 2),
    sweep("daemon-momentum", NOW - 4 * DAY + MINUTE, BOARD_REPO, "board", 1, 0),
    sweep("daemon-momentum", NOW - 3 * DAY, RECEIPT_REPO, "receipts", 0, 0),
    sweep("daemon-momentum", NOW - 3 * DAY + MINUTE, BOARD_REPO, "board", 0, 0),
    // A sweep that gives a project another label, which its later events give back.
    sweep("sparse-calls", NOW - 3 * DAY + 2 * MINUTE, RECEIPT_REPO, "swept-name", 0, 0),
    delta("sparse-calls", NOW - 25 * HOUR),
    delta("sparse-calls", NOW - 25 * HOUR + MINUTE, 2),
    delta("only-committed", NOW - 25 * HOUR + 2 * MINUTE, 0),
  ];
}

/* -------------------------------------------------------------------------- */
/* Digests                                                                     */
/* -------------------------------------------------------------------------- */

/** `undefined` has no JSON text, and an absent field must not read as `null`. */
function digest(value: unknown, length = 64): string {
  const text = value === undefined ? "absent" : JSON.stringify(value);
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, length);
}

/** The whole value, whose digest also holds the order of its fields, then each field. */
function digestFields(value: object): Record<string, string> {
  return {
    whole: digest(value),
    ...Object.fromEntries(
      Object.entries(value).map(([field, part]) => [field, digest(part, 16)]),
    ),
  };
}

function digestOverview(projection: LocalOverviewProjection): Record<string, string> {
  const { snapshot, periodTokens, periodTokensByRepo } = projection;
  return digestFields({
    ...snapshot,
    periodTokens,
    // A Map has no JSON of its own, and its order is part of what callers see.
    periodTokensByRepo: [...periodTokensByRepo.entries()],
  });
}

const OVERVIEW_PINS: Record<RangeDays, Record<string, string>> = {
  7: {
    whole: "adecd7e5453176814fa77a001a47785018874a526cceab5c38cf4e807ad93f90",
    generatedAt: "b6668043dea8a5cb",
    rangeDays: "7902699be42c8a8e",
    maxRangeDays: "69f59c273b6e669a",
    live: "df7e1abc24fdd3a9",
    usage: "d25f208bb2ef28ed",
    codebase: "456e78a0fb08830a",
    outcomes: "43c4c57572343b93",
    activity: "31a577de2bb02779",
    tools: "6441fa3e21460284",
    machine: "77a7c9bd15b7b5d9",
    integrity: "ad3a38bb69afd8ca",
    performance: "4f6660b566a14f6e",
    thresholds: "3675db054f0ee5ab",
    usageAllowances: "4f53cda18c2baa0c",
    periodTokens: "6e788f85c9b17b11",
    periodTokensByRepo: "3c2969ab1d6cc697",
  },
  30: {
    whole: "c424fc057be192c0e4495375240cfd45d88df4e69e7d27951eb44109851c4cb0",
    generatedAt: "b6668043dea8a5cb",
    rangeDays: "624b60c58c9d8bfb",
    maxRangeDays: "69f59c273b6e669a",
    live: "df7e1abc24fdd3a9",
    usage: "a0e6bf7ebf7cd5e3",
    codebase: "a4b5103f41419496",
    outcomes: "384788498453b3fe",
    activity: "d737fcb707bdc95a",
    tools: "e5314f6e43ba18e2",
    machine: "d061ec0850be35be",
    integrity: "bc56b74abdb52002",
    performance: "1f1ed52728445623",
    thresholds: "3675db054f0ee5ab",
    usageAllowances: "4f53cda18c2baa0c",
    periodTokens: "69310cf29392a4cf",
    periodTokensByRepo: "91fc8b7711afd0d7",
  },
  90: {
    whole: "16509dcc364609f8e3ff44dd4121d7530ae2ec8271b4a3bcc595e897d70ee164",
    generatedAt: "b6668043dea8a5cb",
    rangeDays: "69f59c273b6e669a",
    maxRangeDays: "69f59c273b6e669a",
    live: "df7e1abc24fdd3a9",
    usage: "df71720f41e8c19a",
    codebase: "e9d62ffc0e065a8b",
    outcomes: "017b3d9dfbdded61",
    activity: "38d68956ddc9ae1e",
    tools: "322b814ed8c05497",
    machine: "4cec403af2c876f7",
    integrity: "deb6c36d00055908",
    performance: "d7d5b4a02d98c3c0",
    thresholds: "3675db054f0ee5ab",
    usageAllowances: "4f53cda18c2baa0c",
    periodTokens: "592e66b75eb91ed5",
    periodTokensByRepo: "4c64c679f5375ac7",
  },
};

const DEVELOPER_MODEL_PINS: Record<RangeDays, Record<string, string>> = {
  7: {
    whole: "10ade563bd898236c1f97cfaaaca1fedf3cd4c845d666396fce93465c48fcb47",
    scope: "0a597cef050b8e05",
    focus: "316d67afab6d680a",
    outcomes: "495a6c9d0fa4eb59",
    activity: "8775e26dc8bd531f",
    tools: "03e924d3cd372b04",
    identity: "ad907ebe683c20d6",
    conditional: "062c102db02cd0cd",
    accrual: "3b25f6f6d60df645",
  },
  30: {
    whole: "e40b6ebfddb89285f01ced0f13ff15e73c1a98a51f39b7ba1d597b4d86354f93",
    scope: "fa2915371d75ac25",
    focus: "91877bbffcc57ace",
    outcomes: "ce0afa2e617b345f",
    activity: "e2bdb6675af9e82d",
    tools: "ef14b5e8e2ccce13",
    identity: "3116ed3af3e9e584",
    conditional: "acc43e6fb2b46d95",
    accrual: "e0e06efd19535cdc",
  },
  90: {
    whole: "ef93882a4ef38762b3dc207386d25ce49bd4b8e6ee07e9d905bcba111da69e19",
    scope: "5574910da8cfa9ee",
    focus: "d8d12767fcbd7cfb",
    outcomes: "81a9696f0679107c",
    activity: "70f222001cc43b1a",
    tools: "7565cce2b7b4c1b8",
    identity: "536c961f8d80b11a",
    conditional: "e35723a49fefb8a1",
    accrual: "482cc00bc9c7436f",
  },
};

const SPARSE_OVERVIEW_PINS: Record<RangeDays, Record<string, string>> = {
  7: {
    whole: "058720d050e510f8486e7c7bbf486c7b4473ace71d98114b65a3b0bcf453e02a",
    generatedAt: "b6668043dea8a5cb",
    rangeDays: "7902699be42c8a8e",
    maxRangeDays: "69f59c273b6e669a",
    live: "60f0b755be0e1ecc",
    usage: "601abe22b50c5270",
    codebase: "25ddb8dc0f9e7719",
    outcomes: "21f3b830a2d1889d",
    activity: "14f14549b9a30728",
    tools: "021245ac1d4a07f7",
    machine: "06ce6a70aa28694e",
    integrity: "f79543309bcdad12",
    performance: "0436aab380f337f8",
    thresholds: "3675db054f0ee5ab",
    usageAllowances: "4f53cda18c2baa0c",
    periodTokens: "7fc0db07f1db709a",
    periodTokensByRepo: "07421e3419db1221",
  },
  30: {
    whole: "7617d7af2bdcfdc1057833c27bba6390874beee08ad7e401db0bf188700aa7e3",
    generatedAt: "b6668043dea8a5cb",
    rangeDays: "624b60c58c9d8bfb",
    maxRangeDays: "69f59c273b6e669a",
    live: "60f0b755be0e1ecc",
    usage: "57e66d18fca157d7",
    codebase: "f356b142b4b7e210",
    outcomes: "24c501bc7381279b",
    activity: "e0f43ef1b0bd219e",
    tools: "b5234bd1e6e5fd0d",
    machine: "06ce6a70aa28694e",
    integrity: "f79543309bcdad12",
    performance: "346e829b42df7711",
    thresholds: "3675db054f0ee5ab",
    usageAllowances: "4f53cda18c2baa0c",
    periodTokens: "89b139d0f60afcf8",
    periodTokensByRepo: "e941d2a60a6b92d9",
  },
  90: {
    whole: "af1066638be0de95ec8e73b2f9e1380f8a631731877c2ba61370faaafda1466c",
    generatedAt: "b6668043dea8a5cb",
    rangeDays: "69f59c273b6e669a",
    maxRangeDays: "69f59c273b6e669a",
    live: "60f0b755be0e1ecc",
    usage: "a919882d27f44b3c",
    codebase: "c5ca88488c39c861",
    outcomes: "24c501bc7381279b",
    activity: "dd0bd8c23ac706af",
    tools: "bb1982887f5c2939",
    machine: "06ce6a70aa28694e",
    integrity: "f79543309bcdad12",
    performance: "1de8340eac67b12f",
    thresholds: "3675db054f0ee5ab",
    usageAllowances: "4f53cda18c2baa0c",
    periodTokens: "8b46296a616f4098",
    periodTokensByRepo: "e941d2a60a6b92d9",
  },
};

/* -------------------------------------------------------------------------- */

describe("window fold characterization", () => {
  const directory = mkdtempSync(join(tmpdir(), "seorak-overview-pin-"));
  const overviews = new Map<RangeDays, LocalOverviewProjection>();
  const marks = new Map<RangeDays, UsagePartial | null>();
  let database: ReturnType<typeof openLocalHistory>;

  beforeAll(() => {
    database = openLocalHistory(directory);
    seedSyntheticLocalHistory(database, {
      sessions: 240,
      eventsPerSession: 18,
      seed: 20261215,
      nowMs: NOW,
      loadSnapshotsPerHour: 30,
    });
    appendLocalEvents(
      [
        ...carrierCases(),
        ...projectCases(),
        ...waitingCases(),
        ...liveCases(),
        ...machineCases(),
      ],
      directory,
      NOW,
    );
    storedAsRecorded(directory);
    for (const rangeDays of RANGES) {
      const overview = buildLocalOverviewProjectionOn(database, {
        nowMs: NOW,
        rangeDays,
        neverRepoIds: NEVER_REPO_IDS,
        archivedRepoIds: ARCHIVED_REPO_IDS,
      });
      marks.set(rangeDays, liftMarks(overview.snapshot));
      overviews.set(rangeDays, overview);
    }
  });

  afterAll(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("covers the cases the pins are for", () => {
    for (const rangeDays of RANGES) {
      const { snapshot, periodTokensByRepo } = overviews.get(rangeDays)!;
      const project = (repoId: string) =>
        snapshot.usage.projects.find((row) => row.repoId === repoId);

      expect(project(NON_REPO_PROJECT_ID)).toBeDefined();
      expect(project(SCRATCH_REPO)).toBeUndefined();
      expect(project(ARCHIVED_REPO)?.archived).toBe(true);
      expect(snapshot.outcomes.stuckness.stuckSessionIds).toContain("live-stuck");
      expect(snapshot.live.map((row) => row.sessionId)).toContain("live-active");
      expect(snapshot.usage.momentum.map((row) => row.repoLabel)).toEqual([
        "old-service",
        "swept-only",
      ]);
      expect(periodTokensByRepo.get(CARRIER_REPO)).not.toBeNull();
      expect(snapshot.machine.machines.map((row) => row.deviceKey)).toEqual([
        "syn-dev-1",
        STUDIO,
      ]);
      const studioHours = snapshot.machine.machines[1]!.hours.map((row) => row.peakLoad1m);
      // The hour the window starts in counts even when its last snapshot came
      // before the window's first instant, and the hour before it never does.
      expect(studioHours.slice(0, 1)).toEqual([{ 7: 38, 30: 36, 90: 40 }[rangeDays]]);
      // One instant sent twice goes to the higher event id, and a late snapshot
      // wins its hour whichever of the two was stored first.
      expect(studioHours.slice(-4)).toEqual([53, 43, 59, 61]);
    }
  });

  it.each(RANGES)("marks what the %i days lack", (rangeDays) => {
    // The totals of the carrier grow by 604 of these tokens a step.
    const steps = { 7: 6, 30: 24, 90: 42 }[rangeDays];
    expect(marks.get(rangeDays)).toEqual({ unpricedTokens: steps * 604 });
  });

  it.each(RANGES)("folds the %i day overview into the recorded bytes", (rangeDays) => {
    expect(digestOverview(overviews.get(rangeDays)!)).toEqual(OVERVIEW_PINS[rangeDays]);
  });

  it.each(RANGES)("folds the %i day developer model into the recorded bytes", (rangeDays) => {
    const model = buildLocalDeveloperModelOn(database, { nowMs: NOW, rangeDays });
    expect(digestFields(model)).toEqual(DEVELOPER_MODEL_PINS[rangeDays]);
  });
});

describe("window fold characterization of rows that leave something out", () => {
  const directory = mkdtempSync(join(tmpdir(), "seorak-overview-sparse-pin-"));
  const overviews = new Map<RangeDays, LocalOverviewProjection>();
  const marks = new Map<RangeDays, UsagePartial | null>();

  beforeAll(() => {
    const database = openLocalHistory(directory);
    try {
      appendLocalEvents(
        [
          ...boardCases(),
          ...noRepositoryCases(),
          ...sparseCallCases(),
          ...receiptCases(),
          ...codexCases(),
          ...declarationCases(),
          ...commitCases(),
        ],
        directory,
        NOW,
      );
      for (const rangeDays of RANGES) {
        const overview = buildLocalOverviewProjectionOn(database, {
          nowMs: NOW,
          rangeDays,
          neverRepoIds: NEVER_REPO_IDS,
          archivedRepoIds: ARCHIVED_REPO_IDS,
        });
        marks.set(rangeDays, liftMarks(overview.snapshot));
        overviews.set(rangeDays, overview);
      }
    } finally {
      database.close();
    }
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("covers the cases the pins are for", () => {
    for (const rangeDays of RANGES) {
      const { codebase, integrity, tools } = overviews.get(rangeDays)!.snapshot;
      // Two of the seven edits of this file name it, and neither is the first or the last.
      expect(codebase.filesInPlay?.files).toEqual([
        expect.objectContaining({
          fileId: SHARED_FILE.fileId,
          label: "shared.ts",
          category: "source",
          lastEditedAt: iso(NOW - 2 * MINUTE),
        }),
      ]);
      expect(codebase.files.map((file) => file.label)).toContain("shared.ts");
      expect(codebase.directories.map((dir) => dir.label)).toContain("lib");
      expect(integrity.recentReceipts.map((row) => [row.sessionId, row.agent])).toEqual([
        ["receipt-last", "claude-code"],
        ["receipt-after-the-session", "claude-code"],
      ]);
      expect(tools.byAgent.find((row) => row.agent === "gemini-cli")?.capabilities).toMatchObject({
        hasCacheTokens: true,
        toolResult: "both",
      });
    }
  });

  it.each(RANGES)("marks what the %i days lack", (rangeDays) => {
    // Two calls of 1,614 tokens, and two totals that grew by 530 and by 620.
    const recent = 2 * 1_614 + 530 + 620;
    // Older: one more such call, one that names no model, and a total of 430.
    const older = 2 * 1_614 + 430;
    // And the calls of sessions whose start never arrived, so that nobody knows their agent.
    const withoutStart = { 7: 2, 30: 4, 90: 6 }[rangeDays] * 1_614;
    expect(marks.get(rangeDays)).toEqual({
      unpricedTokens: (rangeDays === 7 ? recent : recent + older) + withoutStart,
    });
  });

  it.each(RANGES)("folds the %i day overview into the recorded bytes", (rangeDays) => {
    expect(digestOverview(overviews.get(rangeDays)!)).toEqual(SPARSE_OVERVIEW_PINS[rangeDays]);
  });
});
