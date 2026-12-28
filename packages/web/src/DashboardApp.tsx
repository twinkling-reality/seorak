import { Suspense, lazy, useState, useEffect, type CSSProperties, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAuthStore, authActions } from './lib/stores/auth.js';
import {
  usePollingStore,
  startPolling,
  stopPolling,
  resetPollingState,
  forceRefresh,
} from './lib/stores/polling.js';
import { clearRequestCache } from './lib/requestCache.js';
import { entersWithoutSignIn, probeDataPlane } from './lib/dataPlane.js';
import { isDemoActive } from './lib/demoMode.js';
import { useRoute, type Route } from './lib/router.js';
import { useTheme } from './lib/useTheme.js';
import {
  WorkspaceContextProvider,
  useWorkspaceContext,
} from './lib/workspaceContext.js';

// Eagerly loaded: the default post-boot view. The unauthenticated OAuth entry
// is its own chunk so a returning session does not pay for provider UI.
import OverviewView from './views/OverviewView/OverviewView.js';
import Sidebar from './components/Sidebar/Sidebar.js';
import Banner from './components/Banner/Banner.js';
import {
  CommandPaletteProvider,
  useCommandPalette,
} from './components/CommandPalette/CommandPaletteProvider.js';
import { ChatProvider, useChat } from './chat/ChatProvider.js';
import RenderErrorBoundary from './components/RenderErrorBoundary/RenderErrorBoundary.js';
import { BrandMark } from './brand/brand.js';
import StatusState from './components/StatusState/StatusState.js';
import type { HostedGate } from './lib/hostedGate.js';
import { SystemLoader } from './components/system/SystemLoader.js';
import { RoutePending, RouteTransition, dashboardRouteKey } from './motion/index.js';
import {
  DesktopShellGate,
  useCompactDesktopViewport,
  useDashboardShellWide,
} from './components/DesktopShellGate/DesktopShellGate.js';

const ProjectView = lazy(() => import('./views/ProjectView/ProjectView.js'));
const EntryView = lazy(() => import('./views/EntryView/EntryView.js'));
const CompareView = lazy(() => import('./views/CompareView/CompareView.js'));
const AgentsView = lazy(() => import('./views/AgentsView/AgentsView.js'));
const SettingsView = lazy(() => import('./views/SettingsView/SettingsView.js'));
const ReplayView = lazy(() => import('./views/ReplayView/ReplayView.js'));
const ModelView = lazy(() => import('./views/ModelView/ModelView.js'));
const FootprintView = lazy(() => import('./views/FootprintView/FootprintView.js'));
const ChatPanel = lazy(() => import('./chat/ChatPanel.js'));
const CommandPalette = lazy(() => import('./components/CommandPalette/CommandPalette.js'));
const SystemNotFound = lazy(() => import('./components/system/SystemNotFound.js'));

import styles from './DashboardApp.module.css';

function ViewLoading(): ReactNode {
  return <RoutePending label="Loading view" />;
}

/** Keep the command palette out of the bootstrap chunk until opened (⌘P). */
function DeferredCommandPalette(): ReactNode {
  const palette = useCommandPalette();
  if (!palette?.open) return null;
  return (
    <Suspense fallback={null}>
      <CommandPalette />
    </Suspense>
  );
}

/** Keep the liquid-glass chat panel out of the bootstrap chunk until opened. */
function DeferredChatPanel(): ReactNode {
  const chat = useChat();
  if (!chat?.open) return null;
  return (
    <Suspense fallback={null}>
      <ChatPanel />
    </Suspense>
  );
}

interface DashboardShellProps {
  activeView: Route['view'];
  activeRouteKey: string;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  showError: boolean;
  pollError: string | null;
  onDismissError: () => void;
  sharedEmptyVisible: boolean;
  activeViewContent: ReactNode;
}

function DashboardShell({
  activeView,
  activeRouteKey,
  sidebarCollapsed,
  onToggleSidebar,
  showError,
  pollError,
  onDismissError,
  sharedEmptyVisible,
  activeViewContent,
}: DashboardShellProps): ReactNode {
  const chatOpen = Boolean(useChat()?.open);
  // Temporarily fold the sidebar rail while Ask is open so the active dashboard
  // view keeps comfortable horizontal breathing room beside the chat column.
  const effectiveCollapsed = sidebarCollapsed || chatOpen;
  const layoutStyle = {
    '--sidebar-width': effectiveCollapsed
      ? 'var(--sidebar-width-collapsed)'
      : 'var(--sidebar-width-expanded)',
  } as CSSProperties;

  const layoutClass = [
    styles.layout,
    effectiveCollapsed ? styles.layoutCollapsed : '',
    chatOpen ? styles.layoutChatOpen : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={layoutClass} style={layoutStyle}>
      <RenderErrorBoundary label="Sidebar" fallback={SidebarFallback}>
        <Sidebar
          activeView={activeView}
          collapsed={effectiveCollapsed}
          onToggle={chatOpen ? undefined : onToggleSidebar}
        />
      </RenderErrorBoundary>

      <div className={styles.main}>
        {showError && (
          <div className={styles.bannerSlot}>
            <Banner
              variant="error"
              actions={[{ label: 'Retry', onClick: forceRefresh }]}
              onDismiss={onDismissError}
            >
              {pollError}
            </Banner>
          </div>
        )}

        <div className={styles.content}>
          <SharedWorkspaceEmptyState visible={sharedEmptyVisible} />
          <RouteTransition routeKey={activeRouteKey} preset="dashboard-view">
            {activeViewContent}
          </RouteTransition>
        </div>
      </div>
      <DeferredCommandPalette />
      <DeferredChatPanel />
    </div>
  );
}

