import type { ChangeEvent } from 'react';
import type {
  OwnerPublicationManifest,
  OwnerPublicationProjectSelection,
  OwnerPublicationTokenUsageSelection,
  PublicationEvidenceRangeDays,
  PublicationSurface,
  PublicationTokenUsageRangeDays,
  PublicProjectEvidenceField,
  PublicProjectValues,
  PublicTokenUsageField,
} from '@seorak/types';
import OutlineActionButton from '../../components/controls/OutlineActionButton.js';
import type { PublicPresenceProjectOption } from '../../lib/publicationApi.js';
import {
  projectTokenUsageSvgUrl,
  tokenUsageHtmlSnippet,
  tokenUsageReadmeSnippet,
} from '../../lib/publicDirectoryOrigin.js';
import {
  EVIDENCE_FIELDS,
  EVIDENCE_LABELS,
  SURFACES,
  SURFACE_COPY,
  TOKEN_USAGE_FIELD_LABELS,
  TOKEN_USAGE_FIELDS,
  presentProjectFields,
  slugFor,
} from './publicPresenceDraft.js';
import styles from './PublicPresenceSection.module.css';

export interface PublicPresenceProjectsPanelProps {
  draft: OwnerPublicationManifest;
  availableProjects: readonly PublicPresenceProjectOption[];
  projectLabels: Map<string, string>;
  appliedPublicly: boolean;
  onToggleProject: (option: PublicPresenceProjectOption, enabled: boolean) => void;
  onUpdateProject: (
    sourceProjectId: string,
    update: (selection: OwnerPublicationProjectSelection) => OwnerPublicationProjectSelection,
  ) => void;
  onUpdateProjectValue: (
    sourceProjectId: string,
    field: keyof PublicProjectValues,
    value: string,
  ) => void;
  onUpdateProjectTechnologies: (sourceProjectId: string, value: string) => void;
  onSetProjectSurface: (
    selection: OwnerPublicationProjectSelection,
    surface: PublicationSurface,
    enabled: boolean,
  ) => void;
  onSetProjectField: (
    selection: OwnerPublicationProjectSelection,
    surface: PublicationSurface,
    field: keyof PublicProjectValues,
    enabled: boolean,
  ) => void;
  onSetProjectEvidence: (
    selection: OwnerPublicationProjectSelection,
    surface: PublicationSurface,
    field: PublicProjectEvidenceField,
    enabled: boolean,
  ) => void;
  onToggleProjectTokenUsage: (sourceProjectId: string, enabled: boolean) => void;
  onUpdateProjectTokenUsage: (
    sourceProjectId: string,
    patch: Partial<Omit<OwnerPublicationTokenUsageSelection, 'grants'>>,
  ) => void;
  onSetProjectTokenUsageSurface: (
    sourceProjectId: string,
    surface: Exclude<PublicationSurface, 'search'>,
    enabled: boolean,
  ) => void;
  onSetProjectTokenUsageField: (
    sourceProjectId: string,
    surface: Exclude<PublicationSurface, 'search'>,
    field: PublicTokenUsageField,
    enabled: boolean,
  ) => void;
  onCopyText: (label: string, value: string) => Promise<void>;
}

