import { useState, useEffect, useCallback, type ReactNode } from 'react';
import {
  useOverview,
  useInterventions,
  useAllowedRanges,
} from '../../hooks/useOverview.js';
import { useDetailDrills } from '../../hooks/useDetailDrills.js';
import { forceRefresh } from '../../lib/stores/polling.js';
import { navigate, setQueryParam, useQueryParam } from '../../lib/router.js';
import { RoutePending, RouteTransition, dashboardDrillKey } from '../../motion/index.js';
import StatusState from '../../components/StatusState/StatusState.jsx';
import { DetailDrillRouter } from './DetailDrillRouter.js';
import CockpitView from './CockpitView.js';
import { type RangeDays } from './overview-utils.js';

function parseRangeParam(raw: string | null): RangeDays | null {
  if (raw === '7') return 7;
  if (raw === '30') return 30;
  if (raw === '90') return 90;
  return null;
}

export default function OverviewView(): ReactNode {
  const rangeParam = useQueryParam('range');
  const [rangeDays, setRangeDays] = useState<RangeDays>(() => parseRangeParam(rangeParam) ?? 7);
  const { overview, isLoading, error, isStale } = useOverview(rangeDays);
  const { interventions, status: interventionsStatus } = useInterventions();
  const allowedRanges = useAllowedRanges();
  const { drills, activeKey, closeAll } = useDetailDrills();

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

  const handleRangeChange = useCallback((next: RangeDays) => {
    setRangeDays(next);
    setQueryParam('range', String(next));
  }, []);

  if (isLoading) {
    return <RoutePending eyebrow="Overview" label="Loading your sessions" delayMs={0} />;
  }

  if (error) {
    return (
      <StatusState
        tone="danger"
        eyebrow="Overview"
        title="Could not load overview"
        hint={error}
        actionLabel="Retry"
        onAction={forceRefresh}
      />
    );
  }

  const hasAnyData =
    overview.live.length > 0 ||
    overview.usage.totals.sessions > 0 ||
    overview.usage.projects.some((p) => !p.archived) ||
    interventions.length > 0;

  if (!hasAnyData && !activeKey) {
    return (
      <StatusState
        tone="neutral"
        eyebrow="Overview"
        title="No sessions captured yet"
        hint="Start a coding session in Claude Code, Codex, Cursor, Gemini CLI, OpenCode, or Antigravity while Seorak is running to populate your cockpit."
        actionLabel="Open settings"
        onAction={() => navigate('settings')}
      />
    );
  }

  return (
    <RouteTransition
      routeKey={dashboardDrillKey('overview', activeKey)}
      preset="dashboard-detail"
    >
      {activeKey ? (
        <DetailDrillRouter
          drills={drills}
          closeAll={closeAll}
          overview={overview}
          liveSessions={overview.live}
          interventions={interventions}
          interventionsStatus={interventionsStatus}
          focusSessionId={null}
          rangeDays={rangeDays}
          onRangeChange={handleRangeChange}
          onOpenProject={(repoId) => navigate('project', repoId)}
        />
      ) : (
        <CockpitView
          repoId={null}
          title="Overview"
          overview={overview}
          liveSessions={overview.live}
          interventions={interventions}
          rangeDays={rangeDays}
          allowedRanges={allowedRanges}
          onRangeChange={handleRangeChange}
          isStale={isStale}
        />
      )}
    </RouteTransition>
  );
}
