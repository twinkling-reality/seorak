// Which buttons a row or leak finding offers, and the exact request a press
// makes (ADR 011, decisions 8a and 9). The UI only ever asks: the plane queues
// the request and the on-demand runner re-checks everything before it acts.
//
// A request names the exact item, the fingerprint it was read with, and every
// needs-review reason the developer ticked. A `safe` item acknowledges nothing.
// A `needs_review` item is sent only when the ticked reasons are exactly its
// reasons: none missing, and none it does not have, since a tick for a reason
// the row no longer carries means the developer was looking at another reading
// of it. A `protected` row, a row with a request already pending, and an action
// the row does not name (a null fix or prevent included) are never asked.

import {
  isResourceNeedsReviewReason,
  readGroup,
  rowOffer,
  type GroupCounts,
  type LeakFinding,
  type ResourceAction,
  type ResourceActionRequest,
  type ResourceFixAction,
  type ResourceNeedsReviewReason,
  type ResourcePreventAction,
  type ResourceRow,
  type RowOffer,
} from '@seorak/types';

export interface RowButtons {
  fix: ResourceFixAction | null;
  prevent: ResourcePreventAction | null;
  /** True while a request is pending, and always on a protected row. */
  disabled: boolean;
}

export function rowButtons(row: ResourceRow): RowButtons {
  const { fix, prevent, disabled } = rowOffer(row);
  return { fix, prevent, disabled };
}

/**
 * A temp group and what a row offers, from the shared readers `seorak reclaim`
 * reads too, so a row the web refuses to offer is refused identically there.
 */
export { readGroup, rowOffer, type GroupCounts, type RowOffer };

/** The reasons a confirm dialog lists, in the row's order. */
export function reviewReasons(row: ResourceRow): ResourceNeedsReviewReason[] {
  return row.reasons.filter(isResourceNeedsReviewReason);
}

/** A needs-review item opens the confirm dialog; a safe item is one press. */
export function needsConfirm(row: ResourceRow): boolean {
  return row.state === 'needs_review';
}

export function rowRequest(
  row: ResourceRow,
  action: ResourceAction,
  ticked: readonly ResourceNeedsReviewReason[],
): ResourceActionRequest | null {
  const offer = rowOffer(row);
  if (offer.disabled) return null;
  if (action !== offer.fix && action !== offer.prevent) return null;
  if (!sameReasons(ticked, offer.reviewReasons)) return null;
  return {
    action,
    resourceRef: row.resourceRef,
    fingerprint: row.fingerprint,
    acknowledged: offer.reviewReasons,
  };
}

/** The same set of reasons, in any order. */
function sameReasons(
  ticked: readonly ResourceNeedsReviewReason[],
  reasons: readonly ResourceNeedsReviewReason[],
): boolean {
  const set = new Set(ticked);
  return set.size === reasons.length && reasons.every((r) => set.has(r));
}

/** Fix at Source, only where the plane serves it on the finding: the plane decides what a status offers. */
export function leakRequest(leak: LeakFinding): ResourceActionRequest | null {
  if (leak.prevent !== 'fix_at_source') return null;
  return {
    action: 'fix_at_source',
    leakRef: leak.leakRef,
    fingerprint: leak.fingerprint,
    acknowledged: [],
  };
}
