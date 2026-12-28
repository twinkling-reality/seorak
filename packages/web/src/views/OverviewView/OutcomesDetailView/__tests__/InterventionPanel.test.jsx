// @vitest-environment jsdom

import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { InterventionPanel } from '../panels/InterventionPanel.js';
import { createEmptyOverview } from '../../../../lib/apiSchemas.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function render(Component, props) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<Component {...props} />));
  return {
    container,
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

afterEach(() => {
  document.body.innerHTML = '';
});

const overview = createEmptyOverview(7);

describe('InterventionPanel', () => {
  it('empty fired list: shows the watch limits + honest "nothing tripped", NOT the old "engine ships" lie', () => {
    const { container, unmount } = render(InterventionPanel, {
      overview,
      fired: [],
      firedStatus: 'ready',
    });
    const text = container.textContent;
    expect(text.toLowerCase()).toContain('nothing has tripped in the last 7 days');
    expect(text).toContain('File collision');
    expect(text).toContain('Stale verification');
    expect(text).toContain('1 unverified edit');
    // The false copy must be gone — the engine fires today.
    expect(text).not.toContain('Detection turns on when the engine ships');
    expect(text).not.toContain('engine ships');
    expect(text).not.toMatch(/\bsignals?\b/i);
    unmount();
  });

  it('unavailable fired list never claims that nothing tripped', () => {
    const { container, unmount } = render(InterventionPanel, {
      overview,
      fired: [],
      firedStatus: 'error',
    });
    const text = container.textContent;
    expect(text).toContain('Watch history is unavailable');
    expect(text.toLowerCase()).not.toContain('nothing has tripped');
    unmount();
  });

  it('non-empty fired list: renders the real fired intervention body + a count', () => {
    const fired = [
      {
        kind: 'cost_spike',
        sessionId: 's-1',
        project: 'seorak',
        repoId: 'a'.repeat(64),
        triggeredAt: '2026-06-04T12:00:00.000Z',
        signalLabel: 'Cost spike',
        body: 'This seorak session has spent $5.20 so far.',
        deepLink: 'seorak://session/s-1',
        interruptionLevel: 'timeSensitive',
      },
    ];
    const { container, unmount } = render(InterventionPanel, {
      overview,
      fired,
      firedStatus: 'ready',
    });
    const text = container.textContent;
    expect(text).toContain('This seorak session has spent $5.20 so far.');
    expect(text).toContain('tripped a watch limit');
    expect(text).not.toMatch(/\bsignals?\b/i);
    unmount();
  });

  it('unlogged full_machine fire renders cleanly and drills to Machine commands instead of broken Replay', () => {
    window.history.replaceState(null, '', '/dashboard?outcomes=watch');
    const fired = [
      {
        kind: 'full_machine',
        sessionId: '',
        project: 'This machine',
        repoId: '',
        triggeredAt: '2026-06-04T03:10:00.000Z',
        signalLabel: 'Machine already full',
        body: 'Started chrome-headless at 4.5 cores while about 42 threads were running or waiting on an 18-core machine.',
        deepLink: 'seorak://home',
        interruptionLevel: 'active',
      },
    ];
    const { container, unmount } = render(InterventionPanel, {
      overview,
      fired,
      firedStatus: 'ready',
    });
    const text = container.textContent;
    expect(text).toContain('Machine already full');
    expect(text).toContain('Started chrome-headless at 4.5 cores');
    expect(text).toContain('watch event');
    expect(text).not.toMatch(/\bsignals?\b/i);
    const pushSpy = vi.spyOn(window.history, 'pushState');
    const rowBtn = container.querySelector('button[aria-label="Inspect Machine already full"]');
    expect(rowBtn).not.toBeNull();
    act(() => {
      rowBtn.click();
    });
    expect(pushSpy.mock.calls[0]?.[2]).toBe('/dashboard?activity=machine&q=nudge');
    pushSpy.mockRestore();
    unmount();
  });

  it('file_collision and stale_verification fires render cleanly and route to session Replay', () => {
    window.history.replaceState(null, '', '/dashboard?outcomes=watch');
    const repoId = 'b'.repeat(64);
    const fired = [
      {
        kind: 'file_collision',
        sessionId: 's-collide-1',
        project: 'seorak',
        repoId,
        triggeredAt: '2026-06-04T04:10:00.000Z',
        signalLabel: 'File collision',
        body: '2 active sessions are editing router.ts in the same checkout.',
        deepLink: 'seorak://session/s-collide-1',
        interruptionLevel: 'active',
      },
      {
        kind: 'stale_verification',
        sessionId: 's-stale-1',
        project: 'seorak',
        repoId,
        triggeredAt: '2026-06-04T04:05:00.000Z',
        signalLabel: 'Stale verification',
        body: 'Made 2 unverified edits after the last passing check.',
        deepLink: 'seorak://session/s-stale-1',
        interruptionLevel: 'active',
      },
    ];
    const { container, unmount } = render(InterventionPanel, {
      overview,
      fired,
      firedStatus: 'ready',
    });
    const text = container.textContent;
    expect(text).toContain('File collision');
    expect(text).toContain('2 active sessions are editing router.ts in the same checkout.');
    expect(text).toContain('Stale verification');
    expect(text).toContain('Made 2 unverified edits after the last passing check.');
    expect(text).not.toMatch(/\bsignals?\b/i);

    const pushSpy = vi.spyOn(window.history, 'pushState');
    const collisionBtn = container.querySelector(
      'button[aria-label="Replay the File collision session"]',
    );
    const staleBtn = container.querySelector(
      'button[aria-label="Replay the Stale verification session"]',
    );
    expect(collisionBtn).not.toBeNull();
    expect(staleBtn).not.toBeNull();
    act(() => {
      collisionBtn.click();
      staleBtn.click();
    });
    expect(pushSpy.mock.calls[0]?.[2]).toContain('s-collide-1');
    expect(pushSpy.mock.calls[1]?.[2]).toContain('s-stale-1');
    pushSpy.mockRestore();
    unmount();
  });

  it('machine_memory fire renders cleanly and routes directly to /dashboard/footprint', () => {
    window.history.replaceState(null, '', '/dashboard?outcomes=watch');
    const fired = [
      {
        kind: 'machine_memory',
        sessionId: '',
        project: 'This machine',
        repoId: '',
        triggeredAt: '2026-12-19T15:00:00.000Z',
        signalLabel: 'Memory pressure',
        body: 'macOS memory pressure hit critical with 2.4 GiB available. 2 idle sessions holding 3.6 GiB.',
        deepLink: 'seorak://footprint',
        interruptionLevel: 'active',
      },
    ];
    const { container, unmount } = render(InterventionPanel, {
      overview,
      fired,
      firedStatus: 'ready',
    });
    const text = container.textContent;
    expect(text).toContain('Memory pressure');
    expect(text).toContain('macOS memory pressure hit critical with 2.4 GiB available.');
    expect(text).not.toMatch(/\bsignals?\b/i);
    expect(text).not.toContain('\u2014');

    const pushSpy = vi.spyOn(window.history, 'pushState');
    const rowBtn = container.querySelector('button[aria-label="Inspect Memory pressure"]');
    expect(rowBtn).not.toBeNull();
    act(() => {
      rowBtn.click();
    });
    expect(pushSpy.mock.calls[0]?.[2]).toBe('/dashboard/footprint');
    pushSpy.mockRestore();
    unmount();
  });
});
