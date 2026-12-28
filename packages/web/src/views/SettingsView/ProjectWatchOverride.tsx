import { useEffect, useState } from 'react';
import SegmentedControl from '../../components/SegmentedControl/SegmentedControl.js';
import {
  SIGNAL_CATALOG,
  notificationAvailabilityExplanation,
  resolveProjectSignal,
  type InterventionThresholds,
  type NotificationSettings,
  type NotificationSignalAvailability,
  type SignalId,
} from '@seorak/types';
import { thresholdBoundLead, thresholdBoundTail } from './alertSettingsCopy.js';
import styles from './SettingsView.module.css';

/*
 * One watch's PER-PROJECT override, on the web.
 *
 * The controls here are deliberately not the global ones. A global threshold
 * always has a value, so `AlertThresholdBound` requires a number and commits one.
 * A per-project threshold has three states — inherit, or a number, or the watch
 * turned off for this repo alone — and "empty" is a real, storable choice rather
 * than a validation failure. Reusing the global input would have meant either a
 * number that cannot be cleared, or teaching the global control an inherit state
 * it has no use for. Mobile drew the same line for the same reason
 * (`ProjectThresholdInput` beside `ThresholdInput`), so the two surfaces split
 * this the same way.
 *
 * What is NOT re-decided here is the precedence. `resolveProjectSignal` in
 * @seorak/types answers what this project's value currently is and which layer
 * set it, and the worker's engine resolves through the same function, so the
 * number this page shows as inherited is the number that would actually fire.
 */

interface ThresholdProps {
  signalLabel: string;
  thresholdKey: keyof InterventionThresholds;
  thresholdLabel: string;
  unit: string;
  min?: number;
  max?: number;
  integer?: boolean;
  step?: number;
  signalId: SignalId;
  /** What this project uses today when it sets nothing of its own. */
  inherited: number;
  /** The stored per-project value, or undefined when it inherits. */
  override: number | undefined;
  disabled: boolean;
  onCommit: (value: number | undefined) => void;
}

function ProjectThresholdBound({
  signalLabel,
  thresholdKey,
  thresholdLabel,
  unit,
  min,
  max,
  integer,
  step,
  signalId,
  inherited,
  override,
  disabled,
  onCommit,
}: ThresholdProps) {
  const [draft, setDraft] = useState(override === undefined ? '' : String(override));

  // Re-seed when the stored value changes underneath (an optimistic write that
  // rolled back, or a reload), the same discipline AlertThresholdBound uses.
  useEffect(() => {
    setDraft(override === undefined ? '' : String(override));
  }, [override]);

  function commitDraft(): void {
    const trimmed = draft.trim();
    // Empty is the INHERIT choice, not a rejected number. Anything non-positive
    // or outside the catalog bounds is a rejection and re-seeds, matching the
    // coerce that would drop it anyway.
    if (trimmed === '') {
      setDraft('');
      if (override !== undefined) onCommit(undefined);
      return;
    }
    const parsed = Number(trimmed);
    const valid =
      Number.isFinite(parsed) &&
      parsed > 0 &&
      (min === undefined || parsed >= min) &&
      (max === undefined || parsed <= max) &&
      (!integer || Number.isInteger(parsed));
    if (!valid) {
      setDraft(override === undefined ? '' : String(override));
      return;
    }
    setDraft(String(parsed));
    if (parsed !== override) onCommit(parsed);
  }

  return (
    <div className={styles.settingsBoundRow}>
      <span className={styles.settingsBoundLead}>
        {thresholdBoundLead(signalId, thresholdKey)}
      </span>
      <span className={styles.settingsBoundChip}>
        <input
          type="number"
          className={styles.settingsBoundInput}
          min={min ?? 0}
          max={max}
          step={step ?? (integer ? 1 : 'any')}
          value={draft}
          disabled={disabled}
          placeholder={String(inherited)}
          aria-label={`${signalLabel} ${thresholdLabel} for this project`}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitDraft}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
        />
      </span>
      <span className={styles.settingsBoundTail}>
        {thresholdBoundTail(signalId, thresholdKey, unit)}
      </span>
      {override !== undefined ? (
        <button
          type="button"
          className={styles.projectThresholdReset}
          disabled={disabled}
          aria-label={`Reset ${signalLabel} ${thresholdLabel} for this project`}
          onClick={() => onCommit(undefined)}
        >
          Reset
        </button>
      ) : null}
    </div>
  );
}

