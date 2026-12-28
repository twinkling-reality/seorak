import type { ProjectRollup } from "@seorak/types";
import { missingIn } from "../../usage-counting-words.ts";
import { cite, fmtPct, fmtUsd, noCostInLine, partialCostNote, plural } from "../helpers.ts";
import { leavingOut, missingInProjects } from "../left-out.ts";
import { windowLabel } from "../periods.ts";
import type { GroundedDraft } from "../types.ts";
import { answerProject, asksForDay } from "./project.ts";
import type { ResolvedOverviewIntentContext } from "./types.ts";

/** The named projects, side by side. The page of Compare holds the first two. */
export async function answerRepoCompare(ctx: ResolvedOverviewIntentContext): Promise<GroundedDraft | null> {
  const { q, overviewDays, matchedProjects, loaders } = ctx;
  const { sources } = loaders;
  const asked =
    (/\b(compare|versus|vs\.?|against)\b/i.test(q) && matchedProjects.length >= 2) ||
    (matchedProjects.length >= 2 && /\b(more|less|higher|lower|better|cheaper|priciest)\b/i.test(q));
  if (!asked) return null;
  // "Infra this week vs last week" is about two periods, also when two repos are called infra.
  const names = new Set(matchedProjects.map(({ project }) => project.toLowerCase()));
  if (names.size === 1 && /\b(?:last|previous|prior) (?:week|month|quarter|period)\b|\byesterday\b/i.test(q)) {
    return null;
  }

  // Of repos that share a name, the one with the most sessions stands for it.
  const byName = new Map<string, ProjectRollup[]>();
  for (const p of matchedProjects) {
    const name = p.project.toLowerCase();
    byName.set(name, [...(byName.get(name) ?? []), p].sort((x, y) => y.sessions - x.sessions));
  }
  const groups = [...byName.values()];
  const [a, b] =
    groups.length === 1 ? [groups[0]![0]!, groups[0]![1]!] : [groups[0]![0]!, groups[1]![0]!];
  // The row of each project has its days.
  const ofDay = asksForDay(ctx) ? await answerProject(ctx) : null;
  if (ofDay !== null) {
    return { ...ofDay, facts: { kind: "repo_compare", a, b, rangeDays: 1, days: ofDay.facts.days } };
  }
  const others = groups.slice(2).map((rows) => rows[0]!);
  const namesakes = (groups.length === 1 ? [] : groups)
    .filter((rows) => rows.length > 1)
    .map(
      (rows) =>
        ` ${rows.length} repos are named ${rows[0]!.project}, and this is the one with the most sessions.`,
    );
  const fmtProj = (p: ProjectRollup) =>
    `${p.project}: ${plural(p.sessions, "session")}, ${p.costUsd !== null ? `est. ${fmtUsd(p.costUsd)}${partialCostNote({ partial: p.partial, models: p.byModel })}` : noCostInLine(p.partial, missingIn(p).length > 0)}, ship rate ${p.shipRate !== null ? fmtPct(p.shipRate) : "--"}, line survival ${p.lineSurvival?.rate != null ? fmtPct(p.lineSurvival.rate) : "--"}`;
  return {
    content: `Over ${windowLabel(overviewDays)}: ${[a, b, ...others].map(fmtProj).join("; ")}.${namesakes.join("")}`,
    citations: [
      cite("projects", a.costUsd !== null ? fmtUsd(a.costUsd) : `${a.sessions} runs`, {
        label: a.project,
        windowDays: overviewDays,
        route: "project",
        repoId: a.repoId,
      }),
      cite("projects", b.costUsd !== null ? fmtUsd(b.costUsd) : `${b.sessions} runs`, {
        label: b.project,
        windowDays: overviewDays,
        route: "project",
        repoId: b.repoId,
      }),
      cite("compare", `${a.project} vs ${b.project}`, {
        label: "Open Compare",
        windowDays: overviewDays,
        route: "compare",
        repoId: a.repoId,
        compareRepoId: b.repoId,
      }),
    ],
    suggestedFollowUps: [
      `Show my latest run in ${a.project}`,
      `Show my latest run in ${b.project}`,
      `Compare this ${overviewDays}d period vs the prior ${overviewDays}d`,
    ],
    groundedSources: [...sources],
    facts: { kind: "repo_compare", a, b, rangeDays: overviewDays },
    ...leavingOut(missingInProjects([a, b, ...others])),
  };
}
