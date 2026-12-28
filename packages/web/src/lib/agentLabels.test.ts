import { describe, expect, it } from 'vitest';
import { CAPABILITY_REGISTRY, resolveToolMonogram } from '@seorak/types';
import {
  formatAgentLabel,
  formatHonestAgentCost,
  formatHonestAgentTokens,
  getAgentDisplay,
} from './agentLabels.js';

describe('agentLabels', () => {
  it('resolves canonical v2 display labels and distinct monograms matching resolveToolMonogram', () => {
    expect(formatAgentLabel('claude-code')).toBe('Claude Code');
    expect(formatAgentLabel('codex')).toBe('Codex');
    expect(formatAgentLabel('antigravity')).toBe('Antigravity');
    expect(formatAgentLabel('gemini-cli')).toBe('Gemini CLI');
    expect(formatAgentLabel('cursor')).toBe('Cursor');
    expect(formatAgentLabel('opencode')).toBe('OpenCode');

    const monograms = Object.keys(CAPABILITY_REGISTRY).map((id) => {
      const monogram = getAgentDisplay(id).monogram;
      expect(monogram).toBe(resolveToolMonogram(id));
      return monogram;
    });
    expect(new Set(monograms).size).toBe(monograms.length);
  });

  it('never renders $0.00 for Cursor or null-cost sessions', () => {
    const cursorNull = formatHonestAgentCost(null, 'cursor');
    expect(cursorNull).toEqual({
      text: 'reports no cost',
      empty: true,
      reason: 'no-capability',
    });

    const cursorZero = formatHonestAgentCost(0, 'cursor', CAPABILITY_REGISTRY.cursor);
    expect(cursorZero.empty).toBe(true);
    expect(cursorZero.text).not.toContain('$0');

    const unpricedClaude = formatHonestAgentCost(null, 'claude-code');
    expect(unpricedClaude).toEqual({
      text: 'unpriced',
      empty: true,
      reason: 'unpriced',
    });

    const measuredGemini = formatHonestAgentCost(3.45, 'gemini-cli');
    expect(measuredGemini).toEqual({
      text: '$3.45',
      empty: false,
      reason: 'measured',
    });
  });

  it('never renders 0 tokens as a measured count for Cursor', () => {
    expect(formatHonestAgentTokens(0, 'cursor')).toEqual({
      text: 'not reported',
      empty: true,
      reason: 'no-capability',
    });
    expect(formatHonestAgentTokens(250_000, 'antigravity')).toEqual({
      text: '250.0K',
      empty: false,
      reason: 'measured',
    });
  });

  it('falls back cleanly for custom external orchestrator ids from open ingest', () => {
    const custom = getAgentDisplay('salidium-runner');
    expect(custom.label).toBe('Salidium Runner');
    expect(custom.monogram).toBe('SR');
  });
});
