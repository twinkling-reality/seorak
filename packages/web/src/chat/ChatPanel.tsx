/**
 * ChatPanel — the right-anchored liquid-glass chat layer for Ask ⌘K.
 *
 * Includes:
 *   - Grounding mode badge (`Local Stats` / `Local Model` / `BYOK` / `Hosted`)
 *   - Thread reset (`New`) when conversation turns exist
 *   - Loopback-only Local/BYOK Model settings popover (`GET/PUT /chat/config`)
 *     stored mode 0600 on disk and never uploaded
 *   - Context-aware empty suggestions + clickable follow-ups + universal drill chips
 */

import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import type {
  ChatGroundingMode,
  LocalChatConfigView,
  LocalChatProviderKind,
} from '@seorak/types';
import { fetchLocalChatConfig, updateLocalChatConfig } from '../lib/api.js';
import { currentDataPlane } from '../lib/dataPlane.js';
import { isDemoActive } from '../lib/demoMode.js';
import { useChat, type ChatContextValue } from './ChatProvider.js';
import ChatMessages from './ChatMessages.js';
import ChatInput from './ChatInput.js';
import styles from './ChatPanel.module.css';
import glass from '../components/surface/glass.module.css';

const FOCUSABLE = 'button, [href], input, textarea, select, [tabindex]:not([tabindex="-1"])';

const MODE_LABELS: Record<ChatGroundingMode, string> = {
  deterministic: 'Local Stats',
  'local-model': 'Local Model',
  byok: 'BYOK Model',
  hosted: 'Hosted Model',
};

const PROVIDER_OPTIONS: Array<{ value: LocalChatProviderKind; label: string }> = [
  { value: 'deterministic', label: 'Deterministic (Zero Cost)' },
  { value: 'ollama', label: 'Ollama (Local)' },
  { value: 'openai-compatible', label: 'OpenAI-Compatible (Local)' },
  { value: 'openai', label: 'OpenAI (Local Key)' },
  { value: 'anthropic', label: 'Anthropic (Local Key)' },
];

