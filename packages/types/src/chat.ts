/**
 * chat.ts — publish-safe contracts for the grounded stat chat.
 *
 * Chat answers questions about the user's OWN Seorak record (stats, sessions,
 * outcomes, replay, interventions). It is deliberately NOT a general chatbot:
 * every answer is grounded in the same OPEN read endpoints the dashboards poll
 * (/overview, /live, /sessions, /interventions), and a number the record cannot
 * support is never fabricated — a missing measurement is an explicit null
 * citation, which surfaces render as "--" or plain "not measured yet" copy.
 *
 * These shapes are the SHARED seam between every chat surface (web glass panel,
 * terminal free-text input, mobile later) and whatever backend answers them
 * (today a local stub over the polling snapshot; later a worker POST /chat
 * orchestrating the same GET reads). Message/citation/request/response only —
 * no orchestration logic, no LLM configuration, no secrets (collector boundary:
 * this module travels with `@seorak/types`).
 */

import type { IsoTimestamp, SessionId } from "./events.ts";

/** The surface a chat turn originates from (carried for per-surface tuning
 *  server-side; never changes the grounding rules). */
export type ChatSurface = "web" | "terminal" | "mobile";

export type ChatRole = "user" | "assistant" | "system";

/** The aggregate windows chat can ground against — 1d (today / trailing 24h)
 *  plus the 7/30/90 dashboard windows (`GET /overview?days=`). */
export type ChatWindowDays = 1 | 7 | 30 | 90;

/** Which tier produced a grounded chat answer. */
export type ChatGroundingMode = "deterministic" | "local-model" | "byok" | "hosted";

/** Dashboard routes a citation chip can navigate to directly. */
export type ChatCitationRoute =
  | "overview"
  | "project"
  | "replay"
  | "agents"
  | "compare"
  | "model"
  | "footprint"
  | "settings";

/**
 * StatCitation — one stat an answer is grounded in. `signalId` keys into
 * `SEORAK_SIGNALS` (the cross-surface catalog in widgets.ts) so a surface can
 * link the citation to its own rendering of that stat (the web maps it to a
 * widget drill route; the terminal to a board stat). `value` is the FORMATTED
 * display string; `null` is the honest unknown — the record has no measurement
 * yet — and must render as an explicit empty ("--"), never a zero-fill.
 */
export interface StatCitation {
  /** SEORAK_SIGNALS id (e.g. "cost", "ship-rate", "live-sessions"). */
  signalId: string;
  /** Human stat name, matching the catalog `name`. */
  label: string;
  /** Formatted display value; null = honest unknown, render "--". */
  value: string | null;
  /** The aggregate window the value covers, when window-scoped. */
  windowDays?: ChatWindowDays;
  /** Set when the citation is about one session (drill anchor). */
  sessionId?: SessionId;
  /** Optional machine-salted repo id when the citation anchors one project. */
  repoId?: string;
  /** Optional dashboard view to drill into directly. */
  route?: ChatCitationRoute;
  /** Optional section/tab/detail anchor within `route` (e.g. "models", "accounts", "cost"). */
  section?: string;
  /** Optional secondary repoId when linking to a repo-vs-repo Compare view. */
  compareRepoId?: string;
}

export interface ChatMessage {
  id: string;
  role: ChatRole;
  content: string;
  /** The stats this message is grounded in. An assistant message with no
   *  citations made no numeric claim. */
  citations?: StatCitation[];
  createdAt: IsoTimestamp;
}

/** Compact prior turn sent by a client for multi-turn follow-up resolution. */
export interface ChatHistoryTurn {
  role: "user" | "assistant";
  content: string;
}

/** Per-request grounding context a surface sends alongside the question. */
export interface ChatContext {
  /** The window the surface is currently showing (the dashboard range pills);
   *  the default window for window-scoped answers. */
  rangeDays?: ChatWindowDays;
  surface: ChatSurface;
  /** Surface-local route/screen for context (e.g. "overview"), never a path
   *  from the user's machine. */
  route?: string;
  /** Optional active repoId when asking from a project, replay, or scoped model screen. */
  repoId?: string;
  /** Optional active sessionId when asking from a single session replay. */
  sessionId?: SessionId;
  /** The IANA time zone that "today" and "yesterday" mean. Without one the local chat takes
   *  UTC days, and the hosted chat answers for the last seven days and says so. */
  timeZone?: string;
}

export interface ChatRequest {
  message: string;
  /** Continue an existing thread; omitted on the first turn. */
  conversationId?: string;
  context?: ChatContext;
  /** Optional bounded recent turns for multi-turn context resolution. */
  history?: ChatHistoryTurn[];
}

export interface ChatResponse {
  message: ChatMessage;
  conversationId: string;
  /** Synthesis tier that answered this turn. */
  mode?: ChatGroundingMode;
  /** Context-aware follow-up questions grounded in the current answer. */
  suggestedFollowUps?: string[];
  /** Content-free Seorak read surfaces consulted for this turn (e.g. "/overview"). */
  groundedSources?: string[];
  /** Present when optional model synthesis failed and degraded transparently to Layer A. */
  fallbackNote?: string;
}

/** Optional local loopback synthesis provider configuration (stored mode 0600 on disk). */
export type LocalChatProviderKind =
  | "deterministic"
  | "ollama"
  | "openai-compatible"
  | "openai"
  | "anthropic";

/** Public non-secret view returned by `GET /chat/config` on the loopback plane. */
export interface LocalChatConfigView {
  provider: LocalChatProviderKind;
  /** Base URL for local Ollama or OpenAI-compatible servers. */
  endpoint: string | null;
  model: string | null;
  /** Whether a local BYOK key is stored on disk; the secret is never returned. */
  hasApiKey: boolean;
  /** Masked tail hint (e.g. "...4a9f") for visual confirmation. */
  keyHint: string | null;
}

/** Patch body accepted by `PUT /chat/config` on the loopback plane. */
export interface LocalChatConfigPatch {
  provider?: LocalChatProviderKind;
  endpoint?: string | null;
  model?: string | null;
  /** Non-empty string sets a key, null clears it, undefined leaves it unchanged. */
  apiKey?: string | null;
}
