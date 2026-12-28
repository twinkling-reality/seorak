import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getSignalMeta,
  type ChatContext,
  type ChatHistoryTurn,
  type SessionEvent,
  type SignalId,
} from "@seorak/types";
import { createCliChatAdapters } from "../src/cli-tools/chat.ts";
import { answerLocalChat, planAndSynthesizeLocalChat } from "../src/local-chat.ts";
import { LAYER_B_SYSTEM_PROMPT } from "../src/local-chat/llm.ts";
import { recordLocalInterventionFire } from "../src/local-intervention-store.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { shortLocalTime } from "../src/usage-counting-words.ts";
import { landingFixture, recoveryFixture, waitsFixture } from "./support/local-history-fixture.ts";
import { call, countedTwoWays, newId, oldId, snapshot, start, unreadId } from "./support/usage-events.ts";

const NOW = Date.parse("2026-08-05T12:00:00.000Z");
const ATLAS = "a".repeat(64);
const HARBOR = "b".repeat(64);
const MILLION = 1_000_000;

const at = (daysAgo: number, minute = 0): string =>
  new Date(NOW - daysAgo * 86_400_000 - 3_600_000 + minute * 60_000).toISOString();

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

const named = (sessionId: string, when: string, repoLabel: string, agent = "claude-code") =>
  start(sessionId, when, repoLabel === "atlas" ? ATLAS : HARBOR, agent, { repoLabel });

/** Claude Code in both projects, with old usage in atlas, and Codex in harbor. */
const MIXED = [
  named("atlas-1", at(1), "atlas"),
  call("atlas-1", oldId(1), at(1, 1), 9 * MILLION),
  call("atlas-1", newId(2), at(1, 2), MILLION),
  named("atlas-2", at(0), "atlas"),
  call("atlas-2", newId(3), at(0, 1), MILLION),
  named("harbor-1", at(1), "harbor"),
  call("harbor-1", newId(4), at(1, 1), MILLION),
  named("harbor-2", at(1), "harbor", "codex"),
  call("harbor-2", "codex-call", at(1, 1), 4 * MILLION),
];
/** Nothing that counts at all. */
const OLD = [
  named("old", at(0), "atlas"),
  call("old", oldId(1), at(0, 1), 9 * MILLION),
];
/** Makes the record long enough to hold a whole period before this one. */
const LONG_AGO = named("long-ago", at(20), "atlas");
/** Whole in the period, and old usage in the one before it. */
const OLD_BEFORE = [
  LONG_AGO,
  named("before", at(9), "atlas"),
  call("before", oldId(1), at(9, 1), 9 * MILLION),
  named("now", at(0), "atlas"),
  call("now", newId(2), at(0, 1), MILLION),
];
const CLEAN = [
  LONG_AGO,
  named("before", at(9), "atlas"),
  call("before", newId(1), at(9, 1), 2 * MILLION),
  named("atlas-1", at(0), "atlas"),
  call("atlas-1", newId(2), at(0, 1), 3 * MILLION),
  named("harbor-1", at(0), "harbor"),
  call("harbor-1", newId(3), at(0, 1), MILLION),
];

