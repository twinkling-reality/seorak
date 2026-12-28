// The Footprint section of Seorak's primary UI (ADR 011, decision 9): what
// agent work left on this machine, who made it, whether it is safe to remove,
// and, where Seorak may, the button that fixes it.
//
// It reads this machine, so only the collector's loopback plane serves it. A
// hosted or self-hosted plane does not list the surface, and the section says
// so in one sentence instead of drawing an empty footprint.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CapacityReading,
  LeakFinding,
  ResourceAction,
  ResourceActionQueued,
  ResourceActionRequest,
  ResourceNeedsReviewReason,
  ResourceRow,
} from '@seorak/types';

import Banner from '../../components/Banner/Banner.js';
import StatusState from '../../components/StatusState/StatusState.js';
import ViewHeader from '../../components/ViewHeader/ViewHeader.js';
import {
  footprintAvailability,
  sendAction,
  type ActionRefusal,
  type FootprintAvailability,
} from '../../lib/footprint/footprintClient.js';
import { fetchCapacity } from '../../lib/loopbackReads.js';
import { setQueryParam, useQueryParam } from '../../lib/router.js';
import FootprintList from './FootprintList.js';
import FootprintSummary from './FootprintSummary.js';
import LeakFindings from './LeakFindings.js';
import ReviewConfirmDialog from './ReviewConfirmDialog.js';
import { leakRequest, needsConfirm, rowRequest } from './footprintActions.js';
import { REFUSAL_WORDS } from './footprintCopy.js';
import { useFootprint } from './useFootprint.js';
import styles from './FootprintView.module.css';

/** Refusals after which the item is read again: what changed, what is already
 *  queued, or whether an unreadable 2xx queued it, is for the plane to say. */
const RELOADING_REFUSALS: ReadonlySet<ActionRefusal> = new Set([
  'stale',
  'already_pending',
  'unreadable',
  'failed',
]);

/** Of those, the ones where a request may be queued: read until it drains, as after a queued press. */
const DRAINING_REFUSALS: ReadonlySet<ActionRefusal> = new Set(['already_pending', 'unreadable', 'failed']);

/** After a press, read again this often until nothing is pending, for at most this long. */
const DRAIN_POLL_MS = 5_000;
const DRAIN_POLL_LIMIT_MS = 120_000;

interface LocalQueued {
  queued: ResourceActionQueued;
  /** The newest read generation when the plane answered 2xx. A read of that
   *  generation may have started before the request was queued, so only a
   *  later one speaks for it. */
  after: number;
}

function without(set: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(set);
  next.delete(key);
  return next;
}

/**
 * The presses. Each one sends one request and nothing else; the plane queues it
 * for the runner. A queued answer shows "Queued" on that item until a read that
 * started after the answer lands, and the section reads again every few seconds
 * until nothing it shows is pending, so a drained layer appears from the read,
 * never from a guess. A read already under way when the press was queued cannot
 * clear it, so it cannot stop the polling either.
 */
function useFootprintActions(
  availability: FootprintAvailability,
  generation: number,
  answeredGeneration: number,
  reload: () => void,
) {
  const demo = availability === 'demo';
  const [queued, setQueued] = useState<Readonly<Record<string, LocalQueued>>>({});
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ row: ResourceRow; action: ResourceAction } | null>(null);
  const [pollUntil, setPollUntil] = useState(0);
  const generationRef = useRef(generation);
  generationRef.current = generation;

  const send = useCallback(
    async (key: string, request: ResourceActionRequest) => {
      setSending((s) => new Set(s).add(key));
      setNotice(null);
      const result = await sendAction(request, availability);
      setSending((s) => without(s, key));
      if (result.kind === 'queued') {
        setQueued((q) => ({ ...q, [key]: { queued: result.queued, after: generationRef.current } }));
        setPollUntil(Date.now() + DRAIN_POLL_LIMIT_MS);
        return;
      }
      setNotice(REFUSAL_WORDS[result.reason]);
      if (DRAINING_REFUSALS.has(result.reason)) setPollUntil(Date.now() + DRAIN_POLL_LIMIT_MS);
      if (RELOADING_REFUSALS.has(result.reason)) reload();
    },
    [availability, reload],
  );

  const press = useCallback(
    (row: ResourceRow, action: ResourceAction) => {
      if (needsConfirm(row)) {
        setConfirm({ row, action });
        return;
      }
      const request = rowRequest(row, action, []);
      if (request) void send(row.resourceRef, request);
    },
    [send],
  );

  const confirmed = useCallback(
    (acknowledged: ResourceNeedsReviewReason[]) => {
      if (!confirm) return;
      const request = rowRequest(confirm.row, confirm.action, acknowledged);
      setConfirm(null);
      if (request) void send(confirm.row.resourceRef, request);
    },
    [confirm, send],
  );

  const pressLeak = useCallback(
    (leak: LeakFinding) => {
      const request = leakRequest(leak);
      if (request) void send(leak.leakRef, request);
    },
    [send],
  );

  // Demo answers from fixtures, which never drain, so it does not poll.
  // Skip ticks while the browser tab is hidden so background tabs stay quiet.
  useEffect(() => {
    if (demo || pollUntil === 0) return undefined;
    const id = window.setInterval(() => {
      if (Date.now() > pollUntil) setPollUntil(0);
      else if (typeof document === 'undefined' || !document.hidden) reload();
    }, DRAIN_POLL_MS);
    return () => window.clearInterval(id);
  }, [demo, pollUntil, reload]);

  /** What this page queued that no read started since has answered for. */
  const current = useMemo(() => {
    const map = new Map<string, ResourceActionQueued>();
    for (const [key, entry] of Object.entries(queued)) {
      if (answeredGeneration <= entry.after) map.set(key, entry.queued);
    }
    return map;
  }, [queued, answeredGeneration]);

  const stopPolling = useCallback(() => setPollUntil(0), []);

  return {
    queued: current as ReadonlyMap<string, ResourceActionQueued>,
    sending,
    notice,
    dismissNotice: () => setNotice(null),
    confirm,
    cancelConfirm: () => setConfirm(null),
    confirmed,
    press,
    pressLeak,
    stopPolling,
  };
}

