// @vitest-environment jsdom

import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TOKEN = `srkx_${'a'.repeat(32)}_${'b'.repeat(64)}`;
const issue = vi.fn();
const list = vi.fn();
const projects = vi.fn();
const revoke = vi.fn();

let PrivateIntegrationsSection: typeof import('./PrivateIntegrationsSection.js').default;

beforeAll(async () => {
  vi.doMock('../../lib/integrationApi.js', async (original) => {
    const actual = await original<typeof import('../../lib/integrationApi.js')>();
    return {
      ...actual,
      integrationApi: { issue, list, projects, revoke },
    };
  });
  vi.doMock('../../lib/demoMode.js', () => ({ isDemoActive: () => false }));
  PrivateIntegrationsSection = (await import('./PrivateIntegrationsSection.js')).default;
});

afterEach(() => {
  vi.clearAllMocks();
  document.body.replaceChildren();
});

async function render(
  operator: 'local-machine' | 'self-hosted' | 'seorak-managed',
  listed: { credentials?: unknown[]; projects?: unknown[] } = {},
) {
  list.mockResolvedValue({ apiVersion: 'v1', credentials: listed.credentials ?? [] });
  projects.mockResolvedValue({ apiVersion: 'v1', projects: listed.projects ?? [] });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<PrivateIntegrationsSection operator={operator} />);
    await Promise.resolve();
    await Promise.resolve();
  });
  return { container, root };
}

