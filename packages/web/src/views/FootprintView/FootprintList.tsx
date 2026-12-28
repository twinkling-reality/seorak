import { useMemo, useState } from 'react';
import clsx from 'clsx';
import type { ResourceAction, ResourceRow, ResourceState } from '@seorak/types';

import OutlineActionButton from '../../components/controls/OutlineActionButton.js';
import SegmentedControl from '../../components/SegmentedControl/SegmentedControl.js';
import { formatRelativeTime } from '../../lib/relativeTime.js';
import { navigateToReplay } from '../../lib/router.js';
import { rowButtons } from './footprintActions.js';
import {
  FIX_VIA_EFFECT,
  fixLabel,
  formatBytes,
  NOT_MEASURED_YET,
  PREVENT_LABELS,
  SCAN_FOUND_NOTHING,
  REASON_WORDS,
  STATE_WORDS,
  groupLine,
  lastOutcomeWords,
  ownerWords,
  readLastOutcome,
  rowSize,
  sourceWords,
  toolWords,
} from './footprintCopy.js';
import styles from './FootprintView.module.css';

type Filter = 'all' | ResourceState;

const EMPTY_WORDS: Record<Filter, string> = {
  all: SCAN_FOUND_NOTHING,
  safe: 'Nothing is reclaimable right now.',
  needs_review: 'Nothing needs your review right now.',
  protected: 'Nothing here is protected.',
};

const KIND_WORDS: Record<string, string> = {
  dependencies: 'Dependencies',
  build_output: 'Build Output',
  worktree: 'Worktree',
  temp_dir: 'Temp Files',
  cache: 'Cache',
  agent_data: 'Agent Data',
  mcp_server: 'MCP Server',
  git_lock: 'Git Lock',
  other: 'Other',
};

function kindLabel(kind: string): string {
  return KIND_WORDS[kind] ?? kind.replace(/_/g, ' ');
}

/** Largest first; unmeasured sizes after every measured one, never as zero. */
function bySize(a: ResourceRow, b: ResourceRow): number {
  const pa = a.bytes.private;
  const pb = b.bytes.private;
  if (pa === null && pb === null) return a.label.localeCompare(b.label);
  if (pa === null) return 1;
  if (pb === null) return -1;
  return pb - pa || a.label.localeCompare(b.label);
}

export type PressAction = (row: ResourceRow, action: ResourceAction) => void;

