/**
 * local-intervention.test.ts — the honesty rules of the local watch engine.
 *
 * The engine is a deliberate second implementation of the worker's, so what is
 * pinned here is the set of rules that decide whether a fire is HONEST: a null
 * reading never crosses a threshold, an agent that cannot supply a signal's
 * evidence never fires it, the cadence fallback stays agent-gated, a held fire
 * is still recorded, and one crossing fires once per rolling day.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_THRESHOLDS,
  NON_REPO_PROJECT_ID,
  buildSignalBody,
  parseSignalBody,
  type ActiveFileCollision,
  type NotificationSettings,
  type RunVerificationReceipt,
  type SessionEvent,
  type ToolCallEvent,
  type SessionSummary,
  type SettingsDocument,
} from "@seorak/types";
import { appendLocalEvent, openLocalHistory } from "../src/local-store.ts";
import {
  STALE_VERIFICATION_FIRE_HORIZON_MS,
  evaluateLocalFileCollision,
  evaluateLocalFullMachine,
  evaluateLocalScalars,
  evaluateLocalStaleVerification,
  evaluateLocalStuckLoop,
  evaluateLocalWentCold,
  listLocalInterventions,
  localStuckLoopRuns,
  resolveLocalSignalConfig,
  sweepLocalInterventions,
  withinLocalQuietHours,
} from "../src/local-intervention.ts";
import { recordLocalInterventionFire } from "../src/local-intervention-store.ts";
import {
  localSpendToday,
  localSpendTodayByProject,
  stuckLoopRunsFromCalls,
  type StoredToolCall,
  untoldOpenFailures,
} from "../src/local-intervention/store-reads.ts";

const temporary: string[] = [];

afterEach(() => {
  for (const path of temporary.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

const NOW = Date.parse("2026-08-02T12:00:00.000Z");
const REPO = "a".repeat(64);

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-intervention-"));
  temporary.push(dir);
  return dir;
}

function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: "s-1",
    project: "seorak",
    repoId: REPO,
    agent: "claude-code",
    status: "active",
    startedAt: new Date(NOW - 30 * 60_000).toISOString(),
    lastEventAt: new Date(NOW - 60_000).toISOString(),
    elapsedSeconds: 30 * 60,
    toolCallCount: 4,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    costUsd: 1,
    burnRateUsdPerMin: 0.01,
    ...overrides,
  };
}

/** A live claude-code session with the given tool calls, ready to sweep. */
function seedLiveSession(
  dir: string,
  calls: Array<{ tool: string; errored?: boolean }>,
  overrides: { costUsd?: number; startedMinutesAgo?: number; repoLabel?: string } = {},
): void {
  const startedAt = new Date(
    NOW - (overrides.startedMinutesAgo ?? 30) * 60_000,
  ).toISOString();
  const events: SessionEvent[] = [
    {
      kind: "session.start",
      eventId: "start",
      sessionId: "s-1",
      at: startedAt,
      repoId: REPO,
      repoLabel: overrides.repoLabel ?? "seorak",
      agent: "claude-code",
      agentVersion: "1.0.0",
      capabilities: {
        hasTokens: true,
        hasCacheTokens: true,
        cost: "estimated",
        toolResult: "both",
        endReason: true,
        duration: "measured",
        verification: "both",
        costScope: "call",
        usageWindow: "count",
      },
    },
  ];
  calls.forEach((call, index) => {
    events.push({
      kind: "tool.call",
      eventId: `call-${index}`,
      sessionId: "s-1",
      at: new Date(NOW - (calls.length - index) * 60_000).toISOString(),
      toolName: call.tool,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: (overrides.costUsd ?? 0) / calls.length,
      ...(call.errored === undefined ? {} : { errored: call.errored }),
      // A nonzero top-level amount is explicit legacy evidence only when no
      // models[] carrier exists. A known model with zero usage is measured $0,
      // regardless of an advisory top-level value.
      ...((overrides.costUsd ?? 0) > 0
        ? {}
        : {
            models: [
              {
                model: "claude-opus-4-5",
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                costUsd: 0,
              },
            ],
          }),
    });
  });
  for (const event of events) appendLocalEvent(event, dir);
}

/**
 * A session carrying nothing but its own start, which is what the SessionStart
 * hook records when an agent process boots and exits without the developer ever
 * typing. It sits on the live board (not ended, inside the abandoned horizon)
 * and has no work to have fallen silent from.
 */
function seedPhantomSession(dir: string, startedMinutesAgo = 12): void {
  appendLocalEvent(
    {
      kind: "session.start",
      eventId: "start",
      sessionId: "s-1",
      at: new Date(NOW - startedMinutesAgo * 60_000).toISOString(),
      repoId: REPO,
      repoLabel: "seorak",
      agent: "claude-code",
      agentVersion: "1.0.0",
      capabilities: {
        hasTokens: true,
        hasCacheTokens: true,
        cost: "estimated",
        toolResult: "both",
        endReason: true,
        duration: "measured",
        verification: "both",
        costScope: "call",
        usageWindow: "count",
      },
    } satisfies SessionEvent,
    dir,
  );
}

function settingsWith(
  notifications: Partial<NotificationSettings> = {},
): SettingsDocument {
  return {
    notifications: { ...DEFAULT_NOTIFICATION_SETTINGS, ...notifications },
    capture: {},
    liveActivity: {},
    projectThemes: {},
    projectMerges: {},
    projectArchive: {},
  } as unknown as SettingsDocument;
}

