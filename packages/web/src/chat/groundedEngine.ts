/**
 * groundedEngine.ts — lazy-loaded two-tier grounded chat engine for Ask ⌘K.
 *
 * Dynamically imported by ChatProvider on first send so the main dashboard
 * entry chunk stays strictly below its byte ceiling.
 *
 * Strategy:
 *   - Demo mode: answers purely in-memory with rich Layer A planning (zero network).
 *   - Connected plane (loopback local plane or hosted worker): calls `POST /chat`,
 *     which runs Layer A deterministic multi-surface planning (plus optional
 *     Layer B local/BYOK model on loopback or quota-gated hosted synthesis on
 *     the worker) over warm memoized projections.
 *   - Older/offline fallback: if `POST /chat` returns 404/405/501 or is unreachable,
 *     answers locally from the current polling snapshot via Layer A without
 *     fabricating any number.
 */
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  OverviewSnapshot,
  ProjectRollup,
  StatCitation,
} from '@seorak/types';
import { getSignal } from '@seorak/types';
import { sendGroundedChat } from '../lib/api.js';
import { isDemoActive } from '../lib/demoMode.js';
import { answerFromSnapshot, liveByWork, type ChatGrounding } from './engine.js';

function fmtUsd(n: number): string {
  return n >= 100 ? `$${Math.round(n)}` : `$${n.toFixed(2)}`;
}

