// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

async function loadRouter(pathname: string, search = '') {
  vi.resetModules();
  Object.defineProperty(window, 'location', {
    writable: true,
    value: { ...window.location, pathname, search },
  });
  return import('../router.js');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the Footprint route', () => {
  it('parses /dashboard/footprint', async () => {
    const { parseLocation } = await loadRouter('/dashboard/footprint');
    expect(parseLocation()).toEqual({ view: 'footprint', projectId: null });
  });

  it('refuses a deeper path under it', async () => {
    const { parseLocation } = await loadRouter('/dashboard/footprint/extra');
    expect(parseLocation()).toEqual({ view: 'not-found', projectId: null });
  });

  it('navigates to /dashboard/footprint', async () => {
    const { navigate } = await loadRouter('/dashboard');
    const pushSpy = vi.spyOn(window.history, 'pushState');
    navigate('footprint');
    expect(pushSpy).toHaveBeenCalledWith(null, '', '/dashboard/footprint');
  });
});
