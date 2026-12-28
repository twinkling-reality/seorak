import { partialField, type AgentRollup, type StatCitation } from "@seorak/types";
import { missingIn } from "../../usage-counting-words.ts";
import {
  atLeast,
  andMore,
  cite,
  compareRanks,
  fmtPct,
  fmtTokens,
  fmtUsd,
  modelsOf,
  partialListNote,
  plural,
  rankOf,
  usagePhrase,
  wantsLowest,
} from "../helpers.ts";
import { canRankUsage, holdsOrder, leavingOut, missingForAgents } from "../left-out.ts";
import { detectAgentMentions, MODEL_FAMILY, nameAmong } from "../names.ts";
import { windowLabel } from "../periods.ts";
import type { GroundedDraft } from "../types.ts";
import type { ResolvedOverviewIntentContext } from "./types.ts";

/** The agents a question names, one after the other, and the rescues when it asks about them. */
function answerNamedAgents(ctx: ResolvedOverviewIntentContext): GroundedDraft {
  const { q, overviewDays, overview, askedProjects: projects, mentionedAgents, loaders } = ctx;
  const parts: string[] = [];
  const citations: StatCitation[] = [];
  const facts: Array<Record<string, unknown> & { agent: string; found: boolean }> = [];

  for (const project of projects.length > 0 ? projects : [null]) {
    const byAgent = project?.byAgent ?? overview.tools.byAgent;
    const { agentOutcomes, agentModels } = project ?? overview.tools;
    const where = `${project ? `${nameAmong(projects, project)} in ` : ""}${windowLabel(overviewDays)}`;
    const missing = missingIn<object>(project ?? overview);
    for (const agent of mentionedAgents) {
      const row = byAgent.find((a) => a.agent === agent);
      if (!row) {
        parts.push(`No ${agent} sessions measured in ${where}.`);
        citations.push(
          cite("agents", null, { label: agent, windowDays: overviewDays, route: "agents" }),
        );
        facts.push({ agent, found: false });
        continue;
      }
      parts.push(
        `${row.agent} ran ${plural(row.sessions, "session")} in ${where}${usagePhrase(q, row, modelsOf(agent, agentModels), missing.some((entry) => entry.agent === agent))}.`,
      );
      const outcome = agentOutcomes.find((o) => o.agent === agent);
      if (outcome && outcome.survivalRate !== null) {
        parts.push(`Line survival: ${fmtPct(outcome.survivalRate)}.`);
      } else if (/surviv/i.test(q)) {
        parts.push(`Line survival of ${agent} is not measured yet.`);
      }
      if (row.lines) parts.push(`Edited lines: +${row.lines.added} / -${row.lines.removed}.`);
      citations.push(
        cite("agents", plural(row.sessions, "run"), {
          label: row.agent,
          windowDays: overviewDays,
          route: "agents",
          section: "verdict",
        }),
        cite("cost", row.costUsd !== null ? fmtUsd(row.costUsd) : null, {
          label: `${row.agent} Spend`,
          windowDays: overviewDays,
          route: "agents",
          section: "models",
        }),
      );
      facts.push({ agent, found: true, sessions: row.sessions, costUsd: row.costUsd, ...partialField(row.partial) });
    }
  }

  const notByAgent = [
    ...(/\bship\w*/i.test(q) ? ["Ship rate"] : []),
    ...(/\b(?:cache|reuse)\b/i.test(q) ? ["Context reuse"] : []),
    ...(/\b(?:stuck|loops?|retr(?:y|ies))\b/i.test(q) ? ["Being stuck"] : []),
  ];
  parts.push(...notByAgent.map((stat) => `${stat} is not kept by agent.`));

  const measured = [...new Set(facts.filter((fact) => fact.found).map((fact) => fact.agent))];
  const rescues =
    measured.length > 0 && /\brescu(e|es|ed|ing)\b/i.test(q)
      ? rescueSentences(ctx, measured)
      : [];
  const only = facts.length === 1 ? facts[0]! : null;
  return {
    content: [...rescues, ...parts].join(" "),
    citations,
    suggestedFollowUps:
      measured.length > 0
        ? ["Which models cost the most?", "Compare my agents", "How is my ship rate?"]
        : ["Which agents have I used?", "What did I spend this week?"],
    groundedSources: [...loaders.sources],
    facts: {
      ...(only === null
        ? { kind: "agent_compare", agents: facts }
        : only.found
          ? (({ found: _known, ...row }) => ({ kind: "agent_detail", ...row }))(only)
          : { kind: "agent_detail", agent: only.agent, found: false }),
      ...(rescues.length > 0 ? { rescues } : {}),
    },
    ...leavingOut(missingForAgents(projects.length > 0 ? projects : [overview], measured)),
  };
}

