import type { AgentId } from "./agent.ts";
import type { AgentDailyPoint, CostDelta, DailyPoint, ModelRollup, OverviewSnapshot, ProjectRollup, UsageSnapshot } from "./overview.ts";
import type { IsoTimestamp } from "./primitives.ts";

/**
 * What the tokens and the cost of one row go without. Every row that shows usage has it
 * under the same name, `partial`, and leaves it out while its sums are whole.
 *
 * Each member is one reason, and says what it takes away:
 * - `unpricedTokens`: the cost lacks them, the tokens of the row hold them;
 * - `unreadCalls` and `leftOutSince`: tokens and cost both lack it.
 *
 * The marks of the projects, of the agents and of the days of a period add up to the mark
 * of the period, as their sums do: the two numbers by adding, `leftOutSince` by taking
 * the newest. A row by model names only `unpricedTokens`, because a call that could not
 * be read names no model.
 *
 * Absent means that nothing is known to be missing. A worker or a collector that is older
 * than the mark never sends it, so for its answers absent does not prove a whole sum. For
 * a cost `null` with a mark is a cost that nobody knows, and a number with a mark is the
 * part that is known. `usage.cost.costPartial` is a narrower question and keeps its
 * meaning: a session with no price at all, or usage of an older version.
 */
export interface UsagePartial {
  /** Tokens for which no price is known, with cache reads and writes, as in `UnpricedModel`. */
  unpricedTokens?: number;
  /** Calls whose usage could not be read. How much they used is not known. */
  unreadCalls?: number;
  /** When the newest usage was made that an older version counted and that is left out.
   *  How much it was is not known. The hosted plane knows a call by its hour and names the
   *  end of it. */
  leftOutSince?: IsoTimestamp;
}

/** What a mark takes from a row. */
export function partialOf(partial: UsagePartial | undefined): { tokens: boolean; cost: boolean } {
  const tokens = partial?.unreadCalls !== undefined || partial?.leftOutSince !== undefined;
  return { tokens, cost: tokens || partial?.unpricedTokens !== undefined };
}

/** The field of a row, to be spread into it. */
export function partialField(partial: UsagePartial | undefined): { partial?: UsagePartial } {
  return partial === undefined ? {} : { partial };
}

/** A row whose cost is shown, with the models it ran where the answer names them. */
export interface PartialCost {
  partial?: UsagePartial | undefined;
  models?: readonly Pick<ModelRollup, "tokensTotal" | "costUsd">[];
}

/**
 * Why the costs of these rows are only a part, in the words that every surface shows; null
 * when nothing is known to be missing. One text for all of them, so that a list says it
 * once. It speaks of a model only when one has no price, because tokens can also name none.
 */
export function partialCostText(rows: readonly PartialCost[]): string | null {
  const lacks = (reason: keyof UsagePartial) => rows.filter(({ partial }) => partial?.[reason] !== undefined);
  const unpriced = lacks("unpricedTokens");
  const words = [
    ...(unpriced.length > 0 ? ["unpriced"] : []),
    ...(lacks("unreadCalls").length > 0 ? ["not read"] : []),
    ...(lacks("leftOutSince").length > 0 ? ["left out"] : []),
  ];
  if (words.length === 0) return null;
  const isOfModels =
    words.length === 1 &&
    unpriced.length > 0 &&
    unpriced.every(({ models = [] }) => models.some((model) => model.tokensTotal > 0 && model.costUsd === null));
  const last = words.pop()!;
  return `some ${isOfModels ? "model usage" : "usage"} was ${words.length > 0 ? `${words.join(", ")} or ${last}` : last}`;
}

/** Whether a period lacks a cost that none of its days says: what only the state of a
 *  session knows has no day. */
export function lacksCostOfNoDay({ partial, dailyTrends }: Pick<UsageSnapshot, "partial" | "dailyTrends">): boolean {
  return (["unpricedTokens", "unreadCalls"] as const).some(
    (reason) =>
      (partial?.[reason] ?? 0) > dailyTrends.reduce((sum, day) => sum + (day.partial?.[reason] ?? 0), 0),
  );
}

