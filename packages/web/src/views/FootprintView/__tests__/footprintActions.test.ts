import { describe, expect, it } from 'vitest';
import { readGroup as sharedReadGroup, rowOffer as sharedRowOffer, type ResourceRow } from '@seorak/types';

import { isWellFormedRequest } from '../../../lib/footprint/footprintClient.js';
import { FIXTURE_LEAKS, FIXTURE_RESOURCES } from '../../../lib/footprint/footprintFixtures.js';
import {
  leakRequest,
  needsConfirm,
  readGroup,
  rowButtons,
  rowOffer,
  rowRequest,
} from '../footprintActions.js';

function row(label: string): ResourceRow {
  const found = FIXTURE_RESOURCES.find((r) => r.label === label);
  if (!found) throw new Error(label);
  return found;
}

const SAFE = row('node_modules');
const REVIEW = row('.codex/worktrees/reads-actions');
const PROTECTED = row('Antigravity brain folders');
const PENDING = row('packages/web/dist-dashboard');
const LIVE = FIXTURE_RESOURCES.find((r) => r.owner.state === 'live')!;
const PREVENT_ONLY = row('Playwright MCP server, one per open session');
const FIX_ONLY = row('.claude/worktrees/adr-011');

describe('rowButtons', () => {
  it('offers the fix and prevent its fields name', () => {
    expect(rowButtons(SAFE)).toEqual({ fix: 'clean', prevent: 'auto', disabled: false });
  });

  it('offers nothing on a protected row', () => {
    expect(rowButtons(PROTECTED)).toEqual({ fix: null, prevent: null, disabled: true });
  });

  it('offers no button for a null field', () => {
    expect(rowButtons(LIVE).fix).toBeNull();
    expect(rowButtons(PREVENT_ONLY)).toEqual({ fix: null, prevent: 'config_change', disabled: false });
  });

  it('disables both buttons while a request is pending', () => {
    expect(rowButtons(PENDING)).toEqual({ fix: 'clean', prevent: 'auto', disabled: true });
  });

  it('reads the shared rowOffer rule from @seorak/types so the web and CLI cannot disagree (U7d Q9)', () => {
    expect(rowOffer).toBe(sharedRowOffer);
    expect(rowButtons({ ...REVIEW, reasons: [] })).toEqual({ fix: null, prevent: null, disabled: true });
    expect(rowButtons({ ...REVIEW, reasons: ['source'] } as ResourceRow)).toEqual({
      fix: null,
      prevent: null,
      disabled: true,
    });
  });
});

describe('needsConfirm', () => {
  it('is one press for a safe item and a confirm for a needs-review item', () => {
    expect(needsConfirm(SAFE)).toBe(false);
    expect(needsConfirm(REVIEW)).toBe(true);
  });
});