describe("what may cross a threshold", () => {
  it("never reads an unknown value as a crossing", () => {
    // A tool that cannot price its work reports null. Null is unknown, and a
    // spike alarm on an unknown cost is a fabricated measurement.
    // Every bound is set where a fabricated zero WOULD cross it. Only the leg
    // that was actually measured — elapsed time — fires.
    const fires = evaluateLocalScalars(
      summary({ costUsd: null, burnRateUsdPerMin: null }),
      {
        ...DEFAULT_THRESHOLDS,
        costSpikeUsd: 0,
        highBurnRateUsdPerMinute: 0,
        longSessionMinutes: 1,
      },
      NOW,
    );
    expect(fires.map((fire) => fire.kind)).toEqual(["long_session"]);
  });

  it("fires each scalar on its own measured leg", () => {
    const fires = evaluateLocalScalars(
      summary({ costUsd: 12, burnRateUsdPerMin: 2 }),
      DEFAULT_THRESHOLDS,
      NOW,
    );
    expect(fires.map((fire) => fire.kind).sort()).toEqual([
      "cost_spike",
      "high_burn_rate",
    ]);
    // Project-as-title: the repo is the notification title, the catalog label
    // the subtitle, and the body one warm sentence.
    expect(fires[0]).toMatchObject({ project: "seorak", repoId: REPO });
    expect(fires[0]!.body.length).toBeGreaterThan(0);
  });

  it("never fires on an ended session", () => {
    expect(
      evaluateLocalScalars(
        summary({ status: "ended", costUsd: 999 }),
        DEFAULT_THRESHOLDS,
        NOW,
      ),
    ).toEqual([]);
    expect(
      evaluateLocalWentCold(summary({ status: "ended" }), 1, NOW),
    ).toBeNull();
  });

  // Silence is only a measurement when something once made noise. The start hook
  // runs when the agent boots, before the developer has typed, so a session
  // carrying nothing but its own start never began and there is nothing to step
  // back into.
  it("never fires went_cold on a session that only ever started", () => {
    const started = new Date(NOW - 12 * 60_000).toISOString();
    expect(
      evaluateLocalWentCold(
        summary({ toolCallCount: 0, startedAt: started, lastEventAt: started }),
        10,
        NOW,
      ),
    ).toBeNull();
  });

  // The guard must not over-suppress: an agent blocked on a permission prompt is
  // the most actionable live state there is, and tool.call comes from PostToolUse
  // so the prompt precedes the first call.
  it("still fires went_cold on a session stalled at a permission prompt", () => {
    const started = new Date(NOW - 12 * 60_000).toISOString();
    expect(
      evaluateLocalWentCold(
        summary({
          toolCallCount: 0,
          awaitingInput: true,
          startedAt: started,
          lastEventAt: started,
        }),
        10,
        NOW,
      ),
    ).toMatchObject({ kind: "went_cold" });
  });
});

describe("the retry loop", () => {
  /** The calls land a minute apart, and the last of them a minute before NOW. */
  function runsFor(
    calls: Array<{ tool: string; errored?: boolean }>,
    nowMs: number = NOW,
  ) {
    const dir = directory();
    seedLiveSession(dir, calls);
    const database = openLocalHistory(dir);
    try {
      return localStuckLoopRuns(database, "s-1", nowMs);
    } finally {
      database.close();
    }
  }

  it("breaks a failing run on a success", () => {
    const runs = runsFor([
      { tool: "Bash", errored: true },
      { tool: "Bash", errored: true },
      { tool: "Bash", errored: false },
      { tool: "Bash", errored: true },
    ]);
    expect(runs.errored).toEqual({ tool: "Bash", count: 2 });
    // Four calls in a row say nothing once a flag tells which of them failed.
    expect(runs.cadence).toBeNull();
    expect(runs.erroredPresent).toBe(true);
    expect(runs.firstErrored).toEqual({ tool: "Bash" });
  });

  /** A failed call, stamped and stored so many minutes after NOW. */
  const failedAt = (tool: string, minutes: number, storedMinutes = minutes): StoredToolCall => ({
    kind: "tool.call",
    eventId: `call-${minutes}`,
    sessionId: "s-1",
    at: new Date(NOW + minutes * 60_000).toISOString(),
    toolName: tool,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    errored: true,
    capturedAt: new Date(NOW + storedMinutes * 60_000).toISOString(),
    localSeq: minutes,
  });

  it("is over half an hour after its last call was stored, however far ahead its agent's clock is", () => {
    const calls = [-52, -51, -50].map((minutes) => failedAt("Bash", minutes + 25, minutes));
    expect(stuckLoopRunsFromCalls(calls, NOW).errored).toBeNull();
    expect(stuckLoopRunsFromCalls(calls, NOW - 21 * 60_000).errored).toEqual({
      tool: "Bash",
      count: 3,
    });
  });

  it("keeps a loop that ended after the device clock was set back", () => {
    // Read failed first, by a clock that was 50 minutes ahead.
    const calls = [-5, -4, -3, -2, -1].map((minutes) => failedAt("Edit", minutes));
    const runs = stuckLoopRunsFromCalls([...calls, failedAt("Read", 50)], NOW);
    expect(runs.errored).toEqual({ tool: "Edit", count: 5 });
  });

  it("does not fall back to cadence when a failure signal exists", () => {
    // Twelve successful repeats of one tool is productive work, not a wedge.
    const runs = runsFor(
      Array.from({ length: 12 }, () => ({ tool: "Edit", errored: false })),
    );
    expect(
      evaluateLocalStuckLoop(summary(), runs, DEFAULT_THRESHOLDS, NOW),
    ).toBeNull();
  });

  it("keeps the cadence fallback gated to claude-code", () => {
    // No call carries a boolean, so there is no failure leg at all.
    const runs = runsFor(Array.from({ length: 8 }, () => ({ tool: "Shell" })));
    expect(runs.erroredPresent).toBe(false);
    expect(
      evaluateLocalStuckLoop(summary(), runs, DEFAULT_THRESHOLDS, NOW)?.kind,
    ).toBe("stuck_loop");
    // Codex's closed three-name tool vocabulary makes long identical runs
    // near-certain, so a cadence guess there would page about a loop that is
    // not happening.
    expect(
      evaluateLocalStuckLoop(
        summary({ agent: "codex" }),
        runs,
        DEFAULT_THRESHOLDS,
        NOW,
      ),
    ).toBeNull();
  });

  it("says 'ran' rather than 'failed' when it only has cadence", () => {
    const runs = runsFor(Array.from({ length: 8 }, () => ({ tool: "Shell" })));
    const fire = evaluateLocalStuckLoop(summary(), runs, DEFAULT_THRESHOLDS, NOW);
    expect(fire?.body).not.toMatch(/fail/i);
  });

  it("forgets every retry shape and the first failure half an hour after its last call", () => {
    const failed = (tool: string) => ({ tool, errored: true });
    const streams = [
      {
        shape: "a failing run",
        calls: Array.from({ length: 3 }, () => failed("Bash")),
        kept: { errored: { tool: "Bash", count: 3 } },
      },
      {
        shape: "a failing cycle",
        calls: Array.from({ length: 3 }, () => [failed("Edit"), failed("Bash")]).flat(),
        kept: { cyclicErrored: { tool: "Edit -> Bash", count: 3 } },
      },
      {
        shape: "repeats with no error flag",
        calls: Array.from({ length: 8 }, () => ({ tool: "Shell" })),
        kept: { cadence: { tool: "Shell", count: 8 } },
      },
      {
        shape: "a first failure",
        calls: [failed("Bash")],
        kept: { firstErrored: { tool: "Bash" } },
      },
    ];
    // The last call was a minute before NOW.
    const isHalfAnHourOld = NOW + 29 * 60_000;
    for (const { shape, calls, kept } of streams) {
      expect(runsFor(calls, isHalfAnHourOld - 1), shape).toMatchObject(kept);
      expect(runsFor(calls, isHalfAnHourOld), shape).toEqual({
        cadence: null,
        errored: null,
        erroredPresent: "errored" in calls[0]!,
        firstErrored: null,
        cyclicErrored: null,
      });
    }
  });
});

