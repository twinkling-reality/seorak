import {
  partialCostText,
  lacksCostOfNoDay,
  partialOf,
  type AgentModelRollup,
  type FootprintReading,
  getSignal,
  type ModelRollup,
  type OverviewRangeDays,
  type OverviewSnapshot,
  type PartialCost,
  type ProjectRollup,
  type SessionSummary,
  type StatCitation,
  type UsagePartial,
} from "@seorak/types";
import { missingIn } from "../usage-counting-words.ts";
import { matchProjectsInText } from "./names.ts";

export function fmtUsd(n: number): string {
  return n >= 100 ? `$${Math.round(n)}` : `$${n.toFixed(2)}`;
}

export function fmtPct(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

export function fmtWholePct(percent: number): string {
  return `${Math.round(percent)}%`;
}

export function fmtTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(Math.round(tokens));
}

/** "at least " before tokens that a call or usage of an older version is missing from. */
export function atLeast(partial: UsagePartial | undefined): string {
  return partialOf(partial).tokens ? "at least " : "";
}

/** What to say in the place of a cost that is null. A price is all that is missing only when
 *  the mark names nothing else. */
export function noCostWord(partial: UsagePartial | undefined): "unpriced" | "not measured" {
  return partial?.unpricedTokens !== undefined && !partialOf(partial).tokens ? "unpriced" : "not measured";
}

/** The same where nothing before it says that it is about the cost. */
export function noCostPhrase(partial: UsagePartial | undefined): string {
  const word = noCostWord(partial);
  return word === "unpriced" ? word : `cost ${word}`;
}

/** What to say in brackets, or in a list, for the cost of a row that has none. A price is all
 *  that is missing, or it was not measured, and why. `isMissingSome` says that usage was left
 *  out of the row, which has a sentence of its own. The hosted chat says it alike. */
export function noCostNote(partial: UsagePartial | undefined, isMissingSome: boolean): string {
  if (isMissingSome) return "cost not measured";
  if (noCostWord(partial) === "unpriced") return "cost unpriced";
  const why = partialCostText([{ partial }]);
  return why === null ? "cost not measured" : `cost not measured: ${why}`;
}

/** The same in the course of a sentence. */
export function noCostInLine(partial: UsagePartial | undefined, isMissingSome: boolean): string {
  if (isMissingSome) return "cost not measured";
  return noCostWord(partial) === "unpriced" ? "unpriced cost" : `no measured cost${unmeasuredNote({ partial })}`;
}

/** " with 12k input and output tokens", when the question asks about tokens. */
export function tokenPhrase(q: string, tokensTotal: number, isMissingSome = false, partial?: UsagePartial): string {
  if (!/\btokens?\b/i.test(q)) return "";
  if (tokensTotal > 0) return ` with ${atLeast(partial)}${fmtTokens(tokensTotal)} input and output tokens`;
  return isMissingSome ? " (tokens not measured)" : " with no measured tokens";
}

/** The tokens, when the question asks about them, and the cost of a project or an agent
 *  that ran `models`. */
export function usagePhrase(
  q: string,
  { tokensTotal, costUsd, partial }: { tokensTotal: number; costUsd: number | null; partial?: UsagePartial },
  models: readonly ModelRollup[],
  isMissingSome: boolean,
): string {
  const cost =
    costUsd !== null
      ? ` at an estimated ${fmtUsd(costUsd)}${partialCostNote({ partial, models })}`
      : ` (${noCostNote(partial, isMissingSome)})`;
  return `${tokenPhrase(q, tokensTotal, isMissingSome, partial)}${cost}`.replace(
    "(tokens not measured) (cost not measured)",
    "(tokens and cost not measured)",
  );
}

