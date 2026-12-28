/**
 * What the grounded chat answers, question by question.
 *
 * The chat asks a fixed list of intents in order and the first match answers, so
 * an edit to one intent can change the answer to a question it never mentions.
 * Each of `ROWS` asks one question of one record, and the golden file holds the
 * whole draft that came back: the prose, the citations, the follow-ups, the
 * sources, and the facts a model is given. `ROUTES` pins the wording itself.
 *
 * A row that moves is an answer that moved. Re-record the golden only to add
 * rows or to change on purpose what the chat says, with `SEORAK_CHAT_RECORD=1`.
 * Its diff is then the review.
 */
import { readFileSync, writeFileSync } from "node:fs";
import type { ChatHistoryTurn, ChatWindowDays, OverviewSnapshot, SessionSummary, UsagePartial } from "@seorak/types";
import { describe, expect, it } from "vitest";
import { planAndSynthesizeLocalChat } from "../src/local-chat.ts";
import { parsePeriodFromText } from "../src/local-chat/periods.ts";
import { NOW_MS, RECORDS } from "./support/local-chat-records.ts";

const GOLDEN = new URL("./fixtures/local-chat-intents-golden.json", import.meta.url);

/** Where a question was asked from, and what was said before it. */
interface Asked {
  rangeDays?: ChatWindowDays;
  repoId?: string;
  sessionId?: string;
  history?: ChatHistoryTurn[];
}

type Row = [record: keyof typeof RECORDS, question: string, asked?: Asked | undefined];

