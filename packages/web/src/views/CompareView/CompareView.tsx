import { useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { useAllowedRanges, useOverview } from '../../hooks/useOverview.js';
import { useDeveloperModel } from '../../hooks/useDeveloperModel.js';
import { setQueryParams, useQueryParam } from '../../lib/router.js';
import { isDemoActive } from '../../lib/demoMode.js';
import ProjectSquircle, { projectSquircleKey } from '../../components/ProjectSquircle/ProjectSquircle.js';
import ViewHeader from '../../components/ViewHeader/ViewHeader.jsx';
import RangePills from '../../components/RangePills/RangePills.jsx';
import SegmentedControl from '../../components/SegmentedControl/SegmentedControl.js';
import StatusState from '../../components/StatusState/StatusState.jsx';
import Banner from '../../components/Banner/Banner.jsx';
import Tooltip from '../../components/Tooltip/Tooltip.jsx';
import VisualBadge from '../../components/VisualBadge/VisualBadge.jsx';
import OverviewStaleBanner from '../../components/Banner/OverviewStaleBanner.jsx';
import ProjectDropdown, {
  ProjectDropdownItem,
  ProjectDropdownItemName,
  ProjectDropdownRadioCheck,
  ProjectDropdownTriggerLabel,
} from '../../components/ProjectDropdown/ProjectDropdown.js';
import { RoutePending } from '../../motion/index.js';
import { forceRefresh } from '../../lib/stores/polling.js';
import { count, fmtPct } from '../../lib/voice/index.js';
import { fmtCount, formatCost } from '../../widgets/utils.js';
import { DayBars } from '../../widgets/bodies/atoms/DayBars.js';
import { TrendSparkline, type TrendPoint } from '../../widgets/bodies/atoms/TrendSparkline.js';
import {
  DivergingStemChart,
  type DivergingDatum,
} from '../../components/viz/living/DivergingStemChart.js';
import {
  AnnotatedStrip,
  type AnnotatedStripSegment,
} from '../../widgets/bodies/atoms/AnnotatedStrip.js';
import {
  STRIP_TAIL_FILL,
  vizSeqColor,
} from '../../widgets/bodies/atoms/shareStripRamp.js';
import type { DailyPoint, ProjectRollup } from '../../lib/apiSchemas.js';
import {
  COMPARE_METRICS,
  compareRepoOptions,
  resolveRepo,
  type CompareCell,
  type CompareRepoOption,
  type ResolvedRepo,
} from './compareMetrics.js';
import {
  buildCompareRenderItems,
  countHiddenCompareMetrics,
} from './compareMetricSections.js';
import {
  compilePeriodComparison,
  type PeriodComparison,
} from './compilePeriodComparison.js';
import styles from './CompareView.module.css';

type RangeDays = 7 | 30 | 90;
type CompareMode = 'period' | 'repos';

function parseRange(raw: string | null, allowed: readonly RangeDays[]): RangeDays {
  const num = Number(raw);
  if ((num === 7 || num === 30 || num === 90) && allowed.includes(num)) {
    return num;
  }
  return allowed[0] ?? 7;
}

function buildToolMixSegments(repo: ProjectRollup): AnnotatedStripSegment[] {
  const tools = repo.byTool;
  if (tools.length === 0) return [];
  const head = tools.slice(0, 4);
  const tail = tools.slice(4);
  const segs: AnnotatedStripSegment[] = head.map((t, i) => ({
    key: t.tool,
    label: t.tool,
    value: t.calls,
    color: vizSeqColor(i),
  }));
  if (tail.length > 0) {
    segs.push({
      key: '__other__',
      label: `+${tail.length} more`,
      value: tail.reduce((s, t) => s + t.calls, 0),
      color: STRIP_TAIL_FILL,
    });
  }
  return segs;
}

function PeriodDeltaPanel({
  period,
  rangeDays,
  scopeId,
  dailyTrends,
  hasModelSurvival,
  currentSurvivalRate,
  priorSurvivalRate,
}: {
  period: PeriodComparison;
  rangeDays: RangeDays;
  scopeId: string;
  dailyTrends: DailyPoint[];
  hasModelSurvival: boolean;
  currentSurvivalRate: number | null;
  priorSurvivalRate: number | null;
}): ReactNode {
  const [hoveredMetric, setHoveredMetric] = useState<string | null>(null);
  const sessionPoints: TrendPoint[] = dailyTrends.map((d) => ({
    day: d.day,
    value: d.sessions > 0 ? d.sessions : null,
  }));
  const spendPoints: TrendPoint[] = dailyTrends.map((d) => ({
    day: d.day,
    value: d.costUsd != null && d.costUsd > 0 ? d.costUsd : null,
  }));
  const hasSessionChart = sessionPoints.filter((p) => p.value != null).length >= 2;
  const hasSpendChart = spendPoints.filter((p) => p.value != null).length >= 2;
  const hasAnyEvidence = period.evidence.length > 0 || hasModelSurvival;

  const divergingItems = useMemo<DivergingDatum[]>(() => {
    const out: DivergingDatum[] = [];
    for (const ev of period.evidence) {
      if (ev.previous.raw <= 0) continue;
      const pct = Math.round(((ev.current.raw - ev.previous.raw) / ev.previous.raw) * 100);
      const tone: DivergingDatum['tone'] =
        pct === 0
          ? 'neutral'
          : ev.id === 'cost'
            ? pct < 0
              ? 'positive'
              : 'caution'
            : pct > 0
              ? 'positive'
              : 'caution';
      out.push({
        key: ev.id,
        label: ev.label,
        delta: Math.max(-150, Math.min(150, pct)),
        badge: `${pct > 0 ? '+' : ''}${pct}%`,
        tone,
        currentText: ev.current.text,
        priorText: ev.previous.text,
        note: ev.note,
      });
    }
    if (hasModelSurvival && currentSurvivalRate != null && priorSurvivalRate != null) {
      const pts = Math.round((currentSurvivalRate - priorSurvivalRate) * 100);
      out.push({
        key: 'survival',
        label: 'Line Survival',
        delta: pts,
        badge: `${pts > 0 ? '+' : ''}${pts} pts`,
        tone: pts === 0 ? 'neutral' : pts > 0 ? 'positive' : 'caution',
        currentText: fmtPct(currentSurvivalRate),
        priorText: fmtPct(priorSurvivalRate),
      });
    }
    return out;
  }, [period.evidence, hasModelSurvival, currentSurvivalRate, priorSurvivalRate]);

  if (!hasAnyEvidence) {
    const scopeName = scopeId ? period.scope.label : 'all work';
    const emptyDays = period.rangeDays || rangeDays;
    return (
      <section className={styles.emptyCard} aria-label="Period comparison unavailable">
        <h2 className={styles.emptyTitle}>
          No prior {emptyDays}-day window has been measured for {scopeName} yet.
        </h2>
        <p className={styles.emptyHint}>
          Keep capturing sessions and this view will compare the current {emptyDays} days directly against the prior {emptyDays} days.
        </p>
        {hasSessionChart ? (
          <div className={styles.trendBand}>
            <div className={styles.trendCol}>
              <span className={styles.trendLabel}>Daily Sessions ({rangeDays}d)</span>
              <DayBars
                points={sessionPoints}
                color="var(--ink)"
                ariaLabel={`Daily sessions over the last ${rangeDays} days`}
                formatValue={(n) => count(Math.round(n), 'run')}
              />
            </div>
            {hasSpendChart ? (
              <div className={styles.trendCol}>
                <span className={styles.trendLabel}>Daily Spend ({rangeDays}d)</span>
                <TrendSparkline
                  points={spendPoints}
                  color="var(--ink)"
                  ariaLabel={`Daily spend over the last ${rangeDays} days`}
                  formatValue={(n) => formatCost(n)}
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </section>
    );
  }

  const leadText = period.narrative[0]?.text ?? `Comparing the last ${rangeDays} days against the prior ${rangeDays} days.`;

  return (
    <section className={styles.panel} aria-label="Change over time">
      <div className={styles.panelHeader}>
        <p className={styles.panelLead}>{leadText}</p>
        <span className={styles.windowTag}>
          Last {rangeDays}d vs prior {rangeDays}d
        </span>
      </div>

      {divergingItems.length > 0 ? (
        <DivergingStemChart
          items={divergingItems}
          ariaLabel={`Percentage and point shift across ${rangeDays}-day periods`}
          hoveredKey={hoveredMetric}
          onHoverKey={setHoveredMetric}
        />
      ) : null}

      {hasSessionChart || hasSpendChart ? (
        <div className={styles.trendBand}>
          {hasSessionChart ? (
            <div className={styles.trendCol}>
              <span className={styles.trendLabel}>Daily Sessions ({rangeDays}d)</span>
              <DayBars
                points={sessionPoints}
                ariaLabel={`Daily sessions over the last ${rangeDays} days`}
                formatValue={(n) => count(Math.round(n), 'run')}
              />
            </div>
          ) : null}
          {hasSpendChart ? (
            <div className={styles.trendCol}>
              <span className={styles.trendLabel}>Daily Spend ({rangeDays}d)</span>
              <TrendSparkline
                points={spendPoints}
                ariaLabel={`Daily spend over the last ${rangeDays} days`}
                formatValue={(n) => formatCost(n)}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      <div className={styles.tableScroll}>
        <div className={styles.compareTable} role="table" aria-label="Period delta metrics">
          <div className={clsx(styles.tableRow, styles.tableHeadRow)} role="row">
            <span role="columnheader">Metric</span>
            <span role="columnheader" className={styles.numCol}>
              Last {rangeDays} days
            </span>
            <span role="columnheader" className={styles.numCol}>
              Prior {rangeDays} days
            </span>
            <span role="columnheader" className={styles.numCol}>
              Change
            </span>
            <span role="columnheader" className={styles.barCol}>
              <span className={styles.barLegend}>
                <span className={styles.barLegendNow}>Now</span>
                <span className={styles.barLegendPrior}>Prior</span>
              </span>
            </span>
          </div>

          {period.evidence.map((ev) => {
            const maxVal = Math.max(ev.current.raw, ev.previous.raw, 1);
            const curPct = Math.max(4, Math.round((ev.current.raw / maxVal) * 100));
            const prevPct = Math.max(4, Math.round((ev.previous.raw / maxVal) * 100));
            const deltaTone =
              ev.difference.raw === 0
                ? undefined
                : ev.id === 'cost'
                  ? ev.difference.raw < 0
                    ? styles.toneClean
                    : styles.toneCaution
                  : ev.difference.raw > 0
                    ? styles.toneClean
                    : styles.toneCaution;
            return (
              <div
                key={ev.id}
                className={clsx(
                  styles.tableRow,
                  hoveredMetric === ev.id && styles.tableRowActive,
                  hoveredMetric != null && hoveredMetric !== ev.id && styles.tableRowDimmed,
                )}
                role="row"
                onMouseEnter={() => setHoveredMetric(ev.id)}
                onMouseLeave={() => setHoveredMetric(null)}
              >
                <span role="cell" className={styles.metricNameCell}>
                  <span className={styles.strongText}>{ev.label}</span>
                  <span className={styles.metricNote}>{ev.note}</span>
                </span>
                <span role="cell" className={styles.numCol}>
                  {ev.current.text}
                </span>
                <span role="cell" className={styles.numCol}>
                  {ev.previous.text}
                </span>
                <span role="cell" className={clsx(styles.numCol, deltaTone)}>
                  {ev.difference.text}
                </span>
                <span role="cell" className={styles.barCol} aria-hidden="true">
                  <span className={styles.dualBarStack}>
                    <span className={styles.barTrack}>
                      <span className={styles.barCurrent} style={{ width: `${curPct}%` }} />
                    </span>
                    <span className={styles.barTrack}>
                      <span className={styles.barPrior} style={{ width: `${prevPct}%` }} />
                    </span>
                  </span>
                </span>
              </div>
            );
          })}

          {hasModelSurvival && currentSurvivalRate != null && priorSurvivalRate != null ? (
            <div
              className={clsx(
                styles.tableRow,
                hoveredMetric === 'survival' && styles.tableRowActive,
                hoveredMetric != null && hoveredMetric !== 'survival' && styles.tableRowDimmed,
              )}
              role="row"
              onMouseEnter={() => setHoveredMetric('survival')}
              onMouseLeave={() => setHoveredMetric(null)}
            >
              <span role="cell" className={styles.metricNameCell}>
                <span className={styles.strongText}>Line Survival</span>
                <span className={styles.metricNote}>
                  Share of landed work retained in the codebase.
                </span>
              </span>
              <span role="cell" className={styles.numCol}>
                {fmtPct(currentSurvivalRate)}
              </span>
              <span role="cell" className={styles.numCol}>
                {fmtPct(priorSurvivalRate)}
              </span>
              <span
                role="cell"
                className={clsx(
                  styles.numCol,
                  currentSurvivalRate >= priorSurvivalRate ? styles.toneClean : styles.toneCaution,
                )}
              >
                {`${currentSurvivalRate >= priorSurvivalRate ? '+' : ''}${Math.round(
                  (currentSurvivalRate - priorSurvivalRate) * 100,
                )} pts`}
              </span>
              <span role="cell" className={styles.barCol} aria-hidden="true">
                <span className={styles.dualBarStack}>
                  <span className={styles.barTrack}>
                    <span
                      className={styles.barCurrent}
                      style={{ width: `${Math.max(4, Math.round(currentSurvivalRate * 100))}%` }}
                    />
                  </span>
                  <span className={styles.barTrack}>
                    <span
                      className={styles.barPrior}
                      style={{ width: `${Math.max(4, Math.round(priorSurvivalRate * 100))}%` }}
                    />
                  </span>
                </span>
              </span>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

function RepoPicker({
  label,
  options,
  selected,
  onSelect,
}: {
  label: string;
  options: CompareRepoOption[];
  selected: ResolvedRepo;
  onSelect: (repoId: string) => void;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const data = selected.data;
  const displayName = data ? data.project : `Pick ${label}`;
  const ariaLabel = data ? `${label}: ${data.project}` : `${label}: none selected`;

  return (
    <ProjectDropdown
      ariaLabel={ariaLabel}
      menuAriaLabel={`${ariaLabel} options`}
      trigger={
        <>
          {data ? (
            <ProjectSquircle
              projectKey={projectSquircleKey(data.repoId, data.project)}
              label={data.project}
              size="xs"
            />
          ) : null}
          <ProjectDropdownTriggerLabel>{displayName}</ProjectDropdownTriggerLabel>
        </>
      }
      open={open}
      onOpenChange={setOpen}
    >
      {options.map((opt) => (
        <ProjectDropdownItem
          key={opt.repoId}
          role="menuitemradio"
          aria-checked={data?.repoId === opt.repoId}
          onClick={() => {
            onSelect(opt.repoId);
            setOpen(false);
          }}
        >
          <ProjectSquircle
            projectKey={projectSquircleKey(opt.repoId, opt.label)}
            label={opt.label}
            size="xs"
          />
          <ProjectDropdownItemName>{opt.label}</ProjectDropdownItemName>
          <ProjectDropdownRadioCheck checked={data?.repoId === opt.repoId} />
        </ProjectDropdownItem>
      ))}
    </ProjectDropdown>
  );
}

function ScopePicker({
  options,
  scopeId,
  onSelect,
}: {
  options: CompareRepoOption[];
  scopeId: string;
  onSelect: (repoId: string | null) => void;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.repoId === scopeId) ?? null;
  const label = current ? current.label : 'All Projects';

  return (
    <ProjectDropdown
      ariaLabel={`Comparison scope: ${label}`}
      trigger={
        <>
          {current ? (
            <ProjectSquircle
              projectKey={projectSquircleKey(current.repoId, current.label)}
              label={current.label}
              size="xs"
            />
          ) : null}
          <ProjectDropdownTriggerLabel>{label}</ProjectDropdownTriggerLabel>
        </>
      }
      open={open}
      onOpenChange={setOpen}
    >
      <ProjectDropdownItem
        role="menuitemradio"
        aria-checked={!current}
        onClick={() => {
          onSelect(null);
          setOpen(false);
        }}
      >
        <ProjectDropdownItemName>All Projects</ProjectDropdownItemName>
        <ProjectDropdownRadioCheck checked={!current} />
      </ProjectDropdownItem>
      {options.map((opt) => (
        <ProjectDropdownItem
          key={opt.repoId}
          role="menuitemradio"
          aria-checked={scopeId === opt.repoId}
          onClick={() => {
            onSelect(opt.repoId);
            setOpen(false);
          }}
        >
          <ProjectSquircle
            projectKey={projectSquircleKey(opt.repoId, opt.label)}
            label={opt.label}
            size="xs"
          />
          <ProjectDropdownItemName>{opt.label}</ProjectDropdownItemName>
          <ProjectDropdownRadioCheck checked={scopeId === opt.repoId} />
        </ProjectDropdownItem>
      ))}
    </ProjectDropdown>
  );
}

function MetricCellValue({ cell }: { cell: CompareCell }): ReactNode {
  if (cell.empty) {
    return (
      <Tooltip label={cell.hint || 'Not measured for this repo in this window'}>
        <span className={styles.emptyCellVal}>--</span>
      </Tooltip>
    );
  }
  return (
    <span className={styles.cellStack}>
      <span className={styles.cellPrimary}>
        {cell.visual ? (
          <VisualBadge kind={cell.visual.kind} id={cell.visual.id} size={14} />
        ) : null}
        <span>{cell.value}</span>
      </span>
      {cell.sub ? <span className={styles.cellSub}>{cell.sub}</span> : null}
    </span>
  );
}

export default function CompareView(): ReactNode {
  const ranges = useAllowedRanges();
  const rangeDays = parseRange(useQueryParam('range'), ranges);
  const mode: CompareMode = useQueryParam('mode') === 'repos' ? 'repos' : 'period';
  const scopeId = useQueryParam('scope') ?? '';
  const paramA = useQueryParam('a') ?? '';
  const paramB = useQueryParam('b') ?? '';
  const [showDetail, setShowDetail] = useState(false);

  const { overview, isLoading, error, isStale } = useOverview(rangeDays);
  const rangeUpdating =
    !isDemoActive() && overview.generatedAt !== '' && overview.rangeDays !== rangeDays;
  const { snapshot: modelSnapshot } = useDeveloperModel(rangeDays, {
    displayName: 'You',
    repoId: scopeId || null,
    enabled: mode === 'period',
  });

  const options = useMemo(() => compareRepoOptions(overview), [overview]);
  const scopedProject = useMemo(
    () =>
      overview.usage.projects.find((p) => !p.archived && p.repoId === scopeId) ?? null,
    [overview, scopeId],
  );
  const period = useMemo(
    () => compilePeriodComparison(overview, scopedProject),
    [overview, scopedProject],
  );

  const repoA = useMemo(() => resolveRepo(overview, paramA), [overview, paramA]);
  const repoB = useMemo(() => resolveRepo(overview, paramB), [overview, paramB]);
  const dataA = repoA.data;
  const dataB = repoB.data;
  const sameRepo = Boolean(dataA && dataB && dataA.repoId === dataB.repoId);
  const renderItems = useMemo(
    () => buildCompareRenderItems(COMPARE_METRICS, showDetail),
    [showDetail],
  );
  const hiddenCount = useMemo(() => countHiddenCompareMetrics(showDetail), [showDetail]);

  const setMode = (next: CompareMode) => {
    setQueryParams({
      mode: next === 'repos' ? 'repos' : null,
      scope: next === 'period' ? scopeId || null : null,
      a: next === 'repos' ? paramA || null : null,
      b: next === 'repos' ? paramB || null : null,
    });
  };

  const setRange = (value: RangeDays) => {
    setQueryParams({ range: String(value) });
  };

  if (isLoading) {
    return <RoutePending eyebrow="Compare" label="Loading comparison" delayMs={0} />;
  }

  if (error) {
    return (
      <StatusState
        tone="danger"
        eyebrow="Compare"
        title="Could not load comparison"
        hint={error}
        actionLabel="Retry"
        onAction={forceRefresh}
      />
    );
  }

  const currentSurvivalRate = modelSnapshot.outcomes.lineSurvival?.rate ?? null;
  const priorSurvivalRate = modelSnapshot.accrual?.lineSurvival?.rate ?? null;
  const hasModelSurvival = currentSurvivalRate != null && priorSurvivalRate != null;

  return (
    <div className={styles.page}>
      <OverviewStaleBanner visible={isStale} />

      <div className={styles.headerRow}>
        <ViewHeader
          eyebrow={mode === 'repos' ? 'Shared window' : 'Change over time'}
          title="Compare"
          demo={isDemoActive()}
        />

        <div className={styles.controls}>
          <SegmentedControl<CompareMode>
            value={mode}
            onChange={setMode}
            role="tablist"
            ariaLabel="Comparison mode"
            options={[
              { value: 'period', label: 'Period' },
              { value: 'repos', label: 'Repos' },
            ]}
          />

          {mode === 'period' ? (
            <ScopePicker
              options={options}
              scopeId={scopeId}
              onSelect={(next) => setQueryParams({ scope: next })}
            />
          ) : null}

          <RangePills
            value={rangeDays}
            onChange={(next) => setRange(next as RangeDays)}
            options={ranges}
            ariaLabel="Comparison range"
            loading={rangeUpdating}
          />
        </div>
      </div>

      <div className="range-surface" data-range-updating={rangeUpdating ? 'true' : undefined}>
      {mode === 'period' ? (
        <PeriodDeltaPanel
          period={period}
          rangeDays={rangeDays}
          scopeId={scopeId}
          dailyTrends={scopedProject?.dailyTrends ?? overview.usage.dailyTrends}
          hasModelSurvival={hasModelSurvival}
          currentSurvivalRate={currentSurvivalRate}
          priorSurvivalRate={priorSurvivalRate}
        />
      ) : (
        <section className={styles.panel} aria-label="Repository comparison">
          <div className={styles.repoPickerBar}>
            <div className={styles.pickerGroup}>
              <span className={styles.pickerLabel}>Repo A</span>
              <RepoPicker
                label="Repo A"
                options={options}
                selected={repoA}
                onSelect={(id) => setQueryParams({ a: id })}
              />
            </div>
            <span className={styles.vsWord}>vs</span>
            <div className={styles.pickerGroup}>
              <span className={styles.pickerLabel}>Repo B</span>
              <RepoPicker
                label="Repo B"
                options={options}
                selected={repoB}
                onSelect={(id) => setQueryParams({ b: id })}
              />
            </div>
          </div>

          {sameRepo && dataA ? (
            <div className={styles.bannerWrap}>
              <Banner
                variant="info"
                actions={[
                  {
                    label: 'Clear Second Repo',
                    onClick: () => setQueryParams({ b: null }),
                  },
                ]}
              >
                <strong>Same repo</strong>: Both sides are {dataA.project}. Pick a different repository for Repo B.
              </Banner>
            </div>
          ) : !dataA || !dataB ? (
            <div className={styles.emptyCardInner}>
              {options.length < 2 ? (
                <p className={styles.emptyHint}>
                  Capture sessions in at least two repositories to compare them side by side.
                </p>
              ) : (
                <p className={styles.emptyHint}>
                  Pick two repositories above to compare their {rangeDays}-day outcomes side by side.
                </p>
              )}
            </div>
          ) : (
            <>
              {/* Visual A vs B head-to-head bars + tool mix strips */}
              <div className={styles.abVisualBand}>
                <div className={styles.abBarsCol}>
                  {(
                    [
                      {
                        label: 'Sessions',
                        a: dataA.rollup.sessions,
                        b: dataB.rollup.sessions,
                        fmt: fmtCount,
                      },
                      ...(dataA.rollup.costUsd != null || dataB.rollup.costUsd != null
                        ? [
                            {
                              label: 'Spend',
                              a: dataA.rollup.costUsd ?? null,
                              b: dataB.rollup.costUsd ?? null,
                              fmt: (v: number) => formatCost(v),
                            },
                          ]
                        : []),
                      ...(dataA.rollup.shipRate != null || dataB.rollup.shipRate != null
                        ? [
                            {
                              label: 'Ship Rate',
                              a: dataA.rollup.shipRate ?? null,
                              b: dataB.rollup.shipRate ?? null,
                              fmt: fmtPct,
                              fixedMax: 1,
                            },
                          ]
                        : []),
                      ...(dataA.rollup.lineSurvival?.rate != null ||
                      dataB.rollup.lineSurvival?.rate != null
                        ? [
                            {
                              label: 'Line Survival',
                              a: dataA.rollup.lineSurvival?.rate ?? null,
                              b: dataB.rollup.lineSurvival?.rate ?? null,
                              fmt: fmtPct,
                              fixedMax: 1,
                            },
                          ]
                        : []),
                    ] as Array<{
                      label: string;
                      a: number | null;
                      b: number | null;
                      fmt: (v: number) => string;
                      fixedMax?: number;
                    }>
                  ).map((row) => {
                    const max = row.fixedMax ?? Math.max(row.a ?? 0, row.b ?? 0, 1);
                    const pctA =
                      row.a != null && row.a > 0 ? Math.max(4, Math.round((row.a / max) * 100)) : 0;
                    const pctB =
                      row.b != null && row.b > 0 ? Math.max(4, Math.round((row.b / max) * 100)) : 0;
                    return (
                      <div key={row.label} className={styles.abBarRow}>
                        <span className={styles.abMetricLabel}>{row.label}</span>
                        <div className={styles.abDualBars}>
                          <div className={styles.abBarLine}>
                            <span className={styles.abRepoTag}>{dataA.project}</span>
                            <span className={styles.barTrack}>
                              {pctA > 0 ? (
                                <span className={styles.barCurrent} style={{ width: `${pctA}%` }} />
                              ) : null}
                            </span>
                            <span className={styles.abBarVal}>
                              {row.a != null ? row.fmt(row.a) : '--'}
                            </span>
                          </div>
                          <div className={styles.abBarLine}>
                            <span className={styles.abRepoTag}>{dataB.project}</span>
                            <span className={styles.barTrack}>
                              {pctB > 0 ? (
                                <span className={styles.barPrior} style={{ width: `${pctB}%` }} />
                              ) : null}
                            </span>
                            <span className={styles.abBarVal}>
                              {row.b != null ? row.fmt(row.b) : '--'}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {dataA.rollup.byTool.length > 0 || dataB.rollup.byTool.length > 0 ? (
                  <div className={styles.abStripsCol}>
                    {dataA.rollup.byTool.length > 0 ? (
                      <div className={styles.abStripBlock}>
                        <span className={styles.trendLabel}>{dataA.project} Tool Mix</span>
                        {(() => {
                          const segs = buildToolMixSegments(dataA.rollup);
                          const tot = dataA.rollup.byTool.reduce((s, t) => s + t.calls, 0);
                          return (
                            <AnnotatedStrip
                              segments={segs}
                              stripHeight={10}
                              ariaLabel={`${dataA.project} tool mix`}
                              legendValueFor={(s) =>
                                `${Math.round((s.value / Math.max(1, tot)) * 100)}%`
                              }
                            />
                          );
                        })()}
                      </div>
                    ) : null}
                    {dataB.rollup.byTool.length > 0 ? (
                      <div className={styles.abStripBlock}>
                        <span className={styles.trendLabel}>{dataB.project} Tool Mix</span>
                        {(() => {
                          const segs = buildToolMixSegments(dataB.rollup);
                          const tot = dataB.rollup.byTool.reduce((s, t) => s + t.calls, 0);
                          return (
                            <AnnotatedStrip
                              segments={segs}
                              stripHeight={10}
                              ariaLabel={`${dataB.project} tool mix`}
                              legendValueFor={(s) =>
                                `${Math.round((s.value / Math.max(1, tot)) * 100)}%`
                              }
                            />
                          );
                        })()}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              <div className={styles.tableScroll}>
                <div className={styles.repoTable} role="table" aria-label="Repository metrics">
                  <div className={clsx(styles.repoRow, styles.tableHeadRow)} role="row">
                    <span role="columnheader">Metric</span>
                    <span role="columnheader" className={styles.repoColHead}>
                      <ProjectSquircle
                        projectKey={projectSquircleKey(dataA.repoId, dataA.project)}
                        label={dataA.project}
                        size="sm"
                      />
                      <span>{dataA.project}</span>
                    </span>
                    <span role="columnheader" className={styles.repoColHead}>
                      <ProjectSquircle
                        projectKey={projectSquircleKey(dataB.repoId, dataB.project)}
                        label={dataB.project}
                        size="sm"
                      />
                      <span>{dataB.project}</span>
                    </span>
                  </div>

                  {(() => {
                    // Collapse completely unmeasured sections (e.g., all-empty Context metadata)
                    // in core mode so measured rows lead immediately above the fold.
                    type EvaluatedRow =
                      | { kind: 'section'; id: string; label: string }
                      | {
                          kind: 'metric';
                          metric: (typeof COMPARE_METRICS)[number];
                          cellA: CompareCell;
                          cellB: CompareCell;
                        };
                    const grouped: Array<{
                      header: { kind: 'section'; id: string; label: string } | null;
                      rows: Array<Extract<EvaluatedRow, { kind: 'metric' }>>;
                    }> = [];
                    let current: (typeof grouped)[number] = { header: null, rows: [] };
                    for (const item of renderItems) {
                      if (item.kind === 'section') {
                        if (current.header || current.rows.length > 0) grouped.push(current);
                        current = { header: item, rows: [] };
                      } else {
                        current.rows.push({
                          kind: 'metric',
                          metric: item.metric,
                          cellA: item.metric.read(dataA),
                          cellB: item.metric.read(dataB),
                        });
                      }
                    }
                    if (current.header || current.rows.length > 0) grouped.push(current);

                    const visibleGroups = showDetail
                      ? grouped
                      : grouped.filter((g) => g.rows.some((r) => !r.cellA.empty || !r.cellB.empty));

                    return visibleGroups.flatMap((g) => [
                      ...(g.header
                        ? [
                            <div key={`sec-${g.header.id}`} className={styles.sectionDivider}>
                              {g.header.label}
                            </div>,
                          ]
                        : []),
                      ...g.rows.map(({ metric, cellA, cellB }) => (
                        <div key={metric.id} className={styles.repoRow} role="row">
                          <span role="cell" className={styles.metricNameCell}>
                            <span className={styles.strongText}>{metric.label}</span>
                          </span>
                          <span role="cell" className={styles.numColLeft}>
                            <MetricCellValue cell={cellA} />
                          </span>
                          <span role="cell" className={styles.numColLeft}>
                            <MetricCellValue cell={cellB} />
                          </span>
                        </div>
                      )),
                    ]);
                  })()}
                </div>
              </div>

              <div className={styles.tableFoot}>
                <button
                  type="button"
                  className={styles.detailToggle}
                  onClick={() => setShowDetail((v) => !v)}
                >
                  {showDetail
                    ? 'Show Core Metrics Only'
                    : `Show ${hiddenCount} More Detail Rows`}
                </button>
              </div>
            </>
          )}
        </section>
      )}
      </div>
    </div>
  );
}