function recorded(events: SessionEvent[]) {
  const directory = mkdtempSync(join(tmpdir(), "seorak-usage-chat-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  return { directory, nowMs: NOW, adapters: createCliChatAdapters({ directory, nowMs: NOW }) };
}

function ask(
  events: SessionEvent[],
  message: string,
  context: Partial<ChatContext> = {},
  history: ChatHistoryTurn[] = [],
) {
  return planAndSynthesizeLocalChat(
    { message, history, context: { surface: "terminal", rangeDays: 7, ...context } },
    recorded(events),
  );
}

const leftOut = (since: string, sessions = 1): string =>
  `Some Claude Code usage up to ${shortLocalTime(since)} was counted by an older version and is left out (${sessions} session${sessions === 1 ? "" : "s"}). No later Claude Code usage is left out for this reason.`;
const LEFT_OUT_ALERTS = "because it may rest on usage that an older version counted.";
const notCompared = (since: string): string =>
  `Some Claude Code usage up to ${shortLocalTime(since)} was counted by an older version and is left out of the comparison. None of it is in this period.`;


it("gives the cost of a run whose start was never captured", async () => {
  const run = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const calls = [1, 2].map((n) => call(run, newId(n), at(0, n), MILLION));
  const { content } = await ask(calls, `What did the run ${run} cost?`);
  expect(content).toContain("2 tool calls, 2.0M tokens, and an estimated $10.00.");
});

it("answers for the one agent that is named beside a model", async () => {
  const events = [
    named("a", at(1), "harbor"), call("a", newId(1), at(1, 1), MILLION),
    named("g", at(1), "harbor", "opencode"), snapshot("g", newId(2), at(1, 2), 2 * MILLION),
  ];
  expect((await ask(events, "What did opencode spend on opus?")).content).toMatch(
    /^Usage by model of opencode over the last 7 days: claude-opus-4-\d \(est\. \$10\.00, 2\.0M tokens\)\./,
  );
  expect((await ask(events, "What did I spend on opus?")).content).toContain("est. $15.00");
  expect((await ask(events, "What did opencode spend on haiku?")).content).toMatch(
    /^No haiku usage of opencode measured in the last 7 days\./,
  );
});

describe("a chat over a history with old usage", () => {
  it.each<[string, SessionEvent[], string, string, string[]]>([
    ["cost", OLD, "What did I spend this week?", "Cost is not measured in the last 7 days.", [leftOut(at(0, 1))]],
    ["tokens", OLD, "How many tokens this week?", "Tokens and cost are not measured in the last 7 days.", [leftOut(at(0, 1))]],
    ["a day", OLD, "What did I spend today?", "Spend today (UTC) is not measured.", [`In the last 7 days: ${leftOut(at(0, 1))}`]],
    ["a recap", OLD, "Give me a 7d recap", "Over the last 7 days: 1 session (1 ended, 0 not ended), spend not measured.", [leftOut(at(0, 1))]],
    ["a recap of a day", OLD, "Recap today", "Today (UTC): 1 session started, spend not measured.", [`In the last 7 days: ${leftOut(at(0, 1))}`]],
    ["models", OLD, "Which models cost the most?", "Usage by model is not measured in the last 7 days.", [leftOut(at(0, 1))]],
    ["agents", OLD, "Which agents use the most tokens?", "Agent breakdown over the last 7 days: claude-code (1 session, cost not measured, tokens not measured).", [leftOut(at(0, 1))]],
    ["one agent", OLD, "How many tokens did claude use?", "claude-code ran 1 session in the last 7 days (tokens and cost not measured).", [leftOut(at(0, 1))]],
    ["projects", OLD, "Which projects cost the most?", "Most sessions first: atlas (1 session, cost not measured).", [leftOut(at(0, 1))]],
    ["one project", OLD, "How is atlas doing?", "atlas logged 1 session in the last 7 days (cost not measured).", [leftOut(at(0, 1))]],
    ["a day of one project", OLD, "How many tokens did atlas use today?", "atlas today (UTC): 1 session started (tokens not measured), cost not measured.", [`In the last 7 days: ${leftOut(at(0, 1))}`]],
    ["two projects", MIXED, "Compare atlas vs harbor", "atlas: 2 sessions, est. $10.00", [leftOut(at(1, 1))]],
    ["two periods", MIXED, "Compare this week vs last week", "Estimated spend over the last 7 days is $15.00. ", [leftOut(at(1, 1))]],
    ["two days", MIXED, "Compare today and yesterday", "Today (UTC): estimated spend $5.00, 1 session started.", [`In the last 7 days: ${leftOut(at(1, 1))}`]],
    ["cache reuse", OLD, "What is my context cache reuse?", "Context cache reuse is not measured.", [leftOut(at(0, 1))]],
    ["one run", OLD, "Show my latest run", "ran 1m with 1 tool call. Its tokens and cost are not measured.", [leftOut(at(0, 1))]],
  ])("says once, about %s, what it leaves out, and gives no other reason", async (_about, events, question, words, sentences) => {
    const { content, facts } = await ask(events, question);
    expect(content).toContain(words);
    expect(content.endsWith(` ${sentences.join(" ")}`)).toBe(true);
    expect(content.split("was counted by an older version")).toHaveLength(sentences.length + 1);
    expect(content).not.toMatch(/unpriced|no price|no measured|baseline|fills in|\byet\b/i);
    expect(facts.usageCountedSince).toMatchObject([{ agent: "claude-code", sessions: 1 }]);
  });

  it("counts the sessions of both projects that it compares", async () => {
    const history = [
      ...MIXED,
      named("harbor-3", at(0), "harbor"),
      call("harbor-3", oldId(8), at(0, 5), MILLION),
    ];
    const { content } = await ask(history, "Compare atlas vs harbor");
    expect(content.endsWith(` ${leftOut(at(0, 5), 2)}`)).toBe(true);
  });

  it.each([
    ["What did I spend this week?", "is $5.00 across 1 priced session. "],
    ["Compare this week vs last week", "Estimated spend over the last 7 days is $5.00. "],
    ["Did atlas cost more than last week?", "atlas logged 1 session in the last 7 days at an estimated $5.00."],
  ])("says why nothing stands beside a complete period: %s", async (question, words) => {
    const { content } = await ask(OLD_BEFORE, question);
    expect(content).toContain(words);
    expect(content.endsWith(` ${notCompared(at(9, 1))}`)).toBe(true);
    expect(content).not.toMatch(/baseline|record begins/);
  });

  it.each([
    "Compare this week vs last week",
    "Did I spend more than usual this week?",
    "Did atlas cost more than last week?",
  ])("gives one reason when the record is too short to compare with anyway: %s", async (question) => {
    const { content, facts } = await ask(OLD_BEFORE.slice(1), question);
    expect(content).toContain("The record begins on 2026-07-27, so there is no whole prior period of 7 days");
    expect(content).not.toMatch(/older version|baseline/);
    expect(facts).not.toHaveProperty("usageCountedSince");
  });

  it("says both that the record is short and that usage of the period is missing", async () => {
    const { content } = await ask(MIXED, "Compare this week vs last week");
    expect(content).toContain("Estimated spend over the last 7 days is $15.00. ");
    expect(content).toContain("The record begins on 2026-08-04, so there is no whole prior period of 7 days");
    expect(content.endsWith(leftOut(at(1, 1)))).toBe(true);
  });

  it.each(["Give me a 7d recap", "Which agents cost the most?", "How is atlas doing?", "What did I spend today?"])(
    "says nothing about a comparison that the answer does not make: %s",
    async (question) => {
      const { content, facts } = await ask(OLD_BEFORE, question);
      expect(content).not.toMatch(/older version/);
      expect(facts).not.toHaveProperty("usageCountedSince");
    },
  );

  it("says nothing about a day after the last old usage, nor about the parts that have none", async () => {
    for (const question of [
      "What did I spend today?",
      "How is harbor doing?",
      "How much did codex cost?",
      "Show my latest run",
    ]) {
      const { content, facts } = await ask(MIXED, question);
      expect(content).not.toMatch(/older version/);
      expect(facts).not.toHaveProperty("usageCountedSince");
    }
  });

  it("blames no price for a call whose usage could not be read", async () => {
    const unread = call("atlas-1", unreadId(9), at(0, 2), 0, { models: undefined });
    const week = await ask([...CLEAN, unread], "What did I spend this week?");
    expect(week.content).toContain("(partial: some usage was not read)");
    const today = await ask([...CLEAN, unread], "What did I spend today?");
    expect(today.content).toContain("(partial: some usage was not read)");
    expect(`${week.content} ${today.content}`).not.toContain("unpriced");
  });

  it("still says that a model has no price, when that is so", async () => {
    const unpriced = call("atlas-2", newId(9), at(0, 2), MILLION);
    const { content } = await ask(
      [
        ...MIXED,
        { ...unpriced, models: [{ ...unpriced.models![0]!, model: "nobody-prices-this" }] },
      ],
      "What did I spend this week?",
    );
    expect(content).toContain("(partial: some model usage was unpriced)");
    expect(content).toContain(leftOut(at(1, 1)));

    const alone = await ask(
      [...OLD, { ...unpriced, sessionId: OLD[0]!.sessionId, models: [{ ...unpriced.models![0]!, model: "nobody-prices-this" }] }],
      "What did I spend this week?",
    );
    expect(alone.content).toMatch(
      /^Cost is not measured in the last 7 days\. The model usage that counts has no price\. Some /,
    );
  });
});

describe("the performance of runs, for which a cost is only one of the figures", () => {
  const RUNS = [...landingFixture(), ...recoveryFixture(), ...waitsFixture()];
  const LANDING = "What did runs that landed a commit cost?";
  const RECOVERY = "How long does it take to get back to green?";
  const WAITS = "How long do my agents wait for approval?";
  // The fixture ends some days before the time of this file, and the period holds it.
  const about = (old: "none" | "some" | "all", question: string) =>
    ask(countedTwoWays(RUNS, old), question);

  it("gives the costs when every run has one", async () => {
    expect((await about("none", LANDING)).content).toMatch(/Estimated median cost of a run: \$/);
    expect((await about("none", RECOVERY)).content).toMatch(/Median way back: .*, .*, (?:under )?\$/);
  });

  it.each(["some", "all"] as const)("gives no cost, and says what is missing, with %s usage old", async (old) => {
    const landing = await about(old, LANDING);
    expect(landing.content).toMatch(/A commit landed during 5 of 10 runs/);
    expect(landing.content).toContain(" The median cost of a run is not measured.");
    const recovery = await about(old, RECOVERY);
    expect(recovery.content).toMatch(/Median way back: \d+\w+ of work, [\d.]+ calls?\./);
    for (const { content, facts } of [landing, recovery]) {
      expect(content).toMatch(/older version and is left out \(\d+ sessions\)\. No later Claude Code usage is left out for this reason\.$/);
      expect(content).not.toMatch(/\$|unpriced|no price/);
      expect(facts).toHaveProperty("usageCountedSince");
    }
  });

  it("names the floor as the reason for the cost of a few runs, when nothing was left out", async () => {
    const few = new Set(landingFixture().map(({ sessionId }) => sessionId).slice(0, 9));
    const { content } = await ask(
      countedTwoWays(landingFixture().filter(({ sessionId }) => few.has(sessionId)), "none"),
      LANDING,
    );
    expect(content).toMatch(/^A commit landed during [1-4] of [1-9] runs?/);
    expect(content).toMatch(/A median needs \d+\.$/);
    expect(content).not.toMatch(/not measured/);
  });

  it("blames no price when the usage of all the runs without a commit was left out", async () => {
    const events = landingFixture();
    const landed = new Set(
      events.flatMap((event) =>
        event.kind === "session.delta" && (event.commitsLanded ?? 0) > 0 ? [event.sessionId] : [],
      ),
    );
    // The cost of a subagent belongs to the run that started it.
    for (const event of events) {
      if (event.kind === "session.start" && landed.has(event.parentSessionId ?? "")) landed.add(event.sessionId);
    }
    const { content } = await ask(
      [
        ...countedTwoWays(events.filter(({ sessionId }) => landed.has(sessionId)), "none"),
        ...countedTwoWays(events.filter(({ sessionId }) => !landed.has(sessionId)), "all"),
      ],
      "What did runs without a commit cost?",
    );
    expect(content).toMatch(/Estimated median cost of a run: \$[\d.]+ with one\./);
    expect(content).toContain("The cost of a run without a commit is not measured. Some Claude Code usage");
    expect(content).not.toMatch(/price/);
  });

  it("says nothing about usage where the answer has none", async () => {
    const waits = await about("all", WAITS);
    expect(waits.content).toMatch(/Waited for you: 7 approvals/);
    // Its old usage is in a session that has neither a commit nor a failed check.
    const elsewhere = [...countedTwoWays(RUNS, "none"), ...OLD];
    for (const { content, facts } of [
      waits,
      await ask(elsewhere, LANDING),
      await ask(elsewhere, RECOVERY),
    ]) {
      expect(content).not.toMatch(/older version|not measured/);
      expect(facts).not.toHaveProperty("usageCountedSince");
    }
  });
});

describe("a question on \"this project\"", () => {
  const NOT_KNOWN = "Which project this page is about is not known here.";
  const EVERY = `${NOT_KNOWN} This covers every project.`;

  it("says that it covers every project when nothing says which one the page is about", async () => {
    // The hosted chat says this in the same words, in packages/worker/test/chat-project-names.test.ts.
    for (const question of [
      "What did this project cost today?",
      "What did this project cost this week?",
      "How is this project doing?",
      "How many sessions did this repo have over 30d?",
      "What did this repository cost?",
      "What did this codebase cost?",
      "Which agent works best in this project?",
      "What is running in this project?",
      "Any alerts in this project?",
    ]) {
      expect((await ask(CLEAN, question)).content, question).toContain(` ${EVERY}`);
    }
  });

  it("says nothing of the kind when the page or the talk names the project", async () => {
    const ofPage = await ask(CLEAN, "What did this project cost today?", { repoId: HARBOR });
    expect(ofPage.content).toContain("harbor");
    expect(ofPage.content).not.toContain(NOT_KNOWN);
    expect((await ask(CLEAN, "What did this repository cost?", { repoId: HARBOR })).content).toMatch(/^harbor logged/);
    const inTalk = await ask(CLEAN, "What did this project cost this week?", {}, [
      { role: "user", content: "How did harbor do?" },
    ]);
    expect(inTalk.content).toContain("harbor");
    expect(inTalk.content).not.toContain(NOT_KNOWN);
    expect((await ask(CLEAN, "What did I spend today?")).content).not.toContain(NOT_KNOWN);
  });

  it("does not say that one run, or a thing without projects, covers them all", async () => {
    const run = await ask(CLEAN, "Show my last run in this project");
    expect(run.content).toContain(NOT_KNOWN);
    expect(run.content).not.toContain("This covers every project.");
    expect((await ask(CLEAN, "Can you stop my agent in this project?")).content).not.toContain(NOT_KNOWN);
    // The Developer Model is read for the id of the page, also when that has no runs.
    const model = await ask(CLEAN, "When do I work best in this project?", { repoId: "f".repeat(64) });
    expect(model.content).toContain("in this project");
    expect(model.content).not.toContain("This covers every project.");
  });
});

it("says that it covers every agent or every model where 'it' was one of them", async () => {
  const askAfter = async (before: readonly string[], message: string) =>
    (await ask(CLEAN, message, {}, before.map((content) => ({ role: "user" as const, content })))).content;
  // The hosted chat says this in the same words, in packages/worker/test/chat-project-names.test.ts.
  for (const [before, message, every] of [
    [["What did codex cost this week?"], "What did it cost in the last 30 days?", "agent"],
    [["What did codex cost this week?"], "What did it cost yesterday?", "agent"],
    [["What did codex cost this week?"], "How many sessions did it run?", "agent"],
    [["What did codex cost?", "And yesterday?"], "How much did it cost this week?", "agent"],
    [["What did codex cost?", "Did it ship?"], "How many sessions did it run?", "agent"],
    [["What did codex cost in atlas?"], "What did it cost in the last 30 days?", "agent"],
    [["What did codex cost?"], "Which models did it use?", "agent"],
    [["What did opus cost?"], "How many sessions did it run?", "model"],
  ] as const) {
    expect(await askAfter(before, message), message).toMatch(new RegExp(` This covers every ${every}\\.`));
  }
  for (const [before, message] of [
    [["What did codex cost?", "What did atlas cost?"], "What did it cost this month?"],
    [["What did codex cost?"], "Did atlas ship, and what did it cost?"],
    [["What did codex cost?"], "Which model is the cheapest, and what did it cost?"],
    [["What did codex cost?"], "What did I spend this week?"],
    [["What did I spend this week?"], "Is it more than last week?"],
    [["What did codex cost?"], "What did it cost with codex this month?"],
    [["Is codex running?"], "Kill it"],
  ] as const) {
    expect(await askAfter(before, message), message).not.toMatch(/covers every (?:agent|model)/);
  }
});

describe("a ranking by cost or tokens", () => {
  it("gives way to the order of the sessions when several agents did the work", async () => {
    const cost = await ask(MIXED, "What did I spend this week?");
    expect(cost.content).toContain(
      "By project, most sessions first: atlas (2 sessions, est. $10.00), harbor (2 sessions, est. $5.00).",
    );
    expect(cost.content).not.toMatch(/%|Largest/);
    expect(cost.citations.map(({ label }) => label)).not.toContain("atlas");
    expect(cost.facts).not.toHaveProperty("topProject");

    // Codex used the most, and Claude Code ran the most.
    expect((await ask(MIXED, "Which agents use the most tokens?")).content).toMatch(
      /^Agent breakdown over the last 7 days, most sessions first: claude-code \(.*\), codex \(/,
    );
    // Harbor used the most, and does not come first for it.
    expect((await ask(MIXED, "Which projects use the most tokens?")).content).toContain(
      "Most sessions first: atlas (",
    );
  });

  it("stands for the models by their calls when several agents used them", async () => {
    const other = (id: string, daysAgo: number, minute: number, tokens: number) => {
      const event = call("g", id, at(daysAgo, minute), tokens);
      return { ...event, models: [{ ...event.models![0]!, model: "claude-haiku-4-5" }] };
    };
    const { content } = await ask(
      [
        ...MIXED.slice(0, 5),
        named("g", at(1), "harbor", "cline"),
        other("ext-1", 1, 1, 90 * MILLION),
      ],
      "Which models cost the most?",
    );
    expect(content).toMatch(
      /^Usage by model over the last 7 days, most calls first: claude-opus-4-5 \(.*\), claude-haiku-4-5 \(/,
    );
  });

  it("gives way too when one agent did all of it, because one project can miss far more", async () => {
    const history = [
      named("atlas-old", at(1), "atlas"),
      call("atlas-old", oldId(1), at(1, 1), 90 * MILLION),
      call("atlas-old", newId(2), at(1, 2), MILLION / 10),
      named("harbor-new", at(0), "harbor"),
      call("harbor-new", newId(3), at(0, 1), MILLION),
    ];
    const cost = (await ask(history, "What did I spend this week?")).content;
    expect(cost).toContain("By project, most sessions first: ");
    expect(cost).not.toMatch(/%|Largest/);
    expect(cost.endsWith(leftOut(at(1, 1)))).toBe(true);
    expect((await ask(history, "Which projects cost the most?")).content).not.toContain("Highest spend");
  });

  it("holds for the one project there is", async () => {
    const { content } = await ask(
      [
        named("atlas-old", at(1), "atlas"),
        call("atlas-old", oldId(1), at(1, 1), MILLION),
        named("atlas-new", at(0), "atlas"),
        call("atlas-new", newId(2), at(0, 1), MILLION),
      ],
      "What did I spend this week?",
    );
    expect(content).toContain("Largest project share: atlas at $5.00 (100%).");
  });
});

it("answers in the same words as before when nothing old is stored", async () => {
  const answers = [];
  for (const question of [
    "What did I spend this week?",
    "What did I spend yesterday?",
    "Compare this week vs last week",
    "Which projects cost the most?",
  ]) {
    const { content, facts } = await ask(CLEAN, question);
    expect(facts).not.toHaveProperty("usageCountedSince");
    answers.push(content);
  }
  expect(answers).toEqual([
    "Estimated spend over the last 7 days is $20.00 across 2 priced sessions. That is derived from token counts at list prices, not a bill. That is up from $10.00 in the prior 7 days. Largest project share: atlas at $15.00 (75%).",
    "No measured spend recorded yesterday (UTC). Cost fills in once priced sessions report token usage.",
    "Estimated spend over the last 7 days is $20.00, compared to $10.00 in the prior 7 days (+100%). Sessions moved from 1 to 2.",
    "You worked across 2 repos in the last 7 days. Highest spend: atlas (1 session, est. $15.00), harbor (1 session, est. $5.00).",
  ]);
});

it("gives no rise or fall when one of the two periods is a part", async () => {
  const { models: _, ...unread } = call("before", unreadId(9), at(9, 2), 0);
  const part = "$10.00 (partial: some usage was not read) in the prior 7 days.";
  const answer = async (events: SessionEvent[], question: string) => (await ask(events, question)).content;
  const before = [...CLEAN, unread as SessionEvent];
  expect(await answer(before, "What did I spend this week?")).toContain(`That compares with ${part}`);
  expect(await answer(before, "Compare this week vs last week")).toContain(`is $20.00, compared to ${part}`);
  expect(await answer(before, "How is atlas doing compared to last week?")).toContain(
    "In the prior 7 days its spend was $10.00 (partial: some usage was not read).",
  );
  const now = [...CLEAN, { ...unread, sessionId: "atlas-1", at: at(0, 2) } as SessionEvent];
  expect(await answer(now, "Compare this week vs last week")).toContain("compared to $10.00 in the prior 7 days. ");
  expect(await answer(now, "What did I spend this week?")).toContain("That compares with $10.00 in the prior 7 days.");
});

it("gives a language model the note of the project that the answer is about", async () => {
  const sent: string[] = [];
  const record = recorded([
    ...MIXED,
    named("harbor-3", at(0), "harbor"),
    call("harbor-3", oldId(8), at(0, 5), MILLION),
  ]);
  await answerLocalChat(
    { message: "How is atlas doing?", context: { surface: "terminal", rangeDays: 7 } },
    {
      ...record,
      configOverride: {
        provider: "ollama",
        endpoint: "http://model.invalid",
        model: "any",
        apiKey: null,
      },
      adapters: {
        ...record.adapters,
        fetchImpl: async (_url, init) => {
          sent.push(String(init?.body));
          return new Response(JSON.stringify({ message: { content: "ok" } }));
        },
      },
    },
  );
  const [system, asked] = JSON.parse(sent[0]!).messages as Array<{ content: string }>;
  expect(system!.content).toContain("usageCountedSince");
  const { deterministicAnswer, facts } = JSON.parse(asked!.content.split("(JSON):\n")[1]!);
  const usageCountedSince = [{ agent: "claude-code", since: at(1, 1), sessions: 1 }];
  expect(facts).toMatchObject({ usageCountedSince, project: { usageCountedSince } });
  expect(deterministicAnswer).toContain(leftOut(at(1, 1)));
  expect(asked!.content).not.toContain(at(0, 5));
});

describe("the alerts that rested on usage which no longer counts", () => {
  const fired = (events: SessionEvent[], fires: Array<[kind: string, sessionId: string, body?: string]>) => {
    const options = recorded(events);
    fires.forEach(([kind, sessionId, body = "A body."], index) => {
      const fire = {
        kind,
        sessionId,
        project: "atlas",
        repoId: ATLAS,
        triggeredAt: at(0, 30 + index),
        signalLabel: getSignalMeta(kind as SignalId).label,
        body,
        deepLink: "seorak://home",
        interruptionLevel: "active",
      };
      recordLocalInterventionFire(fire, JSON.stringify(fire), `fire-${index}`, false, options);
    });
    return async (message: string, timeZone?: string) =>
      (
        await planAndSynthesizeLocalChat(
          { message, history: [], context: { surface: "terminal", rangeDays: 7, ...(timeZone ? { timeZone } : {}) } },
          options,
        )
      ).content;
  };

  it("are named when no other alert fired", async () => {
    const asks = fired(OLD, [["cost_spike", "old"]]);
    expect(await asks("What alerts fired today?")).toBe(
      `Seorak lists no watch fires in the last 24 hours. 1 alert is left out, ${LEFT_OUT_ALERTS}`,
    );
    // Another kind has none that is left out.
    expect(await asks("Any stuck loop alerts?")).toBe(
      "Seorak has not recorded any Stuck loop watch fires in the last 24 hours.",
    );
  });

  it("says when a text about today was written, in the zone of the question", async () => {
    const asks = fired([named("s", at(0), "atlas")], [["daily_cost_cap", "s", "Today's estimated spend hit $25.00."]]);
    expect(await asks("Any alerts today?")).toBe(
      "1 watch fire in the last 24 hours. Latest: Daily cost cap on atlas, Aug 5, 2026, 11:30 UTC (Today's estimated spend hit $25.00).",
    );
    expect(await asks("Any alerts today?", "Pacific/Kiritimati")).toContain(
      "on atlas, Aug 6, 2026, 01:30 Pacific/Kiritimati (Today's",
    );
  });

  it("are named beside the ones that stand", async () => {
    const asks = fired(OLD, [["cost_spike", "old"], ["token_budget", "old"], ["stuck_loop", "old"]]);
    expect(await asks("What alerts fired today?")).toBe(
      "1 watch fire in the last 24 hours. Latest: Stuck loop on atlas (A body). 2 alerts are left out, because they may rest on usage that an older version counted.",
    );
  });
});

it("says that usage is left out only of the day it was on, and only for its agent", async () => {
  const COUNTED = "was counted by an older version";
  const today = [named("old", at(0), "atlas"), call("old", oldId(1), at(0, 1), MILLION)];
  const whole = [named("codex", at(1), "atlas", "codex"), snapshot("codex", "total", at(1, 1), 2 * MILLION)];
  const silent = [named("silent", at(1), "atlas"), call("silent", newId(5), at(1, 1), 0, { models: undefined })];
  for (const question of ["What did I spend yesterday?", "Give me a recap of yesterday", "What did atlas cost yesterday?"]) {
    const { content } = await ask([...today, ...whole], question);
    expect(content, question).toContain("$10.00");
    expect(content, question).not.toContain(COUNTED);
    expect((await ask([...today, ...silent], question)).content, question).toMatch(/no measured/i);
    expect((await ask(today, question.replace("yesterday", "today"))).content, question).toContain(COUNTED);
  }
  // Codex has old usage too, but on the day before.
  const both = [...today, named("codex-old", at(1), "atlas", "codex"), call("codex-old", oldId(2), at(1, 1), MILLION)];
  const { content } = await ask(both, "What did I spend today?");
  expect(content).toContain("Some Claude Code usage up to");
  expect(content).not.toContain("Some Codex usage up to");
});

it("ranks and shares out no cost that a call without a reading can change", async () => {
  const unread = (sessionId: string) => call(sessionId, unreadId(9), at(0, 9), 0, { models: undefined });
  // Harbor costs less, as far as is known.
  const both = [
    named("a", at(0), "atlas"),
    call("a", newId(1), at(0, 1), 6 * MILLION),
    named("h", at(0), "harbor", "codex"),
    snapshot("h", "total", at(0, 1), MILLION),
    named("h2", at(0), "harbor", "codex"),
    snapshot("h2", "total-2", at(0, 2), MILLION),
  ];
  const say = async (sessionId: string | null, question: string) =>
    (await ask(sessionId === null ? both : [...both, unread(sessionId)], question)).content;
  expect(await say(null, "Which projects cost the most?")).toContain("Highest spend: atlas");
  expect(await say(null, "What did I spend this week?")).toContain("Largest project share: atlas at $30.00 (75%).");
  // What atlas lacks can only put it further ahead, but the share is not known.
  expect(await say("a", "Which projects cost the most?")).toContain("Highest spend: atlas");
  expect(await say("a", "Which agent cost the most?")).toMatch(/7 days: claude-code/);
  expect(await say("h", "Which projects cost the most?")).toContain("Most sessions first: harbor");
  expect(await say("h", "Which projects used the most tokens?")).toContain("Most sessions first: harbor");
  expect(await say("h", "Which agent cost the most?")).toContain(", most sessions first: codex");
  for (const sessionId of ["a", "h"]) {
    const spend = await say(sessionId, "What did I spend this week?");
    expect(spend).toContain("By project, most sessions first: harbor");
    expect(spend).not.toContain("%");
  }
});

it("keeps a project whose name holds a word for a period, when it asks again", async () => {
  for (const name of ["today-app", "my-weekly", "yesterday.js"]) {
    const events = [
      start("s", at(1), ATLAS, "claude-code", { repoLabel: name }),
      call("s", newId(1), at(1, 1), MILLION),
      named("h", at(1), "harbor"),
      call("h", newId(2), at(1, 1), MILLION),
    ];
    const history: ChatHistoryTurn[] = [{ role: "user", content: `What did ${name} cost?` }];
    expect((await ask(events, "And yesterday?", {}, history)).content).toBe(
      `${name} yesterday (UTC): 1 session started, estimated spend $5.00.`,
    );
  }
});

it("says of a day that its sessions are not ranked", async () => {
  expect((await ask(CLEAN, "What was my most expensive session today?")).content).toMatch(
    / This is the total, and does not rank the sessions in it\.$/,
  );
  expect((await ask(CLEAN, "What did I spend today?")).content).not.toContain("rank");
});

// The hosted chat is asked the same in chat-time-zone.test.ts of the worker.
it("says of a project that its sessions are not ranked", async () => {
  const note = " This is the total, and does not rank the runs in it.";
  for (const question of ["What were the priciest runs in atlas this month?", "What was the most expensive run in atlas today?"]) {
    expect((await ask(CLEAN, question)).content, question).toMatch(new RegExp(`^atlas .*\\$\\d+\\.00.*${note}$`));
  }
  for (const question of ["What did atlas cost this month?", "Did atlas or harbor have the most runs?"]) {
    expect((await ask(CLEAN, question)).content, question).not.toContain("does not rank");
  }
  expect((await ask(CLEAN, "What was the priciest run in atlas yesterday?")).content).toBe("Nothing is recorded for atlas yesterday (UTC).");
  expect((await ask(CLEAN, "Which day had the most sessions in atlas?")).content).toContain("does not rank the days in it.");
});

it("answers in the zone that the question names", async () => {
  // Noon in UTC is five in the morning in Los Angeles, and this was the evening before.
  const events = [named("s", "2026-08-05T02:00:00.000Z", "atlas"), call("s", newId(1), "2026-08-05T02:01:00.000Z", MILLION)];
  const inLosAngeles = { timeZone: "America/Los_Angeles" };
  expect((await ask(events, "What did I spend yesterday?", inLosAngeles)).content).toContain("yesterday (America/Los_Angeles) is $5.00");
  const { content } = await ask(events, "What did I spend today in UTC?", inLosAngeles);
  expect(content).toMatch(/^Estimated spend today \(UTC\) is \$5\.00 /);
  for (const offset of ["UTC+9", "UTC +9"]) {
    expect((await ask(events, `What did I spend yesterday in ${offset}?`, inLosAngeles)).content).toContain("yesterday (America/Los_Angeles)");
  }
  expect(content).not.toContain("is called");
});

it("says that another run of the day went on past it", async () => {
  const yesterday = (sessionId: string, repo: string, hour: string, until: string) => [
    named(sessionId, `2026-08-04T${hour}:00:00.000Z`, repo),
    call(sessionId, newId(sessionId.length), until, MILLION),
  ];
  const atlas = yesterday("a", "atlas", "10", "2026-08-04T20:00:00.000Z");
  const question = "What happened in my last session yesterday?";
  const past = await ask([...atlas, ...yesterday("hh", "harbor", "22", "2026-08-05T01:05:00.000Z")], question);
  expect(past.content).toContain("Session in atlas");
  expect(past.content).toContain(" It was last active yesterday (UTC). Another run began that day and went on past it.");
  const within = await ask([...atlas, ...yesterday("hh", "harbor", "22", "2026-08-04T23:05:00.000Z")], question);
  expect(within.content).toContain("Session in harbor");
  expect(within.content).not.toContain("Another run");
});

// The hosted chat is asked the same three lists in chat-time-zone.test.ts of the worker.
const NO_FIGURE_FOR = [
  "on Monday", "since Monday", "last night", "in the last 24 hours", "in the last hour", "last weekend", "on August 4",
  "on Aug 4", "4 Aug", "on 2026-08-04", "on the 4th of August", "since midnight",
  "last week", "last month", "last quarter", "in the last fortnight",
  "over the last few days", "in the past couple of days", "in the last couple of weeks", "in the last ten days",
  "this morning", "this afternoon", "this evening", "tonight", "since this morning", "on the 6th", "in Aug",
  "on 12/6", "since the 6th", "since 12/6/2026", "in the past 30 minutes", "in the last minute", "since noon", "since 9am",
  "since 9:30", "since noon today", "overnight", "in Q3", "in Q3 2026", "since the start of the month",
  "since the beginning of this month", "since the start of the quarter", "month to date", "two nights ago", "a few nights ago",
  "ten days ago", "in the last couple of hours", "in the last half hour",
];
/** Read as the last 7, 30 and 90 days, which the answer names. */
const READ_AS_DAYS = ["this week", "this month", "this quarter", "in the last week", "over the last month", "in the last 7 days"];
/** No project here has these names, and none of them is a period. */
const NAMES_LIKE_PERIODS = ["today-app", "yesterday.app", "q3-report", "this-week", "last-month-report", "overnight-jobs", "noon.js", "30-day-report"];
/** Times that are names of projects as often. The hosted chat is asked about the same ones. */
const TIMES_AS_NAMES = ["noon", "midnight", "overnight", "jan", "sept", "q3"];

it.each(NO_FIGURE_FOR)("says that it has no figure for %s", async (when) => {
  const { content } = await ask(CLEAN, `What did I spend ${when}?`);
  expect(content).toMatch(/ There is no figure here for [^.]+, so this covers [^.]+\.$/);
  expect(content).not.toContain("is called");
});

it.each(READ_AS_DAYS)("names the days that it reads %s as", async (when) => {
  const { content } = await ask(CLEAN, `What did I spend ${when}?`);
  expect(content).toMatch(/ the last (?:7|30|90) days /);
  expect(content).not.toContain("There is no figure here for");
});

it.each(NAMES_LIKE_PERIODS)("does not take the name %s for a period", async (name) => {
  const { content } = await ask(CLEAN, `What did I spend in ${name}?`);
  expect(content).toContain("the last 7 days");
  expect(content).not.toContain("There is no figure here for");
});

it("tells a project called noon from the time of the day", async () => {
  const events = [named("s", at(0), "atlas"), call("s", newId(1), at(0, 1), MILLION)].map((event) =>
    event.kind === "session.start" ? { ...event, repoLabel: "noon" } : event,
  );
  expect((await ask(events, "What did noon cost?")).content).toMatch(/^noon logged 1 session [^.]*\$5\.00\.$/);
  expect((await ask(events, "What did I spend since noon?")).content).toMatch(
    /^Estimated spend .* There is no figure here for "since noon", so this covers the last 7 days\.$/,
  );
});

it.each(TIMES_AS_NAMES)("finds a project called %s wherever its name stands, and says when there is none", async (name) => {
  const events = [
    named("s", at(0), "atlas"), call("s", newId(1), at(0, 1), MILLION),
    named("t", at(0, 2), "harbor"), call("t", newId(2), at(0, 3), 3 * MILLION),
  ].map((event) => (event.kind === "session.start" && event.sessionId === "s" ? { ...event, repoLabel: name } : event));
  for (const question of [`What does ${name} cost?`, `How much has ${name} cost this week?`, `${name} spend`, `What about ${name}?`, `What did my last ${name} session cost?`]) {
    const { content } = await ask(events, question);
    expect(content, question).toMatch(new RegExp(`^(?:${name} logged|Session in ${name}) .*\\$5\\.00`));
    expect(content, question).not.toContain("There is no figure here for");
  }
  expect((await ask(events, `Compare harbor and ${name}`)).content).toMatch(new RegExp(`harbor: .*; ${name}: `));
  expect((await ask(CLEAN, `What did ${name} cost?`)).content).toContain(`is called "${name}".`);
  expect((await ask(events, `What did I spend since ${name}?`)).content).toMatch(/^Estimated spend /);
  expect((await ask(events, `What did I spend in ${name}-api?`)).content).toContain(`is called "${name}-api".`);
});

it("counts the runs of a project whose name is a time, and names the other one that is not there", async () => {
  const events = [
    named("s", at(0), "atlas"), call("s", newId(1), at(0, 1), MILLION),
    named("t", at(0, 2), "harbor"), call("t", newId(2), at(0, 3), 3 * MILLION),
  ].map((event) => (event.kind === "session.start" ? { ...event, repoLabel: event.sessionId === "s" ? "noon" : "jan" } : event));
  const about = async (question: string) => (await ask(events, question)).content;
  expect(await about("What did my last 5 noon runs cost?")).toMatch(/^noon logged .*\$5\.00/);
  expect(await about("What did 2 jan sessions cost?")).toMatch(/^jan logged .*\$15\.00/);
  for (const [question, name] of [["Compare noon and midnight", "midnight"], ["Compare jan and feb", "feb"]] as const) {
    expect(await about(question), question).toContain(`is called "${name}".`);
  }
  for (const question of ["What was the cost of noon?", "How many sessions in midnight?", "What is the cost of jan?"]) {
    expect((await ask(CLEAN, question)).content, question).toMatch(/is called "(?:noon|midnight|jan)"\./);
  }
  expect((await ask(CLEAN, "What did I spend in jan?")).content).not.toContain("is called");
});

it("answers a part of a day for the day of the page", async () => {
  const ofPage = (await ask(CLEAN, "What did I spend since noon?", { timeZone: "UTC", rangeDays: 1 })).content;
  expect(ofPage).toMatch(/^Estimated spend today \(UTC\) .*"since noon", so this covers today \(UTC\)\.$/);
});

it("says that it has no figure for the hours before, at or after a time of the day", async () => {
  for (const part of ["before noon", "around midnight", "after 10:30"]) {
    const { content } = await ask(CLEAN, `What did I spend today ${part}?`, { timeZone: "UTC" });
    expect(content, part).toContain(`There is no figure here for "${part}", so this covers today (UTC).`);
  }
});

it("names both days when a part of them is asked for", async () => {
  const both = (await ask(CLEAN, "What did I spend yesterday and today since 9am?", { timeZone: "UTC" })).content;
  expect(both).toContain('There is no figure here for "since 9am", so this covers today (UTC) and yesterday (UTC).');
});

it.each(["this morning", "tonight", "last night"])("says that it leaves out %s beside yesterday", async (part) => {
  const { content } = await ask(MIXED, `What did I spend yesterday and ${part}?`, { timeZone: "UTC" });
  expect(content).toMatch(/^Estimated spend yesterday \(UTC\) /);
  expect(content).toContain(` There is no figure here for ${part}, so this covers yesterday (UTC).`);
});

it("orders the agents by cost for the costliest one, and names a cost beyond the first four that is partial", async () => {
  const events = ["codex", "gemini-cli", "opencode", "antigravity"].flatMap((agent, index) => [
    named(agent, at(0), "atlas", agent),
    snapshot(agent, `${agent}-total`, at(0, 1), (index + 2) * MILLION),
  ]);
  const cheap = call("cheap", newId(1), at(0, 1), MILLION);
  const partly = [named("cheap", at(0), "atlas"), cheap, { ...cheap, eventId: newId(2), models: [{ ...cheap.models![0]!, model: "nobody-prices-this" }] }];
  for (const question of ["Which agent was the costliest?", "Which agent burned the most money?"]) {
    const { content } = await ask([...events, ...partly], question);
    expect(content, question).toMatch(/^[^:]*: antigravity \(.*, and 1 more\. The cost of claude-code is partial: /);
  }
});

it("says why the week that is compared has no cost", async () => {
  const unpriced = call("now", newId(2), at(0, 1), MILLION);
  const events = [
    LONG_AGO,
    named("before", at(9), "atlas"), call("before", newId(1), at(9, 1), MILLION),
    named("now", at(0), "atlas"), { ...unpriced, models: [{ ...unpriced.models![0]!, model: "nobody-prices-this" }] },
  ];
  expect((await ask(events, "How does this week compare to last week?")).content).toMatch(
    /No measured cost in the last 7 days \(some (?:model )?usage was unpriced\)\./,
  );
});

it("ranks the projects by cost for the costliest one", async () => {
  for (const question of ["Which project is the costliest?", "Which project is the priciest?"]) {
    expect((await ask(CLEAN, question)).content, question).toContain("Highest spend: atlas");
  }
});

it("does not say beside the spend of the period before that there is no figure for it", async () => {
  const alone = "There is no figure here for last week alone, so this covers the last 7 days.";
  for (const question of ["Did I spend more than last week?", "Is my spend up from last week?", "Did atlas cost more than last week?"]) {
    const { content } = await ask(CLEAN, question);
    expect(content, question).toContain("$10.00 in the prior 7 days");
    expect(content, question).not.toContain(alone);
  }
  for (const question of ["What did I spend last week?", "What did atlas cost last week?"]) {
    expect((await ask(CLEAN, question)).content, question).toContain(alone);
  }
});

it("does not take at most for a ranking", async () => {
  expect((await ask(CLEAN, "How many runs did atlas have at most?")).content).not.toContain("does not rank");
});

it("reads no date where a number counts things", async () => {
  for (const question of ["What did I spend on the 2nd most expensive project?", "What did I spend on the 3rd machine?", "What did I spend on the 2nd costliest device?", "What did the last 2m tokens cost?"]) {
    expect((await ask(CLEAN, question)).content, question).not.toContain("There is no figure here for");
  }
});

it("tells a chat model to keep the words for a part of a sum", () => {
  expect(LAYER_B_SYSTEM_PROMPT).toContain("Keep '(partial: ...)' and 'at least'");
  expect(LAYER_B_SYSTEM_PROMPT).toContain("Give no reason that the deterministic answer does not give");
});

describe("the cost of a project or an agent that also ran a model without a price", () => {
  const noPrice = (sessionId: string, id: string, when: string) => {
    const priced = call(sessionId, id, when, 3 * MILLION);
    return { ...priced, models: [{ ...priced.models![0]!, model: "nobody-prices-this" }] };
  };
  /** Claude Code in atlas is priced in part, on both days. Codex in harbor is priced whole. */
  const PARTIAL = [
    named("atlas-0", at(1), "atlas"),
    call("atlas-0", newId(1), at(1, 1), MILLION),
    named("atlas-1", at(0), "atlas"),
    call("atlas-1", newId(2), at(0, 1), MILLION),
    noPrice("atlas-1", newId(3), at(0, 2)),
    named("harbor-1", at(0), "harbor", "codex"),
    snapshot("harbor-1", "codex-total", at(0, 1), MILLION),
  ];
  const BOTH = [
    ...PARTIAL,
    named("harbor-2", at(0), "harbor", "codex"),
    snapshot("harbor-2", "codex-unpriced", at(0, 2), 3 * MILLION, "nobody-prices-this"),
  ];
  const said = "some model usage was unpriced";

  it.each([
    ["How is atlas doing?", "atlas logged 2 sessions in the last 7 days at an estimated $10.00 (partial: some model usage was unpriced)."],
    ["What did claude code cost?", "claude-code ran 2 sessions in the last 7 days at an estimated $10.00 (partial: some model usage was unpriced)."],
    ["What did claude code cost in atlas?", "claude-code ran 2 sessions in atlas in the last 7 days at an estimated $10.00 (partial: some model usage was unpriced)."],
    ["Compare atlas and harbor", "atlas: 2 sessions, est. $10.00 (partial: some model usage was unpriced), ship rate --, line survival --; harbor: 1 session, est. $5.00, "],
    ["Which agents did I use?", "claude-code (2 sessions, est. $10.00), codex (1 session, est. $5.00). The cost of claude-code is partial: some model usage was unpriced."],
    ["Which projects cost the most?", "Highest spend: atlas (2 sessions, est. $10.00), harbor (1 session, est. $5.00). The cost of atlas is partial: some model usage was unpriced."],
  ])("is called partial once: %s", async (question, words) => {
    const { content } = await ask(PARTIAL, question);
    expect(content).toContain(words);
    expect(content.split(said)).toHaveLength(2);
  });

  it.each(["How is harbor doing?", "What did codex cost?", "What did harbor cost today?", "Which agents did I use in harbor?"])(
    "is whole where the model without a price was not used: %s",
    async (question) => {
      const { content } = await ask(PARTIAL, question);
      expect(content).toContain("$5.00");
      expect(content).not.toMatch(/partial|unpriced/);
    },
  );

  it.each([
    ["Which agents did I use?", "The cost of claude-code and codex is partial: "],
    ["Which projects cost the most?", "The cost of atlas and harbor is partial: "],
  ])("is called partial once for all in a list: %s", async (question, words) => {
    const { content } = await ask(BOTH, question);
    expect(content).toContain(words);
    expect(content.split(said)).toHaveLength(2);
  });

  it("names the project in the answer about the whole spend", async () => {
    const { content } = await ask(PARTIAL, "What did I spend this week?");
    expect(content).toContain(
      "Largest project share: atlas at $10.00 (67%). The cost of atlas is partial: some model usage was unpriced.",
    );
    const old = [named("old", at(1), "harbor"), call("old", oldId(9), at(1, 3), MILLION)];
    const unranked = await ask([...PARTIAL, ...old], "What did I spend this week?");
    expect(unranked.content).toMatch(
      /By project, most sessions first: .*\. The cost of atlas and harbor is partial: some usage was unpriced or left out\. Some Claude Code usage/,
    );
  });

  it("says which day of a project has usage without a price", async () => {
    const note = " (partial: some usage was unpriced)";
    const one = await ask(PARTIAL, "What did atlas cost today?");
    expect(one.content).toBe(`atlas today (UTC): 1 session started, estimated spend $5.00${note}.`);
    const days = await ask(PARTIAL, "What did atlas cost today and yesterday?");
    expect(days.content).toMatch(/^atlas today .*\$5\.00 \(partial: some usage was unpriced\)\. atlas yesterday .*\$5\.00\.$/);
    const two = await ask(PARTIAL, "What did atlas and harbor cost today?");
    expect(two.content).toBe(
      `atlas today (UTC): 1 session started, estimated spend $5.00${note}. harbor today (UTC): 1 session started, estimated spend $5.00.`,
    );
    for (const question of ["Compare atlas and harbor today", "Compare atlas with harbor today", "Is atlas cheaper than harbor today?"]) {
      expect((await ask(PARTIAL, question)).content, question).toBe(two.content);
    }
    expect((await ask(PARTIAL, "Did atlas use more tokens than harbor today?")).content).toMatch(
      /^atlas today \(UTC\): .* input and output tokens, .* harbor today \(UTC\): .* input and output tokens, /,
    );
    expect((await ask(PARTIAL, "Compare atlas and harbor today with yesterday")).content).toMatch(
      /^atlas today .* atlas yesterday .* harbor today .* harbor yesterday /,
    );
    for (const what of ["ship rate", "models", "errors", "lines", "retry loops"]) {
      expect((await ask(PARTIAL, `Compare the ${what} of atlas and harbor today`)).content, what).toContain(
        "There is no figure here for today alone, so this covers the last 7 days.",
      );
    }
  });

  it("is partial for usage that an older version counted, and says both reasons once", async () => {
    const old = call("atlas-1", oldId(9), at(0, 3), MILLION);
    const priced = PARTIAL.filter((event) => event.eventId !== newId(3));
    for (const question of ["How is atlas doing?", "Which agents did I use?", "Which projects cost the most?"]) {
      const leftOutOnly = await ask([...priced, old], question);
      expect(leftOutOnly.content).toContain("$10.00");
      expect(leftOutOnly.content).toContain("was counted by an older version");
      expect(leftOutOnly.content.split("partial: some usage was left out")).toHaveLength(2);
      expect(leftOutOnly.content).not.toContain("unpriced");
      const both = await ask([...PARTIAL, old], question);
      expect(both.content.split("partial: some usage was unpriced or left out")).toHaveLength(2);
      expect(both.content.split("was counted by an older version")).toHaveLength(2);
    }
  });

  // The hosted chat is held to the same words in its chat-usage-counting.test.ts.
  it("calls a cost unpriced only where a price is all that it lacks", async () => {
    const unread = call("a", unreadId(1), at(0, 1), 0, { models: undefined });
    const unpriced = noPrice("a", newId(1), at(0, 1));
    const harbor = [named("h", at(0), "harbor"), call("h", newId(8), at(0, 1), MILLION)];
    for (const [used, inBrackets, inLine] of [
      [[unread], "cost not measured: some usage was not read", "no measured cost (some usage was not read)"],
      [[unread, unpriced], "cost not measured: some usage was unpriced or not read", "no measured cost (some usage was unpriced or not read)"],
      [[unpriced], "cost unpriced", "unpriced cost"],
      [[call("a", newId(1), at(0, 1), 0, { models: undefined })], "cost not measured", "no measured cost"],
    ] as const) {
      const say = async (question: string, context: Partial<ChatContext> = {}) =>
        (await ask([...harbor, named("a", at(0), "atlas"), ...used], question, context)).content;
      expect(await say("How is atlas doing?")).toBe(`atlas logged 1 session in the last 7 days (${inBrackets}).`);
      expect(await say("What did claude code cost in atlas?")).toContain(`in the last 7 days (${inBrackets}).`);
      expect(await say("Compare atlas and harbor")).toContain(`atlas: 1 session, ${inLine}, ship rate --`);
      expect(await say("What did this run cost?", { sessionId: "a" })).toContain(` tokens, and ${inLine}.`);
    }
  });

  it("says in the list below the whole spend why a project has no cost", async () => {
    const events = [
      ...MIXED,
      start("c", at(0), "c".repeat(64), "claude-code", { repoLabel: "cedar" }),
      call("c", unreadId(1), at(0, 1), 0, { models: undefined }),
    ];
    expect((await ask(events, "What did I spend this week?")).content).toContain(
      "cedar (1 session, cost not measured: some usage was not read)",
    );
  });

  it("gives a chat model the mark beside each cost that is a part, and beside none that is whole", async () => {
    const [codex] = PARTIAL.slice(-2);
    const events = [...PARTIAL, call("atlas-1", unreadId(5), at(0, 3), 0, { models: undefined })];
    const partial = { unpricedTokens: 3 * MILLION, unreadCalls: 1 };
    const factsOf = async (question: string, context: Partial<ChatContext> = {}, of = events) => (await ask(of, question, context)).facts;
    expect(await factsOf("What did I spend today?")).toMatchObject({ kind: "cost_today", costUsd: 10, partial });
    expect(await factsOf("Give me a recap of today")).toMatchObject({ kind: "summary", costUsd: 10, partial });
    expect(await factsOf("What did I spend this week?")).toMatchObject({ kind: "cost", totalUsd: 15, partial });
    expect(await factsOf("Give me a 7d recap")).toMatchObject({ kind: "summary", costUsd: 15, partial });
    expect(await factsOf("What did this run cost?", { sessionId: "atlas-1" })).toMatchObject({ kind: "session", costUsd: 5, partial });
    expect(await factsOf("What did claude code cost?")).toMatchObject({ kind: "agent_detail", costUsd: 10, partial });
    const { agents } = (await factsOf("Which agents did I use?")) as { agents: object[] };
    expect(agents).toEqual([
      expect.objectContaining({ agent: "claude-code", partial }),
      expect.not.objectContaining({ partial: expect.anything() }),
    ]);
    const unknown = [named("a", at(0), "atlas"), call("a", unreadId(1), at(0, 1), 0, { models: undefined })];
    for (const question of ["What did I spend today?", "What did I spend this week?"]) {
      expect(await factsOf(question, {}, unknown), question).toMatchObject({ partial: { unreadCalls: 1 } });
    }
    for (const question of ["What did I spend today?", "What did I spend this week?", "Give me a 7d recap", "What did codex cost?"]) {
      expect(await factsOf(question, {}, [codex!, ...PARTIAL.slice(-1)]), question).not.toHaveProperty("partial");
    }
  });

  it("says why a day or a period has no cost, when that is known", async () => {
    const unread = call("a", unreadId(1), at(0, 1), 0, { models: undefined });
    for (const [used, ofDay, ofPeriod] of [
      [noPrice("a", newId(1), at(0, 1)), " (some usage was unpriced)", " (some model usage was unpriced)"],
      [unread, " (some usage was not read)", " (some usage was not read)"],
      [call("a", newId(1), at(0, 1), 0, { models: undefined }), "", ""],
    ] as const) {
      const say = async (question: string) => (await ask([named("a", at(0), "atlas"), used], question)).content;
      expect(await say("Give me a recap of today")).toMatch(/^Today \(UTC\): 1 session started, no measured cost/);
      expect(await say("Give me a recap of today")).toContain(`no measured cost${ofDay}. `);
      expect(await say("What did atlas cost today?")).toBe(`atlas today (UTC): 1 session started, no measured cost${ofDay}.`);
      expect(await say("What did I spend this week?")).toContain(`No measured cost in the last 7 days${ofPeriod}. `);
    }
  });

  it("keeps its own words when nothing of it has a price", async () => {
    const { content } = await ask([named("a", at(0), "atlas"), noPrice("a", newId(1), at(0, 1))], "How is atlas doing?");
    expect(content).toContain("(cost unpriced)");
    expect(content).not.toContain("partial");
  });
});
