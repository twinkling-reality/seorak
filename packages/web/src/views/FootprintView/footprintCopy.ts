// Every word the Footprint section shows about an item (ADR 011, decisions 4,
// 8 and 9). Plain words, sentence case, no internal names. An unmeasured size is
// "not measured", never 0, and a total that leaves items out is "at least".
// Nothing is called junk: an item is reclaimable, needs your review, or is
// protected.

import type { ActionRefusal } from '../../lib/footprint/footprintClient.js';
import type {
  FootprintLayer,
  FootprintMachineKind,
  LayerTotals,
  LeakConfidence,
  LeakStatus,
  ResourceOwnerState,
  ResourcePreventAction,
  ResourceRow,
} from '@seorak/types';
import { formatBytes, groupLine, rowSize, toolWords } from '@seorak/types';

import { formatAgentLabel } from '../../lib/agentLabels.js';

/**
 * Sizes in the units the rest of the app uses (binary, labelled GB and MB),
 * from the one formatter `seorak reclaim` prints with too, so a size reads
 * the same on both.
 */
export { formatBytes };

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

export interface LayerCell {
  value: string;
  /** A second line: what is left out, or what is reclaimable. */
  note: string | null;
}

/**
 * A layer total as the summary shows it. A total is a floor over measured
 * items: when it leaves items out it reads "at least", and when it measured
 * none it reads "not measured" rather than a number.
 */
export function layerCell(totals: LayerTotals): LayerCell {
  if (totals.items === 0) return { value: 'none', note: null };
  if (totals.privateBytes === null) {
    return { value: 'not measured', note: plural(totals.items, 'item', 'items') };
  }
  if (totals.unmeasuredItems > 0) {
    return {
      value: `at least ${formatBytes(totals.privateBytes)}`,
      note: `${totals.unmeasuredItems.toLocaleString()} not measured`,
    };
  }
  const reclaimable = totals.safeBytes ?? 0;
  return {
    value: formatBytes(totals.privateBytes),
    note: reclaimable > 0 ? `${formatBytes(reclaimable)} reclaimable` : null,
  };
}

/** The summary's column for each project layer. Plain names, no metaphor. */
export const LAYER_WORDS: Record<FootprintLayer, string> = {
  bedrock: 'Source',
  sediment: 'Dependencies and Builds',
  surface: 'Worktrees and Agent Data',
  water: 'Temp Files',
};

/** What a drain freed, named the same way. */
export const DRAINED_LAYER_WORDS: Record<string, string> = {
  sediment: 'dependencies and builds',
  surface: 'worktrees and agent data',
  water: 'temp files',
  cache: 'caches',
  agent_data: 'agent data',
  temp_dir: 'temp files',
};

/** Every kind the machine group holds, from the one list the types export. */
export const MACHINE_KIND_WORDS: Record<FootprintMachineKind, string> = {
  cache: 'cache',
  agent_data: 'agent data',
  temp_dir: 'temp files',
};

/** A kind this build does not know is named plainly: its totals are still honest. */
export function machineKindWords(kind: string): string {
  return Object.hasOwn(MACHINE_KIND_WORDS, kind)
    ? MACHINE_KIND_WORDS[kind as FootprintMachineKind]
    : kind.replace(/_/g, ' ');
}

/**
 * What every part of the section says while `observedAt` is null: before the
 * first scan, and for as long as the scanner is off. Never a zero, never
 * "nothing to reclaim", never "no leaks": none of those was measured.
 */
export const NOT_MEASURED_YET = 'Not measured yet.';

/** An empty list once `observedAt` is set: a measured reading, so it says so. */
export const SCAN_FOUND_NOTHING = 'The last scan found nothing.';

