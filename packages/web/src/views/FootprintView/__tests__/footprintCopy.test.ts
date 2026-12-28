import { describe, expect, it } from 'vitest';
import {
  ACTION_EFFECT as SHARED_ACTION_EFFECT,
  CONFIRM_WORDS as SHARED_CONFIRM_WORDS,
  FOOTPRINT_MACHINE_KINDS,
  RESOURCE_FIX_ACTIONS,
  RESOURCE_FIX_VIAS,
  RESOURCE_PREVENT_ACTIONS,
  RESOURCE_REASONS,
  RESOURCE_STATES,
  FIX_VIA_EFFECT as SHARED_FIX_VIA_EFFECT,
  fixLabel as sharedFixLabel,
  formatBytes as sharedFormatBytes,
  groupLine as sharedGroupLine,
  rowSize as sharedRowSize,
  toolWords as sharedToolWords,
  lastOutcomeWords as sharedLastOutcomeWords,
  readLastOutcome as sharedReadLastOutcome,
  type LayerTotals,
  type ResourceRow,
} from '@seorak/types';

import {
  ACTION_EFFECT,
  CONFIRM_WORDS,
  DRAINED_LAYER_WORDS,
  FIX_LABELS,
  FIX_VIA_EFFECT,
  PREVENT_LABELS,
  REASON_WORDS,
  REFUSAL_WORDS,
  STATE_WORDS,
  fixLabel,
  formatBytes,
  groupLine,
  lastOutcomeWords,
  layerCell,
  machineKindWords,
  ownerWords,
  percent,
  readLastOutcome,
  rowSize,
  sourceWords,
  toolWords,
} from '../footprintCopy.js';
import { FIXTURE_RESOURCES } from '../../../lib/footprint/footprintFixtures.js';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

function totals(partial: Partial<LayerTotals>): LayerTotals {
  return {
    privateBytes: 0,
    safeBytes: 0,
    needsReviewBytes: 0,
    items: 0,
    unmeasuredItems: 0,
    approvedItems: 0,
    ...partial,
  };
}

describe('formatBytes', () => {
  it('reads in the units the rest of the app uses', () => {
    expect(formatBytes(2 * GIB)).toBe('2 GB');
    expect(formatBytes(1.25 * GIB)).toBe('1.3 GB');
    expect(formatBytes(412 * MIB)).toBe('412 MB');
    expect(formatBytes(300 * 1024)).toBe('0.3 MB');
    expect(formatBytes(12)).toBe('<0.1 MB');
    expect(formatBytes(0)).toBe('0 MB');
  });

  it('is the shared formatter, and says every size exactly as it did before it moved', () => {
    expect(formatBytes).toBe(sharedFormatBytes);
    // The web's own formatter as it stood before the move to @seorak/types, word for word.
    const before = (bytes: number): string => {
      const gigabytes = (value: number | null | undefined, decimals = 1): string => {
        if (value == null || !Number.isFinite(value)) return '--';
        if (value <= 0) return '0 GB';
        const gb = value / GIB;
        const scale = 10 ** decimals;
        const rounded = Math.round(gb * scale) / scale;
        if (rounded === 0) return `<${(1 / scale).toFixed(decimals)} GB`;
        if (Number.isInteger(rounded)) return `${rounded.toFixed(0)} GB`;
        return `${rounded.toFixed(decimals)} GB`;
      };
      if (bytes >= GIB) return gigabytes(bytes);
      if (bytes <= 0) return '0 MB';
      const mb = bytes / MIB;
      if (mb >= 10) return `${Math.round(mb)} MB`;
      const tenth = Math.round(mb * 10) / 10;
      return tenth === 0 ? '<0.1 MB' : `${tenth} MB`;
    };
    const sizes = [-1, 0, 1, 12, 52_428, 52_429, 104_857, 1_000_000, 300 * 1024, 9.94 * MIB, 9.95 * MIB, 10 * MIB - 1, 10 * MIB, 412.5 * MIB];
    for (let bytes = GIB - 2; bytes <= GIB + 2; bytes += 1) sizes.push(bytes);
    for (let tenth = 1; tenth <= 30_000; tenth += 7) {
      // Each tenth of a GB, a byte under it, and the half-tenth where rounding turns.
      sizes.push(Math.round((tenth / 10) * GIB) - 1, Math.round((tenth / 10) * GIB), Math.round(((tenth + 0.5) / 10) * GIB));
    }
    sizes.push(200_000_000_000, 2_000_000_000_000, Number.MAX_SAFE_INTEGER, Number.POSITIVE_INFINITY);
    for (const bytes of sizes) expect([bytes, formatBytes(bytes)]).toEqual([bytes, before(bytes)]);
    // The one change: a size that is no finite number now reads "--", as positive infinity always did, never "NaN MB" or "0 MB".
    expect([before(Number.NaN), before(Number.NEGATIVE_INFINITY)]).toEqual(['NaN MB', '0 MB']);
    expect([formatBytes(Number.NaN), formatBytes(Number.NEGATIVE_INFINITY)]).toEqual(['--', '--']);
  });
});

