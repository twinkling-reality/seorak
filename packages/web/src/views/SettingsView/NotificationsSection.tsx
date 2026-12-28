import { useMemo, useState } from 'react';
import clsx from 'clsx';
import {
  SIGNAL_CATALOG,
  SIGNAL_IDS,
  DEFAULT_NOTIFICATION_SETTINGS,
  notificationAvailabilityExplanation,
  PROJECT_TUNABLE_SIGNAL_IDS,
  resolveNotificationAvailability,
  type NotificationSettings,
  type ProjectOverride,
  type SignalConfig,
  type SignalId,
} from '@seorak/types';
import {
  fetchNotificationSettings,
  updateNotificationSettings,
} from '../../lib/api.js';
import { currentDataPlane } from '../../lib/dataPlane.js';
import { usePollingStore } from '../../lib/stores/polling.js';
import { useSettingsSection } from '../../hooks/useSettingsSection.js';
import { useWorkspaceContext } from '../../lib/workspaceContext.js';
import AlertThresholdBound from './AlertThresholdBound.js';
import ProjectWatchOverride from './ProjectWatchOverride.js';
import {
  QUIET_HOURS_PROMPT,
  WATCH_PROMPTS,
  projectMutePrompt,
} from './alertSettingsCopy.js';
import styles from './SettingsView.module.css';

/*
 * Alert settings — per-signal on/off + thresholds, quiet hours, and per-project
 * mutes the worker reads when it evaluates the wedge. No read-only panels;
 * sections render only when they contain at least one control.
 *
 * Load, optimistic write, 401 read-only, and rollback are the shared
 * useSettingsSection machine; this file supplies the notifications family.
 *
 * Control visibility:
 *   - loading: status line only (no disabled switches that imply editability)
 *   - ready: profileRow toggles and inputs, active unless readOnly
 *   - demo: defaults in-memory, changes flip locally (no worker PUT)
 *   - unavailable (worker missing): one reason line, no toggles
 *   - readOnly (401 on write): controls stay visible but disabled, key hint shown
 */

const FALLBACK_TIMEZONES = [
  'UTC',
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Kolkata',
  'Asia/Tokyo',
  'Australia/Sydney',
];

function getSupportedTimeZones(): string[] {
  let list: string[] = FALLBACK_TIMEZONES;
  try {
    const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] })
      .supportedValuesOf?.('timeZone');
    if (Array.isArray(supported) && supported.length > 0) {
      list = supported;
    }
  } catch {
    list = FALLBACK_TIMEZONES;
  }
  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (tz: string | undefined) => {
    if (!tz || seen.has(tz)) return;
    seen.add(tz);
    ordered.push(tz);
  };
  push('UTC');
  try {
    push(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    // ignore
  }
  for (const tz of list) push(tz);
  return ordered;
}

const TIMEZONES = getSupportedTimeZones();

function effectiveThreshold(config: SignalConfig | undefined, key: string, fallback: number): number {
  return config?.thresholds?.[key] ?? fallback;
}

function thresholdMetaFor(id: SignalId, key: string) {
  return SIGNAL_CATALOG[id].thresholds.find((t) => t.key === key);
}

function isThresholdValueValid(id: SignalId, key: string, value: number): boolean {
  const meta = thresholdMetaFor(id, key);
  if (!Number.isFinite(value) || value <= 0) return false;
  if (meta?.min !== undefined && value < meta.min) return false;
  if (meta?.max !== undefined && value > meta.max) return false;
  if (meta?.integer && !Number.isInteger(value)) return false;
  return true;
}

function countCustomProjectWatches(entry: ProjectOverride | undefined): number {
  if (!entry?.overrides) return 0;
  let count = 0;
  for (const id of PROJECT_TUNABLE_SIGNAL_IDS) {
    const ov = entry.overrides[id];
    if (!ov) continue;
    const hasThresholds = ov.thresholds !== undefined && Object.keys(ov.thresholds).length > 0;
    if (typeof ov.enabled === 'boolean' || typeof ov.alwaysNotify === 'boolean' || hasThresholds) {
      count += 1;
    }
  }
  return count;
}

function hasActiveProjectCustomization(entry: ProjectOverride | undefined): boolean {
  if (!entry) return false;
  if (entry.muted) return true;
  if (!entry.overrides) return false;
  return Object.values(entry.overrides).some((ov) => {
    if (!ov) return false;
    if (typeof ov.enabled === 'boolean') return true;
    if (typeof ov.alwaysNotify === 'boolean') return true;
    return ov.thresholds !== undefined && Object.keys(ov.thresholds).length > 0;
  });
}