describe("configuration precedence", () => {
  it("lets a muted project silence every signal", () => {
    const settings = {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      perProject: { [REPO]: { muted: true } },
    } as NotificationSettings;
    expect(resolveLocalSignalConfig(settings, REPO, "cost_spike").enabled).toBe(
      false,
    );
    // A different project is untouched.
    expect(resolveLocalSignalConfig(settings, "b".repeat(64), "cost_spike").enabled)
      .toBe(true);
  });

  it("follows a merge: the target's own settings, or those of the merged one where it has none", () => {
    const target = "b".repeat(64);
    const costFires = (perProject: NotificationSettings["perProject"]) => {
      const dir = directory();
      seedLiveSession(dir, [{ tool: "Read" }], { costUsd: 100 });
      const settings = {
        ...settingsWith({ perProject }), projectMerges: { byRepo: { [REPO]: target } },
      } as SettingsDocument;
      return sweepLocalInterventions(settings, { directory: dir, nowMs: NOW })
        .filter(({ kind }) => kind === "cost_spike").length;
    };
    const loud = { muted: false, overrides: { cost_spike: { enabled: true } } };
    expect(costFires({})).toBe(1);
    expect(costFires({ [target]: { muted: true } })).toBe(0);
    expect(costFires({ [REPO]: { muted: true } })).toBe(0);
    expect(costFires({ [REPO]: { muted: true }, [target]: loud })).toBe(1);
  });

  it("overlays only the thresholds a signal owns", () => {
    const settings = {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      signals: {
        ...DEFAULT_NOTIFICATION_SETTINGS.signals,
        cost_spike: { enabled: true, thresholds: { costSpikeUsd: 99 } },
      },
    } as NotificationSettings;
    const cost = resolveLocalSignalConfig(settings, REPO, "cost_spike");
    expect(cost.thresholds.costSpikeUsd).toBe(99);
    // A per-signal override must not move a bound it does not own.
    const long = resolveLocalSignalConfig(settings, REPO, "long_session");
    expect(long.thresholds.costSpikeUsd).toBe(DEFAULT_THRESHOLDS.costSpikeUsd);
  });
});

describe("quiet hours", () => {
  it("handles a window that wraps midnight", () => {
    const quiet = { enabled: true, start: "22:00", end: "08:00", tz: "UTC" };
    expect(withinLocalQuietHours(quiet, Date.parse("2026-08-02T23:30:00Z"))).toBe(true);
    expect(withinLocalQuietHours(quiet, Date.parse("2026-08-02T03:30:00Z"))).toBe(true);
    expect(withinLocalQuietHours(quiet, Date.parse("2026-08-02T12:00:00Z"))).toBe(false);
  });

  it("is off entirely when the window is disabled", () => {
    expect(
      withinLocalQuietHours(
        { enabled: false, start: "00:00", end: "23:59", tz: "UTC" },
        NOW,
      ),
    ).toBe(false);
  });
});

