import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '@seorak/types';
import { createEmptyOverview } from '../../lib/apiSchemas.js';
import {
  answerLocallyFromGrounding,
  contextAwareSuggestions,
  sendGroundedQuestion,
} from '../groundedEngine.js';

describe('groundedEngine', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('compares two repos with clickable Compare citation and never fabricates missing survival', () => {
    const overview = createEmptyOverview(30);
    overview.usage.projects = [
      {
        repoId: 'repo_a',
        project: 'seorak',
        sessions: 8,
        costUsd: 12.5,
        lastEventAt: '2026-12-20T12:00:00.000Z',
        shipRate: 0.75,
        shipped: 6,
        shipDeterminable: 8,
        lineSurvival: null,
      } as unknown as (typeof overview.usage.projects)[number],
      {
        repoId: 'repo_b',
        project: 'atlas',
        sessions: 4,
        costUsd: null,
        lastEventAt: '2026-12-20T10:00:00.000Z',
        shipRate: null,
        shipped: 0,
        shipDeterminable: 0,
        lineSurvival: null,
      } as unknown as (typeof overview.usage.projects)[number],
    ];

    const res = answerLocallyFromGrounding(
      { message: 'Compare seorak vs atlas' },
      { overview, liveSessions: [], interventions: [] },
    );
    expect(res.mode).toBe('deterministic');
    expect(res.message.content).toContain('seorak');
    expect(res.message.content).toContain('atlas');
    expect(res.message.content).toContain('unpriced');
    expect(res.message.citations?.some((c) => c.route === 'compare' && c.compareRepoId === 'repo_b')).toBe(
      true,
    );
  });

  it('refuses control actions per ADR 008', () => {
    const overview = createEmptyOverview(7);
    const res = answerLocallyFromGrounding(
      { message: 'kill my claude session' },
      { overview, liveSessions: [], interventions: [] },
    );
    expect(res.message.content.toLowerCase()).toContain('observe-only');
  });

  it('tells running sessions from waiting ones in the control refusal and in the recap', () => {
    const overview = createEmptyOverview(7);
    overview.usage.totals.sessions = 3;
    overview.outcomes.endedCount = 2;
    overview.outcomes.activeCount = 1;
    const session: SessionSummary = {
      sessionId: 's-1',
      project: 'seorak',
      repoId: 'r-1',
      agent: 'claude-code',
      status: 'active',
      startedAt: '2026-12-20T10:00:00.000Z',
      lastEventAt: '2026-12-20T11:59:00.000Z',
      elapsedSeconds: 300,
      toolCallCount: 4,
      tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150 },
      costUsd: null,
      burnRateUsdPerMin: null,
    };
    const liveSessions: SessionSummary[] = [
      session,
      {
        ...session,
        sessionId: 's-2',
        project: 'atlas',
        awaitingInput: true,
        lastEventAt: '2026-12-20T10:05:00.000Z',
      },
    ];
    const ask = (message: string) =>
      answerLocallyFromGrounding({ message }, { overview, liveSessions, interventions: [] }).message;

    const refusal = ask('kill my claude session');
    expect(refusal.content).toContain('Right now 1 session is in flight. Waiting on you: atlas.');
    expect(refusal.citations?.[0]).toMatchObject({ value: '1 running' });
    const recap = ask('give me a recap');
    expect(recap.citations?.at(-1)).toMatchObject({ signalId: 'live-sessions', value: '1 running' });
    expect(recap.content).toBe(
      'Over the last 7 days: 3 sessions. 1 session running right now. Waiting on you: atlas.',
    );
  });

  it('surfaces 402/503 quota or kill-switch refusals honestly instead of masking them', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          outcome: 'disabled',
          error: 'chat unavailable',
          detail: 'Chat is turned off right now. Nothing else is affected.',
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      ),
    );
    const res = await sendGroundedQuestion(
      { message: 'What did I spend?' },
      { overview: createEmptyOverview(7), liveSessions: [], interventions: [] },
    );
    expect(res.message.content).toContain('turned off right now');
  });

  it('tailors suggestions to active view and plane mode', () => {
    const fp = contextAwareSuggestions('footprint', { isLocalPlane: true });
    expect(fp.some((q) => q.toLowerCase().includes('disk'))).toBe(true);
    const proj = contextAwareSuggestions('project', { projectName: 'seorak' });
    expect(proj.some((q) => q.includes('seorak'))).toBe(true);
  });
});
