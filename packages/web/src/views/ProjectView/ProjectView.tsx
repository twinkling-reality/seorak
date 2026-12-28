import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useInterventions, useAllowedRanges } from '../../hooks/useOverview.js';
import { useDetailDrills } from '../../hooks/useDetailDrills.js';
import { forceRefresh } from '../../lib/stores/polling.js';
import { setQueryParam, useQueryParam } from '../../lib/router.js';
import { RoutePending, RouteTransition, dashboardDrillKey } from '../../motion/index.js';
import StatusState from '../../components/StatusState/StatusState.jsx';
import { DetailDrillRouter } from '../OverviewView/DetailDrillRouter.js';
import CockpitView from '../OverviewView/CockpitView.js';
import { type RangeDays } from '../OverviewView/overview-utils.js';
import { useProjectData } from './useProjectData.js';

function parseRangeParam(raw: string | null): RangeDays | null {
  if (raw === '7') return 7;
  if (raw === '30') return 30;
  if (raw === '90') return 90;
  return null;
}

export default function ProjectView(): ReactNode {
  const rangeParam = useQueryParam('range');
  const [rangeDays, setRangeDays] = useState<RangeDays>(() => parseRangeParam(rangeParam) ?? 7);
  const {
    projectId,
    projectLabel,
    hasProject,
    liveSessions,
    scopedOverview,
    isLoading,
    error,
    isStale,
  } = useProjectData(rangeDays);
  const { interventions: allInterventions, status: interventionsStatus } = useInterventions();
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

  const scopedInterventions = useMemo(() => {
    if (!projectId) return [];
    return allInterventions.filter(
      (item) =>
        item.project === projectLabel ||
        (item.sessionId != null &&
          scopedOverview.live.some((s) => s.sessionId === item.sessionId)),
    );
  }, [allInterventions, projectId, projectLabel, scopedOverview.live]);

  if (isLoading) {
    return <RoutePending eyebrow="Project" label="Loading project" delayMs={0} />;
  }

  if (error) {
    return (
      <StatusState
        tone="danger"
        eyebrow="Project"
        title="Could not load project"
        hint={error}
        actionLabel="Retry"
        onAction={forceRefresh}
      />
    );
  }

  return (
    <RouteTransition
      routeKey={dashboardDrillKey('project', activeKey)}
      preset="dashboard-detail"
    >
      {activeKey ? (
        <DetailDrillRouter
          drills={drills}
          closeAll={closeAll}
          overview={scopedOverview}
          liveSessions={liveSessions}
          interventions={scopedInterventions}
          interventionsStatus={interventionsStatus}
          focusSessionId={null}
          rangeDays={rangeDays}
          onRangeChange={handleRangeChange}
          backLabel={projectLabel || 'Project'}
          scopeLabel="in this repo"
          showCrossRepo={false}
        />
      ) : (
        <CockpitView
          repoId={projectId}
          title={projectLabel || 'Project'}
          overview={scopedOverview}
          liveSessions={liveSessions}
          interventions={scopedInterventions}
          rangeDays={rangeDays}
          allowedRanges={allowedRanges}
          onRangeChange={handleRangeChange}
          isStale={isStale}
          emptyProjectWindow={!hasProject && liveSessions.length === 0}
        />
      )}
    </RouteTransition>
  );
}
