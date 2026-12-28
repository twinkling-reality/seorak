import {
  resolveCapabilities,
  resolveToolMonogram,
  type AgentId,
  type ResolvedSessionCapabilities,
  type SessionCapabilities,
} from '@seorak/types';
import { getToolMeta } from './toolMeta.js';
import { formatCost, formatTokens } from './voice/index.js';

export interface AgentDisplayMeta {
  id: string;
  label: string;
  shortLabel: string;
  monogram: string;
  /** Hex color for static contexts (light calibrated). */
  color: string;
  /** Theme-reactive CSS variable (light + dark calibrated per DESIGN.md). */
  colorVar: string;
  capabilities: ResolvedSessionCapabilities;
}

interface CanonicalAgentOverride {
  id: AgentId;
  label: string;
  shortLabel: string;
  monogram: string;
  color: string;
  colorVar: string;
}

/**
 * First-class v2 multi-model display table matching DESIGN.md's persistent
 * 6-agent hue palette. Unknown stays neutral ink and is never promoted to an
 * accent hue.
 */
const V2_AGENT_OVERRIDES: Record<string, CanonicalAgentOverride> = {
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    shortLabel: 'Claude',
    monogram: 'CC',
    color: '#e07a47',
    colorVar: 'var(--agent-claude)',
  },
  claude: {
    id: 'claude-code',
    label: 'Claude Code',
    shortLabel: 'Claude',
    monogram: 'CC',
    color: '#e07a47',
    colorVar: 'var(--agent-claude)',
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    shortLabel: 'Codex',
    monogram: 'CX',
    color: '#2da878',
    colorVar: 'var(--agent-codex)',
  },
  'codex-cli': {
    id: 'codex',
    label: 'Codex',
    shortLabel: 'Codex',
    monogram: 'CX',
    color: '#2da878',
    colorVar: 'var(--agent-codex)',
  },
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    shortLabel: 'Antigravity',
    monogram: 'AG',
    color: '#4f82f0',
    colorVar: 'var(--agent-antigravity)',
  },
  'gemini-cli': {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    shortLabel: 'Gemini CLI',
    monogram: 'GM',
    color: '#1ea6bf',
    colorVar: 'var(--agent-gemini)',
  },
  geminicli: {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    shortLabel: 'Gemini CLI',
    monogram: 'GM',
    color: '#1ea6bf',
    colorVar: 'var(--agent-gemini)',
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor',
    shortLabel: 'Cursor',
    monogram: 'CU',
    color: '#8c6cf0',
    colorVar: 'var(--agent-cursor)',
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    shortLabel: 'OpenCode',
    monogram: 'OC',
    color: '#d665a4',
    colorVar: 'var(--agent-opencode)',
  },
};

export function getAgentDisplay(
  agentId: string | null | undefined,
  declaredCapabilities?: SessionCapabilities,
): AgentDisplayMeta {
  const raw = String(agentId ?? '').trim();
  const key = raw.toLowerCase();
  const override = V2_AGENT_OVERRIDES[key];
  if (override) {
    return {
      id: override.id,
      label: override.label,
      shortLabel: override.shortLabel,
      monogram: resolveToolMonogram(override.id),
      color: override.color,
      colorVar: override.colorVar,
      capabilities: resolveCapabilities(override.id, declaredCapabilities),
    };
  }
  const meta = getToolMeta(raw || undefined);
  const isUnknown = !raw || key === 'unknown' || key === 'unattributed';
  return {
    id: raw || meta.id,
    label: isUnknown ? 'Unknown' : meta.label,
    shortLabel: isUnknown ? 'Unknown' : meta.label,
    monogram: resolveToolMonogram(raw || meta.label),
    color: isUnknown ? '#697082' : meta.color,
    colorVar: isUnknown ? 'var(--agent-unknown)' : meta.color,
    capabilities: resolveCapabilities(raw || meta.id, declaredCapabilities),
  };
}

export function formatAgentLabel(agentId: string | null | undefined): string {
  return getAgentDisplay(agentId).label;
}

export interface HonestAgentMetric {
  text: string;
  empty: boolean;
  reason: 'measured' | 'no-capability' | 'unpriced';
}

/**
 * Capability-honest cost formatter. Never prints "$0.00" when `costUsd` is null
 * or when the agent structurally cannot report cost (`capabilities.cost === "none"`,
 * such as Cursor).
 */
export function formatHonestAgentCost(
  costUsd: number | null | undefined,
  agentId?: string | null,
  declaredCapabilities?: Pick<SessionCapabilities, 'cost'> | null,
  decimals = 2,
): HonestAgentMetric {
  const costCap =
    declaredCapabilities?.cost ??
    (agentId ? resolveCapabilities(agentId).cost : 'estimated');
  if (costCap === 'none') {
    return { text: 'reports no cost', empty: true, reason: 'no-capability' };
  }
  if (costUsd == null || !Number.isFinite(costUsd)) {
    return { text: 'unpriced', empty: true, reason: 'unpriced' };
  }
  return { text: formatCost(costUsd, decimals), empty: false, reason: 'measured' };
}

/**
 * Capability-honest token formatter. Never prints "0" when the agent does not
 * report token counts (`capabilities.hasTokens === false`, such as Cursor).
 */
export function formatHonestAgentTokens(
  tokensTotal: number | null | undefined,
  agentId?: string | null,
  declaredCapabilities?: Pick<SessionCapabilities, 'hasTokens'> | null,
): HonestAgentMetric {
  const hasTokens =
    declaredCapabilities?.hasTokens ??
    (agentId ? resolveCapabilities(agentId).hasTokens : true);
  if (!hasTokens) {
    return { text: 'not reported', empty: true, reason: 'no-capability' };
  }
  if (tokensTotal == null || tokensTotal <= 0) {
    return { text: 'not reported', empty: true, reason: 'unpriced' };
  }
  return { text: formatTokens(tokensTotal), empty: false, reason: 'measured' };
}