interface Props {
  repoId: string;
  projectLabel: string;
  signalId: SignalId;
  settings: NotificationSettings;
  watchAvailability?: NotificationSignalAvailability;
  disabled: boolean;
  onEnable: (repoId: string, signalId: SignalId, value: boolean | undefined) => void;
  onThreshold: (
    repoId: string,
    signalId: SignalId,
    key: string,
    value: number | undefined,
  ) => void;
}

export default function ProjectWatchOverride({
  repoId,
  projectLabel,
  signalId,
  settings,
  watchAvailability,
  disabled,
  onEnable,
  onThreshold,
}: Props) {
  const meta = SIGNAL_CATALOG[signalId];
  const resolved = resolveProjectSignal(settings, repoId, signalId);
  const stored = settings.perProject[repoId]?.overrides?.[signalId];
  const globalEnabled = settings.signals[signalId]?.enabled ?? meta.defaultEnabled;
  const availabilityState = watchAvailability?.state ?? 'available';
  const canFire = availabilityState === 'available';
  const availabilityCopy = notificationAvailabilityExplanation(signalId, availabilityState);

  const choiceValue: 'inherit' | 'on' | 'off' =
    stored?.enabled === true ? 'on' : stored?.enabled === false ? 'off' : 'inherit';

  return (
    <div
      className={styles.projectWatch}
      data-testid="alerts-project-watch"
      data-availability={availabilityState}
    >
      {/* Name plus, when it will not fire, why — in one line, because a row whose
          inputs are absent needs its reason where the eye already is. The phone
          says the same two things the same way. */}
      <span className={styles.projectWatchName}>
        {meta.label}
        {resolved.enabled
          ? ''
          : resolved.enabledSource === 'project'
            ? ' (off for this project)'
            : ' (off globally)'}
      </span>

      <SegmentedControl<'inherit' | 'on' | 'off'>
        value={choiceValue}
        onChange={(next) =>
          onEnable(repoId, signalId, next === 'on' ? true : next === 'off' ? false : undefined)
        }
        role="radiogroup"
        size="sm"
        ariaLabel={`${meta.label} for ${projectLabel}`}
        options={[
          {
            value: 'inherit',
            label: `Inherit (${globalEnabled ? 'On' : 'Off'})`,
            disabled: disabled || !canFire,
          },
          { value: 'on', label: 'On', disabled: disabled || !canFire },
          { value: 'off', label: 'Off', disabled: disabled || !canFire },
        ]}
      />

      {availabilityCopy ? (
        <div className={styles.projectWatchNote}>{availabilityCopy}</div>
      ) : null}

      {/* A threshold on a watch that cannot fire here is a dead control, so it is
          not rendered — the same rule the phone applies. The reason is said out
          loud instead, because a row that silently loses its inputs reads as a
          bug. */}
      {canFire && resolved.enabled
        ? meta.thresholds.map((t) => (
            <ProjectThresholdBound
              key={t.key}
              signalId={signalId}
              signalLabel={meta.label}
              thresholdKey={t.key}
              thresholdLabel={t.label}
              unit={t.unit}
              min={t.min}
              max={t.max}
              integer={t.integer}
              step={t.step}
              inherited={
                // The value this project uses today with nothing of its own set:
                // the global stored number when there is one, else the catalog
                // default. Both surfaces read the same one number.
                settings.signals[signalId]?.thresholds?.[t.key] ?? t.default
              }
              override={stored?.thresholds?.[t.key]}
              disabled={disabled}
              onCommit={(value) => onThreshold(repoId, signalId, t.key, value)}
            />
          ))
        : null}
    </div>
  );
}
