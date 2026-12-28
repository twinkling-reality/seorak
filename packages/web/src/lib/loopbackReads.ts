// First-party loopback-only reads (ADR 003 / ADR 011):
//   - GET /preflight (?repoId=)
//   - GET /sessions/:id/verify
//   - GET /capacity (?sessions=)
//
// Each returns an honest discriminated state:
//   - { status: 'ready', data } when the loopback plane answers
//   - { status: 'unavailable' } when the current plane does not declare the
//     surface or answers 501/404 (remote/hosted planes)
//   - { status: 'error', message } on transport failures
//
// Demo mode returns deterministic demo readings without hitting the network.

import {
  seorakRoutes,
  type CapacityReading,
  type RunVerificationReceipt,
  type RunVerificationStatus,
} from '@seorak/types';
import { API_BASE } from './apiBase.js';
import { currentPlaneServes } from './dataPlane.js';
import { isDemoActive } from './demoMode.js';
import { cachedRequest } from './requestCache.js';
import { authHeader } from './token.js';

export interface FirstPartyPreflight {
  status: 'clear' | 'caution' | 'congested';
  verdict: 'proceed' | 'caution' | 'hold';
  blockingReasons: string[];
  cautionReasons: string[];
  recommendation: string;
  repoLabel: string | null;
  machine: {
    observed: boolean;
    saturated: boolean | null;
    load1m: number | null;
    logicalCores: number | null;
    loadPerCore: number | null;
    swapUsedBytes: number | null;
  };
  activeSessions: Array<{
    sessionId: string;
    agent: string;
    repoLabel: string;
    status: string;
    parentSessionId: string | null;
    depth: number;
  }>;
  activeSubagents: number;
  activeFileCollisions: number;
  collidingAgents: string[];
  recentVerification: {
    checkedSessionCount: number;
    cleanCount: number;
    staleVerificationCount: number;
    hygieneWarningCount: number;
    unverifiedCount: number;
  };
}

export interface FirstPartySessionVerify {
  sessionId: string;
  agent: string;
  repoLabel: string;
  status: RunVerificationStatus;
  readyToFinish: boolean;
  blockingReasons: string[];
  advisoryReasons: string[];
  handoff: {
    verdict: 'ready' | 'caution' | 'blocked';
    blockingReasons: string[];
    advisoryReasons: string[];
  };
  receipt: RunVerificationReceipt;
}

export type LoopbackReadResult<T> =
  | { status: 'ready'; data: T }
  | { status: 'unavailable' }
  | { status: 'error'; message: string };

const DEMO_PREFLIGHT: FirstPartyPreflight = {
  status: 'caution',
  verdict: 'caution',
  blockingReasons: [],
  cautionReasons: ['stale_verification_recent'],
  recommendation: 'reverify_recent_stale',
  repoLabel: null,
  machine: {
    observed: true,
    saturated: false,
    load1m: 3.4,
    logicalCores: 12,
    loadPerCore: 0.28,
    swapUsedBytes: 0,
  },
  activeSessions: [],
  activeSubagents: 0,
  activeFileCollisions: 0,
  collidingAgents: [],
  recentVerification: {
    checkedSessionCount: 12,
    cleanCount: 10,
    staleVerificationCount: 1,
    hygieneWarningCount: 1,
    unverifiedCount: 0,
  },
};

const DEMO_CAPACITY: CapacityReading = {
  verdict: 'go',
  requested: 1,
  allowedNow: 4,
  binding: null,
  reasons: [],
  memory: {
    totalBytes: 34_359_738_368,
    availableBytes: 18_500_000_000,
    compressedBytes: 1_200_000_000,
    pressure: 'normal',
  },
  swap: {
    usedBytes: 0,
    totalBytes: 2_147_483_648,
    growthBytesPerMinute: 0,
  },
  cpu: {
    load1m: 3.2,
    logicalCores: 12,
    saturatedSecondsLast15m: 0,
  },
  disk: {
    volumeFreeBytes: 198_100_000_000,
    volumeTotalBytes: 926_400_000_000,
    reclaimableSafeBytes: 14_200_000_000,
  },
  sessions: {
    live: 2,
    idle: 0,
    mcpServers: 3,
    perSessionMemoryBytes: 1_500_000_000,
    idleHeldMemoryBytes: 0,
  },
  observedAt: '2026-12-16T18:00:00.000Z',
  stale: false,
};

export function formatReadinessReason(code: string): string {
  switch (code) {
    case 'machine_saturated':
      return 'Machine load is near saturation';
    case 'active_file_collision':
      return 'Two active runs are editing the same file';
    case 'independent_file_collision':
      return 'Independent runs are editing the same file';
    case 'concurrent_active_sessions':
      return 'Concurrent active sessions running';
    case 'stale_verification_recent':
    case 'recent_stale_verification':
      return 'A recent run has edits that its strongest passing check did not see';
    case 'stale_verification_after_edit':
      return 'The run has edits that its strongest passing check did not see';
    case 'hygiene_warning_recent':
    case 'recent_hygiene_warning':
      return 'Recent run flagged diff hygiene warnings';
    case 'quota_tight':
      return 'Provider quota headroom is running low';
    case 'disk_low':
      return 'Free disk space is tight';
    case 'open_resource_leaks':
      return 'Open resource leaks detected';
    case 'repo_stale_git_lock':
      return 'Stale git lock file in repository';
    case 'unverified_edits':
      return 'Edits have not been verified since the last change';
    case 'verification_failed':
      return 'The latest verification check failed';
    case 'hygiene_warning':
      return 'Diff hygiene check flagged test or gate edits';
    case 'unverified':
      return 'No verification check ran during this session';
    case 'stale_verification':
      return 'The run has edits that its strongest passing check did not see';
    case 'edit_thrash':
      return 'Repeated edits to the same files (edit thrash)';
    case 'diff_not_inspected':
      return 'Git diff has not been inspected yet';
    default: {
      const text = code.replace(/[_-]+/g, ' ').trim();
      return text ? text.charAt(0).toUpperCase() + text.slice(1) : code;
    }
  }
}