describe("the sweep and the ledger", () => {
  /** One more call on the seeded session, at an instant the test chooses. */
  function appendCall(dir: string, atMs: number, toolName: string, errored: boolean): void {
    appendLocalEvent(
      {
        kind: "tool.call",
        eventId: `call-at-${atMs}`,
        sessionId: "s-1",
        at: new Date(atMs).toISOString(),
        toolName,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored,
      },
      dir,
    );
  }

  it("records a crossing once per rolling day", () => {
    const dir = directory();
    seedLiveSession(dir, [{ tool: "Edit", errored: false }], {
      costUsd: 50,
      startedMinutesAgo: 30,
    });
    const settings = settingsWith();

    const first = sweepLocalInterventions(settings, { directory: dir, nowMs: NOW });
    expect(first.map((fire) => fire.kind)).toContain("cost_spike");

    // The same crossing a minute later is the same crossing.
    const second = sweepLocalInterventions(settings, {
      directory: dir,
      nowMs: NOW + 60_000,
    });
    expect(second.map((fire) => fire.kind)).not.toContain("cost_spike");

    const history = listLocalInterventions({ directory: dir, nowMs: NOW + 60_000 });
    expect(history.filter((fire) => fire.kind === "cost_spike")).toHaveLength(1);
  });

  it("tells a loop once, and not again on the later days of the same session", () => {
    const dir = directory();
    const MINUTE = 60_000;
    const settings = settingsWith({
      signals: { ...DEFAULT_NOTIFICATION_SETTINGS.signals, first_error: { enabled: true } },
    });
    const told = (nowMs: number) =>
      sweepLocalInterventions(settings, { directory: dir, nowMs })
        .filter((fire) => fire.kind === "stuck_loop" || fire.kind === "first_error")
        .map((fire) => fire.body);

    seedLiveSession(dir, Array.from({ length: 3 }, () => ({ tool: "Edit", errored: true })));
    expect(told(NOW)).toEqual([
      "Stuck retrying, failed Edit 3 times in a row.",
      "First snag: Edit just failed. Watching to see if it recovers.",
    ]);

    // The ledger forgets a fire after a day, so from here on only the calls can
    // keep the watch quiet. Each day is stored just before its own sweep, because
    // a sweep reads every call the session has.
    const laterDays = [NOW + 25 * 60 * MINUTE, NOW + 50 * 60 * MINUTE];
    for (const nowMs of laterDays) {
      appendCall(dir, nowMs - 3 * MINUTE, "Read", false);
      appendCall(dir, nowMs - 2 * MINUTE, "Edit", false);
      appendCall(dir, nowMs - MINUTE, "Bash", false);
      expect(told(nowMs), new Date(nowMs).toISOString()).toEqual([]);
    }

    // The session is still watched: a loop that is new on the last day is told.
    const lastSweep = laterDays[1]!;
    for (const minute of [1, 2, 3]) {
      appendCall(dir, lastSweep + minute * MINUTE, "Bash", true);
    }
    expect(told(lastSweep + 4 * MINUTE)).toEqual([
      "Stuck retrying, failed Bash 3 times in a row.",
    ]);
  });

  it("alerts on the priced part of a session that also used an unpriced model", () => {
    const dir = directory();
    seedLiveSession(dir, []);
    // Ten million tokens at $5 a million, then a call of a model no list prices.
    for (const [index, [model, inputTokens]] of (
      [
        ["claude-opus-4-5", 10_000_000],
        ["future-model-without-published-price", 1_000],
      ] as const
    ).entries()) {
      const usage = {
        inputTokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      };
      appendLocalEvent(
        {
          kind: "tool.call",
          eventId: `mixed-${index}`,
          sessionId: "s-1",
          at: new Date(NOW - (2 - index) * 60_000).toISOString(),
          toolName: "Edit",
          ...usage,
          models: [{ model, ...usage }],
        },
        dir,
      );
    }
    const fired = sweepLocalInterventions(settingsWith(), { directory: dir, nowMs: NOW });
    // The hosted alert says it alike.
    expect(fired.find((fire) => fire.kind === "cost_spike")?.body).toBe(
      buildSignalBody({
        signalId: "cost_spike",
        costUsd: 50,
        capUsd: DEFAULT_THRESHOLDS.costSpikeUsd,
        isPartial: true,
      }),
    );
    const database = openLocalHistory(dir);
    try {
      const since = new Date(NOW - 12 * 3_600_000).toISOString();
      const until = new Date(NOW).toISOString();
      expect(localSpendToday(database, since, until)).toBe(50);
      expect(localSpendTodayByProject(database, since, until).totalUsd).toBe(50);
    } finally {
      database.close();
    }
  });

  describe("a device clock that ran ahead and is put right", () => {
    const HOUR = 60 * 60_000;
    const loopsTold = (dir: string, nowMs: number, settings = settingsWith()) =>
      sweepLocalInterventions(settings, { directory: dir, nowMs })
        .filter((fire) => fire.kind === "stuck_loop")
        .map((fire) => fire.body);
    const loopOn = (dir: string) =>
      seedLiveSession(dir, Array.from({ length: 3 }, () => ({ tool: "Edit", errored: true })));
    /** Record one crossing of a watch at `nowMs`. */
    const fire = (dir: string, nowMs: number, options: { dedupeWindowMs?: number } = {}) =>
      recordLocalInterventionFire(
        { kind: "file_collision", sessionId: "", repoId: REPO, triggeredAt: new Date(nowMs).toISOString() },
        "{}",
        "collision:file_collision:one",
        false,
        { directory: dir, nowMs, ...options },
      );

    it("tells a loop once, and lists it at the time it is now", () => {
      const dir = directory();
      loopOn(dir);
      expect(loopsTold(dir, NOW)).toEqual(["Stuck retrying, failed Edit 3 times in a row."]);

      const right = NOW - 2 * HOUR;
      expect(loopsTold(dir, right)).toEqual([]);
      expect(
        listLocalInterventions({ directory: dir, nowMs: right })
          .filter(({ kind }) => kind === "stuck_loop")
          .map(({ triggeredAt }) => triggeredAt),
      ).toEqual([new Date(right).toISOString()]);
    });

    it("tells a loop that quiet hours held on the wrong clock", () => {
      const dir = directory();
      loopOn(dir);
      const quiet = settingsWith({
        quietHours: { enabled: true, start: "11:30", end: "12:30", tz: "UTC" },
      });
      expect(loopsTold(dir, NOW, quiet)).toEqual([]);
      expect(loopsTold(dir, NOW - 2 * HOUR, quiet)).toEqual([
        "Stuck retrying, failed Edit 3 times in a row.",
      ]);
    });

    it("is silent for a day from then on, not from the wrong time", () => {
      const dir = directory();
      expect(fire(dir, NOW)).toBe(true);
      const right = NOW - 20 * HOUR;
      expect(fire(dir, right)).toBe(false);
      expect(fire(dir, right + 24 * HOUR - 1)).toBe(false);
      expect(fire(dir, right + 24 * HOUR)).toBe(true);
    });

    it.each([
      ["a day", 24 * HOUR, {}],
      ["the watch's own pause", HOUR / 2, { dedupeWindowMs: HOUR / 2 }],
    ])("goes by no fire that lies further ahead than %s", (_, window, options) => {
      const near = directory();
      expect(fire(near, NOW, options)).toBe(true);
      expect(fire(near, NOW - window + 1, options)).toBe(false);
      // A clock that was wrong by years must not silence an alert for years.
      const far = directory();
      expect(fire(far, NOW, options)).toBe(true);
      expect(fire(far, NOW - window, options)).toBe(true);
    });
  });

  it("records a held fire without delivering it, and lets an urgent one through", () => {
    const dir = directory();
    seedLiveSession(dir, [{ tool: "Edit", errored: false }], {
      costUsd: 50,
      startedMinutesAgo: 90,
    });
    const settings = settingsWith({
      quietHours: { enabled: true, start: "00:00", end: "23:59", tz: "UTC" },
    });

    const delivered = sweepLocalInterventions(settings, {
      directory: dir,
      nowMs: NOW,
    });
    // `cost_spike` is always-notify in the catalog: money leaving is the one
    // thing quiet hours do not sit on.
    expect(delivered.map((fire) => fire.kind)).toEqual(["cost_spike"]);

    const history = listLocalInterventions({ directory: dir, nowMs: NOW });
    // The long session was held — not delivered, but still recorded, because a
    // held fire is a thing that happened.
    expect(history.find((fire) => fire.kind === "long_session")?.held).toBe(true);
    expect(history.find((fire) => fire.kind === "cost_spike")?.held).toBeUndefined();
  });

  it.each(["", "  "])("names a session with the project name '%s' by its repo id", (repoLabel) => {
    const dir = directory();
    seedLiveSession(dir, [{ tool: "Edit", errored: false }], { costUsd: 50, repoLabel });
    const fires = sweepLocalInterventions(settingsWith(), { directory: dir, nowMs: NOW });
    expect(fires.map((fire) => [fire.kind, fire.project])).toContainEqual([
      "cost_spike",
      REPO.slice(0, 12),
    ]);
  });

  it("fires nothing when the user has switched a watch off", () => {
    const dir = directory();
    seedLiveSession(dir, [{ tool: "Edit", errored: false }], { costUsd: 50 });
    const settings = settingsWith({
      signals: {
        ...DEFAULT_NOTIFICATION_SETTINGS.signals,
        cost_spike: { enabled: false },
      },
    } as Partial<NotificationSettings>);
    const fired = sweepLocalInterventions(settings, { directory: dir, nowMs: NOW });
    expect(fired.map((fire) => fire.kind)).not.toContain("cost_spike");
  });

  // The end-to-end shape of the bug this guard closes: an agent process that
  // booted and never did anything sat on the live board and paged the developer
  // every time the sweep ran. The ledger assertion is the honest one, since a
  // fire that is recorded but undelivered still claims the crossing happened.
  it("neither records nor delivers went_cold for a session that only ever started", () => {
    const dir = directory();
    seedPhantomSession(dir);
    expect(
      sweepLocalInterventions(settingsWith(), { directory: dir, nowMs: NOW }),
    ).toEqual([]);
    expect(listLocalInterventions({ directory: dir, nowMs: NOW })).toEqual([]);
  });

  it("is empty on a machine with nothing live", () => {
    const dir = directory();
    expect(sweepLocalInterventions(settingsWith(), { directory: dir, nowMs: NOW }))
      .toEqual([]);
    expect(listLocalInterventions({ directory: dir, nowMs: NOW })).toEqual([]);
  });
});

