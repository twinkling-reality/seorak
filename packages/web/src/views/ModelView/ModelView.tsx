import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import ViewHeader from '../../components/ViewHeader/ViewHeader.jsx';
import StatusState from '../../components/StatusState/StatusState.jsx';
import FloatingBanner from '../../components/Banner/FloatingBanner.jsx';
import RangePills from '../../components/RangePills/RangePills.jsx';
import SegmentedControl from '../../components/SegmentedControl/SegmentedControl.js';
import HourHeatmap, {
  type HourCell,
  type HourHeatmapPeak,
} from '../../components/viz/time/HourHeatmap.js';
import OutcomeRateBar from '../../components/viz/flow/OutcomeRateBar.js';
import { AnimatedNumber } from '../../components/viz/living/AnimatedNumber.js';
import {
  ContextMapGrid,
  type ContextMapTile,
  type ContextTileTone,
} from '../../components/viz/living/ContextMapGrid.js';
import {
  STRIP_TAIL_FILL,
  vizSeqColor,
} from '../../widgets/bodies/atoms/shareStripRamp.js';
import { HourCadenceChart } from '../../widgets/bodies/atoms/HourCadenceChart.js';
import { AnnotatedRing, type AnnotatedRingArc } from '../../widgets/bodies/atoms/AnnotatedRing.js';
import {
  AnnotatedStrip,
  type AnnotatedStripSegment,
} from '../../widgets/bodies/atoms/AnnotatedStrip.js';
import { RoutePending } from '../../motion/index.js';
import { useAuthStore } from '../../lib/stores/auth.js';
import { useDeveloperModel } from '../../hooks/useDeveloperModel.js';
import {
  refreshModel,
  MODEL_DEFAULT_RANGE_DAYS,
  type ModelRangeDays,
} from '../../lib/stores/model.js';
import { useAllowedRanges, useProjectOptions } from '../../hooks/useOverview.js';
import { isDemoActive } from '../../lib/demoMode.js';
import { navigate, setQueryParam, useQueryParam } from '../../lib/router.js';
import { count, fmtPct } from '../../lib/voice/index.js';
import { fmtCount } from '../../widgets/utils.js';
import ModelScopePicker from './ModelScopePicker.js';
import { modelInsightById } from './modelPresentationTypes.js';
import styles from './ModelView.module.css';

function parseRangeParam(raw: string | null): ModelRangeDays | null {
  if (raw === '7') return 7;
  if (raw === '30') return 30;
  if (raw === '90') return 90;
  return null;
}

function localSlot(utcDow: number, utcHour: number, offsetMinutes: number): {
  dow: number;
  hour: number;
} {
  const totalMinutes = utcDow * 24 * 60 + utcHour * 60 - offsetMinutes;
  const wrapped = ((totalMinutes % (7 * 24 * 60)) + 7 * 24 * 60) % (7 * 24 * 60);
  return {
    dow: Math.floor(wrapped / (24 * 60)),
    hour: Math.floor((wrapped % (24 * 60)) / 60),
  };
}

function localHourOnly(utcHour: number, offsetMinutes: number): number {
  const totalMinutes = utcHour * 60 - offsetMinutes;
  const wrapped = ((totalMinutes % (24 * 60)) + 24 * 60) % (24 * 60);
  return Math.floor(wrapped / 60);
}

function daypartIndex(hour: number): 0 | 1 | 2 | 3 {
  if (hour >= 5 && hour < 12) return 0;
  if (hour >= 12 && hour < 17) return 1;
  if (hour >= 17 && hour < 22) return 2;
  return 3;
}

const DAYPART_META = [
  { name: 'Morning', window: '5a to 12p' },
  { name: 'Afternoon', window: '12p to 5p' },
  { name: 'Evening', window: '5p to 10p' },
  { name: 'Late Night', window: '10p to 5a' },
] as const;

const FOCUS_TILE_TONES: ReadonlyArray<ContextTileTone> = [
  'sky',
  'lavender',
  'emerald',
  'amber',
  'rose',
  'aqua',
];