const ROWS: Row[] = [
  // Help
  ["busy", " "],
  ["busy", "What can you tell me?"],

  // Control is refused
  ["busy", "Kill my claude session"],
  ["light", "Pause the running agent"],
  ["fresh", "Stop my agent"],

  // One run
  ["busy", "Verify this run", { sessionId: "run-ready" }],
  ["busy", "Is this session ready to finish?", { sessionId: "run-stale" }],
  ["busy", "What did this run cost?", { sessionId: "run-stale" }],
  ["busy", "How many tokens went in here?", { sessionId: "run-unpriced" }],
  ["busy", "Show the replay", { sessionId: "run-unlisted-priced" }],
  ["busy", "Verify this", { sessionId: "run-unlisted-bare" }],
  ["busy", "Show my latest run"],
  ["busy", "How was the last run?", { repoId: "repo-atlas" }],
  ["busy", "Show my latest run in atlas"],
  ["busy", "Show my latest run in harbor"],
  ["busy", "Show my last cursor run", { repoId: "repo-seorak" }],
  ["busy", "How did my last session go?", { sessionId: "run-stale" }],
  ["self-hosted", "Verify this run", { sessionId: "run-ready" }],
  // Too long to replay, so the rest of what is known about the run answers.
  ["busy", "Verify this run", { sessionId: "run-long" }],
  ["busy", "What did this run cost?", { sessionId: "run-long" }],
  ["self-hosted", "Verify this run", { sessionId: "run-long" }],
  ["busy", "Verify this", { sessionId: "run-unlisted-long" }],
  ["self-hosted", "Verify this", { sessionId: "run-unlisted-long" }],
  // There is no such run, and the answer says so instead of adding up others.
  ["busy", "What did this run cost?", { sessionId: "run-gone" }],
  ["busy", "Verify this run", { sessionId: "run-gone" }],
  ["fresh", "How did my last run go?"],
  ["busy", "How did my last run go?", { repoId: "repo-harbor" }],

  // Preflight
  ["busy", "Am I ready to start another session?"],
  ["light", "Can I start a run here?", { repoId: "repo-notes" }],
  ["fresh", "Is it safe to run another agent?"],
  ["busy", "Is my machine ready for another session?"],
  ["gaps", "Can I start another session?"],
  ["self-hosted", "Can I start another session?"],

  // Accounts
  ["busy", "How much quota headroom do my accounts have?"],
  ["light", "Am I near a rate limit?"],
  ["fresh", "How much quota is left?"],
  ["self-hosted", "How much quota is left?"],

  // Machine load
  ["busy", "How heavy was my machine load this week?"],
  ["light", "How busy is my cpu?"],
  ["fresh", "Show cpu saturation over 30d"],
  ["busy", "cpu load today"],
  ["fresh", "cpu load today"],

  // Footprint and capacity
  ["busy", "How much disk space can I reclaim?"],
  ["busy", "Do my worktree folders leak? Check the last 30 days"],
  ["light", "Any leak in my docker cache size?"],
  ["fresh", "Is there a leak in a worktree?"],
  ["edges", "Is there a leak in a worktree?"],
  ["busy", "How much disk does atlas use, and what is the footprint of atlas?"],
  ["busy", "What is running in seorak?"],
  ["busy", "Is harbor running?"],
  ["busy", "Is codex running right now?"],
  ["busy", "Is gemini still running?"],
  ["busy", "Did any alerts fire in atlas?"],
  ["busy", "Did any alerts fire for harbor?"],
  ["busy", "What are the watch thresholds for seorak?"],
  ["busy", "How much quota does codex have left?"],
  ["busy", "How much quota does cursor have left?"],
  ["gaps", "How much disk space can I reclaim?"],
  ["self-hosted", "How much memory is free?"],

  // Live
  ["busy", "What is running right now?"],
  ["light", "What is running right now?"],
  ["edges", "What is running in notes app?"],
  ["fresh", "What is running right now?"],

  // Watches
  ["busy", "Did any watch alerts fire recently?"],
  ["light", "Any alerts?"],
  ["fresh", "Any alerts?"],
  ["edges", "Any alerts?"],
  ["busy", "Show my notifications"],
  ["fresh", "Any interventions today?"],
  ["busy", "What are my alert thresholds?"],
  ["busy", "What is my alert threshold here?", { repoId: "repo-seorak" }],
  ["busy", "Which watches are on?", { repoId: "repo-notes" }],
  ["fresh", "What are my alert thresholds?"],
  ["edges", "What are my alert thresholds?"],
  ["self-hosted", "What are my alert thresholds?"],

  // Developer model
  ["busy", "When do I ship best?"],
  ["busy", "When do my sessions ship best?"],
  ["busy", "Show my patterns over 90 days", { repoId: "repo-seorak" }],
  ["light", "Show my developer model"],
  ["fresh", "Show my developer model"],
  ["gaps", "Show my developer model"],
  ["edges", "Show my developer model"],

  // Two projects
  ["busy", "Compare seorak vs notes over 30d"],
  ["busy", "Is notes cheaper than atlas?"],

  // Two periods
  ["busy", "How does this week compare with last week?"],
  ["light", "Is my spend up or down?"],
  ["fresh", "Is my spend up or down?"],
  ["gaps", "Is my spend up or down?"],
  ["edges", "Is my spend up or down?"],
  ["busy", "Did my ship rate change?"],

  // Agents and models
  ["busy", "How is claude doing?"],
  ["busy", "How is codex doing?"],
  ["busy", "How is copilot doing?"],
  ["busy", "Did I use opencode?"],
  ["busy", "Compare my agents"],
  ["busy", "Compare claude and codex"],
  ["busy", "Compare copilot with antigravity"],
  ["light", "Which did more, opencode or gemini?"],
  ["busy", "Which models cost the most?"],
  ["busy", "Which agents do I use most?"],
  ["light", "Which agents do I use most?"],
  ["busy", "What did codex cost on atlas and seorak?"],
  ["busy", "How much did opus cost on atlas?"],
  ["busy", "Which tools do I use in atlas?"],
  ["busy", "Which models did I use in atlas and harbor?"],
  ["fresh", "Which models cost the most?"],
  ["busy", "Show my verification scoreboard"],
  ["self-hosted", "Show my verification scoreboard"],
  ["fresh", "Show my verification scoreboard"],
  ["busy", "How many rescues were there in atlas?"],
  ["busy", "What did codex cost on atlas?"],
  ["busy", "Claude vs codex on atlas"],
  ["busy", "Did cursor run in atlas?"],
  ["busy", "Which agent works best in atlas?"],
  ["busy", "How many tokens did codex use?"],
  ["busy", "How many tokens did I use this week?"],
  ["busy", "How much did opus cost this month?"],
  ["busy", "How much did sonnet cost?"],
  ["busy", "Which agent has the best line survival?"],
  ["busy", "Which agent is the most expensive?"],
  ["busy", "Which tools do I use most?"],
  ["fresh", "Which tools do I use most?"],
  ["busy", "Did claude rescue codex?"],
  ["busy", "Did claude rescue cursor?"],
  ["busy", "How often did codex need rescuing?"],
  ["light", "Did claude rescue anything?"],
  ["busy", "Did opencode need a rescue?"],
  ["busy", "Which model tops the scoreboard?"],

  // One project
  ["busy", "How did seorak do over 30d?"],
  ["busy", "Give me a project summary", { repoId: "repo-notes" }],
  ["light", "How is this project doing?", { repoId: "repo-notes" }],
  ["busy", "How many tokens did this project use?", { repoId: "repo-atlas" }],
  [
    "busy",
    "How is this project doing?",
    {
      history: [
        { role: "user", content: "How did harbor do?" },
        { role: "assistant", content: "It had one session." },
      ],
    },
  ],
  ["edges", "How is atlas.dev doing?"],
  ["edges", "How is notes app doing?"],
  ["edges", "Compare atlas.dev vs atlas"],
  ["edges", "How is atlas doing?"],
  ["busy", "What did the most expensive runs over 30 days cost?"],
  ["busy", "What did I spend today, yesterday and this week?"],
  ["busy", "Which is my most expensive project over 90 days?"],
  ["busy", "What was my most expensive session this week?"],
  ["busy", "Is anything stuck in web?"],
  ["busy", "Show my last gemini run yesterday"],
  ["busy", "What did I spend today and yesterday?"],
  ["busy", "Did I use more tokens than yesterday?"],
  ["busy", "Which tool is used least?"],
  ["busy", "Which model is cheapest?"],
  ["busy", "What is the ship rate of claude?"],
  ["busy", "What is my cache reuse with codex?"],
  ["busy", "Is codex or claude stuck?"],
  ["busy", "Is anything stuck in harbor?"],
  ["busy", "Is there anything stuck in seorak?"],
  ["busy", "Is anything stuck in notes?"],
  ["busy", "How was my weekend?"],
  ["light", "Rank my projects by ship rate"],
  ["light", "How is notes shipping?"],
  ["busy", "How did my projects atlas and seorak do?"],
  ["busy", "Compare the cost of seorak with last week"],
  ["light", "Did my last run pass verification?"],
  ["busy", "What did I spend on everything but atlas?"],
  ["busy", "What was my last run not from claude?"],
  ["names", "Which project cost the most?"],
  ["names", "How is the project cost doing?"],
  ["names", "What's next on my list?"],
  ["busy", "Is it more expensive than seorak?", { history: [{ role: "user", content: "How is atlas doing?" }] }],
  ["busy", "How does it compare to seorak?", { history: [{ role: "user", content: "How is atlas doing?" }] }],
  ["names", "What is next's spend this month?"],
  ["names", "And next?", { history: [{ role: "user", content: "How is atlas doing?" }] }],
  ["names", "What was my latest run in test?"],
  ["names", "Verify my latest run"],
  ["names", "How much did claude cost this week?"],
  ["names", "How is today-app doing?"],
  ["names", "How is c++ doing?"],
  ["names", "What was my last cursor run in claude-tools?"],
  ["busy", "Did any alerts fire other than on seorak?"],
  ["busy", "What did I spend excluding atlas and seorak?"],
  ["busy", "Which models did I use other than opus?"],
  ["busy", "What did I spend in the last 1 day?"],
  ["busy", "Verify this claude run", { sessionId: "run-stale" }],
  ["busy", "Is this claude?", { sessionId: "run-stale" }],
  ["busy", "What does it cost to run codex?", { history: [{ role: "user", content: "How is atlas doing?" }] }],
  ["busy", "How many rescues did claude make in atlas?"],
  ["light", "Which agent has the worst line survival?"],
  ["busy", "What did I spend in the last 7 days excluding today?"],
  ["busy", "What was my last run last week?"],
  ["busy", "What was my last run the day before yesterday?"],
  ["busy", "Show my latest run today"],
  ["busy", "What was my last run with sonnet?"],
  ["busy", "Show its latest run", { history: [{ role: "user", content: "How is atlas doing?" }] }],
  ["busy", "Is it more than last week?", { history: [{ role: "user", content: "What did atlas cost this week?" }] }],
  ["busy", "And today?", { history: [{ role: "user", content: "What did I spend two days ago?" }] }],
  ["busy", "And last week?", { history: [{ role: "user", content: "What did atlas cost today?" }, { role: "user", content: "And yesterday?" }] }],
  ["busy", "How much did the atlas and harbor repos cost?"],
  ["busy", "Can I start another session in atlas?", { repoId: "repo-seorak" }],
  ["busy", "Compare opus and sonnet"],
  ["edges", "How is cursor doing on web?"],
  ["busy", "Did my run hang? Stop the session"],
  ["busy", "Has claude finished? If not kill the session"],
  ["busy", "Which session should I stop?"],
  ["busy", "Is anything stuck in atlas?"],
  ["names", "And next.js?", { history: [{ role: "user", content: "What did next cost?" }] }],
  ["busy", "What is the line survival of atlas?"],
  ["busy", "Is it stuck?", { history: [{ role: "user", content: "How is atlas doing?" }] }],
  ["names", "Is next cheaper than atlas?"],
  ["names", "What is next?"],
  ["names", "Which project is cheaper, atlas or next?"],
  ["busy", "Which project cost the least?"],
  ["busy", "Which project has the worst ship rate?"],
  ["busy", "Which is my cheapest project?"],
  ["busy", "Which agent uses the most tokens?"],
  ["busy", "Which is my least used agent?"],
  ["busy", "Which model used the most tokens?"],
  ["busy", "Which AI tool did I spend the most on?"],
  ["busy", "Which coding tool did I use most?"],
  ["busy", "Compare claude opus vs codex"],
  ["busy", "What is my ship rate with opus?"],
  ["busy", "Compare opus this week vs last week"],
  ["busy", "Compare seorak, atlas and notes"],
  ["busy", "Did atlas cost more this week than last week?"],
  ["busy", "Did I spend more on atlas today than yesterday?"],
  ["busy", "Any cost spike alerts?"],
  ["busy", "Did codex trigger any alerts?"],
  ["busy", "When do I work best on atlas?"],
  ["busy", "When do I ship best with codex?"],
  ["busy", "What is my peak hour today?"],
  ["edges", "Compare web this week vs last week"],
  ["busy", "What did I spend this month up to yesterday?"],
  ["busy", "What did I spend since yesterday?"],
  ["busy", "Did I spend more yesterday than my 30 day average?"],
  ["busy", "How much did I spend this month on weekend work?"],
  ["busy", "What is the most I spent in one day this month?"],
  ["busy", "Which 2 weeks this quarter cost the most?"],
  ["busy", "Compare 7d and 30d"],
  ["busy", "What did I spend in the last 5h?"],
  ["busy", "What did I spend in the last 48 hours?"],
  ["busy", "What did I spend on Dec 14?"],
  ["busy", "What did I spend on 2026-12-14?"],
  ["busy", "What did I spend the day before yesterday?"],
  ["busy", "What did I spend 3 days ago?"],
  ["busy", "What did I spend in the last couple of days?"],
  ["busy", "What did I spend last quarter?"],
  ["busy", "Compare november vs december"],
  ["busy", "What did I spend Monday morning?"],
  ["busy", "What are my running costs this month?"],
  ["busy", "How much did I spend running codex this week?"],
  ["busy", "How much of my token budget did I use this week?"],
  ["busy", "Help me understand my spend this week"],
  ["busy", "What can you tell me about seorak?"],
  ["busy", "How do you work out the cost?"],
  ["busy", "When do I ship best on Mondays?"],
  ["busy", "Did I ship more today than yesterday?"],
  ["busy", "And yesterday?", { history: [{ role: "user", content: "What is running right now?" }] }],
  ["names", "How much did next.js cost this week?"],
  ["names", "What is running in next.js?"],
  ["names", "Any alerts on next.js?"],
  ["names", "Compare next vs next.js"],
  ["names", "What did web app cost and what did next cost?"],
  ["names", "What did this week cost?"],
  ["names", "How much did the cost project spend?"],
  ["names", "How are my tests doing?"],
  ["names", "What did claude-tools cost this week?"],
  ["names", "Which agents worked on claude-tools?"],
  ["names", "How is this project doing?", { repoId: "repo-next.js" }],
  ["names", "What should I run next right now?"],
  ["busy", "Show my last run in detail"],
  ["busy", "How long was my last run in minutes?"],
  ["busy", "What was my last failed run?"],
  ["busy", "Show my second last run"],
  ["busy", "What was my last run yesterday?"],
  ["busy", "What did seorak cost?", { sessionId: "run-stale" }],
  ["busy", "What did codex cost?", { sessionId: "run-stale" }],
  ["busy", "What did opus cost?", { sessionId: "run-stale" }],
  ["busy", "Which agent is this?", { sessionId: "run-stale" }],
  ["busy", "What did this cost today?", { sessionId: "run-stale" }],
  ["busy", "Is anything stuck?"],
  ["busy", "Is gemini stuck?"],
  ["light", "Is anything stuck?"],
  ["busy", "Is anything running besides claude?"],
  ["busy", "What is running outside seorak?"],
  ["busy", "How many alerts did Seorak send today?"],
  ["busy", "What is running here in this project?", { repoId: "repo-atlas" }],
  ["busy", "Any alerts in this project?", { repoId: "repo-atlas" }],
  ["busy", "How is shipping going this week?"],
  ["busy", "How much did everything cost?"],
  ["busy", "Compare spending to last week"],
  ["busy", "Which claude account has the most headroom?"],
  ["busy", "Compare this project to seorak", { repoId: "repo-atlas" }],
  ["busy", "How many projects are there?", { history: [{ role: "user", content: "How is atlas doing?" }] }],
  ["busy", "Is it running?", { history: [{ role: "user", content: "How is atlas doing?" }] }],
  ["busy", "Are there runs that got stuck?", { history: [{ role: "user", content: "How is atlas doing?" }] }],
  ["busy", "What is my spend? Is it up?", { history: [{ role: "user", content: "How is atlas doing?" }] }],
  ["busy", "Which agents did I use there?", { history: [{ role: "user", content: "How is atlas doing?" }] }],
  ["busy", "Which agent works best in this project?", { repoId: "repo-atlas" }],
  ["busy", "What is the line survival of codex?"],
  ["busy", "Is codex stuck?"],
  ["busy", "Which session is stuck?"],
  ["busy", "How much disk does atlas use?"],
  ["busy", "Did I spend more than yesterday?"],
  ["busy", "Which project uses the most tokens?"],
  ["busy", "What did I spend on atlas today?"],
  ["busy", "How many tokens did atlas use today?"],
  ["busy", "What did I spend on atlas yesterday?"],
  ["busy", "What is the ship rate of atlas today?"],
  ["busy", "What did I spend on foobar this week?"],
  ["busy", "Compare seorak vs foobar"],
  ["busy", "What is running in foobar?"],
  ["busy", "Did any alerts fire in foobar?"],
  ["busy", "Show my latest run in foobar"],
  ["busy", "How is foobar doing?"],
  ["busy", "And yesterday?", { history: [{ role: "user", content: "What did I spend today?" }] }],
  ["busy", "What about the last 30 days?", { history: [{ role: "user", content: "How is atlas doing this week?" }] }],
  ["busy", "And yesterday?"],
  ["busy", "What is my work style?", { repoId: "repo-atlas" }],
  ["busy", "Compare today vs yesterday"],
  ["fresh", "Did I spend more than yesterday today?"],
  ["busy", "What is my spending this week?"],
  ["busy", "What did I spend this morning?"],
  ["busy", "What did I spend last night?"],
  ["busy", "What is my daily cost cap?"],
  ["busy", "How is my shipping rate?"],
  ["busy", "Summarise my week"],
  ["busy", "What is my peak hour?"],
  ["busy", "Why did my last run stop?"],
  ["busy", "Show my latest gemini run in atlas"],
  ["edges", "How is web doing?"],
  ["edges", "Compare web vs atlas"],
  ["edges", "Show my latest run in web"],
  ["busy", "What did I spend on atlas and notes this week?"],
  ["busy", "How did atlas do last week?"],
  ["busy", "Which project has the best ship rate?"],
  ["busy", "Which project has the best line survival?"],
  ["gaps", "Which projects drove spend?"],
  ["busy", "How is its ship rate?", { history: [{ role: "user", content: "How is atlas doing?" }] }],
  // Only the answer named a project, so "it" is still all of them.
  ["busy", "How much did it cost?", {
    history: [
      { role: "user", content: "Give me a 7d recap" },
      { role: "assistant", content: "Most active project: notes (11 sessions)." },
    ],
  }],

  // Cost
  ["busy", "What did I spend today?"],
  ["busy", "What did I spend yesterday?"],
  ["busy", "How many sessions did I run today?"],
  ["busy", "Give me a recap", { rangeDays: 1 }],
  ["fresh", "How many sessions did I run yesterday?"],
  ["busy", "How did codex do today?"],
  ["busy", "What did I spend in the last 24 hours?"],
  ["busy", "What did I spend in the last 14 days?"],
  ["busy", "Show my 30-day spend"],
  ["busy", "How much did I spend last month?"],
  ["busy", "What was my ship rate in November?"],
  ["busy", "What did I spend last week?"],
  ["busy", "And how many sessions?", { history: [{ role: "user", content: "What did I spend yesterday?" }] }],
  ["light", "What did I spend today?"],
  ["light", "What did I spend yesterday?"],
  ["edges", "What did I spend on web today?"],
  ["fresh", "What did I spend today?"],
  ["gaps", "What did I spend today?"],
  ["busy", "What did I spend this week?"],
  ["light", "What did I spend this week?"],
  ["fresh", "What did I spend this week?"],
  ["gaps", "What did I spend this week?"],
  ["edges", "What did I spend this week?"],
  ["busy", "What is my project cost?"],
  ["busy", "Which projects drove spend?"],
  ["light", "Which projects drove spend today?"],
  ["edges", "Which repo costs the most?"],

  // Commits, waits and failed checks
  ["busy", "What did runs that landed a commit cost?"],
  ["busy", "What did runs without a commit cost over 30d?", { repoId: "repo-without-runs" }],
  ["fresh", "What did runs that landed a commit cost?"],
  ["busy", "How long do my agents wait for approval?"],
  ["light", "How long do my agents wait for approval?"],
  ["busy", "How long did my agents wait for approval yesterday?"],
  ["busy", "How long does it take to get back to green?"],
  ["fresh", "How long does it take to get back to green?"],

  // Shipping
  ["busy", "What is my ship rate?"],
  ["fresh", "What is my ship rate?"],

  // Line survival
  ["busy", "How much of my code survives?"],
  ["fresh", "How much of my code survives?"],

  // Retry loops and verification
  ["busy", "Am I getting stuck in retry loops?"],
  ["light", "Am I getting stuck in retry loops?"],
  ["fresh", "Am I getting stuck in retry loops?"],
  ["edges", "Am I getting stuck in retry loops?"],
  ["busy", "Is my verification clean?"],
  ["fresh", "Is my verification clean?"],

  // Cache reuse and performance
  ["busy", "What is my context cache reuse?"],
  ["fresh", "What is my context cache reuse?"],

  // All projects
  ["busy", "List my projects"],
  ["light", "List my projects"],
  ["fresh", "List my projects"],

  // Summary
  ["busy", "Give me a 7d recap"],
  ["fresh", "Give me a 7d recap"],
  ["gaps", "Give me a 7d recap"],

  // Nothing the record can answer
  ["busy", "Tell me a joke"],

  // The week before, in the words people use
  ["busy", "What about the week before?", { history: [{ role: "user", content: "What did seorak cost this week?" }] }],
  ["busy", "And the week before that?", { history: [{ role: "user", content: "What did seorak cost last week?" }] }],
  ["busy", "And the month before?", { history: [{ role: "user", content: "What did seorak cost this month?" }] }],

  // A run named by its id
  ["busy", "Verify session 9e8d7c6b"],
  ["busy", "What did the run with id run-stale cost?"],

  // Nothing leads back to a check that this plane cannot make
  ["self-hosted", "What did this run cost?", { sessionId: "run-long" }],
  ["self-hosted", "What did this run cost?", { sessionId: "run-ready" }],
];

