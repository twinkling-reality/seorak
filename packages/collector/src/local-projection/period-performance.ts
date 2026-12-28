/**
 * What a period summary says about performance. The owner cell keeps the same
 * module, and `check-private-query-parity.mjs` holds the two equal.
 */
import {
  emptyHumanWaitPerformance,
  emptyLandingPerformance,
  type PerformanceSnapshot,
  type PrivatePeriodPerformance,
} from "@seorak/types";

/** The part of a period's performance that holds for all projects together. */
export function periodPerformance(performance: PerformanceSnapshot): PrivatePeriodPerformance {
  const { landing, autonomy, verificationLoops } = performance;
  let recovery: PrivatePeriodPerformance["recovery"] = null;
  if (verificationLoops.recovery) {
    const { byKind: _byKind, ...overall } = verificationLoops.recovery;
    recovery = overall;
  }
  return {
    landing: landing ?? emptyLandingPerformance(),
    waits: autonomy.waits ?? emptyHumanWaitPerformance(),
    recovery,
  };
}
