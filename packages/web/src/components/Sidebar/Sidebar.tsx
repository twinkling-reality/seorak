import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { useShallow } from 'zustand/react/shallow';
import type { WorkspaceContext } from '@seorak/types';
import { usePollingStore } from '../../lib/stores/polling.js';
import {
  navigate,
  navigateToCompare,
  useRoute,
  type DashboardView,
  type Route,
} from '../../lib/router.js';
import { useTheme } from '../../lib/useTheme.js';
import { useWorkspaceContext } from '../../lib/workspaceContext.js';
import ProjectSquircle, { projectSquircleKey } from '../ProjectSquircle/ProjectSquircle.js';
import { BrandMark } from '../../brand/brand.js';
import Tooltip, { type TooltipChild } from '../Tooltip/Tooltip.js';
import { shouldShowDemoSwitcher } from '../../lib/demoMode.js';
import { SkeletonLine } from '../Skeleton/Skeleton.js';

const DemoSwitcher = lazy(() => import('../DemoSwitcher/DemoSwitcher.js'));
import { useChat } from '../../chat/ChatProvider.js';
import { useCommandPalette } from '../CommandPalette/CommandPaletteProvider.js';
import listFade from '../../styles/listFade.module.css';
import glass from '../surface/glass.module.css';
import styles from './Sidebar.module.css';

function RailTip({
  label,
  when,
  children,
}: {
  label: string;
  when: boolean;
  children: TooltipChild;
}): ReactNode {
  if (!when) return children;
  return (
    <Tooltip label={label} placement="right">
      {children}
    </Tooltip>
  );
}

function WorkspaceBadge({ workspace }: { workspace: WorkspaceContext }): ReactNode {
  return (
    <>
      <span className={styles.workspaceIcon} aria-hidden="true">
        {workspace.mode === 'workspace' ? (
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
            <circle cx="6" cy="5.25" r="2.25" stroke="currentColor" strokeWidth="1.2" />
            <circle cx="11.4" cy="6.15" r="1.65" stroke="currentColor" strokeWidth="1.2" />
            <path
              d="M2.25 13.25c0-2.3 1.68-4.15 3.75-4.15s3.75 1.85 3.75 4.15M9.3 10.05c.58-.6 1.3-.95 2.1-.95 1.58 0 2.85 1.48 2.85 3.3"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinecap="round"
            />
          </svg>
        ) : (
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
            <circle cx="8" cy="5.5" r="2.5" stroke="currentColor" strokeWidth="1.2" />
            <path
              d="M3.5 13.5c0-2.5 2-4.5 4.5-4.5s4.5 2 4.5 4.5"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinecap="round"
            />
          </svg>
        )}
      </span>
      <span className={styles.workspaceCopy}>
        <strong>{workspace.workspaceName ?? 'Personal'}</strong>
        {workspace.mode === 'workspace' ? <span>Shared workspace</span> : null}
      </span>
    </>
  );
}

interface Props {
  activeView: Route['view'];
  collapsed?: boolean;
  onToggle?: () => void;
}