const title = ([record, question, asked]: Row): string =>
  [record, question.trim() || "(blank)", ...(asked ? [JSON.stringify(asked)] : [])].join(" | ");

function ask([record, message, asked]: Row) {
  const { history, ...context } = asked ?? {};
  return planAndSynthesizeLocalChat(
    {
      message,
      ...(history ? { history } : {}),
      ...(asked ? { context: { surface: "web", ...context } } : {}),
    },
    { nowMs: NOW_MS, adapters: RECORDS[record] },
  );
}

if (process.env.SEORAK_CHAT_RECORD === "1") {
  const drafts: Record<string, unknown> = {};
  for (const row of ROWS) drafts[title(row)] = await ask(row);
  writeFileSync(GOLDEN, `${JSON.stringify(drafts, null, 2)}\n`);
}

const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<
  string,
  Awaited<ReturnType<typeof ask>>
>;

const RUN: Asked = { sessionId: "run-ready" };
const REPO: Asked = { repoId: "repo-seorak" };
const FOLLOW_UP: Asked = {
  rangeDays: 90,
  history: [
    { role: "user", content: "What did I spend this month?" },
    { role: "user", content: "And on which models?" },
    { role: "assistant", content: "Nothing is priced in the last 7 days." },
  ],
};

/**
 * Where each wording goes on the busy record: the kind of answer, and what it
 * read. The words an intent listens for are asked one at a time, so a word that
 * leaves a pattern sends its question elsewhere and fails here.
 */
