// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  RESOURCE_ACTION_REFUSAL_REASONS,
  type LeakFindings,
  type ResourceActionRefusal,
  type ResourceActionRefusalReason,
  type ResourceActionRequest,
  type ResourcesPage,
} from '@seorak/types';
import { DATA_PLANE_SURFACES, type DataPlaneSurface } from '@seorak/types/data-plane';

const h = vi.hoisted(() => ({
  plane: null as { descriptor: { authority: string; surfaces: string[] } } | null,
  demo: false,
}));

vi.mock('../../dataPlane.js', () => ({
  currentDataPlane: () => h.plane,
}));
vi.mock('../../demoMode.js', () => ({
  isDemoActive: () => h.demo,
}));

import { API_BASE } from '../../apiBase.js';
import { readCsrfToken, writeCsrfToken, clearCsrfToken } from '../../token.js';
import {
  FOOTPRINT_SURFACE,
  footprintAvailability,
  isFootprintReading,
  isResourceRow,
  readFootprint,
  readLeaks,
  readResources,
  sendAction,
} from '../footprintClient.js';
import { footprintFixtures } from '../footprintFixtures.js';

const CSRF = 'c'.repeat(43);
const FRESH_CSRF = 'f'.repeat(43);
const SAFE_ROW = footprintFixtures.resources.find((r) => r.state === 'safe' && r.fix && !r.pending)!;
const REQUEST: ResourceActionRequest = {
  action: SAFE_ROW.fix!,
  resourceRef: SAFE_ROW.resourceRef,
  fingerprint: SAFE_ROW.fingerprint,
  acknowledged: [],
};
const QUEUED = {
  requestRef: `req_${'a'.repeat(32)}`,
  queuedAt: '2026-12-06T22:10:00.000Z',
  expiresAt: '2026-12-06T22:20:00.000Z',
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  h.plane = null;
  h.demo = false;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  clearCsrfToken();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function served(): void {
  h.plane = { descriptor: { authority: 'local', surfaces: ['overview', FOOTPRINT_SURFACE] } };
}

describe('footprintAvailability', () => {
  it('is unknown before any plane described itself', () => {
    expect(footprintAvailability()).toBe('unknown');
  });

  it('is not served by a local plane that leaves the surface out, and says it is local', () => {
    h.plane = { descriptor: { authority: 'local', surfaces: ['overview', 'sessions', 'settings'] } };
    expect(footprintAvailability()).toBe('not_served_local');
  });

  it('is not served by a remote plane that leaves the surface out', () => {
    h.plane = { descriptor: { authority: 'remote', surfaces: ['overview', 'sessions', 'settings'] } };
    expect(footprintAvailability()).toBe('not_served');
  });

  it('is served when the plane lists it', () => {
    served();
    expect(footprintAvailability()).toBe('served');
  });

  it('is served only by a local plane: a remote one listing the surface is not served', () => {
    h.plane = { descriptor: { authority: 'remote', surfaces: ['overview', FOOTPRINT_SURFACE] } };
    expect(footprintAvailability()).toBe('not_served');
  });

  it('is demo when demo mode is on, whatever the plane says', () => {
    h.demo = true;
    h.plane = { descriptor: { authority: 'local', surfaces: ['overview'] } };
    expect(footprintAvailability()).toBe('demo');
  });

  it('looks for the surface the shared contract names', () => {
    expect(DATA_PLANE_SURFACES).toContain(FOOTPRINT_SURFACE);
    expectTypeOf(FOOTPRINT_SURFACE).toEqualTypeOf<DataPlaneSurface>();
  });
});

describe('reads', () => {
  it('answer from fixtures in demo mode without touching the network', async () => {
    h.demo = true;
    await expect(readFootprint()).resolves.toEqual({ kind: 'ok', data: footprintFixtures.footprint });
    await expect(readResources()).resolves.toEqual({
      kind: 'ok',
      data: { rows: footprintFixtures.resources, truncated: false },
    });
    await expect(readLeaks()).resolves.toEqual({ kind: 'ok', data: footprintFixtures.leaks });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('are unavailable without a request when the plane does not serve them', async () => {
    h.plane = { descriptor: { authority: 'local', surfaces: ['overview'] } };
    await expect(readFootprint()).resolves.toEqual({ kind: 'unavailable' });
    await expect(readResources()).resolves.toEqual({ kind: 'unavailable' });
    await expect(readLeaks()).resolves.toEqual({ kind: 'unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['no plane has described itself', () => {
      h.plane = null;
    }],
    ['a remote plane lists the surface', () => {
      h.plane = { descriptor: { authority: 'remote', surfaces: [FOOTPRINT_SURFACE] } };
    }],
    ['a local plane leaves the surface out', () => {
      h.plane = { descriptor: { authority: 'local', surfaces: ['overview', 'settings'] } };
    }],
  ])('send nothing when %s', async (_case, setup) => {
    setup();
    await expect(readFootprint()).resolves.toEqual({ kind: 'unavailable' });
    await expect(readResources()).resolves.toEqual({ kind: 'unavailable' });
    await expect(readLeaks()).resolves.toEqual({ kind: 'unavailable' });
    writeCsrfToken(CSRF);
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'unavailable', status: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('go by the availability the view read at mount, not a descriptor lost since', async () => {
    // Served at mount; a later re-probe failed during a restart and cleared the descriptor.
    h.plane = null;
    expect(footprintAvailability()).toBe('unknown');
    fetchMock.mockImplementation(async (input) => {
      const path = String(input).slice(API_BASE.length).split('?')[0];
      if (path === '/footprint') return json(200, footprintFixtures.footprint);
      if (path === '/resources') return json(200, { resources: [], nextCursor: null });
      if (path === '/leaks') return json(200, { findings: [] });
      return json(409, { error: 'not offered', reason: 'not_offered' });
    });
    writeCsrfToken(CSRF);
    await expect(readFootprint(undefined, 'served')).resolves.toEqual({ kind: 'ok', data: footprintFixtures.footprint });
    await expect(readResources(undefined, 'served')).resolves.toEqual({ kind: 'ok', data: { rows: [], truncated: false } });
    await expect(readLeaks(undefined, 'served')).resolves.toEqual({ kind: 'ok', data: [] });
    await expect(sendAction(REQUEST, 'served')).resolves.toEqual({ kind: 'refused', reason: 'not_offered', status: 409 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each(['not_served', 'not_served_local', 'unknown'] as const)(
    'send nothing when the view read %s at mount, whatever the descriptor says now',
    async (availability) => {
      served();
      writeCsrfToken(CSRF);
      await expect(readFootprint(undefined, availability)).resolves.toEqual({ kind: 'unavailable' });
      await expect(readResources(undefined, availability)).resolves.toEqual({ kind: 'unavailable' });
      await expect(readLeaks(undefined, availability)).resolves.toEqual({ kind: 'unavailable' });
      await expect(sendAction(REQUEST, availability)).resolves.toEqual({ kind: 'refused', reason: 'unavailable', status: null });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([404, 405, 501])(
    'read a %i from the local plane that serves them as an error, never as unavailable',
    async (status) => {
      served();
      fetchMock.mockImplementation(async () => json(status, { error: 'ledger unavailable' }));
      await expect(readFootprint()).resolves.toEqual({ kind: 'error', status });
      await expect(readResources()).resolves.toEqual({ kind: 'error', status });
      await expect(readLeaks()).resolves.toEqual({ kind: 'error', status });
    },
  );

  it('report other failures as errors', async () => {
    served();
    fetchMock.mockResolvedValueOnce(json(500, {}));
    await expect(readFootprint()).resolves.toEqual({ kind: 'error', status: 500 });
    fetchMock.mockRejectedValueOnce(new TypeError('network down'));
    await expect(readFootprint()).resolves.toEqual({ kind: 'error', status: null });
  });

  it('refuse a malformed body rather than half-believe it', async () => {
    served();
    fetchMock.mockResolvedValueOnce(json(200, { projects: 'nope' }));
    await expect(readFootprint()).resolves.toEqual({ kind: 'error', status: 200 });
    fetchMock.mockResolvedValueOnce(
      json(200, { resources: [{ ...SAFE_ROW, state: 'junk' }], nextCursor: null }),
    );
    await expect(readResources()).resolves.toEqual({ kind: 'error', status: 200 });
  });

  it('refuse layer totals that count more unmeasured items than items', async () => {
    served();
    const [project] = footprintFixtures.footprint.projects;
    const bad = {
      ...footprintFixtures.footprint,
      projects: [
        { ...project!, layers: { ...project!.layers, water: { ...project!.layers.water, items: 1, unmeasuredItems: 2 } } },
      ],
    };
    expect(isFootprintReading(footprintFixtures.footprint)).toBe(true);
    fetchMock.mockResolvedValueOnce(json(200, bad));
    await expect(readFootprint()).resolves.toEqual({ kind: 'error', status: 200 });
  });

  it('refuse a drain whose freed bytes are not measured, so it never reads "Freed 0 MB"', async () => {
    served();
    const [drain] = footprintFixtures.footprint.drained;
    const bad = { ...footprintFixtures.footprint, drained: [{ ...drain!, bytesFreed: null }] };
    fetchMock.mockResolvedValueOnce(json(200, bad));
    await expect(readFootprint()).resolves.toEqual({ kind: 'error', status: 200 });
  });

  it('refuse a page or a leak body that leaves out a field of the shared envelope', async () => {
    served();
    fetchMock.mockResolvedValueOnce(json(200, { resources: [SAFE_ROW] }));
    await expect(readResources()).resolves.toEqual({ kind: 'error', status: 200 });
    fetchMock.mockResolvedValueOnce(json(200, { nextCursor: null }));
    await expect(readResources()).resolves.toEqual({ kind: 'error', status: 200 });
    fetchMock.mockResolvedValueOnce(json(200, {}));
    await expect(readLeaks()).resolves.toEqual({ kind: 'error', status: 200 });
  });

  it('read the footprint from its route on the plane origin', async () => {
    served();
    fetchMock.mockResolvedValueOnce(json(200, footprintFixtures.footprint));
    await expect(readFootprint()).resolves.toEqual({ kind: 'ok', data: footprintFixtures.footprint });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${API_BASE}/footprint`);
    expect(init?.method ?? 'GET').toBe('GET');
  });

  it('follow the resource cursor to the end', async () => {
    served();
    const [first, ...rest] = footprintFixtures.resources;
    const pageOne: ResourcesPage = { resources: [first!], nextCursor: 'page-2' };
    const pageTwo: ResourcesPage = { resources: rest, nextCursor: null };
    fetchMock.mockResolvedValueOnce(json(200, pageOne)).mockResolvedValueOnce(json(200, pageTwo));
    await expect(readResources()).resolves.toEqual({
      kind: 'ok',
      data: { rows: footprintFixtures.resources, truncated: false },
    });
    expect(fetchMock.mock.calls[0]![0]).toBe(`${API_BASE}/resources?limit=100`);
    expect(fetchMock.mock.calls[1]![0]).toBe(`${API_BASE}/resources?cursor=page-2&limit=100`);
  });

  it('pass the opaque cursor back exactly as the plane gave it', async () => {
    served();
    const cursor = 'v1.ab+cd/ef==&limit=1#x';
    const [first, ...rest] = footprintFixtures.resources;
    fetchMock
      .mockResolvedValueOnce(json(200, { resources: [first], nextCursor: cursor }))
      .mockResolvedValueOnce(json(200, { resources: rest, nextCursor: null }));
    await readResources();
    const second = new URL(String(fetchMock.mock.calls[1]![0]), 'http://plane.test');
    expect(second.pathname.endsWith('/resources')).toBe(true);
    expect(second.searchParams.getAll('cursor')).toEqual([cursor]);
    expect(second.searchParams.getAll('limit')).toEqual(['100']);
  });

  it('say the list is truncated when it stops at the page cap of 20 reads', async () => {
    served();
    fetchMock.mockImplementation(async () =>
      json(200, { resources: [SAFE_ROW], nextCursor: 'more' }),
    );
    const result = await readResources();
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') expect(result.data.truncated).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(20);
  });

  it('read a list that ends on its 20th page in full, without saying it stopped short', async () => {
    served();
    let page = 0;
    fetchMock.mockImplementation(async () => {
      page += 1;
      return json(200, { resources: [SAFE_ROW], nextCursor: page < 20 ? `p${page}` : null });
    });
    const result = await readResources();
    expect(result).toMatchObject({ kind: 'ok', data: { truncated: false } });
    expect(fetchMock).toHaveBeenCalledTimes(20);
  });

  it('ask for the seven-day leak window', async () => {
    served();
    const body: LeakFindings = { findings: footprintFixtures.leaks };
    fetchMock.mockResolvedValueOnce(json(200, body));
    await expect(readLeaks()).resolves.toEqual({ kind: 'ok', data: footprintFixtures.leaks });
    expect(fetchMock.mock.calls[0]![0]).toBe(`${API_BASE}/leaks?rangeDays=7`);
  });
});

describe('sendAction', () => {
  function postCalls() {
    return fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
  }

  it('posts JSON with the CSRF proof of the restored session', async () => {
    served();
    writeCsrfToken(CSRF);
    fetchMock.mockResolvedValueOnce(json(202, QUEUED));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'queued', queued: QUEUED });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${API_BASE}/actions`);
    expect(init?.method).toBe('POST');
    const headers = new Headers(init?.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-seorak-csrf')).toBe(CSRF);
    expect(JSON.parse(String(init?.body))).toEqual(REQUEST);
  });

  it('restores the session at /auth/check first when no proof is stored', async () => {
    served();
    fetchMock
      .mockResolvedValueOnce(json(200, { mode: 'session', csrfToken: FRESH_CSRF }))
      .mockResolvedValueOnce(json(202, QUEUED));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'queued', queued: QUEUED });
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`${API_BASE}/auth/check`);
    expect(new Headers(postCalls()[0]![1]?.headers).get('x-seorak-csrf')).toBe(FRESH_CSRF);
    expect(readCsrfToken()).toBe(FRESH_CSRF);
  });

  it('does not send without a proof it could obtain', async () => {
    served();
    fetchMock.mockResolvedValueOnce(json(401, {}));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'forbidden', status: null });
    expect(postCalls()).toHaveLength(0);
  });

  it.each([
    ['a 401', () => json(401, {})],
    ['a 500', () => json(500, {})],
    ['an answer that is not a session', () => json(200, { mode: 'bearer' })],
    ['a session without a usable token', () => json(200, { mode: 'session', csrfToken: 'short' })],
    ['a body that is not JSON', () => new Response('<html>', { status: 200 })],
  ])('never posts when /auth/check answers %s', async (_case, answer) => {
    served();
    fetchMock.mockImplementation(async () => answer());
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'forbidden', status: null });
    expect(postCalls()).toHaveLength(0);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([`${API_BASE}/auth/check`]);
  });

  it('never posts when /auth/check cannot be reached', async () => {
    served();
    fetchMock.mockRejectedValue(new TypeError('network down'));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'forbidden', status: null });
    expect(postCalls()).toHaveLength(0);
  });

  it('sends no second time after a 403 when /auth/check gives no fresh proof', async () => {
    served();
    writeCsrfToken(CSRF);
    fetchMock.mockResolvedValueOnce(json(403, {})).mockResolvedValueOnce(json(401, {}));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'forbidden', status: 403 });
    expect(postCalls()).toHaveLength(1);
  });

  it('retries once with a fresh proof after a 403, since the plane restarted', async () => {
    served();
    writeCsrfToken(CSRF);
    fetchMock
      .mockResolvedValueOnce(json(403, { error: 'csrf' }))
      .mockResolvedValueOnce(json(200, { mode: 'session', csrfToken: FRESH_CSRF }))
      .mockResolvedValueOnce(json(202, QUEUED));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'queued', queued: QUEUED });
    expect(postCalls()).toHaveLength(2);
    expect(new Headers(postCalls()[0]![1]?.headers).get('x-seorak-csrf')).toBe(CSRF);
    expect(new Headers(postCalls()[1]![1]?.headers).get('x-seorak-csrf')).toBe(FRESH_CSRF);
    expect(readCsrfToken()).toBe(FRESH_CSRF);
  });

  it('never sends a third time, however often the plane refuses and /auth/check answers', async () => {
    served();
    writeCsrfToken(CSRF);
    let minted = 0;
    fetchMock.mockImplementation(async (input) => {
      if (String(input).endsWith('/auth/check')) {
        minted += 1;
        return json(200, { mode: 'session', csrfToken: String(minted).repeat(43) });
      }
      return json(403, { error: 'csrf token required' });
    });
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'forbidden', status: 403 });
    expect(postCalls()).toHaveLength(2);
    expect(minted).toBe(1);
    expect(new Headers(postCalls()[1]![1]?.headers).get('x-seorak-csrf')).toBe('1'.repeat(43));
  });

  it('reads the reason of a refusal on the retry, and still sends no third time', async () => {
    served();
    writeCsrfToken(CSRF);
    fetchMock
      .mockResolvedValueOnce(json(403, {}))
      .mockResolvedValueOnce(json(200, { mode: 'session', csrfToken: FRESH_CSRF }))
      .mockResolvedValueOnce(json(409, { error: 'not offered', reason: 'not_offered' }));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'not_offered', status: 409 });
    expect(postCalls()).toHaveLength(2);
  });

  it('gives up after one retry when the plane still refuses', async () => {
    served();
    writeCsrfToken(CSRF);
    fetchMock
      .mockResolvedValueOnce(json(403, {}))
      .mockResolvedValueOnce(json(200, { mode: 'session', csrfToken: FRESH_CSRF }))
      .mockResolvedValueOnce(json(403, {}));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'forbidden', status: 403 });
    expect(postCalls()).toHaveLength(2);
  });

  it.each([
    [409, 'stale'],
    [410, 'stale'],
    [400, 'invalid'],
    [413, 'invalid'],
    [422, 'invalid'],
    [404, 'refused'],
    [405, 'refused'],
    [501, 'refused'],
    [415, 'refused'],
    [429, 'refused'],
    [500, 'refused'],
    [503, 'refused'],
  ] as const)('reads a %i refusal without a known reason as %s', async (status, reason) => {
    served();
    writeCsrfToken(CSRF);
    fetchMock.mockResolvedValueOnce(json(status, {}));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason, status });
    expect(postCalls()).toHaveLength(1);
  });

  // Each reason at the status the collector answers it with.
  const BY_REASON: Record<ResourceActionRefusalReason, readonly [number, string]> = {
    invalid_request: [400, 'invalid'],
    unknown_ref: [409, 'stale'],
    stale_fingerprint: [409, 'stale'],
    not_offered: [409, 'not_offered'],
    unacknowledged: [409, 'stale'],
    already_pending: [409, 'already_pending'],
    inbox_full: [429, 'busy'],
    inbox_unavailable: [503, 'busy'],
    ledger_unavailable: [503, 'busy'],
    actions_disabled: [503, 'disabled'],
  };

  it('has an expectation for every refusal reason the contract lists', () => {
    expect(Object.keys(BY_REASON).sort()).toEqual([...RESOURCE_ACTION_REFUSAL_REASONS].sort());
  });

  it.each(RESOURCE_ACTION_REFUSAL_REASONS.map((reason) => [reason, ...BY_REASON[reason]] as const))(
    'reads a %s refusal (%i) by its reason, as %s',
    async (reason, status, expected) => {
      served();
      writeCsrfToken(CSRF);
      const body: ResourceActionRefusal = {
        error: 'refused',
        reason,
        ...(reason === 'already_pending' ? { requestRef: QUEUED.requestRef } : {}),
      };
      fetchMock.mockResolvedValueOnce(json(status, body));
      await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: expected, status });
      expect(postCalls()).toHaveLength(1);
    },
  );

  it.each([
    ['no reason', { error: 'refused' }],
    ['a reason this build does not know', { error: 'refused', reason: 'quota_exceeded' }],
    ['a reason that is not a string', { error: 'refused', reason: 7 }],
    ['no error message', { reason: 'not_offered' }],
    ['a requestRef that is not a string', { error: 'refused', reason: 'already_pending', requestRef: 9 }],
    ['an array', ['not_offered']],
  ])('falls back to the status when the body has %s', async (_case, body) => {
    served();
    writeCsrfToken(CSRF);
    fetchMock.mockResolvedValueOnce(json(409, body));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'stale', status: 409 });
  });

  it('falls back to the status when the body is not JSON', async () => {
    served();
    writeCsrfToken(CSRF);
    fetchMock.mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'refused', status: 503 });
  });

  it('reads a network failure as failed', async () => {
    served();
    writeCsrfToken(CSRF);
    fetchMock.mockRejectedValueOnce(new TypeError('network down'));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'failed', status: null });
  });

  it.each([
    ['a malformed ref', { requestRef: 'req_nope', queuedAt: 'x', expiresAt: 'y' }],
    ['no expiresAt', { requestRef: QUEUED.requestRef, queuedAt: QUEUED.queuedAt }],
    ['no queuedAt', { requestRef: QUEUED.requestRef, expiresAt: QUEUED.expiresAt }],
  ])('reads a 2xx with %s as unreadable, since it may have been queued', async (_case, body) => {
    served();
    writeCsrfToken(CSRF);
    fetchMock.mockResolvedValueOnce(json(202, body));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'unreadable', status: 202 });
  });

  it('reads a 2xx whose body is not JSON as unreadable', async () => {
    served();
    writeCsrfToken(CSRF);
    fetchMock.mockResolvedValueOnce(new Response('', { status: 202 }));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'unreadable', status: 202 });
  });

  it('never sends a malformed request', async () => {
    served();
    writeCsrfToken(CSRF);
    const bad: ResourceActionRequest[] = [
      { ...REQUEST, resourceRef: 'rsc_short' },
      { ...REQUEST, fingerprint: 'abc' },
      { ...REQUEST, action: 'delete' as never },
      { ...REQUEST, acknowledged: ['source' as never] },
      { action: 'clean' as never, leakRef: `leak_${'b'.repeat(32)}`, fingerprint: REQUEST.fingerprint, acknowledged: [] },
      { ...REQUEST, acknowledged: ['dirty', 'dirty'] },
      { ...REQUEST, extra: true } as unknown as ResourceActionRequest,
      { ...REQUEST, leakRef: `leak_${'b'.repeat(32)}` } as unknown as ResourceActionRequest,
      { action: REQUEST.action, resourceRef: REQUEST.resourceRef, fingerprint: REQUEST.fingerprint } as unknown as ResourceActionRequest,
      Object.assign(Object.create({ acknowledged: [] }), {
        action: REQUEST.action,
        resourceRef: REQUEST.resourceRef,
        fingerprint: REQUEST.fingerprint,
      }) as ResourceActionRequest,
    ];
    for (const request of bad) {
      await expect(sendAction(request)).resolves.toEqual({ kind: 'refused', reason: 'invalid', status: null });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends nothing where the plane does not serve the footprint', async () => {
    h.plane = { descriptor: { authority: 'local', surfaces: ['overview'] } };
    writeCsrfToken(CSRF);
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'refused', reason: 'unavailable', status: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('queues locally in demo mode and sends nothing', async () => {
    h.demo = true;
    const result = await sendAction(REQUEST);
    expect(result.kind).toBe('queued');
    if (result.kind === 'queued') expect(result.queued.requestRef).toMatch(/^req_[0-9a-f]{32}$/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// A production build without VITE_ENABLE_DEMO has no fixtures to answer from,
// and `?demo` in the URL must not change that: every read and the one write go
// to the plane, and what the plane says is what the section shows.
describe('a production build', () => {
  beforeEach(() => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('PROD', true);
    vi.stubEnv('VITE_ENABLE_DEMO', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['without ?demo', false],
    ['with ?demo', true],
  ])('never answers the reads from fixtures, %s', async (_label, demo) => {
    h.demo = demo;
    served();
    expect(footprintAvailability()).toBe('served');
    const empty = { ...footprintFixtures.footprint, projects: [], drained: [] };
    fetchMock.mockImplementation(async (input) => {
      const path = String(input).slice(API_BASE.length).split('?')[0];
      if (path === '/footprint') return json(200, empty);
      if (path === '/resources') return json(200, { resources: [], nextCursor: null });
      return json(200, { findings: [] });
    });
    await expect(readFootprint()).resolves.toEqual({ kind: 'ok', data: empty });
    await expect(readResources()).resolves.toEqual({ kind: 'ok', data: { rows: [], truncated: false } });
    await expect(readLeaks()).resolves.toEqual({ kind: 'ok', data: [] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['without ?demo', false],
    ['with ?demo', true],
  ])('is unavailable, not fixtures, on a plane that does not serve it, %s', async (_label, demo) => {
    h.demo = demo;
    h.plane = { descriptor: { authority: 'remote', surfaces: ['overview'] } };
    expect(footprintAvailability()).toBe('not_served');
    await expect(readFootprint()).resolves.toEqual({ kind: 'unavailable' });
    await expect(readResources()).resolves.toEqual({ kind: 'unavailable' });
    await expect(readLeaks()).resolves.toEqual({ kind: 'unavailable' });
    await expect(sendAction(REQUEST)).resolves.toMatchObject({ kind: 'refused', reason: 'unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a press to the plane even with ?demo, never to the demo queue', async () => {
    h.demo = true;
    served();
    writeCsrfToken(CSRF);
    fetchMock.mockResolvedValueOnce(json(202, QUEUED));
    await expect(sendAction(REQUEST)).resolves.toEqual({ kind: 'queued', queued: QUEUED });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('shape checks for how a fix is carried out', () => {
  it('accept a row whose fixVia is null or a known way', () => {
    expect(isResourceRow({ ...SAFE_ROW, fixVia: null })).toBe(true);
    expect(isResourceRow({ ...SAFE_ROW, fixVia: 'tool_prune' })).toBe(true);
  });

  it('refuse a row whose fixVia is missing or unknown', () => {
    const { fixVia: _omitted, ...missing } = SAFE_ROW;
    expect(isResourceRow(missing)).toBe(false);
    for (const fixVia of ['prune', 'tool', 1, true, {}]) expect(isResourceRow({ ...SAFE_ROW, fixVia })).toBe(false);
  });
});

describe('shape checks for a row\'s last outcome', () => {
  it('accept an outcome that is null, any object, or absent from an older plane, so the view decides what it can say', () => {
    expect(isResourceRow({ ...SAFE_ROW, lastOutcome: null })).toBe(true);
    expect(isResourceRow({ ...SAFE_ROW, lastOutcome: { at: '2026-12-10T09:00:00.000Z', outcome: 'skipped', reason: null, left: ['git_running'] } })).toBe(true);
    // A newer plane's code is listed and said as unknown where it is drawn, never a failed page.
    expect(isResourceRow({ ...SAFE_ROW, lastOutcome: { at: '2026-12-10T09:00:00.000Z', outcome: 'paused', reason: null, left: [] } })).toBe(true);
    const { lastOutcome: _omitted, ...older } = SAFE_ROW;
    expect(isResourceRow(older)).toBe(true);
  });

  it('refuse an outcome that is not an object', () => {
    for (const lastOutcome of ['skipped', 3, true, ['skipped']]) expect(isResourceRow({ ...SAFE_ROW, lastOutcome })).toBe(false);
  });
});

describe('shape checks for temp groups and machine kinds', () => {
  const GROUP_ROW = footprintFixtures.resources.find((r) => r.group !== null)!;

  it('accept a row whose group is null or any object, so the view decides what it can show', () => {
    expect(isResourceRow({ ...SAFE_ROW, group: null })).toBe(true);
    expect(isResourceRow(GROUP_ROW)).toBe(true);
    expect(isResourceRow({ ...GROUP_ROW, group: { members: 'many' } })).toBe(true);
    expect(
      isResourceRow({
        ...GROUP_ROW,
        group: { members: 3, measuredMembers: 1, eligible: 1, eligibleBytes: 10, oldestBornAt: 1 },
      }),
    ).toBe(true);
  });

  it('refuse a row whose group is missing or not an object', () => {
    const { group: _omitted, ...missing } = SAFE_ROW;
    expect(isResourceRow(missing)).toBe(false);
    for (const group of ['3', 3, true, [1, 2]]) expect(isResourceRow({ ...SAFE_ROW, group })).toBe(false);
  });

  it('accept a temp_dir machine layer and an unknown future kind, still checking their totals', () => {
    const { footprint } = footprintFixtures;
    const totals = footprint.machine.layers[0]!.totals;
    const withLayer = (layer: unknown) => ({
      ...footprint,
      machine: { layers: [...footprint.machine.layers, layer] },
    });
    expect(isFootprintReading(withLayer({ tool: 'test-harness', kind: 'temp_dir', totals }))).toBe(true);
    expect(isFootprintReading(withLayer({ tool: 'unknown', kind: 'gpu_shader_cache', totals }))).toBe(true);
    expect(isFootprintReading(withLayer({ tool: 'unknown', kind: '', totals }))).toBe(false);
    expect(isFootprintReading(withLayer({ tool: 'unknown', kind: 7, totals }))).toBe(false);
    expect(
      isFootprintReading(withLayer({ tool: 'unknown', kind: 'gpu_shader_cache', totals: { ...totals, items: -1 } })),
    ).toBe(false);
  });
});
