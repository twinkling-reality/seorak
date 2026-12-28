import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import ProjectSquircle, {
  ProjectIdentity,
  projectSquircleKey,
} from '../../components/ProjectSquircle/ProjectSquircle.js';
import RangePills from '../../components/RangePills/RangePills.jsx';
import StatusState from '../../components/StatusState/StatusState.jsx';
import OverviewStaleBanner from '../../components/Banner/OverviewStaleBanner.jsx';
import ToolIcon from '../../components/ToolIcon/ToolIcon.js';
import ViewHeader from '../../components/ViewHeader/ViewHeader.jsx';
import StatTabs, { type StatTabDef } from '../../components/StatTabs/StatTabs.js';
import { useTabs } from '../../hooks/useTabs.js';
import { RoutePending } from '../../motion/index.js';
import { useAllowedRanges, useOverview } from '../../hooks/useOverview.js';
import { isDemoActive } from '../../lib/demoMode.js';
import { formatModel } from '../../lib/modelMeta.js';
import {
  navigate,
  navigateToReplay,
  setQueryParam,
  useLocationHash,
  useQueryParam,
} from '../../lib/router.js';
import { forceRefresh } from '../../lib/stores/polling.js';
import {
  formatHonestAgentCost,
  getAgentDisplay,
} from '../../lib/agentLabels.js';
import { fmtPct } from '../../lib/voice/index.js';
import { fmtCount, formatCost, formatTokens } from '../../widgets/utils.js';
import ChurnBar from '../../components/viz/compare/ChurnBar.js';
import {
  AnnotatedStrip,
  type AnnotatedStripSegment,
} from '../../widgets/bodies/atoms/AnnotatedStrip.js';
import {
  STRIP_TAIL_FILL,
  vizSeqColor,
} from '../../widgets/bodies/atoms/shareStripRamp.js';
import { type RangeDays } from '../OverviewView/overview-utils.js';
import AgentsHistoryChart from './AgentsHistoryChart.js';
import AgentBreakdownStage, { type AgentStageRow } from './AgentBreakdownStage.js';
import AgentsRepoFilter from './AgentsRepoFilter.js';
import { FleetEconomicsSection } from './FleetEconomicsSection.js';
import { aggregateAgentSeries } from './agentsScope.js';
import {
  buildAgentsCoverage,
  buildAgentsHistory,
  buildAgentsVerificationYield,
  buildAgentsWhere,
  rankAgents,
} from './agentsVerdict.js';
import styles from './AgentsView.module.css';

const AGENT_TABS = ['where', 'models', 'coverage'] as const;
type SecondaryTab = (typeof AGENT_TABS)[number];

function isUnknownAgentId(agentId: string): boolean {
  const key = agentId.trim().toLowerCase();
  return !key || key === 'unknown' || key === 'unattributed';
}

function parseRangeParam(raw: string | null): RangeDays | null {
  if (raw === '7') return 7;
  if (raw === '30') return 30;
  if (raw === '90') return 90;
  return null;
}

