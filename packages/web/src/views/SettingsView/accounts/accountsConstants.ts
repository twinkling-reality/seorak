import type { AccountProfileAgent, DiscoveredAccountCandidate, LocalAccountsSnapshot } from '@seorak/types';

export interface AccountFeedback {
  text: string;
  isError: boolean;
}

export const AGENT_LABELS: Record<AccountProfileAgent, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  'gemini-cli': 'Gemini CLI',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
};

export const SOURCE_LABELS: Record<DiscoveredAccountCandidate['source'], string> = {
  'default-dir': 'Default folder',
  'sibling-dir': 'Sibling profile',
  'shell-rc': 'Shell alias or env',
  'codex-extra-dir': 'Extra Codex root',
};

export const DEFAULT_PATH_HINT: Record<AccountProfileAgent, string> = {
  'claude-code': '~/.claude-2',
  codex: '~/.codex-work',
  'gemini-cli': '~/.gemini-work',
  cursor: '~/.cursor',
  antigravity: '~/.gemini/antigravity',
  opencode: '~/.local/share/opencode',
};

export function formatHookStatus(
  account: LocalAccountsSnapshot['accounts'][number],
): string {
  if (account.hookStatus === 'bound') {
    return `${account.hooksBound}/${account.hooksExpected} hooks bound`;
  }
  if (account.hookStatus === 'partial') {
    return `${account.hooksBound}/${account.hooksExpected} hooks partial`;
  }
  if (account.hookStatus === 'missing') {
    return 'Hooks missing';
  }
  return 'Log-tailed';
}
