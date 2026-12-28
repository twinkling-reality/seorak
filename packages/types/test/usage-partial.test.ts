import assert from "node:assert/strict";
import { test } from "node:test";
import { lacksCostOfNoDay, partialCostText, partialOf, withPartialMarks, type OverviewSnapshot, type UsagePartial, type UsagePlace } from "../src/index.ts";

test("a mark says what it takes from its row", () => {
  assert.deepEqual(partialOf(undefined), { tokens: false, cost: false });
  assert.deepEqual(partialOf({ unpricedTokens: 30 }), { tokens: false, cost: true });
  assert.deepEqual(partialOf({ unreadCalls: 2 }), { tokens: true, cost: true });
  assert.deepEqual(partialOf({ leftOutSince: "2026-08-02T11:00:00.000Z" }), { tokens: true, cost: true });
});

const rows = () => ({
  byAgent: [{ agent: "a" }],
  agentModels: [{ agent: "a", model: "m" }],
  agentDaily: [{ agent: "a", day: "1" }],
});
const overview = {
  usage: { cost: { delta: null }, dailyTrends: [{ day: "1" }], projects: [{ repoId: "r", ...rows(), costDelta: null, dailyTrends: [{ day: "1" }] }] },
  tools: rows(),
} as unknown as OverviewSnapshot;
/** A period before that lacks nothing. */
const WHOLE = { of: () => undefined };

test("each row of the overview asks for the mark of its own place", () => {
  const asked: UsagePlace[] = [];
  const marked = withPartialMarks(overview, { of: (place) => ({ unreadCalls: asked.push(place) }), agentDays: () => [] }, WHOLE);
  const markOf = (row: object) => asked[(row as { partial: { unreadCalls: number } }).partial.unreadCalls - 1];
  const { projects, dailyTrends } = marked.usage;
  const project = projects[0]!;
  const seen = [marked.usage, dailyTrends[0]!, project, project.dailyTrends[0]!, project.byAgent[0]!, project.agentModels[0]!, project.agentDaily[0]!, marked.tools.byAgent[0]!, marked.tools.agentModels[0]!, marked.tools.agentDaily[0]!].map(markOf);
  assert.deepEqual(JSON.parse(JSON.stringify(seen)), [
    {},
    { day: "1" },
    { repoId: "r" },
    { repoId: "r", day: "1" },
    { repoId: "r", agent: "a" },
    { repoId: "r", agent: "a", model: "m" },
    { repoId: "r", agent: "a", day: "1" },
    { agent: "a" },
    { agent: "a", model: "m" },
    { agent: "a", day: "1" },
  ]);
});

test("a row that lacks nothing has no mark, and a whole period stays as it is", () => {
  const marked = withPartialMarks(overview, {
    of: ({ day }) => (day === undefined ? { unreadCalls: 1 } : undefined),
    agentDays: () => [],
  }, WHOLE);
  assert.equal("partial" in marked.usage.dailyTrends[0]!, false);
  assert.equal(withPartialMarks(overview, { ...WHOLE, agentDays: () => [] }, WHOLE), overview);
});

test("a change of the cost names what the period before lacks, where there is such a cost", () => {
  const before = { of: ({ repoId }: UsagePlace) => ({ unreadCalls: repoId === undefined ? 2 : 1 }) };
  const compare = (previous: number | null) => {
    const delta = { current: 5, previous };
    const { cost, projects } = overview.usage;
    const compared = { ...overview, usage: { ...overview.usage, cost: { ...cost, delta }, projects: [{ ...projects[0]!, costDelta: delta }] } };
    const { usage } = withPartialMarks(compared, { ...WHOLE, agentDays: () => [] }, before);
    return [usage.cost.delta, usage.projects[0]!.costDelta];
  };
  assert.deepEqual(compare(4), [
    { current: 5, previous: 4, previousPartial: { unreadCalls: 2 } },
    { current: 5, previous: 4, previousPartial: { unreadCalls: 1 } },
  ]);
  assert.deepEqual(compare(null), [{ current: 5, previous: null }, { current: 5, previous: null }]);
});