type BootState = 'loading' | 'ready' | 'unauthenticated';
const SIDEBAR_COLLAPSE_STORAGE_KEY = 'seorak:sidebar-collapsed-v2';

function readStoredSidebarCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

interface SidebarFallbackProps {
  reset: () => void;
}

function SidebarFallback({ reset }: SidebarFallbackProps): ReactNode {
  return (
    <aside className={styles.sidebarFallback}>
      <BrandMark size={28} className={styles.sidebarFallbackIcon} />
      <button onClick={reset} className={styles.sidebarFallbackBtn}>
        Reload sidebar
      </button>
    </aside>
  );
}

function SharedWorkspaceEmptyState({
  visible,
}: {
  visible: boolean;
}): ReactNode {
  const workspace = useWorkspaceContext();
  if (!visible || workspace?.mode !== 'workspace') return null;
  return (
    <div className={styles.sharedEmpty} role="status">
      <span className={styles.sharedEmptyEyebrow}>Shared workspace</span>
      <strong>Nothing has been shared here yet.</strong>
      <span>
        Capture while both are joined to this workspace. Personal history stays
        private and is not backfilled into {workspace.workspaceName}.
      </span>
    </div>
  );
}

function HostedGateState({
  gate,
  onRetry,
}: {
  gate: HostedGate;
  onRetry: () => void;
}): ReactNode {
  return (
    <StatusState
      tone="neutral"
      eyebrow="Pro"
      title={gate.title}
      hint={gate.hint}
      meta="Free plan"
      actionLabel="Check again"
      onAction={onRetry}
    />
  );
}

