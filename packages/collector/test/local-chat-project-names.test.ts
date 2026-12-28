import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCliChatAdapters } from "../src/cli-tools/chat.ts";
import { planAndSynthesizeLocalChat } from "../src/local-chat/planner.ts";
import { buildLocalOverview } from "../src/local-projection.ts";
import { appendLocalEvents } from "../src/local-store.ts";
import { emptyRepoIdentityLedger, saveRepoIdentityLedger } from "../src/repo-identity.ts";

const NOW_MS = Date.parse("2026-12-20T12:00:00.000Z");
const MOVED = "a".repeat(64);
const FOLDER = "b".repeat(64);

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-chat-names-"));
  vi.stubEnv("SEORAK_DIR", directory);
  vi.stubEnv("SEORAK_CONTROL_DIR", directory);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function recordRun(sessionId: string, at: string, repoId: string, repoLabel: string): void {
  appendLocalEvents(
    [
      {
        kind: "session.start",
        sessionId,
        eventId: `${sessionId}-start`,
        at,
        repoId,
        repoLabel,
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      {
        kind: "tool.call",
        sessionId,
        eventId: `${sessionId}-call`,
        at,
        toolName: "Read",
        errored: false,
        inputTokens: 1_000,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 2,
      },
    ],
    directory,
    NOW_MS,
  );
}

const ask = async (message: string) =>
  (
    await planAndSynthesizeLocalChat(
      { message },
      { nowMs: NOW_MS, adapters: createCliChatAdapters({ directory, nowMs: NOW_MS }) },
    )
  ).content;

it("finds a renamed project by each of its names", async () => {
  recordRun("run-1", "2026-12-18T09:00:00.000Z", MOVED, "zebra");
  recordRun("run-2", "2026-12-19T09:00:00.000Z", MOVED, "atlas");
  for (const name of ["zebra", "atlas"]) {
    expect(await ask(`How is ${name} doing?`)).toMatch(/^\w+ logged 2 sessions in the last 7 days/);
    expect(await ask(`Show my latest run in ${name}`)).toMatch(/^Session in atlas /);
  }
});

it("answers for a folder that never was a repo from the row it is counted in", async () => {
  saveRepoIdentityLedger({
    ...emptyRepoIdentityLedger(),
    entries: [{ repoId: FOLDER, repoLabel: "scratch", origins: [], toplevels: ["/tmp/scratch"] }],
  });
  recordRun("run-1", "2026-12-18T09:00:00.000Z", MOVED, "atlas");
  recordRun("run-2", "2026-12-19T09:00:00.000Z", FOLDER, "scratch");
  expect(await ask("How is scratch doing?")).toMatch(
    /^Outside a repo logged 1 session in the last 7 days .* scratch is not a git repo, so it is counted in that row\.$/,
  );
  expect(await ask("How is Outside a repo doing?")).toMatch(
    /^Outside a repo logged 1 session in the last 7 days [^x]*$/,
  );
  expect(await ask("Show my latest run in scratch")).toMatch(/^Session in scratch /);
  expect(await ask("Show my latest run in Outside a repo")).toMatch(/^Session in scratch /);
});

it("reads the status of the latest run as of the time of the question", async () => {
  recordRun("run-1", "2026-12-20T11:58:00.000Z", MOVED, "atlas");
  const later = Date.parse("2026-12-20T18:00:00.000Z");
  const [now, then] = await Promise.all(
    [NOW_MS, later].map((nowMs) =>
      planAndSynthesizeLocalChat(
        { message: "Show my latest run" },
        { nowMs, adapters: createCliChatAdapters({ directory, nowMs }) },
      ),
    ),
  );
  expect([now!.content, then!.content]).toEqual([
    expect.stringContaining("(claude-code, idle)"),
    expect.stringContaining("(claude-code, ended)"),
  ]);
});

it("compares with the prior period only where the record reaches back over all of it", async () => {
  recordRun("run-1", "2026-12-12T09:00:00.000Z", MOVED, "atlas");
  recordRun("run-2", "2026-12-19T09:00:00.000Z", MOVED, "atlas");
  const gap = "The record begins on 2026-12-12, so there is no whole prior period of 7 days to compare with.";
  const week = await ask("Compare this week vs last week");
  expect(week).toBe(`Estimated spend over the last 7 days is $2.00. 1 session started. ${gap}`);
  for (const question of [
    "How is atlas doing vs last week?",
    "Is atlas costing more than before?",
    "Is my spend up?",
    "How many sessions this week vs last week?",
  ]) {
    const answer = await ask(question);
    expect(answer, question).toContain(gap);
    expect(answer, question).not.toContain("There is no figure here for the period before that.");
  }
  const { facts } = await planAndSynthesizeLocalChat(
    { message: "How is atlas doing?" },
    { nowMs: NOW_MS, adapters: createCliChatAdapters({ directory, nowMs: NOW_MS }) },
  );
  expect(facts.project).toMatchObject({ costDelta: { previous: null }, sessionsDelta: { previous: null } });
  expect(await ask("What did I spend this week?")).not.toContain("prior");

  recordRun("run-0", "2026-12-06T12:00:00.000Z", MOVED, "atlas");
  expect(await ask("Compare this week vs last week")).toContain("compared to $4.00 in the prior 7 days (-50%)");
  expect(await ask("How is atlas doing vs last week?")).toContain("Its spend moved from $4.00");
});

it("does not take a plain word for a project of that name", async () => {
  for (const [i, name] of ["web", "api", "test"].entries()) {
    recordRun(`run-${i}`, `2026-12-19T0${i + 1}:00:00.000Z`, String(i + 1).repeat(64), name);
  }
  for (const question of ["What did web search cost?", "What do api calls cost me?", "How much did I spend for test runs?", "Did the last test pass?"]) {
    const answer = await ask(question);
    expect(answer, question).not.toMatch(/^(?:web|api|test) logged/);
    expect(answer, question).toMatch(/If you mean the project "\w+", ask about "the \w+ project"\./);
  }
  for (const question of ["What did web cost?", "How is api doing?", "Did test ship?", "How is the test project doing?", "What did I spend in the web?", "How is the web doing?", "test spend"]) {
    expect(await ask(question), question).toMatch(/^(?:web|api|test) logged 1 session/);
  }
  expect(await ask("What did web and api cost?")).toMatch(/^web logged 1 session .* api logged 1 session/);
  expect(await ask("What did web and test cost?")).toMatch(/^web logged 1 session .* test logged 1 session/);
  // The runs, the watches and the Developer Model too are those of the project, or the answer says how to ask.
  expect(await ask("Show my last session in the web")).toMatch(/^Session in web /);
  expect(await ask("Show my latest web run")).toMatch(/^Session in web .*(?<!was not looked for\.)$/);
  expect(await ask("Is anything running in the web?")).toContain("in web");
  expect(await ask("Show my last session of the api")).toContain('If you mean the project "api"');
  const both = await ask("What did nimbus cost for the last test?");
  expect(both).toContain('is called "nimbus".');
  expect(both).toContain('If you mean the project "test"');
  expect(await ask("What did I spend this week?")).not.toContain("the project");
});

it("says that no project has the name in a question on what it shipped, used or spent", async () => {
  recordRun("run-1", "2026-12-19T09:00:00.000Z", MOVED, "atlas");
  for (const question of ["Did nimbus ship?", "What is nimbus's spend?", "Which models did nimbus use?"]) {
    expect(await ask(question), question).toContain('No project, agent or model in the last 7 days is called "nimbus".');
  }
  for (const question of ["Did my sessions ship?", "What was today's spend?", "Did anyone ship?", "Did none ship?", "How is atlas doing?"]) {
    expect(await ask(question), question).not.toContain("is called");
  }
});

it("finds a project called billing as any other name", async () => {
  recordRun("run-1", "2026-12-19T09:00:00.000Z", MOVED, "billing");
  recordRun("run-2", "2026-12-19T10:00:00.000Z", "9".repeat(64), "harbor");
  for (const question of ["billing spend", "What did the billing cost?", "the spend of billing", "What is billing's ship rate?"]) {
    expect(await ask(question), question).toMatch(/^billing logged 1 session/);
  }
});

it("answers about all projects where the question is whole without the talk", async () => {
  recordRun("run-1", "2026-12-19T09:00:00.000Z", MOVED, "atlas");
  recordRun("run-2", "2026-12-19T10:00:00.000Z", "9".repeat(64), "harbor");
  const history = [{ role: "user" as const, content: "How is atlas doing?" }];
  const next = async (message: string) =>
    (await planAndSynthesizeLocalChat({ message, history }, { nowMs: NOW_MS, adapters: createCliChatAdapters({ directory, nowMs: NOW_MS }) })).content;
  // The answers in between do not count.
  history.push(...["What did it cost?", "How many tokens did it use?", "Did it ship?"].flatMap((content) => [
    { role: "assistant" as never, content: "Fine." },
    { role: "user" as const, content },
  ]));
  expect(await next("What did it cost?")).toMatch(/^atlas logged 1 session/);
  history.length = 1;
  expect(await next("What did I spend this week, and did it go up?")).not.toMatch(/^atlas/);
  history.push({ role: "user" as const, content: "What did I spend this week?" });
  expect(await next("Is it more than last week?")).not.toMatch(/^atlas/);
  expect(await next("What did it cost?")).toMatch(/^atlas logged 1 session/);
  history.length = 1;
  expect(await next("What did I spend this week, and is it more than last week?")).not.toMatch(/^atlas/);
  expect(await next("Show the total spend and its trend")).not.toMatch(/^atlas/);
  for (const question of ["How much did I spend on it?", "Did I ship it?", "Can I see its cost?", "I mean, what did it cost?", "Overall, how is it doing?", "In total, what did it cost?", "What did I ship, and what did it cost?"]) {
    expect(await next(question), question).toMatch(/^atlas logged 1 session/);
  }
});

it("says when the record begins also in a period without a priced run", async () => {
  recordRun("run-1", "2026-12-12T09:00:00.000Z", MOVED, "atlas");
  expect(await ask("Compare this week vs last week")).toBe(
    "No measured cost in the last 7 days. 0 sessions started. The record begins on 2026-12-12, so there is no whole prior period of 7 days to compare with.",
  );
});

it("calls a renamed project by its newest name in the overview, whichever run was stored first", async () => {
  recordRun("run-new", "2026-12-19T09:00:00.000Z", MOVED, "atlas");
  recordRun("run-old", "2026-12-18T09:00:00.000Z", MOVED, "zebra");
  const names = buildLocalOverview({ directory, nowMs: NOW_MS, rangeDays: 7 }).usage.projects.map((p) => p.project);
  expect(names).toEqual(["atlas"]);
  expect(await ask("How is zebra doing?")).toMatch(/^atlas logged 2 sessions in the last 7 days/);
});

it("compares with a project whose name is a plain word, in either order", async () => {
  recordRun("run-1", "2026-12-18T09:00:00.000Z", MOVED, "atlas");
  recordRun("run-2", "2026-12-18T09:00:00.000Z", FOLDER, "test");
  for (const question of ["Compare atlas and test", "Compare test and atlas"]) {
    expect(await ask(question), question).toMatch(/atlas: 1 session.*test: 1 session|test: 1 session.*atlas: 1 session/);
  }
});

it("reads a whole name that begins with another letter than a to z", async () => {
  recordRun("run-1", "2026-12-18T09:00:00.000Z", MOVED, "Überbau");
  recordRun("run-2", "2026-12-18T09:00:00.000Z", FOLDER, "café");
  for (const name of ["Überbau", "café"]) {
    const content = await ask(`What is ${name}'s ship rate?`);
    expect(content).toMatch(new RegExp(`^${name} logged 1 session`));
    expect(content).not.toContain("is called");
  }
  expect(await ask("What is Übermut's ship rate?")).toContain('is called "Übermut".');
});

it("knows the week before by each way to say it", async () => {
  recordRun("run-1", "2026-12-19T09:00:00.000Z", MOVED, "atlas");
  recordRun("run-2", "2026-12-19T10:00:00.000Z", "9".repeat(64), "harbor");
  const next = async (message: string, ...before: string[]) =>
    (
      await planAndSynthesizeLocalChat(
        { message, history: before.map((content) => ({ role: "user" as const, content })) },
        { nowMs: NOW_MS, adapters: createCliChatAdapters({ directory, nowMs: NOW_MS }) },
      )
    ).content;
  const week = "What did atlas cost this week?";
  const previous = await next("And the previous week?", week);
  expect(previous).toMatch(/^atlas logged/);
  for (const question of [
    "What about the week before?",
    "And the week before that?",
    "The week prior?",
    "And a week earlier?",
    "And the preceding week?",
    "And the 7 days before?",
    "And the period before?",
    "And one week before?",
    "So the week before?",
    "And how was the week before?",
    "Same for the week before",
    "And the week before, please?",
    "And the week prior to that?",
  ]) {
    expect(await next(question, week), question).toBe(previous);
  }
  // A question that names its own period is asked as it is, whatever was said before.
  for (const question of [
    "Did I spend more this week than the week before?",
    "Compare this week with the previous period",
    "What did harbor cost today vs the day before?",
  ]) {
    for (const before of ["What did I spend last week?", "What did I spend in the last 30 days?", "What did I spend yesterday?"]) {
      expect(await next(question, before), `${before} ${question}`).toBe(await next(question));
    }
  }
  expect(await next("Did my ship rate improve on the week before?")).toMatch(/[Ss]hip rate/);
  expect(await next("Which projects cost more than the week before?")).not.toContain("compared to");
  expect(await next("Compare the last 30 days with the previous period")).not.toContain("differ in length");
  expect(await next("And the month before?", "What did atlas cost this month?")).toMatch(/^atlas logged .* 30 days/);
  expect(await next("And the week before?", week, "And the week before?")).toMatch(/^atlas logged.*the week before last/);
  expect(await next("And the day before?", "What did atlas cost today?")).toBe(await next("And yesterday?", "What did atlas cost today?"));
  expect(await next("And the day before?", "What did atlas cost yesterday?")).toMatch(/^atlas logged.*the day before yesterday/);
});

it("takes the period of the page for the one before, when the talk names none", async () => {
  recordRun("run-1", "2026-12-18T09:00:00.000Z", MOVED, "atlas");
  const history = [{ role: "user" as const, content: "What did atlas cost?" }];
  for (const rangeDays of [30, 90] as const) {
    const { content } = await planAndSynthesizeLocalChat(
      { message: "And the period before?", history, context: { surface: "web", rangeDays } },
      { nowMs: NOW_MS, adapters: createCliChatAdapters({ directory, nowMs: NOW_MS }) },
    );
    expect(content).toMatch(new RegExp(`^atlas logged .* in the last ${rangeDays} days`));
  }
});

const RUN_ID = "3f2a91bc-1111-4222-8333-444455556666";
const NO_RUN = "9e8d7c6b-1111-4222-8333-444455556666";

it("says that a run is not recorded instead of giving the figures of others", async () => {
  recordRun(RUN_ID, "2026-12-19T09:00:00.000Z", MOVED, "atlas");
  recordRun("run-2", "2026-12-19T10:00:00.000Z", "9".repeat(64), "harbor");
  for (const question of [`What did run ${NO_RUN} cost?`, NO_RUN, `Verify session ${NO_RUN}`]) {
    const draft = await planAndSynthesizeLocalChat(
      { message: question },
      { nowMs: NOW_MS, adapters: createCliChatAdapters({ directory, nowMs: NOW_MS }) },
    );
    expect(draft.content, question).toMatch(/^The run 9e8d7c6b-\S+ is not in your Seorak record, so there are no numbers for it\.$/);
    expect(draft.groundedSources, question).toEqual([]);
  }
  expect(await ask("What did run 9e8d7c6b cost?")).toBe("No run whose id begins with 9e8d7c6b is among your latest 50 runs.");
  expect(await ask("What did the run with id run-gone cost?")).toBe("No run whose id begins with run-gone is among your latest 50 runs.");
  for (const question of [`What did run ${RUN_ID} cost?`, "Show run 3f2a91bc", `Verify session ${RUN_ID}`]) {
    expect(await ask(question), question).toMatch(/^Session in atlas /);
  }
  for (const question of [
    "What does it cost to run claude-opus-4-5?",
    "What is the session id of my latest run?",
    "How often did I run python3?",
    "Did my agents run qwen3-coder?",
    "Did a session run 12hours?",
    "How long did the last session 20-dec take?",
    "Did my agents run feed-2?",
    "Did any run id look-up fail in atlas?",
    `Which projects cost more than ${RUN_ID}?`,
    `Is anything running? Not ${RUN_ID}`,
    `How is my ship rate since ${RUN_ID}?`,
    `What did I spend without run ${RUN_ID}?`,
  ]) {
    expect(await ask(question), question).not.toMatch(/^(?:The run|No run)|^Session in atlas/);
  }
  recordRun(`3f2a91bc-9999-4222-8333-444455556666`, "2026-12-19T11:00:00.000Z", "9".repeat(64), "harbor");
  expect(await ask("Show run 3f2a91bc")).toMatch(/^Session in harbor .* It is the newest of 2 runs whose id begins with 3f2a91bc\.$/);
  expect(await ask(`Compare run ${RUN_ID} with run ${NO_RUN}`)).toMatch(/ Only this one of the runs you name was looked up\.$/);
  const history = [{ role: "user" as const, content: `What did run ${RUN_ID} cost?` }];
  const later = await planAndSynthesizeLocalChat(
    { message: "And last week?", history },
    { nowMs: NOW_MS, adapters: createCliChatAdapters({ directory, nowMs: NOW_MS }) },
  );
  expect(later.content).toMatch(/^Session in atlas .* This does not change with the period you ask for\.$/);
});

it("keeps the project of the talk when a period is set beside it", async () => {
  recordRun("run-1", "2026-12-18T09:00:00.000Z", MOVED, "atlas");
  recordRun("run-2", "2026-12-18T09:00:00.000Z", FOLDER, "harbor");
  const askAfter = async (before: string, message: string) =>
    (
      await planAndSynthesizeLocalChat(
        { message, history: [{ role: "user", content: before }] },
        { nowMs: NOW_MS, adapters: createCliChatAdapters({ directory, nowMs: NOW_MS }) },
      )
    ).content;
  for (const follow of ["And last week, please?", "Compared to last week?", "Is that more than last week?"]) {
    expect(await askAfter("What did atlas cost?", follow), follow).toMatch(/^atlas logged /);
    expect(await askAfter("What did I spend?", follow), follow).toMatch(/^Estimated spend /);
  }
});

it("says that a name in quotes is unknown, and finds a run by its short id alone", async () => {
  recordRun("3f2a91bc-1", "2026-12-18T09:00:00.000Z", MOVED, "atlas");
  expect(await ask('What did "nimbus" cost?')).toContain('is called "nimbus".');
  expect(await ask('What did "atlas" cost?')).toMatch(/^atlas logged [^"]*$/);
  expect(await ask("What did 3f2a91bc cost?")).toMatch(/^Session in atlas /);
});
