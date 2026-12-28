/**
 * What the sums of a period lack, added up for each row of the answer. `UsagePartial` in
 * `@seorak/types` says what a mark means. packages/worker/src/eventlog/usagePartial.ts has the same rules
 * for the other plane, and the parity gates compare the marks of the two.
 */
import type { AgentId, MarksOfPeriod, UsagePartial, UsagePlace } from "@seorak/types";

/** The mark of two rows together. Absent when neither lacks anything. */
export function addPartial(
  a: UsagePartial | undefined,
  b: UsagePartial | undefined,
): UsagePartial | undefined {
  const unpricedTokens = (a?.unpricedTokens ?? 0) + (b?.unpricedTokens ?? 0);
  const unreadCalls = (a?.unreadCalls ?? 0) + (b?.unreadCalls ?? 0);
  const [older, leftOutSince] = [a?.leftOutSince ?? "", b?.leftOutSince ?? ""].sort();
  const sum: UsagePartial = {
    ...(unpricedTokens > 0 ? { unpricedTokens } : {}),
    ...(unreadCalls > 0 ? { unreadCalls } : {}),
    ...(leftOutSince || older ? { leftOutSince: leftOutSince || older } : {}),
  };
  return Object.keys(sum).length === 0 ? undefined : sum;
}

/** The marks of one period, for each row that a reader may ask for. */
export class PartialMarks implements MarksOfPeriod {
  readonly #marks = new Map<string, UsagePartial>();
  readonly #agentDays = new Map<string, Map<string, { agent: AgentId; day: string }>>();

  note({ repoId, agent, day, model }: UsagePlace, partial: UsagePartial): void {
    for (const repo of repoId === undefined ? [undefined] : [undefined, repoId]) {
      this.#add({ repoId: repo }, partial);
      if (agent !== undefined) this.#add({ repoId: repo, agent }, partial);
      if (day !== undefined) this.#add({ repoId: repo, day }, partial);
      if (agent !== undefined && day !== undefined) {
        this.#add({ repoId: repo, agent, day }, partial);
        const days = this.#agentDays.get(repo ?? "") ?? new Map();
        this.#agentDays.set(repo ?? "", days.set(keyOf({ agent, day }), { agent, day }));
      }
      if (agent !== undefined && model !== undefined) this.#add({ repoId: repo, agent, model }, partial);
    }
  }

  #add(place: UsagePlace, partial: UsagePartial): void {
    const sum = addPartial(this.#marks.get(keyOf(place)), partial);
    if (sum !== undefined) this.#marks.set(keyOf(place), sum);
  }

  of(place: UsagePlace): UsagePartial | undefined {
    return this.#marks.get(keyOf(place));
  }

  agentDays(repoId?: string): { agent: AgentId; day: string }[] {
    return [...(this.#agentDays.get(repoId ?? "")?.values() ?? [])];
  }
}

const keyOf = ({ repoId, agent, day, model }: UsagePlace): string =>
  JSON.stringify([repoId, agent, day, model]);
