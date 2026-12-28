// First-party loopback-only client for `/accounts*`:
//   - GET    /accounts
//   - POST   /accounts/discover
//   - POST   /accounts
//   - POST   /accounts/refresh
//   - PATCH  /accounts/:accountRef
//   - DELETE /accounts/:accountRef
//
// Returns honest discriminated states matching `loopbackReads.ts` and
// `footprintClient.ts`, with automatic CSRF refresh on 403 and lazy-loaded
// multi-account demo data in demo mode.

import {
  seorakRoutes,
  type AccountProfileAgent,
  type LocalAccountDiscoveryResult,
  type LocalAccountsSnapshot,
} from '@seorak/types';
import { API_BASE } from './apiBase.js';
import { restoreSession } from './api.js';
import { currentPlaneServes } from './dataPlane.js';
import { isDemoActive } from './demoMode.js';
import type { LoopbackReadResult } from './loopbackReads.js';
import { cachedRequest, invalidateCache } from './requestCache.js';
import { authHeader, controlAuthHeader, readCsrfToken, writeCsrfToken } from './token.js';

export interface ConnectAccountInput {
  agent: AccountProfileAgent;
  configDir: string;
  label?: string;
  quotaPollingEnabled?: boolean;
  monthlyCostUsd?: number | null;
  installHooks?: boolean;
}

export interface UpdateAccountPatch {
  label?: string;
  quotaPollingEnabled?: boolean;
  monthlyCostUsd?: number | null;
  repairHooks?: boolean;
}

export type AccountsMutationResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; status?: number };

async function loadDemoModule() {
  return import('./accountsDemoData.js');
}

async function ensureCsrfToken(forceRefresh: boolean): Promise<string | null> {
  if (!forceRefresh) {
    const stored = readCsrfToken();
    if (stored) return stored;
  }
  try {
    const session = await restoreSession();
    if (!session) return null;
    writeCsrfToken(session.csrfToken);
    return session.csrfToken;
  } catch {
    return null;
  }
}

