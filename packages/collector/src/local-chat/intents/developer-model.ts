import {
  CONDITIONAL_OUTCOME_FLOOR,
  type OverviewRangeDays,
  type StatCitation,
} from "@seorak/types";
import { cite, daypartOfUtcHour, fmtPct, plural } from "../helpers.ts";
import { detectAgentMentions, projectsMeant } from "../names.ts";
import { parsePeriodFromText } from "../periods.ts";
import type { GroundedDraft } from "../types.ts";
import type { LocalOpsIntentContext } from "./types.ts";

/** The Developer Model: work style, patterns, and the best time of day. */
export async function answerDeveloperModel(ctx: LocalOpsIntentContext): Promise<GroundedDraft | null> {
  const { request, question, q, loaders } = ctx;
  const { sources } = loaders;
  // "This morning" is a time of its own, not the mornings in general.
  const rhythm = q.replace(/\b(?:this|last|yesterday) (?:morning|afternoon|evening|night)\b|\b(?:mon|tues|wednes|thurs|fri|satur|sun)day (?:morning|afternoon|evening|night)\b/g, "");
  if (
    !/\b(developer model|work style|working style|pattern|patterns|best time|time of day|daypart|morning|evening|night|shift|shifts|sweet spot|when do (?:i|my)|portrait|peak hours?)\b/i.test(
      rhythm,
    )
  ) {
    return null;
  }

  const period = parsePeriodFromText(
    // "On Mondays" is a time of the week here, not the last Monday.
    question.replace(/\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\b|\bweekends?\b/gi, ""),
  );
  const explicitWindow = period?.windowDays;
  const modelDays: OverviewRangeDays =
    explicitWindow === 90
      ? 90
      : explicitWindow === 7
        ? 7
        : explicitWindow === 30
          ? 30
          : request.context?.rangeDays === 90
            ? 90
            : request.context?.rangeDays === 7
              ? 7
              : 30;
  const names = loaders.projectNames;
  // A page of a project narrows the model, and so does the one project that the question names.
  const meant = projectsMeant(question, request, names);
  const named = meant.length === 1 ? meant[0]! : null;
  const repoId = named?.countedIn ?? named?.repoId ?? request.context?.repoId ?? null;
  const inProject = named !== null ? ` in ${named.project}` : repoId !== null ? " in this project" : "";
  const agents = detectAgentMentions(question, names);
  const model = await loaders.getDeveloperModel(modelDays, repoId);
  const totalSessions = model.activity.hourlyDistribution.reduce((acc, b) => acc + b.sessions, 0);
  const citations: StatCitation[] = [
    cite("developer-model", totalSessions > 0 ? plural(totalSessions, "session") : null, {
      label: "Developer Model",
      windowDays: modelDays,
      route: "model",
      ...(repoId ? { repoId } : {}),
    }),
  ];
  const parts: string[] = [];
  if (totalSessions < 3) {
    parts.push(
      `Your Developer Model is still forming (${plural(totalSessions, "session")} over ${modelDays} days${inProject}; at least 3 sessions are needed before rhythm and payoff patterns stabilize).`,
    );
  } else {
    const topProject = [...model.focus.projectFocus].sort((a, b) => b.sessions - a.sessions)[0];
    const byHour = new Map<number, number>();
    for (const b of model.activity.hourlyDistribution) {
      byHour.set(b.hour, (byHour.get(b.hour) ?? 0) + b.sessions);
    }
    const peakHour = [...byHour.entries()].sort((a, b) => b[1] - a[1])[0];
    parts.push(
      `Over ${modelDays} days${inProject}, your Developer Model covers ${plural(totalSessions, "session")}${!repoId && topProject && topProject.share !== null ? `, led by ${topProject.project} (${fmtPct(topProject.share)} share)` : ""}.`,
    );
    if (peakHour) {
      const hh = String(peakHour[0]).padStart(2, "0");
      parts.push(`Peak start hour: ${hh}:00 UTC (${plural(peakHour[1], "session")}).`);
      citations.push(
        cite("heatmap", `${hh}:00 UTC`, {
          windowDays: modelDays,
          route: "model",
        }),
      );
    }
    const shipBuckets = model.conditional?.shipByStartHour ?? [];
    if (shipBuckets.length > 0) {
      const byPart = new Map<string, { shipped: number; det: number }>();
      for (const b of shipBuckets) {
        const part = daypartOfUtcHour(b.hour);
        const prev = byPart.get(part) ?? { shipped: 0, det: 0 };
        prev.shipped += b.shipped;
        prev.det += b.determinable;
        byPart.set(part, prev);
      }
      const best = [...byPart.entries()]
        .filter(([, v]) => v.det >= CONDITIONAL_OUTCOME_FLOOR.shipDeterminable)
        .sort((a, b) => b[1].shipped / b[1].det - a[1].shipped / a[1].det)[0];
      if (best) {
        const rate = best[1].shipped / best[1].det;
        parts.push(
          `Strongest shipping window: ${best[0]} at ${fmtPct(rate)} (${best[1].shipped}/${best[1].det} determinable runs).`,
        );
        citations.push(
          cite("ship-rate", `${fmtPct(rate)}`, {
            label: best[0],
            windowDays: modelDays,
            route: "model",
          }),
        );
      }
    }
    if (model.outcomes.lineSurvival.rate !== null) {
      parts.push(`Line survival: ${fmtPct(model.outcomes.lineSurvival.rate)}.`);
      citations.push(
        cite("line-survival", fmtPct(model.outcomes.lineSurvival.rate), {
          windowDays: modelDays,
          route: "model",
        }),
      );
    }
  }
  if (agents.length > 0) parts.push("The Developer Model covers every agent together.");
  if (explicitWindow === 1) parts.push(`There is no figure here for one day, so this covers ${modelDays} days.`);
  else if (period?.inexact?.startsWith('"')) {
    parts.push(`There is no figure here for ${period.inexact}, so this covers ${modelDays} days.`);
  }
  return {
    content: parts.join(" "),
    citations,
    suggestedFollowUps: [
      "How is my line survival trending?",
      "Compare this week vs last week",
      "Which agent works best for me?",
    ],
    groundedSources: [...sources],
    facts: {
      kind: "developer_model",
      sessions: totalSessions,
      shipRate: model.outcomes.shipRate,
      survivalRate: model.outcomes.lineSurvival.rate,
    },
  };
}
