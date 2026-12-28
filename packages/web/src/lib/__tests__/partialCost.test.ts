import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CostDelta, SessionSummary, UsagePartial } from '@seorak/types';
import { fetchSessions } from '../api.js';
import { validateLive, validateOverview } from '../apiSchemas.js';
import { createBaselineOverview } from '../demo/index.js';
import { createEmptyOverview } from '../schemas/index.js';

const run = (sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId,
  project: 'seorak',
  repoId: 'a'.repeat(64),
  agent: 'claude-code',
  status: 'active',
  startedAt: '2026-08-10T10:00:00.000Z',
  lastEventAt: '2026-08-10T10:40:00.000Z',
  elapsedSeconds: 2400,
  toolCallCount: 13,
  tokens: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, total: 1500 },
  costUsd: 0.016,
  burnRateUsdPerMin: 0.0004,
  ...over,
});

const RUNS = [
  run('whole'),
  run('unpriced', { partial: { unpricedTokens: 2_298_000 } }),
  run('unread', { partial: { unreadCalls: 1 } }),
  run('left-out', { partial: { leftOutSince: '2026-08-10T10:00:00.000Z' } }),
  run('unknown', { costUsd: null, burnRateUsdPerMin: null, partial: { unpricedTokens: 5 } }),
];

const costs = (runs: readonly SessionSummary[]) =>
  Object.fromEntries(runs.map((r) => [r.sessionId, [r.costUsd, r.burnRateUsdPerMin]]));

const SHOWN = {
  whole: [0.016, 0.0004],
  unpriced: [null, null],
  unread: [null, null],
  'left-out': [null, null],
  unknown: [null, null],
};

describe('a run of which only a part has a known cost', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('has no cost on the live board', () => {
    const { live } = validateLive({ generatedAt: '2026-08-10T10:41:00.000Z', live: RUNS });
    expect(costs(live)).toEqual(SHOWN);
    expect(live[1]!.partial, 'the mark stays for the pages that will read it').toEqual(
      RUNS[1]!.partial,
    );
  });

  it('has no cost among the runs of the overview', () => {
    expect(costs(validateOverview({ ...createEmptyOverview(7), live: RUNS }).live)).toEqual(SHOWN);
  });

  it('has no cost in the run list', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ sessions: RUNS, nextCursor: null }))),
    );
    expect(costs(await fetchSessions())).toEqual(SHOWN);
  });

  it('takes the cost from its whole run tree, which the run page adds up', async () => {
    const under = (parentSessionId: string) => ({ parentSessionId });
    const pages = [
      { sessions: [run('root'), run('beside', under('root')), run('other')], nextCursor: 'more' },
      {
        sessions: [
          run('below', under('part')),
          run('part', { ...under('root'), partial: { unreadCalls: 1 } }),
          run('under-other', under('other')),
          run('of-one-not-loaded', under('gone')),
        ],
        nextCursor: null,
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(pages.shift()))),
    );
    const whole = SHOWN.whole;
    const none = SHOWN.unread;
    expect(costs(await fetchSessions({ maxPages: 2 }))).toEqual({
      root: none,
      beside: none,
      part: none,
      below: none,
      other: whole,
      'under-other': whole,
      'of-one-not-loaded': whole,
    });
  });
});

describe('a change between two periods', () => {
  const PART = { unpricedTokens: 9_000 };
  const DELTA = { current: 5, previous: 10 };
  const shown = (delta: CostDelta | null, partial?: UsagePartial) => {
    const overview = createBaselineOverview(7);
    const { usage } = validateOverview({
      ...overview,
      usage: {
        ...overview.usage,
        partial,
        cost: { ...overview.usage.cost, delta },
        projects: overview.usage.projects.map((p) => ({ ...p, partial, costDelta: delta })),
      },
    });
    return [usage.cost.delta, ...usage.projects.map((p) => p.costDelta)];
  };

  it('is told only when both sums are whole', () => {
    const all = (delta: CostDelta | null) => shown(null).map(() => delta);
    expect(all(null).length).toBeGreaterThan(1);
    expect(shown(DELTA)).toEqual(all(DELTA));
    expect(shown(DELTA, PART)).toEqual(all({ current: 5, previous: null }));
    expect(shown({ ...DELTA, previousPartial: PART })).toEqual(all({ current: 5, previous: null }));
    expect(shown(null, PART)).toEqual(all(null));
  });
});
