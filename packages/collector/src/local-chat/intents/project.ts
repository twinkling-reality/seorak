import { partialOf, type ProjectRollup, type StatCitation } from "@seorak/types";
import { missingIn } from "../../usage-counting-words.ts";
import {
  asksForEachProject,
  cite,
  fmtPct,
  fmtUsd,
  partialCostNote,
  plural,
  projectFollowUps,
  tokenPhrase,
  unmeasuredNote,
  usagePhrase,
} from "../helpers.ts";
import { joinLeftOut, leavingOut, missingInProjects, missingOnDay } from "../left-out.ts";
import { nameAmong } from "../names.ts";
import { asksForChange, dailyPoint, namesBothDays, windowLabel } from "../periods.ts";
import type { GroundedDraft, OverviewProject } from "../types.ts";
import type { ResolvedOverviewIntentContext } from "./types.ts";

function projectsAskedFor(ctx: ResolvedOverviewIntentContext): readonly ProjectRollup[] {
  const { q, request, overview, askedProjects } = ctx;
  if (/\b(all projects|every project)\b/i.test(q) || asksForEachProject(q)) return [];
  if (askedProjects.length === 0 && /\bproject summary\b/i.test(q)) {
    return overview.usage.projects.filter(({ repoId }) => repoId === request.context?.repoId);
  }
  return askedProjects;
}

/** Whether a question asks for one day, or for two, by what is kept by the day. Rates, loops,
 *  lines and the rows of a project are not, so asking for them gets the period. */
export function asksForDay({ q, windowDays }: ResolvedOverviewIntentContext): boolean {
  return windowDays === 1 && !/\b(?:ship\w*|commits?|surviv\w*|stuck|loop\w*|lines?|errors?|files?|hours?|models?|agents?)\b/i.test(q);
}

/** Each project the question is about, in detail. */
export async function answerProject(ctx: ResolvedOverviewIntentContext): Promise<GroundedDraft | null> {
  const { q, daysAgo, overviewDays, days: askedDays, overview, loaders } = ctx;
  const asked = projectsAskedFor(ctx);
  if (asked.length === 0) return null;
  if (asksForDay(ctx)) {
    const days = asked.flatMap((p) =>
      (namesBothDays(q) ? ([0, 1] as const) : [daysAgo]).map((ago) => {
        const { label, point } = dailyPoint({ usage: p }, askedDays, ago);
        return { p, label, point, missing: point === null ? [] : missingOnDay(p, askedDays, ago) };
      }),
    );
    const dayText = ({ p, label, point, missing }: (typeof days)[number]): string =>
      point
        ? `${nameAmong(asked, p)} ${label}: ${plural(point.sessions, "session")} started${tokenPhrase(q, point.tokensTotal ?? 0, missing.length > 0, point.partial)}, ${point.costUsd !== null ? `estimated spend ${fmtUsd(point.costUsd)}${partialCostNote(point)}` : missing.length > 0 ? "cost not measured" : `no measured cost${unmeasuredNote(point)}`}.`
        : `Nothing is recorded for ${nameAmong(asked, p)} ${label}.`;
    return {
      content: asked
        .map((p) => days.filter((day) => day.p === p).map(dayText).join(" "))
        .join(" "),
      citations: days.map(({ p, point }) =>
        cite("cost", typeof point?.costUsd === "number" ? fmtUsd(point.costUsd) : null, {
          label: `${p.project} Spend`,
          windowDays: 1,
          route: "project",
          repoId: p.repoId,
        }),
      ),
      suggestedFollowUps: [
        ...projectFollowUps(asked[0]!, overview.usage.projects, overview.usage.projects, overviewDays),
        "What is running right now?",
      ],
      groundedSources: [...loaders.sources],
      facts: { kind: "project", project: asked[0], rangeDays: 1, days: days.map(({ point }) => point) },
      ...leavingOut(
        // Of one project, the note of the longer day holds the other.
        joinLeftOut(
          asked.map(
            (p) =>
              days
                .filter((day) => day.p === p)
                .map(({ missing }) => missing)
                .sort((a, b) => b.length - a.length)[0] ?? [],
          ),
        ),
        windowLabel(overviewDays),
      ),
    };
  }

  const comparesPeriods =
    /\b(last (?:week|month|quarter)|previous|prior|compare|vs\.?|versus|trend|more|less)\b/i.test(q);
  const parts: string[] = [];
  const citations: StatCitation[] = [];
  for (const p of asked) {
    parts.push(
      `${nameAmong(asked, p)} logged ${plural(p.sessions, "session")} in ${windowLabel(overviewDays)}${usagePhrase(q, p, p.byModel, missingIn(p).length > 0)}.`,
    );
    citations.push(
      cite("projects", plural(p.sessions, "run"), {
        label: p.project,
        windowDays: overviewDays,
        route: "project",
        repoId: p.repoId,
      }),
      cite("cost", p.costUsd !== null ? fmtUsd(p.costUsd) : null, {
        label: `${p.project} Spend`,
        windowDays: overviewDays,
        route: "project",
        repoId: p.repoId,
      }),
    );
    if (p.costDelta?.previous && comparesPeriods) {
      const { current, previous, previousPartial } = p.costDelta;
      const before = `${fmtUsd(previous!)}${partialCostNote({ partial: previousPartial })}`;
      const isWhole = previousPartial === undefined && !partialOf(p.partial).cost;
      parts.push(
        p.costUsd !== null
          ? isWhole
            ? `Its spend moved from ${before} in the prior ${overviewDays} days to ${fmtUsd(current)}.`
            : `In the prior ${overviewDays} days its spend was ${before}.`
          : `Its spend was ${before} in the prior ${overviewDays} days, and this period has no price to compare with it.`,
      );
    }
    if (p.shipRate !== null) {
      parts.push(`Ship rate: ${fmtPct(p.shipRate)}.`);
      citations.push(
        cite("ship-rate", fmtPct(p.shipRate), {
          windowDays: overviewDays,
          route: "project",
          repoId: p.repoId,
        }),
      );
    } else if (/\bship/i.test(q)) {
      parts.push("Ship rate is not measured yet.");
    }
    if (p.lineSurvival && p.lineSurvival.rate !== null) {
      parts.push(`Line survival: ${fmtPct(p.lineSurvival.rate)}.`);
      citations.push(
        cite("line-survival", fmtPct(p.lineSurvival.rate), {
          windowDays: overviewDays,
          route: "project",
          repoId: p.repoId,
        }),
      );
    } else if (/surviv/i.test(q)) {
      parts.push("Line survival is not measured yet.");
    }
  }
  // "Compare atlas and harbor" sets two projects side by side, not two periods.
  const asksAboutTime =
    /\b(last (?:week|month|quarter)|previous|prior|trend)\b/i.test(q) || (asked.length === 1 && asksForChange(q));
  const gap = asksAboutTime ? await loaders.getPriorGap(overviewDays) : null;
  if (gap !== null) parts.push(gap);
  const { projects } = overview.usage;
  return {
    content: parts.join(" "),
    citations,
    suggestedFollowUps: [
      ...projectFollowUps(asked[0]!, asked.length > 1 ? asked : projects, projects, overviewDays),
      "What is running right now?",
    ],
    groundedSources: [...loaders.sources],
    facts: {
      kind: "project",
      project: asked[0],
      ...(asked.length > 1 ? { projects: asked } : {}),
      rangeDays: overviewDays,
    },
    ...leavingOut(
      comparesPeriods
        ? joinLeftOut(asked.map((p: OverviewProject) => p.usageCountedSince ?? []))
        : missingInProjects(asked),
    ),
  };
}
