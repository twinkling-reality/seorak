import { useMemo } from 'react';
import { OVERVIEW_RANGE_DAYS } from '@seorak/types';
import SegmentedControl, {
  type SegmentedControlSize,
} from '../SegmentedControl/SegmentedControl.js';

interface Props<T extends string | number> {
  value: T;
  onChange: (next: T) => void;
  options?: readonly T[];
  /** Suffix appended to numeric pill labels (default: 'd' for days) */
  suffix?: string;
  ariaLabel?: string;
  formatLabel?: (value: T) => string;
  size?: SegmentedControlSize;
  /** True while the newly chosen window is in flight; animates a calm inline sweep on the active pill. */
  loading?: boolean;
  className?: string;
}

const DEFAULT_OPTIONS = OVERVIEW_RANGE_DAYS;

function pillLabel<T extends string | number>(
  opt: T,
  suffix: string,
  formatLabel?: (value: T) => string,
): string {
  if (formatLabel) return formatLabel(opt);
  if (typeof opt === 'number') return `${opt}${suffix}`;
  return String(opt);
}

export default function RangePills<T extends string | number>({
  value,
  onChange,
  options = DEFAULT_OPTIONS as unknown as readonly T[],
  suffix = 'd',
  ariaLabel = 'Time range',
  formatLabel,
  size = 'md',
  loading = false,
  className,
}: Props<T>) {
  const segmentedOptions = useMemo(
    () =>
      options.map((opt) => ({
        value: opt,
        label: pillLabel(opt, suffix, formatLabel),
      })),
    [options, suffix, formatLabel],
  );

  return (
    <SegmentedControl
      value={value}
      onChange={onChange}
      options={segmentedOptions}
      ariaLabel={ariaLabel}
      size={size}
      loading={loading}
      className={className}
    />
  );
}