describe('rowRequest', () => {
  it('asks a safe fix with nothing acknowledged', () => {
    expect(rowRequest(SAFE, 'clean', [])).toEqual({
      action: 'clean',
      resourceRef: SAFE.resourceRef,
      fingerprint: SAFE.fingerprint,
      acknowledged: [],
    });
  });

  it('asks a needs-review fix only with every reason acknowledged', () => {
    expect(rowRequest(REVIEW, 'trash', ['unmerged', 'unpushed'])).toBeNull();
    expect(rowRequest(REVIEW, 'trash', ['dirty', 'unmerged', 'unpushed'])).toEqual({
      action: 'trash',
      resourceRef: REVIEW.resourceRef,
      fingerprint: REVIEW.fingerprint,
      acknowledged: ['unmerged', 'unpushed', 'dirty'],
    });
  });

  it('refuses a needs-review fix unless the ticked reasons are exactly the row\'s', () => {
    const all = ['unmerged', 'unpushed', 'dirty'] as const;
    // One missing.
    expect(rowRequest(REVIEW, 'trash', ['unpushed', 'dirty'])).toBeNull();
    // One the row does not have: the ticks describe some other reading of it.
    expect(rowRequest(REVIEW, 'trash', [...all, 'only_copy'])).toBeNull();
    // None at all.
    expect(rowRequest(REVIEW, 'trash', [])).toBeNull();
    // Any order of exactly the row's reasons is the row's reasons, sent in row order.
    expect(rowRequest(REVIEW, 'trash', ['dirty', 'unpushed', 'unmerged'])?.acknowledged).toEqual([...all]);
  });

  it('never asks a needs-review item that carries no needs-review reason', () => {
    const bare = { ...REVIEW, reasons: [] };
    expect(rowRequest(bare, REVIEW.fix!, [])).toBeNull();
    const onlyProtective = { ...REVIEW, reasons: ['source'] } as ResourceRow;
    expect(rowRequest(onlyProtective, REVIEW.fix!, [])).toBeNull();
  });

  it('refuses a safe item that arrives with ticked reasons', () => {
    expect(rowRequest(SAFE, 'clean', ['dirty'])).toBeNull();
  });

  it('refuses the fix of a row whose fix is null, whatever is ticked', () => {
    const reasons = PREVENT_ONLY.reasons as never;
    expect(PREVENT_ONLY.fix).toBeNull();
    expect(rowRequest(PREVENT_ONLY, 'trash', reasons)).toBeNull();
    expect(rowRequest(PREVENT_ONLY, 'clean', reasons)).toBeNull();
    expect(rowRequest(PREVENT_ONLY, 'config_change', reasons)).toMatchObject({ action: 'config_change' });
  });

  it('refuses the prevent of a row whose prevent is null', () => {
    expect(FIX_ONLY.prevent).toBeNull();
    expect(rowRequest(FIX_ONLY, 'auto', [])).toBeNull();
    expect(rowRequest(FIX_ONLY, 'fix_at_source', [])).toBeNull();
    expect(rowRequest(FIX_ONLY, 'remove_worktree', [])).toMatchObject({ action: 'remove_worktree' });
  });

  it('refuses every action on a protected row, ticked or not', () => {
    for (const action of ['clean', 'trash', 'stop', 'auto', 'fix_at_source'] as const) {
      expect(rowRequest(PROTECTED, action, [])).toBeNull();
      expect(rowRequest(PROTECTED, action, PROTECTED.reasons as never)).toBeNull();
    }
  });

  it('never asks an action the row does not offer', () => {
    expect(rowRequest(SAFE, 'trash', [])).toBeNull();
    expect(rowRequest(SAFE, 'fix_at_source', [])).toBeNull();
    expect(rowRequest(PROTECTED, 'clean', [])).toBeNull();
    expect(rowRequest(PENDING, 'clean', [])).toBeNull();
  });

  it('asks the prevent action the row names', () => {
    expect(rowRequest(SAFE, 'auto', [])).toMatchObject({ action: 'auto', resourceRef: SAFE.resourceRef });
  });

  it('builds requests the client accepts', () => {
    expect(isWellFormedRequest(rowRequest(SAFE, 'clean', [])!)).toBe(true);
    expect(isWellFormedRequest(rowRequest(REVIEW, 'trash', [...REVIEW.reasons] as never)!)).toBe(true);
  });
});

describe('leakRequest', () => {
  it('asks Fix at Source for a finding the plane offers it on', () => {
    const open = FIXTURE_LEAKS.find((l) => l.prevent === 'fix_at_source')!;
    const request = leakRequest(open);
    expect(request).toEqual({
      action: 'fix_at_source',
      leakRef: open.leakRef,
      fingerprint: open.fingerprint,
      acknowledged: [],
    });
    expect(isWellFormedRequest(request!)).toBe(true);
  });

  it('asks nothing for a finding the plane offers no Prevent for, whatever its status', () => {
    for (const leak of FIXTURE_LEAKS) {
      for (const status of ['open', 'fix_pending', 'fixed'] as const) expect(leakRequest({ ...leak, status, prevent: null })).toBeNull();
    }
  });

  it('follows only the served field: the plane, not the page, decides what a status offers', () => {
    const pending = FIXTURE_LEAKS.find((l) => l.status === 'fix_pending')!;
    expect(pending.prevent).toBeNull();
    expect(leakRequest({ ...pending, prevent: 'fix_at_source' })).toMatchObject({ action: 'fix_at_source', leakRef: pending.leakRef });
  });
});

describe('readGroup', () => {
  it('is the shared reader seorak reclaim plan reads a group with too, from @seorak/types', () => {
    expect(readGroup).toBe(sharedReadGroup);
  });

  const GROUP = row('$TMP/live-git-*');

  it('reads the four keys of a group: its counts, the eligible count, and the bytes those hold', () => {
    expect(readGroup(GROUP)).toEqual({
      members: 31_511,
      measuredMembers: 15_577,
      eligible: 12_040,
      eligibleBytes: 17_300_000_000,
    });
  });

  it('reads a count of none with no bytes, and a count not established as null for both', () => {
    expect(readGroup(row('$TMP/pytest-*'))).toEqual({
      members: 46,
      measuredMembers: 46,
      eligible: 0,
      eligibleBytes: 0,
    });
    expect(readGroup(row('$TMP/audit-*'))).toEqual({
      members: 2_204,
      measuredMembers: 1_930,
      eligible: null,
      eligibleBytes: null,
    });
    expect(readGroup(row('other temp entries'))).toEqual({
      members: 812,
      measuredMembers: 812,
      eligible: null,
      eligibleBytes: null,
    });
  });

  it('reads its bounds inclusive: every member measured, every measured member eligible, an eligible member of 0 bytes', () => {
    const whole = { members: 2, measuredMembers: 2, eligible: 2, eligibleBytes: 0 };
    expect(readGroup({ ...GROUP, group: whole })).toEqual(whole);
    const empty = { members: 0, measuredMembers: 0, eligible: 0, eligibleBytes: 0 };
    expect(readGroup({ ...GROUP, group: empty })).toEqual(empty);
  });

  it('reads null for a row that is no group', () => {
    expect(readGroup(row('node_modules'))).toBeNull();
  });
});