/**
 * The totals say how often an agent rescued and was rescued, but not whom. Only
 * the receipts name both, and the overview carries the latest of them.
 */
function rescueSentences(
  { overviewDays, overview, askedProjects }: ResolvedOverviewIntentContext,
  agents: readonly string[],
): string[] {
  const { rescues, recentReceipts, sessionsEvaluated } = overview.integrity;
  if (sessionsEvaluated === 0) {
    return [`No run was checked for rescues in ${windowLabel(overviewDays)} yet.`];
  }
  // The receipt of the rescuer records a rescue. An agent without one has no zero to give.
  const checked = (agent: string) => recentReceipts.some((receipt) => receipt.agent === agent);
  const totals = agents.map((agent) => {
    const row = rescues.byAgent.find((r) => r.agent === agent);
    const needed = row?.rescuesNeeded ?? 0;
    return row?.rescuesPerformed || checked(agent)
      ? `${agent} made ${row?.rescuesPerformed ?? 0} and needed ${needed}`
      : `${agent} needed ${needed} and has none on record that it made`;
  });
  const scope =
    askedProjects.length > 0 ? " Rescues are counted for every project together." : "";
  const inTotal = `Rescues in ${windowLabel(overviewDays)}: ${totals.join(", ")}.${scope}`;
  if (agents.length !== 2) return [inTotal];

  const complete = recentReceipts.length >= sessionsEvaluated;
  const rescuesBetween = (by: string, from: string): string[] => {
    const count = recentReceipts.filter(
      (receipt) => receipt.agent === by && receipt.rescuedFromAgent === from,
    ).length;
    return count > 0
      ? [`${by} rescued ${from} ${complete ? "" : "at least "}${plural(count, "time")}`]
      : [];
  };
  const [a, b] = [agents[0]!, agents[1]!];
  const between = [...rescuesBetween(a, b), ...rescuesBetween(b, a)];
  return [
    between.length > 0
      ? `${between.join(", and ")}.`
      : `${agents.every(checked) ? "Neither rescued the other" : "No rescue between them is recorded"}${complete ? "" : ` in the latest ${plural(recentReceipts.length, "checked run")}`}.`,
    inTotal,
  ];
}