describe('PrivateIntegrationsSection credential targets', () => {
  it('offers local static MCP with safe Codex and Claude environment setup', async () => {
    const { container, root } = await render('local-machine');
    const target = container.querySelector('select')!;
    expect([...target.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
      'Private HTTP API',
      'Private MCP static bearer',
    ]);
    await act(async () => {
      target.value = 'mcp';
      target.dispatchEvent(new Event('change', { bubbles: true }));
    });
    issue.mockResolvedValue({
      apiVersion: 'v1',
      credentialRef: `icr_${'a'.repeat(32)}`,
      secret: TOKEN,
      audience: 'http://127.0.0.1:3000/mcp/private',
      scopes: ['period:read'],
      issuedAt: '2026-08-09T00:00:00.000Z',
      expiresAt: '2026-09-08T00:00:00.000Z',
      rateLimit: { requestsPerMinute: 60, burst: 60 },
    });
    const button = [...container.querySelectorAll('button')]
      .find((candidate) => candidate.textContent === 'Create Credential')!;
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(issue).toHaveBeenCalledWith(expect.objectContaining({
      audience: 'http://127.0.0.1:3000/mcp/private',
    }));
    expect(container.textContent).toContain('static bearer credential, not OAuth');
    expect(container.textContent).toContain('--bearer-token-env-var SEORAK_MCP_TOKEN');
    expect(container.textContent).toContain('Bearer ${SEORAK_MCP_TOKEN}');
    const setup = [...container.querySelectorAll('pre, code')]
      .map((node) => node.textContent ?? '')
      .filter((text) => text.includes('codex mcp add') || text.includes('mcpServers'))
      .join('\n');
    expect(setup).not.toContain(TOKEN);

    await act(async () => root.unmount());
  });

  it('offers provider usage limits for the HTTP API only, and drops it on switching to MCP', async () => {
    const { container, root } = await render('local-machine');
    const scopeLabels = () => [...container.querySelectorAll('[aria-label="Private integration scopes"] label')]
      .map((label) => label.textContent);
    expect(scopeLabels()).toEqual([
      'Period summaries',
      'Sessions and outcomes',
      'Replay lenses',
      'Provider usage limits',
      'Live sessions',
      'Repository names',
    ]);
    const limits = [...container.querySelectorAll('[aria-label="Private integration scopes"] label')]
      .find((label) => label.textContent === 'Provider usage limits')!
      .querySelector('input')!;
    await act(async () => {
      limits.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const target = container.querySelector('select')!;
    await act(async () => {
      target.value = 'mcp';
      target.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(scopeLabels()).not.toContain('Provider usage limits');
    issue.mockResolvedValue({
      apiVersion: 'v1',
      credentialRef: `icr_${'a'.repeat(32)}`,
      secret: TOKEN,
      audience: 'http://127.0.0.1:3000/mcp/private',
      scopes: ['period:read'],
      issuedAt: '2026-08-09T00:00:00.000Z',
      expiresAt: '2026-09-08T00:00:00.000Z',
      rateLimit: { requestsPerMinute: 60, burst: 60 },
    });
    const button = [...container.querySelectorAll('button')]
      .find((candidate) => candidate.textContent === 'Create Credential')!;
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(issue).toHaveBeenCalledWith(expect.objectContaining({ scopes: ['period:read'] }));

    await act(async () => {
      target.value = 'api';
      target.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const apiLimits = [...container.querySelectorAll('[aria-label="Private integration scopes"] label')]
      .find((label) => label.textContent === 'Provider usage limits')!
      .querySelector('input')!;
    await act(async () => {
      apiLimits.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(issue).toHaveBeenLastCalledWith(expect.objectContaining({
      scopes: ['period:read', 'limits:read'],
    }));
    await act(async () => root.unmount());
  });

  it('says what a limits grant reveals, and refuses to limit it to a project', async () => {
    const projectRef = `prj_${'1'.repeat(32)}`;
    const { container, root } = await render('local-machine', {
      projects: [{ projectRef, label: 'seorak' }],
    });
    expect(container.textContent).toContain('shows roughly when you last used that agent');
    const limits = [...container.querySelectorAll('[aria-label="Private integration scopes"] label')]
      .find((label) => label.textContent === 'Provider usage limits')!
      .querySelector('input')!;
    await act(async () => {
      limits.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const project = [...container.querySelectorAll('select')]
      .find((select) => [...select.options].some((option) => option.value === projectRef))!;
    await act(async () => {
      project.value = projectRef;
      project.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const button = [...container.querySelectorAll('button')]
      .find((candidate) => candidate.textContent === 'Create Credential')!;
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(issue).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent)
      .toContain('cannot be limited to a project or dates');

    const target = container.querySelector('select')!;
    await act(async () => {
      target.value = 'mcp';
      target.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).not.toContain('shows roughly when you last used that agent');
    await act(async () => root.unmount());
  });

  it('offers live sessions for the HTTP API only and says what a live grant reveals', async () => {
    const projectRef = `prj_${'1'.repeat(32)}`;
    const { container, root } = await render('local-machine', {
      projects: [{ projectRef, label: 'seorak' }],
    });
    const scopeLabels = () => [...container.querySelectorAll('[aria-label="Private integration scopes"] label')]
      .map((label) => label.textContent);
    expect(container.textContent).toContain('which of your sessions are running, waiting on you, or recently ended');
    const live = [...container.querySelectorAll('[aria-label="Private integration scopes"] label')]
      .find((label) => label.textContent === 'Live sessions')!
      .querySelector('input')!;
    await act(async () => {
      live.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // Live sessions belong to projects, so a project limit is allowed.
    const project = [...container.querySelectorAll('select')]
      .find((select) => [...select.options].some((option) => option.value === projectRef))!;
    await act(async () => {
      project.value = projectRef;
      project.dispatchEvent(new Event('change', { bubbles: true }));
    });
    issue.mockResolvedValue({
      apiVersion: 'v1',
      credentialRef: `icr_${'a'.repeat(32)}`,
      secret: TOKEN,
      audience: 'http://127.0.0.1:3000/api/v1',
      scopes: ['period:read', 'live:read'],
      issuedAt: '2026-08-09T00:00:00.000Z',
      expiresAt: '2026-09-08T00:00:00.000Z',
      restrictions: { projectRefs: [projectRef] },
      rateLimit: { requestsPerMinute: 60, burst: 60 },
    });
    const button = [...container.querySelectorAll('button')]
      .find((candidate) => candidate.textContent === 'Create Credential')!;
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(issue).toHaveBeenCalledWith(expect.objectContaining({
      scopes: ['period:read', 'live:read'],
      restrictions: { projectRefs: [projectRef] },
    }));

    const target = container.querySelector('select')!;
    await act(async () => {
      target.value = 'mcp';
      target.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(scopeLabels()).not.toContain('Live sessions');
    expect(container.textContent).not.toContain('which of your sessions are running');
    await act(async () => root.unmount());
  });

  it('offers repository names for the HTTP API only and says what a repos grant reveals', async () => {
    const { container, root } = await render('local-machine');
    const scopeLabels = () => [...container.querySelectorAll('[aria-label="Private integration scopes"] label')]
      .map((label) => label.textContent);
    expect(container.textContent).toContain('the GitHub owner/name of each project you opted in to share');
    expect(scopeLabels()).toContain('Repository names');
    const target = container.querySelector('select')!;
    await act(async () => {
      target.value = 'mcp';
      target.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(scopeLabels()).not.toContain('Repository names');
    expect(container.textContent).not.toContain('the GitHub owner/name of each project');
    await act(async () => root.unmount());
  });

  it('names the local-only footprint and resource scopes of a listed credential', async () => {
    const { container, root } = await render('local-machine', {
      credentials: [{
        apiVersion: 'v1',
        credentialRef: `icr_${'d'.repeat(32)}`,
        audience: 'http://127.0.0.1:3000/mcp/private',
        scopes: ['footprint:read', 'resources:read'],
        unrecognizedScopes: false,
        issuedAt: '2026-12-06T00:00:00.000Z',
        expiresAt: '2099-12-06T00:00:00.000Z',
        lastUsedAt: null,
        revokedAt: null,
        rateLimit: { requestsPerMinute: 60, burst: 60 },
      }],
    });
    const list = container.querySelector('[aria-label="Private integration credentials"]')!;
    expect(list.textContent).toContain('Machine footprint, Resource list');
    expect(list.textContent).not.toContain('Access this dashboard does not recognize');
    // Only the collector's own setup issues them: the create form never offers them.
    const offered = [...container.querySelectorAll('[aria-label="Private integration scopes"] label')]
      .map((label) => label.textContent);
    expect(offered).toContain('Period summaries');
    expect(offered).not.toContain('Machine footprint');
    expect(offered).not.toContain('Resource list');
    await act(async () => root.unmount());
  });

  it('keeps a credential with unrecognized access listed and revocable', async () => {
    revoke.mockResolvedValue(undefined);
    const { container, root } = await render('local-machine', {
      credentials: [{
        apiVersion: 'v1',
        credentialRef: `icr_${'c'.repeat(32)}`,
        audience: 'http://127.0.0.1:3000/api/v1',
        scopes: [],
        unrecognizedScopes: true,
        issuedAt: '2026-08-09T00:00:00.000Z',
        expiresAt: '2099-09-08T00:00:00.000Z',
        lastUsedAt: null,
        revokedAt: null,
        rateLimit: { requestsPerMinute: 60, burst: 60 },
      }],
    });
    const list = container.querySelector('[aria-label="Private integration credentials"]')!;
    expect(list.textContent).toContain('Access this dashboard does not recognize');
    const button = [...list.querySelectorAll('button')]
      .find((candidate) => candidate.textContent === 'Revoke')!;
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(revoke).toHaveBeenCalledWith(`icr_${'c'.repeat(32)}`);
    await act(async () => root.unmount());
  });

  it('never offers a static MCP credential on a Seorak-managed plane', async () => {
    const { container, root } = await render('seorak-managed');
    expect(container.textContent).not.toContain('Private MCP static bearer');
    expect(container.textContent).not.toContain('Credential Target');
    await act(async () => root.unmount());
  });
});