export async function fetchPreflight(
  repoId?: string | null,
  signal?: AbortSignal,
): Promise<LoopbackReadResult<FirstPartyPreflight>> {
  if (isDemoActive()) {
    return { status: 'ready', data: DEMO_PREFLIGHT };
  }
  if (!currentPlaneServes('preflight')) {
    return { status: 'unavailable' };
  }
  try {
    return await cachedRequest<LoopbackReadResult<FirstPartyPreflight>>(
      `preflight:${repoId ?? 'all'}`,
      async () => {
        const res = await fetch(`${API_BASE}${seorakRoutes.preflight(repoId)}`, {
          cache: 'no-store',
          headers: authHeader(),
        });
        if (res.status === 501 || res.status === 404) {
          return { status: 'unavailable' };
        }
        if (!res.ok) {
          return { status: 'error', message: `Preflight read failed (${res.status})` };
        }
        const body = (await res.json()) as FirstPartyPreflight;
        if (!body || typeof body !== 'object' || typeof body.verdict !== 'string') {
          return { status: 'error', message: 'Malformed preflight response' };
        }
        return { status: 'ready', data: body };
      },
      {
        ttlMs: 5_000,
        signal,
        shouldCache: (v) =>
          typeof v === 'object' && v !== null && (v as { status?: string }).status === 'ready',
      },
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { status: 'unavailable' };
    }
    return { status: 'error', message: 'Could not reach preflight endpoint' };
  }
}

export async function fetchSessionVerify(
  sessionId: string,
  signal?: AbortSignal,
): Promise<LoopbackReadResult<FirstPartySessionVerify>> {
  if (isDemoActive()) {
    return {
      status: 'ready',
      data: {
        sessionId,
        agent: 'claude-code',
        repoLabel: 'seorak',
        status: 'clean',
        readyToFinish: true,
        blockingReasons: [],
        advisoryReasons: [],
        handoff: {
          verdict: 'ready',
          blockingReasons: [],
          advisoryReasons: [],
        },
        receipt: {
          status: 'clean',
          editCalls: 6,
          verifiedKinds: ['test', 'typecheck'],
          verificationRunsTotal: 2,
          verificationRunsPassed: 2,
          lastVerificationPassed: true,
          unverifiedEditsAfterCheck: 0,
          hygiene: {
            diffInspected: true,
            testFilesDeleted: 0,
            testCasesDeleted: 0,
            skipsAdded: 0,
            suppressionsAdded: 0,
            editThrashFiles: 0,
            assertionsWeakened: 0,
            gateFilesModified: 0,
            emptyCatchesAdded: 0,
          },
        },
      },
    };
  }
  if (!currentPlaneServes('sessionVerify')) {
    return { status: 'unavailable' };
  }
  try {
    return await cachedRequest<LoopbackReadResult<FirstPartySessionVerify>>(
      `verify:${sessionId}`,
      async () => {
        const res = await fetch(`${API_BASE}${seorakRoutes.sessionVerify(sessionId)}`, {
          cache: 'no-store',
          headers: authHeader(),
        });
        if (res.status === 501 || res.status === 404) {
          return { status: 'unavailable' };
        }
        if (!res.ok) {
          return { status: 'error', message: `Verify read failed (${res.status})` };
        }
        const body = (await res.json()) as FirstPartySessionVerify;
        if (!body || typeof body !== 'object' || !body.receipt) {
          return { status: 'error', message: 'Malformed verify response' };
        }
        return { status: 'ready', data: body };
      },
      {
        ttlMs: 10_000,
        signal,
        shouldCache: (v) =>
          typeof v === 'object' && v !== null && (v as { status?: string }).status === 'ready',
      },
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { status: 'unavailable' };
    }
    return { status: 'error', message: 'Could not reach verify endpoint' };
  }
}

export async function fetchCapacity(
  sessions = 1,
  signal?: AbortSignal,
): Promise<LoopbackReadResult<CapacityReading>> {
  if (isDemoActive()) {
    return { status: 'ready', data: DEMO_CAPACITY };
  }
  if (!currentPlaneServes('capacity')) {
    return { status: 'unavailable' };
  }
  try {
    return await cachedRequest<LoopbackReadResult<CapacityReading>>(
      `capacity:${sessions}`,
      async () => {
        const res = await fetch(`${API_BASE}${seorakRoutes.capacity(sessions)}`, {
          cache: 'no-store',
          headers: authHeader(),
        });
        if (res.status === 501 || res.status === 404) {
          return { status: 'unavailable' };
        }
        if (!res.ok) {
          return { status: 'error', message: `Capacity read failed (${res.status})` };
        }
        const body = (await res.json()) as CapacityReading;
        if (!body || typeof body !== 'object' || typeof body.verdict !== 'string') {
          return { status: 'error', message: 'Malformed capacity response' };
        }
        return { status: 'ready', data: body };
      },
      {
        ttlMs: 5_000,
        signal,
        shouldCache: (v) =>
          typeof v === 'object' && v !== null && (v as { status?: string }).status === 'ready',
      },
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { status: 'unavailable' };
    }
    return { status: 'error', message: 'Could not reach capacity endpoint' };
  }
}