function LocalChatSettingsDrawer({
  config,
  onSaved,
  onClose,
}: {
  config: LocalChatConfigView;
  onSaved: (next: LocalChatConfigView) => void;
  onClose: () => void;
}) {
  const [provider, setProvider] = useState<LocalChatProviderKind>(config.provider);
  const [endpoint, setEndpoint] = useState(config.endpoint ?? '');
  const [model, setModel] = useState(config.model ?? '');
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needsEndpoint = provider === 'ollama' || provider === 'openai-compatible';
  const needsKey = provider === 'openai' || provider === 'anthropic' || provider === 'openai-compatible';

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const updated = await updateLocalChatConfig({
        provider,
        endpoint: needsEndpoint ? (endpoint.trim() || null) : null,
        model: provider === 'deterministic' ? null : (model.trim() || null),
        ...(apiKey.trim().length > 0 ? { apiKey: apiKey.trim() } : {}),
      });
      onSaved(updated);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save model settings.');
    } finally {
      setSaving(false);
    }
  }

  async function handleClearKey() {
    setSaving(true);
    setError(null);
    try {
      const updated = await updateLocalChatConfig({ apiKey: null });
      setApiKey('');
      onSaved(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not clear key.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className={clsx(styles.configCard, glass.rim)} onSubmit={handleSubmit}>
      <div className={styles.configHeader}>
        <span className={styles.configTitle}>Synthesis Mode</span>
        <span className={styles.configScope}>Stored locally only</span>
      </div>
      <label className={styles.configField}>
        <span className={styles.configLabel}>Provider</span>
        <select
          className={styles.configSelect}
          value={provider}
          disabled={saving}
          onChange={(e) => {
            const next = e.target.value as LocalChatProviderKind;
            setProvider(next);
            if (next === 'ollama' && !endpoint) setEndpoint('http://127.0.0.1:11434');
            if (next === 'openai-compatible' && !endpoint) setEndpoint('http://127.0.0.1:11434/v1');
          }}
        >
          {PROVIDER_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </label>

      {needsEndpoint ? (
        <label className={styles.configField}>
          <span className={styles.configLabel}>Endpoint</span>
          <input
            type="url"
            className={styles.configInput}
            placeholder="http://127.0.0.1:11434"
            value={endpoint}
            disabled={saving}
            onChange={(e) => setEndpoint(e.target.value)}
          />
        </label>
      ) : null}

      {provider !== 'deterministic' ? (
        <label className={styles.configField}>
          <span className={styles.configLabel}>Model</span>
          <input
            type="text"
            className={styles.configInput}
            placeholder={
              provider === 'anthropic'
                ? 'claude-haiku-4-5-20251001'
                : provider === 'openai'
                  ? 'gpt-6-luna'
                  : 'llama3.2'
            }
            value={model}
            disabled={saving}
            onChange={(e) => setModel(e.target.value)}
          />
        </label>
      ) : null}

      {needsKey ? (
        <label className={styles.configField}>
          <span className={styles.configLabel}>
            API Key {config.hasApiKey && config.keyHint ? `(saved ${config.keyHint})` : ''}
          </span>
          <input
            type="password"
            className={styles.configInput}
            placeholder={config.hasApiKey ? 'Leave blank to keep saved key' : 'Paste key (stored locally)'}
            value={apiKey}
            disabled={saving}
            autoComplete="off"
            onChange={(e) => setApiKey(e.target.value)}
          />
        </label>
      ) : null}

      {error ? <p className={styles.configError}>{error}</p> : null}

      <div className={styles.configActions}>
        {config.hasApiKey ? (
          <button
            type="button"
            className={styles.configGhostBtn}
            disabled={saving}
            onClick={handleClearKey}
          >
            Clear Key
          </button>
        ) : null}
        <button
          type="button"
          className={styles.configGhostBtn}
          disabled={saving}
          onClick={onClose}
        >
          Cancel
        </button>
        <button type="submit" className={styles.configSaveBtn} disabled={saving}>
          {saving ? 'Saving...' : 'Save'}
        </button>
      </div>
    </form>
  );
}

function ChatPanelInner({ chat }: { chat: ChatContextValue }) {
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [configOpen, setConfigOpen] = useState(false);
  const [localConfig, setLocalConfig] = useState<LocalChatConfigView | null>(null);
  const isLocalPlane =
    !isDemoActive() && currentDataPlane()?.descriptor.authority === 'local';

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => previous?.focus();
  }, []);

  useEffect(() => {
    if (!isLocalPlane) return;
    const ctrl = new AbortController();
    fetchLocalChatConfig({ signal: ctrl.signal })
      .then((cfg) => {
        if (cfg) setLocalConfig(cfg);
      })
      .catch(() => {
        // Loopback config optional; stay deterministic if unavailable.
      });
    return () => ctrl.abort();
  }, [isLocalPlane]);

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (configOpen) {
        setConfigOpen(false);
        return;
      }
      chat.closeChat();
      return;
    }
    if (e.key !== 'Tab') return;
    const panel = panelRef.current;
    if (!panel) return;
    const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (el) => !el.hasAttribute('disabled'),
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const displayMode: ChatGroundingMode =
    localConfig && localConfig.provider !== 'deterministic' && chat.messages.length === 0
      ? localConfig.provider === 'openai' || localConfig.provider === 'anthropic'
        ? 'byok'
        : 'local-model'
      : chat.mode;

  return (
    <>
      <div className={styles.scrim} aria-hidden="true" onClick={chat.closeChat} />
      <div
        ref={panelRef}
        className={styles.root}
        role="dialog"
        aria-modal="true"
        aria-label="Ask Seorak about your stats"
        onKeyDown={handleKeyDown}
      >
        <div className={clsx(styles.glass, glass.sheet)} aria-hidden="true" />
        <div className={styles.column}>
          <div className={styles.header}>
            <span className={styles.modeBadge}>{MODE_LABELS[displayMode]}</span>
            <div className={styles.headerActions}>
              {isLocalPlane && localConfig ? (
                <button
                  type="button"
                  className={clsx(
                    styles.headerBtn,
                    configOpen && styles.headerBtnActive,
                    glass.rim,
                  )}
                  onClick={() => setConfigOpen((v) => !v)}
                  aria-expanded={configOpen}
                  aria-label="Configure synthesis model"
                >
                  Model
                </button>
              ) : null}
              {chat.messages.length > 0 ? (
                <button
                  type="button"
                  className={clsx(styles.headerBtn, glass.rim)}
                  onClick={chat.resetThread}
                  aria-label="Start new thread"
                >
                  New
                </button>
              ) : null}
              <button
                type="button"
                className={clsx(styles.close, glass.rim)}
                onClick={chat.closeChat}
                aria-label="Close chat"
              >
                <svg
                  viewBox="0 0 12 12"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                >
                  <path d="M2.5 2.5 L9.5 9.5 M9.5 2.5 L2.5 9.5" />
                </svg>
              </button>
            </div>
          </div>

          {configOpen && localConfig ? (
            <LocalChatSettingsDrawer
              config={localConfig}
              onSaved={(next) => setLocalConfig(next)}
              onClose={() => setConfigOpen(false)}
            />
          ) : null}

          <ChatMessages
            messages={chat.messages}
            pending={chat.pending}
            suggestedFollowUps={chat.suggestedFollowUps}
            fallbackNote={chat.fallbackNote}
            isLocalPlane={isLocalPlane}
            onAsk={chat.send}
            onNavigate={chat.closeChat}
          />
          <ChatInput onSend={chat.send} pending={chat.pending} inputRef={inputRef} />
        </div>
      </div>
    </>
  );
}

export default function ChatPanel() {
  const chat = useChat();
  if (!chat || !chat.open) return null;
  return createPortal(<ChatPanelInner chat={chat} />, document.body);
}