async function sendMutating<T>(
  method: 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<AccountsMutationResult<T>> {
  const attempt = async (csrf: string) => {
    const headers: Record<string, string> = {
      ...controlAuthHeader(),
      'x-seorak-csrf': csrf,
      ...(method !== 'DELETE' ? { 'content-type': 'application/json' } : {}),
    };
    return fetch(`${API_BASE}${path}`, {
      method,
      cache: 'no-store',
      headers,
      ...(method !== 'DELETE' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
  };

  const firstCsrf = await ensureCsrfToken(false);
  if (!firstCsrf) {
    return { ok: false, error: 'Session verification unavailable. Reload and try again.' };
  }

  let res: Response;
  try {
    res = await attempt(firstCsrf);
    if (res.status === 403) {
      const refreshed = await ensureCsrfToken(true);
      if (refreshed && refreshed !== firstCsrf) {
        res = await attempt(refreshed);
      }
    }
  } catch {
    return { ok: false, error: 'Could not reach local collector.' };
  }

  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!res.ok) {
    const message =
      json && typeof json === 'object' && typeof (json as { error?: unknown }).error === 'string'
        ? (json as { error: string }).error
        : `Request failed (${res.status})`;
    return { ok: false, error: message, status: res.status };
  }
  invalidateCache('accounts:');
  return { ok: true, data: json as T };
}

export async function fetchLocalAccounts(
  signal?: AbortSignal,
): Promise<LoopbackReadResult<LocalAccountsSnapshot>> {
  if (isDemoActive()) {
    const { buildDemoAccountsSnapshot } = await loadDemoModule();
    return { status: 'ready', data: buildDemoAccountsSnapshot() };
  }
  if (!currentPlaneServes('accounts')) {
    return { status: 'unavailable' };
  }
  try {
    return await cachedRequest<LoopbackReadResult<LocalAccountsSnapshot>>(
      'accounts:snapshot',
      async () => {
        const res = await fetch(`${API_BASE}${seorakRoutes.accounts()}`, {
          cache: 'no-store',
          headers: authHeader(),
        });
        if (res.status === 404 || res.status === 501) {
          return { status: 'unavailable' };
        }
        if (!res.ok) {
          return { status: 'error', message: `Accounts read failed (${res.status})` };
        }
        const body = (await res.json()) as LocalAccountsSnapshot;
        if (!body || typeof body !== 'object' || !Array.isArray(body.accounts)) {
          return { status: 'error', message: 'Malformed accounts response' };
        }
        return { status: 'ready', data: body };
      },
      {
        ttlMs: 8_000,
        signal,
        shouldCache: (v) =>
          typeof v === 'object' && v !== null && (v as { status?: string }).status === 'ready',
      },
    );
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { status: 'unavailable' };
    }
    if (err instanceof Error && err.name === 'AbortError') {
      return { status: 'unavailable' };
    }
    return { status: 'error', message: 'Could not reach accounts endpoint' };
  }
}

export async function discoverLocalAccountsApi(): Promise<
  AccountsMutationResult<LocalAccountDiscoveryResult>
> {
  if (isDemoActive()) {
    const { buildDemoDiscovery } = await loadDemoModule();
    return { ok: true, data: buildDemoDiscovery() };
  }
  return sendMutating<LocalAccountDiscoveryResult>('POST', seorakRoutes.accountsDiscover(), {});
}

export async function connectAccountProfile(
  input: ConnectAccountInput,
): Promise<AccountsMutationResult<{ snapshot: LocalAccountsSnapshot }>> {
  if (isDemoActive()) {
    const { buildDemoAccountsSnapshot } = await loadDemoModule();
    return { ok: true, data: { snapshot: buildDemoAccountsSnapshot() } };
  }
  return sendMutating<{ snapshot: LocalAccountsSnapshot }>(
    'POST',
    seorakRoutes.accounts(),
    input,
  );
}

export async function connectAccountProfilesBatch(
  profiles: ConnectAccountInput[],
): Promise<
  AccountsMutationResult<{
    connected: Array<{ accountRef: string; label: string; agent: AccountProfileAgent }>;
    errors: Array<{ configDir: string; error: string }>;
    snapshot: LocalAccountsSnapshot;
  }>
> {
  if (isDemoActive()) {
    const { buildDemoAccountsSnapshot } = await loadDemoModule();
    return {
      ok: true,
      data: {
        connected: [],
        errors: [],
        snapshot: buildDemoAccountsSnapshot(),
      },
    };
  }
  return sendMutating('POST', seorakRoutes.accounts(), { profiles });
}

export async function connectAllDiscoveredAccountsApi(options: {
  quotaPollingEnabled?: boolean;
  repairHooks?: boolean;
  agents?: AccountProfileAgent[];
} = {}): Promise<
  AccountsMutationResult<{
    connected: Array<{ accountRef: string; label: string; agent: AccountProfileAgent }>;
    repaired: Array<{ accountRef: string; label: string; agent: AccountProfileAgent }>;
    errors: Array<{ agent: AccountProfileAgent; configDir: string; error: string }>;
    discovered: LocalAccountDiscoveryResult;
    snapshot: LocalAccountsSnapshot;
  }>
> {
  if (isDemoActive()) {
    const { buildDemoAccountsSnapshot, buildDemoDiscovery } = await loadDemoModule();
    return {
      ok: true,
      data: {
        connected: [],
        repaired: [],
        errors: [],
        discovered: buildDemoDiscovery(),
        snapshot: buildDemoAccountsSnapshot(),
      },
    };
  }
  return sendMutating('POST', seorakRoutes.accounts(), {
    connectAll: true,
    quotaPollingEnabled: options.quotaPollingEnabled === true,
    repairHooks: options.repairHooks !== false,
    ...(options.agents && options.agents.length > 0 ? { agents: options.agents } : {}),
  });
}

export async function updateAccountProfileApi(
  accountRef: string,
  patch: UpdateAccountPatch,
): Promise<AccountsMutationResult<{ snapshot: LocalAccountsSnapshot }>> {
  if (isDemoActive()) {
    const { buildDemoAccountsSnapshot } = await loadDemoModule();
    return { ok: true, data: { snapshot: buildDemoAccountsSnapshot() } };
  }
  return sendMutating<{ snapshot: LocalAccountsSnapshot }>(
    'PATCH',
    seorakRoutes.account(accountRef),
    patch,
  );
}

export async function disconnectAccountProfile(
  accountRef: string,
  stripHooks = false,
): Promise<AccountsMutationResult<{ snapshot: LocalAccountsSnapshot }>> {
  if (isDemoActive()) {
    const { buildDemoAccountsSnapshot } = await loadDemoModule();
    return { ok: true, data: { snapshot: buildDemoAccountsSnapshot() } };
  }
  const suffix = stripHooks ? '?stripHooks=1' : '';
  return sendMutating<{ snapshot: LocalAccountsSnapshot }>(
    'DELETE',
    `${seorakRoutes.account(accountRef)}${suffix}`,
  );
}

export async function refreshAccountQuotasApi(
  accountRef?: string,
): Promise<AccountsMutationResult<{ snapshot: LocalAccountsSnapshot }>> {
  if (isDemoActive()) {
    const { buildDemoAccountsSnapshot } = await loadDemoModule();
    return { ok: true, data: { snapshot: buildDemoAccountsSnapshot() } };
  }
  return sendMutating<{ snapshot: LocalAccountsSnapshot }>(
    'POST',
    seorakRoutes.accountsRefresh(),
    accountRef ? { accountRef } : {},
  );
}