describe('layerCell', () => {
  it('says not measured, never 0, when the total is null', () => {
    const cell = layerCell(totals({ privateBytes: null, items: 3, unmeasuredItems: 3 }));
    expect(cell.value).toBe('not measured');
    expect(cell.note).toBe('3 items');
  });

  it('reads a total that leaves items out as a floor', () => {
    const cell = layerCell(totals({ privateBytes: 2 * GIB, items: 4, unmeasuredItems: 1 }));
    expect(cell.value).toBe('at least 2 GB');
    expect(cell.note).toBe('1 not measured');
  });

  it('gives an exact size only when every item is measured', () => {
    const cell = layerCell(totals({ privateBytes: 2 * GIB, safeBytes: GIB, items: 4 }));
    expect(cell.value).toBe('2 GB');
    expect(cell.note).toBe('1 GB reclaimable');
  });

  it('says none for an empty layer', () => {
    expect(layerCell(totals({})).value).toBe('none');
  });

  it('never notes "0 MB reclaimable"', () => {
    expect(layerCell(totals({ privateBytes: 2 * GIB, safeBytes: 0, items: 2 })).note).toBeNull();
    expect(layerCell(totals({ privateBytes: 2 * GIB, safeBytes: null, items: 2 })).note).toBeNull();
  });
});

describe('rowSize', () => {
  it('never shows an unmeasured item as zero', () => {
    const row = FIXTURE_RESOURCES.find((r) => r.bytes.private === null)!;
    expect(rowSize(row)).toBe('not measured');
  });
});