export default function DashboardApp(): ReactNode {
  useTheme();
  const [bootCompleted, setBootCompleted] = useState<boolean>(false);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const compactDesktop = useCompactDesktopViewport();
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => compactDesktop || readStoredSidebarCollapsed(),
  );
  const route = useRoute();

  // Auto-collapse below 1200px so narrow desktop panes (768px-1199px) keep full
  // content room; restore user preference when widening back to >=1200px.
  useEffect(() => {
    setSidebarCollapsed(compactDesktop ? true : readStoredSidebarCollapsed());
  }, [compactDesktop]);

  const { token, sessionExpired } = useAuthStore(
    useShallow((s) => ({
      token: s.token,
      sessionExpired: s.sessionExpired,
    })),
  );
  const { overviewData, overviewStatus, pollError, consecutiveFailures, hostedGate } =
    usePollingStore(
      useShallow((s) => ({
        overviewData: s.overviewData,
        overviewStatus: s.overviewStatus,
        pollError: s.pollError,
        consecutiveFailures: s.consecutiveFailures,
        hostedGate: s.hostedGate,
      })),
    );
  const dashboardShellWide = useDashboardShellWide();

  const isAuthenticated = !!token;
  const hasSnapshot = overviewStatus === 'stale' && !!overviewData;
  const errorDismissed = pollError && dismissedError === pollError;
  const showError =
    pollError && !errorDismissed && consecutiveFailures >= 2 && hasSnapshot && !hostedGate;

  const bootState: BootState = !bootCompleted
    ? 'loading'
    : isAuthenticated
      ? 'ready'
      : 'unauthenticated';

  useEffect(() => {
    if (bootCompleted && !isAuthenticated) {
      resetPollingState();
      clearRequestCache();
      void import('./lib/stores/model.js').then((m) => m.resetModelStore());
    }
  }, [bootCompleted, isAuthenticated]);

  useEffect(() => {
    if (bootState === 'ready' && isAuthenticated && overviewData && !isDemoActive()) {
      void import('./lib/stores/model.js').then((m) => m.prefetchModel());
    }
  }, [bootState, isAuthenticated, overviewData]);

  function handleToggleSidebar() {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      if (!compactDesktop) {
        try {
          if (next) {
            localStorage.setItem(SIDEBAR_COLLAPSE_STORAGE_KEY, '1');
          } else {
            localStorage.removeItem(SIDEBAR_COLLAPSE_STORAGE_KEY);
          }
        } catch {
          // Ignore storage failures; collapse state still works for this session.
        }
      }
      return next;
    });
  }

  useEffect(() => {
    if (bootState === 'ready' && isAuthenticated && dashboardShellWide) {
      startPolling();
      return () => stopPolling();
    }
    stopPolling();
    return undefined;
  }, [bootState, isAuthenticated, dashboardShellWide]);

  useEffect(() => {
    let active = true;
    void (async () => {
      const handoff = authActions.readHandoffFromHash();
      const fromHash = authActions.readTokenFromHash();
      const stored = authActions.getStoredToken();
      if (!handoff && !fromHash && window.location.hash) {
        authActions.discardAuthFragment();
      }
      if (handoff) {
        await authActions.signInWithHandoff(handoff);
        await probeDataPlane();
      } else if (fromHash) {
        await authActions.signInWithToken(fromHash);
        await probeDataPlane();
      } else if (entersWithoutSignIn(await probeDataPlane())) {
        await authActions.authenticate();
      } else if (!(await authActions.restore()) && stored) {
        await authActions.signInWithToken(stored);
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        if (active) setBootCompleted(true);
      });
    return () => {
      active = false;
      stopPolling();
    };
  }, []);

  const activeView: Route['view'] = route.view;

  if (bootState === 'loading') {
    return <SystemLoader />;
  }

  if (bootState === 'unauthenticated') {
    const notice = sessionExpired ? 'Your session expired. Sign in again.' : null;
    return (
      <Suspense fallback={<SystemLoader />}>
        <EntryView notice={notice} />
      </Suspense>
    );
  }

  const activeRouteKey = dashboardRouteKey(route);
  let activeViewContent: ReactNode = null;

  if (hostedGate && !isDemoActive()) {
    activeViewContent = (
      <HostedGateState gate={hostedGate} onRetry={forceRefresh} />
    );
  } else if (activeView === 'overview') {
    activeViewContent = (
      <RenderErrorBoundary label="OverviewView" resetKey={activeView}>
        <OverviewView />
      </RenderErrorBoundary>
    );
  } else if (activeView === 'project') {
    activeViewContent = (
      <RenderErrorBoundary label="ProjectView" resetKey={`project-${route.projectId}`}>
        <Suspense fallback={<ViewLoading />}>
          <ProjectView />
        </Suspense>
      </RenderErrorBoundary>
    );
  } else if (activeView === 'compare') {
    activeViewContent = (
      <RenderErrorBoundary label="CompareView" resetKey={activeView}>
        <Suspense fallback={<ViewLoading />}>
          <CompareView />
        </Suspense>
      </RenderErrorBoundary>
    );
  } else if (activeView === 'agents') {
    activeViewContent = (
      <RenderErrorBoundary label="AgentsView" resetKey={activeView}>
        <Suspense fallback={<ViewLoading />}>
          <AgentsView />
        </Suspense>
      </RenderErrorBoundary>
    );
  } else if (activeView === 'replay') {
    activeViewContent = (
      <RenderErrorBoundary label="ReplayView" resetKey={activeView}>
        <Suspense fallback={<ViewLoading />}>
          <ReplayView />
        </Suspense>
      </RenderErrorBoundary>
    );
  } else if (activeView === 'model') {
    activeViewContent = (
      <RenderErrorBoundary label="ModelView" resetKey={activeView}>
        <Suspense fallback={<ViewLoading />}>
          <ModelView />
        </Suspense>
      </RenderErrorBoundary>
    );
  } else if (activeView === 'footprint') {
    activeViewContent = (
      <RenderErrorBoundary label="FootprintView" resetKey={activeView}>
        <Suspense fallback={<ViewLoading />}>
          <FootprintView />
        </Suspense>
      </RenderErrorBoundary>
    );
  } else if (activeView === 'settings') {
    activeViewContent = (
      <RenderErrorBoundary label="SettingsView" resetKey={activeView}>
        <Suspense fallback={<ViewLoading />}>
          <SettingsView />
        </Suspense>
      </RenderErrorBoundary>
    );
  } else if (activeView === 'not-found') {
    activeViewContent = (
      <Suspense fallback={null}>
        <SystemNotFound />
      </Suspense>
    );
  }

  return (
    <DesktopShellGate wide={dashboardShellWide}>
      <WorkspaceContextProvider>
        <ChatProvider>
          <CommandPaletteProvider>
            <DashboardShell
              activeView={activeView}
              activeRouteKey={activeRouteKey}
              sidebarCollapsed={sidebarCollapsed}
              onToggleSidebar={handleToggleSidebar}
              showError={Boolean(showError)}
              pollError={pollError}
              onDismissError={() => setDismissedError(pollError)}
              sharedEmptyVisible={
                activeView === 'overview' &&
                !!overviewData &&
                overviewData.usage.totals.sessions === 0
              }
              activeViewContent={activeViewContent}
            />
          </CommandPaletteProvider>
        </ChatProvider>
      </WorkspaceContextProvider>
    </DesktopShellGate>
  );
}
