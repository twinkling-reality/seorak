import clsx from 'clsx';
import type { ButtonHTMLAttributes, ReactElement, ReactNode } from 'react';

import glass from '../surface/glass.module.css';
import styles from './SegmentedControl.module.css';

export type SegmentedControlButton = ReactElement<ButtonHTMLAttributes<HTMLButtonElement>>;
export type SegmentedControlSize = 'sm' | 'md';

export interface SegmentedOption<T extends string | number> {
  value: T;
  label: ReactNode;
  title?: string;
  disabled?: boolean;
}

export default function SegmentedControl<T extends string | number>({
  value,
  onChange,
  options,
  ariaLabel,
  size = 'md',
  role = 'group',
  loading = false,
  className,
  renderOption,
}: {
  value: T;
  onChange: (next: T) => void;
  options: readonly SegmentedOption<T>[];
  ariaLabel: string;
  size?: SegmentedControlSize;
  role?: 'group' | 'tablist' | 'radiogroup';
  /** Calm luminous progress sweep inside the active pill while an async refetch settles. */
  loading?: boolean;
  className?: string;
  renderOption?: (option: SegmentedOption<T>, button: SegmentedControlButton) => ReactNode;
}) {
  const isTablist = role === 'tablist';
  const isRadiogroup = role === 'radiogroup';

  return (
    <div
      className={clsx(
        styles.modeGroup,
        size === 'sm' && styles.sizeSm,
        loading && styles.isLoading,
        glass.sheet,
        glass.rim,
        className,
      )}
      role={role}
      aria-label={ariaLabel}
      aria-busy={loading || undefined}
      data-loading={loading ? 'true' : undefined}
    >
      {options.map((option) => {
        const active = option.value === value;
        const button = (
          <button
            key={String(option.value)}
            type="button"
            role={isTablist ? 'tab' : isRadiogroup ? 'radio' : undefined}
            aria-selected={isTablist ? active : undefined}
            aria-checked={isRadiogroup ? active : undefined}
            aria-pressed={!isTablist && !isRadiogroup ? active : undefined}
            disabled={option.disabled}
            title={option.title}
            className={clsx(
              styles.button,
              active && styles.buttonActive,
              active && loading && styles.buttonLoading,
            )}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        );
        if (renderOption) {
          return (
            <span key={String(option.value)} className={styles.optionWrap}>
              {renderOption(option, button)}
            </span>
          );
        }
        return button;
      })}
      {loading ? (
        <span className={styles.srOnly} aria-live="polite">
          Updating {ariaLabel.toLowerCase()}
        </span>
      ) : null}
    </div>
  );
}
