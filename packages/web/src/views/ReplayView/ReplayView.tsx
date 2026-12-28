// Runs Investigator (ReplayView):
// Filterable run & swarm tree list + Branching Swarm DAG & Trace Waterfall +
// Anchored content-free Span Inspector + Verification Receipt & Handoff Rail +
// compact content-free event stream.
//
// URL contract preserved:
//   ?projects=repoId   filter to one or more projects
//   ?sessions=id,...   explicit session focus (supports deep-links from Cockpit / Agents / Footprint)
//   ?session=id        currently focused run
//   ?range=1|7|30|90   window clamped by useAllowedRanges()

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LocalAccountProfileStatus } from '@seorak/types';
import ViewHeader from '../../components/ViewHeader/ViewHeader.js';
import EmptyState from '../../components/EmptyState/EmptyState.js';
import StatusState from '../../components/StatusState/StatusState.jsx';
import RangePills from '../../components/RangePills/RangePills.js';
import SegmentedControl from '../../components/SegmentedControl/SegmentedControl.js';
import ProjectSquircle, { projectSquircleKey } from '../../components/ProjectSquircle/ProjectSquircle.js';
import { RoutePending } from '../../motion/index.js';
import { formatElapsedClock } from '../../components/viz/time/timeWindow.js';
import { useAllowedRanges } from '../../hooks/useOverview.js';
import { useReplaySessions, useReplays } from '../../hooks/useReplay.js';
import { fetchLocalAccounts } from '../../lib/accountsApi.js';
import { getAgentDisplay } from '../../lib/agentLabels.js';
import { isDemoActive } from '../../lib/demoMode.js';
import { formatRelativeTime } from '../../lib/relativeTime.js';
import { setQueryParams, useQueryParam } from '../../lib/router.js';
import { usePollingStore } from '../../lib/stores/polling.js';
import { fmtDecimal, fmtRatePct } from '../../lib/performanceFormat.js';
import { formatCost, formatTokens } from '../../widgets/utils.js';
import {
  REPLAY_RANGE_OPTIONS,
  groupReplayProjects,
  inRange,
  parseListParam,
  parseRangeParam,
  type ReplayRangeDays,
} from './replayScope.js';
import type { SessionLane } from './replayTransforms.js';
import {
  buildRunTreeRows,
  buildWaterfallModel,
  collectSwarmSessionIds,
} from './runsWaterfallModel.js';
import RunsWaterfall from './RunsWaterfall.js';
import RunReceiptRail from './RunReceiptRail.js';
import styles from './ReplayView.module.css';

type EventFilter = 'all' | 'highlights' | 'errors' | 'edits';

function formatRunDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '<1m';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

function formatRunProjectName(
  project: string | null | undefined,
  repoId: string | null | undefined,
): string {
  const trimmed = (project ?? '').trim();
  const isRawHash = /^[0-9a-f]{40,64}$/i.test(trimmed);
  if (!trimmed || isRawHash) {
    const id = (repoId ?? trimmed).slice(0, 6);
    return id ? `Unnamed (${id})` : 'Unnamed repo';
  }
  return trimmed;
}

function formatProjectOptionLabel(
  project: string,
  repoId: string,
  duplicateNames: ReadonlySet<string>,
): string {
  const formatted = formatRunProjectName(project, repoId);
  if (formatted.startsWith('Unnamed')) {
    return formatted;
  }
  if (duplicateNames.has(project)) {
    return `${project} (${repoId.slice(0, 6)})`;
  }
  return project;
}

