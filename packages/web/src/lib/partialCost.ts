// A run whose mark `partial` says that its cost is only a part, and a change between two
// periods of which one has such a mark. The pages do not read the marks yet. They would show
// the part as the whole cost, and what is missing as a rise or a fall. So here such a run
// loses its cost and such a change its earlier sum: they show "--", as for every cost that
// is not known. Once a page says "at least $4.18" (docs/specs/partial-sums.md), this file and
// its three callers go.
import {
  partialOf,
  type CostDelta,
  type OverviewSnapshot,
  type SessionSummary,
  type UsagePartial,
} from '@seorak/types';

const isPart = (run: SessionSummary) => partialOf(run.partial).cost;
const withoutCost = (run: SessionSummary) => ({ ...run, costUsd: null, burnRateUsdPerMin: null });

export function withoutPartCosts(runs: readonly SessionSummary[]): SessionSummary[] {
  return runs.map((run) => (isPart(run) ? withoutCost(run) : run));
}

/** For the run page, which adds up the runs of a tree and passes over one without a cost: a
 *  part takes the cost from its whole tree, or the sum would miss even what is known of it. */
export function withoutPartTrees(runs: readonly SessionSummary[]): SessionSummary[] {
  const byId = new Map(runs.map((run) => [run.sessionId, run]));
  const rootOf = (run: SessionSummary): string => {
    const below = new Set<SessionSummary>();
    let root = run;
    for (;;) {
      const parent = byId.get(root.parentSessionId ?? '');
      if (parent === undefined || below.has(parent)) return root.sessionId;
      below.add(root);
      root = parent;
    }
  };
  const roots = new Set(runs.filter(isPart).map(rootOf));
  return runs.map((run) => (roots.has(rootOf(run)) ? withoutCost(run) : run));
}

function changeOfWholes(delta: CostDelta | null, partial: UsagePartial | undefined): CostDelta | null {
  if (delta === null || !(partialOf(partial).cost || partialOf(delta.previousPartial).cost)) return delta;
  return { current: delta.current, previous: null };
}

export function withoutPartChanges(usage: OverviewSnapshot['usage']): OverviewSnapshot['usage'] {
  return {
    ...usage,
    cost: { ...usage.cost, delta: changeOfWholes(usage.cost.delta, usage.partial) },
    projects: usage.projects.map((project) => ({
      ...project,
      costDelta: changeOfWholes(project.costDelta, project.partial),
    })),
  };
}