export default function AgentsView(): ReactNode {
  const rangeParam = useQueryParam('range');
  const locationHash = useLocationHash();
  const [rangeDays, setRangeDays] = useState<RangeDays>(() => parseRangeParam(rangeParam) ?? 7);
  const [selectedRepoIds, setSelectedRepoIds] = useState<string[]>([]);
  const tabControl = useTabs(AGENT_TABS, 'where');
  const { activeTab, setActiveTab } = tabControl;
  const [swarmsExpanded, setSwarmsExpanded] = useState(false);
  const [focusedAgent, setFocusedAgent] = useState<string | null>(null);

  const { overview, isLoading, error, isStale } = useOverview(rangeDays);
  const allowedRanges = useAllowedRanges();

  useEffect(() => {
    const parsed = parseRangeParam(rangeParam);
    if (parsed !== null && parsed !== rangeDays && allowedRanges.includes(parsed)) {
      setRangeDays(parsed);
    }
  }, [rangeParam, allowedRanges, rangeDays]);

  useEffect(() => {
    if (allowedRanges.length > 0 && !allowedRanges.includes(rangeDays)) {
      setRangeDays(allowedRanges[allowedRanges.length - 1]);
    }
  }, [allowedRanges, rangeDays]);

  useEffect(() => {
    if (!locationHash) return;
    if (locationHash === 'where' || locationHash === 'models' || locationHash === 'coverage') {
      setActiveTab(locationHash);
    }
    const el = document.getElementById(locationHash);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [locationHash, setActiveTab]);

  const handleRangeChange = useCallback((next: RangeDays) => {
    setRangeDays(next);
    setQueryParam('range', String(next));
  }, []);

  const nonArchivedProjects = useMemo(
    () => overview.usage.projects.filter((p) => !p.archived),
    [overview.usage.projects],
  );

  const selectedSet = useMemo(
    () => (selectedRepoIds.length > 0 ? new Set(selectedRepoIds) : null),
    [selectedRepoIds],
  );

  const scoped = useMemo(() => {
    if (!selectedSet) {
      return {
        byAgent: overview.tools.byAgent,
        agentOutcomes: overview.tools.agentOutcomes,
        agentOutcomesUnusable: overview.tools.agentOutcomesUnusable,
        byModel: overview.tools.byModel,
        agentModels: overview.tools.agentModels,
        agentDaily: overview.tools.agentDaily,
        agentHourly: overview.activity.agentHourly,
      };
    }
    const chosen = nonArchivedProjects.filter((p) => selectedSet.has(p.repoId));
    return aggregateAgentSeries(chosen);
  }, [overview, nonArchivedProjects, selectedSet]);

  const rankedAll = useMemo(() => rankAgents(scoped.byAgent), [scoped.byAgent]);
  const firstClassAgents = useMemo(
    () => rankedAll.filter((a) => !isUnknownAgentId(a.agent)),
    [rankedAll],
  );
  const firstClassIds = useMemo(
    () => firstClassAgents.map((a) => a.agent),
    [firstClassAgents],
  );
  const unknownAgents = useMemo(
    () => rankedAll.filter((a) => isUnknownAgentId(a.agent)),
    [rankedAll],
  );
  const unknownSessions = unknownAgents.reduce((sum, a) => sum + a.sessions, 0);

  const verificationYield = useMemo(
    () => buildAgentsVerificationYield(scoped.byAgent, overview.integrity, selectedSet),
    [scoped.byAgent, overview.integrity, selectedSet],
  );

  const whereRows = useMemo(
    () => buildAgentsWhere(nonArchivedProjects, firstClassIds),
    [nonArchivedProjects, firstClassIds],
  );

  const historySeries = useMemo(
    () =>
      buildAgentsHistory(
        scoped.agentDaily,
        scoped.agentHourly,
        firstClassIds,
        rangeDays,
        Date.now(),
        new Date().getTimezoneOffset(),
        firstClassAgents,
      ),
    [scoped.agentDaily, scoped.agentHourly, firstClassIds, rangeDays, firstClassAgents],
  );

  const coverageRows = useMemo(
    () => buildAgentsCoverage(firstClassAgents),
    [firstClassAgents],
  );

  const scopedReceipts = useMemo(() => {
    const receipts = overview.integrity.recentReceipts;
    return selectedSet ? receipts.filter((r) => selectedSet.has(r.repoId)) : receipts;
  }, [overview.integrity.recentReceipts, selectedSet]);

  const scopedSwarms = useMemo(() => {
    const trees = overview.integrity.contention.subagentTrees;
    const filtered = selectedSet ? trees.filter((t) => selectedSet.has(t.repoId)) : trees;
    return [...filtered].sort(
      (a, b) =>
        (b.siblingCollisionRate ?? 0) - (a.siblingCollisionRate ?? 0) ||
        (b.fanOut ?? 0) - (a.fanOut ?? 0) ||
        b.totalNodes - a.totalNodes,
    );
  }, [overview.integrity.contention.subagentTrees, selectedSet]);

  const outcomeByAgent = useMemo(
    () => new Map(scoped.agentOutcomes.map((o) => [o.agent, o])),
    [scoped.agentOutcomes],
  );

  // Per-agent verification + hygiene + swarm stats
  const agentStats = useMemo(() => {
    return firstClassAgents.map((rollup) => {
      const display = getAgentDisplay(rollup.agent, rollup.capabilities);
      const myReceipts = scopedReceipts.filter((r) => r.agent === rollup.agent);
      const evaluated = myReceipts.length;
      const clean = myReceipts.filter((r) => r.receipt.status === 'clean').length;
      const stale = myReceipts.filter((r) => r.receipt.status === 'stale_verification').length;
      const hygieneWarnings = myReceipts.filter(
        (r) => r.receipt.status === 'hygiene_warning',
      ).length;
      const unverified = myReceipts.filter((r) => r.receipt.status === 'unverified').length;

      const myTrees = scopedSwarms.filter(
        (t) => t.rootAgent === rollup.agent || t.agents.includes(rollup.agent),
      );
      const maxFanOut = myTrees.reduce((m, t) => Math.max(m, t.fanOut ?? 0), 0);
      const collisionRates = myTrees
        .map((t) => t.siblingCollisionRate)
        .filter((r): r is number => r != null);
      const avgCollisionRate =
        collisionRates.length > 0
          ? collisionRates.reduce((s, v) => s + v, 0) / collisionRates.length
          : null;

      const outcome = outcomeByAgent.get(rollup.agent);
      const costMetric = formatHonestAgentCost(rollup.costUsd, rollup.agent, rollup.capabilities);
      const canErrorRate = rollup.capabilities.toolResult === 'both';

      return {
        rollup,
        display,
        evaluated,
        clean,
        stale,
        hygieneWarnings,
        unverified,
        treesCount: myTrees.length,
        maxFanOut,
        avgCollisionRate,
        survivalRate: outcome?.survivalRate ?? null,
        survivalLines: outcome ? `${fmtCount(outcome.linesSurviving)}/${fmtCount(outcome.linesAuthored)}` : null,
        costText: costMetric.empty ? '--' : costMetric.text,
        costReason: costMetric.reason,
        errorRate: canErrorRate ? (rollup.errorRate?.rate ?? null) : null,
      };
    }).sort((a, b) => b.rollup.sessions - a.rollup.sessions);
  }, [firstClassAgents, scopedReceipts, scopedSwarms, outcomeByAgent]);

  const activeWindowDays = overview.generatedAt ? overview.rangeDays : rangeDays;
  const rangeUpdating = overview.generatedAt !== '' && overview.rangeDays !== rangeDays;

  // Compact 1-2 line verdict headline
  const verdictLine = useMemo(() => {
    if (agentStats.length === 0) {
      return `No attributed agent runs in the last ${activeWindowDays} days.`;
    }
    const lead = agentStats[0];
    const totalSessions = agentStats.reduce((sum, a) => sum + a.rollup.sessions, 0);
    const totalWarnings = agentStats.reduce((sum, a) => sum + a.hygieneWarnings + a.unverified, 0);
    const share = totalSessions > 0 ? Math.round((lead.rollup.sessions / totalSessions) * 100) : 0;
    const warningNote =
      totalWarnings > 0
        ? ` ${totalWarnings} evaluated ${totalWarnings === 1 ? 'run needs' : 'runs need'} hygiene or verification review.`
        : ' All evaluated runs passed verification checks cleanly.';
    return `${lead.display.label} led with ${share}% of ${fmtCount(totalSessions)} sessions across ${agentStats.length} ${agentStats.length === 1 ? 'agent' : 'agents'} in the last ${activeWindowDays} days.${warningNote}`;
  }, [agentStats, activeWindowDays]);

  const modelsByAgent = useMemo(() => {
    const map = new Map<string, Array<{ model: string; calls: number; tokensTotal: number; costUsd: number | null }>>();
    for (const row of scoped.agentModels) {
      if (isUnknownAgentId(row.agent)) continue;
      const list = map.get(row.agent) ?? [];
      list.push(row);
      map.set(row.agent, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => b.tokensTotal - a.tokensTotal || b.calls - a.calls);
    }
    return map;
  }, [scoped.agentModels]);

  const stageRows = useMemo<AgentStageRow[]>(
    () =>
      agentStats.map((row) => ({
        id: row.rollup.agent,
        label: row.display.label,
        colorVar: row.display.colorVar,
        sessions: row.rollup.sessions,
        activeSessions: row.rollup.activeSessions,
        costUsd: row.rollup.costUsd,
        costText: row.costText,
        cleanRate: row.evaluated > 0 ? row.clean / row.evaluated : null,
        cleanCount: row.clean,
        evaluatedCount: row.evaluated,
        hygieneWarnings: row.hygieneWarnings,
        unverified: row.unverified,
        survivalRate: row.survivalRate,
        survivalLines: row.survivalLines,
        errorRate: row.errorRate,
        maxFanOut: row.maxFanOut,
        treesCount: row.treesCount,
        linesAdded: row.rollup.lines?.added ?? 0,
      })),
    [agentStats],
  );

  const agentsWithLines = useMemo(
    () =>
      agentStats.filter(
        (r) => r.rollup.lines != null && (r.rollup.lines.added > 0 || r.rollup.lines.removed > 0),
      ),
    [agentStats],
  );

  const projectByRepoId = useMemo(
    () => new Map(nonArchivedProjects.map((p) => [p.repoId, p])),
    [nonArchivedProjects],
  );

  const agentTabs = useMemo<ReadonlyArray<StatTabDef<SecondaryTab>>>(
    () => [
      {
        id: 'where',
        label: 'Where',
        value: 'Where',
        delta: whereRows.length > 0 ? { text: fmtCount(whereRows.length) } : undefined,
      },
      {
        id: 'models',
        label: 'Models',
        value: 'Models',
        delta: modelsByAgent.size > 0 ? { text: fmtCount(modelsByAgent.size) } : undefined,
      },
      {
        id: 'coverage',
        label: 'Capabilities',
        value: 'Capabilities',
      },
    ],
    [whereRows.length, modelsByAgent.size],
  );

  if (isLoading) {
    return <RoutePending eyebrow="Tools" label="Loading agents" delayMs={0} />;
  }

  if (error) {
    return (
      <StatusState
        tone="danger"
        eyebrow="Agents"
        title="Could not load agent scorecard"
        hint={error}
        actionLabel="Retry"
        onAction={forceRefresh}
      />
    );
  }

  return (
    <div className={styles.page}>
      <OverviewStaleBanner visible={isStale} />

      <div className={styles.headerRow}>
        <ViewHeader
          eyebrow="Tools"
          title="Agents"
          demo={isDemoActive()}
        />
        <div className={styles.controls}>
          <AgentsRepoFilter
            repos={nonArchivedProjects.map((p) => ({
              repoId: p.repoId,
              project: p.project,
              sessions: p.sessions,
            }))}
            selected={selectedRepoIds}
            onChange={setSelectedRepoIds}
          />
          <RangePills
            value={rangeDays}
            onChange={handleRangeChange}
            options={allowedRanges}
            ariaLabel="Agent lookback range"
            loading={rangeUpdating}
          />
        </div>
      </div>

      <div className="range-surface" data-range-updating={rangeUpdating ? 'true' : undefined}>
      <div id="verdict">
      {agentStats.length === 0 ? (
        <section className={styles.panel} aria-label="Agent summary">
          <div className={styles.emptyBox}>
            No agent sessions recorded in the last {activeWindowDays} days.
          </div>
        </section>
      ) : (
        <AgentBreakdownStage
          agents={stageRows}
          focusedAgent={focusedAgent}
          onFocusAgent={setFocusedAgent}
          summaryLine={verdictLine}
          unknownSessions={unknownSessions}
        />
      )}
      </div>

      {/* Visual-first Activity Timeline (RecordRail + Bklit Spline + Stem/Bar/Line + 24h Clock) */}
      {firstClassAgents.length > 0 ? (
        <section id="when" className={styles.panel} aria-label="Agent activity over time">
          <div className={styles.panelHeader}>
            <h2 className={styles.panelTitle}>Activity over Time</h2>
            <span className={styles.panelMeta}>Last {activeWindowDays} days</span>
          </div>
          <AgentsHistoryChart
            series={historySeries}
            focusedAgent={focusedAgent}
            onFocusAgent={setFocusedAgent}
          />
        </section>
      ) : null}

      {/* Multi-agent Line Churn Balance */}
      {agentsWithLines.length > 0 ? (
        <section className={styles.panel} aria-label="Edit volume balance by agent">
          <div className={styles.panelHeader}>
            <h2 className={styles.panelTitle}>Edit Volume Balance</h2>
            <span className={styles.panelMeta}>Lines Added vs Removed</span>
          </div>
          <div className={styles.churnGrid}>
            {agentsWithLines.map((row) => (
              <div key={row.rollup.agent} className={styles.churnCard}>
                <div className={styles.churnHead}>
                  <ToolIcon tool={row.rollup.agent} size={14} />
                  <strong className={styles.strongText}>{row.display.label}</strong>
                </div>
                <ChurnBar
                  added={row.rollup.lines!.added}
                  removed={row.rollup.lines!.removed}
                  format={fmtCount}
                />
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {verificationYield.handoffs.length > 0 || scopedSwarms.length > 0 ? (
        <div className={styles.twoCol}>
          {verificationYield.handoffs.length > 0 ? (
            <section className={styles.panel} aria-label="Cross-agent rescues">
              <div className={styles.panelHeader}>
                <h2 className={styles.panelTitle}>Rescue Handoffs</h2>
                <span className={styles.panelMeta}>{verificationYield.handoffs.length}</span>
              </div>
              <div className={styles.handoffList}>
                {verificationYield.handoffs.map((handoff) => {
                  const rescuer = getAgentDisplay(handoff.rescuerAgent);
                  const rescued = getAgentDisplay(handoff.rescuedFromAgent);
                  return (
                    <button
                      key={handoff.sessionId}
                      type="button"
                      className={styles.handoffBtn}
                      onClick={() =>
                        navigateToReplay(handoff.sessionId, handoff.repoId, rangeDays)
                      }
                    >
                      <span className={styles.handoffMain}>
                        <ProjectSquircle
                          projectKey={projectSquircleKey(handoff.repoId, handoff.project)}
                          label={handoff.project}
                          size="xs"
                        />
                        <strong>{rescuer.shortLabel}</strong>
                        <span className={styles.mutedText}>rescued</span>
                        <span>{rescued.shortLabel}</span>
                        <span className={styles.mutedText}>in {handoff.project}</span>
                      </span>
                      <span className={styles.handoffMeta}>
                        {handoff.rescuedFilesCount}{' '}
                        {handoff.rescuedFilesCount === 1 ? 'file' : 'files'}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {scopedSwarms.length > 0 ? (
            <section className={styles.panel} aria-label="Swarm contention">
              <div className={styles.panelHeader}>
                <h2 className={styles.panelTitle}>Swarm Fan-Out and Contention</h2>
                <div className={styles.headerMetaGroup}>
                  <span className={styles.panelMeta}>{scopedSwarms.length}</span>
                  {scopedSwarms.length > 6 ? (
                    <button
                      type="button"
                      className={styles.expandToggle}
                      onClick={() => setSwarmsExpanded((v) => !v)}
                    >
                      {swarmsExpanded ? 'Show Fewer' : `Show All ${scopedSwarms.length}`}
                    </button>
                  ) : null}
                </div>
              </div>
              <div className={styles.handoffList}>
                {(swarmsExpanded ? scopedSwarms : scopedSwarms.slice(0, 6)).map((tree) => {
                  const root = getAgentDisplay(tree.rootAgent);
                  return (
                    <button
                      key={tree.rootSessionId}
                      type="button"
                      className={styles.handoffBtn}
                      onClick={() =>
                        navigateToReplay(tree.rootSessionId, tree.repoId, rangeDays)
                      }
                    >
                      <span className={styles.handoffMain}>
                        <ProjectSquircle
                          projectKey={projectSquircleKey(tree.repoId, tree.project)}
                          label={tree.project}
                          size="sm"
                        />
                        <strong>{tree.project}</strong>
                        <span className={styles.mutedText}>
                          {root.shortLabel}, {tree.totalNodes} nodes, {tree.fanOut}x fan-out
                        </span>
                      </span>
                      <span
                        className={clsx(
                          styles.handoffMeta,
                          tree.siblingCollisionRate != null &&
                            tree.siblingCollisionRate > 0 &&
                            styles.toneCaution,
                        )}
                      >
                        {tree.siblingCollisionRate != null
                          ? `${fmtPct(tree.siblingCollisionRate)} collisions`
                          : '0% collisions'}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      {!selectedSet ? (
        <FleetEconomicsSection
          fleet={overview.performance.fleet}
          autonomy={overview.performance.autonomy}
          rangeDays={activeWindowDays}
        />
      ) : null}

      <section
        id={activeTab === 'models' || activeTab === 'coverage' || activeTab === 'where' ? activeTab : 'matrix'}
        className={styles.panel}
        aria-label="Agent breakdown"
      >
        <StatTabs
          layout="underline"
          tabs={agentTabs}
          tabControl={tabControl}
          tablistLabel="Agent evidence sections"
          idPrefix="agents"
        />

        <div className={styles.tabBody} role="tabpanel" id={`agents-panel-${activeTab}`}>
          {activeTab === 'where' ? (
            whereRows.length === 0 ? (
              <p className={styles.emptyBox}>No project edit volume split recorded yet.</p>
            ) : (
              <div className={styles.tableScroll}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>Project</th>
                      <th>Share</th>
                      {firstClassAgents.map((a) => (
                        <th key={a.agent} className={styles.numCol}>
                          {getAgentDisplay(a.agent).shortLabel}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {whereRows.map((row) => {
                      const proj = projectByRepoId.get(row.repoId);
                      const shareParts = firstClassIds
                        .map((aid) => {
                          const found = proj?.byAgent.find((x) => x.agent === aid);
                          return {
                            agent: aid,
                            value: found?.sessions ?? 0,
                            color: getAgentDisplay(aid).colorVar,
                            label: getAgentDisplay(aid).shortLabel,
                          };
                        })
                        .filter((p) => p.value > 0);
                      const shareTotal = shareParts.reduce((s, p) => s + p.value, 0);
                      return (
                        <tr
                          key={row.repoId}
                          className={styles.clickableRow}
                          onClick={() => navigate('project', row.repoId)}
                        >
                          <td>
                            <ProjectIdentity
                              projectKey={projectSquircleKey(row.repoId, row.project)}
                              label={row.project}
                              size="sm"
                            />
                          </td>
                          <td>
                            {shareTotal > 0 ? (
                              <span
                                className={styles.whereShareBar}
                                title={shareParts
                                  .map(
                                    (p) =>
                                      `${p.label}: ${Math.round((p.value / shareTotal) * 100)}%`,
                                  )
                                  .join(', ')}
                              >
                                {shareParts.map((p) => (
                                  <span
                                    key={p.agent}
                                    className={styles.whereShareSeg}
                                    style={{
                                      flexGrow: p.value,
                                      background: p.color,
                                    }}
                                  />
                                ))}
                              </span>
                            ) : (
                              '--'
                            )}
                          </td>
                          {row.cells.map((cell, i) => (
                            <td key={i} className={styles.numCol}>
                              {cell.empty ? '--' : cell.text}
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          ) : null}

          {activeTab === 'models' ? (
            modelsByAgent.size === 0 ? (
              <p className={styles.emptyBox}>
                No model breakdown recorded in the last {activeWindowDays} days.
              </p>
            ) : (
              <div className={styles.modelsGrid}>
                {firstClassAgents.map((a) => {
                  const list = modelsByAgent.get(a.agent) ?? [];
                  if (list.length === 0) return null;
                  const meta = getAgentDisplay(a.agent);
                  const head = list.slice(0, 4);
                  const tail = list.slice(4);
                  const totalWeight = list.reduce(
                    (s, m) => s + Math.max(m.tokensTotal, m.calls, 1),
                    0,
                  );
                  const stripSegs: AnnotatedStripSegment[] = head.map((m, idx) => ({
                    key: m.model,
                    label: formatModel(m.model),
                    value: Math.max(m.tokensTotal, m.calls, 1),
                    color: vizSeqColor(idx),
                  }));
                  if (tail.length > 0) {
                    stripSegs.push({
                      key: '__more_models__',
                      label: `+${tail.length} more`,
                      value: tail.reduce(
                        (s, m) => s + Math.max(m.tokensTotal, m.calls, 1),
                        0,
                      ),
                      color: STRIP_TAIL_FILL,
                    });
                  }
                  return (
                    <div key={a.agent} className={styles.modelCard}>
                      <div className={styles.modelCardHead}>
                        <ToolIcon tool={a.agent} size={14} />
                        <strong>{meta.label}</strong>
                      </div>
                      {stripSegs.length > 1 ? (
                        <div className={styles.modelStripWrap}>
                          <AnnotatedStrip
                            segments={stripSegs}
                            stripHeight={10}
                            ariaLabel={`${meta.label} model share`}
                            legendValueFor={(seg) =>
                              `${Math.round((seg.value / Math.max(1, totalWeight)) * 100)}%`
                            }
                          />
                        </div>
                      ) : null}
                      <ul className={styles.modelList}>
                        {list.slice(0, 6).map((m) => (
                          <li key={m.model} className={styles.modelRow}>
                            <span className={styles.modelName}>{formatModel(m.model)}</span>
                            <span className={styles.modelVal}>
                              {m.costUsd != null
                                ? formatCost(m.costUsd)
                                : `${formatTokens(m.tokensTotal)} tok`}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </div>
            )
          ) : null}

          {activeTab === 'coverage' ? (
            <div className={styles.tableScroll}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Stat Capability</th>
                    {firstClassAgents.map((a) => (
                      <th key={a.agent} className={styles.numCol}>
                        {getAgentDisplay(a.agent).shortLabel}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {coverageRows.map((row) => (
                    <tr key={row.id}>
                      <td>{row.label}</td>
                      {row.cells.map((cell, i) => (
                        <td
                          key={i}
                          className={clsx(
                            styles.numCol,
                            cell.tone === 'can' && styles.toneClean,
                            cell.tone === 'cannot' && styles.mutedText,
                          )}
                        >
                          {cell.text}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      </section>
      </div>
    </div>
  );
}