describe('words', () => {
  it('name every reason in plain words', () => {
    for (const reason of RESOURCE_REASONS) {
      expect(REASON_WORDS[reason], reason).toMatch(/^[A-Z]/);
      expect(REASON_WORDS[reason]).not.toMatch(/_/);
    }
  });

  it('name every state, and use the agreed words', () => {
    for (const state of RESOURCE_STATES) expect(STATE_WORDS[state]).toBeTruthy();
    expect(STATE_WORDS.safe).toBe('Reclaimable');
    expect(STATE_WORDS.needs_review).toBe('Needs your review');
  });

  it('label every fix and prevent button as the ADR names them', () => {
    expect(Object.keys(FIX_LABELS).sort()).toEqual([...RESOURCE_FIX_ACTIONS].sort());
    expect(Object.keys(PREVENT_LABELS).sort()).toEqual([...RESOURCE_PREVENT_ACTIONS].sort());
    expect(FIX_LABELS).toEqual({
      clean: 'Clean Up',
      trash: 'Move to Trash',
      stop: 'Stop',
      remove_worktree: 'Remove Worktree',
      clear_lock: 'Clear Lock',
    });
    expect(PREVENT_LABELS).toEqual({
      auto: 'Auto Clean',
      fix_at_source: 'Fix at Source',
      disable_supervisor: 'Disable Restarter',
      config_change: 'Change Config',
    });
  });

  it("label a clean the tool's own prune carries out as that tool's prune, and every other fix as the ADR names it", () => {
    const row = (over: Partial<ResourceRow>): ResourceRow => ({ ...FIXTURE_RESOURCES[0]!, ...over });
    expect(fixLabel(row({ tool: 'uv', fix: 'clean', fixVia: 'tool_prune' }))).toBe('Prune with uv');
    expect(fixLabel(row({ tool: 'cargo', fix: 'clean', fixVia: null }))).toBe('Clean Up');
    for (const fix of RESOURCE_FIX_ACTIONS) expect(fixLabel(row({ fix, fixVia: null }))).toBe(FIX_LABELS[fix]);
    // The way names how a clean is carried out, and nothing else.
    expect(fixLabel(row({ fix: 'trash', fixVia: 'tool_prune' }))).toBe('Move to Trash');
    expect(fixLabel(row({ fix: null, fixVia: 'tool_prune' }))).toBeNull();
    expect(Object.keys(FIX_VIA_EFFECT).sort()).toEqual([...RESOURCE_FIX_VIAS].sort());
    // Never "freed": what a prune removed shows at the next measure.
    expect(FIX_VIA_EFFECT.tool_prune).toMatch(/within a day/);
    expect(FIX_VIA_EFFECT.tool_prune).not.toMatch(/freed/i);
  });

  it('never call anything junk, and use no em dash or middot', () => {
    const all = [
      ...Object.values(FIX_VIA_EFFECT),
      ...Object.values(REASON_WORDS),
      ...Object.values(STATE_WORDS),
      ...Object.values(FIX_LABELS),
      ...Object.values(PREVENT_LABELS),
    ].join('\n');
    expect(all).not.toMatch(/junk/i);
    expect(all).not.toMatch(/[\u2014\u00b7]/);
  });
});

describe('refusal words', () => {
  it('say plainly that nothing was queued, and why when it is known', () => {
    expect(REFUSAL_WORDS.not_offered).toBe('Seorak cannot do this for this item now, so nothing was queued.');
    expect(REFUSAL_WORDS.busy).toBe('Seorak could not take the request right now. Nothing was queued.');
    expect(REFUSAL_WORDS.already_pending).toBe('A request for this item is already queued. Nothing new was queued.');
    expect(REFUSAL_WORDS.refused).toBe('Seorak answered without queuing the request. Nothing was queued.');
    expect(REFUSAL_WORDS.unavailable).toBe('This plane does not take fixes. Nothing was queued.');
    expect(REFUSAL_WORDS.disabled).toBe('Actions are turned off on this collector, so nothing was queued.');
    for (const [reason, words] of Object.entries(REFUSAL_WORDS)) {
      if (reason === 'unreadable' || reason === 'failed') continue;
      expect(words, reason).toMatch(/[Nn]othing (new )?was queued/);
    }
    for (const [reason, words] of Object.entries(REFUSAL_WORDS)) {
      expect(words, reason).not.toMatch(/[\u2014\u00b7]|\byet\b/);
    }
  });

  it('never say a request did not reach Seorak: a dropped answer can follow a queued one', () => {
    for (const words of Object.values(REFUSAL_WORDS)) expect(words).not.toMatch(/did not reach/);
    expect(REFUSAL_WORDS.failed).toBe(
      'No answer came from Seorak, so this page cannot tell whether the request was queued. Reading the item again now.',
    );
  });

  it('never name the machine a plane is on', () => {
    for (const words of Object.values(REFUSAL_WORDS)) expect(words).not.toMatch(/your Mac/);
  });

  it('never say the item was read again before the re-read has answered', () => {
    for (const words of Object.values(REFUSAL_WORDS)) expect(words).not.toMatch(/has been read again/i);
    expect(REFUSAL_WORDS.stale).toBe(
      'This item changed since it was read, so nothing was queued. Reading it again now; check it and press again.',
    );
  });

  it('never claim nothing was queued when the answer could not be read', () => {
    expect(REFUSAL_WORDS.unreadable).toBe(
      "Seorak's answer could not be read here, so this page cannot tell whether the request was queued. Reading the item again now.",
    );
    expect(REFUSAL_WORDS.unreadable).not.toMatch(/[Nn]othing was queued/);
    expect(REFUSAL_WORDS.failed).not.toMatch(/[Nn]othing was queued/);
  });
});