const TITLE = 'What Agent Work Left on This Machine';

function Unavailable() {
  return (
    <StatusState
      tone="neutral"
      eyebrow="Footprint"
      title="The footprint is read only through Seorak's local plane"
      hint="This page is reading Seorak through a remote plane, which does not serve the footprint. Open Seorak's local dashboard on the Mac the footprint describes to see and fix it."
      meta="Local only"
    />
  );
}

function NotReadHere() {
  return (
    <StatusState
      tone="neutral"
      eyebrow="Footprint"
      title="This version of Seorak does not read the footprint"
      hint="Seorak on your Mac answered, but does not list the footprint among what it reads. Update Seorak to see it here."
      meta="Local only"
    />
  );
}

function Unknown() {
  return (
    <StatusState
      tone="neutral"
      eyebrow="Footprint"
      title="Could not tell which plane this is"
      hint="The footprint is read only from Seorak on your Mac, and this page could not confirm where it is reading from, so it read nothing. Reload the page to check again."
      meta="Local only"
    />
  );
}

function InlineState({ text, onRetry }: { text: string; onRetry?: () => void }) {
  return (
    <div className={styles.inlineState} role="status">
      <span>{text}</span>
      {onRetry ? (
        <button type="button" className={styles.inlineRetry} onClick={onRetry}>
          Try Again
        </button>
      ) : null}
    </div>
  );
}