// A row's state, reasons and fix, its fix button, what each action does and
// what a needs-review confirm says, and a tool's name, are said in the same
// words by every surface: `seorak reclaim` reads these too, so they live in
// @seorak/types.
export {
  ACTION_EFFECT,
  CONFIRM_WORDS,
  FIX_LABELS,
  FIX_VIA_EFFECT,
  fixLabel,
  REASON_WORDS,
  STATE_WORDS,
  toolWords,
} from '@seorak/types';

/** The Prevent buttons. */
export const PREVENT_LABELS: Record<ResourcePreventAction, string> = {
  auto: 'Auto Clean',
  fix_at_source: 'Fix at Source',
  disable_supervisor: 'Disable Restarter',
  config_change: 'Change Config',
};

/**
 * Why a press queued nothing, in the words the section shows. "Reading it
 * again" never claims the read has answered, and neither a 2xx this page cannot
 * read nor a dropped answer is called nothing queued: the request may have been
 * queued before the answer was lost.
 */
export const REFUSAL_WORDS: Record<ActionRefusal, string> = {
  stale:
    'This item changed since it was read, so nothing was queued. Reading it again now; check it and press again.',
  already_pending: 'A request for this item is already queued. Nothing new was queued.',
  forbidden:
    'Seorak refused the request from this page, so nothing was queued. Reload the page and try again.',
  not_offered: 'Seorak cannot do this for this item now, so nothing was queued.',
  busy: 'Seorak could not take the request right now. Nothing was queued.',
  disabled: 'Actions are turned off on this collector, so nothing was queued.',
  unavailable: 'This plane does not take fixes. Nothing was queued.',
  invalid: 'The request was not valid. Nothing was queued.',
  refused: 'Seorak answered without queuing the request. Nothing was queued.',
  unreadable:
    "Seorak's answer could not be read here, so this page cannot tell whether the request was queued. Reading the item again now.",
  failed:
    'No answer came from Seorak, so this page cannot tell whether the request was queued. Reading the item again now.',
};

/** "seorak, npm" for a project item; the tool alone for a machine item. */
export function sourceWords(row: ResourceRow): string {
  const tool = toolWords(row.tool);
  return row.project ? `${row.project}, ${tool}` : tool;
}

const OWNER_STATE_WORDS: Record<Exclude<ResourceOwnerState, 'unknown'>, string> = {
  live: 'live',
  ended: 'ended',
  archived: 'archived',
};

/**
 * The agent and whether its session is live, ended, or archived. Without an
 * owning session it says so instead of implying one.
 */
export function ownerWords(row: ResourceRow): string {
  const { agent, state } = row.owner;
  if (state === 'unknown') return agent ? `${formatAgentLabel(agent)}, no session` : 'No session';
  return agent ? `${formatAgentLabel(agent)}, ${OWNER_STATE_WORDS[state]}` : `Session ${OWNER_STATE_WORDS[state]}`;
}

/**
 * A row's size, "at least" while a temp group has unmeasured entries or
 * counts this view cannot read, and a group's line: "31,511 entries, 15,577
 * measured, 12,040 reclaimable (16.1 GB)". The words `seorak reclaim plan`
 * says for the same row, from the one place both read them.
 */
export { groupLine, rowSize };

/** How a row's last fix request ended: the one line `seorak reclaim plan` says too, from the codes the plane serves. */
export { lastOutcomeWords, readLastOutcome, UNREADABLE_OUTCOME_WORDS } from '@seorak/types';

export const LEAK_STATUS_WORDS: Record<LeakStatus, string> = {
  open: 'Open',
  fix_pending: 'Fix in progress',
  fixed: 'Fixed',
};

export const LEAK_CONFIDENCE_WORDS: Record<LeakConfidence, string> = {
  joined: 'traced to its sessions',
  correlated: 'traced by timing',
  pattern: 'matched by name',
};

export function percent(rate: number): string {
  return `${Math.round(Math.min(1, Math.max(0, rate)) * 100)}%`;
}

export function perDay(n: number): string {
  return `${Math.round(n).toLocaleString()} a day`;
}