describe('confirm words', () => {
  it('say what a press could cost in words that fit the action', () => {
    for (const action of ['clean', 'remove_worktree', 'clear_lock'] as const) {
      expect(CONFIRM_WORDS[action]).toBe('Removing this could lose something.');
    }
    expect(CONFIRM_WORDS.trash).toBe('This moves it to the Trash, where it stays until you empty it.');
    expect(CONFIRM_WORDS.stop).toBe('Stopping this could lose work in progress.');
    for (const action of RESOURCE_PREVENT_ACTIONS) {
      expect(CONFIRM_WORDS[action]).toBe(
        'This item needs your review before Seorak changes how items like it are handled.',
      );
    }
    for (const words of Object.values(CONFIRM_WORDS)) expect(words).not.toMatch(/[\u2014\u00b7]/);
  });
});

describe('percent', () => {
  it('clamps to 0% and 100%', () => {
    expect(percent(0.426)).toBe('43%');
    expect(percent(1.5)).toBe('100%');
    expect(percent(-0.2)).toBe('0%');
  });
});

describe('ownerWords', () => {
  const base = FIXTURE_RESOURCES[0]!;
  const owner = (o: Partial<ResourceRow['owner']>) => ownerWords({ ...base, owner: { ...base.owner, ...o } });

  it('names the agent and whether its session is live, ended or archived', () => {
    expect(owner({ agent: 'claude-code', state: 'ended' })).toBe('Claude Code, ended');
    expect(owner({ agent: 'codex', state: 'live' })).toBe('Codex, live');
    expect(owner({ agent: 'claude-code', state: 'archived' })).toBe('Claude Code, archived');
  });

  it('says no session rather than guessing an owner', () => {
    expect(owner({ agent: null, sessionRef: null, state: 'unknown' })).toBe('No session');
    expect(owner({ agent: 'antigravity', sessionRef: null, state: 'unknown' })).toBe('Antigravity, no session');
  });
});

describe('sourceWords', () => {
  it('shows the project for project items and the tool for machine items', () => {
    const project = FIXTURE_RESOURCES.find((r) => r.scope === 'project' && r.tool === 'npm')!;
    const machine = FIXTURE_RESOURCES.find((r) => r.scope === 'machine' && r.tool === 'pnpm')!;
    expect(sourceWords(project)).toBe('seorak, npm');
    expect(sourceWords(machine)).toBe('pnpm');
  });
});

function fixture(label: string): ResourceRow {
  const found = FIXTURE_RESOURCES.find((r) => r.label === label);
  if (!found) throw new Error(label);
  return found;
}

