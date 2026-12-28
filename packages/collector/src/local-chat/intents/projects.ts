import type { ProjectRollup, StatCitation } from "@seorak/types";
import { missingIn } from "../../usage-counting-words.ts";
import {
  andMore,
  cite,
  compareRanks,
  fmtPct,
  fmtTokens,
  fmtUsd,
  partialListNote,
  plural,
  projectCosts,
  projectFollowUps,
  rankOf,
  topProject,
  wantsLowest,
} from "../helpers.ts";
import { canRankUsage, holdsOrder, leavingOut } from "../left-out.ts";
import { windowLabel } from "../periods.ts";
import type { GroundedDraft } from "../types.ts";
import type { ResolvedOverviewIntentContext } from "./types.ts";

interface ProjectRanking {
  label: string;
  stat: string;
  measure: (project: ProjectRollup) => number | null;
  /** The figure it ranks by, when each project does not show it anyway. */
  show?: (project: ProjectRollup) => string;
  /** It ranks by cost or tokens, which can be missing for some of the work. */
  isUsage?: true;
}

/** What the question ranks the projects by. */
function projectRanking(q: string, lowest: boolean): ProjectRanking {
  const highest = lowest ? "Lowest" : "Highest";
  if (/\b(costs?|costl(?:y|iest)|pric(?:ey|iest)|spen[dt]|spending|expensive|cheap|cheapest)\b/i.test(q)) {
    return {
      label: `${highest} spend`,
      stat: "cost",
      measure: (p) => p.costUsd,
      show: (p) => (p.costUsd === null && missingIn(p).length > 0 ? ", cost not measured" : ""),
      isUsage: true,
    };
  }
  if (/\b(ship|ships|shipped|shipping|commits?|landed)\b/i.test(q)) {
    return {
      label: `${highest} ship rate`,
      stat: "ship rate",
      measure: (p) => p.shipRate,
      show: (p) => `, ship rate ${p.shipRate !== null ? fmtPct(p.shipRate) : "--"}`,
    };
  }
  if (/\btokens?\b/i.test(q)) {
    return {
      label: lowest ? "Fewest tokens" : "Most tokens",
      stat: "token count",
      measure: (p) => p.tokensTotal || null,
      show: (p) =>
        p.tokensTotal
          ? `, ${fmtTokens(p.tokensTotal)} input and output tokens`
          : missingIn(p).length > 0
            ? ", tokens not measured"
            : ", no measured tokens",
      isUsage: true,
    };
  }
  if (/surviv/i.test(q)) {
    const rate = (p: ProjectRollup) => p.lineSurvival?.rate ?? null;
    return {
      label: `${highest} line survival`,
      stat: "line survival",
      measure: rate,
      show: (p) => `, line survival ${rate(p) !== null ? fmtPct(rate(p)!) : "--"}`,
    };
  }
  return { label: lowest ? "Least active" : "Most active", stat: "session", measure: (p) => p.sessions };
}

/** Every project of the period, ranked by the stat asked for. */
export async function answerProjects(ctx: ResolvedOverviewIntentContext): Promise<GroundedDraft | null> {
  const { q, overviewDays, overview, loaders } = ctx;
  const { sources } = loaders;
  if (!/\b(project|projects|repo|repos|repositories)\b/i.test(q)) return null;

  // A repo that only opened a session, or only had old lines checked, was not worked in.
  const worked = overview.usage.projects.filter((p) => p.sessions > 0);
  const projects = worked.filter((p) => !p.archived);
  const archived = worked.length - projects.length;
  if (projects.length === 0) {
    return {
      content:
        archived > 0
          ? `Only ${plural(archived, "archived project")} had activity in ${windowLabel(overviewDays)}.`
          : `No repo activity in ${windowLabel(overviewDays)}.`,
      citations: [cite("projects", null, { windowDays: overviewDays, route: "overview" })],
      suggestedFollowUps: ["What is running right now?"],
      groundedSources: [...sources],
      facts: { kind: "projects", count: 0 },
    };
  }
  const missing = missingIn(overview);
  const asked = projectRanking(q, wantsLowest(q));
  const hasFigure = projects.some((p) => asked.measure(p) !== null);
  // Without a ranking that holds, the figures stand in the order of the sessions.
  const isUnranked =
    asked.isUsage === true &&
    (hasFigure
      ? !canRankUsage(missing, worked.length) || !holdsOrder(worked, asked.measure)
      : missing.length > 0);
  const lowest = wantsLowest(q) && !isUnranked;
  const ranking: ProjectRanking = isUnranked
    ? { ...asked, label: "Most sessions first", measure: (p) => p.sessions }
    : asked;
  const measured = isUnranked || hasFigure;
  const measure = (p: ProjectRollup) => rankOf(measured ? ranking.measure(p) : p.sessions, lowest);
  const sorted = [...projects].sort((a, b) => compareRanks(measure(a), measure(b)) || b.sessions - a.sessions);
  const { archivedAbove } = topProject(worked, measure);
  const top = sorted
    .slice(0, 4)
    .map(
      (p) =>
        `${p.project} (${plural(p.sessions, "session")}${p.costUsd !== null ? `, est. ${fmtUsd(p.costUsd)}` : ""}${ranking.show?.(p) ?? ""})`,
    )
    .join(", ");
  const citations: StatCitation[] = [
    cite("projects", plural(worked.length, "repo"), { windowDays: overviewDays, route: "overview" }),
    ...sorted.slice(0, 2).map((p) =>
      cite("projects", plural(p.sessions, "run"), {
        label: p.project,
        windowDays: overviewDays,
        route: "project",
        repoId: p.repoId,
      }),
    ),
  ];
  return {
    content: `You worked across ${plural(worked.length, "repo")} in ${windowLabel(overviewDays)}${archived > 0 ? `, ${archived} of them archived` : ""}. ${measured ? "" : `None of them has a measured ${ranking.stat} yet. `}${measured ? ranking.label : lowest ? "Least active" : "Most active"}: ${top}${andMore(sorted, 4)}.${partialListNote(projectCosts(sorted.slice(0, 4)))}${archivedAbove > 0 ? ` ${plural(archivedAbove, "archived project")} with ${lowest ? "less" : "more"} ${archivedAbove === 1 ? "is" : "are"} left out.` : ""}`,
    citations,
    suggestedFollowUps: [
      ...projectFollowUps(sorted[0]!, sorted, overview.usage.projects, overviewDays),
      ...(sorted.length === 1 ? ["What did I spend this week?"] : []),
    ],
    groundedSources: [...sources],
    facts: { kind: "projects", count: worked.length, top: sorted.slice(0, 4).map((p) => p.project) },
    ...leavingOut(missing),
  };
}
