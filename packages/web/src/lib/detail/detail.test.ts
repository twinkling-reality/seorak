import { describe, expect, it } from 'vitest';

import {
  hasPriorPeriodDelta,
  periodChangePct,
} from './periodDelta.js';
import { aggregateSessionsByDow } from './activityRollups.js';
import { groupFiredByKind, thresholdCards } from './interventionDisplay.js';
import { DEFAULT_THRESHOLDS, type Intervention } from '@seorak/types';

describe('detail/periodDelta', () => {
  it('hasPriorPeriodDelta is false when previous is null', () => {
    expect(hasPriorPeriodDelta({ current: 10, previous: null })).toBe(false);
  });

  it('periodChangePct computes signed percent', () => {
    expect(periodChangePct(15, 10)).toBe(50);
    expect(periodChangePct(8, 10)).toBe(-20);
  });
});

describe('detail/activityRollups', () => {
  it('aggregateSessionsByDow sums hourly buckets', () => {
    const rows = aggregateSessionsByDow([
      { dow: 1, hour: 9, sessions: 3 },
      { dow: 1, hour: 14, sessions: 2 },
      { dow: 3, hour: 10, sessions: 5 },
    ]);
    expect(rows[0]).toEqual({ dow: 1, sessions: 5 });
    expect(rows[1]).toEqual({ dow: 3, sessions: 5 });
  });
});

describe('detail/interventionDisplay', () => {
  it('groupFiredByKind counts by signal', () => {
    const fired = [
      { kind: 'cost_spike' },
      { kind: 'went_cold' },
      { kind: 'cost_spike' },
    ] as Intervention[];
    const grouped = groupFiredByKind(fired);
    expect(grouped[0]).toMatchObject({ kind: 'cost_spike', count: 2 });
  });

  it('thresholdCards formats full_machine with "and" joiner and stuck_loop with "or"', () => {
    const cards = thresholdCards(DEFAULT_THRESHOLDS);
    const fullMachine = cards.find((c) => c.kind === 'full_machine');
    const machineMemory = cards.find((c) => c.kind === 'machine_memory');
    const stuckLoop = cards.find((c) => c.kind === 'stuck_loop');
    const fileCollision = cards.find((c) => c.kind === 'file_collision');
    const staleVerification = cards.find((c) => c.kind === 'stale_verification');
    expect(fullMachine).toMatchObject({
      label: 'Machine already full',
      value: 'load at one full set of cores and a 2-core command',
    });
    expect(machineMemory).toMatchObject({
      label: 'Memory pressure',
      value: '4 GiB memory reserve or 256 MiB/min swap growth',
    });
    expect(stuckLoop?.value).toContain(' or ');
    expect(fileCollision).toMatchObject({
      label: 'File collision',
      value: 'Event-driven',
    });
    expect(staleVerification).toMatchObject({
      label: 'Stale verification',
      value: '1 unverified edit',
    });

    const pluralCards = thresholdCards({ ...DEFAULT_THRESHOLDS, staleVerificationEdits: 3 });
    expect(pluralCards.find((c) => c.kind === 'stale_verification')?.value).toBe(
      '3 unverified edits',
    );
  });
});