describe('temp groups', () => {
  const GROUP = fixture('$TMP/live-git-*');
  const NONE = fixture('$TMP/pytest-*');
  const UNSET = fixture('$TMP/audit-*');
  const OTHER = fixture('other temp entries');
  const PLAIN = fixture('pnpm store');

  const count = (n: number): string => n.toLocaleString();

  it('say how many entries a group holds, how many are measured, and how many are reclaimable with their bytes', () => {
    expect(groupLine(GROUP)).toBe(`${count(31_511)} entries, ${count(15_577)} measured, ${count(12_040)} reclaimable (16.1 GB)`);
    expect(
      groupLine({ ...GROUP, group: { members: 1, measuredMembers: 1, eligible: 1, eligibleBytes: 2 * MIB } }),
    ).toBe('1 entry, 1 measured, 1 reclaimable (2 MB)');
    expect(groupLine(PLAIN)).toBeNull();
  });

  it('say none reclaimable when no member was eligible', () => {
    expect(groupLine(NONE)).toBe('46 entries, 46 measured, none reclaimable');
  });

  it('say nothing about what is reclaimable where the count was not established, and never a zero', () => {
    expect(groupLine(UNSET)).toBe(`${count(2_204)} entries, ${count(1_930)} measured`);
    expect(groupLine(OTHER)).toBe('812 entries, 812 measured');
    for (const row of [UNSET, OTHER]) expect(groupLine(row)).not.toMatch(/reclaimable|\b0\b/);
  });

  it('say plainly when a group cannot be read here', () => {
    for (const group of [
      {},
      { members: 3 },
      { members: 3, measuredMembers: 1 },
      { members: 2, measuredMembers: 3, eligible: null, eligibleBytes: null },
      { members: 3, measuredMembers: 1, eligible: 1, eligibleBytes: 10, oldestBornAt: 1 },
      { members: 3, measuredMembers: 1, eligible: 0, eligibleBytes: 10 },
    ]) {
      expect(groupLine({ ...GROUP, group } as unknown as ResourceRow)).toBe('Entry counts not readable here');
    }
  });

  it('use no em dash or middot, and no word the copy rules ban', () => {
    const lines = [GROUP, NONE, UNSET, OTHER].map((row) => groupLine(row)).join('\n');
    expect(lines).not.toContain(String.fromCodePoint(0x2014));
    expect(lines).not.toContain(String.fromCodePoint(0xb7));
    expect(lines).not.toMatch(/\bsignals?\b|junk/i);
  });

  it('are the shared words seorak reclaim plan says too, from @seorak/types', () => {
    expect(groupLine).toBe(sharedGroupLine);
    expect(rowSize).toBe(sharedRowSize);
    // A row's fix button and its title, and a tool's name, as plan says them too (U7c Q10).
    expect(fixLabel).toBe(sharedFixLabel);
    expect(FIX_VIA_EFFECT).toBe(SHARED_FIX_VIA_EFFECT);
    expect(toolWords).toBe(sharedToolWords);
    // How a row's last fix request ended, the line plan says under the row too.
    expect(lastOutcomeWords).toBe(sharedLastOutcomeWords);
    expect(readLastOutcome).toBe(sharedReadLastOutcome);
    // What each action does and what a needs-review confirm says, shared with `seorak reclaim` (U7d Q4).
    expect(ACTION_EFFECT).toBe(SHARED_ACTION_EFFECT);
    expect(CONFIRM_WORDS).toBe(SHARED_CONFIRM_WORDS);
  });

  it('read a group with unmeasured entries as a floor, and a fully measured one as its size', () => {
    expect(rowSize(GROUP)).toBe(`at least ${formatBytes(GROUP.bytes.private!)}`);
    expect(rowSize(OTHER)).toBe(formatBytes(OTHER.bytes.private!));
    expect(rowSize({ ...GROUP, group: { members: 3 } } as unknown as ResourceRow)).toMatch(/^at least /);
    expect(rowSize({ ...GROUP, bytes: { private: null, apparent: null, measuredAt: null } })).toBe('not measured');
  });
});

describe('machine kinds', () => {
  it('name every kind the types list, temp_dir as temp files', () => {
    for (const kind of FOOTPRINT_MACHINE_KINDS) expect(machineKindWords(kind)).not.toBe('');
    expect(machineKindWords('cache')).toBe('cache');
    expect(machineKindWords('agent_data')).toBe('agent data');
    expect(machineKindWords('temp_dir')).toBe('temp files');
  });

  it('name an unknown future kind by its plain name', () => {
    expect(machineKindWords('gpu_shader_cache')).toBe('gpu shader cache');
  });

  it('name a kind that shares a name with an object property plainly too', () => {
    expect(machineKindWords('constructor')).toBe('constructor');
    expect(machineKindWords('toString')).toBe('toString');
  });

  it('name a machine temp drain', () => {
    expect(DRAINED_LAYER_WORDS.temp_dir).toBe('temp files');
  });
});
