import { lazy, Suspense, useMemo } from 'react';

import { DetailView, type DetailTabDef } from '../../../components/DetailView/index.js';
import RangePills from '../../../components/RangePills/RangePills.jsx';
import { useAllowedRanges } from '../../../hooks/useOverview.js';
import { useTabs } from '../../../hooks/useTabs.js';
import { localizeHourBuckets } from '../../../lib/localTime.js';
import { formatWallSeconds, hasLoadSamples, pickMachineDevice } from '../../../lib/machineFormat.js';
import { useQueryParam } from '../../../lib/router.js';
import { DAY_LABELS } from '../../../widgets/utils.js';
import type { Intervention, OverviewSnapshot } from '../../../lib/apiSchemas.js';
import type { DataStatus } from '../../../lib/stores/pollingTypes.js';

import { formatScope, type RangeDays } from '../overview-utils.js';

import { hourGlyph } from './format.js';
import { RhythmPanel } from './panels/RhythmPanel.js';
import { fmtDecimal } from '../../../lib/performanceFormat.js';

// Its own chunk: the timeline, span picker, and four question tables are only
// needed once someone opens the Machine tab, not by everyone loading the board.
const MachinePanel = lazy(() =>
  import('./panels/MachinePanel.js').then((m) => ({ default: m.MachinePanel })),
);
const AutonomyPanel = lazy(() =>
  import('./panels/AutonomyPanel.js').then((m) => ({ default: m.AutonomyPanel })),
);

/* ActivityDetailView — WHEN sessions happen and HOW the machine carried them.
 *
 *   rhythm   - the coding-rhythm heatmap (activity.hourlyDistribution),
 *              empty until sessions accrue across hours.
 *   machine  - the machine reading: load against the machine's own cores
 *              across a day or night, which projects and agents spent it,
 *              which commands ran while it was full, and the full-machine
 *              nudge. A reading only; nothing here acts on a process.
 */

const ACTIVITY_TABS = ['rhythm', 'autonomy', 'machine'] as const;
type ActivityTab = (typeof ACTIVITY_TABS)[number];

function isActivityTab(value: string | null | undefined): value is ActivityTab {
  return (ACTIVITY_TABS as readonly string[]).includes(value ?? '');
}

interface Props {
  overview: OverviewSnapshot;
  fired?: Intervention[];
  firedStatus?: DataStatus;
  initialTab?: string | null;
  onBack: () => void;
  rangeDays: RangeDays;
  onRangeChange: (next: RangeDays) => void;
  backLabel?: string;
}

export default function ActivityDetailView({
  overview,
  fired = [],
  firedStatus = 'loading',
  initialTab,
  onBack,
  rangeDays,
  onRangeChange,
  backLabel = 'Overview',
}: Props) {
  const ranges = useAllowedRanges();
  const resolved: ActivityTab = isActivityTab(initialTab) ? initialTab : 'rhythm';
  const tabControl = useTabs(ACTIVITY_TABS, resolved);
  const { activeTab } = tabControl;

  // Peak hour = the (dow, hour) bucket with the highest session count.
  // Drives the rhythm tab value; null (→ "--") when the distribution is
  // still empty (event log not yet landed).
  const peakCell = useMemo(() => {
    let best: { dow: number; hour: number; sessions: number } | null = null;
    // Localized to the viewer's timezone so "When · Mon 9p" matches the heatmap.
    for (const h of localizeHourBuckets(overview.activity.hourlyDistribution)) {
      if (h.sessions > 0 && (best === null || h.sessions > best.sessions)) {
        best = { dow: h.dow, hour: h.hour, sessions: h.sessions };
      }
    }
    return best;
  }, [overview.activity.hourlyDistribution]);

  // Time past one full set of cores; "--" until the observer has sampled load,
  // because a window nobody sampled is not a calm one. When several computers
  // reported and none is selected yet, count computers rather than claiming one
  // computer's calm or full window for all of them.
  const deviceParam = useQueryParam('device');
  const machineTabValue = useMemo(() => {
    const machines = overview.machine.machines;
    if (machines.length > 1 && !deviceParam) {
      return machines.some((m) => hasLoadSamples(m)) ? `${machines.length} computers` : '--';
    }
    const device = pickMachineDevice(overview.machine, deviceParam);
    if (!hasLoadSamples(device)) return '--';
    const saturated = device!.saturation.saturatedSeconds;
    return saturated > 0 ? `${formatWallSeconds(saturated)} full` : 'never full';
  }, [overview.machine, deviceParam]);

  const autonomyMedian = overview.performance.autonomy.overall.medianCallsPerPrompt;
  const autonomyTabValue =
    autonomyMedian != null ? `${fmtDecimal(autonomyMedian, 1)} calls/p` : '--';

  const tabs: Array<DetailTabDef<ActivityTab>> = [
    {
      id: 'rhythm',
      label: 'When',
      value: peakCell ? `${DAY_LABELS[peakCell.dow]} ${hourGlyph(peakCell.hour)}` : '--',
    },
    {
      id: 'autonomy',
      label: 'Autonomy',
      value: autonomyTabValue,
    },
    {
      id: 'machine',
      label: 'Machine',
      value: machineTabValue,
    },
  ];

  const scopeSubtitle = useMemo(
    () => formatScope([{ count: overview.usage.projects.length, singular: 'project' }]) || undefined,
    [overview.usage.projects.length],
  );

  return (
    <DetailView
      backLabel={backLabel}
      onBack={onBack}
      title="activity"
      subtitle={scopeSubtitle}
      actions={<RangePills value={rangeDays} onChange={onRangeChange} options={ranges} />}
      tabs={tabs}
      tabControl={tabControl}
      idPrefix="activity"
      tablistLabel="Activity sections"
    >
      {activeTab === 'rhythm' && <RhythmPanel overview={overview} peakCell={peakCell} />}
      {activeTab === 'autonomy' && (
        <Suspense fallback={null}>
          <AutonomyPanel overview={overview} />
        </Suspense>
      )}
      {activeTab === 'machine' && (
        <Suspense fallback={null}>
          <MachinePanel overview={overview} fired={fired} firedStatus={firedStatus} />
        </Suspense>
      )}
    </DetailView>
  );
}
