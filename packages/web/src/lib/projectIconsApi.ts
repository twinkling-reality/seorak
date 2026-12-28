// First-party loopback-only client for `/project-icons*` (Phase 3 Tier 1 repo icons).
//
// Probes the local collector ONCE per session when the dashboard is reading
// directly from the user's own loopback plane (never in demo mode, never on
// hosted or self-hosted remote planes). Caches available icon sources in memory
// so every `<ProjectSquircle>` across the app renders with zero flicker and
// zero wasted per-row requests for repos that have no icon on disk.

import { useSyncExternalStore } from 'react';
import { seorakRoutes } from '@seorak/types';
import { API_BASE } from './apiBase.js';
import { restoreSession } from './api.js';
import { currentDataPlane, entersWithoutSignIn } from './dataPlane.js';
import { isDemoActive } from './demoMode.js';
import { authHeader, controlAuthHeader, readCsrfToken, writeCsrfToken } from './token.js';

export type ProjectIconSource = 'custom' | 'repo';

export const MAX_PROJECT_ICON_UPLOAD_BYTES = 128 * 1024;

const ALLOWED_EXTENSION_TYPES: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

const ALLOWED_MIME_TYPES = new Set([
  'image/svg+xml',
  'image/png',
  'image/webp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

interface ProjectIconsSnapshot {
  loaded: boolean;
  available: Readonly<Record<string, ProjectIconSource>>;
  overrides: readonly string[];
  failed: ReadonlySet<string>;
  version: number;
}

const INITIAL_SNAPSHOT: ProjectIconsSnapshot = {
  loaded: false,
  available: {},
  overrides: [],
  failed: new Set<string>(),
  version: 1,
};

let snapshot: ProjectIconsSnapshot = INITIAL_SNAPSHOT;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ProjectIconsSnapshot {
  return snapshot;
}

/** True only when the dashboard is reading directly from the user's local loopback collector. */
export function isLocalProjectIconsSupported(): boolean {
  if (isDemoActive()) return false;
  return entersWithoutSignIn(currentDataPlane());
}

function ensureInventoryLoaded(): void {
  if (!isLocalProjectIconsSupported()) return;
  if (snapshot.loaded || inflight !== null) return;
  inflight = fetch(`${API_BASE}${seorakRoutes.projectIcons()}`, {
    cache: 'no-store',
    headers: authHeader(),
  })
    .then(async (res) => {
      if (!res.ok) {
        snapshot = { ...snapshot, loaded: true };
        emit();
        return;
      }
      const body = (await res.json()) as {
        available?: Record<string, ProjectIconSource>;
        overrides?: string[];
      };
      const available =
        body && typeof body.available === 'object' && body.available !== null
          ? { ...body.available }
          : {};
      const overrides = Array.isArray(body?.overrides)
        ? body.overrides.filter((id): id is string => typeof id === 'string')
        : [];
      snapshot = {
        ...snapshot,
        loaded: true,
        available,
        overrides,
        failed: new Set<string>(),
      };
      emit();
    })
    .catch(() => {
      snapshot = { ...snapshot, loaded: true };
      emit();
    })
    .finally(() => {
      inflight = null;
    });
}

export async function refreshProjectIconsInventory(): Promise<void> {
  if (!isLocalProjectIconsSupported()) return;
  snapshot = { ...snapshot, loaded: false };
  ensureInventoryLoaded();
  if (inflight) await inflight;
}

export function markProjectIconFailed(repoId: string): void {
  if (!repoId || snapshot.failed.has(repoId)) return;
  const nextFailed = new Set(snapshot.failed);
  nextFailed.add(repoId);
  snapshot = { ...snapshot, failed: nextFailed };
  emit();
}

/**
 * Returns the loopback image URL for `repoId` if a verified local icon exists
 * (custom override or repo disk icon), or `null` to render the Tier 2 monogram.
 */
export function useProjectIconUrl(repoId: string | null | undefined): string | null {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const supported = isLocalProjectIconsSupported();
  if (supported && !state.loaded && inflight === null) {
    ensureInventoryLoaded();
  }
  if (!supported || !repoId) return null;
  if (state.failed.has(repoId)) return null;
  const source = state.available[repoId];
  if (!source) return null;
  return `${API_BASE}${seorakRoutes.projectIcon(repoId)}?v=${state.version}`;
}

export function useProjectIconsInventory(): {
  supported: boolean;
  loaded: boolean;
  available: Readonly<Record<string, ProjectIconSource>>;
  overrides: readonly string[];
} {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const supported = isLocalProjectIconsSupported();
  if (supported && !state.loaded && inflight === null) {
    ensureInventoryLoaded();
  }
  return {
    supported,
    loaded: state.loaded,
    available: state.available,
    overrides: state.overrides,
  };
}

function inferIconContentType(file: File): string | null {
  const rawType = file.type.split(';', 1)[0]!.trim().toLowerCase();
  if (ALLOWED_MIME_TYPES.has(rawType)) {
    return rawType === 'image/vnd.microsoft.icon' ? 'image/x-icon' : rawType;
  }
  const lowerName = file.name.toLowerCase();
  for (const [ext, mime] of Object.entries(ALLOWED_EXTENSION_TYPES)) {
    if (lowerName.endsWith(ext)) return mime;
  }
  return null;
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

export async function uploadProjectIcon(
  repoId: string,
  file: File,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isLocalProjectIconsSupported()) {
    return { ok: false, error: 'Project icons are stored locally on loopback only.' };
  }
  if (file.size === 0) {
    return { ok: false, error: 'Selected icon file is empty.' };
  }
  if (file.size > MAX_PROJECT_ICON_UPLOAD_BYTES) {
    return { ok: false, error: 'Icons must be 128 KB or smaller.' };
  }
  const contentType = inferIconContentType(file);
  if (!contentType) {
    return { ok: false, error: 'Use a PNG, SVG, WebP, or ICO icon file.' };
  }

  const bytes = await file.arrayBuffer();
  const attempt = async (csrf: string) =>
    fetch(`${API_BASE}${seorakRoutes.projectIcon(repoId)}`, {
      method: 'PUT',
      cache: 'no-store',
      headers: {
        ...controlAuthHeader(),
        'x-seorak-csrf': csrf,
        'content-type': contentType,
      },
      body: bytes,
    });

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

  if (!res.ok) {
    let message = `Upload failed (${res.status})`;
    try {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body?.error === 'string') message = body.error;
    } catch {
      // keep fallback message
    }
    return { ok: false, error: message };
  }

  const nextAvailable: Record<string, ProjectIconSource> = {
    ...snapshot.available,
    [repoId]: 'custom',
  };
  const nextOverrides = snapshot.overrides.includes(repoId)
    ? snapshot.overrides
    : [...snapshot.overrides, repoId].sort();
  const nextFailed = new Set(snapshot.failed);
  nextFailed.delete(repoId);

  snapshot = {
    loaded: true,
    available: nextAvailable,
    overrides: nextOverrides,
    failed: nextFailed,
    version: snapshot.version + 1,
  };
  emit();
  return { ok: true };
}

export async function resetProjectIcon(
  repoId: string,
): Promise<{ ok: true; source: ProjectIconSource | null } | { ok: false; error: string }> {
  if (!isLocalProjectIconsSupported()) {
    return { ok: false, error: 'Project icons are stored locally on loopback only.' };
  }

  const attempt = async (csrf: string) =>
    fetch(`${API_BASE}${seorakRoutes.projectIcon(repoId)}`, {
      method: 'DELETE',
      cache: 'no-store',
      headers: {
        ...controlAuthHeader(),
        'x-seorak-csrf': csrf,
      },
    });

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

  if (!res.ok) {
    return { ok: false, error: `Reset failed (${res.status})` };
  }

  let nextSource: ProjectIconSource | null = null;
  try {
    const body = (await res.json()) as { source?: unknown };
    if (body?.source === 'repo' || body?.source === 'custom') {
      nextSource = body.source;
    }
  } catch {
    nextSource = null;
  }

  const nextAvailable: Record<string, ProjectIconSource> = { ...snapshot.available };
  if (nextSource) {
    nextAvailable[repoId] = nextSource;
  } else {
    delete nextAvailable[repoId];
  }
  const nextOverrides = snapshot.overrides.filter((id) => id !== repoId);
  const nextFailed = new Set(snapshot.failed);
  nextFailed.delete(repoId);

  snapshot = {
    loaded: true,
    available: nextAvailable,
    overrides: nextOverrides,
    failed: nextFailed,
    version: snapshot.version + 1,
  };
  emit();
  return { ok: true, source: nextSource };
}

/** Test-only helper to reset cached local icon state between unit tests. */
export function resetProjectIconsCacheForTest(): void {
  snapshot = INITIAL_SNAPSHOT;
  inflight = null;
  emit();
}