/** Where usage belongs. What is not known of it is left out, and no row of that kind gets it. */
export interface UsagePlace {
  repoId?: string | undefined;
  agent?: AgentId | undefined;
  day?: string | undefined;
  /** Only for tokens without a price that name their model. */
  model?: string | undefined;
}

/** The marks of a period, as each plane adds them up. */
export interface MarksOfPeriod {
  /** The mark of the row that adds up everything of a place; `{}` is the whole period. */
  of(place: UsagePlace): UsagePartial | undefined;
  /** The days of each agent that have a mark, of all projects or of one. */
  agentDays(repoId?: string): readonly { agent: AgentId; day: string }[];
}

/** The overview with the mark on each of its rows. Both planes add up what they leave out
 *  and ask this, so that they mark the same rows. A day on which nothing could be read, of
 *  an agent or at all, gets a row of its own, or its mark would stand nowhere. A day of no dollars beside
 *  tokens without a price has a cost that nobody knows, as its period has. `before` holds the
 *  marks of the period before, which only the changes of the cost name. */
export function withPartialMarks<T extends OverviewSnapshot>(
  overview: T,
  marks: MarksOfPeriod,
  before: Pick<MarksOfPeriod, "of">,
): T {
  if (marks.of({}) === undefined && before.of({}) === undefined) return overview;
  const markBefore = (delta: CostDelta | null, place: UsagePlace): CostDelta | null => {
    const previousPartial = before.of(place);
    return delta === null || delta.previous === null || previousPartial === undefined
      ? delta
      : { ...delta, previousPartial };
  };
  const mark = <R extends object>(row: R, place: UsagePlace): R => ({
    ...row,
    ...partialField(marks.of(place)),
  });
  const markDays = (rows: readonly DailyPoint[], repoId?: string): DailyPoint[] => {
    const known = new Set(rows.map(({ day }) => day));
    const missing = new Set(marks.agentDays(repoId).map(({ day }) => day).filter((day) => !known.has(day)));
    return [...rows, ...[...missing].map((day) => ({ day, sessions: 0, costUsd: null }))]
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((row) => markDay(row, repoId));
  };
  const markDay = (row: DailyPoint, repoId?: string): DailyPoint => {
    const marked = mark(row, { repoId, day: row.day });
    return row.costUsd === 0 && marked.partial?.unpricedTokens !== undefined ? { ...marked, costUsd: null } : marked;
  };
  const rowsOf = <R extends Pick<ProjectRollup, "byAgent" | "agentModels" | "agentDaily">>(
    rows: R,
    repoId?: string,
  ): R => ({
    ...rows,
    byAgent: rows.byAgent.map((row) => mark(row, { repoId, agent: row.agent })),
    agentModels: rows.agentModels.map((row) => mark(row, { repoId, agent: row.agent, model: row.model })),
    agentDaily: withDays(rows.agentDaily, marks.agentDays(repoId)).map((row) => mark(row, { repoId, agent: row.agent, day: row.day })),
  });
  return {
    ...overview,
    usage: {
      ...mark(overview.usage, {}),
      cost: { ...overview.usage.cost, delta: markBefore(overview.usage.cost.delta, {}) },
      dailyTrends: markDays(overview.usage.dailyTrends),
      projects: overview.usage.projects.map((project) => {
        const { repoId } = project;
        return {
          ...rowsOf(mark(project, { repoId }), repoId),
          costDelta: markBefore(project.costDelta, { repoId }),
          dailyTrends: markDays(project.dailyTrends, repoId),
        };
      }),
    },
    tools: rowsOf(overview.tools),
  };
}

function withDays(
  rows: readonly AgentDailyPoint[],
  days: readonly { agent: AgentId; day: string }[],
): AgentDailyPoint[] {
  const missing = days.filter(({ agent, day }) => !rows.some((row) => row.agent === agent && row.day === day));
  return [
    ...rows,
    ...missing.map((day) => ({ ...day, sessions: 0, lines: null, tokensTotal: null })),
  ].sort((a, b) => a.day.localeCompare(b.day) || a.agent.localeCompare(b.agent));
}
