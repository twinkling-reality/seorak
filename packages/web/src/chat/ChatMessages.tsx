/**
 * ChatMessages — conversation turns, universal drillable citation chips,
 * context-aware empty suggestions, and clickable follow-up prompts.
 *
 * Honesty: a `value: null` citation renders "--", never zero-filled.
 */

import { useEffect, useMemo, useRef } from 'react';
import clsx from 'clsx';
import type { ChatMessage, StatCitation } from '@seorak/types';
import { getWidget } from '../widgets/catalog/index.js';
import {
  navigate,
  navigateToAgents,
  navigateToCompare,
  navigateToDetail,
  navigateToFootprint,
  navigateToModel,
  navigateToReplay,
  navigateToSettings,
  parseLocation,
  setQueryParam,
  useRoute,
  type AgentsSectionId,
  type DetailViewKey,
} from '../lib/router.js';
import { setOverviewRange, usePollingStore } from '../lib/stores/polling.js';
import { ChatAssistantMessage } from './ChatAssistantMessage.js';
import { ChatThinking } from './ChatThinking.js';
import styles from './chatMessages.module.css';
import motion from './chatMotion.module.css';
import glass from '../components/surface/glass.module.css';

const AGENT_SECTIONS = new Set<string>([
  'verdict',
  'outcomes',
  'matrix',
  'where',
  'when',
  'models',
  'coverage',
]);

const DETAIL_VIEWS = new Set<string>([
  'live',
  'usage',
  'outcomes',
  'activity',
  'tools',
  'codebase',
]);

function syncRangeWindow(days: StatCitation['windowDays']): void {
  if (days === 7 || days === 30 || days === 90) {
    setOverviewRange(days);
  }
}

function canNavigateCitation(citation: StatCitation): boolean {
  if (citation.route || citation.sessionId || citation.repoId) return true;
  return Boolean(getWidget(citation.signalId)?.drillTarget);
}

function navigateCitation(citation: StatCitation, onNavigate: () => void): void {
  syncRangeWindow(citation.windowDays);
  const range =
    citation.windowDays === 7 || citation.windowDays === 30 || citation.windowDays === 90
      ? citation.windowDays
      : null;

  if (citation.route === 'project' && citation.repoId) {
    navigate('project', citation.repoId);
    if (range) setQueryParam('range', String(range));
    onNavigate();
    return;
  }
  if (citation.route === 'replay' || (!citation.route && citation.sessionId)) {
    navigateToReplay(citation.sessionId ?? null, citation.repoId ?? null, citation.windowDays ?? null);
    onNavigate();
    return;
  }
  if (citation.route === 'agents') {
    const sec =
      citation.section && AGENT_SECTIONS.has(citation.section)
        ? (citation.section as AgentsSectionId)
        : undefined;
    navigateToAgents(sec);
    onNavigate();
    return;
  }
  if (citation.route === 'compare') {
    if (citation.repoId && citation.compareRepoId) {
      navigateToCompare({
        mode: 'repos',
        a: citation.repoId,
        b: citation.compareRepoId,
        range,
      });
    } else {
      navigateToCompare({ mode: 'period', scope: citation.repoId ?? null, range });
    }
    onNavigate();
    return;
  }
  if (citation.route === 'model') {
    navigateToModel({ repoId: citation.repoId ?? null, range });
    onNavigate();
    return;
  }
  if (citation.route === 'footprint') {
    navigateToFootprint({ sessionId: citation.sessionId ?? null });
    onNavigate();
    return;
  }
  if (citation.route === 'settings') {
    const sec = citation.section === 'notifications' ? 'alerts' : (citation.section ?? null);
    navigateToSettings(sec);
    onNavigate();
    return;
  }
  if (citation.route === 'overview') {
    if (parseLocation().view !== 'overview') navigate('overview');
    if (range) setQueryParam('range', String(range));
    if (citation.section) {
      const [rawView, rawTab] = citation.section.split(':');
      if (rawView && DETAIL_VIEWS.has(rawView)) {
        navigateToDetail(rawView as DetailViewKey, rawTab ?? rawView);
      }
    }
    onNavigate();
    return;
  }

  // Fallback to widget catalog drillTarget for backwards compatibility
  const drill = getWidget(citation.signalId)?.drillTarget;
  if (!drill) return;
  if ('route' in drill && drill.route === 'agents') {
    navigateToAgents(drill.section);
    onNavigate();
    return;
  }
  if (parseLocation().view !== 'overview') navigate('overview');
  if ('view' in drill && drill.view) {
    navigateToDetail(drill.view, drill.tab, drill.q);
  }
  onNavigate();
}

function CitationChip({
  citation,
  onNavigate,
}: {
  citation: StatCitation;
  onNavigate: () => void;
}) {
  const clickable = canNavigateCitation(citation);
  const body = (
    <>
      <span className={styles.citationLabel}>{citation.label}</span>
      <span className={clsx(styles.citationValue, citation.value === null && styles.citationEmpty)}>
        {citation.value ?? '--'}
      </span>
    </>
  );
  if (!clickable) return <span className={clsx(styles.citation, glass.rim)}>{body}</span>;
  return (
    <button
      type="button"
      className={clsx(styles.citation, styles.citationLink, glass.rim)}
      onClick={() => navigateCitation(citation, onNavigate)}
    >
      {body}
    </button>
  );
}

