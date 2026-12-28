import type { ChangeEvent } from 'react';
import type {
  OwnerPublicationActivitySelection,
  OwnerPublicationManifest,
  OwnerPublicationTokenUsageSelection,
  PublicationActivityRangeDays,
  PublicationSurface,
  PublicationTokenUsageRangeDays,
  PublicActivityField,
  PublicTokenUsageField,
} from '@seorak/types';
import OutlineActionButton from '../../components/controls/OutlineActionButton.js';
import {
  profileTokenUsageSvgUrl,
  publicDirectoryOrigin,
  tokenUsageHtmlSnippet,
  tokenUsageReadmeSnippet,
} from '../../lib/publicDirectoryOrigin.js';
import {
  ACTIVITY_FIELDS,
  SURFACE_COPY,
  TOKEN_USAGE_FIELD_LABELS,
  TOKEN_USAGE_FIELDS,
} from './publicPresenceDraft.js';
import styles from './PublicPresenceSection.module.css';

export interface PublicPresenceActivityAndTokensProps {
  draft: OwnerPublicationManifest;
  appliedPublicly: boolean;
  onToggleActivity: (enabled: boolean) => void;
  onUpdateActivity: (patch: Partial<Omit<OwnerPublicationActivitySelection, 'grants'>>) => void;
  onSetActivitySurface: (surface: Exclude<PublicationSurface, 'search'>, enabled: boolean) => void;
  onSetActivityField: (
    surface: Exclude<PublicationSurface, 'search'>,
    field: PublicActivityField,
    enabled: boolean,
  ) => void;
  onToggleTokenUsage: (enabled: boolean) => void;
  onUpdateTokenUsage: (patch: Partial<Omit<OwnerPublicationTokenUsageSelection, 'grants'>>) => void;
  onSetTokenUsageSurface: (surface: Exclude<PublicationSurface, 'search'>, enabled: boolean) => void;
  onSetTokenUsageField: (
    surface: Exclude<PublicationSurface, 'search'>,
    field: PublicTokenUsageField,
    enabled: boolean,
  ) => void;
  onCopyText: (label: string, value: string) => Promise<void>;
}