describe('temp group rows', () => {
  const GROUP = row('$TMP/live-git-*');
  const OTHER = row('other temp entries');

  it('offer the fix a readable group names', () => {
    expect(rowButtons(GROUP)).toEqual({ fix: 'clean', prevent: null, disabled: false });
    expect(rowRequest(GROUP, 'clean', [])).toMatchObject({ action: 'clean', resourceRef: GROUP.resourceRef });
  });

  it('offer nothing where a readable group names no fix, as for any row', () => {
    for (const label of ['$TMP/pytest-*', '$TMP/audit-*']) {
      const group = row(label);
      expect(rowButtons(group), label).toEqual({ fix: null, prevent: null, disabled: false });
      expect(rowRequest(group, 'clean', [...group.reasons] as never), label).toBeNull();
    }
  });

  it('offer nothing on other temp entries', () => {
    expect(rowButtons(OTHER)).toMatchObject({ fix: null, prevent: null });
    expect(rowRequest(OTHER, 'trash', [...OTHER.reasons] as never)).toBeNull();
  });

  // Each case breaks one rule; everything else in it is a group the view reads.
  const FOUR = { members: 3, measuredMembers: 2, eligible: 1, eligibleBytes: 10 };

  it.each([
    ['empty', {}],
    ['missing a count', { members: 3, eligible: null, eligibleBytes: null }],
    ['the two counts alone, as a plane before eligible counts sends them', { members: 3, measuredMembers: 1 }],
    ['no eligible bytes', { members: 3, measuredMembers: 2, eligible: 1 }],
    ['no eligible count', { members: 3, measuredMembers: 2, eligibleBytes: 10 }],
    ['a misspelt key in place of one', { members: 3, measuredMembers: 2, eligible: 1, eligibleByte: 10 }],
    ['a field this view does not know', { ...FOUR, oldestBornAt: 1 }],
    ['a field that sorts after the counts', { ...FOUR, zeta: 1 }],
    ['a field that sorts before the counts', { ...FOUR, aardvark: 1 }],
    ['a negative count', { members: -1, measuredMembers: 0, eligible: null, eligibleBytes: null }],
    ['more measured than members', { ...FOUR, members: 1 }],
    ['a fractional count', { ...FOUR, members: 3.5 }],
    ['a string count', { ...FOUR, members: '3' }],
    ['more eligible than measured', { ...FOUR, eligible: 3 }],
    ['a negative eligible count', { ...FOUR, eligible: -1 }],
    ['a fractional eligible count', { ...FOUR, eligible: 1.5 }],
    ['a string eligible count', { ...FOUR, eligible: '1' }],
    ['negative eligible bytes', { ...FOUR, eligibleBytes: -10 }],
    ['fractional eligible bytes', { ...FOUR, eligibleBytes: 10.5 }],
    ['eligible bytes as a string', { ...FOUR, eligibleBytes: '10' }],
    ['eligible bytes past a safe integer', { ...FOUR, eligibleBytes: 2 ** 53 }],
    ['a count with null bytes', { ...FOUR, eligibleBytes: null }],
    ['bytes with a null count', { ...FOUR, eligible: null }],
    ['no bytes with a null count', { ...FOUR, eligible: null, eligibleBytes: 0 }],
    ['none eligible yet bytes above 0', { ...FOUR, eligible: 0, eligibleBytes: 10 }],
    ['the pair present but undefined', { ...FOUR, eligible: undefined, eligibleBytes: undefined }],
  ])('offer nothing on a group this view cannot read: %s', (_label, group) => {
    const odd = { ...GROUP, group } as unknown as ResourceRow;
    expect(readGroup(odd)).toBe('unreadable');
    expect(rowButtons(odd)).toEqual({ fix: null, prevent: null, disabled: true });
    expect(rowRequest(odd, 'clean', [])).toBeNull();
  });
});
