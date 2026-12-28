import clsx from 'clsx';
import { useState, type CSSProperties, type ReactNode } from 'react';
import { projectHues } from '@seorak/types';
import { markProjectIconFailed, useProjectIconUrl } from '../../lib/projectIconsApi.js';

import styles from './ProjectSquircle.module.css';

export type ProjectSquircleSize = 'xs' | 'sm' | 'md';

const SIZE_CLASS: Record<ProjectSquircleSize, string> = {
  xs: styles.sizeXs,
  sm: styles.sizeSm,
  md: styles.sizeMd,
};

/** Stable hash input for project identity marks: repoId when present, else display name. */
export function projectSquircleKey(repoId?: string | null, project?: string | null): string {
  return repoId || project || 'unknown';
}

function isUnscopedProject(label?: string | null, projectKey?: string): boolean {
  const text = (label ?? projectKey ?? '').trim().toLowerCase();
  return text === '' || text === 'unknown' || text === 'outside a repo' || text === 'no repo';
}

/**
 * Derive an honest 1- or 2-character typographic monogram directly from the
 * project's real display name (never an arbitrary symbol).
 */
export function projectMonogram(
  label: string | null | undefined,
  projectKey: string,
  singleChar = false,
): string {
  if (isUnscopedProject(label, projectKey)) return '~';
  const raw = (label && label.trim().length > 0 ? label : projectKey).trim();
  const words = raw
    .split(/[\s._/-]+/)
    .map((w) => w.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, ''))
    .filter((w) => w.length > 0);

  if (words.length === 0) return '~';
  if (singleChar) return words[0]!.charAt(0).toUpperCase();

  if (words.length >= 2) {
    return `${words[0]!.charAt(0)}${words[1]!.charAt(0)}`.toUpperCase();
  }

  const single = words[0]!;
  for (let i = 1; i < single.length; i += 1) {
    const ch = single.charAt(i);
    if (ch >= 'A' && ch <= 'Z') {
      return `${single.charAt(0)}${ch}`.toUpperCase();
    }
  }
  return single.slice(0, 2).toUpperCase();
}

function nodeToText(node: ReactNode): string | null {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return null;
}

export default function ProjectSquircle({
  projectKey,
  label,
  size = 'sm',
  active = false,
  className,
  style,
}: {
  /** repoId preferred; project display name is an acceptable fallback for the color hash. */
  projectKey: string;
  /** Project display name used to derive the honest typographic monogram fallback. */
  label?: string | null;
  size?: ProjectSquircleSize;
  active?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  const unscoped = isUnscopedProject(label, projectKey);
  const { baseHue } = projectHues(projectKey);
  const glyph = projectMonogram(label, projectKey, false);
  const iconUrl = useProjectIconUrl(unscoped ? null : projectKey);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const iconReady = iconUrl !== null && loadedUrl === iconUrl;

  return (
    <span
      className={clsx(
        styles.projectSquircle,
        SIZE_CLASS[size],
        unscoped && styles.unscoped,
        iconReady && styles.hasIcon,
        active && styles.active,
        className,
      )}
      style={unscoped ? style : ({ ...style, '--mark-hue': baseHue } as CSSProperties)}
      data-unscoped={unscoped ? 'true' : undefined}
      data-icon-loaded={iconReady ? 'true' : undefined}
      aria-hidden="true"
    >
      <span className={clsx(styles.monogram, iconReady && styles.monogramHidden)}>{glyph}</span>
      {iconUrl ? (
        <img
          src={iconUrl}
          alt=""
          decoding="async"
          className={clsx(styles.iconImage, iconReady && styles.iconImageReady)}
          onLoad={() => setLoadedUrl(iconUrl)}
          onError={() => {
            setLoadedUrl(null);
            markProjectIconFailed(projectKey);
          }}
        />
      ) : null}
    </span>
  );
}

export function ProjectIdentity({
  projectKey,
  label,
  size = 'sm',
  active = false,
  className,
  labelClassName,
  title,
}: {
  projectKey: string;
  label: ReactNode;
  size?: ProjectSquircleSize;
  active?: boolean;
  className?: string;
  labelClassName?: string;
  title?: string;
}) {
  return (
    <span className={clsx(styles.identity, className)} title={title}>
      <ProjectSquircle
        projectKey={projectKey}
        label={nodeToText(label) ?? title}
        size={size}
        active={active}
      />
      <span className={clsx(styles.identityLabel, labelClassName)}>{label}</span>
    </span>
  );
}

export function ProjectInline({
  projectKey,
  label,
  title,
}: {
  projectKey: string;
  label: ReactNode;
  title?: string;
}) {
  const labelText = nodeToText(label) ?? title;
  const unscoped = isUnscopedProject(labelText, projectKey);
  const { baseHue } = projectHues(projectKey);
  const glyph = projectMonogram(labelText, projectKey, true);
  const iconUrl = useProjectIconUrl(unscoped ? null : projectKey);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const iconReady = iconUrl !== null && loadedUrl === iconUrl;

  return (
    <span className={styles.inline} title={title}>
      <span
        className={clsx(
          styles.projectSquircle,
          styles.inlineSquircle,
          unscoped && styles.unscoped,
          iconReady && styles.hasIcon,
        )}
        style={unscoped ? undefined : ({ '--mark-hue': baseHue } as CSSProperties)}
        aria-hidden="true"
      >
        <span className={clsx(styles.monogram, iconReady && styles.monogramHidden)}>{glyph}</span>
        {iconUrl ? (
          <img
            src={iconUrl}
            alt=""
            decoding="async"
            className={clsx(styles.iconImage, iconReady && styles.iconImageReady)}
            onLoad={() => setLoadedUrl(iconUrl)}
            onError={() => {
              setLoadedUrl(null);
              markProjectIconFailed(projectKey);
            }}
          />
        ) : null}
      </span>
      <span className={styles.inlineLabel}>{label}</span>
    </span>
  );
}