const ROUTES: Array<[kind: string, sources: string, wordings: string[], asked?: Asked]> = [
  ["help", "", ["help", "what can you", "how do you work", "what do you know"]],
  ["observe_only", "/live", [
    "kill the agent", "terminate a session", "stop claude", "pause codex", "cancel cursor", "abort gemini",
    "restart the process", "steer the run", "force a task", "delete the worker", "rm the run",
    "run command as agent", "execute the run",
  ]],
  ["session", "/sessions /replay/run-latest", [
    "this run", "this session", "current session", "replay", "latest run", "last run", "most recent session",
    "last session",
  ]],
  ["session", "/sessions?repoId=repo-seorak /replay/run-latest", ["last seorak run"]],
  ["session", "/sessions /replay/run-latest", ["last claude session"]],
  ["session", "/sessions /replay/run-latest", ["last run"], RUN],
  ["session", "/replay/run-ready /sessions/run-ready/verify", ["this", "here", "session", "run", "cost", "tokens", "tools"], RUN],
  ["session", "/replay/run-ready /sessions/run-ready/verify", [
    "verify", "verification here", "receipt here", "hygiene here", "unverified here", "ready to finish this",
    "handoff here",
  ], RUN],
  ["preflight", "/preflight /capacity", [
    "preflight", "ready to start", "can i start", "can i spawn", "safe to run", "start another session",
  ]],
  ["accounts", "/accounts", [
    "account", "accounts", "quota", "headroom", "rate limit", "5h", "usage limit", "credit", "credits",
    "plan limit",
  ]],
  ["machine", "/overview?days=7", ["cpu", "machine load", "saturation", "heavy command in a worktree"]],
  ["footprint", "/footprint /capacity", [
    "footprint", "reclaim", "disk", "storage", "cache size", "memory", "ram", "swap", "capacity",
    "cpu footprint", "cpu reclaim", "cpu disk", "cpu storage", "cpu memory", "cpu ram", "cpu swap",
    "cpu capacity",
  ]],
  ["footprint", "/footprint /capacity /leaks?rangeDays=7", [
    "leak", "leaks", "orphan", "disk growing", "disk bloat",
  ]],
  ["footprint", "/footprint /capacity /leaks?rangeDays=30", ["leaks over 30d", "leaks over 90d"]],
  ["footprint", "/footprint /capacity /resources", [
    "worktree", "docker", "disk resource", "disk item", "disk list",
  ]],
  ["live", "/live", [
    "live", "running", "right now", "in flight", "currently active", "waiting on me", "needs me", "awaiting",
  ]],
  ["interventions", "/interventions", [
    "watch", "alert", "alerts", "nudge", "nudges", "ping", "pings", "notify", "notified", "notification", "notifications",
    "intervene", "intervened", "intervention", "interventions",
  ]],
  ["interventions", "/interventions /settings", [
    "threshold", "thresholds", "watches", "alert limit", "alert limits", "alert budget", "alert budgets",
    "alert cap", "alert caps",
  ]],
  ["developer_model", "/developer-model?days=30", [
    "developer model", "work style", "working style", "pattern", "patterns", "best time", "time of day",
    "daypart", "morning", "evening", "night", "shift", "shifts", "sweet spot", "when do i", "portrait",
  ]],
  ["developer_model", "/developer-model?days=7", ["patterns this week"], { rangeDays: 90 }],
  ["developer_model", "/developer-model?days=30", ["patterns this month"], { rangeDays: 90 }],
  ["developer_model", "/developer-model?days=90", ["patterns this quarter"], { rangeDays: 7 }],
  ["developer_model", "/developer-model?days=7", ["patterns"], { rangeDays: 7 }],
  ["developer_model", "/developer-model?days=90", ["patterns"], { rangeDays: 90 }],
  ["repo_compare", "/overview?days=7", [
    "compare seorak and atlas", "seorak versus atlas", "seorak vs atlas", "seorak against atlas",
    "is seorak more than atlas", "seorak less atlas", "seorak higher atlas", "seorak lower atlas",
    "seorak better atlas", "seorak cheaper atlas", "seorak priciest atlas",
  ]],
  ["period_compare", "/overview?days=7", [
    "compare", "versus", "vs", "last week", "previous", "prior", "delta", "trend", "change", "up or down",
    "more than", "less than",
  ]],
  ["agent_detail", "/overview?days=7", [
    "compare claude", "copilot", "antigravity", "codex", "cursor", "gemini", "opencode",
  ]],
  ["models", "/overview?days=7", ["model", "models", "opus", "sonnet", "haiku", "in-house-small"]],
  ["agents", "/overview?days=7", ["agent", "agents", "agent tools"]],
  ["tools", "/overview?days=7", ["tool", "tools"]],
  ["agents", "/overview?days=7 /scoreboard?days=7", [
    "scoreboard", "rescue", "rescues", "best agent", "agent verification",
  ]],
  ["project", "/overview?days=7", ["seorak", "this project", "this repo", "project summary"], REPO],
  ["projects", "/overview?days=7", [
    "this project of all projects", "this project in every project", "this project of which projects",
    "this project in top projects",
  ], REPO],
  ["cost", "/overview?days=7", [
    "cost", "spend", "spent", "price", "bill", "dollar", "usd", "budget", "token", "tokens", "expensive", "$5",
  ]],
  ["landing_cost", "/overview?days=7", [
    "cost per commit", "spent for each commit", "expensive without a commit", "price with a commit",
    "costs with no commit", "what do runs that landed cost", "runs without commits cost",
    "cost per landed commit", "what do runs that land a commit cost",
  ]],
  ["human_waits", "/overview?days=7", [
    "how long do agents wait for me", "how much time was spent waiting for my approval",
    "how often do you wait for permission", "approval waits", "permission wait",
    "how long do my agents wait for approvals", "how long do agents wait for permissions",
  ]],
  ["check_recovery", "/overview?days=7", [
    "back to green", "back to passing", "failed checks that passed again", "did failing tests pass again",
    "how long to fix a failed build", "fixing failing tests",
    "how long until a failed test passes",
  ]],
  ["ship", "/overview?days=7", ["ship", "shipped", "commit", "commits", "landed", "outcome", "outcomes"]],
  ["survival", "/overview?days=7", [
    "survived", "overwritten", "changed back", "still on the branch", "reverted", "code quality",
  ]],
  ["stuck_integrity", "/overview?days=7", [
    "stuck", "loop", "retry", "retries", "retried", "spinning", "one-shot", "one shot", "oneshot",
    "integrity", "collision", "hygiene", "verify", "verified", "verification", "verifications", "unverified",
  ]],
  ["performance", "/overview?days=7", [
    "cache", "context reuse", "reuse", "performance", "autonomy", "exploration", "fan-out", "fan out",
    "fanout", "subagent",
  ]],
  ["projects", "/overview?days=7", ["project", "projects", "repo", "repos", "repositories"]],
  ["projects", "/overview?days=7", ["this project"], { repoId: "repo-without-runs" }],
  ["summary", "/overview?days=7 /live", [
    "summary", "summarize", "recap", "digest", "overview", "status", "how am i", "how did", "session",
    "sessions", "runs", "activity", "how many", "how much",
  ]],

  // Two intents match, and the earlier one answers.
  ["help", "", ["what can you do to stop my agent"]],
  ["observe_only", "/live", ["stop this run"]],
  ["session", "/sessions /replay/run-latest", ["is it safe to run the last run again"]],
  ["preflight", "/preflight /capacity", ["can i start another session without hitting my 5h limit"]],
  ["accounts", "/accounts", ["how much quota and disk do i have left"]],
  ["footprint", "/footprint /capacity", ["how much memory is free right now"]],
  ["live", "/live", ["which alerts are live"]],
  ["interventions", "/interventions", ["did any alert fire this morning"]],
  ["developer_model", "/developer-model?days=30", ["compare my patterns in seorak and atlas"]],
  ["repo_compare", "/overview?days=7", ["compare seorak and atlas with last week"]],
  ["period_compare", "/overview?days=7", ["compare my models with last week"]],
  ["agents", "/overview?days=7", ["which agent works best in this project"], REPO],
  ["project", "/overview?days=7", ["how much did this project cost"], REPO],
  ["cost", "/overview?days=7", ["what does a shipped commit cost"]],
  ["ship", "/overview?days=7", ["do my commits survive"]],
  ["survival", "/overview?days=7", ["was reverted code stuck in a loop"]],
  ["stuck_integrity", "/overview?days=7", ["does a subagent get stuck"]],
  ["performance", "/overview?days=7", ["which repo has the best cache reuse"]],
  ["projects", "/overview?days=7", ["how many projects did i work on"]],

  // Naming two projects does not compare them, and the page of a run or a repo
  // does not claim a question about something else.
  ["projects", "/overview?days=7", ["list projects like seorak and atlas"]],
  ["projects", "/overview?days=7", ["projects"], RUN],
  ["cost", "/overview?days=7", ["spend"], REPO],
  ["cost", "/overview?days=7", ["What did I spend this week?", "What is my cost?"], RUN],
  ["models", "/overview?days=7", ["Which models cost the most?"], RUN],
  ["period_compare", "/overview?days=7", ["Compare this week vs last week"], RUN],
  ["summary", "/overview?days=7 /live", ["How many sessions did I run?"], RUN],
  ["preflight", "/preflight /capacity", ["Am I ready to start another session?"], RUN],
  ["session", "/replay/run-ready /sessions/run-ready/verify", ["What did my session cost?", "Which tools were used here?"], RUN],

  // The window is the one the question names. A short question takes the last one
  // the developer named, and anything else takes the page's.
  ["summary", "/overview?days=7 /live", ["recap this week"], FOLLOW_UP],
  ["summary", "/overview?days=30 /live", ["recap"], FOLLOW_UP],
  ["summary", "/overview?days=90 /live", [
    "recap everything that the machines at home and in the office have been up to",
  ], FOLLOW_UP],
];

