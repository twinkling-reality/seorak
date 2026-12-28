import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { useShallow } from 'zustand/react/shallow';
import {
  forceRefresh,
  setOverviewRange,
  usePollingStore,
} from '../../lib/stores/polling.js';
import {
  navigate,
  navigateToCompare,
  navigateToReplay,
  navigateToSettings,
  setQueryParam,
} from '../../lib/router.js';
import { useAllowedRanges } from '../../hooks/useOverview.js';
import { useTheme } from '../../lib/useTheme.js';
import { formatAgentLabel } from '../../lib/agentLabels.js';
import ProjectSquircle, { projectSquircleKey } from '../ProjectSquircle/ProjectSquircle.js';
import { useChat } from '../../chat/ChatProvider.js';
import { useCommandPalette } from './CommandPaletteProvider.js';
import glass from '../surface/glass.module.css';
import styles from './CommandPalette.module.css';

type GroupId = 'views' | 'projects' | 'live' | 'actions';

interface PaletteItem {
  id: string;
  group: GroupId;
  title: string;
  subtitle?: string;
  meta?: string;
  keywords: string;
  leading?: ReactNode;
  run: () => void;
}

const GROUP_LABELS: Record<GroupId, string> = {
  live: 'Live Runs',
  views: 'Views',
  projects: 'Projects',
  actions: 'Actions',
};

const GROUP_ORDER: GroupId[] = ['views', 'live', 'projects', 'actions'];

function matchesQuery(item: PaletteItem, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const hay = `${item.title} ${item.subtitle ?? ''} ${item.keywords}`.toLowerCase();
  const tokens = q.split(/\s+/).filter(Boolean);
  return tokens.every((tok) => hay.includes(tok));
}