interface OverviewProjectEntry {
  repoId: string;
  project: string;
  archived?: boolean;
}

interface SettingsProjectRow {
  repoId: string;
  projectLabel: string;
  archived: boolean;
  orphaned: boolean;
}

interface Props {
  initialData?: NotificationSettings | null;
  onSettingsChange?: (settings: NotificationSettings) => void;
}

export default function NotificationsSection({ initialData = null, onSettingsChange }: Props) {
  const workspace = useWorkspaceContext();
  const isLocalPlane = currentDataPlane()?.descriptor.authority === 'local';
  const [expandedRepos, setExpandedRepos] = useState<Record<string, boolean>>({});
  const { state, applyChange } = useSettingsSection<NotificationSettings>({
    load: fetchNotificationSettings,
    initialData,
    demoData: DEFAULT_NOTIFICATION_SETTINGS,
    unavailableReason: isLocalPlane
      ? 'Local plane unreachable. Notification controls need a running Seorak daemon.'
      : 'Worker unreachable. Notification controls need a running worker.',
    readOnlyNote:
      "This access token can read this worker, but it can't change notification settings. Sign in with the worker's owner token to make changes here.",
    logLabel: 'notification settings',
    onChange: onSettingsChange,
  });

  const overview = usePollingStore((s) => s.overviewData);
  const projects = (overview?.usage.projects as OverviewProjectEntry[] | undefined) ?? [];
  const availability = useMemo(
    () =>
      resolveNotificationAvailability(
        overview?.notificationAvailability,
        overview?.tools.byAgent ?? [],
        { machineLoad: (overview?.machine?.machines?.length ?? 0) > 0 },
      ),
    [overview],
  );

  function write(
    optimistic: NotificationSettings,
    patch: Parameters<typeof updateNotificationSettings>[0],
  ): void {
    if (state.kind !== 'ready') return;
    const prev = state.data;
    applyChange({
      optimistic,
      write: () => updateNotificationSettings(patch),
      rollback: () => prev,
      savedNote: isLocalPlane
        ? 'Saved. Applied on the next local check.'
        : 'Saved. The worker applies this on the next evaluation.',
    });
  }

  function toggleSignal(id: SignalId): void {
    if (state.kind !== 'ready') return;
    const current = state.data.signals[id] ?? { enabled: SIGNAL_CATALOG[id].defaultEnabled };
    const nextConfig: SignalConfig = { ...current, enabled: !current.enabled };
    write(
      { ...state.data, signals: { ...state.data.signals, [id]: nextConfig } },
      { signals: { [id]: nextConfig } },
    );
  }

  function setThreshold(id: SignalId, key: string, raw: string): void {
    if (state.kind !== 'ready') return;
    const value = Number(raw);
    if (!isThresholdValueValid(id, key, value)) return;
    const current = state.data.signals[id] ?? { enabled: SIGNAL_CATALOG[id].defaultEnabled };
    const nextConfig: SignalConfig = {
      ...current,
      thresholds: { ...current.thresholds, [key]: value },
    };
    write(
      { ...state.data, signals: { ...state.data.signals, [id]: nextConfig } },
      { signals: { [id]: nextConfig } },
    );
  }

  function toggleAlwaysNotify(id: SignalId): void {
    if (state.kind !== 'ready') return;
    const meta = SIGNAL_CATALOG[id];
    const current = state.data.signals[id] ?? { enabled: meta.defaultEnabled };
    const currentAlways = current.alwaysNotify ?? meta.defaultAlwaysNotify;
    const nextConfig: SignalConfig = { ...current, alwaysNotify: !currentAlways };
    write(
      { ...state.data, signals: { ...state.data.signals, [id]: nextConfig } },
      { signals: { [id]: nextConfig } },
    );
  }

  function setQuietHours(next: NotificationSettings['quietHours']): void {
    if (state.kind !== 'ready') return;
    write({ ...state.data, quietHours: next }, { quietHours: next });
  }

  function toggleProjectMute(repoId: string): void {
    if (state.kind !== 'ready' || !repoId) return;
    const current = state.data.perProject[repoId];
    const nextOverride = { ...current, muted: !current?.muted };
    write(
      { ...state.data, perProject: { ...state.data.perProject, [repoId]: nextOverride } },
      { perProject: { [repoId]: nextOverride } },
    );
  }

  /**
   * Write one per-project override, as two different shapes of the same edit.
   *
   * The optimistic value is the settings object as it will BE, with removed keys
   * genuinely gone, because that is what the page has to render immediately. The
   * patch is the settings object as it must be SAID: the worker deep-merges, so
   * omitting a key means "leave it alone" and a removal has to be spelled `null`.
   * Building one from the other would lose exactly the edit that matters — the
   * per-project override that goes back to inherited.
   */
  function writeProjectOverride(
    repoId: string,
    id: SignalId,
    next: Partial<SignalConfig>,
    tombstones: Record<string, unknown>,
  ): void {
    if (state.kind !== 'ready' || !repoId) return;
    setExpandedRepos((prev) => (prev[repoId] === true ? prev : { ...prev, [repoId]: true }));
    const project = state.data.perProject[repoId];
    const muted = project?.muted ?? false;

    const overrides = { ...project?.overrides };
    if (Object.keys(next).length > 0) overrides[id] = next;
    else delete overrides[id];
    const optimisticProject =
      Object.keys(overrides).length > 0 ? { muted, overrides } : { muted };

    // `null` on the signal itself when nothing of it survives; otherwise the
    // surviving fields plus a tombstone per removed one.
    const signalPatch =
      Object.keys(next).length > 0 ? { ...next, ...tombstones } : null;

    write(
      {
        ...state.data,
        perProject: { ...state.data.perProject, [repoId]: optimisticProject },
      },
      { perProject: { [repoId]: { muted, overrides: { [id]: signalPatch } } } },
    );
  }

  function setProjectEnabled(repoId: string, id: SignalId, value: boolean | undefined): void {
    if (state.kind !== 'ready') return;
    const current = state.data.perProject[repoId]?.overrides?.[id] ?? {};
    const next = { ...current };
    if (value === undefined) delete next.enabled;
    else next.enabled = value;
    writeProjectOverride(repoId, id, next, value === undefined ? { enabled: null } : {});
  }

  function setProjectThreshold(
    repoId: string,
    id: SignalId,
    key: string,
    value: number | undefined,
  ): void {
    if (state.kind !== 'ready') return;
    if (value !== undefined && !isThresholdValueValid(id, key, value)) {
      return;
    }
    const current = state.data.perProject[repoId]?.overrides?.[id] ?? {};
    const thresholds = { ...current.thresholds };
    if (value === undefined) delete thresholds[key];
    else thresholds[key] = value;
    const next = { ...current };
    if (Object.keys(thresholds).length > 0) next.thresholds = thresholds;
    else delete next.thresholds;
    // A cleared threshold is a tombstone on the KEY, not on the thresholds
    // object: the signal's other bounds must survive it.
    writeProjectOverride(
      repoId,
      id,
      next,
      value === undefined ? { thresholds: { [key]: null } } : {},
    );
  }

  function toggleWorkspaceDelivery(): void {
    if (state.kind !== 'ready') return;
    const workspaceDelivery =
      state.data.workspaceDelivery === 'everyone'
        ? 'responsible'
        : 'everyone';
    write(
      { ...state.data, workspaceDelivery },
      { workspaceDelivery },
    );
  }

  const settings = state.kind === 'ready' ? state.data : DEFAULT_NOTIFICATION_SETTINGS;
  const controlsDisabled = state.kind !== 'ready' || state.readOnly;
  const quiet = settings.quietHours;

  const projectRows: SettingsProjectRow[] = [];
  const seenRepoIds = new Set<string>();
  for (const p of projects) {
    if (!p.repoId || seenRepoIds.has(p.repoId)) continue;
    seenRepoIds.add(p.repoId);
    const storedEntry = settings.perProject[p.repoId];
    if (p.archived && !hasActiveProjectCustomization(storedEntry)) continue;
    projectRows.push({
      repoId: p.repoId,
      projectLabel: p.project || p.repoId.slice(0, 8),
      archived: Boolean(p.archived),
      orphaned: false,
    });
  }
  for (const [repoId, entry] of Object.entries(settings.perProject)) {
    if (!repoId || seenRepoIds.has(repoId)) continue;
    if (!hasActiveProjectCustomization(entry)) continue;
    seenRepoIds.add(repoId);
    projectRows.push({
      repoId,
      projectLabel: repoId.slice(0, 8),
      archived: false,
      orphaned: true,
    });
  }

  if (state.kind === 'unavailable') {
    return <span className={styles.settingsUnavailable}>{state.reason}</span>;
  }

  if (state.kind === 'loading') {
    return <span className={styles.notifyEmpty}>Loading…</span>;
  }

  return (
    <div className={styles.settingsPanel} data-testid="alerts-controls">
      {SIGNAL_IDS.map((id) => {
        const meta = SIGNAL_CATALOG[id];
        const config = settings.signals[id];
        const enabled = config?.enabled ?? meta.defaultEnabled;
        const watchAvailability = availability.signals[id];
        const canFire = watchAvailability.state === 'available';
        const effectiveEnabled = enabled && canFire;
        const availabilityCopy = notificationAvailabilityExplanation(
          id,
          watchAvailability.state,
        );
        return (
          <div
            key={id}
            className={styles.settingsRowGroup}
            data-testid="alerts-watch-row"
            data-availability={watchAvailability.state}
          >
            <button
              type="button"
              className={styles.settingsRow}
              role="switch"
              aria-checked={effectiveEnabled}
              aria-label={`${meta.label} notifications`}
              disabled={controlsDisabled || !canFire}
              onClick={() => toggleSignal(id)}
            >
              <span className={styles.settingsRowLabel}>{WATCH_PROMPTS[id]}</span>
              <span
                className={clsx(
                  styles.settingsRowSwitch,
                  effectiveEnabled && styles.settingsRowSwitchOn,
                )}
                aria-hidden
              />
            </button>
            {availabilityCopy ? (
              <div className={styles.settingsRowDetail}>{availabilityCopy}</div>
            ) : null}
            {effectiveEnabled && (meta.thresholds.length > 0 || quiet.enabled) ? (
              <div className={styles.settingsRowDetail}>
                {meta.thresholds.map((t) => (
                  <AlertThresholdBound
                    key={t.key}
                    signalId={id}
                    signalLabel={meta.label}
                    thresholdKey={t.key}
                    thresholdLabel={t.label}
                    unit={t.unit}
                    min={t.min}
                    max={t.max}
                    integer={t.integer}
                    step={t.step}
                    value={effectiveThreshold(config, t.key, t.default)}
                    disabled={controlsDisabled || !canFire}
                    onChange={(raw) => setThreshold(id, t.key, raw)}
                  />
                ))}
                {quiet.enabled ? (
                  <div className={styles.settingsBoundRow}>
                    <button
                      type="button"
                      className={clsx(
                        styles.quietBypassToggle,
                        (config?.alwaysNotify ?? meta.defaultAlwaysNotify) &&
                          styles.quietBypassToggleOn,
                      )}
                      aria-pressed={config?.alwaysNotify ?? meta.defaultAlwaysNotify}
                      disabled={controlsDisabled || !canFire}
                      onClick={() => toggleAlwaysNotify(id)}
                    >
                      {(config?.alwaysNotify ?? meta.defaultAlwaysNotify)
                        ? 'Breaks Through Quiet Hours'
                        : 'Held During Quiet Hours'}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}

      {workspace?.mode === 'workspace' ? (
        <div className={styles.settingsRowGroup} data-testid="alerts-workspace-delivery-row">
          <button
            type="button"
            className={styles.settingsRow}
            role="switch"
            aria-checked={settings.workspaceDelivery === 'everyone'}
            aria-label="Notify everyone in this workspace"
            disabled={controlsDisabled}
            onClick={toggleWorkspaceDelivery}
          >
            <span className={styles.settingsRowLabel}>
              Notify everyone when shared work needs attention
            </span>
            <span
              className={clsx(
                styles.settingsRowSwitch,
                settings.workspaceDelivery === 'everyone' &&
                  styles.settingsRowSwitchOn,
              )}
              aria-hidden
            />
          </button>
          <div className={styles.settingsRowDetail}>
            By default, only the person responsible for the session is notified.
          </div>
        </div>
      ) : null}

      <div className={styles.settingsRowGroup} data-testid="alerts-quiet-row">
        <button
          type="button"
          className={styles.settingsRow}
          role="switch"
          aria-checked={quiet.enabled}
          aria-label="Quiet hours"
          disabled={controlsDisabled}
          onClick={() => setQuietHours({ ...quiet, enabled: !quiet.enabled })}
        >
          <span className={styles.settingsRowLabel}>{QUIET_HOURS_PROMPT}</span>
          <span
            className={clsx(styles.settingsRowSwitch, quiet.enabled && styles.settingsRowSwitchOn)}
            aria-hidden
          />
        </button>
        {quiet.enabled ? (
          <div className={styles.settingsRowDetail}>
            <div className={styles.settingsBoundFields}>
              <label className={styles.settingsBoundRow}>
                <span className={styles.settingsBoundLead}>From</span>
                <span className={clsx(styles.settingsBoundChip, styles.settingsBoundChipWide)}>
                  <input
                    type="time"
                    className={styles.settingsBoundTime}
                    value={quiet.start}
                    disabled={controlsDisabled}
                    aria-label="Quiet hours start"
                    onChange={(e) => setQuietHours({ ...quiet, start: e.target.value })}
                  />
                </span>
              </label>
              <label className={styles.settingsBoundRow}>
                <span className={styles.settingsBoundLead}>To</span>
                <span className={clsx(styles.settingsBoundChip, styles.settingsBoundChipWide)}>
                  <input
                    type="time"
                    className={styles.settingsBoundTime}
                    value={quiet.end}
                    disabled={controlsDisabled}
                    aria-label="Quiet hours end"
                    onChange={(e) => setQuietHours({ ...quiet, end: e.target.value })}
                  />
                </span>
              </label>
              <label className={styles.settingsBoundRow}>
                <span className={styles.settingsBoundLead}>In</span>
                <span
                  className={clsx(
                    styles.settingsBoundChip,
                    styles.settingsBoundChipWide,
                    styles.settingsBoundChipSelect,
                  )}
                >
                  <select
                    className={styles.settingsBoundSelect}
                    value={quiet.tz}
                    disabled={controlsDisabled}
                    aria-label="Quiet hours timezone"
                    onChange={(e) => setQuietHours({ ...quiet, tz: e.target.value })}
                  >
                    {TIMEZONES.includes(quiet.tz) ? null : (
                      <option value={quiet.tz}>{quiet.tz}</option>
                    )}
                    {TIMEZONES.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                  </select>
                </span>
              </label>
            </div>
          </div>
        ) : null}
      </div>

      {projectRows.map((p) => {
        const storedProject = settings.perProject[p.repoId];
        const muted = storedProject?.muted ?? false;
        const { projectLabel } = p;
        const customCount = countCustomProjectWatches(storedProject);
        const defaultExpanded = projectRows.length <= 1 || customCount > 0;
        const expanded = expandedRepos[p.repoId] ?? defaultExpanded;
        const summaryText =
          customCount === 0
            ? 'Following global watches'
            : `${customCount} custom ${customCount === 1 ? 'watch' : 'watches'}`;

        return (
          <div key={p.repoId} className={styles.settingsRowGroup} data-testid="alerts-project-row">
            <button
              type="button"
              className={styles.settingsRow}
              role="switch"
              aria-checked={muted}
              aria-label={`Mute ${projectLabel}`}
              disabled={controlsDisabled}
              onClick={() => toggleProjectMute(p.repoId)}
            >
              <span className={styles.settingsRowLabel}>
                {projectMutePrompt(projectLabel)}
                {p.archived ? <span className={styles.settingsRowMeta}>archived</span> : null}
              </span>
              <span
                className={clsx(styles.settingsRowSwitch, muted && styles.settingsRowSwitchOn)}
                aria-hidden
              />
            </button>
            {/* Mute is the master, so while it is on every control below it is
                dead. The phone hides them for that reason and so does this: no
                control on this page does nothing. */}
            {muted ? null : (
              <div className={styles.settingsRowDetail}>
                <button
                  type="button"
                  className={styles.projectWatchToggle}
                  aria-expanded={expanded}
                  aria-controls={`project-watches-${p.repoId}`}
                  aria-label={`Customize watches for ${projectLabel}`}
                  data-testid="alerts-project-customize"
                  onClick={() =>
                    setExpandedRepos((prev) => ({ ...prev, [p.repoId]: !expanded }))
                  }
                >
                  <span className={styles.projectWatchSummary}>{summaryText}</span>
                  <span className={styles.projectWatchAction}>
                    {expanded ? 'Hide Watches' : 'Customize Watches'}
                  </span>
                </button>
                {expanded ? (
                  <div
                    id={`project-watches-${p.repoId}`}
                    className={styles.projectWatchList}
                  >
                    {PROJECT_TUNABLE_SIGNAL_IDS.map((id) => (
                      <ProjectWatchOverride
                        key={id}
                        repoId={p.repoId}
                        projectLabel={projectLabel}
                        signalId={id}
                        settings={settings}
                        watchAvailability={availability.signals[id]}
                        disabled={controlsDisabled}
                        onEnable={setProjectEnabled}
                        onThreshold={setProjectThreshold}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            )}
          </div>
        );
      })}

      {state.note ? <span className={styles.feedback}>{state.note}</span> : null}
    </div>
  );
}