function fmtPct(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

function cite(
  signalId: string,
  value: string | null,
  extras: Partial<Omit<StatCitation, 'signalId' | 'value'>> = {},
): StatCitation {
  return {
    signalId,
    label: extras.label ?? getSignal(signalId)?.name ?? signalId,
    value,
    ...extras,
  };
}

function matchProjects(text: string, projects: readonly ProjectRollup[]): ProjectRollup[] {
  const lower = text.toLowerCase();
  const out: ProjectRollup[] = [];
  for (const project of projects) {
    const label = project.project.trim();
    if (label.length < 2) continue;
    const escaped = label.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|[^a-z0-9_-])${escaped}($|[^a-z0-9_-])`, 'i').test(lower)) {
      out.push(project);
    }
  }
  return out;
}

/** Rich in-memory Layer A answerer used in demo mode or as fallback if /chat is unavailable. */
export function answerLocallyFromGrounding(
  request: ChatRequest,
  grounding: ChatGrounding,
): ChatResponse {
  const conversationId = request.conversationId ?? `local-${Date.now().toString(36)}`;
  const nowIso = new Date().toISOString();
  const o: OverviewSnapshot | null = grounding.overview;
  const q = request.message.trim().toLowerCase();

  if (o) {
    // Observe-only refusal (ADR 008)
    if (
      /\b(kill|stop|pause|terminate|restart|steer|cancel)\b/i.test(q) &&
      /\b(agent|session|claude|codex|cursor|gemini|run|process)\b/i.test(q)
    ) {
      const { running, waitingText } = liveByWork(o, grounding);
      return {
        conversationId,
        mode: 'deterministic',
        groundedSources: ['/live'],
        suggestedFollowUps: ['What is running right now?', 'Give me a 7d recap'],
        message: {
          id: `local-${Date.now().toString(36)}`,
          role: 'assistant',
          content: `Seorak is observe-only and never kills, pauses, or steers agents. Right now ${plural(running.length, 'session')} ${running.length === 1 ? 'is' : 'are'} in flight.${waitingText}`,
          citations: [cite('live-sessions', `${running.length} running`, { route: 'overview' })],
          createdAt: nowIso,
        },
      };
    }

    // Repo-vs-Repo compare
    const matched = matchProjects(request.message, o.usage.projects);
    const days = o.rangeDays === 90 ? 90 : o.rangeDays === 30 ? 30 : 7;
    if (/\b(compare|vs\.?|versus)\b/i.test(q) && matched.length >= 2) {
      const [a, b] = [matched[0], matched[1]];
      return {
        conversationId,
        mode: 'deterministic',
        groundedSources: [`/overview?days=${days}`],
        suggestedFollowUps: ['Compare this week vs last week', 'Which models cost the most?'],
        message: {
          id: `local-${Date.now().toString(36)}`,
          role: 'assistant',
          content: `Over the last ${days} days: ${a.project} (${plural(a.sessions, 'session')}, ${a.costUsd !== null ? `est. ${fmtUsd(a.costUsd)}` : 'unpriced'}) vs ${b.project} (${plural(b.sessions, 'session')}, ${b.costUsd !== null ? `est. ${fmtUsd(b.costUsd)}` : 'unpriced'}).`,
          citations: [
            cite('projects', a.costUsd !== null ? fmtUsd(a.costUsd) : `${a.sessions} runs`, {
              label: a.project,
              windowDays: days,
              route: 'project',
              repoId: a.repoId,
            }),
            cite('projects', b.costUsd !== null ? fmtUsd(b.costUsd) : `${b.sessions} runs`, {
              label: b.project,
              windowDays: days,
              route: 'project',
              repoId: b.repoId,
            }),
            cite('compare', `${a.project} vs ${b.project}`, {
              label: 'Open Compare',
              windowDays: days,
              route: 'compare',
              repoId: a.repoId,
              compareRepoId: b.repoId,
            }),
          ],
          createdAt: nowIso,
        },
      };
    }

    // Models / agents breakdown
    if (/\b(model|models)\b/i.test(q) && o.tools.byModel.length > 0) {
      const top = [...o.tools.byModel]
        .sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.tokensTotal - a.tokensTotal)
        .slice(0, 3);
      return {
        conversationId,
        mode: 'deterministic',
        groundedSources: [`/overview?days=${days}`],
        suggestedFollowUps: ['What did I spend this week?', 'Compare my agents'],
        message: {
          id: `local-${Date.now().toString(36)}`,
          role: 'assistant',
          content: `Top models over the last ${days} days: ${top.map((m) => `${m.model} (${m.costUsd !== null ? `est. ${fmtUsd(m.costUsd)}` : 'unpriced'})`).join(', ')}.`,
          citations: top.map((m) =>
            cite('models', m.costUsd !== null ? fmtUsd(m.costUsd) : `${Math.round(m.tokensTotal / 1000)}k`, {
              label: m.model,
              windowDays: days,
              route: 'agents',
              section: 'models',
            }),
          ),
          createdAt: nowIso,
        },
      };
    }

    // Recap / summary
    if (/\b(recap|summary|digest|overview|status|how am i)\b/i.test(q)) {
      const { running, nowText } = liveByWork(o, grounding);
      const parts = [
        `Over the last ${days} days: ${plural(o.usage.totals.sessions, 'session')}`,
      ];
      if (o.usage.cost.totalUsd !== null) parts[0] += `, estimated spend ${fmtUsd(o.usage.cost.totalUsd)}`;
      if (o.outcomes.shipRate !== null) parts[0] += `, ship rate ${fmtPct(o.outcomes.shipRate)}`;
      if (o.outcomes.lineSurvival.rate !== null) {
        parts[0] += `, line survival ${fmtPct(o.outcomes.lineSurvival.rate)}`;
      }
      parts[0] += '.';
      parts.push(nowText);
      return {
        conversationId,
        mode: 'deterministic',
        groundedSources: [`/overview?days=${days}`, '/live'],
        suggestedFollowUps: [
          'Which projects drove spend?',
          'Which models cost the most?',
          'Am I getting stuck in retry loops?',
        ],
        message: {
          id: `local-${Date.now().toString(36)}`,
          role: 'assistant',
          content: parts.join(' '),
          citations: [
            cite('sessions', String(o.usage.totals.sessions), { windowDays: days, route: 'replay' }),
            cite('cost', o.usage.cost.totalUsd !== null ? fmtUsd(o.usage.cost.totalUsd) : null, {
              windowDays: days,
              route: 'overview',
              section: 'usage:cost',
            }),
            cite('ship-rate', o.outcomes.shipRate !== null ? fmtPct(o.outcomes.shipRate) : null, {
              windowDays: days,
              route: 'overview',
              section: 'outcomes',
            }),
            cite('live-sessions', `${running.length} running`, { route: 'overview' }),
          ],
          createdAt: nowIso,
        },
      };
    }
  }

  // Fallback to pure snapshot stub
  const base = answerFromSnapshot(request.message, grounding);
  const msg: ChatMessage = {
    id: `local-${Date.now().toString(36)}`,
    role: 'assistant',
    content: base.content,
    ...(base.citations.length > 0 ? { citations: base.citations } : {}),
    createdAt: nowIso,
  };
  return {
    conversationId,
    mode: 'deterministic',
    groundedSources: o ? [`/overview?days=${o.rangeDays}`] : [],
    suggestedFollowUps: ['Give me a 7d recap', 'What did I spend this week?', 'What is running right now?'],
    message: msg,
  };
}

export async function sendGroundedQuestion(
  request: ChatRequest,
  grounding: ChatGrounding,
): Promise<ChatResponse> {
  if (isDemoActive()) {
    return answerLocallyFromGrounding(request, grounding);
  }
  try {
    return await sendGroundedChat(request);
  } catch (err) {
    const status = (err as { status?: number })?.status;
    // Quota/kill-switch/context-ceiling refusals must surface honestly rather than masking.
    if (status === 402 || status === 413 || status === 503) {
      const detail =
        (err as { detail?: string; message?: string })?.detail ??
        (err as Error).message ??
        'Chat is unavailable right now.';
      return {
        conversationId: request.conversationId ?? `refused-${Date.now().toString(36)}`,
        mode: 'deterministic',
        message: {
          id: `refused-${Date.now().toString(36)}`,
          role: 'assistant',
          content: detail,
          createdAt: new Date().toISOString(),
        },
      };
    }
    // Older backend or transient disconnect: answer honestly from local in-memory snapshot.
    const fallback = answerLocallyFromGrounding(request, grounding);
    return {
      ...fallback,
      fallbackNote: 'Answered from your loaded dashboard snapshot.',
    };
  }
}

export function contextAwareSuggestions(
  route: string,
  options: { projectName?: string | null; hasActiveSession?: boolean; isLocalPlane?: boolean } = {},
): string[] {
  const { projectName, hasActiveSession, isLocalPlane } = options;
  switch (route) {
    case 'project':
      return projectName
        ? [
            `Summarize ${projectName} over 30d`,
            `How much did ${projectName} spend this week?`,
            'What is running right now?',
            'Compare my top projects',
          ]
        : [
            'Give me a 7d recap',
            'Which projects drove spend?',
            'What is running right now?',
            'Which models cost the most?',
          ];
    case 'replay':
      return [
        hasActiveSession ? 'Summarize this run and check verification' : 'Summarize my latest run',
        'Am I getting stuck in retry loops?',
        'What is my ship rate this week?',
        'What is running right now?',
      ];
    case 'agents':
      return [
        'Compare my agents this month',
        'Which models cost the most?',
        'What is my context cache reuse?',
        ...(isLocalPlane ? ['How much quota headroom do my accounts have?'] : ['What did I spend this week?']),
      ];
    case 'compare':
      return [
        'Compare this week vs last week',
        'Which projects drove spend?',
        'How is my line survival trending?',
        'Compare my agents',
      ];
    case 'model':
      return [
        'When do my sessions ship best?',
        'How is my line survival over 30d?',
        'Compare this month vs last month',
        'Which projects take most of my sessions?',
      ];
    case 'footprint':
      return [
        'How much disk space can I reclaim?',
        'Is my machine ready for another session?',
        'How heavy was my machine load this week?',
        'Are there any recurring leaks?',
      ];
    case 'settings':
      return [
        ...(isLocalPlane ? ['How much quota headroom do my accounts have?'] : []),
        'Did any watch alerts fire recently?',
        'What are my current alert thresholds?',
        'What did I spend today?',
      ];
    default:
      return [
        'Give me a 7d recap',
        'What did I spend this week?',
        'Is anything running right now?',
        ...(isLocalPlane
          ? ['How much quota headroom do my accounts have?']
          : ['How often do my sessions ship?']),
      ];
  }
}
