// @vitest-environment jsdom

/*
 * The per-project override editor, and specifically the one thing that is easy
 * to get wrong and impossible to see: RETURNING A WATCH TO INHERITED.
 *
 * The worker and local plane both deep-merge, so a patch that simply stops
 * mentioning an override merges back into the stored value and changes nothing.
 * This suite asserts the wire patches, notificationAvailability gating,
 * SignalThresholdMeta.min floor enforcement, archived/orphaned project rows,
 * and multi-project disclosure toggles.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  CAPABILITY_REGISTRY,
  DEFAULT_NOTIFICATION_SETTINGS,
  PROJECT_TUNABLE_SIGNAL_IDS,
  SIGNAL_CATALOG,
  coerceNotificationSettings,
  deriveNotificationAvailability,
  type NotificationAvailability,
  type NotificationSettings,
} from '@seorak/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const CLAUDE_FULL_AVAILABILITY = deriveNotificationAvailability(
  [{ agent: 'claude-code', capabilities: CAPABILITY_REGISTRY['claude-code'] }],
  { machineLoad: true },
);

const CODEX_ONLY_AVAILABILITY = deriveNotificationAvailability(
  [{ agent: 'codex', capabilities: CAPABILITY_REGISTRY.codex }],
  { machineLoad: true },
);

const updateNotificationSettings = vi.fn();
let stored: NotificationSettings;
let mockProjects: Array<{ repoId: string; project: string; archived?: boolean }>;
let mockAvailability: NotificationAvailability;

function applyServerMerge(base: unknown, patch: unknown): unknown {
  if (typeof base !== 'object' || base === null || Array.isArray(base)) return patch;
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return patch;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    if (v === null) delete out[k];
    else out[k] = applyServerMerge(out[k], v);
  }
  return out;
}

vi.mock('../../lib/api.js', () => ({
  fetchNotificationSettings: () => Promise.resolve(stored),
  updateNotificationSettings: (patch: unknown) => {
    updateNotificationSettings(patch);
    stored = coerceNotificationSettings(applyServerMerge(stored, patch));
    return Promise.resolve(stored);
  },
}));

vi.mock('../../lib/stores/polling.js', () => ({
  usePollingStore: (select: (s: unknown) => unknown) =>
    select({
      overviewData: {
        notificationAvailability: mockAvailability,
        usage: { projects: mockProjects },
        tools: { byAgent: [] },
      },
    }),
}));

vi.mock('../../lib/workspaceContext.js', () => ({
  useWorkspaceContext: () => null,
}));

const { default: NotificationsSection } = await import('./NotificationsSection.js');

let host: HTMLDivElement;
let root: Root;

function settings(overrides: Partial<NotificationSettings> = {}): NotificationSettings {
  return { ...structuredClone(DEFAULT_NOTIFICATION_SETTINGS), ...overrides };
}

async function mount(): Promise<void> {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<NotificationsSection />);
  });
}

function projectRows(): HTMLElement[] {
  return [...host.querySelectorAll<HTMLElement>('[data-testid="alerts-project-row"]')];
}

function watchRows(scope: ParentNode = host): HTMLElement[] {
  return [...scope.querySelectorAll<HTMLElement>('[data-testid="alerts-project-watch"]')];
}

/** The row for one signal, found by the catalog label it leads with. */
function rowFor(label: string, scope: ParentNode = host): HTMLElement {
  const row = watchRows(scope).find((r) => r.textContent?.startsWith(label));
  if (!row) throw new Error(`no per-project row for ${label}`);
  return row;
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
  });
}

