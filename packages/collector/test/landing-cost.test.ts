/**
 * landing-cost.test.ts - what counts as a run in which a commit landed, and when
 * its cost may be stated. The worker holds the same rules and the same cases.
 */
import { describe, expect, it } from "vitest";
import { emptyLandingPerformance } from "@seorak/types";
import {
  buildLandingPerformance,
  type LandingSessionInput,
} from "../src/local-projection/landing-cost.ts";

type Ship = [string, { shipped: number; determinable: number }];

const session = (
  sessionId: string,
  costUsd?: number,
  extra: Partial<LandingSessionInput> = {},
): LandingSessionInput => ({ sessionId, costUsd, measuredWork: true, ...extra });
const landed = (id: string): Ship => [id, { shipped: 1, determinable: 1 }];
const none = (id: string): Ship => [id, { shipped: 0, determinable: 1 }];

const build = (sessions: LandingSessionInput[], ship: Ship[]) =>
  buildLandingPerformance(sessions, new Map(ship));

/** `count` runs of one session each, costing 1, 2, 3 and so on. */
const runs = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => session(`${prefix}${i}`, i + 1));

describe("cost of runs that landed a commit", () => {
  it("is empty without a session", () => {
    expect(build([], [])).toEqual(emptyLandingPerformance());
  });

  it("puts a run without a measured commit count apart, never under no commit", () => {
    const result = build(
      [session("a", 1), session("b", 2), session("c", 3), session("d", 4)],
      [landed("a"), none("b"), ["c", { shipped: 0, determinable: 0 }]],
    );
    expect(result.landed).toMatchObject({ runs: 1, costUsd: 1 });
    expect(result.notLanded).toMatchObject({ runs: 1, costUsd: 2 });
    expect(result.undetermined).toMatchObject({ runs: 2, costUsd: 7 });
  });

  it("takes one delta with a commit as enough, as the ship rate does", () => {
    const result = build([session("a", 1)], [["a", { shipped: 1, determinable: 3 }]]);
    expect(result.landed.runs).toBe(1);
    expect(result.notLanded.runs).toBe(0);
  });

  it("adds subagents to the run of their root, whoever measured the commit", () => {
    const result = build(
      [
        session("root", 1, { rootSessionId: "root" }),
        session("child", 0.5, { rootSessionId: "root" }),
        session("orphan", 0.25, { rootSessionId: "gone" }),
      ],
      [none("root"), landed("child"), none("orphan")],
    );
    expect(result.landed).toMatchObject({ runs: 1, pricedRuns: 1, costUsd: 1.5 });
    expect(result.notLanded).toMatchObject({ runs: 1, pricedRuns: 1, costUsd: 0.25 });
  });

  it("leaves out sessions without measured work, their commits included", () => {
    const idle = { measuredWork: false };
    expect(build([session("a", undefined, idle)], [landed("a")])).toEqual(
      emptyLandingPerformance(),
    );
    expect(
      build(
        [session("root", 1), session("child", undefined, { rootSessionId: "root", ...idle })],
        [none("root")],
      ).notLanded,
    ).toMatchObject({ runs: 1, pricedRuns: 1, costUsd: 1 });
  });

  it("counts a run with one unpriced session and does not price it", () => {
    const result = build(
      [session("root", 1), session("child", undefined, { rootSessionId: "root" })],
      [landed("root")],
    );
    expect(result.landed).toEqual({
      runs: 1,
      pricedRuns: 0,
      costUsd: null,
      medianCostUsd: null,
    });
  });

  it("does not price a run whose session measured no usage, at $0 or at anything", () => {
    const result = build([session("a", 0), session("b", 2)], [landed("a"), landed("b")]);
    expect(result.landed).toEqual({ runs: 2, pricedRuns: 1, costUsd: 2, medianCostUsd: null });
  });

  it("does not price a run with a session that is priced in part only", () => {
    const partly = session("a4", 5, { costPartial: true });
    const result = build([...runs("a", 4), partly, session("b0", 9)], [
      ...Array.from({ length: 5 }, (_, i) => landed(`a${i}`)),
      none("b0"),
    ]);
    expect(result.landed).toEqual({ runs: 5, pricedRuns: 4, costUsd: 10, medianCostUsd: null });
    expect(result.costPerLandedRun).toBeNull();
  });

  it("states a median and the cost of a landed run from five runs on", () => {
    const four = runs("l", 4);
    const below = build([...four, ...runs("n", 5)], [
      ...four.map((s) => landed(s.sessionId)),
      ...runs("n", 5).map((s) => none(s.sessionId)),
    ]);
    expect(below.landed).toMatchObject({ runs: 4, costUsd: 10, medianCostUsd: null });
    expect(below.notLanded).toMatchObject({ runs: 5, costUsd: 15, medianCostUsd: 3 });
    expect(below.costPerLandedRun).toBeNull();

    const five = runs("l", 5);
    const enough = build([...five, session("n", 5)], [
      ...five.map((s) => landed(s.sessionId)),
      none("n"),
    ]);
    expect(enough.landed.medianCostUsd).toBe(3);
    expect(enough.costPerLandedRun).toBe((15 + 5) / 5);
  });

  it("does not state the cost of a landed run when a run without a commit has no price", () => {
    const five = runs("l", 5);
    const ship = five.map((s) => landed(s.sessionId));
    expect(build([...five, session("n")], [...ship, none("n")]).costPerLandedRun).toBeNull();
    // A run nobody could tell is in neither sum, so its missing price does not matter.
    expect(build([...five, session("u")], ship).costPerLandedRun).toBe(3);
  });

  it("does not depend on the order of the sessions", () => {
    const sessions = [0.1, 0.2, 0.3, 0.7, 1.1, 2.3].map((cost, i) => session(`s${i}`, cost));
    const ship = sessions.map((s) => landed(s.sessionId));
    expect(build([...sessions].reverse(), ship)).toEqual(build(sessions, ship));
  });
});
