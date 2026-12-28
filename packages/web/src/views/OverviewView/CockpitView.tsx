import { lazy, Suspense, useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import type { SessionSummary } from '@seorak/types';
import type { Intervention, OverviewSnapshot, ProjectRollup } from '../../lib/apiSchemas.js';
import {
  navigate,
  navigateToCompare,
  navigateToDetail,
  navigateToReplay,
} from '../../lib/router.js';
import { useAuthStore } from '../../lib/stores/auth.js';
import { useTabs } from '../../hooks/useTabs.js';
import { getColorHex } from '../../lib/utils.js';
import { formatRelativeTime } from '../../lib/relativeTime.js';
import ChatTrigger from '../../chat/ChatTrigger.js';
import ProjectSquircle, { projectSquircleKey } from '../../components/ProjectSquircle/ProjectSquircle.js';
import RangePills from '../../components/RangePills/RangePills.js';
import LiveFreshness from '../../components/LiveFreshness/LiveFreshness.js';
import FloatingBanner from '../../components/Banner/FloatingBanner.js';
import OverviewStaleBanner from '../../components/Banner/OverviewStaleBanner.js';
import StatTabs from '../../components/StatTabs/StatTabs.js';
import glass from '../../components/surface/glass.module.css';
import AccountsQuotaStrip from './AccountsQuotaStrip.js';
import type { RangeDays } from './overview-utils.js';
import {
  buildDetailTabs,
  DETAIL_TABS,
  groupInterventions,
  selectPrimaryAlert,
} from './cockpit/cockpitHelpers.js';
import { CockpitKpiStrip } from './cockpit/CockpitKpiStrip.js';
import { CockpitVisualBand } from './cockpit/CockpitVisualBand.js';
import { CockpitLivePanel } from './cockpit/CockpitLivePanel.js';
import { CockpitProjectsPanel } from './cockpit/CockpitProjectsPanel.js';
import { CockpitReceiptsTab } from './cockpit/CockpitReceiptsTab.js';
import styles from './CockpitView.module.css';

const CockpitCodebaseTab = lazy(() => import('./cockpit/CockpitCodebaseTab.js'));
const CockpitToolsTab = lazy(() => import('./cockpit/CockpitToolsTab.js'));
const CockpitMachineTab = lazy(() => import('./cockpit/CockpitMachineTab.js'));

export interface CockpitViewProps {
  /** Null on Overview (all repos); salted repoId on Project scope. */
  repoId: string | null;
  /** Display title ("Overview" or repo basename). */
  title: string;
  /** Snapshot (global on Overview, repo-scoped via scopeToProject on Project). */
  overview: OverviewSnapshot;
  /** Live sessions already scoped to this view. */
  liveSessions: SessionSummary[];
  /** Interventions already scoped to this view. */
  interventions: Intervention[];
  rangeDays: RangeDays;
  allowedRanges: readonly RangeDays[];
  onRangeChange: (next: RangeDays) => void;
  isStale: boolean;
  /** True when a repo has 0 sessions in this lookback window on Project view. */
  emptyProjectWindow?: boolean;
}

export default function CockpitView({
  repoId,
  title,
  overview,
  liveSessions,
  interventions,
  rangeDays,
  allowedRanges,
  onRangeChange,
  isStale,
  emptyProjectWindow = false,
}: CockpitViewProps): ReactNode {
  const user = useAuthStore((s) => s.user);
  const userColor = getColorHex(user?.color ?? '') || 'var(--ink)';
  const tabControl = useTabs(DETAIL_TABS, 'receipts');
  const { activeTab } = tabControl;
  const [dismissedAlertKey, setDismissedAlertKey] = useState<string | null>(null);
  const [selectedAccount, setSelectedAccount] = useState<{
    accountRef: string;
    label: string;
  } | null>(null);

  const activeProjects = useMemo<ProjectRollup[]>(
    () =>
      overview.usage.projects
        .filter((p) => !p.archived)
        .sort((a, b) => b.activeSessions - a.activeSessions || b.sessions - a.sessions),
    [overview.usage.projects],
  );

  const integrity = overview.integrity;
  const recentReceiptCount = Math.min(12, integrity.recentReceipts.length);
  const detailTabs = useMemo(
    () =>
      buildDetailTabs(
        recentReceiptCount,
        overview.codebase.files.length,
        overview.tools.byTool.length,
        overview.machine.machines.length,
      ),
    [
      recentReceiptCount,
      overview.codebase.files.length,
      overview.tools.byTool.length,
      overview.machine.machines.length,
    ],
  );

  const rangeUpdating = overview.generatedAt !== '' && overview.rangeDays !== rangeDays;
  const sortedInterventions = useMemo(
    () =>
      [...interventions].sort(
        (a, b) => Date.parse(b.triggeredAt) - Date.parse(a.triggeredAt),
      ),
    [interventions],
  );
  const primaryAlert = useMemo(
    () => selectPrimaryAlert(sortedInterventions),
    [sortedInterventions],
  );
  const primaryAlertKey = primaryAlert
    ? `${primaryAlert.kind}:${primaryAlert.triggeredAt}:${primaryAlert.sessionId}`
    : null;
  const showAlertBanner =
    primaryAlert !== null && primaryAlertKey !== dismissedAlertKey;
  const groupedInterventions = useMemo(
    () => groupInterventions(sortedInterventions),
    [sortedInterventions],
  );

  const openInterventionTarget = (alert: Intervention) => {
    if (alert.kind === 'machine_memory' || alert.deepLink === 'seorak://footprint') {
      navigate('footprint');
      return;
    }
    if (alert.sessionId) {
      navigateToReplay(alert.sessionId, alert.repoId || null, rangeDays);
      return;
    }
    if (alert.kind === 'full_machine') {
      navigateToDetail('activity', 'machine', 'nudge');
      return;
    }
    navigate('overview');
  };

  return (
    <div className={styles.page}>
      <OverviewStaleBanner visible={isStale} />

      <header className={styles.header}>
        <div className={styles.titleBlock}>
          {repoId ? (
            <button
              type="button"
              className={styles.backLink}
              onClick={() => navigate('overview')}
            >
              <svg
                className={styles.backArrow}
                width="12"
                height="12"
                viewBox="0 0 12 12"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M7.5 2.5 4 6l3.5 3.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span>Overview</span>
            </button>
          ) : null}
          <div className={styles.titleRow}>
            {repoId ? (
              <>
                <ProjectSquircle
                  projectKey={projectSquircleKey(repoId, title)}
                  label={title}
                  size="md"
                />
                <h1 className={styles.title}>{title}</h1>
              </>
            ) : (
              <h1 className={styles.title}>
                Welcome back
                {user?.handle ? (
                  <>
                    {', '}
                    <span style={{ color: userColor }}>{user.handle}</span>
                  </>
                ) : null}
                .
              </h1>
            )}
          </div>
        </div>

        <div className={styles.toolbarRow}>
          <div className={styles.controls}>
            <RangePills
              value={rangeDays}
              onChange={onRangeChange}
              options={allowedRanges}
              ariaLabel="Lookback window"
              loading={rangeUpdating}
            />
            <ChatTrigger />
            <button
              type="button"
              className={clsx(styles.ghostBtn, glass.sheet, glass.rim)}
              onClick={() =>
                navigateToCompare(repoId ? { scope: repoId, range: rangeDays } : { range: rangeDays })
              }
            >
              Compare
            </button>
            <button
              type="button"
              className={clsx(styles.ghostBtn, glass.sheet, glass.rim)}
              onClick={() => navigateToReplay(null, repoId, rangeDays)}
            >
              Runs
            </button>
          </div>
          <LiveFreshness />
        </div>
      </header>

      {showAlertBanner && primaryAlert ? (
        <FloatingBanner
          variant={
            primaryAlert.kind === 'machine_memory' ||
            primaryAlert.kind === 'cost_spike' ||
            primaryAlert.kind === 'high_burn_rate' ||
            primaryAlert.kind === 'stuck_loop' ||
            primaryAlert.kind === 'account_quota_high'
              ? 'error'
              : 'info'
          }
          eyebrow={primaryAlert.signalLabel}
          meta={[
            formatRelativeTime(primaryAlert.triggeredAt),
            sortedInterventions.length > 1 ? `+${sortedInterventions.length - 1} more` : null,
          ]
            .filter(Boolean)
            .join(' ')}
          actions={[
            primaryAlert.kind === 'machine_memory' ||
            primaryAlert.deepLink === 'seorak://footprint'
              ? {
                  label: 'Open Footprint',
                  href: '/dashboard/footprint',
                  onClick: () => navigate('footprint'),
                }
              : {
                  label: primaryAlert.sessionId
                    ? 'Open Replay'
                    : primaryAlert.kind === 'full_machine'
                      ? 'Open Machine Load'
                      : 'Open Overview',
                  onClick: () => openInterventionTarget(primaryAlert),
                },
          ]}
          onDismiss={() => setDismissedAlertKey(primaryAlertKey)}
          dismissLabel="Dismiss alert banner"
          testId="overview-intervention-banner"
        >
          {primaryAlert.body}
        </FloatingBanner>
      ) : null}

      <div className="range-surface" data-range-updating={rangeUpdating ? 'true' : undefined}>
        {emptyProjectWindow ? (
          <div className={styles.emptyWindowNotice} role="status">
            <strong>No sessions recorded for {title} in the last {rangeDays} days.</strong>
            <span>Switch the window above to 30d or 90d to inspect earlier work.</span>
          </div>
        ) : null}

        <CockpitKpiStrip repoId={repoId} overview={overview} rangeDays={rangeDays} />

        {repoId === null ? (
          <AccountsQuotaStrip
            selectedAccountRef={selectedAccount?.accountRef ?? null}
            onSelectAccount={setSelectedAccount}
          />
        ) : null}

        <CockpitVisualBand
          repoId={repoId}
          overview={overview}
          activeProjects={activeProjects}
          rangeDays={rangeDays}
          emptyProjectWindow={emptyProjectWindow}
        />

        <CockpitLivePanel
          repoId={repoId}
          liveSessions={liveSessions}
          subagentTrees={integrity.contention.subagentTrees}
          activeCollisionCount={integrity.contention.activeFileCollisions.length}
          rangeDays={rangeDays}
          selectedAccount={selectedAccount}
          onClearSelectedAccount={() => setSelectedAccount(null)}
        />

        {!repoId ? <CockpitProjectsPanel activeProjects={activeProjects} /> : null}

        <section className={styles.panel} aria-label="Operational detail">
          <StatTabs
            layout="underline"
            tabs={detailTabs}
            tabControl={tabControl}
            tablistLabel="Detail sections"
            idPrefix="cockpit"
          />

          <div role="tabpanel" id={`cockpit-panel-${activeTab}`}>
            {activeTab === 'receipts' ? (
              <CockpitReceiptsTab
                repoId={repoId}
                integrity={integrity}
                groupedInterventions={groupedInterventions}
                rangeDays={rangeDays}
                onOpenIntervention={openInterventionTarget}
              />
            ) : null}

            {activeTab === 'codebase' ? (
              <Suspense fallback={null}>
                <CockpitCodebaseTab
                  codebase={overview.codebase}
                  usageLines={overview.usage.lines}
                  rangeDays={rangeDays}
                />
              </Suspense>
            ) : null}

            {activeTab === 'tools' ? (
              <Suspense fallback={null}>
                <CockpitToolsTab tools={overview.tools} rangeDays={rangeDays} />
              </Suspense>
            ) : null}

            {activeTab === 'machine' ? (
              <Suspense fallback={null}>
                <CockpitMachineTab machine={overview.machine} />
              </Suspense>
            ) : null}
          </div>
        </section>
      </div>
    </div>
  );
}
