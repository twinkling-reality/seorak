import { describe, expect, it } from 'vitest';
import {
  FOOTPRINT_LAYERS,
  LEAK_REF_PATTERN,
  RESOURCE_FINGERPRINT_PATTERN,
  RESOURCE_NEEDS_REVIEW_REASONS,
  RESOURCE_PROTECTED_REASONS,
  RESOURCE_READ_LIMITS,
  RESOURCE_REF_PATTERN,
  RESOURCE_SAFE_REASONS,
  REQUEST_REF_PATTERN,
  type LayerTotals,
} from '@seorak/types';

import { footprintFixtures } from '../footprintFixtures.js';
import { isFootprintReading, isLeakFinding, isResourceRow } from '../footprintClient.js';

const { footprint, resources, leaks } = footprintFixtures;

function allTotals(): LayerTotals[] {
  return [
    ...footprint.projects.flatMap((p) => FOOTPRINT_LAYERS.map((layer) => p.layers[layer])),
    ...footprint.machine.layers.map((l) => l.totals),
  ];
}

describe('footprint fixtures', () => {
  it('pass the same shape checks the client applies to a real read', () => {
    expect(isFootprintReading(footprint)).toBe(true);
    for (const row of resources) expect(isResourceRow(row), row.label).toBe(true);
    for (const leak of leaks) expect(isLeakFinding(leak), leak.pattern).toBe(true);
  });

  it('a leak finding carries what it offers: Fix at Source or nothing', () => {
    const [leak] = leaks;
    expect(isLeakFinding({ ...leak, prevent: null })).toBe(true);
    expect(isLeakFinding({ ...leak, prevent: 'fix_at_source' })).toBe(true);
    expect(isLeakFinding({ ...leak, prevent: 'auto' })).toBe(false);
    const { prevent: _prevent, ...without } = leak!;
    expect(isLeakFinding(without)).toBe(false);
    // The fixtures show both: one finding offers Fix at Source, one offers nothing.
    expect(leaks.map((l) => l.prevent)).toEqual(['fix_at_source', null]);
  });

  it('use well-formed opaque refs and fingerprints, each unique', () => {
    const refs = resources.map((r) => r.resourceRef);
    expect(new Set(refs).size).toBe(refs.length);
    for (const row of resources) {
      expect(row.resourceRef).toMatch(RESOURCE_REF_PATTERN);
      expect(row.fingerprint).toMatch(RESOURCE_FINGERPRINT_PATTERN);
      if (row.pending) expect(row.pending.requestRef).toMatch(REQUEST_REF_PATTERN);
    }
    for (const leak of leaks) {
      expect(leak.leakRef).toMatch(LEAK_REF_PATTERN);
      expect(leak.fingerprint).toMatch(RESOURCE_FINGERPRINT_PATTERN);
      expect(leak.tracedTo.sessionRefs.length).toBeLessThanOrEqual(
        RESOURCE_READ_LIMITS.leakSessionRefsMax,
      );
    }
  });

  it('keep each state to its own reasons, as the classifier does', () => {
    for (const row of resources) {
      if (row.state === 'safe') {
        expect(row.reasons).toHaveLength(1);
        expect(RESOURCE_SAFE_REASONS).toContain(row.reasons[0]);
      } else if (row.state === 'needs_review') {
        expect(row.reasons.length).toBeGreaterThan(0);
        for (const reason of row.reasons) expect(RESOURCE_NEEDS_REVIEW_REASONS).toContain(reason);
      } else {
        expect(row.reasons.length).toBeGreaterThan(0);
        for (const reason of row.reasons) expect(RESOURCE_PROTECTED_REASONS).toContain(reason);
        expect(row.fix).toBeNull();
        expect(row.prevent).toBeNull();
      }
    }
  });

  it('never offer a fix on an item whose owner is live', () => {
    for (const row of resources.filter((r) => r.owner.state === 'live')) {
      expect(row.fix).toBeNull();
    }
  });

  it('cover every case the view has to draw', () => {
    const states = new Set(resources.map((r) => r.state));
    expect(states).toEqual(new Set(['safe', 'needs_review', 'protected']));
    expect(resources.some((r) => r.pending !== null)).toBe(true);
    expect(resources.some((r) => r.bytes.private === null)).toBe(true);
    expect(resources.some((r) => r.state === 'needs_review' && r.reasons.length >= 2)).toBe(true);
    expect(resources.some((r) => r.scope === 'machine')).toBe(true);
    // Temp groups: one that offers its fix, and the catch-all that offers nothing.
    expect(resources.some((r) => r.group !== null && r.fix !== null)).toBe(true);
    expect(
      resources.some((r) => r.group !== null && r.group.measuredMembers < r.group.members),
    ).toBe(true);
    // Every count a group can carry: some eligible, none, and none established on a matched group.
    expect(resources.some((r) => r.group !== null && r.group.eligible !== null && r.group.eligible >= 1)).toBe(true);
    expect(resources.some((r) => r.group !== null && r.group.eligible === 0)).toBe(true);
    expect(
      resources.some((r) => r.group !== null && r.group.eligible === null && r.label !== 'other temp entries'),
    ).toBe(true);
    expect(footprint.machine.layers.some((l) => l.kind === 'temp_dir' && l.totals.unmeasuredItems > 0)).toBe(true);
    expect(footprint.drained.some((d) => d.layer === 'temp_dir')).toBe(true);
    expect(resources.some((r) => r.fix === null && r.state !== 'protected')).toBe(true);
    expect(new Set(resources.map((r) => r.fix).filter(Boolean))).toEqual(
      new Set(['clean', 'trash', 'remove_worktree', 'stop', 'clear_lock']),
    );
    expect(new Set(resources.map((r) => r.prevent).filter(Boolean))).toEqual(
      new Set(['auto', 'fix_at_source', 'disable_supervisor', 'config_change']),
    );
    expect(allTotals().some((t) => t.unmeasuredItems > 0 && t.privateBytes !== null)).toBe(true);
    expect(allTotals().some((t) => t.privateBytes === null)).toBe(true);
    expect(new Set(leaks.map((l) => l.status)).size).toBeGreaterThanOrEqual(2);
  });

  it('only leave a total null when its layer has items and none is measured', () => {
    for (const totals of allTotals()) {
      expect(totals.unmeasuredItems).toBeLessThanOrEqual(totals.items);
      if (totals.privateBytes === null) {
        expect(totals.items).toBeGreaterThan(0);
        expect(totals.unmeasuredItems).toBe(totals.items);
      }
      if (totals.items === 0) expect(totals.privateBytes).toBe(0);
    }
  });

  it('carry no paths: labels are repo-relative, tool-relative, or a temp prefix', () => {
    for (const row of resources) {
      expect(row.label.startsWith('/')).toBe(false);
      expect(row.label.startsWith('~')).toBe(false);
      expect(row.label.length).toBeLessThanOrEqual(RESOURCE_READ_LIMITS.labelCharacters);
    }
    for (const leak of leaks) {
      expect(leak.pattern.startsWith('/')).toBe(false);
      expect(leak.pattern.length).toBeLessThanOrEqual(RESOURCE_READ_LIMITS.patternCharacters);
    }
  });
});