/** Agents, models, tools, and rescues. */
export async function answerAgents(ctx: ResolvedOverviewIntentContext): Promise<GroundedDraft | null> {
  const { q, overviewDays, overview, askedProjects: projects, mentionedAgents, loaders } = ctx;
  const { sources } = loaders;
  const project = projects.length === 1 ? projects[0]! : null;
  const { byAgent, agentOutcomes, agentModels, byTool: allTools } = project ?? overview.tools;
  const everyModel = project?.byModel ?? overview.tools.byModel;
  const where = `${project ? `${project.project} in ` : ""}${windowLabel(overviewDays)}`;
  const forProject = project ? `for ${project.project} ` : "";
  // The lists hold one project or all of them.
  const scopeNote =
    projects.length > 1
      ? ` This covers every project, not only ${[...new Set(projects.map((p) => p.project))].join(" and ")}.`
      : "";
  const citations: StatCitation[] = [];
  const missing = missingIn<object>(project ?? overview);
  const isMissing = (agent: string) => missing.some((entry) => entry.agent === agent);

  const namedModels = everyModel.filter(({ model }) => q.includes(model.toLowerCase()));
  const families = [...q.matchAll(new RegExp(MODEL_FAMILY, "gi"))].map(([name]) => name);
  const namesModel = namedModels.length > 0 || families.length > 0;
  // "Opus vs codex" asks for both, and "codex on opus" for the opus of codex. The agent in
  // "claude opus" is part of the model's name.
  const besideModel = detectAgentMentions(
    q.replace(new RegExp(`\\bclaude[- ]?(?:code )?(?=${MODEL_FAMILY.source})|${namedModels.map(({ model }) => model.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") || "(?!)"}`, "gi"), ""),
  );
  const isBeside = besideModel.length > 0 && /\b(?:vs\.?|versus|compare|than|or)\b/i.test(q);
  const agent = namesModel && !isBeside && besideModel.length === 1 ? besideModel[0] : undefined;
  const ofAgent = agent === undefined ? "" : `of ${agent} `;
  const everyAgentNote = namesModel && !isBeside && besideModel.length > 1 ? " This covers every agent." : "";
  const allModels = agent === undefined ? everyModel : agentModels.filter((row) => row.agent === agent);
  const byModel = namesModel
    ? allModels.filter(
        (row) =>
          namedModels.some(({ model }) => model === row.model) || families.some((name) => row.model.toLowerCase().includes(name)),
      )
    : allModels;
  // Whether a run shipped is not known by model, so the total has to answer.
  if (namesModel && /\b(?:ship\w*|commits?|surviv\w*|stuck|loops?|clean)\b/i.test(q)) return null;
  const asked =
    mentionedAgents.length > 0 ||
    namesModel ||
    /\b(agent|agents|model|models|scoreboard|tool|tools|rescue|rescues)\b/i.test(
      q,
    );
  if (!asked) return null;

  if (mentionedAgents.length > 0 && !namesModel) return answerNamedAgents(ctx);
  const alsoAgents = isBeside ? answerNamedAgents({ ...ctx, mentionedAgents: besideModel }) : null;

  const wantsModels = namesModel || /\b(model|models)\b/i.test(q);
  if (wantsModels && byModel.length === 0) {
    return {
      content:
        missing.length > 0
          ? `Usage by model is not measured in ${where}.`
          : `No ${[...families, ...(agent === undefined ? [] : namedModels.map(({ model }) => model))].join(" or ") || "model"} usage ${ofAgent}measured in ${where}. It fills in once a session reports the tokens of its model.`,
      citations: [
        cite("models", null, { windowDays: overviewDays, route: "agents", section: "models" }),
      ],
      suggestedFollowUps: ["Which agents have I used?", "What is running right now?"],
      groundedSources: [...sources],
      facts: { kind: "models", topModels: [] },
      ...leavingOut(missing),
    };
  }
  if (wantsModels) {
    const unused = families.filter(
      (name) => !byModel.some(({ model }) => model.toLowerCase().includes(name)),
    );
    const unusedNote = unused.length > 0 ? ` No ${unused.join(" or ")} usage is measured.` : "";
    const byTokens = /\btokens?\b/i.test(q);
    const canRank = canRankUsage(missing, byModel.length);
    const lowestFirst = canRank && wantsLowest(q);
    const rank = (m: (typeof byModel)[number]) =>
      canRank ? rankOf(byTokens ? m.tokensTotal : m.costUsd, lowestFirst) : m.calls;
    const sorted = [...byModel].sort((a, b) => compareRanks(rank(a), rank(b)) || b.tokensTotal - a.tokensTotal);
    const top = sorted.slice(0, 4);
    const summary = top
      .map(
        (m) =>
          `${m.model} (${m.costUsd !== null ? `est. ${fmtUsd(m.costUsd)}` : "unpriced"}, ${fmtTokens(m.tokensTotal)} tokens)`,
      )
      .join(", ");
    for (const m of top.slice(0, 3)) {
      citations.push(
        cite("models", m.costUsd !== null ? fmtUsd(m.costUsd) : fmtTokens(m.tokensTotal), {
          label: m.model,
          windowDays: overviewDays,
          route: "agents",
          section: "models",
        }),
      );
    }
    return {
      content: `${namesModel || !canRank ? "Usage by model" : lowestFirst ? "Models" : "Top models"} ${ofAgent}${forProject}over ${windowLabel(overviewDays)}${canRank ? (lowestFirst ? ", lowest first" : "") : ", most calls first"}: ${summary}${andMore(sorted, top.length)}.${unusedNote} Cost is estimated from token counts at list prices.${everyAgentNote}${scopeNote}${alsoAgents ? ` ${alsoAgents.content}` : ""}`,
      citations: [...citations, ...(alsoAgents?.citations ?? [])],
      suggestedFollowUps: [
        "What is my context cache reuse?",
        "Which agent did I use most?",
        "What did I spend in the last 30 days?",
      ],
      groundedSources: [...sources],
      facts: {
        kind: "models",
        topModels: top.map((m) => ({
          model: m.model,
          costUsd: m.costUsd,
          tokensTotal: m.tokensTotal,
        })),
      },
      ...leavingOut(missing),
    };
  }

  const wantsSpend = /\b(costs?|costl(?:y|iest)|pric(?:e|ey|iest)|spen[dt]|spending|(?:burn|wast)\w* (?:\w+ ){0,4}money|expensive|cheap(?:er|est)?)\b/i.test(q);
  // An "AI tool", or one that costs money, is an agent.
  const meansAgent = /\bagents?\b|\b(?:ai|coding) tools?\b/i.test(q) || wantsSpend;
  if (/\btools?\b/i.test(q) && !meansAgent) {
    const fewest = wantsLowest(q);
    const byTool = [...allTools].sort((a, b) => (fewest ? a.calls - b.calls : b.calls - a.calls));
    const top = byTool.slice(0, 5);
    return {
      content:
        top.length === 0
          ? `No tool calls recorded in ${where}.`
          : `${fewest ? "Least" : "Most"} used tools ${forProject}over ${windowLabel(overviewDays)}: ${top.map((t) => `${t.tool} (${plural(t.calls, "call")})`).join(", ")}${andMore(byTool, top.length)}.${scopeNote}`,
      citations: [
        cite("tool-mix", top[0] ? plural(top[0].calls, "call") : null, {
          label: top[0]?.tool ?? "Tools",
          windowDays: overviewDays,
          route: "agents",
        }),
      ],
      suggestedFollowUps: ["Show my agent breakdown", "Which models cost the most?"],
      groundedSources: [...sources],
      facts: { kind: "tools", top: top.map(({ tool, calls }) => ({ tool, calls })) },
    };
  }

  if (byAgent.length === 0) {
    return {
      content: `No agent activity recorded ${project ? "in" : "over"} ${where}.`,
      citations: [cite("agents", null, { windowDays: overviewDays, route: "agents" })],
      suggestedFollowUps: ["What is running right now?"],
      groundedSources: [...sources],
      facts: { kind: "agents", count: 0 },
    };
  }
  const survivalOf = (agent: string) =>
    agentOutcomes.find((o) => o.agent === agent)?.survivalRate ?? null;
  const wantsSurvival = /surviv/i.test(q);
  const wantsTokens = /\btokens?\b/i.test(q);
  const statOf = (a: AgentRollup) =>
    wantsSurvival ? survivalOf(a.agent) : wantsSpend ? a.costUsd : wantsTokens ? a.tokensTotal : a.sessions;
  const isUnranked =
    (wantsSpend || wantsTokens) &&
    !wantsSurvival &&
    (!canRankUsage(missing, byAgent.length) || !holdsOrder(byAgent, statOf));
  const lowest = wantsLowest(q) && !isUnranked && byAgent.some((a) => statOf(a) !== null);
  const rank = (a: AgentRollup) => (isUnranked ? a.sessions : rankOf(statOf(a), lowest));
  const sorted = [...byAgent].sort((a, b) => compareRanks(rank(a), rank(b)) || b.sessions - a.sessions);
  const list = sorted
    .slice(0, 4)
    .map(
      (a) =>
        `${a.agent} (${plural(a.sessions, "session")}${a.costUsd !== null ? `, est. ${fmtUsd(a.costUsd)}` : isMissing(a.agent) ? ", cost not measured" : ""}${wantsTokens ? (a.tokensTotal === 0 && isMissing(a.agent) ? ", tokens not measured" : `, ${atLeast(a.partial)}${fmtTokens(a.tokensTotal)} tokens`) : ""}${wantsSurvival ? `, line survival ${survivalOf(a.agent) !== null ? fmtPct(survivalOf(a.agent)!) : "--"}` : ""})`,
    )
    .join(", ");
  // By cost, one that is not shown can cost more than is known of it.
  const partial = partialListNote(
    (wantsSpend ? sorted : sorted.slice(0, 4)).map(({ agent, costUsd, partial }) => ({ name: agent, costUsd, partial, models: modelsOf(agent, agentModels) })),
  );
  for (const a of sorted.slice(0, 3)) {
    citations.push(
      cite("agents", plural(a.sessions, "run"), {
        label: a.agent,
        windowDays: overviewDays,
        route: "agents",
        section: "verdict",
      }),
    );
  }
  // Rescues are counted over all projects, so an answer about one says nothing of them.
  const wantsScoreboard =
    project === null && /\b(scoreboard|rescue|rescues|best agent|compare agents|verification)\b/i.test(q);
  const scoreboard = wantsScoreboard ? await loaders.getScoreboard(overviewDays) : null;
  const rescueCount = scoreboard?.integrity.rescueCount ?? overview.integrity.rescues.totalCount;
  const rescueLine =
    project === null && rescueCount > 0 ? ` Cross-agent rescues recorded: ${rescueCount}.` : "";
  return {
    content: `Agent breakdown ${forProject}over ${windowLabel(overviewDays)}${isUnranked ? ", most sessions first" : lowest ? ", lowest first" : ""}: ${list}${andMore(sorted, 4)}.${partial}${rescueLine}${scopeNote}`,
    citations,
    suggestedFollowUps: [
      "Which models cost the most?",
      "How is my verification hygiene?",
      "Compare this week vs last week",
    ],
    groundedSources: [...sources],
    facts: {
      kind: "agents",
      agents: sorted.map((a) => ({ agent: a.agent, sessions: a.sessions, costUsd: a.costUsd, ...partialField(a.partial) })),
    },
    ...leavingOut(missing),
  };
}