export default function PublicPresenceActivityAndTokens({
  draft,
  appliedPublicly,
  onToggleActivity,
  onUpdateActivity,
  onSetActivitySurface,
  onSetActivityField,
  onToggleTokenUsage,
  onUpdateTokenUsage,
  onSetTokenUsageSurface,
  onSetTokenUsageField,
  onCopyText,
}: PublicPresenceActivityAndTokensProps) {
  const directoryOrigin = publicDirectoryOrigin();
  const profileEmbedUrl = draft.tokenUsage?.grants.web.enabled
    ? profileTokenUsageSvgUrl(draft.profileSlug, { days: draft.tokenUsage.rangeDays })
    : null;

  return (
    <>
      <fieldset className={styles.card}>
        <legend>Activity calendar</legend>
        <label className={styles.choice}>
          <input
            name="activity-enabled"
            type="checkbox"
            checked={draft.activity !== null}
            onChange={(event) => onToggleActivity(event.target.checked)}
          />
          <span>
            <strong>Publish frozen activity</strong>
            <small>Distinct active sessions only, never tokens, cost, or output volume.</small>
          </span>
        </label>
        {draft.activity ? (
          <div className={styles.subpanel}>
            <div className={styles.gridTwo}>
              <label>
                <span>Timezone</span>
                <input
                  name="activity-timezone"
                  value={draft.activity.timeZone}
                  onChange={(event) => onUpdateActivity({ timeZone: event.target.value })}
                />
              </label>
              <label>
                <span>Calendar window</span>
                <select
                  name="activity-range"
                  value={draft.activity.rangeDays}
                  onChange={(event: ChangeEvent<HTMLSelectElement>) =>
                    onUpdateActivity({
                      rangeDays: Number(event.target.value) as PublicationActivityRangeDays,
                    })
                  }
                >
                  <option value={30}>30 days</option>
                  <option value={90}>90 days</option>
                  <option value={365}>365 days</option>
                </select>
              </label>
              <label>
                <span>Incomplete coverage</span>
                <select
                  name="activity-unavailable"
                  value={draft.activity.unavailable}
                  onChange={(event) =>
                    onUpdateActivity({
                      unavailable: event.target.value as OwnerPublicationActivitySelection['unavailable'],
                    })
                  }
                >
                  <option value="publish-unavailable">Show it as unavailable</option>
                  <option value="refuse">Stop publication</option>
                </select>
              </label>
            </div>
            <div className={styles.choiceList}>
              {(['web', 'api', 'mcp'] as const).map((surface) => {
                const grant = draft.activity!.grants[surface];
                return (
                  <div className={styles.subpanel} key={surface}>
                    <label className={styles.choice}>
                      <input
                        type="checkbox"
                        checked={grant.enabled}
                        disabled={!draft.grants[surface].enabled}
                        onChange={(event) => onSetActivitySurface(surface, event.target.checked)}
                      />
                      <span>
                        <strong>{SURFACE_COPY[surface].label}</strong>
                      </span>
                    </label>
                    {grant.enabled ? (
                      <div className={styles.inlineChoices}>
                        {ACTIVITY_FIELDS.map((field) => (
                          <label key={field}>
                            <input
                              type="checkbox"
                              checked={grant.fields.includes(field)}
                              onChange={(event) =>
                                onSetActivityField(surface, field, event.target.checked)
                              }
                            />
                            {field === 'calendar' ? 'Calendar' : 'Current streak'}
                          </label>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </fieldset>

      <fieldset className={styles.card}>
        <legend>Token usage</legend>
        <label className={styles.choice}>
          <input
            name="token-usage-enabled"
            type="checkbox"
            checked={draft.tokenUsage !== null}
            onChange={(event) => onToggleTokenUsage(event.target.checked)}
          />
          <span>
            <strong>Publish token usage</strong>
            <small>
              Frozen input and output tokens for a chosen window. Portable for README embeds.
              Never a productivity score.
            </small>
          </span>
        </label>
        {draft.tokenUsage ? (
          <div className={styles.subpanel}>
            <div className={styles.gridTwo}>
              <label>
                <span>Usage window</span>
                <select
                  name="token-usage-range"
                  value={draft.tokenUsage.rangeDays}
                  onChange={(event: ChangeEvent<HTMLSelectElement>) =>
                    onUpdateTokenUsage({
                      rangeDays: Number(event.target.value) as PublicationTokenUsageRangeDays,
                    })
                  }
                >
                  <option value={30}>30 days</option>
                  <option value={90}>90 days</option>
                </select>
              </label>
              <label>
                <span>Incomplete coverage</span>
                <select
                  name="token-usage-unavailable"
                  value={draft.tokenUsage.unavailable}
                  onChange={(event) =>
                    onUpdateTokenUsage({
                      unavailable: event.target.value as OwnerPublicationTokenUsageSelection['unavailable'],
                    })
                  }
                >
                  <option value="publish-unavailable">Show it as unavailable</option>
                  <option value="refuse">Stop publication</option>
                </select>
              </label>
            </div>
            <div className={styles.choiceList}>
              {(['web', 'api', 'mcp'] as const).map((surface) => {
                const grant = draft.tokenUsage!.grants[surface];
                return (
                  <div className={styles.subpanel} key={surface}>
                    <label className={styles.choice}>
                      <input
                        type="checkbox"
                        checked={grant.enabled}
                        disabled={!draft.grants[surface].enabled}
                        onChange={(event) => onSetTokenUsageSurface(surface, event.target.checked)}
                      />
                      <span>
                        <strong>{SURFACE_COPY[surface].label}</strong>
                      </span>
                    </label>
                    {grant.enabled ? (
                      <div className={styles.inlineChoices}>
                        {TOKEN_USAGE_FIELDS.map((field) => (
                          <label key={field}>
                            <input
                              type="checkbox"
                              checked={grant.fields.includes(field)}
                              onChange={(event) =>
                                onSetTokenUsageField(surface, field, event.target.checked)
                              }
                            />
                            {TOKEN_USAGE_FIELD_LABELS[field]}
                          </label>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
            {appliedPublicly && profileEmbedUrl ? (
              <div className={styles.embedPanel}>
                <p className={styles.help}>
                  Profile embed URL after the applied public version.
                </p>
                <code className={styles.embedUrl}>{profileEmbedUrl}</code>
                <div className={styles.embedActions}>
                  <OutlineActionButton
                    size="sm"
                    onClick={() =>
                      void onCopyText('README snippet', tokenUsageReadmeSnippet(profileEmbedUrl))
                    }
                  >
                    Copy README snippet
                  </OutlineActionButton>
                  <OutlineActionButton
                    size="sm"
                    onClick={() =>
                      void onCopyText('HTML snippet', tokenUsageHtmlSnippet(profileEmbedUrl))
                    }
                  >
                    Copy HTML
                  </OutlineActionButton>
                </div>
                <img
                  className={styles.embedPreview}
                  src={profileEmbedUrl}
                  alt="Seorak token usage"
                />
              </div>
            ) : draft.tokenUsage.grants.web.enabled ? (
              <p className={styles.help}>
                {directoryOrigin
                  ? 'Preview and embed URLs appear after this version is publicly applied.'
                  : 'Preview and embed URLs need a configured public directory origin after publish.'}
              </p>
            ) : null}
          </div>
        ) : null}
      </fieldset>
    </>
  );
}