test("no dollars beside tokens without a price are not a cost of $0", () => {
  const costOn = (costUsd: number | null, partial: UsagePartial | undefined) => {
    const days = [{ day: "1", costUsd }];
    const costly = { ...overview, usage: { ...overview.usage, dailyTrends: days, projects: [{ ...overview.usage.projects[0]!, dailyTrends: days }] } };
    const { usage } = withPartialMarks(costly as OverviewSnapshot, { of: ({ day }) => (day === undefined ? { unpricedTokens: 9 } : partial), agentDays: () => [] }, WHOLE);
    return [usage.dailyTrends[0]!.costUsd, usage.projects[0]!.dailyTrends[0]!.costUsd];
  };
  assert.deepEqual(costOn(0, { unpricedTokens: 9 }), [null, null]);
  assert.deepEqual(costOn(4, { unpricedTokens: 9 }), [4, 4]);
  assert.deepEqual(costOn(0, undefined), [0, 0]);
});

test("a day of which nothing could be read gets a row for its mark", () => {
  const partial = { unreadCalls: 1 };
  const { tools, usage } = withPartialMarks(overview, {
    of: () => partial,
    agentDays: (repoId) => (repoId === undefined ? [{ agent: "a", day: "0" }, { agent: "a", day: "1" }] : []),
  }, WHOLE);
  assert.deepEqual(tools.agentDaily, [
    { agent: "a", day: "0", sessions: 0, lines: null, tokensTotal: null, partial },
    { agent: "a", day: "1", partial },
  ]);
  assert.deepEqual(usage.dailyTrends, [{ day: "0", sessions: 0, costUsd: null, partial }, { day: "1", partial }]);
  assert.equal(usage.projects[0]!.agentDaily.length, 1);
  assert.equal(usage.projects[0]!.dailyTrends.length, 1);
});

test("the reason why costs are only a part is one text for all of them", () => {
  const priced = { tokensTotal: 5, costUsd: 1 };
  const unpriced = { tokensTotal: 5, costUsd: null };
  const ofModel = { partial: { unpricedTokens: 5 }, models: [priced, unpriced] };
  assert.equal(partialCostText([{ models: [unpriced] }, { partial: undefined }]), null);
  assert.equal(partialCostText([ofModel, {}]), "some model usage was unpriced");
  // Tokens can also name no model, and a day names none.
  assert.equal(partialCostText([ofModel, { partial: { unpricedTokens: 1 }, models: [priced] }]), "some usage was unpriced");
  assert.equal(partialCostText([{ partial: { unpricedTokens: 1 } }]), "some usage was unpriced");
  assert.equal(partialCostText([ofModel, { partial: { unreadCalls: 1 } }]), "some usage was unpriced or not read");
  const all = { unpricedTokens: 5, unreadCalls: 1, leftOutSince: "2026-08-02T11:00:00.000Z" };
  assert.equal(partialCostText([{ partial: all, models: [unpriced] }]), "some usage was unpriced, not read or left out");
});

test("what no day of a period says is told apart from what one does", () => {
  const usage = (partial: UsagePartial, ...ofDays: (UsagePartial | undefined)[]) => ({
    partial,
    dailyTrends: ofDays.map((mark, i) => ({ day: `${i}`, sessions: 1, costUsd: 1, ...(mark && { partial: mark }) })),
  });
  assert.equal(lacksCostOfNoDay(usage({ unpricedTokens: 7 }, { unpricedTokens: 4 }, { unpricedTokens: 3 })), false);
  assert.equal(lacksCostOfNoDay(usage({ unpricedTokens: 7 }, { unpricedTokens: 4 }, undefined)), true);
  assert.equal(lacksCostOfNoDay(usage({ unpricedTokens: 7, unreadCalls: 1 }, { unpricedTokens: 7 })), true);
  assert.equal(lacksCostOfNoDay(usage({ leftOutSince: "2026-08-02T11:00:00.000Z" }, undefined)), false);
});
