import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  EVENT_BATCH_EVENT_LIMIT,
  EVENT_BATCH_SCHEMA_VERSION,
  EVENT_LINE_SURVIVAL_COMMIT_LIMIT,
  EVENT_MODEL_LIMIT,
  EventBatchSchema,
  SESSION_EVENT_KINDS,
  SESSION_EVENT_SCHEMAS,
  SessionEventSchema,
  parseEventBatch,
  parseSessionEvent,
} from "../src/event-validation.ts";
import type { SessionEvent } from "../src/events.ts";

const at = "2026-07-27T12:00:00.000Z";
const repoId = "a".repeat(64);
const fileId = "b".repeat(64);
const dirId = "c".repeat(64);
const eventsSource = readFileSync(new URL("../src/events.ts", import.meta.url), "utf8");
const validationSource = readFileSync(
  new URL("../src/event-validation.ts", import.meta.url),
  "utf8",
);
const envelope = <Kind extends SessionEvent["kind"]>(kind: Kind) => ({
  kind,
  eventId: `event-${kind}`,
  sessionId: "session-1",
  at,
});
const tokens = {
  inputTokens: 1,
  outputTokens: 2,
  cacheReadTokens: 3,
  cacheWriteTokens: 4,
};

const events = [
  {
    ...envelope("session.start"),
    repoId,
    repoLabel: "seorak",
    agent: "claude-code",
    agentVersion: "1.2.3",
    capabilities: {
      hasTokens: true,
      hasCacheTokens: true,
      cost: "billed",
      toolResult: "both",
    },
  },
  {
    ...envelope("tool.call"),
    toolName: "Read",
    ...tokens,
    costUsd: 0.01,
    durationMs: 420,
    models: [{ model: "gpt-5.6-sol", ...tokens, costUsd: 0.01 }],
  },
  { ...envelope("session.end"), reason: "clear" },
  {
    ...envelope("session.notification"),
    notificationType: "permission_prompt",
  },
  {
    ...envelope("git.momentum"),
    repoId,
    repoLabel: "seorak",
    gitContext: "clean",
    windowDays: 7,
    commits: 1,
    filesTouched: 2,
    linesAdded: 3,
    linesDeleted: 1,
    generatedLinesExcluded: 0,
    repoShape: { monorepo: true, sizeBand: "m", ageBand: "mature" },
  },
  {
    ...envelope("session.delta"),
    repoId,
    repoLabel: "seorak",
    gitContext: "clean",
    startGitContext: "clean",
    commitsLanded: 1,
    headMoved: true,
    filesTouchedUncommitted: 0,
    linesAddedUncommitted: 0,
    linesDeletedUncommitted: 0,
    generatedLinesExcludedUncommitted: 0,
  },
  {
    ...envelope("session.linesurvival"),
    repoId,
    gitContext: "clean",
    rung: "3d",
    fate: "retained",
    commitsChecked: 1,
    linesAuthored: 10,
    linesSurviving: 8,
    commits: [
      { id: "a".repeat(64), added: 12, contested: 2, authored: 10 },
    ],
  },
  {
    ...envelope("repo.toolchain"),
    repoId,
    gitContext: "clean",
    packageManager: "npm",
    framework: "react",
  },
  envelope("session.prompt"),
  {
    ...envelope("session.tokens"),
    models: [{ model: "gpt-5.6-sol", ...tokens }],
  },
  {
    ...envelope("agent.quota"),
    tool: "codex",
    windows: [{ windowMinutes: 300, usedPercent: 12.5, resetsAt: at }],
  },
  { ...envelope("session.turn"), outcome: "failed" },
  {
    ...envelope("machine.load"),
    deviceId: "device-1",
    bucket: "2026-07-27T12:00:00.000Z",
    hardware: {
      chip: "Apple M5 Max",
      physicalCores: 18,
      logicalCores: 18,
      memoryBytes: 68_719_476_736,
      platform: "darwin",
      arch: "arm64",
    },
    latestLoad1m: 68.4,
    latestSwapUsedBytes: 32_212_254_720,
    observedSeconds: 3600,
    saturatedSeconds: 1840,
    peakLoad1m: 117.2,
    peakAt: at,
    peakSwapBytes: 33_285_996_544,
    unattributedCoreSeconds: 420.5,
    byProject: [
      {
        repoId,
        repoLabel: "seorak",
        loggedCoreSeconds: 9800,
        unloggedCoreSeconds: 1200,
        peakCores: 14.2,
        peakMemoryBytes: 8_589_934_592,
        saturatedSeconds: 1500,
      },
    ],
    byAgent: [
      {
        agent: "claude-code",
        coreSeconds: 9800,
        peakCores: 14.2,
      },
    ],
    saturationWindows: [
      {
        startedAt: "2026-07-27T12:10:00.000Z",
        endedAt: "2026-07-27T12:40:40.000Z",
        durationSeconds: 1840,
        peakLoad1m: 117.2,
        avgLoad1m: 74.5,
        peakSwapBytes: 33_285_996_544,
        repoIds: [repoId],
        agents: ["claude-code"],
      },
    ],
  },
  {
    ...envelope("machine.command"),
    deviceId: "device-1",
    commandRunId: "cmdrun-1",
    command: "python3:unittest",
    startedAt: "2026-07-27T12:15:00.000Z",
    endedAt: "2026-07-27T12:35:00.000Z",
    durationSeconds: 1200,
    avgCores: 8.1,
    peakCores: 9.4,
    peakMemoryBytes: 4_294_967_296,
    cpuCores: 18,
    load1mAtStart: 68.4,
    startedIntoFullMachine: true,
    ranDuringSaturation: true,
    repoId,
    repoLabel: "seorak",
    joinedSessionId: "session-1",
    agent: "claude-code",
  },
  {
    ...envelope("session.integrity"),
    repoId,
    repoLabel: "seorak",
    receipt: {
      status: "clean",
      editCalls: 4,
      verifiedKinds: ["test", "typecheck"],
      verificationRunsTotal: 2,
      verificationRunsPassed: 2,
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
    rescuedFromSessionId: "session-0",
    rescuedFromAgent: "codex",
    rescuedFilesCount: 2,
  },
  {
    ...envelope("session.compact"),
    trigger: "auto",
  },
] as const;

describe("shared event runtime contract", () => {
  it("accepts all 16 strict event variants", () => {
    const fixtureKinds = events.map((event) => event.kind);
    assert.deepEqual(
      [...fixtureKinds].sort(),
      [...SESSION_EVENT_KINDS].sort(),
    );
    assert.equal(new Set(fixtureKinds).size, SESSION_EVENT_KINDS.length);
    for (const event of events) {
      assert.equal(
        SESSION_EVENT_SCHEMAS[event.kind].safeParse(event).success,
        true,
        event.kind,
      );
      assert.equal(SessionEventSchema.safeParse(event).success, true, event.kind);
      assert.notEqual(parseSessionEvent(event), null, event.kind);
    }
  });

  it("remains backward-compatible with historical session.integrity events omitting v2 hygiene fields", () => {
    const legacy = {
      ...envelope("session.integrity"),
      repoId,
      repoLabel: "seorak",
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
        },
      },
    };
    const parsed = parseSessionEvent(legacy);
    assert.notEqual(parsed, null);
    assert.equal(parsed?.kind, "session.integrity");
    if (parsed?.kind === "session.integrity") {
      assert.equal(parsed.receipt.hygiene.assertionsWeakened, 0);
      assert.equal(parsed.receipt.hygiene.gateFilesModified, 0);
      assert.equal(parsed.receipt.hygiene.emptyCatchesAdded, 0);
    }
    assert.equal(
      parseSessionEvent({
        ...legacy,
        receipt: {
          ...legacy.receipt,
          hygiene: { ...legacy.receipt.hygiene, assertionsWeakened: -1 },
        },
      }),
      null,
    );
  });

  it("validates bounded unique tool.call spawnedSessionIds arrays", () => {
    const valid = parseSessionEvent({
      ...events[1],
      toolName: "Task",
      spawnedSessionId: "worker-1",
      spawnedSessionIds: ["worker-1", "worker-2", "worker-3"],
    });
    assert.notEqual(valid, null);
    if (valid?.kind === "tool.call") {
      assert.deepEqual(valid.spawnedSessionIds, ["worker-1", "worker-2", "worker-3"]);
    }

    // Empty array rejected
    assert.equal(
      parseSessionEvent({ ...events[1], toolName: "Task", spawnedSessionIds: [] }),
      null,
    );
    // Duplicate ids rejected
    assert.equal(
      parseSessionEvent({
        ...events[1],
        toolName: "Task",
        spawnedSessionIds: ["worker-1", "worker-1"],
      }),
      null,
    );
    // Over 64 cap rejected
    assert.equal(
      parseSessionEvent({
        ...events[1],
        toolName: "Task",
        spawnedSessionIds: Array.from({ length: 65 }, (_, i) => `worker-${i}`),
      }),
      null,
    );
  });

  it("keeps AgentId open while enforcing current salted identity shapes", () => {
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[10],
        tool: "future-agent",
      }).success,
      true,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[10],
        tool: "future agent",
      }).success,
      false,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[1],
        fileId,
        dirId,
      }).success,
      true,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[0],
        repoId: "opaque-repo-id",
      }).success,
      false,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[1],
        fileId: "opaque-file-id",
      }).success,
      false,
    );
  });

  it("carries a GitHub repository name only in its strict owner/name shape", () => {
    for (const githubRepository of ["twinkling-reality/seorak", "a/b", "o-1/name.with_dots-1"]) {
      assert.equal(
        SessionEventSchema.safeParse({ ...events[0], githubRepository }).success,
        true,
        githubRepository,
      );
    }
    for (const githubRepository of [
      "Twinkling-Reality/Seorak",
      "https://github.com/a/b",
      "github.com/a/b",
      "a/b/c",
      "/Users/someone/repo",
      "a",
      "a/",
      "/b",
      "a/.",
      "a/..",
      `${"o".repeat(40)}/name`,
      `owner/${"n".repeat(101)}`,
      "owner/name with space",
    ]) {
      assert.equal(
        SessionEventSchema.safeParse({ ...events[0], githubRepository }).success,
        false,
        githubRepository,
      );
    }
  });

  it("carries how a turn ended and never why", () => {
    const turn = events.find((event) => event.kind === "session.turn")!;
    assert.equal(turn.kind, "session.turn");
    assert.equal(SessionEventSchema.safeParse({ ...turn, outcome: "completed" }).success, true);
    for (const outcome of ["interrupted", "rate_limit", "", null]) {
      assert.equal(SessionEventSchema.safeParse({ ...turn, outcome }).success, false, String(outcome));
    }
    // The provider's error, its details, and the last message are never part of the event.
    for (const extra of [
      { error: "rate_limit" },
      { error_details: "429 Too Many Requests" },
      { last_assistant_message: "partial answer" },
    ]) {
      assert.equal(SessionEventSchema.safeParse({ ...turn, ...extra }).success, false);
    }
  });

  it("takes the other kinds that a call proves passed only beside a check that did not fail", () => {
    const call = events.find((event) => event.kind === "tool.call")!;
    const accepts = (fields: object) => SessionEventSchema.safeParse({ ...call, ...fields }).success;
    const also = { verificationKind: "test", alsoPassedKinds: ["lint", "build"] };
    assert.equal(accepts(also), true);
    assert.equal(accepts({ ...also, errored: false, verificationPassed: true }), true);
    for (const refused of [
      { verificationKind: undefined },
      { verificationKind: "lint" },
      { alsoPassedKinds: ["lint", "lint"] },
      { errored: true },
      { verificationPassed: false },
    ]) {
      assert.equal(accepts({ ...also, ...refused }), false, JSON.stringify(refused));
    }
  });

  it("takes the kinds without a known result on any call, and none that has a word of its own", () => {
    const call = events.find((event) => event.kind === "tool.call")!;
    const accepts = (fields: object) => SessionEventSchema.safeParse({ ...call, ...fields }).success;
    const passed = { verificationKind: "test", alsoPassedKinds: ["build"] };
    assert.equal(accepts({ errored: true, unresolvedKinds: ["test"] }), true);
    assert.equal(accepts({ ...passed, unresolvedKinds: ["lint"] }), true);
    for (const unresolvedKinds of [[], ["lint", "lint"], ["test"], ["build"], ["deploy"], "lint"]) {
      assert.equal(accepts({ ...passed, unresolvedKinds }), false, JSON.stringify(unresolvedKinds));
    }
  });

  it("rejects unknown top-level and nested keys", () => {
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[8],
        promptText: "must never travel",
      }).success,
      false,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[1],
        models: [{ ...events[1].models[0], rawResponse: "private" }],
      }).success,
      false,
    );
  });

  it("bounds ids, labels, model arrays, and line-survival commits", () => {
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[0],
        repoLabel: "x".repeat(256),
      }).success,
      false,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[0],
        repoLabel: "private/path",
      }).success,
      false,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[9],
        models: Array.from({ length: EVENT_MODEL_LIMIT + 1 }, () =>
          events[9].models[0],
        ),
      }).success,
      false,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[6],
        commits: Array.from(
          { length: EVENT_LINE_SURVIVAL_COMMIT_LIMIT + 1 },
          () => events[6].commits[0],
        ),
      }).success,
      false,
    );
  });

  it("enforces current line-survival and quota invariants", () => {
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[8],
        at: "next Tuesday",
      }).success,
      false,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[6],
        linesSurviving: 11,
      }).success,
      false,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[6],
        commits: [
          { id: "a".repeat(64), added: 3, contested: 2, authored: 2 },
        ],
      }).success,
      false,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[10],
        windows: [{ windowMinutes: 300, usedPercent: 101, resetsAt: at }],
      }).success,
      false,
    );
  });

  it("enforces content-free machine load, hardware, and heavy-command invariants", () => {
    const machineLoad = events.find((event) => event.kind === "machine.load")!;
    const machineCommand = events.find((event) => event.kind === "machine.command")!;

    assert.equal(
      SessionEventSchema.safeParse({
        ...events[0],
        startedIntoFullMachine: true,
      }).success,
      true,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...events[0],
        startedIntoFullMachine: "yes",
      }).success,
      false,
    );

    // Local inference processes travel on the ordinary command contract with no special fields.
    for (const command of ["ollama", "llama-server", "chrome-headless", "node:vitest"]) {
      assert.equal(
        SessionEventSchema.safeParse({
          ...machineCommand,
          sessionId: "machine:device-1",
          command,
          endedAt: null,
          repoId: null,
          repoLabel: null,
          joinedSessionId: null,
          agent: null,
        }).success,
        true,
        command,
      );
    }

    // Raw CLI arguments, paths, spaces, flags, and model-router extras are rejected.
    for (const command of [
      "python3 -m unittest discover",
      "/usr/bin/python3",
      "--secret-token=abc",
      "Python3",
      "",
      "a".repeat(49),
    ]) {
      assert.equal(
        SessionEventSchema.safeParse({ ...machineCommand, command }).success,
        false,
        command,
      );
    }
    assert.equal(
      SessionEventSchema.safeParse({
        ...machineCommand,
        cudaDevices: [0],
      }).success,
      false,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...machineLoad,
        bucket: "2026-07-27T12:30:00.000Z",
      }).success,
      false,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...machineLoad,
        observedSeconds: 3601,
      }).success,
      false,
    );
    assert.equal(
      SessionEventSchema.safeParse({
        ...machineLoad,
        hardware: { ...machineLoad.hardware, logicalCores: 0 },
      }).success,
      false,
    );
  });

  it("rejects machine events whose fields contradict each other", () => {
    const machineLoad = events.find((event) => event.kind === "machine.load")!;
    const machineCommand = events.find((event) => event.kind === "machine.command")!;
    const accepts = (value: unknown) => SessionEventSchema.safeParse(value).success;

    assert.equal(accepts(machineLoad), true);
    assert.equal(accepts({ ...machineLoad, saturatedSeconds: 3600, observedSeconds: 1800 }), false);
    assert.equal(accepts({ ...machineLoad, bucket: "2026-07-27T13:00:00.000Z" }), false);
    assert.equal(
      accepts({
        ...machineLoad,
        saturationWindows: [{
          ...machineLoad.saturationWindows[0]!,
          startedAt: "2026-07-27T12:40:00.000Z",
          endedAt: "2026-07-27T12:30:00.000Z",
        }],
      }),
      false,
    );
    assert.equal(
      accepts({
        ...machineLoad,
        observedSeconds: 1000,
        saturatedSeconds: 900,
        byProject: [{ ...machineLoad.byProject[0]!, saturatedSeconds: 1200 }],
      }),
      false,
    );

    assert.equal(accepts(machineCommand), true);
    // An agent is only ever a joined session's agent.
    assert.equal(
      accepts({ ...machineCommand, sessionId: "machine:device-1", joinedSessionId: null }),
      false,
    );
    assert.equal(
      accepts({ ...machineCommand, sessionId: "machine:device-1", joinedSessionId: null, agent: null }),
      true,
    );
    assert.equal(accepts({ ...machineCommand, repoId: null }), false);
    assert.equal(accepts({ ...machineCommand, repoId: null, repoLabel: null }), true);
    assert.equal(accepts({ ...machineCommand, sessionId: "session-2" }), false);
    assert.equal(
      accepts({ ...machineCommand, joinedSessionId: null, agent: null }),
      false,
    );
    assert.equal(accepts({ ...machineCommand, endedAt: "2026-07-27T12:10:00.000Z" }), false);
  });

  it("enforces session.integrity receipt and rescue invariants", () => {
    const integrity = events.find((event) => event.kind === "session.integrity")!;
    const accepts = (value: unknown) => SessionEventSchema.safeParse(value).success;

    assert.equal(accepts(integrity), true);
    const {
      rescuedFromSessionId: _rs,
      rescuedFromAgent: _ra,
      rescuedFilesCount: _rc,
      ...noRescue
    } = integrity;
    assert.equal(accepts(noRescue), true);
    // Partial rescue tuple rejected
    assert.equal(accepts({ ...noRescue, rescuedFromSessionId: "session-0" }), false);
    assert.equal(
      accepts({ ...noRescue, rescuedFromSessionId: "session-0", rescuedFromAgent: "codex" }),
      false,
    );
    // Self-rescue rejected
    assert.equal(accepts({ ...integrity, rescuedFromSessionId: "session-1" }), false);
    // Contradictory receipt counts rejected
    assert.equal(
      accepts({
        ...integrity,
        receipt: { ...integrity.receipt, verificationRunsPassed: 3, verificationRunsTotal: 2 },
      }),
      false,
    );
    assert.equal(
      accepts({
        ...integrity,
        receipt: { ...integrity.receipt, unverifiedEditsAfterCheck: 5, editCalls: 4 },
      }),
      false,
    );
    assert.equal(
      accepts({
        ...integrity,
        receipt: { ...integrity.receipt, verifiedKinds: ["test", "test"] },
      }),
      false,
    );
  });

  it("rejects the retired reachability event kind", () => {
    const retiredKind = ["session", "survival"].join(".");
    const retiredType = ["Session", "Survival", "Event"].join("");
    const retired = {
      kind: retiredKind,
      eventId: "retired-event",
      sessionId: "session-1",
      at,
      repoId,
      repoLabel: "seorak",
      gitContext: "clean",
    };
    assert.equal((SESSION_EVENT_KINDS as readonly string[]).includes(retiredKind), false);
    assert.equal(retiredKind in SESSION_EVENT_SCHEMAS, false);
    assert.equal(SessionEventSchema.safeParse(retired).success, false);
    assert.equal(parseSessionEvent(retired), null);
    assert.equal(eventsSource.includes(retiredKind), false);
    assert.equal(eventsSource.includes(`interface ${retiredType}`), false);
    assert.equal(validationSource.includes(retiredKind), false);
    assert.equal(validationSource.includes(`export const ${retiredType}Schema`), false);
  });
});