function defaultSuggestionsForRoute(
  view: string,
  projectName: string | null,
  isLocalPlane: boolean,
): string[] {
  if (view === 'project' && projectName) {
    return [
      `Summarize ${projectName} over 30d`,
      `What did ${projectName} spend this week?`,
      'Is anything running right now?',
      'Compare my top projects',
    ];
  }
  if (view === 'replay') {
    return [
      'Summarize my latest run',
      'Am I getting stuck in retry loops?',
      'How often do my sessions ship?',
      'Is anything running right now?',
    ];
  }
  if (view === 'agents') {
    return [
      'Compare my agents this month',
      'Which models cost the most?',
      'What is my context cache reuse?',
      ...(isLocalPlane
        ? ['How much quota headroom do my accounts have?']
        : ['What did I spend this week?']),
    ];
  }
  if (view === 'compare') {
    return [
      'Compare this week vs last week',
      'Which projects drove spend?',
      'How is my line survival trending?',
      'Compare my agents',
    ];
  }
  if (view === 'model') {
    return [
      'When do my sessions ship best?',
      'How is my line survival over 30d?',
      'Compare this month vs last month',
      'Which projects take most of my sessions?',
    ];
  }
  if (view === 'footprint') {
    return [
      'How much disk space can I reclaim?',
      'Is my machine ready for another session?',
      'How heavy was my machine load this week?',
      'Are there any recurring leaks?',
    ];
  }
  if (view === 'settings') {
    return [
      ...(isLocalPlane ? ['How much quota headroom do my accounts have?'] : []),
      'Did any watch alerts fire recently?',
      'What are my current alert thresholds?',
      'What did I spend today?',
    ];
  }
  return [
    'Give me a 7d recap',
    'What did I spend this week?',
    'Is anything running right now?',
    ...(isLocalPlane
      ? ['How much quota headroom do my accounts have?']
      : ['How often do my sessions ship?']),
  ];
}

export default function ChatMessages({
  messages,
  pending,
  suggestedFollowUps = [],
  fallbackNote = null,
  isLocalPlane = false,
  onAsk,
  onNavigate,
}: {
  messages: ChatMessage[];
  pending: boolean;
  suggestedFollowUps?: string[];
  fallbackNote?: string | null;
  isLocalPlane?: boolean;
  onAsk: (text: string) => void;
  onNavigate: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const route = useRoute();
  const overview = usePollingStore((s) => s.overviewData);

  const activeProjectName = useMemo(() => {
    if (route.view !== 'project' || !route.projectId || !overview) return null;
    return overview.usage.projects.find((p) => p.repoId === route.projectId)?.project ?? null;
  }, [route.view, route.projectId, overview]);

  const emptySuggestions = useMemo(
    () => defaultSuggestionsForRoute(route.view, activeProjectName, isLocalPlane),
    [route.view, activeProjectName, isLocalPlane],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, pending, suggestedFollowUps.length]);

  if (messages.length === 0) {
    return (
      <div className={styles.messages} ref={scrollRef}>
        <div className={styles.empty}>
          <p className={styles.emptyTitle}>Ask about your own record.</p>
          <p className={styles.emptyHint}>
            Grounded in the same read projections your dashboard polls. Every figure links to its
            source view, and missing measurements stay blank (--).
          </p>
          <div className={styles.suggestions}>
            {emptySuggestions.map((s) => (
              <button
                key={s}
                type="button"
                className={clsx(styles.suggestion, glass.rim)}
                onClick={() => onAsk(s)}
              >
                <span className={styles.suggestionText}>{s}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.messages} ref={scrollRef}>
      {messages.map((m) =>
        m.role === 'user' ? (
          <div key={m.id} className={clsx(styles.msgUser, motion.textReveal)}>
            {m.content}
          </div>
        ) : (
          <ChatAssistantMessage
            key={m.id}
            body={m.content}
            citations={
              m.citations && m.citations.length > 0 ? (
                <>
                  {m.citations.map((c, i) => (
                    <CitationChip
                      key={`${m.id}-${c.signalId}-${i}`}
                      citation={c}
                      onNavigate={onNavigate}
                    />
                  ))}
                </>
              ) : undefined
            }
          />
        ),
      )}
      {fallbackNote && !pending ? (
        <p className={styles.fallbackNote}>{fallbackNote}</p>
      ) : null}
      {!pending && suggestedFollowUps.length > 0 ? (
        <div className={styles.followUps} aria-label="Suggested follow-ups">
          {suggestedFollowUps.slice(0, 3).map((q) => (
            <button
              key={q}
              type="button"
              className={clsx(styles.followUpChip, glass.rim)}
              onClick={() => onAsk(q)}
            >
              {q}
            </button>
          ))}
        </div>
      ) : null}
      {pending ? <ChatThinking /> : null}
    </div>
  );
}
