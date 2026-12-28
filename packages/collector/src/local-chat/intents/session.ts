import { partialField, type RunVerificationReceipt, type StatCitation } from "@seorak/types";
import { hasPassingCheck } from "../../integrity/receipt.ts";
import { LocalReplayTooLargeError } from "../../local-projection.ts";
import { notSeenIn } from "../../local-readings/cli-verify.ts";
import { missingIn } from "../../usage-counting-words.ts";
import { atLeast, cite, fmtDuration, fmtTokens, fmtUsd, noCostInLine, partialCostNote, plural } from "../helpers.ts";
import { leavingOut } from "../left-out.ts";
import {
  detectAgentMentions,
  isPlainWord,
  matchProjectsInText,
  MODEL_FAMILY,
  projectsMeant,
  unknownProjectNote,
} from "../names.ts";
import {
  parsePeriodFromText,
  parseWindowFromText,
  resolveWindow,
  windowLabel,
  type AskedDays,
} from "../periods.ts";
import type { ProjectName } from "../project-names.ts";
import type { GroundedDraft, SessionReading } from "../types.ts";
import type { LocalOpsIntentContext } from "./types.ts";

const LATEST_RUN =
  /\b(latest|last|most recent)(?: ((?!(?:week|month|quarter|year|day|days|night|time)\b)[a-z][\w.-]*))? (run|session)\b/i;