describe('temp group fixtures', () => {
  it('give every row a group field, null outside temp groups', () => {
    for (const row of resources) {
      expect(row, row.label).toHaveProperty('group');
      if (row.group === null) continue;
      expect(row.kind).toBe('temp_dir');
      expect(row.group.measuredMembers).toBeLessThanOrEqual(row.group.members);
    }
  });

  it('never offer anything on other temp entries, and never give them a count', () => {
    const other = resources.find((r) => r.label === 'other temp entries')!;
    expect(other.group).not.toBeNull();
    expect(other.group).toMatchObject({ eligible: null, eligibleBytes: null });
    expect(other.fix).toBeNull();
    expect(other.prevent).toBeNull();
  });

  it('give every group the four keys the plane sends, holding its invariants', () => {
    const groups = resources.filter((r) => r.group !== null);
    expect(groups.length).toBeGreaterThan(0);
    for (const row of groups) {
      const group = row.group!;
      expect(Object.keys(group).sort(), row.label).toEqual([
        'eligible',
        'eligibleBytes',
        'measuredMembers',
        'members',
      ]);
      expect(Number.isSafeInteger(group.members), row.label).toBe(true);
      expect(Number.isSafeInteger(group.measuredMembers), row.label).toBe(true);
      expect(group.measuredMembers, row.label).toBeGreaterThanOrEqual(0);
      expect(group.measuredMembers, row.label).toBeLessThanOrEqual(group.members);
      // The count and its bytes are null together, or whole together.
      expect(group.eligible === null, row.label).toBe(group.eligibleBytes === null);
      if (group.eligible === null || group.eligibleBytes === null) continue;
      expect(Number.isSafeInteger(group.eligible), row.label).toBe(true);
      expect(Number.isSafeInteger(group.eligibleBytes), row.label).toBe(true);
      expect(group.eligible, row.label).toBeGreaterThanOrEqual(0);
      expect(group.eligible, row.label).toBeLessThanOrEqual(group.measuredMembers);
      expect(group.eligibleBytes, row.label).toBeGreaterThanOrEqual(0);
      if (group.eligible === 0) expect(group.eligibleBytes, row.label).toBe(0);
      // Eligible members are measured ones, so their bytes sit inside the floor.
      expect(group.eligibleBytes, row.label).toBeLessThanOrEqual(row.bytes.private ?? 0);
    }
  });

  it('keep every group to a state the plane classifies a group in', () => {
    // classifyGroup (decision 4, group rows): safe with at least one eligible
    // member, offered clean; needs_review with none, held back by a process or
    // the quiet window; and with no count, needs_review unverified, the other
    // temp entries, or protected. A group never offers a prevent.
    for (const row of resources.filter((r) => r.group !== null)) {
      const group = row.group!;
      expect(row.kind, row.label).toBe('temp_dir');
      expect(row.prevent, row.label).toBeNull();
      if (row.state === 'safe') {
        expect(row.reasons, row.label).toEqual(['unreferenced_temp']);
        expect(row.fix, row.label).toBe('clean');
        expect(row.owner.state, row.label).not.toBe('live');
        expect(group.eligible, row.label).toBeGreaterThanOrEqual(1);
      } else if (group.eligible === 0) {
        expect(row.state, row.label).toBe('needs_review');
        expect(row.fix, row.label).toBeNull();
        expect(row.reasons.length, row.label).toBeGreaterThan(0);
        for (const reason of row.reasons) expect(['in_use', 'recently_active'], row.label).toContain(reason);
      } else {
        expect(group.eligible, row.label).toBeNull();
        expect(row.fix, row.label).toBeNull();
        if (row.state === 'protected') {
          for (const reason of row.reasons) expect(RESOURCE_PROTECTED_REASONS, row.label).toContain(reason);
        } else {
          expect(row.state, row.label).toBe('needs_review');
          expect(row.reasons, row.label).toEqual(
            row.label === 'other temp entries' ? ['owner_unknown'] : ['unverified'],
          );
        }
      }
    }
  });
});