function daypartForHour(hour: number): { label: string; window: string } {
  if (hour >= 5 && hour < 12) return { label: 'Morning', window: '5am to noon, local' };
  if (hour >= 12 && hour < 17) return { label: 'Afternoon', window: 'Noon to 5pm, local' };
  if (hour >= 17 && hour < 22) return { label: 'Evening', window: '5pm to 10pm, local' };
  return { label: 'Late Night', window: '10pm to 5am, local' };
}

function formatEndReason(reason: string): string {
  switch (reason) {
    case 'prompt_input_exit':
      return 'Prompt Exit';
    case 'clear':
      return 'Cleared';
    case 'logout':
      return 'Logged Out';
    case 'bypass_permissions_disabled':
      return 'Permissions Closed';
    case 'other':
      return 'Other';
    default:
      return reason.replace(/_/g, ' ');
  }
}

export default function ModelView(): ReactNode {
  const user = useAuthStore((s) => s.user);
  const displayName = user?.handle?.trim() || 'You';
  const rangeParam = useQueryParam('range');
  const repoParam = useQueryParam('repoId');
  const [rangeDays, setRangeDays] = useState<ModelRangeDays>(
    () => parseRangeParam(rangeParam) ?? MODEL_DEFAULT_RANGE_DAYS,
  );
  const [repoId, setRepoId] = useState<string | null>(() => repoParam || null);
  const [daypartMetric, setDaypartMetric] = useState<'ship' | 'survival'>('ship');
  const [activeInsightId, setActiveInsightId] = useState<string | null>(null);
  const ranges = useAllowedRanges();
  const projects = useProjectOptions(rangeDays);

  useEffect(() => {
    const parsed = parseRangeParam(rangeParam);
    if (parsed !== null && parsed !== rangeDays && ranges.includes(parsed)) {
      setRangeDays(parsed);
    }
  }, [rangeParam, ranges, rangeDays]);

  useEffect(() => {
    const nextRepo = repoParam || null;
    if (nextRepo !== repoId) setRepoId(nextRepo);
  }, [repoParam, repoId]);

  useEffect(() => {
    if (ranges.length > 0 && !ranges.includes(rangeDays)) {
      setRangeDays(ranges[ranges.length - 1]);
    }
  }, [ranges, rangeDays]);

  const handleRangeChange = useCallback((next: ModelRangeDays) => {
    setRangeDays(next);
    setQueryParam('range', String(next));
  }, []);

  const handleRepoChange = useCallback((next: string | null) => {
    setRepoId(next);
    setQueryParam('repoId', next);
  }, []);

  const { snapshot, presentation, isLoading, isUpdating, error, isStale } = useDeveloperModel(
    rangeDays,
    {
      displayName,
      repoId,
    },
  );

  const offsetMinutes = useMemo(() => new Date().getTimezoneOffset(), []);

  // Build local 7x24 HourHeatmap cells + 24h cadence points from UTC hourlyDistribution
  const rhythm = useMemo(() => {
    const grid = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
    const byHour = Array<number>(24).fill(0);
    let maxCell = 0;
    let peakCell: HourHeatmapPeak | null = null;
    let totalSessions = 0;

    for (const bucket of snapshot.activity.hourlyDistribution) {
      if (bucket.sessions <= 0) continue;
      const { dow, hour } = localSlot(bucket.dow, bucket.hour, offsetMinutes);
      grid[dow]![hour] += bucket.sessions;
      byHour[hour] += bucket.sessions;
      totalSessions += bucket.sessions;
      if (grid[dow]![hour]! > maxCell) {
        maxCell = grid[dow]![hour]!;
        peakCell = { dow, hour };
      }
    }

    const cells: HourCell[] = [];
    for (let dow = 0; dow < 7; dow++) {
      for (let hour = 0; hour < 24; hour++) {
        const value = grid[dow]![hour]!;
        if (value > 0) cells.push({ dow, hour, value });
      }
    }

    const cadencePoints = byHour.map((value, hour) => ({ hour, value }));

    let peakHour = -1;
    let peakHourCount = 0;
    for (let h = 0; h < 24; h++) {
      if (byHour[h]! > peakHourCount) {
        peakHourCount = byHour[h]!;
        peakHour = h;
      }
    }

    return { cells, cadencePoints, peakCell, totalSessions, peakHour };
  }, [snapshot.activity.hourlyDistribution, offsetMinutes]);

  // Daypart conditional outcomes (keep BOTH ship rate and line survival available)
  const daypartOptions = useMemo(() => {
    const shipBuckets = snapshot.conditional?.shipByStartHour ?? [];
    let ship: {
      kind: 'ship';
      title: string;
      unit: string;
      rows: Array<{ label: string; window: string; num: number; den: number }>;
    } | null = null;
    if (shipBuckets.length > 0) {
      const parts = DAYPART_META.map((m) => ({
        label: m.name,
        window: m.window,
        num: 0,
        den: 0,
      }));
      for (const b of shipBuckets) {
        const lh = localHourOnly(b.hour, offsetMinutes);
        const idx = daypartIndex(lh);
        parts[idx]!.num += b.shipped;
        parts[idx]!.den += b.determinable;
      }
      if (parts.some((p) => p.den > 0)) {
        ship = {
          kind: 'ship',
          title: 'Ship Rate by Start Window',
          unit: 'runs',
          rows: parts,
        };
      }
    }

    const survBuckets = snapshot.conditional?.lineSurvivalByStartHour ?? [];
    let survivalPart: {
      kind: 'survival';
      title: string;
      unit: string;
      rows: Array<{ label: string; window: string; num: number; den: number }>;
    } | null = null;
    if (survBuckets.length > 0) {
      const parts = DAYPART_META.map((m) => ({
        label: m.name,
        window: m.window,
        num: 0,
        den: 0,
      }));
      for (const b of survBuckets) {
        const lh = localHourOnly(b.hour, offsetMinutes);
        const idx = daypartIndex(lh);
        parts[idx]!.num += b.linesSurviving;
        parts[idx]!.den += b.linesAuthored;
      }
      if (parts.some((p) => p.den > 0)) {
        survivalPart = {
          kind: 'survival',
          title: 'Line Survival by Start Window',
          unit: 'lines',
          rows: parts,
        };
      }
    }

    return { ship, survival: survivalPart };
  }, [snapshot.conditional, offsetMinutes]);

  const daypartConditional =
    daypartMetric === 'survival'
      ? (daypartOptions.survival ?? daypartOptions.ship)
      : (daypartOptions.ship ?? daypartOptions.survival);
  const canToggleDaypart = Boolean(daypartOptions.ship && daypartOptions.survival);

  // End reasons ring + Language/Work-type strips
  const endReasonArcs = useMemo<AnnotatedRingArc[]>(() => {
    const reasons = [...snapshot.outcomes.endReasons]
      .filter((r) => r.count > 0)
      .sort((a, b) => b.count - a.count);
    if (reasons.length === 0) return [];
    return reasons.slice(0, 5).map((r, i) => ({
      key: r.reason,
      label: formatEndReason(r.reason),
      value: r.count,
      color: vizSeqColor(i),
    }));
  }, [snapshot.outcomes.endReasons]);

  const endReasonTotal = useMemo(
    () => snapshot.outcomes.endReasons.reduce((s, r) => s + r.count, 0),
    [snapshot.outcomes.endReasons],
  );

  const languageSegments = useMemo<AnnotatedStripSegment[]>(() => {
    const raw = [...(snapshot.identity?.fileLanguageMix ?? [])]
      .filter((l) => l.calls > 0)
      .sort((a, b) => b.calls - a.calls);
    if (raw.length === 0) return [];
    const head = raw.slice(0, 5);
    const tail = raw.slice(5);
    const segs: AnnotatedStripSegment[] = head.map((l, i) => ({
      key: l.language,
      label: l.language,
      value: l.calls,
      color: vizSeqColor(i),
    }));
    if (tail.length > 0) {
      segs.push({
        key: '__other_lang__',
        label: `+${tail.length} more`,
        value: tail.reduce((s, l) => s + l.calls, 0),
        color: STRIP_TAIL_FILL,
      });
    }
    return segs;
  }, [snapshot.identity?.fileLanguageMix]);

  const languageTotal = useMemo(
    () => (snapshot.identity?.fileLanguageMix ?? []).reduce((s, l) => s + l.calls, 0),
    [snapshot.identity?.fileLanguageMix],
  );

  const workTypeSegments = useMemo<AnnotatedStripSegment[]>(() => {
    const raw = [...(snapshot.identity?.branchWorkTypeMix ?? [])]
      .filter((w) => w.sessions > 0)
      .sort((a, b) => b.sessions - a.sessions);
    if (raw.length === 0) return [];
    const head = raw.slice(0, 5);
    const tail = raw.slice(5);
    const segs: AnnotatedStripSegment[] = head.map((w, i) => ({
      key: w.workType,
      label: w.workType,
      value: w.sessions,
      color: vizSeqColor(i),
    }));
    if (tail.length > 0) {
      segs.push({
        key: '__other_work__',
        label: `+${tail.length} more`,
        value: tail.reduce((s, w) => s + w.sessions, 0),
        color: STRIP_TAIL_FILL,
      });
    }
    return segs;
  }, [snapshot.identity?.branchWorkTypeMix]);

  const workTypeTotal = useMemo(
    () => (snapshot.identity?.branchWorkTypeMix ?? []).reduce((s, w) => s + w.sessions, 0),
    [snapshot.identity?.branchWorkTypeMix],
  );

  const projectFocus = useMemo(
    () =>
      snapshot.focus.projectFocus
        .filter((p) => p.project.trim().length > 0 && p.sessions > 0)
        .sort((a, b) => b.sessions - a.sessions),
    [snapshot.focus.projectFocus],
  );

  const projectFocusTiles = useMemo<ContextMapTile[]>(() => {
    if (projectFocus.length === 0) return [];
    const head = projectFocus.slice(0, 7);
    const tail = projectFocus.slice(7);
    const tiles: ContextMapTile[] = head.map((item, idx) => ({
      id: item.repoId,
      label: item.project,
      value: item.sessions,
      valueText: `${fmtCount(item.sessions)} ${item.sessions === 1 ? 'run' : 'runs'}`,
      sublabel: `${Math.round((item.share ?? 0) * 100)}%`,
      tone: FOCUS_TILE_TONES[idx % FOCUS_TILE_TONES.length]!,
      onClick: () => navigate('project', item.repoId),
    }));
    if (tail.length > 0) {
      const tailSessions = tail.reduce((s, p) => s + p.sessions, 0);
      tiles.push({
        id: '__other_focus__',
        label: `+${tail.length} more repos`,
        value: tailSessions,
        valueText: `${fmtCount(tailSessions)} runs`,
        tone: 'hatched',
      });
    }
    return tiles;
  }, [projectFocus]);

  const projectFocusTotal = useMemo(
    () => projectFocus.reduce((s, p) => s + p.sessions, 0),
    [projectFocus],
  );

  const survival = snapshot.outcomes.lineSurvival;
  const priorSurvival = snapshot.accrual?.lineSurvival ?? null;
  const survivalDeltaPts =
    survival?.rate != null && priorSurvival?.rate != null
      ? Math.round((survival.rate - priorSurvival.rate) * 100)
      : null;
  const shipRate = snapshot.outcomes.shipRate;
  const insightLookup = useMemo(() => modelInsightById(presentation), [presentation]);
  const forming = presentation.forming;
  const insights = forming
    ? []
    : presentation.insights
        .map((ins) => {
          const lead = ins.hoverLines
            .map((line) => line.trim())
            .filter(Boolean)
            .join(' ');
          const detail = (ins.squircle.detail ?? '').trim();
          const text = lead || detail;
          const sub = lead && detail && detail !== lead ? detail : null;
          return {
            id: ins.id,
            label: ins.label,
            text,
            sub,
            citations: ins.squircle.citations,
            projectKey: ins.squircle.projectKey,
          };
        })
        .filter((ins) => ins.text.length > 0);

  return (
    <div className={styles.page}>
      <div className={styles.headerRow}>
        <ViewHeader
          eyebrow="Introspection"
          title="Model"
          demo={isDemoActive()}
        />
        <div className={styles.controls}>
          <ModelScopePicker projects={projects} selected={repoId} onChange={handleRepoChange} />
          <RangePills
            value={rangeDays}
            onChange={(v) => handleRangeChange(v as ModelRangeDays)}
            options={ranges}
            ariaLabel="Working pattern lookback"
            loading={isUpdating}
          />
        </div>
      </div>

      {isStale && (
        <FloatingBanner
          variant="info"
          eyebrow="Reconnecting"
          actions={[{ label: 'Retry', onClick: refreshModel }]}
        >
          Showing the last read of your recent work. The latest refresh did not land.
        </FloatingBanner>
      )}

      {isLoading ? (
        <RoutePending eyebrow="Introspection" label="Loading working pattern" delayMs={0} />
      ) : error ? (
        <StatusState
          tone="danger"
          eyebrow="Model unavailable"
          title="Could not read your recent work"
          hint="Seorak could not reach your data just now. Nothing has been lost, and a retry usually clears it."
          detail={error}
          meta="Working pattern"
          actionLabel="Retry"
          onAction={refreshModel}
        />
      ) : (
        <div className="range-surface" data-range-updating={isUpdating ? 'true' : undefined}>
          {/* Identity portrait narrative lead (honest forming state when thin, zero peer norms) */}
          {forming ? (
            <section className={styles.portraitPanel} aria-label="Working pattern forming">
              <div className={styles.panelHeader}>
                <h2 className={styles.panelTitle}>Pattern Still Forming</h2>
                <span className={styles.monoMeta}>
                  {forming.sessionCount} of {forming.sessionsRequired} runs
                </span>
              </div>
              <p className={styles.portraitProse}>
                {forming.sessionCount === 0
                  ? `No runs logged in the last ${rangeDays} days yet. Once at least ${forming.sessionsRequired} sessions settle in this window, Seorak compiles your working rhythm, focus, stack, and payoff portrait here.`
                  : `${count(forming.sessionCount, 'run')} logged in the last ${rangeDays} days. Capture ${count(Math.max(1, forming.sessionsRequired - forming.sessionCount), 'more run')} so Seorak can speak cleanly about your working rhythm without over-reading a thin window.`}
              </p>
            </section>
          ) : presentation.prose.length > 0 ? (
            <section className={styles.portraitPanel} aria-label="Working portrait">
              <p className={styles.portraitProse}>
                {presentation.prose.map((seg, idx) => {
                  if (seg.type === 'identityLead') {
                    return (
                      <span key={idx} className={styles.portraitLead}>
                        {seg.greeting}{' '}
                      </span>
                    );
                  }
                  if (seg.type === 'text') {
                    return <span key={idx}>{seg.text}</span>;
                  }
                  const insight = insightLookup[seg.insightId];
                  if (!insight) return null;
                  const isActive = activeInsightId === insight.id;
                  return (
                    <button
                      key={idx}
                      type="button"
                      className={clsx(
                        styles.portraitTerm,
                        isActive && styles.portraitTermActive,
                      )}
                      onClick={() =>
                        setActiveInsightId((prev) => (prev === insight.id ? null : insight.id))
                      }
                      title={insight.hoverLines.join(' ')}
                    >
                      {insight.linkedTerm}
                    </button>
                  );
                })}
              </p>
              {activeInsightId && insightLookup[activeInsightId] ? (() => {
                const chosen = insightLookup[activeInsightId]!;
                return (
                  <div className={styles.portraitEvidence} role="region" aria-label={chosen.label}>
                    <div className={styles.portraitEvidenceHead}>
                      <span className={styles.insightTitle}>{chosen.label}</span>
                      <button
                        type="button"
                        className={styles.portraitCloseBtn}
                        onClick={() => setActiveInsightId(null)}
                      >
                        Close
                      </button>
                    </div>
                    {chosen.hoverLines.length > 0 ? (
                      <p className={styles.insightLead}>{chosen.hoverLines.join(' ')}</p>
                    ) : null}
                    {chosen.squircle.citations.length > 0 ? (
                      <div className={styles.citationRow}>
                        {chosen.squircle.citations.map((c, cIdx) => (
                          <span key={`${c.field}-${cIdx}`} className={styles.citationPill}>
                            {c.text}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })() : null}
            </section>
          ) : null}

          <section className={styles.kpiGrid} aria-label="Cadence summary">
            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>Sessions in Rhythm</span>
              <span className={styles.kpiValue}>
                {rhythm.totalSessions > 0 ? (
                  <AnimatedNumber value={rhythm.totalSessions} format={(n) => fmtCount(Math.round(n))} />
                ) : (
                  '--'
                )}
              </span>
              <span className={styles.kpiFoot}>Last {rangeDays} days</span>
            </div>

            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>Peak Window</span>
              <span className={styles.kpiValue}>
                {rhythm.peakHour >= 0 ? daypartForHour(rhythm.peakHour).label : '--'}
              </span>
              <span className={styles.kpiFoot}>
                {rhythm.peakHour >= 0 ? daypartForHour(rhythm.peakHour).window : 'Local clock time'}
              </span>
            </div>

            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>Line Survival</span>
              <span className={styles.kpiValue}>
                {survival?.rate != null ? (
                  <AnimatedNumber value={survival.rate} format={(n) => fmtPct(n)} />
                ) : (
                  '--'
                )}
              </span>
              <span className={styles.kpiFoot}>
                {survival && survival.linesAuthored > 0
                  ? `${fmtCount(survival.linesSurviving)} of ${fmtCount(survival.linesAuthored)} lines`
                  : 'Awaiting matured commits'}
              </span>
            </div>

            <div className={styles.kpiCard}>
              <span className={styles.kpiLabel}>Ship Rate</span>
              <span className={styles.kpiValue}>
                {shipRate != null ? (
                  <AnimatedNumber value={shipRate} format={(n) => fmtPct(n)} />
                ) : (
                  '--'
                )}
              </span>
              <span className={styles.kpiFoot}>
                {shipRate != null
                  ? `${fmtCount(snapshot.outcomes.shipped)} of ${fmtCount(snapshot.outcomes.shipDeterminable)} ended runs`
                  : 'No git deltas measured yet'}
              </span>
            </div>
          </section>

          <section className={styles.panel} aria-label="Weekly rhythm heatmap">
            <div className={styles.panelHeader}>
              <div>
                <h2 className={styles.panelTitle}>Working Rhythm</h2>
                <p className={styles.panelSub}>
                  Session starts by weekday and local hour (p95-scaled, peak hour ringed).
                </p>
              </div>
              <span className={styles.monoMeta}>Local Time</span>
            </div>

            <div className={styles.vizInkScope}>
              <HourHeatmap
                data={rhythm.cells}
                peak={rhythm.peakCell}
                cellSize={20}
                scale="p95"
              />
            </div>
          </section>

          {/* 24-hour Cadence Spine + Conditional Daypart Outcomes */}
          {rhythm.totalSessions > 0 || daypartConditional != null || survival.linesAuthored > 0 ? (
            <div className={styles.twoCol}>
              {rhythm.totalSessions > 0 ? (
                <section className={styles.panel} aria-label="Hourly start cadence">
                  <div className={styles.panelHeader}>
                    <h2 className={styles.panelTitle}>Hourly Cadence</h2>
                    <span className={styles.monoMeta}>24h Clock</span>
                  </div>
                  <div className={styles.vizInkScope}>
                    <HourCadenceChart
                      variant="radial"
                      points={rhythm.cadencePoints}
                      ariaLabel="Session starts by hour of day"
                      formatValue={(n) => count(Math.round(n), 'session')}
                    />
                  </div>
                </section>
              ) : null}

              {daypartConditional ? (() => {
                const bestRate = Math.max(
                  0,
                  ...daypartConditional.rows.map((r) => (r.den > 0 ? r.num / r.den : 0)),
                );
                const totalNum = daypartConditional.rows.reduce((s, r) => s + r.num, 0);
                const totalDen = daypartConditional.rows.reduce((s, r) => s + r.den, 0);
                const avgRate = totalDen > 0 ? totalNum / totalDen : null;
                const scaleMax = Math.max(0.5, Math.min(1, Math.ceil((bestRate * 1.25) * 10) / 10));
                const avgPct = avgRate != null ? Math.min(100, (avgRate / scaleMax) * 100) : null;

                return (
                  <section className={styles.panel} aria-label={daypartConditional.title}>
                    <div className={styles.panelHeader}>
                      <h2 className={styles.panelTitle}>{daypartConditional.title}</h2>
                      <div className={styles.daypartHeaderRight}>
                        {canToggleDaypart ? (
                          <SegmentedControl<'ship' | 'survival'>
                            value={daypartConditional.kind}
                            onChange={setDaypartMetric}
                            size="sm"
                            ariaLabel="Daypart payoff metric"
                            options={[
                              { value: 'ship', label: 'Ship Rate' },
                              { value: 'survival', label: 'Line Survival' },
                            ]}
                          />
                        ) : null}
                        <span className={styles.monoMeta}>
                          {avgRate != null ? `avg ${fmtPct(avgRate)}` : 'Local daypart'}
                        </span>
                      </div>
                    </div>

                    <div className={styles.benchStage}>
                      <div className={styles.benchAxisHead}>
                        <span />
                        <div className={styles.benchAxisTrack}>
                          <span>0%</span>
                          <span>{Math.round((scaleMax / 2) * 100)}%</span>
                          <span>{Math.round(scaleMax * 100)}%</span>
                        </div>
                        <span />
                      </div>

                      <div className={styles.benchRows}>
                        {daypartConditional.rows.map((row, idx) => {
                          const rate = row.den > 0 ? row.num / row.den : null;
                          const isLeader = rate != null && rate > 0 && rate >= bestRate - 0.001;
                          const fillPct =
                            rate != null ? Math.max(2, Math.min(100, (rate / scaleMax) * 100)) : 0;

                          return (
                            <div
                              key={row.label}
                              className={clsx(
                                styles.benchRow,
                                isLeader && styles.benchRowLeader,
                              )}
                            >
                              <div className={styles.benchLabelCol}>
                                <span className={styles.benchName}>{row.label}</span>
                                <span className={styles.benchWindow}>{row.window}</span>
                              </div>

                              <div className={styles.benchTrackWrap} aria-hidden="true">
                                <span className={styles.benchMidTick} />
                                {avgPct != null ? (
                                  <span
                                    className={styles.benchAvgLine}
                                    style={{ left: `${avgPct}%` }}
                                    title={`Overall average ${fmtPct(avgRate!)}`}
                                  />
                                ) : null}
                                <span className={styles.benchTrack}>
                                  {rate != null ? (
                                    <span
                                      className={clsx(
                                        styles.benchBar,
                                        isLeader && styles.benchBarLeader,
                                      )}
                                      style={{
                                        width: `${fillPct}%`,
                                        animationDelay: `${idx * 70}ms`,
                                      }}
                                    />
                                  ) : null}
                                </span>
                                {rate != null ? (
                                  <span
                                    className={clsx(
                                      styles.benchMarker,
                                      isLeader && styles.benchMarkerLeader,
                                    )}
                                    style={{ left: `${fillPct}%` }}
                                  />
                                ) : null}
                              </div>

                              <div className={styles.benchValCol}>
                                <span
                                  className={clsx(
                                    styles.benchPct,
                                    isLeader && styles.benchPctLeader,
                                  )}
                                >
                                  {rate != null ? fmtPct(rate) : '--'}
                                </span>
                                <span className={styles.benchRatio}>
                                  {row.den > 0
                                    ? `${fmtCount(row.num)}/${fmtCount(row.den)}`
                                    : 'no data'}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </section>
                );
              })() : null}
            </div>
          ) : null}

          {survival.linesAuthored > 0 ? (
            <section className={styles.panel} aria-label="Line survival balance">
              <div className={styles.panelHeader}>
                <h2 className={styles.panelTitle}>Line Survival Balance</h2>
                <span className={styles.monoMeta}>
                  {fmtCount(survival.commitsChecked)} commits
                  {survivalDeltaPts != null
                    ? `, ${survivalDeltaPts >= 0 ? '+' : ''}${survivalDeltaPts} pts vs prior ${rangeDays}d`
                    : ''}
                </span>
              </div>
              <OutcomeRateBar
                rated={[
                  {
                    key: 'surviving',
                    label: 'Surviving',
                    value: survival.linesSurviving,
                    color: 'var(--ink)',
                  },
                  {
                    key: 'changed',
                    label: 'Changed Back',
                    value: Math.max(0, survival.linesAuthored - survival.linesSurviving),
                    color: 'var(--soft)',
                  },
                ]}
                barHeight={18}
                bracketLabel={`measured over ${fmtCount(survival.linesAuthored)} rated lines (${fmtCount(survival.sessionsRated)} runs)`}
                ariaLabel={`${survival.linesSurviving} of ${survival.linesAuthored} lines surviving`}
                legendValueFor={(l) => `${fmtCount(l.value)} lines`}
              />
            </section>
          ) : null}

          <div className={styles.twoCol}>
            <section className={styles.panel} aria-label="Project focus">
              <div className={styles.panelHeader}>
                <h2 className={styles.panelTitle}>Project Focus</h2>
                <span className={styles.monoMeta}>{projectFocus.length} repos</span>
              </div>
              {projectFocusTiles.length === 0 ? (
                <p className={styles.emptyText}>No project focus breakdown recorded yet.</p>
              ) : (
                <ContextMapGrid
                  tiles={projectFocusTiles}
                  height={216}
                  ariaLabel="Project focus distribution map"
                  header={{
                    title: 'Focus Map',
                    rightPrimary: `${fmtCount(projectFocusTotal)} runs`,
                    rightPill: `${projectFocus.length} repos`,
                  }}
                  restingSummary="Click any project block to open its dashboard"
                  restingMeta={`Last ${rangeDays} days`}
                />
              )}
            </section>

            <section className={styles.panel} aria-label="Observed shifts">
              <div className={styles.panelHeader}>
                <h2 className={styles.panelTitle}>Observed Shifts</h2>
                <span className={styles.monoMeta}>{insights.length}</span>
              </div>
              {insights.length === 0 ? (
                <p className={styles.emptyText}>
                  More history is needed before cadence or outcome shifts settle into view.
                </p>
              ) : (
                <div className={styles.insightList}>
                  {insights.slice(0, 6).map((ins) => (
                    <div
                      key={ins.id}
                      className={clsx(
                        styles.insightCard,
                        activeInsightId === ins.id && styles.insightCardActive,
                      )}
                    >
                      <span className={styles.insightTitle}>{ins.label}</span>
                      <p className={styles.insightLead}>{ins.text}</p>
                      {ins.sub ? <p className={styles.insightDetail}>{ins.sub}</p> : null}
                      {ins.citations.length > 0 ? (
                        <div className={styles.citationRow}>
                          {ins.citations.slice(0, 3).map((c, cIdx) => (
                            <span key={`${c.field}-${cIdx}`} className={styles.citationPill}>
                              {c.text}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* Session wrap-ups & Identity mix */}
          {endReasonArcs.length > 0 || languageSegments.length > 0 || workTypeSegments.length > 0 ? (
            <div className={styles.twoCol}>
              {endReasonArcs.length > 0 ? (
                <section className={styles.panel} aria-label="How sessions end">
                  <div className={styles.panelHeader}>
                    <h2 className={styles.panelTitle}>How Sessions Wrap Up</h2>
                    <span className={styles.monoMeta}>{fmtCount(endReasonTotal)} ended</span>
                  </div>
                  <div className={styles.ringWrap}>
                    <AnnotatedRing
                      arcs={endReasonArcs}
                      centerValue={fmtCount(endReasonTotal)}
                      centerEyebrow="ended"
                      labelSide="both"
                      className={styles.ringSvg}
                      ariaLabel="Session end reason breakdown"
                    />
                  </div>
                </section>
              ) : null}

              {languageSegments.length > 0 || workTypeSegments.length > 0 ? (
                <section className={styles.panel} aria-label="Language and branch mix">
                  <div className={styles.panelHeader}>
                    <h2 className={styles.panelTitle}>Work Mix</h2>
                    <span className={styles.monoMeta}>Last {rangeDays} days</span>
                  </div>
                  <div className={styles.mixStack}>
                    {languageSegments.length > 0 ? (
                      <div className={styles.mixBlock}>
                        <span className={styles.kpiLabel}>Languages Touched</span>
                        <AnnotatedStrip
                          segments={languageSegments}
                          stripHeight={12}
                          ariaLabel="File language mix"
                          legendValueFor={(seg) =>
                            `${Math.round((seg.value / Math.max(1, languageTotal)) * 100)}%`
                          }
                        />
                      </div>
                    ) : null}
                    {workTypeSegments.length > 0 ? (
                      <div className={styles.mixBlock}>
                        <span className={styles.kpiLabel}>Branch Work Types</span>
                        <AnnotatedStrip
                          segments={workTypeSegments}
                          stripHeight={12}
                          ariaLabel="Branch work type mix"
                          legendValueFor={(seg) =>
                            `${Math.round((seg.value / Math.max(1, workTypeTotal)) * 100)}%`
                          }
                        />
                      </div>
                    ) : null}
                  </div>
                </section>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
