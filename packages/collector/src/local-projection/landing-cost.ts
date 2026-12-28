/**
 * local-projection/landing-cost.ts - what runs cost, split by whether a commit landed
 * while they ran. Pure: it reads what the window already measured.
 *
 * Mirrors `packages/worker/src/eventlog/landingCost.ts` rule for rule.
 */
import type { LandingCostLeg, LandingPerformance } from "@seorak/types";
import { PERFORMANCE_SAMPLE_FLOOR } from "@seorak/types";
import { medianAboveFloor, sumOrNull } from "./performance-math.ts";

export interface LandingSessionInput {
  sessionId: string;
  rootSessionId?: string;
  measuredWork: boolean;
  /** Cost inside the window, undefined when it could not be priced. */
  costUsd: number | undefined;
  /** Some tokens of the session have no price, so `costUsd` is less than it cost. */
  costPartial?: boolean;
}

interface LegAcc {
  runs: number;
  costs: number[];
}

function finalizeLeg(acc: LegAcc): LandingCostLeg {
  return {
    runs: acc.runs,
    pricedRuns: acc.costs.length,
    costUsd: sumOrNull(acc.costs),
    medianCostUsd: medianAboveFloor(acc.costs),
  };
}

/**
 * `shipBySession` says of each session whose commits are known whether it landed one, as
 * the ship rate counts it. A session that is not in it could not be told.
 */
export function buildLandingPerformance(
  sessions: readonly LandingSessionInput[],
  shipBySession: ReadonlyMap<string, { shipped: number; determinable: number }>,
): LandingPerformance {
  const membersByRun = new Map<string, LandingSessionInput[]>();
  for (const session of sessions) {
    if (!session.measuredWork) continue;
    const runId = session.rootSessionId ?? session.sessionId;
    const members = membersByRun.get(runId);
    if (members) members.push(session);
    else membersByRun.set(runId, [session]);
  }

  const landed: LegAcc = { runs: 0, costs: [] };
  const notLanded: LegAcc = { runs: 0, costs: [] };
  const undetermined: LegAcc = { runs: 0, costs: [] };

  for (const members of membersByRun.values()) {
    let sawCommit = false;
    let couldTell = false;
    const memberCosts: number[] = [];
    for (const member of members) {
      const ship = shipBySession.get(member.sessionId);
      if (ship !== undefined && ship.determinable > 0) couldTell = true;
      if (ship !== undefined && ship.shipped > 0) sawCommit = true;
      if (
        member.costUsd !== undefined &&
        Number.isFinite(member.costUsd) &&
        // Tokens cost more than nothing, so $0 is a session that reported none.
        member.costUsd > 0 &&
        member.costPartial !== true
      ) {
        memberCosts.push(member.costUsd);
      }
    }
    const leg = sawCommit ? landed : couldTell ? notLanded : undetermined;
    leg.runs += 1;
    const runCost = sumOrNull(memberCosts);
    if (runCost !== null && memberCosts.length === members.length) {
      leg.costs.push(runCost);
    }
  }

  const allPriced =
    landed.costs.length === landed.runs && notLanded.costs.length === notLanded.runs;
  const determinedCost = sumOrNull([...landed.costs, ...notLanded.costs]);

  return {
    landed: finalizeLeg(landed),
    notLanded: finalizeLeg(notLanded),
    undetermined: finalizeLeg(undetermined),
    costPerLandedRun:
      landed.runs >= PERFORMANCE_SAMPLE_FLOOR && allPriced && determinedCost !== null
        ? determinedCost / landed.runs
        : null,
  };
}