/** What the question asks of the run that is not looked for, such as "failed" or "second last". */
function notLookedFor(question: string, q: string, projects: readonly ProjectName[]): string {
  const other = /\b(?:second|third|\d(?:nd|rd|th))(?:[- ]to)?[- ]last\b/i.exec(question)?.[0];
  const kind = LATEST_RUN.exec(question)?.[2];
  const isKnown =
    kind === undefined ||
    isPlainWord(kind.toLowerCase()) ||
    detectAgentMentions(kind).length > 0 ||
    matchProjectsInText(question, projects).some(({ project }) =>
      project.toLowerCase().split(" ").includes(kind.toLowerCase()),
    );
  const word =
    other ??
    (isKnown ? undefined : kind) ??
    MODEL_FAMILY.exec(q)?.[0] ??
    parsePeriodFromText(q)?.inexact?.replace(/"| alone$/g, "");
  return word !== undefined ? ` This is the newest run, and "${word}" was not looked for.` : "";
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
/** Behind "with id" any word that can be one, behind "id" one with a digit, and behind "run" only what no tool or date is called. Behind "did" it has eight characters, digits and letters from a to f. */
const NAMED_RUN =
  /\b(?:run|session) (?:with|whose)(?: the)? id(?: is|:)? ["'`]?((?=[\w-]*[\d_-])[\w-]{4,})|\b(?:run|session) id(?: is|:)? ["'`]?((?=[\w-]*\d)\w{6,}[\w-]*)|(?<!\bto )\b(?:run|session) ["'`#]?((?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{6,}(?:-[0-9a-f]+)*|ses_\w+)(?![\w-])|\bdid ["'`]?((?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{8})(?![\w-])/i;
/** A run that the question leaves out, or sets others beside, is not the one it asks about. */
const ONLY_BESIDE =
  /\b(?:without|besides|except(?: for)?|excluding|ignoring|minus|other than|apart from|aside from|not|(?:everything|anything|all(?: \w+)?) but|than|since|after|before|until)\b[^,.?]*$/i;

/** The id of the run that a question names, whole or only its beginning. */
function namedRun(question: string, projects: readonly ProjectName[]): string | undefined {
  const found = UUID.exec(question) ?? NAMED_RUN.exec(question);
  if (found === null || ONLY_BESIDE.test(question.slice(0, found.index))) return undefined;
  const id = found[1] ?? found[2] ?? found[3] ?? found[4] ?? found[0];
  return matchProjectsInText(id, projects).length > 0 ? undefined : id;
}

/** Says that a question on two runs is answered about one. */
function oneOfRunsNote(question: string, isOnPage: boolean): string {
  const ids = [...question.matchAll(new RegExp(`${UUID.source}|${NAMED_RUN.source}`, "gi"))].map((match) => match[0].toLowerCase());
  const isMore = new Set(ids).size > 1 || (isOnPage && /\bthis (?:run|session)\b/i.test(question));
  return isMore ? " Only this one of the runs you name was looked up." : "";
}

/** How many of the newest runs a question about one of them looks through. */
const RECENT_RUNS = 50;

/**
 * On the page of a run, a bare "this" or "cost" means that run. A question that
 * names a period or speaks of all runs does not, even on that page.
 */
function asksAboutPageRun(question: string, projects: readonly ProjectName[]): boolean {
  if (/\b(?:which|what) (?:agent|model|project|repo|session|run|tools?) (?:is|was|did) (?:this|it)\b/i.test(question)) return true;
  if (/\b(here|(?:my|the|that) (?:run|session))\b/i.test(question)) return true;
  if (/\b(?:is|was) this\b(?! (?:week|month|quarter|project|repo)\b)/i.test(question)) return true;
  if (/\bthis (?!week|month|quarter|project|repo)[\w-]+ (?:run|session)\b/i.test(question)) return true;
  if (/\bdid (?:it|this(?: (?:run|session))?) (?:cost|use)\b/i.test(question)) return true;
  return (
    /\b(this|session|run|verify|cost|tokens|tools)\b/i.test(question) &&
    parseWindowFromText(question) === null &&
    matchProjectsInText(question, projects).length === 0 &&
    detectAgentMentions(question, projects).length === 0 &&
    !MODEL_FAMILY.test(question) &&
    !/\b(my|which|compare|another|projects?|repos?|models|agents|sessions|runs)\b/i.test(question)
  );
}

/** The period a question on the latest run names, when the record can be cut to exactly that. */
function periodOfRun(
  q: string,
  nowMs: number,
  days: AskedDays,
): { period: string | null; inRecord: (at: string) => boolean } {
  const asked = parsePeriodFromText(q);
  if (asked === null || asked.inexact !== null) return { period: null, inRecord: () => true };
  const { windowDays, daysAgo } = resolveWindow(q, []);
  const dayMs = 24 * 60 * 60 * 1000;
  if (windowDays === 1) {
    const { label, date } = days.day(daysAgo);
    return { period: label, inRecord: (at) => days.dateOf(at) === date };
  }
  return {
    period: `in ${windowLabel(windowDays)}`,
    inRecord: (at) => Date.parse(at) >= nowMs - windowDays * dayMs,
  };
}

/** The newest run of the project and the agent that the question names, or of the page's project. */
async function findLatestRun({ request, question, q, nowMs, days, loaders }: LocalOpsIntentContext): Promise<{
  run: SessionReading | null;
  project: string | null;
  looked: number;
  /** The period that the run had to be in, or null for any. */
  period: string | null;
  /** What the question names that the run does not answer to. */
  note: string;
}> {
  const projects = loaders.projectNames;
  // "It" is the run here, so only "its last run" and "the last run there" mean the project in talk.
  const matched = /\b(?:its|there|this|that) ?(?:project|repo|last|latest|\W*$)/i.test(question)
    ? projectsMeant(question, request, projects)
    : matchProjectsInText(question, projects);
  // Two repos can share the name, and the newest run of either is the one.
  const named = matched.filter((p) => p.project === matched[0]!.project);
  const repoIds =
    named.length > 0 ? named.map((p) => p.repoId) : [request.context?.repoId ?? null];
  const agents = detectAgentMentions(question, projects);
  const { period, inRecord } = periodOfRun(q, nowMs, days);
  let newest: SessionReading | null = null;
  let looked = 0;
  let isAnotherLater = false;
  for (const repoId of repoIds) {
    const latest = await loaders.getSessions(RECENT_RUNS, repoId);
    looked += latest.length;
    const asked = latest.filter(({ agent }) => agents.length === 0 || agents.includes(agent));
    const run = asked.find(({ lastEventAt }) => inRecord(lastEventAt));
    isAnotherLater ||= asked.some(({ startedAt, lastEventAt }) => inRecord(startedAt) && !inRecord(lastEventAt));
    if (run && (newest === null || run.lastEventAt > newest.lastEventAt)) newest = run;
  }
  return {
    run: newest,
    project: named[0]?.project ?? (request.context?.repoId ? "this project" : null),
    looked,
    period,
    note:
      (newest !== null && isAnotherLater ? ` It was last active ${period}. Another run began that day and went on past it.` : "") +
      unknownProjectNote(question, projects) +
      notLookedFor(question, q, projects),
  };
}

/** The question is about one run, so it says that there is none rather than answer about others. */
function noSuchRun(
  sessionId: string | undefined,
  { project, looked, period }: { project: string | null; looked: number; period: string | null },
  { question, loaders }: LocalOpsIntentContext,
): GroundedDraft {
  const agents = detectAgentMentions(question, loaders.projectNames).join(" or ");
  const where = project ? ` of ${project}` : "";
  const what = [
    ...(agents ? [`from ${agents}`] : []),
    ...(period !== null ? [`last active ${period}`] : []),
  ].join(" and ");
  const is = period !== null ? "was" : "is";
  let content = `No run is recorded${project ? ` for ${project}` : ""} yet. Your next session shows up here live.`;
  if (sessionId !== undefined) {
    content = "That run is not in your Seorak record, so there are no numbers for it.";
  } else if (looked === 1 && what !== "") {
    content = `The only run${where} ${is} not ${what}.`;
  } else if (looked > 0 && what !== "") {
    content = `None of the ${looked < RECENT_RUNS ? "" : "latest "}${looked} runs${where} ${is} ${what}.`;
  }
  return {
    content,
    citations: [cite("sessions", null, { label: "Run", route: "replay" })],
    suggestedFollowUps: ["What is running right now?", "Give me a 7d recap"],
    // Nothing was read about a run that is not there.
    groundedSources: sessionId !== undefined ? [] : [...loaders.sources],
    facts: { kind: "session", found: false, ...(sessionId !== undefined ? { sessionId } : {}) },
  };
}

/** The run with this id, or else the recent ones whose id begins with it, newest first. */
async function findNamedRuns(id: string, { loaders }: LocalOpsIntentContext): Promise<SessionReading[]> {
  for (const spelled of new Set([id, id.toLowerCase()])) {
    const run = await loaders.getSessionSummary(spelled);
    if (run !== null) return [run];
  }
  if (UUID.test(id)) return [];
  const recent = await loaders.getSessions(RECENT_RUNS, null);
  return recent.filter(({ sessionId }) => sessionId.toLowerCase().startsWith(id.toLowerCase()));
}

/** An answer about other runs would pass for one about the run that is named. */
function noNamedRun(id: string, { loaders }: LocalOpsIntentContext): GroundedDraft {
  return {
    content: UUID.test(id)
      ? `The run ${id} is not in your Seorak record, so there are no numbers for it.`
      : `No run whose id begins with ${id} is among your latest ${RECENT_RUNS} runs.`,
    citations: [cite("sessions", null, { label: "Run", route: "replay" })],
    suggestedFollowUps: ["What is running right now?", "Give me a 7d recap"],
    // Nothing was read about a run that is not there.
    groundedSources: [...loaders.sources].filter((source) => source !== `/replay/${id}`),
    facts: { kind: "session", found: false },
  };
}

/**
 * How many edits wait for a check: all of them where the receipt holds no passed one,
 * because it then counts none as made after a check. It names the check only when one kind has
 * passed: with more of them, the count belongs to one that the receipt does not name.
 */
function uncheckedEdits(receipt: RunVerificationReceipt): string {
  const neverPassed = !hasPassingCheck(receipt) && receipt.editCalls > 0;
  const edits = neverPassed
    ? `${plural(receipt.editCalls, "edit")} with no passed check`
    : plural(receipt.unverifiedEditsAfterCheck, "unverified edit");
  if (receipt.lastVerificationPassed === false) return `${edits}, and a failed check is still open`;
  return receipt.unverifiedEditsAfterCheck > 0 && receipt.verifiedKinds.length === 1
    ? `${plural(receipt.unverifiedEditsAfterCheck, "edit")} that the last passing ${receipt.verifiedKinds[0]} did not see`
    : edits;
}

/** One run: the one on the page, or else the latest. */
export async function answerSession(ctx: LocalOpsIntentContext): Promise<GroundedDraft | null> {
  const { request, question, q, nowMs, loaders } = ctx;
  const { sources } = loaders;
  const wantsVerify = /\b(verify|verification|receipt|hygiene|unverified|ready to finish|handoff)\b/i.test(q);
  const named = namedRun(question, loaders.projectNames);
  const wantsLatest = named === undefined && LATEST_RUN.test(q);
  const pageSessionId = wantsLatest || named !== undefined ? undefined : request.context?.sessionId;
  const wantsSessionDetail =
    named !== undefined ||
    wantsLatest ||
    /\b(this run|this session|current session|replay)\b/i.test(q) ||
    (pageSessionId !== undefined && asksAboutPageRun(question, loaders.projectNames));
  if (!wantsSessionDetail) return null;

  let targetSessionId = pageSessionId;
  let summary: SessionReading | null = null;
  let note = "";
  if (named !== undefined) {
    const matching = await findNamedRuns(named, ctx);
    summary = matching[0] ?? null;
    note =
      (matching.length > 1 ? ` It is the newest of ${matching.length} runs whose id begins with ${named}.` : "") +
      oneOfRunsNote(question, request.context?.sessionId !== undefined);
    // A run without a line in the list can still have its events.
    if (summary === null && (await loaders.getReplay(named)) === null) return noNamedRun(named, ctx);
    targetSessionId = summary?.sessionId ?? named;
  } else if (targetSessionId) {
    summary = await loaders.getSessionSummary(targetSessionId);
  } else {
    const latest = await findLatestRun(ctx);
    if (!latest.run) return noSuchRun(undefined, latest, ctx);
    summary = latest.run;
    note = latest.note;
    targetSessionId = latest.run.sessionId;
  }

  const replayOrRefusal = await loaders.getReplay(targetSessionId);
  if (!replayOrRefusal && !summary) return noSuchRun(targetSessionId, { project: null, looked: 0, period: null }, ctx);
  const refusal = replayOrRefusal instanceof LocalReplayTooLargeError ? replayOrRefusal : null;
  const replay = replayOrRefusal instanceof LocalReplayTooLargeError ? null : replayOrRefusal;
  const recorded = replay?.integrity ?? null;
  // The replay does not say what the agent can report, and `seorak verify` does.
  const verify = wantsVerify || recorded ? await loaders.getVerify(targetSessionId) : null;
  // Only the owner's own machine answers with `verify`. Elsewhere the recorded receipt speaks.
  const judged = verify ?? (recorded && { receipt: recorded });
  const unseen = judged ? notSeenIn(judged) : [];
  const unproven = judged?.receipt.status === "clean" && unseen.length > 0;
  const notVerified = `not verified: ${unseen.join(", ")}`;
  // Neither a summary nor a replay means no counts to give, and a 0 would claim one.
  const counted = summary !== null || replay !== null;

  const known = summary?.project ?? verify?.repoLabel ?? undefined;
  const project = known ?? targetSessionId.slice(0, 10);
  const repoId = summary?.repoId;
  const agent = summary?.agent ?? replay?.agent ?? verify?.agent ?? "unknown";
  const status = summary?.status ?? (replay?.endedAt ? "ended" : "active");
  const toolCalls = summary?.toolCallCount ?? replay?.totals.toolCallCount ?? 0;
  // The owner's own replay says what is measured only where something is not.
  const costMeasured =
    summary !== null
      ? summary.costUsd !== null
      : (replay?.totals.measured?.costUsd ?? (replay?.totals.costUsd ?? 0) > 0);
  const tokensTotal = summary ? summary.tokens.total : (replay?.totals.tokensTotal ?? 0);
  const measuredCost = summary ? summary.costUsd : costMeasured ? (replay?.totals.costUsd ?? null) : null;
  // The estimate comes from tokens, so $0.00 without any is a cost that nothing measured.
  const costUsd = measuredCost === 0 && tokensTotal === 0 ? null : measuredCost;
  const elapsedText = summary ? ` ran ${fmtDuration(summary.elapsedSeconds)} with` : " logged";
  const missing = summary !== null ? missingIn(summary) : replay !== null ? missingIn(replay) : [];
  const costText = costUsd !== null ? `an estimated ${fmtUsd(costUsd)}${partialCostNote(summary ?? {})}` : noCostInLine(summary?.partial, missing.length > 0);
  const tokensText = tokensTotal > 0 ? `${atLeast(summary?.partial)}${fmtTokens(tokensTotal)} tokens` : "no measured tokens";
  const parts = counted
    ? [
        `Session in ${project} (${agent}, ${status})${elapsedText} ${plural(toolCalls, "tool call")}${missing.length > 0 ? ". Its tokens and cost are not measured" : `, ${tokensText}, and ${costText}`}.`,
      ]
    : [];
  const citations: StatCitation[] = [
    cite("sessions", project, {
      label: "Run",
      route: "replay",
      sessionId: targetSessionId,
      ...(repoId ? { repoId } : {}),
    }),
    cite("cost", costUsd !== null ? fmtUsd(costUsd) : null, {
      route: "replay",
      sessionId: targetSessionId,
      ...(repoId ? { repoId } : {}),
    }),
  ];
  if (verify) {
    const status = verify.status.replace(/_/g, " ");
    const unknown = verify.unknownChecks?.join(", ");
    const unknownNote = unknown ? `; last result not known: ${unknown}` : "";
    const edits = `${uncheckedEdits(verify.receipt)}${unknownNote}`;
    if (unproven) {
      const verdict = verify.readyToFinish ? "" : "needs attention; ";
      parts.push(`This run is ${notVerified} (${verdict}${edits}).`);
    } else {
      const isDiffUnread = verify.receipt.editCalls > 0 && !verify.receipt.hygiene.diffInspected;
      const finishable = isDiffUnread ? "no check is open, but its diff was not read" : "ready to finish";
      const verdict = verify.readyToFinish ? finishable : "needs attention";
      const doubt = unseen.length > 0 ? `; ${notVerified}` : "";
      parts.push(`Verification status is ${status} (${verdict}; ${edits}${doubt}).`);
    }
    citations.push(
      cite("verification", unproven ? "not verified" : status, {
        label: "Verification",
        route: "replay",
        sessionId: targetSessionId,
        ...(repoId ? { repoId } : {}),
      }),
    );
  } else if (recorded) {
    const edits = uncheckedEdits(recorded);
    parts.push(
      unproven
        ? `This run is ${notVerified} (${edits}).`
        : `Recorded verification status: ${recorded.status.replace(/_/g, " ")} (${edits}).`,
    );
  }
  if (wantsVerify && !verify && !refusal && !recorded) {
    parts.push("No verification is recorded for this run.");
  }
  if (refusal) {
    parts.push(
      `This run has over ${refusal.rowBudget.toLocaleString("en-US")} events, too many to replay in chat${verify ? "" : ", so its recorded verification status was not read"}.`,
    );
  }
  // Without the page of a run, only its agent and its project lead back to it.
  const thisRun =
    pageSessionId !== undefined
      ? "this run"
      : named !== undefined
        ? `the run with id ${targetSessionId}`
        : `my latest ${detectAgentMentions(agent).length > 0 ? `${agent} ` : ""}run in ${project}`;
  const inLast30Days =
    summary === null || nowMs - Date.parse(summary.lastEventAt) < 30 * 24 * 60 * 60 * 1000;
  return {
    content: parts.join(" ") + note,
    citations,
    suggestedFollowUps: [
      ...(wantsVerify || !loaders.canVerify ? [] : [`Check verification on ${thisRun}`]),
      ...(known !== undefined && inLast30Days ? [`How is ${known} doing over 30d?`] : []),
      "What is running right now?",
    ],
    groundedSources: [...sources],
    facts: {
      kind: "session",
      ...(named !== undefined ? { namedRun: true } : {}),
      sessionId: targetSessionId,
      project,
      agent,
      ...(counted
        ? { status, toolCalls, costUsd, ...partialField(summary?.partial), tokensTotal: missing.length > 0 ? null : tokensTotal }
        : {}),
      verify: unproven ? null : (judged?.receipt.status ?? null),
      ...(unseen.length > 0 ? { notVerified: unseen } : {}),
    },
    ...leavingOut(missing),
  };
}