describe("file_collision and stale_verification watches", () => {
  const FILE_A = "f".repeat(64);
  const FILE_B = "e".repeat(64);
  const REPO_2 = "b".repeat(64);

  function staleReceipt(unverifiedEditsAfterCheck = 2): RunVerificationReceipt {
    return {
      status: "stale_verification",
      editCalls: 3,
      verifiedKinds: ["test"],
      verificationRunsTotal: 1,
      verificationRunsPassed: 1,
      lastVerificationPassed: true,
      unverifiedEditsAfterCheck,
      hygiene: {
        diffInspected: true,
        testFilesDeleted: 0,
        testCasesDeleted: 0,
        skipsAdded: 0,
        suppressionsAdded: 0,
        assertionsWeakened: 0,
        gateFilesModified: 0,
        emptyCatchesAdded: 0,
        editThrashFiles: 0,
      },
    };
  }

  it("evaluates file_collision purely and suppresses coordinated sameRootTree swarms", () => {
    const baseCollision: ActiveFileCollision = {
      fileId: FILE_A,
      label: "router.ts",
      category: "source",
      repoId: REPO,
      project: "seorak",
      sessionIds: ["s-b", "s-a"],
      agents: ["claude-code", "codex"],
      sameRootTree: false,
    };

    const fired = evaluateLocalFileCollision(baseCollision, NOW);
    expect(fired).toEqual({
      kind: "file_collision",
      sessionId: "s-a",
      project: "seorak",
      repoId: REPO,
      triggeredAt: new Date(NOW).toISOString(),
      signalLabel: "File collision",
      body: "2 active sessions are editing router.ts in the same checkout.",
      deepLink: "seorak://session/s-a",
      interruptionLevel: "active",
    });
    expect(parseSignalBody(fired!.body, "file_collision")).toEqual({
      signalId: "file_collision",
      sessionCount: 2,
      fileLabel: "router.ts",
    });

    // Coordinated subagent tree: never pages.
    expect(
      evaluateLocalFileCollision({ ...baseCollision, sameRootTree: true }, NOW),
    ).toBeNull();
    // Single session or non-repo id: never pages.
    expect(
      evaluateLocalFileCollision({ ...baseCollision, sessionIds: ["s-a"] }, NOW),
    ).toBeNull();
    expect(
      evaluateLocalFileCollision(
        { ...baseCollision, repoId: NON_REPO_PROJECT_ID },
        NOW,
      ),
    ).toBeNull();
    // Unsafe path-like label degrades cleanly to unlabeled copy.
    const unlabeled = evaluateLocalFileCollision(
      { ...baseCollision, label: "src/router.ts" },
      NOW,
    );
    expect(unlabeled?.body).toBe(
      "2 active sessions are editing the same file in this checkout.",
    );
  });

  it("sweeps file_collision once per (repoId, fileId) across 24h and ignores subagent trees", () => {
    const dir = directory();
    const startAt = new Date(NOW - 5 * 60_000).toISOString();
    const editAt1 = new Date(NOW - 2 * 60_000).toISOString();
    const editAt2 = new Date(NOW - 1 * 60_000).toISOString();

    // Two independent sessions edit FILE_A; a parent + child subagent edit FILE_B.
    const events: SessionEvent[] = [
      {
        kind: "session.start",
        eventId: "st-1",
        sessionId: "s-1",
        at: startAt,
        repoId: REPO,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      {
        kind: "session.start",
        eventId: "st-2",
        sessionId: "s-2",
        at: startAt,
        repoId: REPO,
        repoLabel: "seorak",
        agent: "codex",
        agentVersion: "0.144.3",
      },
      {
        kind: "session.start",
        eventId: "st-sub",
        sessionId: "s-sub",
        at: startAt,
        repoId: REPO,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
        parentSessionId: "s-1",
        rootSessionId: "s-1",
        depth: 1,
      },
      {
        kind: "tool.call",
        eventId: "tc-1",
        sessionId: "s-1",
        at: editAt1,
        toolName: "Edit",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_A,
        fileLabel: "auth.ts",
      },
      {
        kind: "tool.call",
        eventId: "tc-2",
        sessionId: "s-2",
        at: editAt2,
        toolName: "ApplyPatch",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        fileId: FILE_A,
      },
      // Parent + child subagent editing FILE_B together must NOT fire file_collision.
      {
        kind: "tool.call",
        eventId: "tc-p",
        sessionId: "s-1",
        at: editAt1,
        toolName: "Write",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_B,
        fileLabel: "swarm.ts",
      },
      {
        kind: "tool.call",
        eventId: "tc-c",
        sessionId: "s-sub",
        at: editAt2,
        toolName: "Edit",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_B,
        fileLabel: "swarm.ts",
      },
    ];
    for (const event of events) appendLocalEvent(event, dir);

    const first = sweepLocalInterventions(settingsWith(), {
      directory: dir,
      nowMs: NOW,
    });
    const collisions = first.filter((f) => f.kind === "file_collision");
    expect(collisions).toHaveLength(1);
    expect(collisions[0]).toMatchObject({
      kind: "file_collision",
      sessionId: "s-1",
      project: "seorak",
      repoId: REPO,
      body: "2 active sessions are editing auth.ts in the same checkout.",
    });

    // Second edit on the colliding file by s-2 within 24h is deduped by (repoId, fileId).
    appendLocalEvent(
      {
        kind: "tool.call",
        eventId: "tc-3",
        sessionId: "s-2",
        at: new Date(NOW + 30_000).toISOString(),
        toolName: "ApplyPatch",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        fileId: FILE_A,
      },
      dir,
    );
    expect(
      sweepLocalInterventions(settingsWith(), {
        directory: dir,
        nowMs: NOW + 60_000,
      }).filter((f) => f.kind === "file_collision"),
    ).toEqual([]);
  });

  it("sweeps stale_verification on ended session.integrity receipts, honors latest-wins clean recovery, and suppresses codex", () => {
    const dir = directory();
    const startAt = new Date(NOW - 20 * 60_000).toISOString();
    const endAt = new Date(NOW - 2 * 60_000).toISOString();

    const events: SessionEvent[] = [
      // 1. Ended claude-code session with stale_verification (2 unverified edits) -> fires!
      {
        kind: "session.start",
        eventId: "sv-st-1",
        sessionId: "sv-1",
        at: startAt,
        repoId: REPO,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      {
        kind: "session.end",
        eventId: "sv-end-1",
        sessionId: "sv-1",
        at: endAt,
        reason: "clear",
      },
      {
        kind: "session.integrity",
        eventId: "sv-int-1",
        sessionId: "sv-1",
        at: endAt,
        repoId: REPO,
        repoLabel: "seorak",
        receipt: staleReceipt(2),
      },
      // 2. Session that emitted stale_verification then re-ran tests and emitted clean -> suppressed!
      {
        kind: "session.start",
        eventId: "sv-st-2",
        sessionId: "sv-recovered",
        at: startAt,
        repoId: REPO,
        repoLabel: "seorak",
        agent: "gemini-cli",
        agentVersion: "0.5.0",
      },
      {
        kind: "session.integrity",
        eventId: "sv-int-2a",
        sessionId: "sv-recovered",
        at: new Date(NOW - 4 * 60_000).toISOString(),
        repoId: REPO,
        repoLabel: "seorak",
        receipt: staleReceipt(1),
      },
      {
        kind: "session.integrity",
        eventId: "sv-int-2b",
        sessionId: "sv-recovered",
        at: endAt,
        repoId: REPO,
        repoLabel: "seorak",
        receipt: {
          ...staleReceipt(0),
          status: "clean",
          unverifiedEditsAfterCheck: 0,
        },
      },
      // 3. Codex session (verification: "none") -> suppressed by agentCanFireSignal!
      {
        kind: "session.start",
        eventId: "sv-st-cx",
        sessionId: "sv-codex",
        at: startAt,
        repoId: REPO,
        repoLabel: "seorak",
        agent: "codex",
        agentVersion: "0.144.3",
      },
      {
        kind: "session.integrity",
        eventId: "sv-int-cx",
        sessionId: "sv-codex",
        at: endAt,
        repoId: REPO,
        repoLabel: "seorak",
        receipt: staleReceipt(2),
      },
      // 4. Backlog receipt past STALE_VERIFICATION_FIRE_HORIZON_MS -> suppressed!
      {
        kind: "session.start",
        eventId: "sv-st-old",
        sessionId: "sv-backlog",
        at: new Date(NOW - 60 * 60_000).toISOString(),
        repoId: REPO_2,
        repoLabel: "atlas",
        agent: "cursor",
        agentVersion: "1.0.0",
      },
      {
        kind: "session.integrity",
        eventId: "sv-int-old",
        sessionId: "sv-backlog",
        at: new Date(NOW - STALE_VERIFICATION_FIRE_HORIZON_MS - 1_000).toISOString(),
        repoId: REPO_2,
        repoLabel: "atlas",
        // No more unverified edits than edit calls, as the event schema requires.
        receipt: staleReceipt(3),
      },
      // 5. A check failed after the edits, so the run is unverified -> its edits still fire!
      {
        kind: "session.start",
        eventId: "sv-st-failed",
        sessionId: "sv-failed-after",
        at: startAt,
        repoId: REPO_2,
        repoLabel: "atlas",
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      {
        kind: "session.integrity",
        eventId: "sv-int-failed",
        sessionId: "sv-failed-after",
        at: endAt,
        repoId: REPO_2,
        repoLabel: "atlas",
        receipt: {
          ...staleReceipt(1),
          status: "unverified",
          verifiedKinds: [],
          lastVerificationPassed: false,
        },
      },
    ];
    for (const event of events) appendLocalEvent(event, dir);

    const fired = sweepLocalInterventions(settingsWith(), {
      directory: dir,
      nowMs: NOW,
    }).filter((f) => f.kind === "stale_verification");

    fired.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    expect(fired).toEqual([
      {
        kind: "stale_verification",
        sessionId: "sv-1",
        project: "seorak",
        repoId: REPO,
        triggeredAt: new Date(NOW).toISOString(),
        signalLabel: "Stale verification",
        body: "Made 2 edits that the last passing test did not see.",
        deepLink: "seorak://session/sv-1",
        interruptionLevel: "active",
      },
      expect.objectContaining({
        sessionId: "sv-failed-after",
        body: "Made 1 unverified edit and left a failed check open.",
      }),
    ]);

    // Subsequent sweep within 24h is deduped.
    expect(
      sweepLocalInterventions(settingsWith(), {
        directory: dir,
        nowMs: NOW + 60_000,
      }).filter((f) => f.kind === "stale_verification"),
    ).toEqual([]);
  });

  it.each(["a stored receipt", "a run that is waiting"])("names the checks that %s leaves open", (from) => {
    const dir = directory();
    const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString();
    const base = {
      kind: "tool.call" as const, sessionId: "sv-named", inputTokens: 0, outputTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0,
    };
    const check = (id: string, kind: "test" | "lint", passed: boolean, secondsAgo: number): SessionEvent => ({
      ...base, eventId: id, at: at(secondsAgo), toolName: "Bash", errored: !passed,
      verificationKind: kind, verificationPassed: passed,
    });
    const events: SessionEvent[] = [
      {
        kind: "session.start", eventId: "named-start", sessionId: "sv-named", at: at(1300),
        repoId: REPO, repoLabel: "seorak", agent: "claude-code", agentVersion: "1.0.0",
      },
      check("lint-1", "lint", false, 1200),
      check("test-1", "test", true, 1190),
      { ...base, eventId: "edit-1", at: at(1180), toolName: "Edit", errored: false, fileId: "a".repeat(64) },
      check("test-2", "test", false, 1170),
    ];
    if (from === "a stored receipt") {
      events.push({
        kind: "session.integrity", eventId: "named-receipt", sessionId: "sv-named", at: at(1160),
        repoId: REPO, repoLabel: "seorak",
        receipt: {
          status: "unverified", editCalls: 1, verifiedKinds: [], verificationRunsTotal: 3,
          verificationRunsPassed: 1, lastVerificationPassed: false, unverifiedEditsAfterCheck: 1,
          hygiene: {
            diffInspected: true, testFilesDeleted: 0, testCasesDeleted: 0, skipsAdded: 0,
            suppressionsAdded: 0, editThrashFiles: 0, assertionsWeakened: 0, gateFilesModified: 0, emptyCatchesAdded: 0,
          },
        },
      });
    }
    for (const event of events) appendLocalEvent(event, dir);
    const fired = sweepLocalInterventions(settingsWith(), { directory: dir, nowMs: NOW });
    expect(fired.find(({ kind }) => kind === "stale_verification")?.body).toBe(
      "Made 1 unverified edit and left a failed test and lint open.",
    );
    const receipt = events.find((event) => event.kind === "session.integrity");
    if (receipt === undefined) return;
    const database = openLocalHistory(dir);
    try {
      expect(untoldOpenFailures(database, receipt, NOW)).toEqual([]);
      expect(untoldOpenFailures(database, receipt, NOW + 25 * 60 * 60_000)).toEqual(["test", "lint"]);
    } finally {
      database.close();
    }
  });

  it("honors per-project staleVerificationEdits threshold overrides and avoids mid-turn false alarms", () => {
    const dir = directory();
    // Active mid-turn session (last event 5s ago, status === "active", no Stop turn):
    // must NOT spam stale_verification mid-turn before tests run!
    appendLocalEvent(
      {
        kind: "session.start",
        eventId: "live-st",
        sessionId: "live-midturn",
        at: new Date(NOW - 3 * 60_000).toISOString(),
        repoId: REPO,
        repoLabel: "seorak",
        agent: "antigravity",
        agentVersion: "1.0.0",
      },
      dir,
    );
    appendLocalEvent(
      {
        kind: "tool.call",
        eventId: "live-check",
        sessionId: "live-midturn",
        at: new Date(NOW - 20_000).toISOString(),
        toolName: "Bash",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        verificationKind: "test",
        verificationPassed: true,
      },
      dir,
    );
    appendLocalEvent(
      {
        kind: "tool.call",
        eventId: "live-edit-1",
        sessionId: "live-midturn",
        at: new Date(NOW - 5_000).toISOString(),
        toolName: "Edit",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_A,
      },
      dir,
    );

    expect(
      sweepLocalInterventions(settingsWith(), {
        directory: dir,
        nowMs: NOW,
      }).filter((f) => f.kind === "stale_verification"),
    ).toEqual([]);

    // Once the session goes idle (60s later), 1 unverified edit is still below a
    // per-project override of staleVerificationEdits: 2, then crosses when lowered to 1.
    const strictSettings = settingsWith({
      perProject: {
        [REPO]: {
          muted: false,
          overrides: {
            stale_verification: {
              thresholds: { staleVerificationEdits: 2 },
            },
          },
        },
      },
    } as Partial<NotificationSettings>);
    expect(
      sweepLocalInterventions(strictSettings, {
        directory: dir,
        nowMs: NOW + 60_000,
      }).filter((f) => f.kind === "stale_verification"),
    ).toEqual([]);

    const defaultFired = sweepLocalInterventions(settingsWith(), {
      directory: dir,
      nowMs: NOW + 60_000,
    }).filter((f) => f.kind === "stale_verification");
    expect(defaultFired).toHaveLength(1);
    expect(defaultFired[0]?.body).toBe(
      "Made 1 edit that the last passing test did not see.",
    );
  });

  it("reads a check from before a resume as passed until an edit after the resume follows none", () => {
    const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
    const begin = (minutesAgo: number): SessionEvent => ({
      kind: "session.start",
      eventId: `start-${minutesAgo}`,
      sessionId: "resumed",
      at: at(minutesAgo),
      repoId: REPO,
      repoLabel: "seorak",
      agent: "claude-code",
      agentVersion: "1.0.0",
    });
    const call = (minutesAgo: number, what: Partial<ToolCallEvent>): SessionEvent => ({
      kind: "tool.call",
      eventId: `call-${minutesAgo}`,
      sessionId: "resumed",
      at: at(minutesAgo),
      toolName: "Bash",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      ...what,
    });
    const edit = (minutesAgo: number) => call(minutesAgo, { toolName: "Edit", fileId: FILE_A });
    const check = (minutesAgo: number) =>
      call(minutesAgo, { verificationKind: "test", verificationPassed: true });
    const before: SessionEvent[] = [
      begin(180),
      edit(170),
      check(160),
      { kind: "session.end", eventId: "end", sessionId: "resumed", at: at(150), reason: "clear" },
      begin(5),
    ];
    const bodies = (events: readonly SessionEvent[]) => {
      const dir = directory();
      for (const event of events) appendLocalEvent(event, dir);
      return sweepLocalInterventions(settingsWith(), { directory: dir, nowMs: NOW })
        .filter((fire) => fire.kind === "stale_verification")
        .map((fire) => fire.body);
    };
    expect(bodies(before)).toEqual([]);
    expect(bodies([...before, edit(3)])).toEqual(["Made 1 edit that the last passing test did not see."]);
    expect(bodies([...before, edit(3), check(2)])).toEqual([]);
  });

  it("evaluateLocalFullMachine rounds sub-tenth metrics and falls back to repoId prefix when unlabeled", () => {
    const unlabeledRepo = evaluateLocalFullMachine(
      {
        command: "cargo:test",
        commandCores: 2.04,
        load1m: 12.04,
        cpuCores: 12,
        repoId: REPO,
        project: "",
        sessionId: "s-1",
        triggeredAt: new Date(NOW).toISOString(),
      },
      DEFAULT_THRESHOLDS,
    );
    expect(unlabeledRepo).toMatchObject({
      kind: "full_machine",
      project: REPO.slice(0, 12),
      repoId: REPO,
    });

    const tinyLoad = evaluateLocalFullMachine(
      {
        command: "vitest",
        commandCores: 2,
        load1m: 0.04,
        cpuCores: 1,
        repoId: null,
        project: null,
        sessionId: null,
        triggeredAt: new Date(NOW).toISOString(),
      },
      { ...DEFAULT_THRESHOLDS, fullMachineLoadMultiplier: 0.01 },
    );
    expect(tinyLoad?.project).toBe("This machine");
    expect(tinyLoad?.body).toContain("about 0.04 threads");

    expect(
      evaluateLocalStaleVerification(
        {
          sessionId: "s-1",
          repoId: REPO,
          repoLabel: "",
          at: new Date(NOW - 1_000).toISOString(),
          receipt: staleReceipt(3),
        },
        DEFAULT_THRESHOLDS,
        NOW,
      )?.project,
    ).toBe(REPO.slice(0, 12));
  });
});

describe("the retry loop of a session that goes on after its end", () => {
  const minute = (count: number) => Date.parse("2026-08-01T12:00:00.000Z") + count * 60_000;
  const sent = (dir: string, atMinute: number, event: Record<string, unknown>, storedAt = atMinute) => {
    // A row takes the time it was stored from the clock itself.
    vi.useFakeTimers({ now: minute(storedAt), toFake: ["Date"] });
    appendLocalEvent(
      {
        eventId: `${String(event.kind)}-${atMinute}`,
        sessionId: "s-1",
        at: new Date(minute(atMinute)).toISOString(),
        ...event,
      } as SessionEvent,
      dir,
      minute(storedAt),
    );
  };
  afterEach(() => vi.useRealTimers());
  const START = { kind: "session.start", repoId: REPO, repoLabel: "seorak", agent: "claude-code", agentVersion: "1" };
  const END = { kind: "session.end", reason: "prompt_input_exit" };
  const FAILED = {
    kind: "tool.call", toolName: "Bash", errored: true, costUsd: 0,
    inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
  };
  const toldAt = (dir: string, atMinute: number) =>
    sweepLocalInterventions(settingsWith(), { directory: dir, nowMs: minute(atMinute) }).map((fire) => fire.body);

  it("counts only the failures since a resume that came minutes after the end", () => {
    const dir = directory();
    sent(dir, 0, START);
    for (const failed of [1, 2, 3, 4]) sent(dir, failed, FAILED);
    sent(dir, 5, END);
    sent(dir, 8, START);
    for (const failed of [9, 10]) sent(dir, failed, FAILED);
    expect(toldAt(dir, 11)).toEqual([]);

    sent(dir, 12, FAILED);
    expect(toldAt(dir, 13)).toEqual(["Stuck retrying, failed Bash 3 times in a row."]);
  });

  it("goes by the latest of two ends, whichever arrived last", () => {
    const dir = directory();
    sent(dir, 0, START);
    sent(dir, 4, FAILED);
    sent(dir, 5, END);
    for (const failed of [6, 7]) sent(dir, failed, FAILED);
    sent(dir, 3, END, 7);
    expect(toldAt(dir, 8)).toEqual([]);

    sent(dir, 8, FAILED);
    expect(toldAt(dir, 9)).toEqual(["Stuck retrying, failed Bash 3 times in a row."]);
  });

  it("goes by the order of arrival for calls at the instant of the end", () => {
    const dir = directory();
    sent(dir, 0, START);
    sent(dir, 5, { ...FAILED, eventId: "before the end" });
    sent(dir, 5, END);
    sent(dir, 5, { ...FAILED, eventId: "after the end" });
    sent(dir, 6, FAILED);
    expect(toldAt(dir, 7)).toEqual([]);

    sent(dir, 7, FAILED);
    expect(toldAt(dir, 8)).toEqual(["Stuck retrying, failed Bash 3 times in a row."]);
  });

  it("counts the failures after an end from when the clock was an hour ahead", () => {
    const dir = directory();
    sent(dir, 60, START);
    for (const failed of [61, 62]) sent(dir, failed, FAILED);
    sent(dir, 63, END);
    sent(dir, 5, START);
    for (const failed of [6, 7]) sent(dir, failed, FAILED);
    expect(toldAt(dir, 8)).toEqual([]);

    sent(dir, 8, FAILED);
    expect(toldAt(dir, 9)).toEqual(["Stuck retrying, failed Bash 3 times in a row."]);
  });

  it("counts every failure after the end when the end arrives late", () => {
    const dir = directory();
    sent(dir, 0, START);
    for (const failed of [1, 2, 4, 5]) sent(dir, failed, FAILED);
    sent(dir, 3, END, 5);
    sent(dir, 6, FAILED);
    expect(toldAt(dir, 7)).toEqual(["Stuck retrying, failed Bash 3 times in a row."]);
  });
});