export default function Sidebar({ activeView, collapsed = false, onToggle }: Props) {
  const route = useRoute();
  const palette = useCommandPalette();
  const chat = useChat();
  const overview = usePollingStore(useShallow((s) => s.overviewData));
  const overviewStatus = usePollingStore((s) => s.overviewStatus);
  const projectRollups = overview?.usage.projects ?? [];
  const projects = useMemo(
    () =>
      projectRollups
        .filter((p) => !p.archived)
        .map((p) => ({ project: p.project, repoId: p.repoId })),
    [projectRollups],
  );

  const overviewActive = activeView === 'overview';
  const replayActive = activeView === 'replay';
  const modelActive = activeView === 'model';
  const footprintActive = activeView === 'footprint';
  const settingsActive = activeView === 'settings';
  const compareActive = activeView === 'compare';
  const agentsActive = activeView === 'agents';
  const activeProjectId = route.view === 'project' ? route.projectId : null;

  const { resolved, setTheme } = useTheme();
  const workspace = useWorkspaceContext();
  const workspaceName = workspace?.workspaceName ?? 'Personal';

  const projectListRef = useRef<HTMLDivElement>(null);
  const [projectFade, setProjectFade] = useState<'none' | 'top' | 'bottom' | 'both'>('none');

  const updateProjectFade = useCallback(() => {
    const el = projectListRef.current;
    if (!el) return;
    const canUp = el.scrollTop > 0;
    const canDown = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    setProjectFade(canUp && canDown ? 'both' : canUp ? 'top' : canDown ? 'bottom' : 'none');
  }, []);

  useEffect(() => {
    const el = projectListRef.current;
    if (!el) return;
    updateProjectFade();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateProjectFade);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  }, [updateProjectFade, projects, collapsed]);

  const go = (view: DashboardView, projectId?: string) => () => {
    if (projectId !== undefined) {
      navigate(view, projectId);
    } else {
      navigate(view);
    }
  };

  return (
    <div className={clsx(styles.sidebarWrap, collapsed && styles.sidebarWrapCollapsed)}>
      {onToggle && (
        <button
          type="button"
          className={styles.sidebarToggle}
          onClick={onToggle}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        >
          <svg
            className={styles.toggleIcon}
            width="12"
            height="12"
            viewBox="0 0 14 14"
            fill="none"
          >
            <path
              d="M9 3.5 5.25 7 9 10.5"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      )}

      <aside className={clsx(styles.sidebar, collapsed && styles.sidebarCollapsed)}>
        <div className={styles.sidebarHeader}>
          <RailTip label="Overview" when={collapsed}>
            <button
              type="button"
              className={styles.sidebarLogo}
              onClick={go('overview')}
              aria-label="Home"
            >
              <BrandMark size={30} className={styles.logoSvg} />
            </button>
          </RailTip>
        </div>

        {workspace ? (
          <RailTip
            label={
              workspace.controlPlaneUrl
                ? `${workspaceName}, switch workspace`
                : workspaceName
            }
            when={collapsed}
          >
            {workspace.controlPlaneUrl ? (
              <a
                className={styles.workspaceSwitcher}
                href={`${workspace.controlPlaneUrl}/homes`}
                aria-label={`Current workspace: ${workspaceName}. Switch workspace or manage people.`}
              >
                <WorkspaceBadge workspace={workspace} />
              </a>
            ) : (
              <div
                className={styles.workspaceSwitcher}
                role="group"
                aria-label={`Current workspace: ${workspaceName}.`}
              >
                <WorkspaceBadge workspace={workspace} />
              </div>
            )}
          </RailTip>
        ) : null}

        {palette || chat ? (
          <div className={styles.railTriggers}>
            {palette ? (
              <RailTip label="Jump (Cmd+P)" when={collapsed}>
                <button
                  type="button"
                  className={clsx(styles.jumpButton, !collapsed && glass.sheet, !collapsed && glass.rim)}
                  onClick={() => palette.setOpen(true)}
                  aria-label="Open command palette"
                >
                  <svg
                    className={styles.navIcon}
                    width="15"
                    height="15"
                    viewBox="0 0 16 16"
                    fill="none"
                    aria-hidden="true"
                  >
                    <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.3" />
                    <path
                      d="M10.5 10.5 14 14"
                      stroke="currentColor"
                      strokeWidth="1.3"
                      strokeLinecap="round"
                    />
                  </svg>
                  <span className={styles.jumpLabel}>Jump</span>
                  <kbd className={styles.jumpKbd}>⌘P</kbd>
                </button>
              </RailTip>
            ) : null}
            {chat ? (
              <RailTip label="Ask (Cmd+K)" when={collapsed}>
                <button
                  type="button"
                  className={clsx(
                    styles.jumpButton,
                    !collapsed && glass.sheet,
                    !collapsed && glass.rim,
                    chat.open && styles.askButtonActive,
                  )}
                  onClick={chat.toggleChat}
                  aria-label="Ask Seorak"
                  aria-expanded={chat.open}
                >
                  <svg
                    className={styles.navIcon}
                    width="15"
                    height="15"
                    viewBox="0 0 16 16"
                    fill="none"
                    aria-hidden="true"
                  >
                    <path
                      d="M8 1.9 9.5 6.1 13.7 7.6 9.5 9.1 8 13.3 6.5 9.1 2.3 7.6 6.5 6.1Z"
                      stroke="currentColor"
                      strokeWidth="1.25"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span className={styles.jumpLabel}>Ask</span>
                  <kbd className={styles.jumpKbd}>⌘K</kbd>
                </button>
              </RailTip>
            ) : null}
          </div>
        ) : null}

        <nav className={styles.sidebarNav} aria-label="Primary">
          <RailTip label="Overview" when={collapsed}>
            <button
              type="button"
              className={clsx(styles.navItem, overviewActive && styles.navItemActive)}
              onClick={go('overview')}
              aria-current={overviewActive ? 'page' : undefined}
              aria-label="Overview"
            >
              <svg className={styles.navIcon} width="16" height="16" viewBox="0 0 16 16" fill="none">
                <rect x="1.5" y="1.5" width="5.5" height="5.5" rx="1.2" stroke="currentColor" strokeWidth="1.2" />
                <rect x="9" y="1.5" width="5.5" height="5.5" rx="1.2" stroke="currentColor" strokeWidth="1.2" />
                <rect x="1.5" y="9" width="5.5" height="5.5" rx="1.2" stroke="currentColor" strokeWidth="1.2" />
                <rect x="9" y="9" width="5.5" height="5.5" rx="1.2" stroke="currentColor" strokeWidth="1.2" />
              </svg>
              <span className={styles.navLabel}>Overview</span>
            </button>
          </RailTip>

          <RailTip label="Runs" when={collapsed}>
            <button
              type="button"
              className={clsx(styles.navItem, replayActive && styles.navItemActive)}
              onClick={go('replay')}
              aria-current={replayActive ? 'page' : undefined}
              aria-label="Runs"
            >
              <svg className={styles.navIcon} width="16" height="16" viewBox="0 0 16 16" fill="none">
                <path
                  d="M2.5 4h5M2.5 8h11M5.5 12h8"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                />
                <circle cx="9.5" cy="4" r="1.2" fill="currentColor" />
                <circle cx="3.5" cy="12" r="1.2" fill="currentColor" />
              </svg>
              <span className={styles.navLabel}>Runs</span>
            </button>
          </RailTip>

          <RailTip label="Agents" when={collapsed}>
            <button
              type="button"
              className={clsx(styles.navItem, agentsActive && styles.navItemActive)}
              onClick={go('agents')}
              aria-current={agentsActive ? 'page' : undefined}
              aria-label="Compare agents"
            >
              <svg className={styles.navIcon} width="16" height="16" viewBox="0 0 16 16" fill="none">
                <circle cx="5.5" cy="5.5" r="2.5" stroke="currentColor" strokeWidth="1.2" />
                <circle cx="10.5" cy="10.5" r="2.5" stroke="currentColor" strokeWidth="1.2" />
                <path d="M7.5 7.5l1 1" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
              </svg>
              <span className={styles.navLabel}>Agents</span>
            </button>
          </RailTip>

          <RailTip label="Compare" when={collapsed}>
            <button
              type="button"
              className={clsx(styles.navItem, compareActive && styles.navItemActive)}
              onClick={() => navigateToCompare()}
              aria-current={compareActive ? 'page' : undefined}
              aria-label="Compare periods"
            >
              <svg className={styles.navIcon} width="16" height="16" viewBox="0 0 16 16" fill="none">
                <rect x="1.5" y="2.5" width="5.5" height="11" rx="1.2" stroke="currentColor" strokeWidth="1.2" />
                <rect x="9" y="2.5" width="5.5" height="11" rx="1.2" stroke="currentColor" strokeWidth="1.2" />
              </svg>
              <span className={styles.navLabel}>Compare</span>
            </button>
          </RailTip>

          <RailTip label="Model" when={collapsed}>
            <button
              type="button"
              className={clsx(styles.navItem, modelActive && styles.navItemActive)}
              onClick={go('model')}
              aria-current={modelActive ? 'page' : undefined}
              aria-label="Model"
            >
              <svg className={styles.navIcon} width="16" height="16" viewBox="0 0 16 16" fill="none">
                <path
                  d="M1.75 8.5h2.2l1.6-4.2 2.4 7.4 2-5 1.3 1.8h3"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span className={styles.navLabel}>Model</span>
            </button>
          </RailTip>

          <RailTip label="Footprint" when={collapsed}>
            <button
              type="button"
              className={clsx(styles.navItem, footprintActive && styles.navItemActive)}
              onClick={go('footprint')}
              aria-current={footprintActive ? 'page' : undefined}
              aria-label="Footprint"
            >
              <svg className={styles.navIcon} width="16" height="16" viewBox="0 0 16 16" fill="none">
                <rect x="1.5" y="3" width="13" height="10" rx="2" stroke="currentColor" strokeWidth="1.2" />
                <path d="M1.5 9.5h13" stroke="currentColor" strokeWidth="1.2" />
                <circle cx="11.5" cy="11.25" r="0.75" fill="currentColor" />
              </svg>
              <span className={styles.navLabel}>Footprint</span>
            </button>
          </RailTip>

          <RailTip label="Settings" when={collapsed}>
            <button
              type="button"
              className={clsx(styles.navItem, settingsActive && styles.navItemActive)}
              onClick={go('settings')}
              aria-current={settingsActive ? 'page' : undefined}
              aria-label="Settings"
            >
              <svg className={styles.navIcon} width="16" height="16" viewBox="0 0 16 16" fill="none">
                <path
                  d="M6.7 1.6 9.3 1.6 8.9 3.6 11.3 5 12.8 3.6 14.2 6 12.3 6.6 12.3 9.4 14.2 10 12.8 12.4 11.3 11 8.9 12.4 9.3 14.4 6.7 14.4 7.1 12.4 4.7 11 3.2 12.4 1.8 10 3.7 9.4 3.7 6.6 1.8 6 3.2 3.6 4.7 5 7.1 3.6Z"
                  stroke="currentColor"
                  strokeWidth="1.2"
                  strokeLinejoin="round"
                />
                <circle cx="8" cy="8" r="2" stroke="currentColor" strokeWidth="1.2" />
              </svg>
              <span className={styles.navLabel}>Settings</span>
            </button>
          </RailTip>
        </nav>

        <div className={styles.sidebarSection}>
          <span className={styles.sectionHeader}>Projects</span>
          <div
            ref={projectListRef}
            onScroll={updateProjectFade}
            className={clsx(
              styles.projectList,
              projectFade === 'top' && listFade.fadeTop,
              projectFade === 'bottom' && listFade.fadeBottom,
              projectFade === 'both' && listFade.fadeBoth,
            )}
          >
            {projects.length > 0 ? (
              projects.map((project) => (
                <RailTip key={project.repoId} label={project.project} when={collapsed}>
                  <button
                    type="button"
                    className={clsx(
                      styles.navItem,
                      styles.navItemProject,
                      activeProjectId === project.repoId && styles.navItemActive,
                    )}
                    onClick={go('project', project.repoId)}
                    aria-current={activeProjectId === project.repoId ? 'page' : undefined}
                    aria-label={project.project}
                    title={collapsed ? undefined : project.project}
                  >
                    <ProjectSquircle
                      projectKey={projectSquircleKey(project.repoId, project.project)}
                      label={project.project}
                      size="md"
                      active={activeProjectId === project.repoId}
                    />
                    <span className={styles.projectName}>{project.project}</span>
                  </button>
                </RailTip>
              ))
            ) : overview === null && (overviewStatus === 'idle' || overviewStatus === 'loading') ? (
              <div className={styles.projectSkeletons} aria-label="Loading projects">
                <SkeletonLine width="74%" height={11} />
                <SkeletonLine width="56%" height={11} delay={80} />
                <SkeletonLine width="66%" height={11} delay={160} />
              </div>
            ) : (
              <p className={styles.sectionEmpty}>No repos yet</p>
            )}
          </div>
        </div>

        <div className={styles.sidebarFooter}>
          {shouldShowDemoSwitcher() ? (
            <Suspense fallback={null}>
              <DemoSwitcher collapsed={collapsed} />
            </Suspense>
          ) : null}
          <RailTip label={resolved === 'dark' ? 'Light' : 'Dark'} when={collapsed}>
            <button
              type="button"
              className={styles.navItem}
              onClick={() => {
                setTheme(resolved === 'dark' ? 'light' : 'dark');
              }}
              aria-label={resolved === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            >
              <svg className={styles.navIcon} width="16" height="16" viewBox="0 0 16 16" fill="none">
                {resolved === 'dark' ? (
                  <>
                    <circle cx="8" cy="8" r="2.5" stroke="currentColor" strokeWidth="1.2" />
                    <path
                      d="M8 1v2M8 13v2M1 8h2M13 8h2M2.9 2.9l1.4 1.4M11.7 11.7l1.4 1.4M13.1 2.9l-1.4 1.4M4.3 11.7l-1.4 1.4"
                      stroke="currentColor"
                      strokeWidth="1.2"
                      strokeLinecap="round"
                    />
                  </>
                ) : (
                  <path
                    d="M14 8.5A6 6 0 1 1 7.5 2A4.7 4.7 0 0 0 14 8.5z"
                    stroke="currentColor"
                    strokeWidth="1.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                )}
              </svg>
              <span className={styles.navLabel}>
                {resolved === 'dark' ? 'Light' : 'Dark'}
              </span>
            </button>
          </RailTip>
        </div>
      </aside>
    </div>
  );
}