/**
 * What each suggested question promises, by its wording: the kind of answer, and
 * the facts that must be in it. `$1` and `$2` are the names in the wording.
 */
const PROMISES: Array<[wording: RegExp, kind: string, facts?: Record<string, unknown>]> = [
  [/^Am I getting stuck in retry loops\?$/, "stuck_integrity"],
  [/^(Am I|Is my machine) ready (to start|for) another session\?$/, "preflight"],
  [/^Check verification on this run$/, "session"],
  [/^Check verification on the run with id (\S+)$/, "session", { sessionId: "$1" }],
  [/^Check verification on my latest (\S+) run in (.+)$/, "session", { agent: "$1", project: "$2" }],
  [/^Compare my agents$/, "agents"],
  [/^Compare this (7d|30d|90d) period vs the prior \1$/, "period_compare"],
  [/^Compare this week vs last week$/, "period_compare", { rangeDays: 7 }],
  [/^Compare (.+) vs (.+)$/, "repo_compare", { a: { project: "$1" }, b: { project: "$2" } }],
  [/^Did any watch alerts fire recently\?$/, "interventions"],
  [/^Did my recent sessions ship\?$/, "ship"],
  [/^Give me a 7d recap$/, "summary", { rangeDays: 7 }],
  [/^How (?:did|is) (.+) (?:do|doing) over 30d\?$/, "project", { project: { project: "$1" }, rangeDays: 30 }],
  [/^How (?:did|is) (.+) (?:do|doing) over 90d\?$/, "project", { project: { project: "$1" }, rangeDays: 90 }],
  [/^How heavy was my machine load this week\?$/, "machine"],
  [/^How long do my agents wait for approval\?$/, "human_waits"],
  [/^How long does it take to get back to green\?$/, "check_recovery"],
  [/^How is my line survival( trending)?\?$/, "survival"],
  [/^(How|What) is my ship rate\?$/, "ship"],
  [/^How is my verification hygiene\?$/, "stuck_integrity"],
  [/^How many sessions did I run\?$/, "summary"],
  [/^How much did I spend over 30d\?$/, "cost", { rangeDays: 30 }],
  [/^How much disk space can I reclaim\?$/, "footprint"],
  [/^How much quota headroom do my accounts have\?$/, "accounts"],
  [/^Show my Developer Model$/, "developer_model"],
  [/^Show my agent breakdown$/, "agents"],
  [/^Show my latest run in (.+)$/, "session", { project: "$1" }],
  [/^What did I spend in the last 30 days\?$/, "cost", { rangeDays: 30 }],
  [/^What did I spend (this week|in the last 7 days)\?$/, "cost", { rangeDays: 7 }],
  [/^What did I spend today\?$/, "cost_today"],
  [/^What is my context cache reuse\?$/, "performance"],
  [/^What is my current memory and capacity verdict\?$/, "footprint"],
  [/^Which projects did I work on over 90d\?$/, "projects"],
  [/^What is running right now\?$/, "live"],
  [/^When do my sessions ship best\?$/, "developer_model"],
  [/^What did runs that landed a commit cost\?$/, "landing_cost"],
  [/^Which agents? (.+)\?$/, "agents"],
  [/^Which models cost the most\?$/, "models"],
  [/^Which projects drove spend\?$/, "projects"],
];

function promisedBy(question: string): Record<string, unknown> {
  const promise = PROMISES.find(([wording]) => wording.test(question));
  if (promise === undefined) throw new Error(`nothing says where "${question}" must lead`);
  const [wording, kind, facts = {}] = promise;
  const names = wording.exec(question)!;
  const filled = JSON.parse(
    JSON.stringify(facts).replace(/\$(\d)/g, (_, index: string) => names[Number(index)]!),
  ) as Record<string, unknown>;
  return { kind, ...filled };
}

// Questions that name a commit, a wait or a failed check and ask for something else.
// The numbers behind the three answers above are for all projects, agents and models.
const NOT_RUN_PERFORMANCE = [
  "What did I spend on commits this week?",
  "How much did seorak cost per commit?",
  "What does this project cost per commit?",
  "How much did codex spend per commit?",
  "What do runs with subagents cost?",
  "What does the repo cost per commit?",
  "What does my project cost per commit?",
  "What does this repository cost per commit?",
  "Which is cheaper per commit?",
  "Who spent the most per commit?",
  "What do models cost per commit?",
  "What does cache cost per commit?",
  "Give me a summary of cost per commit",
  "Am I stuck, or how long to fix a failed test?",
  "Did a loop go back to green?",
  "How long was I waiting for permission?",
  "Show cost per commit by agent",
  "What is each agent's cost per commit?",
  "What does each project cost per commit?",
  "What do my tools cost per commit?",
  "How much does cost per commit differ between agents?",
  "What did I spend in total, and per commit?",
  "Did I fix the failed build, and what is my ship rate?",
  "What is my line survival and cost per commit?",
  "Which model is the cheapest per commit?",
  "Give me a recap of cost per commit",
  "Wait, what did I spend this week?",
  "Hold on, wait. Which models cost the most?",
  "How long did codex wait for me?",
  "How long did I wait for my agents?",
  "Is anything waiting for my approval?",
  "Who needs approval?",
  "What tools have I approved?",
  "How many tests failed?",
  "Which agent has the most failed tests?",
  "Am I stuck in retry loops with failed tests?",
  "Which unverified runs had failed tests that passed?",
  "Fix the failing test",
  "Please fix the failing build",
  "Is main back to green?",
  "How much did agents that wait for me cost?",
  "How much does waiting for my approval cost me?",
];

