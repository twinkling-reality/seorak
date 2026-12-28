import type { ChatRequest } from "@seorak/types";
import { zoneNamed } from "../day-calendar.ts";
import {
  plainWordNote,
  unknownNameNote,
  unknownPageNote,
  wholeTalkNote,
  withoutExclusion,
  withoutProjectNames,
} from "./names.ts";
import { askedBefore, askedDays, carryQuestion, inNamedZone, periodNote, resolveWindow, toOverviewRange, withPlainPeriods } from "./periods.ts";
import { sayWhatIsLeftOut } from "./left-out.ts";
import { createLocalChatLoaders } from "./loaders.ts";
import { tryAnswerLocalOpsIntent } from "./synthesizers-ops.ts";
import { answerLocalOverviewIntent } from "./synthesizers-overview.ts";
import type { GroundedDraft, LocalChatOptions } from "./types.ts";

export async function planAndSynthesizeLocalChat(
  asked: ChatRequest,
  options: LocalChatOptions,
): Promise<GroundedDraft> {
  const nowMs = options.nowMs ?? Date.now();
  const request = withPlainPeriods(inNamedZone(asked));
  const history = (request.history ?? []).slice(-8);
  const askedZone = request.context?.timeZone;
  const timeZone = askedZone === undefined ? null : zoneNamed(askedZone);
  const days = timeZone === null ? askedDays(nowMs) : askedDays(nowMs, timeZone, askedZone);
  const projects = await options.adapters.getProjectNames();
  const carried = carryQuestion(request.message, history);
  const { question, note: exclusionNote } = withoutExclusion(carried, projects);
  const q = withoutProjectNames(question, projects).toLowerCase();
  // The period is read from the message itself, and never from the name of a project.
  const period = resolveWindow(
    withoutProjectNames(request.message, projects),
    history.map((turn) => ({ ...turn, content: withoutProjectNames(turn.content, projects) })),
    request.context?.rangeDays,
  );
  const { windowDays, daysAgo } = period;
  const overviewDays = toOverviewRange(windowDays);
  const loaders = createLocalChatLoaders(options.adapters, windowDays, overviewDays, projects, nowMs, days);

  const opsDraft = await tryAnswerLocalOpsIntent({
    request,
    question,
    q,
    windowDays,
    overviewDays,
    nowMs,
    days,
    loaders,
  });
  if (opsDraft !== null) {
    // "And yesterday?" after a question on what is so now has no other answer.
    const sameNow =
      carried !== request.message &&
      (["live", "interventions", "accounts", "footprint", "preflight"].includes(String(opsDraft.facts.kind)) ||
        opsDraft.facts.namedRun === true)
        ? " This does not change with the period you ask for."
        : "";
    return sayWhatIsLeftOut(
      {
        ...opsDraft,
        content:
          opsDraft.content +
          exclusionNote +
          plainWordNote(question, projects) +
          unknownPageNote(question, request, projects, opsDraft.facts) +
          wholeTalkNote(question, askedBefore(history), projects, opsDraft.facts) +
          sameNow,
      },
      days.timeZone,
    );
  }

  const overview = await loaders.getOverview(overviewDays);
  const draft = await answerLocalOverviewIntent({
    request,
    question,
    q,
    windowDays,
    daysAgo,
    overviewDays,
    days,
    overview,
    loaders,
  });
  const nameNote = plainWordNote(question, projects) + unknownNameNote(question, overview, overviewDays, projects);
  if (draft.facts.kind === "unrouted") {
    return { ...draft, content: `${nameNote} ${draft.content}`.trim() };
  }
  return sayWhatIsLeftOut(
    {
      ...draft,
      content:
        draft.content +
        exclusionNote +
        nameNote +
        unknownPageNote(question, request, projects, draft.facts) +
        wholeTalkNote(question, askedBefore(history), projects, draft.facts) +
        periodNote(question, draft.content, period, overviewDays, days),
    },
    days.timeZone,
  );
}
