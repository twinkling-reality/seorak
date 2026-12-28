// Shared pure formatters for Seorak's five compounding agentic performance stats.
// Strictly honest-empty: null -> '--', never fabricated zeros; zero em dashes,
// zero middots, explicit denominators everywhere.
import type { ContextDepthBandId, UndoKind, VerificationCheckKind } from '@seorak/types';

export const CONTEXT_BAND_LABELS: Readonly<Record<ContextDepthBandId, string>> = {
  lt_30k: '<30k',
  '30k_80k': '30k-80k',
  '80k_150k': '80k-150k',
  '150k_plus': '150k+',
};

export const CONTEXT_BAND_DESCRIPTIONS: Readonly<Record<ContextDepthBandId, string>> = {
  lt_30k: 'Under 30k cached tokens',
  '30k_80k': '30k to 80k cached tokens',
  '80k_150k': '80k to 150k cached tokens',
  '150k_plus': '150k+ cached tokens',
};

export const UNDO_KIND_LABELS: Readonly<Record<UndoKind, string>> = {
  'reset-hard': 'git reset --hard',
  restore: 'git restore',
  clean: 'git clean',
  revert: 'git revert',
};

export const VERIFICATION_KIND_LABELS: Readonly<Record<VerificationCheckKind, string>> = {
  test: 'Tests',
  typecheck: 'Typecheck',
  lint: 'Lint',
  build: 'Build',
};

export function fmtRatePct(rate: number | null, digits = 0): string {
  if (rate == null || !Number.isFinite(rate)) return '--';
  const pct = rate * 100;
  if (digits > 0) return `${pct.toFixed(digits)}%`;
  return pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
}

export function fmtRatio(value: number | null, suffix = 'x'): string {
  if (value == null || !Number.isFinite(value)) return '--';
  const rounded = value >= 10 ? value.toFixed(1) : value.toFixed(2).replace(/\.00$/, '');
  return `${rounded}${suffix}`;
}

export function fmtDecimal(value: number | null, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return '--';
  const fixed = value.toFixed(digits);
  return fixed.replace(/\.0+$/, '');
}

export function fmtDurationMs(ms: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '--';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1_000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) {
    return remSec > 0 && totalMin < 10 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  }
  const hrs = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`;
}

export function fmtMinutes(minutes: number | null): string {
  if (minutes == null || !Number.isFinite(minutes)) return '--';
  if (minutes < 1) return `${Math.max(1, Math.round(minutes * 60))}s`;
  if (minutes < 60) return `${fmtDecimal(minutes, 1)}m`;
  const hrs = Math.floor(minutes / 60);
  const rem = Math.round(minutes % 60);
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

export function fmtRatioDelta(current: number | null, previous: number | null): string | null {
  if (current == null || previous == null || !Number.isFinite(current) || !Number.isFinite(previous)) {
    return null;
  }
  const diff = current - previous;
  if (Math.abs(diff) < 0.05) return 'flat vs prior';
  const sign = diff > 0 ? '+' : '';
  return `${sign}${diff.toFixed(1)}x vs prior`;
}