export default function ReplayView() {
  const projectsParam = useQueryParam('projects');
  const sessionsParam = useQueryParam('sessions');
  const sessionParam = useQueryParam('session');
  const rangeParam = useQueryParam('range');
  const accountParam = useQueryParam('account');

  const [query, setQuery] = useState('');
  const [agentFilter, setAgentFilter] = useState<string>('all');
  const [eventFilter, setEventFilter] = useState<EventFilter>('all');
  const [playheadMs, setPlayheadMs] = useState(0);
  const [externalSpanId, setExternalSpanId] = useState<string | null>(null);
  const [visibleEventLimit, setVisibleEventLimit] = useState(120);
  const [localAccounts, setLocalAccounts] = useState<readonly LocalAccountProfileStatus[]>([]);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchLocalAccounts(controller.signal)
      .then((res) => {
        if (res.status === 'ready') setLocalAccounts(res.data.accounts);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  const accountLabelByRef = useMemo(
    () => new Map(localAccounts.map((a) => [a.accountRef, a.label])),
    [localAccounts],
  );

  const activeAccountRef = useMemo(() => {
    if (!accountParam) return 'all';
    if (localAccounts.length === 0) return accountParam;
    return localAccounts.some((a) => a.accountRef === accountParam) ? accountParam : 'all';
  }, [accountParam, localAccounts]);

  const selectAccount = useCallback((value: string) => {
    setQueryParams({ account: value === 'all' ? null : value });
  }, []);

  const overviewProjects = usePollingStore((s) => s.overviewData?.usage.projects);
  const overviewFleet = usePollingStore((s) => s.overviewData?.performance.fleet);
  const allowedOverviewRanges = useAllowedRanges();

  // Respect plan range ceiling while keeping 1d (Today) always available
  const rangeOptions = useMemo<readonly ReplayRangeDays[]>(() => {
    const maxAllowed = Math.max(7, ...allowedOverviewRanges);
    return REPLAY_RANGE_OPTIONS.filter((d) => d === 1 || d <= maxAllowed);
  }, [allowedOverviewRanges]);

  const rawRangeDays = parseRangeParam(rangeParam);
  const rangeDays: ReplayRangeDays = rangeOptions.includes(rawRangeDays)
    ? rawRangeDays
    : rangeOptions[rangeOptions.length - 1] ?? 7;

  const explicitSessionIds = useMemo(() => parseListParam(sessionsParam), [sessionsParam]);
  const requiredSessionIds = useMemo(() => {
    const set = new Set(explicitSessionIds);
    if (sessionParam) set.add(sessionParam);
    return [...set];
  }, [explicitSessionIds, sessionParam]);

  const {
    sessions: rawSessions,
    isLoading: sessionsLoading,
    error: sessionsError,
    reload: reloadSessions,
  } = useReplaySessions({
      rangeDays,
      requiredIds: requiredSessionIds,
    });

  const archivedRepoIds = useMemo(() => {
    const set = new Set<string>();
    for (const p of overviewProjects ?? []) {
      if (p.archived) set.add(p.repoId);
    }
    return set;
  }, [overviewProjects]);

  const sessions = useMemo(
    () =>
      archivedRepoIds.size === 0
        ? rawSessions
        : rawSessions.filter((s) => !s.repoId || !archivedRepoIds.has(s.repoId)),
    [rawSessions, archivedRepoIds],
  );

  // Scope the project dropdown to runs inside the active window (plus any deep-linked runs)
  const windowSessions = useMemo(() => {
    const explicitSet = new Set(requiredSessionIds);
    const inWin = sessions.filter((s) => explicitSet.has(s.sessionId) || inRange(s, rangeDays));
    if (inWin.length > 0 || rangeParam != null) return inWin;
    return sessions;
  }, [sessions, rangeDays, rangeParam, requiredSessionIds]);

  const projects = useMemo(() => groupReplayProjects(windowSessions), [windowSessions]);

  const duplicateProjectNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of projects) {
      counts.set(p.project, (counts.get(p.project) ?? 0) + 1);
    }
    const dupes = new Set<string>();
    for (const [name, c] of counts) {
      if (c > 1) dupes.add(name);
    }
    return dupes;
  }, [projects]);

  const activeProjectId = useMemo(() => {
    const ids = parseListParam(projectsParam);
    if (ids.length === 1 && projects.some((p) => p.repoId === ids[0])) {
      return ids[0]!;
    }
    return 'all';
  }, [projectsParam, projects]);

  // Keep explicit deep-linked sessions visible even if outside default 1d range
  const rangeFilteredSessions = useMemo(() => {
    const explicitSet = new Set(explicitSessionIds);
    if (sessionParam) explicitSet.add(sessionParam);
    return sessions.filter((s) => {
      if (activeProjectId !== 'all') {
        const key = s.repoId || s.project || 'unknown';
        if (key !== activeProjectId) return false;
      }
      if (explicitSet.has(s.sessionId)) return true;
      return inRange(s, rangeDays);
    });
  }, [sessions, activeProjectId, rangeDays, explicitSessionIds, sessionParam]);

  // If 1d is empty on initial open (no explicit range param), gracefully fall back to all loaded sessions
  const effectiveSessions = useMemo(() => {
    if (rangeFilteredSessions.length > 0 || rangeParam != null || activeProjectId !== 'all') {
      return rangeFilteredSessions;
    }
    return sessions;
  }, [rangeFilteredSessions, rangeParam, activeProjectId, sessions]);

  const availableAgents = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of effectiveSessions) {
      counts.set(s.agent, (counts.get(s.agent) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [effectiveSessions]);

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return effectiveSessions.filter((s) => {
      if (agentFilter !== 'all' && s.agent !== agentFilter) return false;
      if (activeAccountRef !== 'all' && s.accountRef !== activeAccountRef) return false;
      if (!q) return true;
      const agentLabel = getAgentDisplay(s.agent).label.toLowerCase();
      const accountLabel = s.accountRef ? (accountLabelByRef.get(s.accountRef) ?? '').toLowerCase() : '';
      return (
        (s.project || '').toLowerCase().includes(q) ||
        (s.repoId || '').toLowerCase().includes(q) ||
        agentLabel.includes(q) ||
        accountLabel.includes(q) ||
        s.agent.toLowerCase().includes(q) ||
        s.sessionId.toLowerCase().includes(q)
      );
    });
  }, [effectiveSessions, agentFilter, activeAccountRef, accountLabelByRef, query]);

  const treeRows = useMemo(() => buildRunTreeRows(filteredSessions), [filteredSessions]);

  // Resolve focused run from ?session= or ?sessions= or newest visible run
  const focusedSessionId = useMemo(() => {
    if (sessionParam && sessions.some((s) => s.sessionId === sessionParam)) return sessionParam;
    const firstExplicit = explicitSessionIds.find((id) =>
      sessions.some((s) => s.sessionId === id),
    );
    if (firstExplicit) return firstExplicit;
    return treeRows[0]?.session.sessionId ?? null;
  }, [sessionParam, explicitSessionIds, sessions, treeRows]);

  // Load the entire swarm tree around the focused run (parent + children)
  const swarmIds = useMemo(() => {
    if (!focusedSessionId) return [];
    const base = collectSwarmSessionIds(focusedSessionId, sessions);
    // Include any explicitly deep-linked comparison sessions alongside the focused tree
    const combined = [...base];
    for (const id of explicitSessionIds) {
      if (!combined.includes(id) && sessions.some((s) => s.sessionId === id)) {
        combined.push(id);
      }
    }
    return combined;
  }, [focusedSessionId, sessions, explicitSessionIds]);

  const replayStates = useReplays(swarmIds);

  // If the loaded replay reveals spawnedSessionIds not yet in SessionSummary list, load them too
  const expandedSwarmIds = useMemo(() => {
    if (!focusedSessionId) return swarmIds;
    const focusedState = replayStates.find((st) => st.sessionId === focusedSessionId);
    const spawned = focusedState?.replay?.spawnedSessionIds ?? [];
    if (spawned.length === 0) return swarmIds;
    const set = new Set(swarmIds);
    for (const id of spawned) set.add(id);
    return [...set];
  }, [focusedSessionId, swarmIds, replayStates]);

  const extraIds = useMemo(
    () => expandedSwarmIds.filter((id) => !swarmIds.includes(id)),
    [expandedSwarmIds, swarmIds],
  );
  const extraStates = useReplays(extraIds);

  const allLoadedStates = useMemo(
    () => [...replayStates, ...extraStates],
    [replayStates, extraStates],
  );

  const sessionById = useMemo(() => {
    const map = new Map(sessions.map((s) => [s.sessionId, s]));
    return map;
  }, [sessions]);

  const lanes = useMemo<SessionLane[]>(
    () =>
      allLoadedStates.map((st, index) => ({
        sessionId: st.sessionId,
        replay: st.replay,
        session: sessionById.get(st.sessionId) ?? null,
        isLoading: st.isLoading,
        error: st.error,
        index,
      })),
    [allLoadedStates, sessionById],
  );

  const waterfall = useMemo(() => buildWaterfallModel(lanes), [lanes]);

  // Reset playhead and event pagination only when switching to a different swarm root
  // (never wipe playhead when clicking a child track span inside the same swarm).
  const swarmRootId = waterfall.tracks[0]?.sessionId ?? focusedSessionId;
  useEffect(() => {
    setPlayheadMs(0);
    setVisibleEventLimit(120);
  }, [swarmRootId]);

  useEffect(() => {
    setVisibleEventLimit(120);
  }, [eventFilter]);

  // Keyboard shortcut: Cmd+F / Ctrl+F or '/' focuses the run filter input
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (!inInput && e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const selectRun = useCallback((id: string) => {
    setQueryParams({ session: id, sessions: null });
  }, []);

  const selectProject = useCallback((repoId: string) => {
    setQueryParams({
      projects: repoId === 'all' ? null : repoId,
      session: null,
      sessions: null,
    });
  }, []);

  const selectRange = useCallback((next: ReplayRangeDays) => {
    setQueryParams({
      range: next === 1 ? null : String(next),
      session: null,
      sessions: null,
    });
  }, []);

  const focusedSession = focusedSessionId ? (sessionById.get(focusedSessionId) ?? null) : null;
  const focusedTrack =
    waterfall.tracks.find((t) => t.sessionId === focusedSessionId) ?? waterfall.tracks[0] ?? null;

  const filteredEvents = useMemo(() => {
    return waterfall.events.filter((ev) => {
      if (eventFilter === 'highlights') return ev.kind === 'keyframe' || ev.tone === 'error';
      if (eventFilter === 'errors') return ev.tone === 'error' || ev.kind === 'verify';
      if (eventFilter === 'edits') return ev.kind === 'edit';
      return true;
    });
  }, [waterfall.events, eventFilter]);

  const activeProjectOption =
    activeProjectId === 'all'
      ? null
      : projects.find((p) => p.repoId === activeProjectId) ?? null;

  const rangeUpdating = sessionsLoading && sessions.length > 0;

  if (sessionsLoading && sessions.length === 0) {
    return <RoutePending eyebrow="Replay" label="Loading runs" delayMs={0} />;
  }

  return (
    <div className={styles.page}>
      <div className={styles.headerRow}>
        <ViewHeader
          eyebrow="Replay"
          title={activeProjectOption ? activeProjectOption.project : 'Runs'}
          demo={isDemoActive()}
        />
      </div>

      {sessions.length === 0 ? (
        <>
          <div className={styles.filterBar} aria-label="Run window">
            <RangePills<ReplayRangeDays>
              value={rangeDays}
              options={rangeOptions}
              onChange={selectRange}
              loading={rangeUpdating}
            />
          </div>
          {sessionsError ? (
            <StatusState
              tone="danger"
              eyebrow="Runs"
              title="Could not load session history"
              hint={sessionsError}
              actionLabel="Retry"
              onAction={reloadSessions}
            />
          ) : (
            <EmptyState
              large
              title="No runs recorded yet"
              hint="Start a coding agent session and Seorak will record its content-free trace here."
            />
          )}
        </>
      ) : (
        <>
          {/* Single unified toolbar row */}
          <div className={styles.filterBar} aria-label="Run filters">
            <div className={styles.filterControls}>
              <RangePills<ReplayRangeDays>
                value={rangeDays}
                options={rangeOptions}
                onChange={selectRange}
                loading={rangeUpdating}
              />

              <label className={styles.selectWrap}>
                <span className={styles.srOnly}>Project filter</span>
                <select
                  className={styles.projectSelect}
                  value={activeProjectId}
                  onChange={(e) => selectProject(e.target.value)}
                  aria-label="Filter by project"
                >
                  <option value="all">All Projects ({projects.length})</option>
                  {projects.map((p) => (
                    <option key={p.repoId} value={p.repoId}>
                      {formatProjectOptionLabel(p.project, p.repoId, duplicateProjectNames)} ({p.sessions.length})
                    </option>
                  ))}
                </select>
              </label>

              {localAccounts.length >= 2 ? (
                <label className={styles.selectWrap}>
                  <span className={styles.srOnly}>Account filter</span>
                  <select
                    className={styles.projectSelect}
                    value={activeAccountRef}
                    onChange={(e) => selectAccount(e.target.value)}
                    aria-label="Filter by account"
                  >
                    <option value="all">All Accounts ({localAccounts.length})</option>
                    {localAccounts.map((acc) => (
                      <option key={acc.accountRef} value={acc.accountRef}>
                        {acc.label}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}

              {availableAgents.length > 1 ? (
                <SegmentedControl<string>
                  value={agentFilter}
                  onChange={setAgentFilter}
                  size="sm"
                  ariaLabel="Filter by agent"
                  options={[
                    { value: 'all', label: 'All' },
                    ...availableAgents.map(([agentId, count]) => ({
                      value: agentId,
                      label: (
                        <>
                          {getAgentDisplay(agentId).shortLabel}
                          <span className={styles.pillCount}>{count}</span>
                        </>
                      ),
                    })),
                  ]}
                />
              ) : null}

              <label className={styles.searchWrap}>
                <span className={styles.srOnly}>Filter runs</span>
                <input
                  ref={searchInputRef}
                  type="search"
                  className={styles.searchInput}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Filter runs (/)"
                />
              </label>
            </div>

            <div className={styles.scopeCount}>
              {treeRows.length} {treeRows.length === 1 ? 'run' : 'runs'}
              {overviewFleet && overviewFleet.treeCount > 0 ? (
                <span
                  title={`Multi-agent fleet economics across ${overviewFleet.treeCount} trees (${overviewFleet.childSessions} child sessions, ${overviewFleet.childEdits}/${overviewFleet.treeEdits} child edits)`}
                >
                  {' '}
                  | {overviewFleet.treeCount}{' '}
                  {overviewFleet.treeCount === 1 ? 'tree' : 'trees'}
                  {overviewFleet.meanFanOut != null
                    ? ` (${fmtDecimal(overviewFleet.meanFanOut, 1)}x fan-out`
                    : ''}
                  {overviewFleet.childEditShare != null
                    ? `, ${fmtRatePct(overviewFleet.childEditShare, 0)} child edits`
                    : ''}
                  {overviewFleet.meanFanOut != null ? ')' : ''}
                </span>
              ) : null}
            </div>
          </div>

          <div
            className={styles.workbench}
            data-range-updating={rangeUpdating ? 'true' : undefined}
          >
            {/* Left rail: Filterable Run & Swarm Tree List */}
            <aside className={styles.runListRail} aria-label="Recorded runs">
              {treeRows.length === 0 ? (
                <div className={styles.railEmpty}>
                  No runs match the current filters.
                </div>
              ) : (
                <ul className={styles.runList}>
                  {treeRows.map((row) => {
                    const s = row.session;
                    const disp = getAgentDisplay(s.agent);
                    const active = s.sessionId === focusedSessionId;
                    const isLive = s.status === 'active' || s.awaitingInput === true;
                    return (
                      <li key={s.sessionId}>
                        <button
                          type="button"
                          className={`${styles.runItem} ${active ? styles.runItemActive : ''}`}
                          style={{ paddingLeft: `${12 + row.depth * 14}px` }}
                          onClick={() => selectRun(s.sessionId)}
                          aria-current={active ? 'true' : undefined}
                        >
                          <div className={styles.runItemTop}>
                            <span className={styles.runItemIdentity}>
                              {row.depth > 0 ? (
                                <span className={styles.treeElbow} aria-hidden="true" />
                              ) : null}
                              <ProjectSquircle
                                projectKey={projectSquircleKey(s.repoId, s.project)}
                                label={s.project}
                                size="xs"
                              />
                              <span className={styles.runProject}>
                                {formatRunProjectName(s.project, s.repoId)}
                              </span>
                              {isLive ? (
                                <span className={styles.liveWord}>live</span>
                              ) : null}
                            </span>
                            <span className={styles.runTime}>
                              {formatRelativeTime(s.lastEventAt) || formatRunDuration(s.elapsedSeconds)}
                            </span>
                          </div>
                          <div className={styles.runItemMeta}>
                            <span>{disp.shortLabel}</span>
                            {s.accountRef && accountLabelByRef.get(s.accountRef) ? (
                              <span>{accountLabelByRef.get(s.accountRef)}</span>
                            ) : null}
                            <span>{formatRunDuration(s.elapsedSeconds)}</span>
                            <span className={styles.runCost}>{formatCost(s.costUsd)}</span>
                          </div>
                          {row.childCount > 0 || s.awaitingInput ? (
                            <div className={styles.runItemBadges}>
                              {row.childCount > 0 ? (
                                <span className={styles.swarmBadge}>
                                  Swarm +{row.childCount}
                                </span>
                              ) : null}
                              {s.awaitingInput ? (
                                <span className={styles.awaitingBadge}>Waiting on you</span>
                              ) : null}
                            </div>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </aside>

            {/* Main stage: Run Summary + Branching Waterfall + Receipt Rail + Event Log */}
            <div className={styles.stageColumn}>
              {!focusedSession && !focusedTrack ? (
                <EmptyState
                  title="Select a run to inspect"
                  hint="Pick any session or swarm root on the left to inspect its trace waterfall and verification receipt."
                />
              ) : (
                <>
                  {/* Run Summary Header Strip */}
                  <section className={styles.runSummaryCard} aria-label="Selected run summary">
                    <div className={styles.runSummaryLeft}>
                      <ProjectSquircle
                        projectKey={projectSquircleKey(
                          focusedSession?.repoId ?? focusedTrack?.repoId ?? 'run',
                          focusedSession?.project ?? focusedTrack?.project ?? 'Run',
                        )}
                        label={focusedSession?.project ?? focusedTrack?.project ?? 'Run'}
                        size="sm"
                      />
                      <div>
                        <div className={styles.runSummaryTitle}>
                          <span>
                            {formatRunProjectName(
                              focusedSession?.project ?? focusedTrack?.project,
                              focusedSession?.repoId ?? focusedTrack?.repoId,
                            )}
                          </span>
                          <span className={styles.agentMetaText}>
                            {getAgentDisplay(
                              focusedSession?.agent ?? focusedTrack?.agent ?? 'unknown',
                            ).label}
                          </span>
                          {waterfall.tracks.length > 1 ? (
                            <span className={styles.swarmMetaText}>
                              Swarm ({waterfall.tracks.length} tracks)
                            </span>
                          ) : null}
                        </div>
                        <div className={styles.runSummarySub}>
                          Run {focusedSessionId?.slice(0, 12)}
                        </div>
                      </div>
                    </div>

                    <div className={styles.runKpiRow}>
                      {(() => {
                        const isSwarm = waterfall.tracks.length > 1;
                        const summaryDurationMs = isSwarm
                          ? waterfall.totalSpanMs
                          : (focusedTrack?.durationMs ?? 0);
                        const pricedCosts = waterfall.tracks
                          .map((t) => t.totalCostUsd)
                          .filter((c): c is number => c != null);
                        const summaryCost = isSwarm
                          ? pricedCosts.length > 0
                            ? pricedCosts.reduce((sum, c) => sum + c, 0)
                            : null
                          : (focusedTrack?.totalCostUsd ?? focusedSession?.costUsd ?? null);
                        const summaryTools = isSwarm
                          ? waterfall.tracks.reduce((sum, t) => sum + t.toolCallCount, 0)
                          : (focusedTrack?.toolCallCount ?? focusedSession?.toolCallCount ?? 0);
                        const summaryTokens = isSwarm
                          ? waterfall.tracks.reduce((sum, t) => sum + t.tokensTotal, 0)
                          : (focusedTrack?.tokensTotal ?? focusedSession?.tokens.total ?? 0);
                        const summaryErrors = isSwarm
                          ? waterfall.totalErrors
                          : (focusedTrack?.errorCount ?? 0);
                        return (
                          <>
                            <div className={styles.runKpi}>
                              <span className={styles.runKpiLabel}>Duration</span>
                              <span className={styles.runKpiVal}>
                                {formatElapsedClock(
                                  summaryDurationMs,
                                  Math.max(1_000, summaryDurationMs),
                                )}
                              </span>
                            </div>
                            <div className={styles.runKpi}>
                              <span className={styles.runKpiLabel}>Cost</span>
                              <span className={styles.runKpiVal}>
                                {formatCost(summaryCost)}
                              </span>
                            </div>
                            <div className={styles.runKpi}>
                              <span className={styles.runKpiLabel}>
                                {isSwarm ? 'Swarm Tools' : 'Tools'}
                              </span>
                              <span className={styles.runKpiVal}>
                                {summaryTools.toLocaleString()}
                              </span>
                            </div>
                            <div className={styles.runKpi}>
                              <span className={styles.runKpiLabel}>Tokens</span>
                              <span className={styles.runKpiVal}>
                                {formatTokens(summaryTokens)}
                              </span>
                            </div>
                            <div className={styles.runKpi}>
                              <span className={styles.runKpiLabel}>Errors</span>
                              <span className={styles.runKpiVal}>
                                {summaryErrors.toLocaleString()}
                              </span>
                            </div>
                          </>
                        );
                      })()}
                    </div>
                  </section>

                  {/* Branching Swarm DAG & Trace Waterfall */}
                  <RunsWaterfall
                    model={waterfall}
                    focusedSessionId={focusedSessionId}
                    playheadMs={playheadMs}
                    onPlayheadChange={setPlayheadMs}
                    onFocusSession={selectRun}
                    externalSelectedSpanId={externalSpanId}
                    onClearExternalSpan={() => setExternalSpanId(null)}
                  />

                  {/* Run Receipt & Handoff Rail */}
                  <RunReceiptRail
                    sessionId={focusedSessionId}
                    fallbackReceipt={focusedTrack?.integrity ?? null}
                    projectLabel={focusedSession?.project ?? focusedTrack?.project ?? 'this project'}
                  />

                  {/* Compact Content-Free Event Timeline */}
                  <section className={styles.eventLogCard} aria-label="Content-free event stream">
                    <div className={styles.eventLogHeader}>
                      <div className={styles.eventLogTitleGroup}>
                        <span className={styles.sectionEyebrow}>Trace Stream</span>
                        <span className={styles.mutedMeta}>
                          {filteredEvents.length} events
                        </span>
                      </div>
                      <SegmentedControl<'all' | 'highlights' | 'errors' | 'edits'>
                        value={eventFilter}
                        onChange={setEventFilter}
                        size="sm"
                        ariaLabel="Filter trace events"
                        options={[
                          { value: 'all', label: 'All' },
                          { value: 'highlights', label: 'Highlights' },
                          { value: 'errors', label: 'Errors and Checks' },
                          { value: 'edits', label: 'Edits' },
                        ]}
                      />
                    </div>

                    {filteredEvents.length === 0 ? (
                      <div className={styles.eventEmpty}>No events in this filter.</div>
                    ) : (
                      <>
                        <div className={styles.eventTableWrap}>
                          <ul className={styles.eventList}>
                            {filteredEvents.slice(0, visibleEventLimit).map((ev) => (
                              <li key={ev.id}>
                                <button
                                  type="button"
                                  className={styles.eventRow}
                                  onClick={() => {
                                    setPlayheadMs(ev.elapsedMs);
                                    if (ev.spanId) setExternalSpanId(ev.spanId);
                                  }}
                                >
                                  <span className={styles.eventClock}>
                                    {formatElapsedClock(ev.elapsedMs, waterfall.totalSpanMs)}
                                  </span>
                                  <span
                                    className={`${styles.eventTitle} ${
                                      ev.tone === 'error'
                                        ? styles.valueErr
                                        : ev.tone === 'warn'
                                          ? styles.valueWarn
                                          : ''
                                    }`}
                                  >
                                    {ev.title}
                                  </span>
                                  <span className={styles.eventDetail}>{ev.detail ?? ''}</span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        </div>
                        {filteredEvents.length > visibleEventLimit ? (
                          <div className={styles.eventMoreRow}>
                            <span className={styles.mutedMeta}>
                              Showing {visibleEventLimit.toLocaleString()} of{' '}
                              {filteredEvents.length.toLocaleString()} events
                            </span>
                            <button
                              type="button"
                              className={styles.linkAction}
                              onClick={() => setVisibleEventLimit((n) => n + 120)}
                            >
                              Show 120 more
                            </button>
                          </div>
                        ) : null}
                      </>
                    )}
                  </section>
                </>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
