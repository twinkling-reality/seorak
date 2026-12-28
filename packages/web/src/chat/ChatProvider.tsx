/**
 * ChatProvider — conversation state, sessionStorage persistence, and lazy-loaded
 * two-tier grounded chat orchestration for Ask ⌘K.
 *
 * The grounded engine (`groundedEngine.ts`) is dynamically imported on first
 * send so the main dashboard entry chunk stays strictly below its byte ceiling.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  ChatGroundingMode,
  ChatHistoryTurn,
  ChatMessage,
  ChatRequest,
  ChatWindowDays,
} from '@seorak/types';
import { pollingActions } from '../lib/stores/polling.js';
import { parseLocation } from '../lib/router.js';

const STORAGE_KEY = 'seorak.chat.thread.v1';
const MAX_PERSISTED_MESSAGES = 40;

interface PersistedThread {
  conversationId?: string;
  messages: ChatMessage[];
  mode?: ChatGroundingMode;
  suggestedFollowUps?: string[];
}

export interface ChatContextValue {
  open: boolean;
  openChat: () => void;
  closeChat: () => void;
  toggleChat: () => void;
  messages: ChatMessage[];
  pending: boolean;
  mode: ChatGroundingMode;
  suggestedFollowUps: string[];
  fallbackNote: string | null;
  send: (text: string) => void;
  resetThread: () => void;
}

const ChatContext = createContext<ChatContextValue | null>(null);

export function useChat(): ChatContextValue | null {
  return useContext(ChatContext);
}

function currentRangeDays(): ChatWindowDays | undefined {
  const days = pollingActions.getState().overviewData?.rangeDays;
  return days === 7 || days === 30 || days === 90 ? days : undefined;
}

function activeSessionContext(): { route: string; repoId?: string; sessionId?: string } {
  const loc = parseLocation();
  const params = new URLSearchParams(window.location.search);
  const repoId =
    loc.projectId ??
    params.get('repoId') ??
    params.get('scope') ??
    params.get('projects') ??
    undefined;
  const sessionId = params.get('sessions') ?? params.get('session') ?? undefined;
  return {
    route: loc.view,
    ...(repoId ? { repoId } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

function loadPersistedThread(): PersistedThread | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedThread;
    if (!Array.isArray(parsed.messages)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function savePersistedThread(thread: PersistedThread): void {
  try {
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ...thread,
        messages: thread.messages.slice(-MAX_PERSISTED_MESSAGES),
      }),
    );
  } catch {
    // Storage quota or private browsing — continue in memory.
  }
}

export function ChatProvider({ children }: { children: ReactNode }) {
  const initial = useRef<PersistedThread | null>(null);
  if (initial.current === null && typeof window !== 'undefined') {
    initial.current = loadPersistedThread() ?? { messages: [] };
  }

  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>(() => initial.current?.messages ?? []);
  const [pending, setPending] = useState(false);
  const [mode, setMode] = useState<ChatGroundingMode>(
    () => initial.current?.mode ?? 'deterministic',
  );
  const [suggestedFollowUps, setSuggestedFollowUps] = useState<string[]>(
    () => initial.current?.suggestedFollowUps ?? [],
  );
  const [fallbackNote, setFallbackNote] = useState<string | null>(null);
  const conversationIdRef = useRef<string | undefined>(initial.current?.conversationId);
  const messagesRef = useRef<ChatMessage[]>(messages);
  const seqRef = useRef(0);

  useEffect(() => {
    messagesRef.current = messages;
    savePersistedThread({
      conversationId: conversationIdRef.current,
      messages,
      mode,
      suggestedFollowUps,
    });
  }, [messages, mode, suggestedFollowUps]);

  const openChat = useCallback(() => setOpen(true), []);
  const closeChat = useCallback(() => setOpen(false), []);
  const toggleChat = useCallback(() => setOpen((p) => !p), []);

  const resetThread = useCallback(() => {
    conversationIdRef.current = undefined;
    setMessages([]);
    setSuggestedFollowUps([]);
    setFallbackNote(null);
    try {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }, []);

  const send = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const priorHistory: ChatHistoryTurn[] = messagesRef.current
      .filter((m): m is ChatMessage & { role: 'user' | 'assistant' } => m.role === 'user' || m.role === 'assistant')
      .slice(-8)
      .map((m) => ({ role: m.role, content: m.content }));

    const userMessage: ChatMessage = {
      id: `user-${++seqRef.current}-${Date.now().toString(36)}`,
      role: 'user',
      content: trimmed,
      createdAt: new Date().toISOString(),
    };
    setMessages((m) => [...m, userMessage]);
    setPending(true);
    setFallbackNote(null);

    const active = activeSessionContext();
    const request: ChatRequest = {
      message: trimmed,
      ...(conversationIdRef.current ? { conversationId: conversationIdRef.current } : {}),
      ...(priorHistory.length > 0 ? { history: priorHistory } : {}),
      context: {
        surface: 'web',
        rangeDays: currentRangeDays(),
        route: active.route,
        ...(active.repoId ? { repoId: active.repoId } : {}),
        ...(active.sessionId ? { sessionId: active.sessionId } : {}),
      },
    };

    const s = pollingActions.getState();
    const grounding = {
      overview: s.overviewData,
      liveSessions: s.liveSessions,
      interventions: s.interventions,
    };

    import('./groundedEngine.js')
      .then(({ sendGroundedQuestion }) => sendGroundedQuestion(request, grounding))
      .then(
        (response) => {
          conversationIdRef.current = response.conversationId;
          setMessages((m) => [...m, response.message]);
          if (response.mode) setMode(response.mode);
          setSuggestedFollowUps(response.suggestedFollowUps ?? []);
          setFallbackNote(response.fallbackNote ?? null);
          setPending(false);
        },
        () => {
          setMessages((m) => [
            ...m,
            {
              id: `error-${++seqRef.current}`,
              role: 'assistant',
              content: 'Something went wrong answering that. Ask again in a moment.',
              createdAt: new Date().toISOString(),
            },
          ]);
          setPending(false);
        },
      );
  }, []);

  // Cmd/Ctrl+K toggles chat from anywhere in the dashboard.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      if (e.key !== 'k' && e.key !== 'K') return;
      e.preventDefault();
      setOpen((p) => !p);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  return (
    <ChatContext.Provider
      value={{
        open,
        openChat,
        closeChat,
        toggleChat,
        messages,
        pending,
        mode,
        suggestedFollowUps,
        fallbackNote,
        send,
        resetThread,
      }}
    >
      {children}
    </ChatContext.Provider>
  );
}
