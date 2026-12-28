import { emptyHumanWaitPerformance, emptyLandingPerformance, type HumanWaitStat, type PrivatePeriodPerformance } from "@seorak/types";
import { describe, expect, it } from "vitest";
import { landingText, recoveryText, waitsText } from "../src/local-chat/run-performance-text.ts";

const nothing: PrivatePeriodPerformance = {
  landing: emptyLandingPerformance(),
  waits: emptyHumanWaitPerformance(),
  recovery: null,
};
const leg = (runs: number, medianCostUsd: number | null) => ({
  runs,
  pricedRuns: runs,
  costUsd: runs === 0 ? null : runs,
  medianCostUsd,
});
const wait = (count: number, totalMs: number, medianMs: number | null, overLimit = 0): HumanWaitStat => ({
  count,
  totalMs,
  medianMs,
  overLimit,
  droppedCount: 0,
});
const loops = {
  sessionsObserved: 3,
  loops: 8,
  passedWithoutEdit: 0,
  unresolved: 0,
  medianActiveMsToGreen: null,
  medianCallsToGreen: null,
  pricedLoops: 0,
  medianCostUsd: null,
  droppedCount: 0,
};

describe("the sentences about commits, waits and failed checks", () => {
  it("say nothing where nothing was measured", () => {
    expect([landingText(nothing), waitsText(nothing), recoveryText(nothing)]).toEqual([null, null, null]);
    const zero = wait(0, 0, null);
    expect(waitsText({ ...nothing, waits: { sessionsObserved: 1, approval: zero, idlePrompt: zero, turnEnd: zero } })).toBeNull();
    expect(recoveryText({ ...nothing, recovery: { ...loops, loops: 0 } })).toBeNull();
    // Runs for which nobody could tell are not runs without a commit.
    expect(landingText({ ...nothing, landing: { ...nothing.landing, undetermined: leg(4, null) } })).toBeNull();
  });

  it("name the costs that exist", () => {
    const landing = { landed: leg(12, 1.5), notLanded: leg(4, null), undetermined: leg(0, null), costPerLandedRun: 2.25 };
    expect(landingText({ ...nothing, landing })).toBe(
      "A commit landed during 12 of 16 runs. Estimated median cost of a run: $1.50 with one. All measured runs together cost an estimated $2.25 for each run with a commit.",
    );
    const cheap = { landed: leg(5, 0.001), notLanded: leg(5, 0.002), undetermined: leg(0, null), costPerLandedRun: 0.003 };
    expect(landingText({ ...nothing, landing: cheap })).toBe(
      "A commit landed during 5 of 10 runs. Estimated median cost of a run: under $0.01 with one, under $0.01 without. All measured runs together cost an estimated under $0.01 for each run with a commit.",
    );
    const partly = { ...landing, landed: { ...leg(12, 1.5), pricedRuns: 7 }, notLanded: leg(6, 1) };
    expect(landingText({ ...nothing, landing: { ...partly, costPerLandedRun: null } })).toBe(
      "A commit landed during 12 of 18 runs. Estimated median cost of a run: $1.50 with one (7 priced runs), $1.00 without.",
    );
    expect(
      landingText({
        ...nothing,
        landing: { landed: leg(0, null), notLanded: leg(1, null), undetermined: leg(2, null), costPerLandedRun: null },
      }),
    ).toBe("A commit landed during 0 of 1 run, and 2 more could not be measured.");
  });

  it("keep the kinds of waits apart", () => {
    expect(
      waitsText({
        ...nothing,
        waits: { sessionsObserved: 2, approval: wait(1, 40_000, null), idlePrompt: wait(6, 900_000, 120_000, 2), turnEnd: wait(0, 0, null) },
      }),
    ).toBe(
      "Waited for you: 1 approval (40s in all), 6 prompts after an idle notice (15m in all, median 2m), in 2 sessions that report waits (whole sessions active in the period). 2 waits over 30m left out.",
    );
    expect(
      waitsText({
        ...nothing,
        waits: { sessionsObserved: 1, approval: wait(0, 0, null, 1), idlePrompt: wait(0, 0, null), turnEnd: wait(0, 0, null) },
      }),
    ).toBe("1 wait over 30m left out.");
    expect(
      waitsText({
        ...nothing,
        waits: { sessionsObserved: 1, approval: null, idlePrompt: null, turnEnd: wait(1, 5_000, null, 3) },
      }),
    ).toBe(
      "Waited for you: 1 prompt before any notice (5s in all), in 1 session that reports waits (whole sessions active in the period). 3 waits over 30m left out.",
    );
  });

  it("count the failures that passed again", () => {
    // Nothing passed again: that is said, not left out.
    expect(recoveryText({ ...nothing, recovery: { ...loops, loops: 0, unresolved: 3 } })).toContain(
      "passed again 0 of 3 times",
    );
    expect(recoveryText({ ...nothing, recovery: { ...loops, unresolved: 2 } })).toBe(
      "After a failed check, the same kind passed again 8 of 10 times (whole sessions active in the period).",
    );
    expect(
      recoveryText({
        ...nothing,
        recovery: { ...loops, passedWithoutEdit: 3, medianActiveMsToGreen: 200_000, medianCallsToGreen: 3.5, medianCostUsd: 0.4 },
      }),
    ).toBe(
      "After a failed check, the same kind passed again 8 of 8 times, 3 without an edit tool (whole sessions active in the period). Median way back: 3m of work, 3.5 calls, $0.40.",
    );
    expect(recoveryText({ ...nothing, recovery: { ...loops, medianCostUsd: 0.004 } })).toContain(
      "Median way back: under $0.01.",
    );
    expect(recoveryText({ ...nothing, recovery: { ...loops, medianCostUsd: 0 } })).toContain("back: $0.00.");
  });
});