export default function FootprintView() {
  // React to live demo scenario toggles while keeping a stable plane reading
  // between re-renders when demo mode is unchanged.
  const [availability, setAvailability] = useState<FootprintAvailability>(footprintAvailability);
  const [leakDays, setLeakDays] = useState<7 | 30>(7);
  const [capacity, setCapacity] = useState<CapacityReading | null>(null);
  const projectParam = useQueryParam('project');
  const sessionParam = useQueryParam('session');
  const [projectFilter, setProjectFilter] = useState<string | null>(projectParam);

  useEffect(() => {
    setProjectFilter(projectParam);
  }, [projectParam]);

  useEffect(() => {
    const sync = () => setAvailability(footprintAvailability());
    window.addEventListener('seorak:demo-scenario-changed', sync);
    return () => window.removeEventListener('seorak:demo-scenario-changed', sync);
  }, []);

  // That one reading governs every read and press for the life of the view.
  const { footprint, resources, leaks, generation, answeredGeneration, reload } = useFootprint(
    availability,
    leakDays,
  );
  const demo = availability === 'demo';
  const actions = useFootprintActions(availability, generation, answeredGeneration, reload);

  // `observedAt` is the one source of truth for whether anything was measured.
  // Until it is set, no row or finding is shown, even if a plane sends some.
  const measured = footprint?.kind === 'ok' && footprint.data.observedAt !== null;

  // Fetch full CapacityReading whenever loopback/demo serves the capacity surface,
  // even while SEORAK_RESOURCES=1 disk scanning is off by default.
  useEffect(() => {
    if (availability !== 'served' && availability !== 'demo') {
      setCapacity(null);
      return;
    }
    const controller = new AbortController();
    void fetchCapacity(1, controller.signal).then((res) => {
      if (!controller.signal.aborted) {
        setCapacity(res.status === 'ready' ? res.data : null);
      }
    });
    return () => controller.abort();
  }, [availability, generation]);

  // Rows this page queued show as pending until the next read speaks for them.
  const localQueued = actions.queued;
  const rows = useMemo(() => {
    if (!measured || resources?.kind !== 'ok') return [];
    return resources.data.rows.map((row) => {
      const local = row.pending ? undefined : localQueued.get(row.resourceRef);
      return local
        ? { ...row, pending: { requestRef: local.requestRef, queuedAt: local.queuedAt } }
        : row;
    });
  }, [measured, resources, localQueued]);
  const queuedLeaks = useMemo(() => new Set(localQueued.keys()), [localQueued]);

  // Stop reading again once nothing on screen is pending.
  const findings = measured && leaks?.kind === 'ok' ? leaks.data : [];
  const anyPending =
    rows.some((r) => r.pending !== null) || findings.some((l) => queuedLeaks.has(l.leakRef));
  // Checked again after every answer, so a re-read that shows nothing pending
  // ends the polling a refusal started.
  const { stopPolling } = actions;
  useEffect(() => {
    if (!anyPending) stopPolling();
  }, [anyPending, answeredGeneration, stopPolling]);

  const handleSelectProject = useCallback((next: string | null) => {
    setProjectFilter(next);
  }, []);

  const handleClearSession = useCallback(() => {
    setQueryParam('session', null);
  }, []);

  // On a plane that served the footprint at mount, a failed read is an error
  // with a retry, whatever its status, and so is an `unavailable` answer: only
  // the descriptor read at mount says the plane does not serve it.
  let body;
  if (availability === 'unknown') {
    body = <Unknown />;
  } else if (availability === 'not_served_local') {
    body = <NotReadHere />;
  } else if (
    footprint?.kind === 'error' ||
    (footprint?.kind === 'unavailable' && availability === 'served')
  ) {
    const status = footprint.kind === 'error' ? footprint.status : null;
    body = (
      <StatusState
        tone="danger"
        eyebrow="Footprint"
        title="Could not read the footprint"
        hint={
          status
            ? `Seorak on your Mac answered HTTP ${status} without a reading. Nothing was changed.`
            : 'Seorak on your Mac did not answer the read. Nothing was changed.'
        }
        meta={status ? `HTTP ${status}` : 'No answer'}
        actionLabel="Try Again"
        onAction={reload}
      />
    );
  } else if (availability === 'not_served' || footprint?.kind === 'unavailable') {
    body = <Unavailable />;
  } else if (footprint === null) {
    body = <StatusState tone="loading" eyebrow="Footprint" title="Reading the footprint" />;
  } else {
    body = (
      <>
        <FootprintSummary
          footprint={footprint.data}
          capacity={capacity}
          selectedProject={projectFilter}
          onSelectProject={handleSelectProject}
          onRefresh={reload}
        />
        {actions.notice ? (
          <div className={styles.notice}>
            <Banner variant="error" onDismiss={actions.dismissNotice}>
              {actions.notice}
            </Banner>
          </div>
        ) : null}
        <div className={styles.columns}>
          <div className={styles.main}>
            {resources?.kind === 'ok' ? (
              <FootprintList
                measured={measured}
                rows={rows}
                truncated={resources.data.truncated}
                sending={actions.sending}
                onPress={actions.press}
                projectFilter={projectFilter}
                onProjectFilterChange={handleSelectProject}
                sessionFilter={sessionParam}
                onClearSessionFilter={handleClearSession}
              />
            ) : resources?.kind === 'error' || resources?.kind === 'unavailable' ? (
              <InlineState text="Could not read the list." onRetry={reload} />
            ) : (
              <InlineState text="Reading the list." />
            )}
          </div>
          <aside className={styles.aside}>
            {leaks?.kind === 'ok' ? (
              <LeakFindings
                measured={measured}
                leaks={findings}
                queued={queuedLeaks}
                sending={actions.sending}
                onFix={actions.pressLeak}
                days={leakDays}
                onDaysChange={setLeakDays}
              />
            ) : leaks?.kind === 'error' || leaks?.kind === 'unavailable' ? (
              <InlineState text="Could not read the leaks." onRetry={reload} />
            ) : null}
          </aside>
        </div>
      </>
    );
  }

  return (
    <div className={styles.page}>
      <ViewHeader eyebrow="Footprint" title={TITLE} demo={demo} />
      {body}
      {actions.confirm ? (
        <ReviewConfirmDialog
          row={actions.confirm.row}
          action={actions.confirm.action}
          onConfirm={actions.confirmed}
          onCancel={actions.cancelConfirm}
        />
      ) : null}
    </div>
  );
}
