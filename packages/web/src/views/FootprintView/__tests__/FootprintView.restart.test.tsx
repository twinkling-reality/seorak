// @vitest-environment jsdom
// The real view on the real client, through a collector restart: the plane
// answers 500, a re-probe elsewhere in the app loses the descriptor, and Try
// again must read the same loopback origin again instead of saying the page is
// on another machine. Only the descriptor, demo mode and fetch are stand-ins.
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  plane: null as { descriptor: { authority: string; surfaces: string[] } } | null,
}));

vi.mock('../../../lib/dataPlane.js', async (original) => ({
  ...(await original<typeof import('../../../lib/dataPlane.js')>()),
  currentDataPlane: () => h.plane,
}));
vi.mock('../../../lib/demoMode.js', async (original) => ({
  ...(await original<typeof import('../../../lib/demoMode.js')>()),
  isDemoActive: () => false,
}));

import { API_BASE } from '../../../lib/apiBase.js';
import { FIXTURE_FOOTPRINT, FIXTURE_LEAKS, FIXTURE_RESOURCES } from '../../../lib/footprint/footprintFixtures.js';
import { clearCsrfToken } from '../../../lib/token.js';
import FootprintView from '../FootprintView.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TOKEN = 't'.repeat(43);
const fetchMock = vi.fn<typeof fetch>();
let footprintStatus = 500;
let root: Root | null = null;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  h.plane = { descriptor: { authority: 'local', surfaces: ['overview', 'settings', 'footprint'] } };
  footprintStatus = 500;
  clearCsrfToken();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const path = String(input).slice(API_BASE.length).split('?')[0];
    if (init?.method === 'POST' && path === '/actions') {
      return json(409, { error: 'this action is not offered', reason: 'not_offered' });
    }
    switch (path) {
      case '/footprint':
        return footprintStatus === 200 ? json(200, FIXTURE_FOOTPRINT) : json(footprintStatus, { error: 'restarting' });
      case '/resources':
        return json(200, { resources: FIXTURE_RESOURCES, nextCursor: null });
      case '/leaks':
        return json(200, { findings: FIXTURE_LEAKS });
      case '/auth/check':
        return json(200, { mode: 'session', csrfToken: TOKEN });
      default:
        return json(404, { error: 'not found' });
    }
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function text(el: Element | null | undefined): string {
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function buttonByText(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => text(b) === label);
}

describe('FootprintView through a collector restart', () => {
  it('keeps reading the loopback plane after the descriptor is lost, and never says it is elsewhere', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<FootprintView />);
    });
    await settle();

    // The plane is restarting: the read fails, and says so with a retry.
    expect(text(container)).toContain('Could not read the footprint');
    expect(text(container)).toContain('Seorak on your Mac answered HTTP 500 without a reading.');

    // A re-probe elsewhere in the app failed during the restart and cleared the descriptor.
    h.plane = null;
    footprintStatus = 200;
    await act(async () => buttonByText(container, 'Try Again')!.click());
    await settle();
    expect(container.querySelector('[data-footprint-summary]')).not.toBeNull();
    expect(container.querySelectorAll('[data-resource-row]').length).toBeGreaterThan(0);

    // A press still reaches the same plane, and its refusal is the plane's own.
    const row = [...container.querySelectorAll<HTMLElement>('[data-resource-row]')].find((el) =>
      text(el.querySelector('[data-cell="label"]')).startsWith('node_modules'),
    )!;
    await act(async () => buttonByText(row, 'Clean Up')!.click());
    await settle();
    expect(text(container)).toContain('Seorak cannot do this for this item now, so nothing was queued.');

    for (const words of ['not your Mac', 'Could not tell which plane', 'does not take fixes', 'remote plane']) {
      expect(text(container)).not.toContain(words);
    }

    // Every request went to the origin the page was mounted on, never to another host.
    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    const paths = urls.map((url) => url.slice(API_BASE.length).split('?')[0]);
    expect(paths.filter((p) => p === '/footprint')).toHaveLength(2);
    expect(paths).toContain('/auth/check');
    expect(paths).toContain('/actions');
    for (const url of urls) {
      expect(url.startsWith(`${API_BASE}/`), url).toBe(true);
      expect(new URL(url, window.location.href).origin, url).toBe(window.location.origin);
    }
  });
});