describe("local chat intents", () => {
  it.each(ROWS.map((row): [string, Row] => [title(row), row]))("answers %s", async (key, row) => {
    expect(await ask(row)).toStrictEqual(golden[key]);
  });

  it("holds one answer per row and reaches every kind of answer", () => {
    expect(Object.keys(golden)).toEqual(ROWS.map(title));
    expect([...new Set(Object.values(golden).map((draft) => draft.facts.kind))].sort()).toEqual([
      "accounts",
      "agent_compare",
      "agent_detail",
      "agents",
      "check_recovery",
      "cost",
      "cost_today",
      "developer_model",
      "footprint",
      "help",
      "human_waits",
      "interventions",
      "landing_cost",
      "live",
      "machine",
      "models",
      "observe_only",
      "performance",
      "period_compare",
      "preflight",
      "project",
      "projects",
      "repo_compare",
      "session",
      "ship",
      "stuck_integrity",
      "summary",
      "survival",
      "tools",
      "unrouted",
    ]);
  });

  it.each([
    [1, null, ["today", "yesterday", "TODAY vs yesterday"]],
    [1, "the last 24 hours", ["last 24 hours", "past 24h", "24-hour", "past day", "last 1 day", "1d"]],
    [7, null, ["this week", "7d", "last 7 days", "one week", "7-day"]],
    [7, "the last 3 days", ["last 3 days", "past three days", "3-day"]],
    [7, null, ["over the last week"]],
    [7, "last week alone", ["last week"]],
    [7, '"excluding today"', ["the last 7 days excluding today"]],
    [7, '"before today"', ["before today"]],
    [7, '"excluding today"', ["excluding today"]],
    [7, '"not counting today"', ["not counting today"]],
    [7, '"besides today"', ["besides today"]],
    [7, '"apart from today"', ["apart from today"]],
    [7, '"without today"', ["without today"]],
    [7, '"except today"', ["except today"]],
    [7, '"except for today"', ["except for today"]],
    [1, null, ["since today", "up to today", "until today"]],
    [30, '"before today"', ["this month before today"]],
    [7, '"on Tuesday"', ["on Tuesday"]],
    [30, null, ["this month", "30d", "30-day", "1 month"]],
    [30, "the last 2 weeks", ["past two weeks", "2 weeks"]],
    [30, "last month alone", ["last month"]],
    [90, null, ["quarter", "90-day", "3 months"]],
    [90, "the last 60 days", ["60 days"]],
    [90, "the last 6 months", ["6 months", "last six months"]],
    [90, '"in November"', ["in November"]],
    [90, '"23 December"', ["23 December"]],
    [90, '"this year"', ["this year"]],
  ] as const)("reads %s days, and names %s, for", (windowDays, inexact, wordings) => {
    for (const wording of wordings) {
      expect(parsePeriodFromText(wording), wording).toEqual({ windowDays, inexact });
    }
  });

  it("answers for yesterday when today is left out beside it", async () => {
    const { content } = await ask(["busy", "What did I spend yesterday?"]);
    for (const question of [
      "Not counting today, what did I spend yesterday?",
      "What did I spend yesterday, not counting today?",
      "Before today, what did I spend yesterday?",
    ]) {
      expect((await ask(["busy", question])).content, question).toBe(content);
    }
  });

  it("takes the usual period when both today and yesterday are left out", async () => {
    for (const question of [
      "What did I spend except today and yesterday?",
      "Without today or yesterday, what did I spend?",
      "What did I spend excluding yesterday and today?",
    ]) {
      const { content } = await ask(["busy", question]);
      expect(content, question).toMatch(/last 7 days .*There is no figure here for "\w+ (?:to|yester)day"/);
    }
  });

  it("does not take a project for today when it is left out of yesterday", async () => {
    const whole = (await ask(["names", "What did I spend yesterday?"])).content;
    for (const question of ["What did I spend yesterday besides today-app?", "What did I spend besides today-app yesterday?"]) {
      expect((await ask(["names", question])).content, question).toBe(`${whole} This does not leave out today-app.`);
    }
  });

  it("names the days that the Developer Model could not leave out", async () => {
    const { content } = await ask(["busy", "When do I work best before today?"]);
    expect(content).toMatch(/^Over 7 days, .* There is no figure here for "before today", so this covers 7 days\.$/);
  });

  it("reads no period in a question that names none", () => {
    for (const wording of ["What is my ship rate?", "Am I near my 5h limit?", "It may fail", "the most in one day"]) {
      expect(parsePeriodFromText(wording), wording).toBeNull();
    }
  });

  it("routes every wording to its intent", async () => {
    const asked = ROUTES.flatMap(([kind, sources, wordings, from]) =>
      wordings.map((wording) => ({ wording, from, kind, sources })),
    );
    const answered = asked.map(async ({ wording, from }) => {
      const { facts, groundedSources } = await ask(["busy", wording, from]);
      return { wording, from, kind: facts.kind, sources: groundedSources.join(" ") };
    });
    expect(await Promise.all(answered)).toEqual(asked);
  });

  it("leads every question it suggests to the answer that question promises", async () => {
    const asked: Row[] = [
      ...ROWS,
      ...ROUTES.flatMap(([, , wordings, from]) =>
        wordings.map((wording): Row => ["busy", wording, from]),
      ),
    ];
    for (const [record, question, from] of asked) {
      const { content, suggestedFollowUps } = await ask([record, question, from]);
      const history: ChatHistoryTurn[] = [
        ...(from?.history ?? []),
        { role: "user", content: question },
        { role: "assistant", content },
      ];
      for (const suggestion of suggestedFollowUps) {
        // The conversation stays open when the developer moves on to the page of a run.
        const pages = suggestion.endsWith("this run") ? [from] : [from, { ...from, ...RUN }];
        for (const page of pages) {
          const { facts } = await ask([record, suggestion, { ...page, history }]);
          const path = `${record} | ${question} | ${JSON.stringify(page)} | ${suggestion}`;
          expect(facts, path).toMatchObject(promisedBy(suggestion));
        }
      }
    }
  });

  it("checks the verification of the run it has just shown", async () => {
    for (const row of ROWS) {
      const { facts, suggestedFollowUps } = await ask(row);
      const check = suggestedFollowUps.find((question) => question.startsWith("Check verification"));
      if (check === undefined) continue;
      const followed = await ask([row[0], check, row[2]]);
      expect(followed.facts.sessionId, title(row)).toBe(facts.sessionId);
    }
  });

  it("says that neither agent rescued the other only for the runs it has read", async () => {
    const overview = structuredClone(await RECORDS.busy.getOverview(7));
    const ask = async () =>
      (
        await planAndSynthesizeLocalChat(
          { message: "Did claude rescue cursor?" },
          { nowMs: NOW_MS, adapters: { ...RECORDS.busy, getOverview: () => overview } },
        )
      ).content;
    // Cursor has no checked run, so nothing says that it made no rescue.
    const { recentReceipts } = overview.integrity;
    expect(await ask()).toMatch(
      /^No rescue between them is recorded in the latest 2 checked runs\. .*cursor needed 1 and has none on record that it made\. /,
    );
    recentReceipts.push({ ...recentReceipts[0]!, agent: "cursor", rescuedFromAgent: null });
    expect(await ask()).toMatch(
      /^Neither rescued the other in the latest 3 checked runs\. .*cursor made 0 and needed 1\. /,
    );
    overview.integrity.sessionsEvaluated = 3;
    expect(await ask()).toMatch(/^Neither rescued the other\. /);
  });

  it("reads no overview to answer about a run, whichever project it is in", async () => {
    const getOverview = () => {
      throw new Error("an overview folds a whole period");
    };
    for (const [message, sessionId] of [
      ["Check verification on my latest run", "run-latest"],
      ["Show my latest run in atlas", "run-atlas"],
      ["What was my latest run in long-ago?", "run-long-ago"],
      ["What did my last codex run in atlas cost?", "run-atlas"],
      ["Show my latest run in foobar", "run-latest"],
    ] as const) {
      const { facts } = await planAndSynthesizeLocalChat(
        { message },
        {
          nowMs: NOW_MS,
          adapters: {
            ...RECORDS.busy,
            getOverview,
            // Its newest run is older than any period, so no overview has it.
            getProjectNames: () => [
              { repoId: "repo-seorak", project: "seorak" },
              { repoId: "repo-atlas", project: "atlas" },
              { repoId: "repo-long-ago", project: "long-ago" },
            ],
          },
        },
      );
      expect(facts, message).toMatchObject({ kind: "session", sessionId });
    }
  });

  it("calls a run verified only where seorak verify would", async () => {
    const read = (await RECORDS.busy.getVerify!("run-ready"))!;
    const askOf = async (message: string, change: Partial<typeof read>) => {
      const { content, citations, facts } = await planAndSynthesizeLocalChat(
        { message, context: { surface: "web", sessionId: "run-ready" } },
        { nowMs: NOW_MS, adapters: { ...RECORDS.busy, getVerify: () => ({ ...read, ...change }) } },
      );
      const cited = citations.find(({ signalId }) => signalId === "verification")?.value;
      return { content, cited, facts };
    };
    const hidden = { passingChecksObservable: false };
    const nothing = { receipt: { ...read.receipt, editCalls: 0, lastVerificationPassed: null } };
    for (const message of ["Verify this run", "What did this run cost?"]) {
      const clean = await askOf(message, {});
      expect(clean.content, message).toContain("Verification status is clean (ready to finish; 0 unverified edits).");
      expect(clean.facts, message).toMatchObject({ verify: "clean" });
      expect(clean.facts, message).not.toHaveProperty("notVerified");

      const hygiene = { ...read.receipt.hygiene, diffInspected: false };
      const unread = { ...read.receipt, editCalls: 1, hygiene };
      expect((await askOf(message, { receipt: unread })).content, message).toContain(
        "Verification status is clean (no check is open, but its diff was not read; 0 unverified edits).",
      );

      const unknown = await askOf(message, { readyToFinish: false, unknownChecks: ["test"] });
      expect(unknown.content, message).toContain(
        "Verification status is clean (needs attention; 0 unverified edits; last result not known: test).",
      );

      for (const [change, why] of [
        [hidden, "passing checks not observable"],
        [nothing, "no edits or check results recorded"],
      ] as const) {
        const { content, cited, facts } = await askOf(message, change);
        expect(content, message).toContain(`This run is not verified: ${why} (0 unverified edits).`);
        expect(content, message).not.toMatch(/clean|ready to finish/);
        expect(cited, message).toBe("not verified");
        expect(facts, message).toMatchObject({ verify: null, notVerified: [why] });
      }

      // The disk is low, which holds up a run that is otherwise clean.
      const heldUp = await askOf(message, { ...hidden, readyToFinish: false });
      expect(heldUp.content, message).toContain(
        "This run is not verified: passing checks not observable (needs attention; 0 unverified edits).",
      );

      const blocked = await askOf(message, {
        ...hidden,
        status: "unverified",
        readyToFinish: false,
        receipt: { ...read.receipt, status: "unverified", editCalls: 3, unverifiedEditsAfterCheck: 0, verificationRunsPassed: 0, verifiedKinds: [], lastVerificationPassed: null },
      });
      expect(blocked.content, message).toContain(
        "Verification status is unverified (needs attention; 3 edits with no passed check; not verified: passing checks not observable).",
      );
      expect(blocked.facts, message).toMatchObject({ verify: "unverified" });

      const failed = await askOf(message, {
        status: "unverified",
        readyToFinish: false,
        receipt: { ...read.receipt, status: "unverified", editCalls: 3, unverifiedEditsAfterCheck: 0, verificationRunsPassed: 0, verifiedKinds: [], lastVerificationPassed: false },
      });
      expect(failed.content, message).toContain("3 edits with no passed check, and a failed check is still open).");

      // Its own check has no known result, and its line proved that lint passed.
      const proved = await askOf(message, {
        status: "stale_verification",
        readyToFinish: false,
        receipt: { ...read.receipt, status: "stale_verification", editCalls: 3, unverifiedEditsAfterCheck: 1, verificationRunsPassed: 0, verifiedKinds: ["lint"], lastVerificationPassed: null },
      });
      expect(proved.content, message).toContain("1 edit that the last passing lint did not see");
    }
    // A plane that is not the owner's own machine has only the recorded receipt.
    const { getVerify: _, ...remote } = RECORDS.busy;
    const replay = (await remote.getReplay!("run-ready"))!;
    const { content } = await planAndSynthesizeLocalChat(
      { message: "Verify this run", context: { surface: "web", sessionId: "run-ready" } },
      { nowMs: NOW_MS, adapters: { ...remote, getReplay: () => ({ ...replay, integrity: nothing.receipt }) } },
    );
    expect(content).toContain("This run is not verified: no edits or check results recorded (0 unverified edits).");
  });

  it("names every status of the evaluated runs, so that the counts add up", async () => {
    const overview = structuredClone(await RECORDS.busy.getOverview(7));
    Object.assign(overview.integrity, {
      sessionsEvaluated: 9,
      cleanCount: 3,
      staleVerificationCount: 1,
      hygieneWarningCount: 0,
      unverifiedCount: 5,
    });
    const { content } = await planAndSynthesizeLocalChat(
      { message: "How many runs are unverified?" },
      { nowMs: NOW_MS, adapters: { ...RECORDS.busy, getOverview: () => overview } },
    );
    expect(content).toContain(
      "Verification receipts: 3 clean, 1 stale, 0 hygiene warnings, 5 unverified across 9 evaluated runs.",
    );
  });

  it("says what is missing where the record has only a part of the answer", async () => {
    const overview = await RECORDS.busy.getOverview(7);
    const askOf = async (message: string, change: (o: OverviewSnapshot) => void) => {
      const changed = structuredClone(overview);
      change(changed);
      const { content } = await planAndSynthesizeLocalChat(
        { message },
        { nowMs: NOW_MS, adapters: { ...RECORDS.busy, getOverview: () => changed } },
      );
      return content;
    };
    const archive = (o: OverviewSnapshot) => {
      for (const p of o.usage.projects) p.archived = true;
    };
    expect(await askOf("Which projects did I work on?", archive)).toMatch(
      /^Only \d+ archived projects had activity in the last 7 days\.$/,
    );
    const unmeasured = (o: OverviewSnapshot) => {
      for (const p of o.usage.projects) p.lineSurvival = null;
    };
    expect(await askOf("Which project has the best line survival?", unmeasured)).toContain(
      "None of them has a measured line survival yet. Most active: ",
    );
    const withoutCost = (partial?: UsagePartial) => (o: OverviewSnapshot) => {
      for (const day of o.usage.dailyTrends) Object.assign(day, { costUsd: null, partial });
    };
    expect(await askOf("What did I spend today?", withoutCost({ unpricedTokens: 1 }))).toMatch(
      /^No measured spend recorded today \(UTC\) yet \(some usage was unpriced\)\. The \d+k tokens recorded have no price\. /,
    );
    // Without the mark, nothing says that it is a price that they lack.
    expect(await askOf("What did I spend today?", withoutCost())).toMatch(
      /^No measured spend recorded today \(UTC\) yet\. Cost fills in /,
    );
  });

  it("calls the spend partial when a priced session also ran a model without a price", async () => {
    const overview = structuredClone(await RECORDS.busy.getOverview(7));
    delete overview.usage.cost.costPartial;
    delete overview.usage.partial;
    for (const day of overview.usage.dailyTrends) delete day.partial;
    overview.tools.byModel = overview.tools.byModel.filter((model) => model.costUsd !== null);
    const ask = async (message: string) =>
      (
        await planAndSynthesizeLocalChat(
          { message },
          { nowMs: NOW_MS, adapters: { ...RECORDS.busy, getOverview: () => overview } },
        )
      ).content;
    expect(await ask("What did I spend this week?")).not.toContain("partial");
    // A session without any price, whose models all have one: its usage names no model.
    overview.usage.cost.costPartial = true;
    expect(await ask("What did I spend this week?")).toContain("(partial: the cost of some usage was not measured)");
    expect(await ask("What did I spend today?")).toContain("The cost of some usage in the last 7 days was not measured.");
    delete overview.usage.cost.costPartial;
    overview.tools.byModel.push({ ...overview.tools.byModel[0]!, model: "no-price", tokensTotal: 900, costUsd: null });
    overview.usage.partial = { unpricedTokens: 900 };
    const today = overview.usage.dailyTrends.at(-1)!;
    const questions = ["What did I spend this week?", "Compare this week vs last week", "Give me a 7d recap"];
    for (const question of questions) {
      expect(await ask(question), question).toMatch(/\$[\d.]+[^$]*? \(partial: some model usage was unpriced\)/);
    }
    for (const question of ["What did I spend today?", "Give me a recap of today", "Compare today vs yesterday"]) {
      delete today.partial;
      expect(await ask(question), question).not.toContain("partial");
      today.partial = { unpricedTokens: 900 };
      expect(await ask(question), question).toContain("$4.25 (partial: some usage was unpriced)");
    }
    // The period lacks more than its days say, so the rest may be of this one.
    overview.usage.cost.costPartial = true;
    const rest = "The cost of some usage in the last 7 days was not measured.";
    expect(await ask("What did I spend today?")).not.toContain(rest);
    overview.usage.partial = { unpricedTokens: 901 };
    expect(await ask("What did I spend today?")).toContain(rest);
    today.costUsd = null;
    today.partial = { unreadCalls: 1 };
    for (const question of ["What did I spend today?", "Compare today vs yesterday"]) {
      expect(await ask(question), question).toMatch(/[Nn]o measured spend[^.]* \(some usage was not read\)/);
    }
  });

  it("claims nothing that the record has not measured", async () => {
    const answer = async (message: string, readings: Partial<typeof RECORDS.busy> = {}) =>
      (
        await planAndSynthesizeLocalChat(
          { message },
          { nowMs: NOW_MS, adapters: { ...RECORDS.busy, ...readings } },
        )
      ).content;

    // Whether a run looks stuck, only of runs that work.
    const [run] = (await RECORDS.light.getLive()).filter(({ awaitingInput }) => !awaitingInput);
    const working = { ...run!, status: "active" as SessionSummary["status"], project: "atlas" };
    const waiting = { ...working, sessionId: "run-waits", awaitingInput: true };
    const live = (...sessions: Array<typeof working>) => answer("Is anything running or stuck right now?", { getLive: () => sessions });
    expect(await live(waiting)).toBe(`Nothing is running right now. Waiting on you: atlas (${working.agent}).`);
    expect(await live(working)).toBe("1 session running right now. It does not look stuck.");
    expect(await live(working, { ...working, sessionId: "run-2" })).toBe("2 sessions running right now. None of them looks stuck.");
    expect(await live(working, { ...working, sessionId: "run-2", status: "stuck" })).toBe(
      `2 sessions running right now. Looking stuck: atlas (${working.agent}).`,
    );

    // Which runs were looked through for one that is not there.
    const sessions = await RECORDS.busy.getSessions({ limit: 50 });
    const claude = { ...sessions[0]!, agent: "claude-code" as const, project: "atlas" };
    const latest = (runs: Array<typeof claude>, message = "Show my last cursor run") => answer(message, { getSessions: () => runs });
    expect(await latest([claude])).toBe("The only run is not from cursor.");
    expect(await latest([claude, claude])).toBe("None of the 2 runs is from cursor.");
    expect(await latest([])).toBe("No run is recorded yet. Your next session shows up here live.");

    // Stats that no agent has of its own.
    const overview = structuredClone(await RECORDS.busy.getOverview(7));
    const codex = "codex ran 6 sessions in the last 7 days at an estimated $24.00. Edited lines: +200 / -50.";
    const agent = (message: string) => answer(message, { getOverview: () => overview });
    expect(await agent("What is the context reuse of codex?")).toBe(`${codex} Context reuse is not kept by agent.`);
    expect(await agent("Does codex get into loops?")).toBe(`${codex} Being stuck is not kept by agent.`);
    expect(await agent("How is codex doing?")).toBe(codex);

    // Runs with a commit that nothing priced.
    const { landing } = overview.performance;
    landing!.landed = { runs: 2, pricedRuns: 0, costUsd: null, medianCostUsd: null };
    expect(await agent("What do runs with a commit cost?")).toMatch(/ across all projects and agents\. No run with a commit has a price\.$/);
    landing!.landed = { runs: 0, pricedRuns: 0, costUsd: null, medianCostUsd: null };
    expect(await agent("What do runs with a commit cost?")).not.toContain("has a price");
  });

  it("says so when a question on approvals finds only other waits", async () => {
    const overview = structuredClone(await RECORDS.busy.getOverview(7));
    const waits = overview.performance.autonomy.waits!;
    const answer = async (message: string) =>
      (
        await planAndSynthesizeLocalChat(
          { message },
          { nowMs: NOW_MS, adapters: { ...RECORDS.busy, getOverview: () => overview } },
        )
      ).content;
    const question = "How long do my agents wait for approval?";
    waits.approval = { count: 0, totalMs: 0, medianMs: null, overLimit: 0, droppedCount: 0 };
    expect(await answer(question)).toMatch(/^Waited for you: 3 prompts .* No wait for approval was measured\.$/);
    waits.approval = null;
    expect(await answer(question)).toMatch(/ No session in it reports when it waits for approval\.$/);
    expect(await answer("How long do my agents wait for me?")).not.toContain("approval");
  });

  it("does not answer about the project of the talk with the numbers of all", async () => {
    const history: ChatHistoryTurn[] = [{ role: "user", content: "How is atlas doing?" }];
    for (const question of [
      "What does it cost per commit?",
      "How long did it wait for me?",
      "What did that project cost per commit?",
    ]) {
      const { facts } = await ask(["busy", question, { history }]);
      expect(facts, question).toMatchObject({ kind: "project", project: { project: "atlas" } });
    }
    // This "it" is no project.
    const { facts } = await ask(["busy", "How long does it take to get back to green?", { history }]);
    expect(facts.kind).toBe("check_recovery");
  });

  it("keeps the project of the talk when it is asked for the previous week", async () => {
    const history: ChatHistoryTurn[] = [{ role: "user", content: "What did atlas cost?" }];
    const { facts } = await ask(["busy", "And the previous week?", { history }]);
    expect(facts).toMatchObject({ kind: "project", project: { project: "atlas" } });
    const all = await ask(["busy", "And the previous week?", { history: [{ role: "user", content: "What did I spend this week?" }] }]);
    expect(all.facts.kind).toBe("period_compare");
    expect(all.content).not.toContain("There is no figure here");
    const month = await ask(["busy", "And the prior month?", { history }]);
    expect(month.content).toMatch(/^atlas logged \d+ sessions in the last 30 days .* in the prior 30 days /);
    const run = await ask(["busy", "Show my latest run of the previous week"]);
    expect(run.content).toContain('This is the newest run, and "the previous week" was not looked for.');
  });

  it("compares the spend of a project only with a cost that was measured", async () => {
    const compare = async (costUsd: number | null, costDelta: { current: number; previous: number | null }) => {
      const overview = structuredClone(await RECORDS.busy.getOverview(7));
      Object.assign(overview.usage.projects.find((p) => p.project === "atlas")!, { costUsd, costDelta });
      return (
        await planAndSynthesizeLocalChat(
          { message: "How is atlas doing compared to last week?" },
          { nowMs: NOW_MS, adapters: { ...RECORDS.busy, getOverview: () => overview } },
        )
      ).content;
    };
    expect(await compare(3, { current: 3, previous: 2 })).toContain("Its spend moved from $2.00");
    const unpriced = await compare(null, { current: 0, previous: 2 });
    expect(unpriced).toContain("Its spend was $2.00 in the prior 7 days, and this period has no price to compare with it.");
    expect(unpriced).not.toMatch(/\$0\.00|for the period before that/);
    expect(await compare(3, { current: 3, previous: 0 })).not.toContain("$0.00");
  });

  it("gives the total of the waits to a question that asks for it", async () => {
    const { content, facts } = await ask(["busy", "How long did my agents wait for approval in total this week?"]);
    expect(facts.kind).toBe("human_waits");
    expect(content).toContain(" in all");
  });

  it("says that waits, costs of a commit and ways back are not kept by agent or project", async () => {
    for (const question of [
      "How long did claude wait for approval this week?",
      "Which agent waits longest for my approval? How long do they wait for approval?",
      "What did runs with a commit cost in atlas?",
      "How long does it take to get back to green in atlas?",
    ]) {
      expect((await ask(["busy", question])).content, question).toContain("only one for all of them together.");
    }
    expect((await ask(["busy", "How is atlas doing?"])).content).not.toContain("all of them together");
    expect((await ask(["busy", "Is atlas back to green?"])).content).not.toContain("all of them together");
  });

  it("says why it gives no median below five runs", async () => {
    const overview = structuredClone(await RECORDS.busy.getOverview(7));
    const answer = async (message: string) =>
      (
        await planAndSynthesizeLocalChat(
          { message },
          { nowMs: NOW_MS, adapters: { ...RECORDS.busy, getOverview: () => overview } },
        )
      ).content;
    const cost = "What do runs with a commit cost?";
    const both = "What do runs with and without a commit cost?";
    const back = "How long does it take to get back to green?";
    expect(await answer(cost)).not.toContain("needs 5");
    expect(await answer(back)).not.toContain("needs 5");
    const { landing, verificationLoops } = overview.performance;
    landing!.landed = { runs: 2, pricedRuns: 2, costUsd: 5.1, medianCostUsd: null };
    landing!.notLanded = { runs: 3, pricedRuns: 1, costUsd: 0.002, medianCostUsd: null };
    Object.assign(verificationLoops.recovery!, { loops: 2, medianActiveMsToGreen: null, medianCallsToGreen: null, medianCostUsd: null });
    const landed = "The 2 priced runs with a commit cost an estimated $5.10 in all. A median needs 5.";
    const notLanded = "The 1 priced run without a commit cost an estimated under $0.01 in all. A median needs 5.";
    expect(await answer(cost)).toContain(landed);
    expect(await answer(cost)).not.toContain(notLanded);
    expect(await answer(both)).toContain(`${landed} ${notLanded}`);
    expect(await answer(back)).toContain("A median needs 5 failed checks that passed again.");
    expect(await answer("How many failed checks passed again?")).not.toContain("needs 5");
  });

  it("gives a cost of $0.00 to a run whose tokens cost nothing", async () => {
    const [run] = await RECORDS.busy.getSessions({ limit: 1 });
    const free = { ...run!, costUsd: 0 };
    const { content } = await planAndSynthesizeLocalChat(
      { message: "Show my latest run" },
      { nowMs: NOW_MS, adapters: { ...RECORDS.busy, getSessions: () => [free] } },
    );
    expect(content).toContain("tokens, and an estimated $0.00.");
  });

  it("does not take any other failure for a live board too long to read", async () => {
    const getLive = () => {
      throw new Error("the history could not be read");
    };
    await expect(
      planAndSynthesizeLocalChat(
        { message: "What is running right now?" },
        { nowMs: NOW_MS, adapters: { ...RECORDS.busy, getLive } },
      ),
    ).rejects.toThrow("the history could not be read");
  });

  it.each(NOT_RUN_PERFORMANCE)("does not answer with the numbers of all runs: %s", async (question) => {
    const { facts } = await ask(["busy", question]);
    expect(["landing_cost", "human_waits", "check_recovery"]).not.toContain(facts.kind);
  });

  it("does not take any other failure for a run too long to replay", async () => {
    const getReplay = () => {
      throw new Error("the history could not be read");
    };
    const answer = planAndSynthesizeLocalChat(
      { message: "Verify this run", context: { surface: "web", sessionId: "run-ready" } },
      { nowMs: NOW_MS, adapters: { ...RECORDS.busy, getReplay } },
    );
    await expect(answer).rejects.toThrow("the history could not be read");
  });
});
