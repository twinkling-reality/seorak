// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ProjectSquircle, {
  ProjectIdentity,
  ProjectInline,
  projectSquircleKey,
} from './ProjectSquircle.js';
import { resetProjectIconsCacheForTest } from '../../lib/projectIconsApi.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function renderNode(node: React.ReactNode) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  return {
    container,
    unmount() {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

afterEach(() => {
  resetProjectIconsCacheForTest();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('ProjectSquircle (Tier 2 honest typographic monogram)', () => {
  it('derives an honest monogram directly from the real project name', () => {
    const a = renderNode(<ProjectSquircle projectKey="repo_seorak_1" label="seorak" size="md" />);
    const b = renderNode(<ProjectSquircle projectKey="repo_tpc" label="trip-photo-canvas" size="md" />);
    const c = renderNode(<ProjectSquircle projectKey="repo_none" label="Outside a repo" size="md" />);

    expect(a.container.textContent).toBe('SE');
    expect(b.container.textContent).toBe('TP');
    expect(c.container.textContent).toBe('~');

    a.unmount();
    b.unmount();
    c.unmount();
  });

  it('distinguishes two repos sharing a name via deterministic hue from repoId', () => {
    const a = renderNode(
      <ProjectSquircle
        projectKey={projectSquircleKey('repo_palate_a', 'palate')}
        label="palate"
        size="sm"
      />,
    );
    const b = renderNode(
      <ProjectSquircle
        projectKey={projectSquircleKey('repo_palate_b', 'palate')}
        label="palate"
        size="sm"
      />,
    );

    expect(a.container.textContent).toBe('PA');
    expect(b.container.textContent).toBe('PA');
    expect(a.container.innerHTML).not.toBe(b.container.innerHTML);

    a.unmount();
    b.unmount();
  });

  it('renders ProjectIdentity and ProjectInline with aria-hidden monogram tiles', () => {
    const idView = renderNode(
      <ProjectIdentity projectKey="repo_alpha" label="alpha" size="sm" active />,
    );
    expect(idView.container.textContent).toBe('ALalpha');
    expect(idView.container.querySelector('[aria-hidden="true"]')?.textContent).toBe('AL');

    const inlineView = renderNode(<ProjectInline projectKey="repo_beta" label="beta" />);
    expect(inlineView.container.textContent).toBe('Bbeta');
    expect(inlineView.container.querySelector('[aria-hidden="true"]')?.textContent).toBe('B');

    idView.unmount();
    inlineView.unmount();
  });

  it('uses consistent 2-letter monograms at xs size to distinguish sibling repos', () => {
    const a = renderNode(<ProjectSquircle projectKey="repo_seorak" label="seorak" size="xs" />);
    const b = renderNode(
      <ProjectSquircle projectKey="repo_salidium" label="salidium-live" size="xs" />,
    );
    expect(a.container.textContent).toBe('SE');
    expect(b.container.textContent).toBe('SL');
    a.unmount();
    b.unmount();
  });
});
