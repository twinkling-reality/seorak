import type { StatCitation } from "@seorak/types";
import { byWork, cite, plural } from "../helpers.ts";
import { detectAgentMentions, projectsMeant, rowsOfNamedProject } from "../names.ts";
import type { GroundedDraft } from "../types.ts";
import type { LocalOpsIntentContext } from "./types.ts";

const LIVE_NOW =
  /\b(live|running|right now|in flight|currently active|waiting on me|needs me|awaiting)\b/i;

/** Whether one run is stuck now. "Am I stuck in loops" and a week of it are about the rate of that. */
function asksWhatIsStuck({ request, question, q, loaders }: LocalOpsIntentContext): boolean {
  if (/\bstuck\b.*\b(?:loops?|week|month|\d+ ?d)\b/i.test(q)) return false;
  if (/\bwhich (?:runs?|sessions?) (?:is|are|looks?) stuck\b/i.test(q)) return true;
  const [, subject] = /\b(?:is|are) (.+?) (?:still )?stuck\b/i.exec(q) ?? [];
  if (subject === undefined) return false;
  // "Is it stuck" and "is anything stuck in atlas" need a project to be about.
  return /^(?:it|there|anything|something|any)\b/i.test(subject)
    ? projectsMeant(question, request, loaders.projectNames).length > 0
    : true;
}

/** What is running right now. */
export async function answerLive(ctx: LocalOpsIntentContext): Promise<GroundedDraft | null> {
  const { q, question, loaders } = ctx;
  const { sources } = loaders;
  // "Running costs" and "spend running codex" ask about money.
  if (/\brunning (?:costs?|spend|total)\b|\bspen[dt]\w* (?:on |by |while )?running\b/i.test(q)) return null;
  if (!asksWhatIsStuck(ctx) && !LIVE_NOW.test(q)) return null;

  const board = await loaders.getLiveBoard();
  if (board.sessions === null) {
    return {
      content: `${plural(board.count, "session")} running or waiting on you right now. That is too many to read one by one here, so this does not say which of them wait on you or look stuck.`,
      citations: [cite("live-sessions", `${board.count} live`, { route: "overview" })],
      suggestedFollowUps: ["What did I spend this week?", "Did any watch alerts fire recently?"],
      groundedSources: [...sources],
      facts: { kind: "live", runningCount: null, waitingCount: null, stuckCount: null },
    };
  }
  const projects = loaders.projectNames;
  const agents = detectAgentMentions(question, projects);
  const { rows, project, note } = rowsOfNamedProject(ctx, board.sessions, projects);
  const { running, waiting, waitingText } = byWork(
    rows.filter(({ agent }) => agents.length === 0 || agents.includes(agent)),
  );
  // What the question narrows the runs to, such as " codex" and " in atlas".
  const ofAgent = agents.length > 0 ? ` ${agents.join(" or ")}` : "";
  const inProject = project !== null ? ` in ${project}` : "";
  const isPart = ofAgent !== "" || inProject !== "";
  const nothing = isPart
    ? `No${ofAgent} session is running${inProject} right now.`
    : "Nothing is running right now.";
  const citations: StatCitation[] = [
    cite("live-sessions", `${running.length} running`, { route: "overview" }),
  ];
  if (running.length === 0 && waiting.length === 0) {
    const elsewhere = byWork(board.sessions).running.length;
    return {
      content: `${nothing}${isPart && elsewhere > 0 ? ` ${plural(elsewhere, "session")} running in all.` : ""}${note}`,
      citations,
      suggestedFollowUps: [
        "What did I spend this week?",
        "Did my recent sessions ship?",
        "Am I ready to start another session?",
      ],
      groundedSources: [...sources],
      facts: { kind: "live", runningCount: 0 },
    };
  }
  const stuck = running.filter((s) => s.status === "stuck");
  const subagents = running.filter((s) => s.parentSessionId !== undefined);
  const parts = [
    running.length > 0
      ? `${running.length}${ofAgent} session${running.length === 1 ? "" : "s"} running${inProject} right now${subagents.length > 0 ? ` (including ${plural(subagents.length, "subagent")})` : ""}.${waitingText}`
      : `${nothing}${waitingText}`,
  ];
  if (stuck.length > 0) {
    parts.push(`Looking stuck: ${stuck.map((s) => `${s.project} (${s.agent})`).join(", ")}.`);
  }
  if (running.length > 0 && stuck.length === 0 && /\bstuck\b/i.test(q)) {
    parts.push(running.length === 1 ? "It does not look stuck." : "None of them looks stuck.");
  }
  const named = [...waiting, ...running];
  for (const s of named.slice(0, 3)) {
    citations.push(
      cite("sessions", s.awaitingInput ? "waiting" : s.status, {
        label: s.project,
        route: "replay",
        sessionId: s.sessionId,
        repoId: s.repoId,
      }),
    );
  }
  return {
    content: parts.join(" ") + note,
    citations,
    suggestedFollowUps: [
      `Show my latest run in ${named[0]!.project}`,
      "Did any watch alerts fire recently?",
      "Is my machine ready for another session?",
    ],
    groundedSources: [...sources],
    facts: {
      kind: "live",
      runningCount: running.length,
      waitingCount: waiting.length,
      stuckCount: stuck.length,
    },
  };
}