export default function PublicPresenceProjectsPanel({
  draft,
  availableProjects,
  projectLabels,
  appliedPublicly,
  onToggleProject,
  onUpdateProject,
  onUpdateProjectValue,
  onUpdateProjectTechnologies,
  onSetProjectSurface,
  onSetProjectField,
  onSetProjectEvidence,
  onToggleProjectTokenUsage,
  onUpdateProjectTokenUsage,
  onSetProjectTokenUsageSurface,
  onSetProjectTokenUsageField,
  onCopyText,
}: PublicPresenceProjectsPanelProps) {
  return (
    <fieldset className={styles.card}>
      <legend>Projects and evidence</legend>
      <p className={styles.help}>
        Internal project IDs stay private. Visitors see only the public slug and fields below.
      </p>
      {availableProjects.length === 0 ? (
        <p className={styles.empty}>No captured projects are available to select.</p>
      ) : (
        <div className={styles.choiceList}>
          {availableProjects.map((option) => {
            const checked = draft.projects.some(
              (project) => project.sourceProjectId === option.sourceProjectId,
            );
            return (
              <label className={styles.choice} key={option.sourceProjectId}>
                <input
                  name={`project-${slugFor(option.label)}`}
                  type="checkbox"
                  checked={checked}
                  onChange={(event) => onToggleProject(option, event.target.checked)}
                />
                <span>
                  <strong>{option.label}</strong>
                </span>
              </label>
            );
          })}
        </div>
      )}
      <div className={styles.projectList}>
        {draft.projects.map((selection) => (
          <fieldset className={styles.projectCard} key={selection.sourceProjectId}>
            <legend>{projectLabels.get(selection.sourceProjectId) ?? 'Selected project'}</legend>
            <div className={styles.gridTwo}>
              <label>
                <span>Public project slug</span>
                <input
                  name={`project-slug-${slugFor(projectLabels.get(selection.sourceProjectId) ?? 'selected')}`}
                  value={selection.projectSlug}
                  onChange={(event) =>
                    onUpdateProject(selection.sourceProjectId, (current) => ({
                      ...current,
                      projectSlug: event.target.value.toLowerCase(),
                    }))
                  }
                />
              </label>
              <label>
                <span>Public name</span>
                <input
                  value={selection.project.name ?? ''}
                  onChange={(event) =>
                    onUpdateProjectValue(selection.sourceProjectId, 'name', event.target.value)
                  }
                />
              </label>
              <label className={styles.spanTwo}>
                <span>Public summary</span>
                <textarea
                  value={selection.project.summary ?? ''}
                  onChange={(event) =>
                    onUpdateProjectValue(selection.sourceProjectId, 'summary', event.target.value)
                  }
                  rows={3}
                />
              </label>
              <label>
                <span>Role</span>
                <input
                  value={selection.project.role ?? ''}
                  onChange={(event) =>
                    onUpdateProjectValue(selection.sourceProjectId, 'role', event.target.value)
                  }
                />
              </label>
              <label>
                <span>Technologies (comma separated)</span>
                <input
                  value={selection.project.technologies?.join(', ') ?? ''}
                  onChange={(event) =>
                    onUpdateProjectTechnologies(selection.sourceProjectId, event.target.value)
                  }
                />
              </label>
              <label>
                <span>Started</span>
                <input
                  type="date"
                  value={selection.project.startedOn ?? ''}
                  onChange={(event) =>
                    onUpdateProjectValue(selection.sourceProjectId, 'startedOn', event.target.value)
                  }
                />
              </label>
              <label>
                <span>Ended</span>
                <input
                  type="date"
                  value={selection.project.endedOn ?? ''}
                  onChange={(event) =>
                    onUpdateProjectValue(selection.sourceProjectId, 'endedOn', event.target.value)
                  }
                />
              </label>
              <label>
                <span>Project URL</span>
                <input
                  type="url"
                  value={selection.project.projectUrl ?? ''}
                  onChange={(event) =>
                    onUpdateProjectValue(
                      selection.sourceProjectId,
                      'projectUrl',
                      event.target.value,
                    )
                  }
                />
              </label>
              <label>
                <span>Source URL</span>
                <input
                  type="url"
                  value={selection.project.sourceUrl ?? ''}
                  onChange={(event) =>
                    onUpdateProjectValue(selection.sourceProjectId, 'sourceUrl', event.target.value)
                  }
                />
              </label>
              <label>
                <span>Evidence window</span>
                <select
                  value={selection.evidence.rangeDays}
                  onChange={(event) =>
                    onUpdateProject(selection.sourceProjectId, (current) => ({
                      ...current,
                      evidence: {
                        ...current.evidence,
                        rangeDays: Number(event.target.value) as PublicationEvidenceRangeDays,
                      },
                    }))
                  }
                >
                  <option value={7}>7 days</option>
                  <option value={30}>30 days</option>
                  <option value={90}>90 days</option>
                </select>
              </label>
              <label>
                <span>Unavailable evidence</span>
                <select
                  value={selection.evidence.unavailable}
                  onChange={(event) =>
                    onUpdateProject(selection.sourceProjectId, (current) => ({
                      ...current,
                      evidence: {
                        ...current.evidence,
                        unavailable: event.target.value as typeof current.evidence.unavailable,
                      },
                    }))
                  }
                >
                  <option value="publish-unavailable">Show it as unavailable</option>
                  <option value="refuse">Stop publication</option>
                </select>
              </label>
            </div>
            <div className={styles.choiceList}>
              {SURFACES.map((surface) => {
                const grant = selection.grants[surface];
                return (
                  <div className={styles.subpanel} key={surface}>
                    <label className={styles.choice}>
                      <input
                        type="checkbox"
                        checked={grant.enabled}
                        disabled={!draft.grants[surface].enabled}
                        onChange={(event) =>
                          onSetProjectSurface(selection, surface, event.target.checked)
                        }
                      />
                      <span>
                        <strong>{SURFACE_COPY[surface].label}</strong>
                      </span>
                    </label>
                    {grant.enabled ? (
                      <>
                        <div
                          className={styles.inlineChoices}
                          aria-label={`${surface} project fields`}
                        >
                          {presentProjectFields(selection.project).map((field) => (
                            <label key={field}>
                              <input
                                type="checkbox"
                                checked={grant.fields.includes(field)}
                                onChange={(event) =>
                                  onSetProjectField(selection, surface, field, event.target.checked)
                                }
                              />
                              {field}
                            </label>
                          ))}
                        </div>
                        <div
                          className={styles.evidenceChoices}
                          aria-label={`${surface} project evidence`}
                        >
                          {EVIDENCE_FIELDS.map((field) => (
                            <label key={field}>
                              <input
                                type="checkbox"
                                checked={grant.evidence.includes(field)}
                                onChange={(event) =>
                                  onSetProjectEvidence(
                                    selection,
                                    surface,
                                    field,
                                    event.target.checked,
                                  )
                                }
                              />
                              {EVIDENCE_LABELS[field]}
                            </label>
                          ))}
                        </div>
                      </>
                    ) : null}
                  </div>
                );
              })}
            </div>
            <div className={styles.subpanel}>
              <label className={styles.choice}>
                <input
                  name={`project-token-usage-${slugFor(projectLabels.get(selection.sourceProjectId) ?? 'selected')}`}
                  type="checkbox"
                  checked={selection.tokenUsage !== null}
                  onChange={(event) =>
                    onToggleProjectTokenUsage(selection.sourceProjectId, event.target.checked)
                  }
                />
                <span>
                  <strong>Publish this project&apos;s token usage</strong>
                  <small>
                    Uses its own window. Search stays off. Enable web for README embeds.
                  </small>
                </span>
              </label>
              {selection.tokenUsage ? (
                <>
                  <div className={styles.gridTwo}>
                    <label>
                      <span>Usage window</span>
                      <select
                        name={`project-token-usage-range-${slugFor(selection.projectSlug)}`}
                        value={selection.tokenUsage.rangeDays}
                        onChange={(event: ChangeEvent<HTMLSelectElement>) =>
                          onUpdateProjectTokenUsage(selection.sourceProjectId, {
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
                        value={selection.tokenUsage.unavailable}
                        onChange={(event) =>
                          onUpdateProjectTokenUsage(selection.sourceProjectId, {
                            unavailable: event.target
                              .value as OwnerPublicationTokenUsageSelection['unavailable'],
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
                      const grant = selection.tokenUsage!.grants[surface];
                      return (
                        <div className={styles.subpanel} key={surface}>
                          <label className={styles.choice}>
                            <input
                              type="checkbox"
                              checked={grant.enabled}
                              disabled={!draft.grants[surface].enabled}
                              onChange={(event) =>
                                onSetProjectTokenUsageSurface(
                                  selection.sourceProjectId,
                                  surface,
                                  event.target.checked,
                                )
                              }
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
                                      onSetProjectTokenUsageField(
                                        selection.sourceProjectId,
                                        surface,
                                        field,
                                        event.target.checked,
                                      )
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
                  {(() => {
                    const projectEmbedUrl = selection.tokenUsage.grants.web.enabled
                      ? projectTokenUsageSvgUrl(draft.profileSlug, selection.projectSlug, {
                          days: selection.tokenUsage.rangeDays,
                        })
                      : null;
                    if (appliedPublicly && projectEmbedUrl) {
                      return (
                        <div className={styles.embedPanel}>
                          <p className={styles.help}>
                            Project embed URL after the applied public version.
                          </p>
                          <code className={styles.embedUrl}>{projectEmbedUrl}</code>
                          <div className={styles.embedActions}>
                            <OutlineActionButton
                              size="sm"
                              onClick={() =>
                                void onCopyText(
                                  'README snippet',
                                  tokenUsageReadmeSnippet(projectEmbedUrl),
                                )
                              }
                            >
                              Copy README snippet
                            </OutlineActionButton>
                            <OutlineActionButton
                              size="sm"
                              onClick={() =>
                                void onCopyText(
                                  'HTML snippet',
                                  tokenUsageHtmlSnippet(projectEmbedUrl),
                                )
                              }
                            >
                              Copy HTML
                            </OutlineActionButton>
                          </div>
                          <img
                            className={styles.embedPreview}
                            src={projectEmbedUrl}
                            alt="Seorak token usage"
                          />
                        </div>
                      );
                    }
                    if (selection.tokenUsage.grants.web.enabled) {
                      return (
                        <p className={styles.help}>
                          Preview and embed URLs appear after this version is publicly applied.
                        </p>
                      );
                    }
                    return null;
                  })()}
                </>
              ) : null}
            </div>
          </fieldset>
        ))}
      </div>
    </fieldset>
  );
}