export function fmtDuration(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

/** A session that waits for the developer does no work, so an answer counts it as
 *  waiting and never as running. The hosted chat says the same. */
export function byWork(live: readonly SessionSummary[]) {
  const open = live.filter((s) => s.status !== "ended");
  const waiting = open.filter((s) => s.awaitingInput);
  return {
    running: open.filter((s) => !s.awaitingInput),
    waiting,
    waitingText:
      waiting.length > 0
        ? ` Waiting on you: ${waiting.map((s) => `${s.project} (${s.agent})`).join(", ")}.`
        : "",
  };
}

/**
 * The first project by a measure, and what to say when an archived one is above
 * it: the archive hides it from every list, and the totals still count it.
 */
export function topProject(
  projects: readonly ProjectRollup[],
  measure: (project: ProjectRollup) => number,
): { top: ProjectRollup | undefined; archivedAbove: number; archivedNote: string[] } {
  const ranked = projects.filter((p) => measure(p) > 0).sort((a, b) => measure(b) - measure(a));
  const top = ranked.find((p) => !p.archived);
  const above = top === undefined ? ranked.length : ranked.indexOf(top);
  return {
    top,
    archivedAbove: above,
    archivedNote:
      above > 0
        ? [`${plural(above, "archived project")} with more ${above === 1 ? "is" : "are"} counted in the total.`]
        : [],
  };
}

/** Says that a list is cut, so a missing name does not read as one that did nothing. */
export function andMore(rows: readonly unknown[], shown: number): string {
  return rows.length > shown ? `, and ${rows.length - shown} more` : "";
}

/** Whether a ranking is asked for from its lowest end. */
export function wantsLowest(q: string): boolean {
  return /(?<!\bat )\b(?:least|lowest|fewest|worst|cheapest|smallest)\b/i.test(q);
}

/** The value to sort by, highest first. What nothing measured comes last from both ends. */
export function rankOf(value: number | null, lowest: boolean): number {
  return value === null ? -Infinity : lowest ? -value : value;
}

/** Two values of `rankOf`, the higher first. Two that are not measured are equal. */
export function compareRanks(a: number, b: number): number {
  return a === b ? 0 : a > b ? -1 : 1;
}

/** Whether the question asks for the projects one by one rather than for their total. */
export function asksForEachProject(q: string): boolean {
  return /\b(which|what|top|cheapest|priciest|busiest|(?:most|least) \w+|compare my(?: top)?|list(?: my)?) (projects?|repos?|repositories)\b/i.test(q);
}

/**
 * Follow-ups about a project, in words that lead back to it. A wider window
 * still holds a project that this one holds, and a narrower one may not. A name
 * that the question cannot be matched on is not suggested. The comparison is with
 * the first of `others` that can be.
 */
export function projectFollowUps(
  project: ProjectRollup,
  others: readonly ProjectRollup[],
  projects: readonly ProjectRollup[],
  overviewDays: OverviewRangeDays,
): string[] {
  const wider = overviewDays === 7 ? 30 : overviewDays === 30 ? 90 : null;
  const other = others.find(
    (p) =>
      !p.archived &&
      p.project !== project.project &&
      leadsTo(`Compare ${project.project} vs ${p.project}`, projects, [project, p]),
  );
  const overWider = `How did ${project.project} do over ${wider}d?`;
  return [
    ...(other ? [`Compare ${project.project} vs ${other.project}`] : []),
    ...(wider !== null && leadsTo(overWider, projects, [project]) ? [overWider] : []),
  ];
}

function leadsTo(
  question: string,
  projects: readonly ProjectRollup[],
  expected: readonly ProjectRollup[],
): boolean {
  const found = matchProjectsInText(question, projects);
  return (
    found.length === expected.length && found.every((p, i) => p.repoId === expected[i]!.repoId)
  );
}

export function cite(
  signalId: string,
  value: string | null,
  extras: Partial<Omit<StatCitation, "signalId" | "value">> = {},
): StatCitation {
  return {
    signalId,
    label: extras.label ?? getSignal(signalId)?.name ?? signalId,
    value,
    ...(extras.windowDays !== undefined ? { windowDays: extras.windowDays } : {}),
    ...(extras.sessionId !== undefined ? { sessionId: extras.sessionId } : {}),
    ...(extras.repoId !== undefined ? { repoId: extras.repoId } : {}),
    ...(extras.route !== undefined ? { route: extras.route } : {}),
    ...(extras.section !== undefined ? { section: extras.section } : {}),
    ...(extras.compareRepoId !== undefined ? { compareRepoId: extras.compareRepoId } : {}),
  };
}

export function hasControlVerb(q: string): boolean {
  // "Why did my last run stop?" asks about the past and orders nothing, unless an order or "should I" follows.
  const orders =
    /\b(?:should|can|could|may) (?:i|you) |(?:[.?!;,]|\b(?:then|not|please))\s*(?:kill|terminate|stop|pause|cancel|abort|restart|steer|force|delete)\b/i;
  if (!orders.test(q) && /^(?:why|when|how) (?:did|has|have|was|is)\b|^(?:did|has|have|was|which|how (?:many|often))\b/i.test(q)) return false;
  return (
    /\b(kill|terminate|stop|pause|cancel|abort|restart|steer|force|delete|rm|run command|execute)\b/i.test(
      q,
    ) && /\b(agent|session|claude|codex|cursor|gemini|process|run|task|worker)\b/i.test(q)
  );
}

export function summarizeFootprintTotals(reading: FootprintReading): {
  safeBytes: number;
  safeMeasured: boolean;
  totalBytes: number;
  totalMeasured: boolean;
  totalItems: number;
} {
  let safeBytes = 0;
  let safeMeasured = false;
  let totalBytes = 0;
  let totalMeasured = false;
  let totalItems = 0;
  const accumulate = (t: { safeBytes: number | null; privateBytes: number | null; items: number }) => {
    totalItems += t.items;
    if (t.safeBytes !== null) {
      safeMeasured = true;
      safeBytes += t.safeBytes;
    }
    if (t.privateBytes !== null) {
      totalMeasured = true;
      totalBytes += t.privateBytes;
    }
  };
  for (const p of reading.projects) {
    accumulate(p.layers.sediment);
    accumulate(p.layers.surface);
    accumulate(p.layers.water);
  }
  for (const m of reading.machine.layers) {
    accumulate(m.totals);
  }
  return { safeBytes, safeMeasured, totalBytes, totalMeasured, totalItems };
}

export function daypartOfUtcHour(utcHour: number): string {
  if (utcHour >= 5 && utcHour < 12) return "Morning (UTC)";
  if (utcHour >= 12 && utcHour < 17) return "Afternoon (UTC)";
  if (utcHour >= 17 && utcHour < 22) return "Evening (UTC)";
  return "Late Night (UTC)";
}

/** Whether the cost of a period lacks something. A session that said it would report a cost
 *  and never did sets `costPartial` alone. */
export function costIsPartial({ usage }: OverviewSnapshot): boolean {
  return usage.cost.costPartial === true || partialOf(usage.partial).cost;
}

/** What to say behind the spend of a period, else nothing. Usage that was left out has a
 *  sentence of its own, which names the period. */
export function partialNote(overview: OverviewSnapshot): string {
  const { usage, tools } = overview;
  const note = partialSumNote(usage.partial, tools.byModel);
  if (note !== "") return note;
  return hasUnplacedCost(overview) ? " (partial: the cost of some usage was not measured)" : "";
}

/** What to say behind the spend of a day when the period lacks a cost and no day says which. */
export function partialDayNote(overview: OverviewSnapshot, days: OverviewRangeDays): string {
  return hasUnplacedCost(overview) && (!partialOf(overview.usage.partial).cost || lacksCostOfNoDay(overview.usage))
    ? ` The cost of some usage in the last ${days} days was not measured.`
    : "";
}

/** `costPartial` for a reason that no mark and no left-out usage gives. */
function hasUnplacedCost(overview: OverviewSnapshot): boolean {
  return overview.usage.cost.costPartial === true && missingIn(overview).length === 0;
}

/** The same for any sum that `leftOutSentences` follow. */
export function partialSumNote(
  partial: UsagePartial | undefined,
  models: NonNullable<PartialCost["models"]> = [],
): string {
  const { leftOutSince: _saidByItself, ...rest } = partial ?? {};
  return partialCostNote({ partial: rest, models });
}

/** What to say behind one cost, of a project, an agent, a day or a run, else nothing. */
export function partialCostNote(row: PartialCost): string {
  const why = partialCostText([row]);
  return why === null ? "" : ` (partial: ${why})`;
}

/** What to say behind "no measured cost" when it is known why, else nothing. */
export function unmeasuredNote(row: PartialCost): string {
  const why = partialCostText([row]);
  return why === null ? "" : ` (${why})`;
}

/** The same once behind a list of costs, with the names it is true of. The hosted chat says it alike. */
export function partialListNote(
  rows: ReadonlyArray<PartialCost & { name: string; costUsd: number | null }>,
): string {
  const partial = rows.filter((row) => row.costUsd !== null && partialOf(row.partial).cost);
  const names = [...new Set(partial.map(({ name }) => name))];
  if (names.length === 0) return "";
  const last = names.pop()!;
  const all = names.length > 0 ? `${names.join(", ")} and ${last}` : last;
  return ` The cost of ${all} is partial: ${partialCostText(partial)}.`;
}

/** Projects as rows of `partialListNote`. */
export function projectCosts(projects: readonly ProjectRollup[]) {
  return projects.map(({ project, costUsd, partial, byModel }) => ({ name: project, costUsd, partial, models: byModel }));
}

/** The models that one agent ran. */
export function modelsOf(agent: string, agentModels: readonly AgentModelRollup[] = []): AgentModelRollup[] {
  return agentModels.filter((row) => row.agent === agent);
}