async function typeAndBlur(input: HTMLInputElement, nextValue: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )!.set!;
  await act(async () => {
    setter.call(input, nextValue);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
}

beforeEach(() => {
  updateNotificationSettings.mockClear();
  stored = settings();
  mockProjects = [{ repoId: 'r1', project: 'seorak' }];
  mockAvailability = CLAUDE_FULL_AVAILABILITY;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('per-project watch overrides on the web', () => {
  it('offers a row per repo-scoped tunable watch, and none for threshold-free or account-scoped ones', async () => {
    await mount();
    expect(watchRows()).toHaveLength(PROJECT_TUNABLE_SIGNAL_IDS.length);
    const labels = watchRows().map((r) => r.textContent ?? '');
    expect(labels.some((l) => l.startsWith(SIGNAL_CATALOG.cost_spike.label))).toBe(true);
    expect(labels.some((l) => l.startsWith(SIGNAL_CATALOG.stuck_loop.label))).toBe(true);
    expect(labels.some((l) => l.startsWith(SIGNAL_CATALOG.full_machine.label))).toBe(true);
    expect(labels.some((l) => l.startsWith(SIGNAL_CATALOG.stale_verification.label))).toBe(true);
    // Account-scoped watch has no per-project resolution.
    expect(labels.some((l) => l.startsWith(SIGNAL_CATALOG.daily_cost_cap.label))).toBe(false);
    // Threshold-free watches carry nothing to tune per project.
    expect(labels.some((l) => l.startsWith(SIGNAL_CATALOG.file_collision.label))).toBe(false);
    expect(labels.some((l) => l.startsWith(SIGNAL_CATALOG.session_ended.label))).toBe(false);
    expect(labels.some((l) => l.startsWith(SIGNAL_CATALOG.first_error.label))).toBe(false);
  });

  it('shows the inherited number as the placeholder, with the field empty', async () => {
    stored = settings({
      signals: {
        ...DEFAULT_NOTIFICATION_SETTINGS.signals,
        cost_spike: { enabled: true, thresholds: { costSpikeUsd: 12 } },
      },
    });
    await mount();
    const input = rowFor(SIGNAL_CATALOG.cost_spike.label).querySelector('input');
    expect((input as HTMLInputElement).value).toBe('');
    expect((input as HTMLInputElement).placeholder).toBe('12');
  });

  it('supports On, Off, and Inherit tri-state, sending a null tombstone on Inherit', async () => {
    await mount();
    const onBtn = [...rowFor(SIGNAL_CATALOG.cost_spike.label).querySelectorAll('button')].find(
      (b) => b.textContent === 'On',
    );
    await click(onBtn!);
    expect(updateNotificationSettings).toHaveBeenLastCalledWith({
      perProject: { r1: { muted: false, overrides: { cost_spike: { enabled: true } } } },
    });

    const offBtn = [...rowFor(SIGNAL_CATALOG.cost_spike.label).querySelectorAll('button')].find(
      (b) => b.textContent === 'Off',
    );
    await click(offBtn!);
    expect(updateNotificationSettings).toHaveBeenLastCalledWith({
      perProject: { r1: { muted: false, overrides: { cost_spike: { enabled: false } } } },
    });

    const inheritBtn = [...rowFor(SIGNAL_CATALOG.cost_spike.label).querySelectorAll('button')].find(
      (b) => b.textContent?.startsWith('Inherit'),
    );
    await click(inheritBtn!);
    expect(updateNotificationSettings).toHaveBeenLastCalledWith({
      perProject: { r1: { muted: false, overrides: { cost_spike: null } } },
    });
  });

  it('commits a per-project threshold override and resets it with a null tombstone', async () => {
    await mount();
    const row = rowFor(SIGNAL_CATALOG.cost_spike.label);
    const input = row.querySelector('input') as HTMLInputElement;
    expect(row.querySelector('[aria-label^="Reset "]')).toBeNull();

    await typeAndBlur(input, '8.5');
    expect(updateNotificationSettings).toHaveBeenLastCalledWith({
      perProject: {
        r1: { muted: false, overrides: { cost_spike: { thresholds: { costSpikeUsd: 8.5 } } } },
      },
    });

    // Reset appears once an override is stored and sends the null tombstone on click.
    const resetBtn = rowFor(SIGNAL_CATALOG.cost_spike.label).querySelector(
      '[aria-label="Reset Cost spike Spend for this project"]',
    );
    expect(resetBtn).not.toBeNull();
    await click(resetBtn!);
    expect(updateNotificationSettings).toHaveBeenLastCalledWith({
      perProject: { r1: { muted: false, overrides: { cost_spike: null } } },
    });
  });

  it('a tombstone keeps the fields the edit did not touch', async () => {
    stored = settings({
      perProject: {
        r1: {
          muted: false,
          overrides: { cost_spike: { enabled: true, thresholds: { costSpikeUsd: 3 } } },
        },
      },
    });
    await mount();
    const inherit = [...rowFor(SIGNAL_CATALOG.cost_spike.label).querySelectorAll('button')].find(
      (b) => b.textContent?.startsWith('Inherit'),
    );
    await click(inherit!);
    expect(updateNotificationSettings).toHaveBeenCalledWith({
      perProject: {
        r1: {
          muted: false,
          overrides: { cost_spike: { thresholds: { costSpikeUsd: 3 }, enabled: null } },
        },
      },
    });
  });

  it('rejects threshold drafts below SignalThresholdMeta.min and re-seeds the draft', async () => {
    stored = settings({
      perProject: {
        r1: {
          muted: false,
          overrides: {
            stale_verification: { thresholds: { staleVerificationEdits: 3 } },
          },
        },
      },
    });
    await mount();
    const staleInput = rowFor(SIGNAL_CATALOG.stale_verification.label).querySelector(
      'input',
    ) as HTMLInputElement;
    expect(staleInput.min).toBe('1');
    expect(staleInput.value).toBe('3');

    // 0.5 is positive (> 0) yet below min: 1 — must re-seed to 3 and never write.
    await typeAndBlur(staleInput, '0.5');
    expect(staleInput.value).toBe('3');
    expect(updateNotificationSettings).not.toHaveBeenCalled();

    // Also verify heavyCommandMinCores min floor on an un-overridden input re-seeds to ''.
    const heavyRow = rowFor(SIGNAL_CATALOG.full_machine.label);
    const heavyInputs = heavyRow.querySelectorAll('input');
    const heavyCoresInput = heavyInputs[1] as HTMLInputElement;
    expect(heavyCoresInput.min).toBe('1');
    await typeAndBlur(heavyCoresInput, '0.25');
    expect(heavyCoresInput.value).toBe('');
    expect(updateNotificationSettings).not.toHaveBeenCalled();

    // Valid >= min commits normally.
    await typeAndBlur(staleInput, '2');
    expect(updateNotificationSettings).toHaveBeenLastCalledWith({
      perProject: {
        r1: {
          muted: false,
          overrides: { stale_verification: { thresholds: { staleVerificationEdits: 2 } } },
        },
      },
    });
  });

  it('disables per-project controls, hides thresholds, and explains unavailable watches', async () => {
    mockAvailability = CODEX_ONLY_AVAILABILITY;
    await mount();

    // On Codex-only, cost_spike and stale_verification are unavailable.
    for (const unavailableId of ['cost_spike', 'stale_verification'] as const) {
      const row = rowFor(SIGNAL_CATALOG[unavailableId].label);
      expect(row.getAttribute('data-availability')).toBe('unavailable');
      const radios = [...row.querySelectorAll('button[role="radio"]')];
      expect(radios).toHaveLength(3);
      expect(radios.every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
      expect(row.querySelector('input')).toBeNull();
      expect(row.textContent).toContain('cannot fire');
    }

    // Meanwhile long_session is available on Codex and stays interactive.
    const longRow = rowFor(SIGNAL_CATALOG.long_session.label);
    expect(longRow.getAttribute('data-availability')).toBe('available');
    expect(longRow.querySelector('input')).not.toBeNull();
  });

  it('fails closed on per-project rows while watch availability is still unknown', async () => {
    mockAvailability = deriveNotificationAvailability([]);
    await mount();

    const row = rowFor(SIGNAL_CATALOG.cost_spike.label);
    expect(row.getAttribute('data-availability')).toBe('unknown');
    const radios = [...row.querySelectorAll('button[role="radio"]')];
    expect(radios.every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    expect(row.querySelector('input')).toBeNull();
    expect(row.textContent).toContain(
      'Watch availability appears after Seorak captures an agent session.',
    );
  });

  it('a muted project renders no overrides at all', async () => {
    stored = settings({ perProject: { r1: { muted: true } } });
    await mount();
    expect(watchRows()).toHaveLength(0);
    expect(host.querySelector('[data-testid="alerts-project-customize"]')).toBeNull();
  });

  it('a watch that is off globally hides its thresholds and says why', async () => {
    stored = settings({
      signals: { ...DEFAULT_NOTIFICATION_SETTINGS.signals, cost_spike: { enabled: false } },
    });
    await mount();
    const row = rowFor(SIGNAL_CATALOG.cost_spike.label);
    expect(row.textContent).toContain('off globally');
    expect(row.querySelector('input')).toBeNull();
  });

  it('excludes archived projects unless muted or overridden, and includes orphaned perProject repos', async () => {
    mockProjects = [
      { repoId: 'r_active', project: 'seorak' },
      { repoId: 'r_archived_clean', project: 'old-scratch', archived: true },
      { repoId: 'r_archived_muted', project: 'legacy-muted', archived: true },
      { repoId: 'r_archived_tuned', project: 'legacy-tuned', archived: true },
    ];
    stored = settings({
      perProject: {
        r_archived_muted: { muted: true },
        r_archived_tuned: { muted: false, overrides: { long_session: { enabled: false } } },
        abcdef1234567890: { muted: false, overrides: { cost_spike: { enabled: false } } },
      },
    });
    await mount();

    const rowTexts = projectRows().map((r) => r.textContent ?? '');
    expect(rowTexts.some((t) => t.includes('seorak'))).toBe(true);
    expect(rowTexts.some((t) => t.includes('old-scratch'))).toBe(false);
    expect(rowTexts.some((t) => t.includes('legacy-muted'))).toBe(true);
    expect(rowTexts.some((t) => t.includes('legacy-tuned'))).toBe(true);
    // Orphaned repoId falls back to repoId.slice(0, 8) ("abcdef12") so it can be reset.
    expect(rowTexts.some((t) => t.includes('abcdef12'))).toBe(true);
  });

  it('collapses uncustomized multi-project rows behind an accessible summary toggle and expands on click', async () => {
    mockProjects = [
      { repoId: 'r_one', project: 'seorak' },
      { repoId: 'r_two', project: 'atlas' },
    ];
    stored = settings({
      perProject: {
        r_two: {
          muted: false,
          overrides: {
            cost_spike: { enabled: false },
            long_session: { thresholds: { longSessionMinutes: 90 } },
          },
        },
      },
    });
    await mount();

    const rows = projectRows();
    expect(rows).toHaveLength(2);

    // r_one has 0 custom watches across a multi-project list -> collapsed by default.
    const toggleOne = rows[0]!.querySelector(
      '[aria-label="Customize watches for seorak"]',
    ) as HTMLButtonElement;
    expect(toggleOne.getAttribute('aria-expanded')).toBe('false');
    expect(toggleOne.textContent).toContain('Following global watches');
    expect(watchRows(rows[0]!)).toHaveLength(0);

    // r_two has 2 custom watches -> expanded by default with summary count.
    const toggleTwo = rows[1]!.querySelector(
      '[aria-label="Customize watches for atlas"]',
    ) as HTMLButtonElement;
    expect(toggleTwo.getAttribute('aria-expanded')).toBe('true');
    expect(toggleTwo.textContent).toContain('2 custom watches');
    expect(watchRows(rows[1]!)).toHaveLength(PROJECT_TUNABLE_SIGNAL_IDS.length);

    // Expanding r_one reveals its tunable watch rows.
    await click(toggleOne);
    expect(toggleOne.getAttribute('aria-expanded')).toBe('true');
    expect(watchRows(rows[0]!)).toHaveLength(PROJECT_TUNABLE_SIGNAL_IDS.length);
  });
});