export default function CommandPalette(): ReactNode {
  const ctx = useCommandPalette();
  const chat = useChat();
  const open = ctx?.open ?? false;
  const setOpen = ctx?.setOpen;

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  const { overviewData, liveSessions } = usePollingStore(
    useShallow((s) => ({
      overviewData: s.overviewData,
      liveSessions: s.liveSessions,
    })),
  );
  const allowedRanges = useAllowedRanges();
  const { resolved, setTheme } = useTheme();

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery('');
    setActiveIndex(0);
    inputRef.current?.focus();
    return () => {
      prevFocusRef.current?.focus?.();
    };
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const close = () => setOpen?.(false);
    const list: PaletteItem[] = [];

    const activeLive = (liveSessions ?? overviewData?.live ?? [])
      .filter((s) => s.status !== 'ended')
      .sort((a, b) => {
        const score = (s: typeof a) =>
          (s.awaitingInput ? 4 : 0) + (s.status === 'stuck' ? 3 : 0) + (!s.parentSessionId ? 2 : 0);
        return score(b) - score(a);
      });
    for (const session of activeLive.slice(0, 12)) {
      const stateLabel = session.awaitingInput
        ? 'Waiting'
        : session.status === 'stuck'
          ? 'Stuck'
          : 'Live';
      list.push({
        id: `live:${session.sessionId}`,
        group: 'live',
        title: session.project || 'Active run',
        subtitle: `${formatAgentLabel(session.agent)} ${stateLabel.toLowerCase()}`,
        meta: session.parentSessionId ? 'Subagent' : stateLabel,
        keywords: `${session.project} ${session.agent} ${formatAgentLabel(session.agent)} live run swarm ${session.sessionId}`,
        leading: (
          <ProjectSquircle
            projectKey={projectSquircleKey(session.repoId, session.project)}
            label={session.project}
            size="sm"
          />
        ),
        run: () => {
          close();
          navigateToReplay(session.sessionId, session.repoId || null);
        },
      });
    }

    list.push(
      {
        id: 'view:overview',
        group: 'views',
        title: 'Overview',
        subtitle: 'Live fleet, readiness, and active projects',
        keywords: 'home overview cockpit dashboard',
        run: () => {
          close();
          navigate('overview');
        },
      },
      {
        id: 'view:replay',
        group: 'views',
        title: 'Runs',
        subtitle: 'Inspect session traces, swarm trees, and handoff checks',
        keywords: 'runs replay timeline waterfall sessions trace',
        run: () => {
          close();
          navigate('replay');
        },
      },
      {
        id: 'view:agents',
        group: 'views',
        title: 'Agents',
        subtitle: 'Compare agent verification, ship rate, and cost',
        keywords: 'agents claude codex cursor gemini opencode antigravity scorecard',
        run: () => {
          close();
          navigate('agents');
        },
      },
      {
        id: 'view:compare',
        group: 'views',
        title: 'Compare',
        subtitle: 'Compare this window against the prior equal window',
        keywords: 'compare period delta repos diff',
        run: () => {
          close();
          navigateToCompare();
        },
      },
      {
        id: 'view:model',
        group: 'views',
        title: 'Model',
        subtitle: 'Working cadence, project focus, and rhythm',
        keywords: 'model rhythm pattern cadence schedule',
        run: () => {
          close();
          navigate('model');
        },
      },
      {
        id: 'view:footprint',
        group: 'views',
        title: 'Footprint',
        subtitle: 'Disk usage, reclaimable caches, and machine capacity',
        keywords: 'footprint disk storage reclaim caches docker capacity',
        run: () => {
          close();
          navigate('footprint');
        },
      },
      {
        id: 'view:settings',
        group: 'views',
        title: 'Settings',
        subtitle: 'Capture hooks, projects, notifications, and privacy',
        keywords: 'settings preferences hooks capture privacy',
        run: () => {
          close();
          navigate('settings');
        },
      },
      {
        id: 'view:settings:accounts',
        group: 'views',
        title: 'Settings: Accounts',
        subtitle: 'Connected agent profiles and quota headroom',
        keywords: 'settings accounts quota headroom claude codex login oauth',
        run: () => {
          close();
          navigateToSettings('accounts');
        },
      },
      {
        id: 'view:settings:alerts',
        group: 'views',
        title: 'Settings: Alerts',
        subtitle: 'Watch thresholds, project share, token budgets, and quiet hours',
        keywords: 'settings alerts notifications thresholds watches quiet hours budget',
        run: () => {
          close();
          navigateToSettings('alerts');
        },
      },
      {
        id: 'view:settings:capture',
        group: 'views',
        title: 'Settings: Capture',
        subtitle: 'Collector capture toggles and on-machine hooks',
        keywords: 'settings capture hooks privacy toolchain labels',
        run: () => {
          close();
          navigateToSettings('capture');
        },
      },
      {
        id: 'view:settings:projects',
        group: 'views',
        title: 'Settings: Projects',
        subtitle: 'Merge duplicate repos, archive old work, and set project overrides',
        keywords: 'settings projects merge archive repos overrides',
        run: () => {
          close();
          navigateToSettings('projects');
        },
      },
      {
        id: 'view:settings:profile',
        group: 'views',
        title: 'Settings: Profile and Plan',
        subtitle: 'Local history reach, export commands, and plane status',
        keywords: 'settings profile plan lifecycle export recovery history',
        run: () => {
          close();
          navigateToSettings('profile');
        },
      },
    );

    const projects = (overviewData?.usage.projects ?? []).filter((p) => !p.archived);
    for (const proj of projects) {
      const topAgent = proj.byAgent[0]?.agent;
      list.push({
        id: `project:${proj.repoId}`,
        group: 'projects',
        title: proj.project,
        subtitle: `${proj.sessions} ${proj.sessions === 1 ? 'session' : 'sessions'}`,
        meta: topAgent ? formatAgentLabel(topAgent) : undefined,
        keywords: `${proj.project} ${proj.repoId} repo project`,
        leading: (
          <ProjectSquircle
            projectKey={projectSquircleKey(proj.repoId, proj.project)}
            label={proj.project}
            size="sm"
          />
        ),
        run: () => {
          close();
          navigate('project', proj.repoId);
        },
      });
    }

    for (const days of allowedRanges) {
      list.push({
        id: `action:range:${days}`,
        group: 'actions',
        title: `Set Window to ${days} Days`,
        subtitle: 'Update the active lookback range',
        meta: `${days}d`,
        keywords: `range window ${days}d ${days} days time`,
        run: () => {
          close();
          setOverviewRange(days);
          setQueryParam('range', String(days));
        },
      });
    }

    list.push(
      ...(chat
        ? [
            {
              id: 'action:ask',
              group: 'actions' as const,
              title: 'Ask Seorak About Your Stats',
              subtitle: 'Open the right-side liquid-glass chat panel',
              meta: '⌘K',
              keywords: 'ask chat assistant question stats spend',
              run: () => {
                close();
                chat.openChat();
              },
            },
          ]
        : []),
      {
        id: 'action:theme',
        group: 'actions',
        title: resolved === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode',
        subtitle: 'Toggle dashboard appearance',
        meta: resolved === 'dark' ? 'Light' : 'Dark',
        keywords: 'theme dark light appearance mode',
        run: () => {
          close();
          setTheme(resolved === 'dark' ? 'light' : 'dark');
        },
      },
      {
        id: 'action:refresh',
        group: 'actions',
        title: 'Refresh Data Now',
        subtitle: 'Fetch a fresh snapshot from the active plane',
        keywords: 'refresh reload sync fetch',
        run: () => {
          close();
          forceRefresh();
        },
      },
    );

    return list;
  }, [overviewData, liveSessions, allowedRanges, resolved, setTheme, setOpen, chat]);

  const filtered = useMemo(
    () => items.filter((item) => matchesQuery(item, query)),
    [items, query],
  );

  const grouped = useMemo(() => {
    const hasQuery = query.trim().length > 0;
    const byGroup = new Map<GroupId, PaletteItem[]>();
    for (const item of filtered) {
      const bucket = byGroup.get(item.group) ?? [];
      if (!hasQuery && item.group === 'live' && bucket.length >= 4) continue;
      bucket.push(item);
      byGroup.set(item.group, bucket);
    }
    return GROUP_ORDER.filter((g) => byGroup.has(g)).map((g) => ({
      group: g,
      items: byGroup.get(g)!,
    }));
  }, [filtered, query]);

  const flatItems = useMemo(
    () => grouped.flatMap((section) => section.items),
    [grouped],
  );

  const clampedIndex =
    flatItems.length === 0 ? 0 : Math.min(Math.max(0, activeIndex), flatItems.length - 1);

  if (!open) return null;

  function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen?.(false);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (flatItems.length > 0) {
        setActiveIndex((i) => (i + 1) % flatItems.length);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (flatItems.length > 0) {
        setActiveIndex((i) => (i - 1 + flatItems.length) % flatItems.length);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = flatItems[clampedIndex];
      target?.run();
    }
  }

  let runningIndex = -1;

  return createPortal(
    <div
      className={styles.backdrop}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen?.(false);
      }}
      onKeyDown={onKeyDown}
    >
      <div
        className={clsx(styles.dialog, glass.sheetStrong, glass.rim)}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
      >
        <div className={styles.inputRow}>
          <svg
            className={styles.searchIcon}
            width="15"
            height="15"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <circle cx="7" cy="7" r="4.75" stroke="currentColor" strokeWidth="1.4" />
            <path
              d="M10.8 10.8 14 14"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
          </svg>
          <input
            ref={inputRef}
            type="text"
            className={styles.input}
            placeholder="Jump to a view, project, live run, or action..."
            aria-label="Search commands"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
          />
          <kbd className={styles.kbd}>Esc</kbd>
        </div>

        <div className={styles.list} role="listbox" aria-label="Command results">
          {grouped.length === 0 ? (
            <div className={styles.empty}>No matching views, projects, or actions.</div>
          ) : (
            grouped.map(({ group, items: sectionItems }) => (
              <div key={group} className={styles.section}>
                <div className={styles.sectionLabel}>{GROUP_LABELS[group]}</div>
                {sectionItems.map((item) => {
                  runningIndex += 1;
                  const idx = runningIndex;
                  const isActive = idx === clampedIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={clsx(styles.item, isActive && styles.itemActive)}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => item.run()}
                    >
                      {item.leading ? <span className={styles.leading}>{item.leading}</span> : null}
                      <span className={styles.copy}>
                        <span className={styles.title}>{item.title}</span>
                        {item.subtitle ? (
                          <span className={styles.subtitle}>{item.subtitle}</span>
                        ) : null}
                      </span>
                      {item.meta ? <span className={styles.meta}>{item.meta}</span> : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className={styles.footer} aria-hidden="true">
          <span>
            <kbd className={styles.kbd}>↑</kbd> <kbd className={styles.kbd}>↓</kbd> Navigate
          </span>
          <span>
            <kbd className={styles.kbd}>↵</kbd> Open
          </span>
          <span>
            <kbd className={styles.kbd}>Esc</kbd> Close
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