function Row({
  row,
  maxBytes,
  sending,
  onPress,
}: {
  row: ResourceRow;
  maxBytes: number;
  sending: boolean;
  onPress: PressAction;
}) {
  const activity = formatRelativeTime(row.lastActivityAt);
  const group = groupLine(row);
  const buttons = rowButtons(row);
  const disabled = buttons.disabled || sending;
  // How its last fix request ended, while nothing newer is queued for it; said as seorak reclaim plan says it.
  const outcome = row.pending ? null : lastOutcomeWords(row);
  const last = outcome === null ? null : readLastOutcome(row);
  const outcomeAt = last !== null && last !== 'unreadable' ? formatRelativeTime(last.at) : null;
  const showApparentDelta =
    row.bytes.private !== null &&
    row.bytes.apparent !== null &&
    row.bytes.apparent > row.bytes.private * 1.15;
  const ownerText = ownerWords(row);

  return (
    <div className={styles.row} role="row" data-resource-row={row.resourceRef} data-state={row.state}>
      <div className={styles.itemCell} role="cell">
        <div className={styles.label} data-cell="label">
          {row.label}
        </div>
        <div className={styles.source} data-cell="source">
          {sourceWords(row)}
        </div>
        {group ? (
          <div className={styles.source} data-cell="group">
            {group}
          </div>
        ) : null}
      </div>
      <div className={styles.size} role="cell" data-cell="size">
        {rowSize(row)}
        {row.bytes.private !== null && maxBytes > 0 ? (
          <span className={styles.sizeMicroTrack} aria-hidden="true">
            <span
              className={styles.sizeMicroFill}
              style={{
                width: `${Math.max(5, Math.round((row.bytes.private / maxBytes) * 100))}%`,
              }}
            />
          </span>
        ) : null}
        {showApparentDelta ? (
          <span className={styles.apparentNote}>
            apparent {formatBytes(row.bytes.apparent!)}
          </span>
        ) : null}
      </div>
      <div className={styles.stateCell} role="cell" data-cell="state">
        <span className={clsx(styles.stateChip, styles[`state_${row.state}`])}>
          {STATE_WORDS[row.state]}
        </span>
        <ul className={styles.reasons}>
          {row.reasons.map((reason) => (
            <li key={reason}>{REASON_WORDS[reason]}</li>
          ))}
        </ul>
      </div>
      <div
        className={styles.owner}
        role="cell"
        data-cell="owner"
        title={`Attribution: ${row.owner.attribution}`}
      >
        {row.owner.sessionRef ? (
          <a
            href={`/dashboard/replay?session=${encodeURIComponent(row.owner.sessionRef)}`}
            className={styles.ownerLink}
            onClick={(e) => {
              e.preventDefault();
              navigateToReplay(row.owner.sessionRef, row.projectRef);
            }}
          >
            {ownerText}
          </a>
        ) : (
          ownerText
        )}
      </div>
      <div className={styles.activity} role="cell" data-cell="activity">
        {activity ?? 'not recorded'}
      </div>
      <div className={styles.actions} role="cell" data-cell="actions">
        {row.pending ? (
          <span className={styles.queuedLine}>
            <span className={styles.queued}>Queued</span>
          </span>
        ) : null}
        {outcome ? (
          <span className={styles.outcomeLine} data-cell="last-outcome">
            {outcomeAt ? `Last outcome ${outcomeAt}: ` : 'Last outcome: '}
            {outcome}
          </span>
        ) : null}
        {buttons.fix ? (
          <OutlineActionButton
            size="sm"
            disabled={disabled}
            onClick={() => onPress(row, buttons.fix!)}
            {...(row.fixVia ? { title: FIX_VIA_EFFECT[row.fixVia] } : {})}
          >
            {fixLabel(row)}
          </OutlineActionButton>
        ) : null}
        {buttons.prevent ? (
          <OutlineActionButton
            size="sm"
            disabled={disabled}
            onClick={() => onPress(row, buttons.prevent!)}
          >
            {PREVENT_LABELS[buttons.prevent]}
          </OutlineActionButton>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Every item agent work left, one row each: what it is, where it came from,
 * its size, its state with every reason in plain words, its owner, and when it
 * last changed.
 *
 * Until the scan has measured something (`measured` false) the list draws no
 * filter, no count, no header and no row: zeros there would read as measured.
 */
export default function FootprintList({
  measured,
  rows,
  truncated,
  sending,
  onPress,
  projectFilter = null,
  onProjectFilterChange,
  sessionFilter = null,
  onClearSessionFilter,
}: {
  /** False while the footprint's `observedAt` is null. */
  measured: boolean;
  rows: readonly ResourceRow[];
  truncated: boolean;
  /** Items whose press is in flight; their buttons wait for the answer. */
  sending: ReadonlySet<string>;
  onPress: PressAction;
  projectFilter?: string | null;
  onProjectFilterChange?: (project: string | null) => void;
  sessionFilter?: string | null;
  onClearSessionFilter?: () => void;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const [kindFilter, setKindFilter] = useState<string>('all');
  const [toolFilter, setToolFilter] = useState<string>('all');
  const [search, setSearch] = useState('');

  const availableProjects = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) {
      if (r.project) set.add(r.project);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [rows]);

  const availableKinds = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) set.add(r.kind);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [rows]);

  const availableTools = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) set.add(r.tool);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [rows]);

  // Apply secondary filters (project, kind, tool, session, search) before state counts
  const secondaryFiltered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (projectFilter && r.project !== projectFilter) return false;
      if (sessionFilter && r.owner.sessionRef !== sessionFilter) return false;
      if (kindFilter !== 'all' && r.kind !== kindFilter) return false;
      if (toolFilter !== 'all' && r.tool !== toolFilter) return false;
      if (q) {
        const hay = `${r.label} ${r.project ?? ''} ${r.tool} ${r.kind} ${ownerWords(r)}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [rows, projectFilter, sessionFilter, kindFilter, toolFilter, search]);

  const counts = useMemo(() => {
    const c: Record<Filter, number> = {
      all: secondaryFiltered.length,
      safe: 0,
      needs_review: 0,
      protected: 0,
    };
    for (const row of secondaryFiltered) c[row.state] += 1;
    return c;
  }, [secondaryFiltered]);

  const shown = useMemo(
    () =>
      secondaryFiltered
        .filter((r) => filter === 'all' || r.state === filter)
        .sort(bySize),
    [secondaryFiltered, filter],
  );

  // Safe rows ready for 1-click contextual footer
  const safeReady = useMemo(
    () =>
      shown.filter((r) => {
        if (r.state !== 'safe' || r.pending) return false;
        const btns = rowButtons(r);
        return Boolean(btns.fix && !btns.disabled);
      }),
    [shown],
  );
  const safeReadyBytes = useMemo(
    () => safeReady.reduce((acc, r) => acc + (r.bytes.private ?? 0), 0),
    [safeReady],
  );
  const topSafeRow = safeReady[0] ?? null;

  const hasSecondaryFilter =
    Boolean(projectFilter) ||
    Boolean(sessionFilter) ||
    kindFilter !== 'all' ||
    toolFilter !== 'all' ||
    search.trim().length > 0;

  const options = (['all', 'safe', 'needs_review', 'protected'] as const).map((value) => ({
    value,
    label: (
      <>
        {value === 'all' ? 'All' : STATE_WORDS[value]}{' '}
        <span className={styles.count}>{counts[value].toLocaleString()}</span>
      </>
    ),
  }));

  if (!measured) {
    return (
      <section className={styles.list} aria-label="Items">
        <div className={styles.listHead}>
          <h2 className={styles.sectionHead}>Items</h2>
        </div>
        <p className={styles.quiet}>{NOT_MEASURED_YET}</p>
      </section>
    );
  }

  return (
    <section className={styles.list} aria-label="Items">
      <div className={styles.listHead}>
        <h2 className={styles.sectionHead}>Items</h2>
        <SegmentedControl value={filter} onChange={setFilter} options={options} ariaLabel="Show" />
      </div>

      {rows.length > 0 ? (
        <div className={styles.filterToolbar} aria-label="Filter footprint items">
          <input
            type="search"
            className={styles.filterInput}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search items, projects, or tools..."
            aria-label="Search footprint items"
          />
          {availableProjects.length > 0 ? (
            <select
              className={styles.filterSelect}
              value={projectFilter ?? 'all'}
              onChange={(e) =>
                onProjectFilterChange?.(e.target.value === 'all' ? null : e.target.value)
              }
              aria-label="Filter by project"
            >
              <option value="all">All Projects</option>
              {availableProjects.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          ) : null}
          {availableKinds.length > 1 ? (
            <select
              className={styles.filterSelect}
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value)}
              aria-label="Filter by kind"
            >
              <option value="all">All Kinds</option>
              {availableKinds.map((k) => (
                <option key={k} value={k}>
                  {kindLabel(k)}
                </option>
              ))}
            </select>
          ) : null}
          {availableTools.length > 1 ? (
            <select
              className={styles.filterSelect}
              value={toolFilter}
              onChange={(e) => setToolFilter(e.target.value)}
              aria-label="Filter by tool"
            >
              <option value="all">All Tools</option>
              {availableTools.map((t) => (
                <option key={t} value={t}>
                  {toolWords(t)}
                </option>
              ))}
            </select>
          ) : null}
          {sessionFilter ? (
            <span className={styles.activeFilterChip}>
              Session {sessionFilter.slice(0, 10)}
              <button
                type="button"
                className={styles.chipClearBtn}
                onClick={() => onClearSessionFilter?.()}
              >
                Clear
              </button>
            </span>
          ) : null}
          {hasSecondaryFilter ? (
            <button
              type="button"
              className={styles.clearFiltersBtn}
              onClick={() => {
                setSearch('');
                setKindFilter('all');
                setToolFilter('all');
                onProjectFilterChange?.(null);
                onClearSessionFilter?.();
              }}
            >
              Reset Filters
            </button>
          ) : null}
        </div>
      ) : null}

      {truncated ? (
        <p className={styles.quiet}>
          Showing the first {rows.length.toLocaleString()} items. There are more than this view
          reads at once.
        </p>
      ) : null}
      {shown.length === 0 ? (
        <p className={styles.quiet}>
          {hasSecondaryFilter ? 'No items match the active filters.' : EMPTY_WORDS[filter]}
        </p>
      ) : (
        <>
          <div className={styles.table} role="table" aria-label="Items">
            <div className={clsx(styles.row, styles.headRow)} role="row">
              <span role="columnheader">Item</span>
              <span role="columnheader">Size</span>
              <span role="columnheader">State</span>
              <span role="columnheader">Owner</span>
              <span role="columnheader">Last Activity</span>
              <span role="columnheader" className={styles.srOnly}>
                Actions
              </span>
            </div>
            {(() => {
              const maxBytes = shown.reduce(
                (m, r) => (r.bytes.private != null && r.bytes.private > m ? r.bytes.private : m),
                0,
              );
              return shown.map((row) => (
                <Row
                  key={row.resourceRef}
                  row={row}
                  maxBytes={maxBytes}
                  sending={sending.has(row.resourceRef)}
                  onPress={onPress}
                />
              ));
            })()}
          </div>

          {topSafeRow && safeReady.length > 0 ? (
            <footer className={styles.safeFooter} aria-label="Reclaimable summary">
              <div className={styles.safeFooterText}>
                <strong>
                  {safeReady.length.toLocaleString()} reclaimable{' '}
                  {safeReady.length === 1 ? 'item' : 'items'}
                </strong>
                {safeReadyBytes > 0 ? (
                  <span> totaling {formatBytes(safeReadyBytes)} ready in one press</span>
                ) : null}
              </div>
              <div className={styles.safeFooterActions}>
                {filter !== 'safe' ? (
                  <button
                    type="button"
                    className={styles.footerSecondaryBtn}
                    onClick={() => setFilter('safe')}
                  >
                    Show Reclaimable
                  </button>
                ) : null}
                <OutlineActionButton
                  size="sm"
                  disabled={sending.has(topSafeRow.resourceRef)}
                  onClick={() => {
                    const fix = rowButtons(topSafeRow).fix;
                    if (fix) onPress(topSafeRow, fix);
                  }}
                >
                  {fixLabel(topSafeRow)} largest ({topSafeRow.label})
                </OutlineActionButton>
              </div>
            </footer>
          ) : null}
        </>
      )}
    </section>
  );
}
