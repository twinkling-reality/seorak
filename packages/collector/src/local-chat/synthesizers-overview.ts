import { NON_REPO_PROJECT_LABEL } from "@seorak/types";
import { cite } from "./helpers.ts";
import {
  detectAgentMentions,
  matchProjectsInText,
  MODEL_FAMILY,
  projectsMeant,
  THIS_PROJECT,
} from "./names.ts";
import { notRankedNote, windowLabel } from "./periods.ts";
import { answerAgents } from "./intents/agents.ts";
import { answerCost } from "./intents/cost.ts";
import { answerPerformance } from "./intents/performance.ts";
import { answerPeriodCompare } from "./intents/period-compare.ts";
import { answerProject } from "./intents/project.ts";
import { answerProjects } from "./intents/projects.ts";
import { answerRepoCompare } from "./intents/repo-compare.ts";
import { answerRunPerformance, runPerformanceNote } from "./intents/run-performance.ts";
import { answerShip } from "./intents/ship.ts";
import { answerStuckIntegrity } from "./intents/stuck-integrity.ts";
import { answerSummary } from "./intents/summary.ts";
import { answerSurvival } from "./intents/survival.ts";
import type {
  LocalChatIntent,
  LocalOverviewIntentContext,
  ResolvedOverviewIntentContext,
} from "./intents/types.ts";
import type { ProjectName } from "./project-names.ts";
import type { GroundedDraft } from "./types.ts";

export type { LocalOverviewIntentContext };

/** Asked in this order when no ops intent answered. The first answer wins here too. */
const OVERVIEW_INTENTS: ReadonlyArray<LocalChatIntent<ResolvedOverviewIntentContext>> = Object.freeze([
  answerRepoCompare,
  answerPeriodCompare,
  answerRunPerformance,
  answerAgents,
  answerProject,
  answerCost,
  answerShip,
  answerSurvival,
  answerStuckIntegrity,
  answerPerformance,
  answerProjects,
  answerSummary,
]);

function comparesPeriods(question: string): boolean {
  return /\b(?:compare|versus|vs\.?|than)\b.*\b(?:last|previous|prior) (?:week|month|quarter|period)\b/i.test(question);
}

/** Handles overview-backed intents: comparisons, agents/models, projects, spend, outcomes, integrity, performance, summary. */
export async function answerLocalOverviewIntent(
  ctx: LocalOverviewIntentContext,
): Promise<GroundedDraft> {
  const { request, question, overviewDays, overview, loaders } = ctx;
  const { sources } = loaders;

  // The names come from the whole record: a project without anything in the period
  // is not in the overview, and its name can hold the name of one that is.
  const names = loaders.projectNames;
  const meant = projectsMeant(question, request, names);
  const rowOf = ({ repoId, countedIn }: ProjectName) =>
    overview.usage.projects.find((p) => p.repoId === (countedIn ?? repoId));
  const askedProjects = [...new Set(meant.flatMap((name) => rowOf(name) ?? []))];
  const shown = new Set(meant.filter((name) => rowOf(name)).map(({ project }) => project));
  const idle = [...new Set(meant.map(({ project }) => project))].filter((name) => !shown.has(name));
  const idleNote =
    idle.length > 0
      ? `Nothing is recorded for ${idle.join(" or ")} in ${windowLabel(overviewDays)}.`
      : "";
  const folders = [
    ...new Set(
      meant
        .filter((name) => name.countedIn && name.project !== NON_REPO_PROJECT_LABEL && rowOf(name))
        .map(({ project }) => project),
    ),
  ];
  const folderNote =
    folders.length > 0
      ? `${folders.join(" and ")} ${folders.length === 1 ? "is not a git repo, so it is" : "are not git repos, so they are"} counted in that row.`
      : "";
  if (idle.length > 0 && askedProjects.length === 0) {
    return {
      content: idleNote,
      citations: [
        cite("projects", null, { label: idle[0]!, windowDays: overviewDays, route: "overview" }),
      ],
      suggestedFollowUps: ["Which projects did I work on over 90d?", "What is running right now?"],
      groundedSources: [...sources],
      facts: { kind: "project", found: false, project: idle[0]!, rangeDays: overviewDays },
    };
  }
  const isNamed = matchProjectsInText(question, names).length > 0 || THIS_PROJECT.test(question);
  const matchedProjects = isNamed ? askedProjects : [];
  const mentionedAgents = detectAgentMentions(question, names);

  const resolved = { ...ctx, matchedProjects, askedProjects, mentionedAgents };
  for (const answer of OVERVIEW_INTENTS) {
    const draft = await answer(resolved);
    if (draft !== null) {
      const { kind } = draft.facts;
      const notes = [
        idleNote,
        folderNote,
        kind === "project" && /\d sessions? /.test(draft.content) ? notRankedNote(ctx.q) : "",
        comparesPeriods(question) && ["project", "agent_detail", "agent_compare", "models"].includes(String(kind)) &&
        draft.facts.rangeDays !== 1 &&
        !/ in the prior | no whole prior period /.test(draft.content)
          ? "There is no figure here for the period before that."
          : "",
        /^(?:project|agent|model)/.test(String(kind)) ? runPerformanceNote(ctx.q) : "",
        MODEL_FAMILY.test(ctx.q) && kind !== "models" ? "This covers every model." : "",
      ].filter((note) => note !== "");
      return { ...draft, content: [draft.content, ...notes].join(" ") };
    }
  }

  return {
    content:
      "I can only answer questions grounded in your measured Seorak record: spend, sessions, projects, repo or period comparisons, ship rate, line survival, retry loops, verification receipts, agents and models, Developer Model patterns, account quota headroom, machine capacity, footprint, and watch alerts. Try asking for a 7d recap, top projects, or account quota headroom.",
    citations: [],
    suggestedFollowUps: [
      "Give me a 7d recap",
      "What did I spend this week?",
      "How much quota headroom do my accounts have?",
    ],
    groundedSources: [...sources],
    facts: { kind: "unrouted" },
  };
}