describe("versioned event batch contract", () => {
  const current = {
    schemaVersion: EVENT_BATCH_SCHEMA_VERSION,
    collectorVersion: "0.0.0",
    deviceId: "device-1",
    events: [events[8]],
  };

  it("accepts exactly the required current schemaVersion", () => {
    assert.notEqual(parseEventBatch(current), null);
    const { schemaVersion: _removed, ...missingVersion } = current;
    assert.equal(parseEventBatch(missingVersion), null);
  });

  it("rejects a machine event from a computer other than the batch's", () => {
    const machineLoad = events.find((event) => event.kind === "machine.load")!;
    assert.notEqual(parseEventBatch({ ...current, events: [machineLoad] }), null);
    assert.equal(
      parseEventBatch({ ...current, deviceId: "device-2", events: [machineLoad] }),
      null,
    );
  });

  it("rejects unsupported versions, unknown envelope keys, and oversized counts", () => {
    assert.equal(parseEventBatch({ ...current, schemaVersion: 2 }), null);
    assert.equal(parseEventBatch({ ...current, extra: true }), null);
    assert.equal(
      EventBatchSchema.safeParse({
        ...current,
        events: Array.from(
          { length: EVENT_BATCH_EVENT_LIMIT + 1 },
          () => events[8],
        ),
      }).success,
      false,
    );
  });

  it("takes the part of the cache writes that is kept for one hour, and no more than the writes", () => {
    const call = events.find((event) => event.kind === "tool.call")!;
    const withPart = (cacheWrite1hTokens: unknown) => ({
      ...call,
      models: [{ model: "claude-opus-5", ...tokens, costUsd: 0.01, cacheWrite1hTokens }],
    });
    for (const part of [0, 1, tokens.cacheWriteTokens]) {
      assert.deepEqual(parseSessionEvent(withPart(part)), withPart(part));
    }
    for (const part of [tokens.cacheWriteTokens + 1, -1, 0.5, "1", null]) {
      assert.equal(parseSessionEvent(withPart(part)), null, String(part));
    }
    assert.match(
      SessionEventSchema.safeParse(withPart(tokens.cacheWriteTokens + 1)).error!.issues[0]!.message,
      /cacheWrite1hTokens is a part of cacheWriteTokens/,
    );
    const totals = events.find((event) => event.kind === "session.tokens")!;
    const item = { model: "claude-opus-5", ...tokens, cacheWrite1hTokens: 0 };
    assert.equal(parseSessionEvent({ ...totals, models: [item] }), null);
  });

  it("accepts 3d, 7d, and 30d line-survival rungs and rejects unknown rungs", () => {
    const baseSurvival = events.find((event) => event.kind === "session.linesurvival")!;
    for (const rung of ["3d", "7d", "30d"] as const) {
      assert.notEqual(parseSessionEvent({ ...baseSurvival, rung }), null);
    }
    assert.equal(parseSessionEvent({ ...baseSurvival, rung: "14d" }), null);
  });
});
