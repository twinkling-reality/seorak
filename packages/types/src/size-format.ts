/**
 * How every surface says a size: the web's Footprint section and `seorak
 * reclaim` print a size with this one formatter, so the same row reads the
 * same on both. Binary units labelled MB and GB, as the rest of the app says
 * them: a GB is 1,073,741,824 bytes. Presentation only: no scoring, evaluation
 * or extraction lives here.
 */

/** What one MB and one GB are, in bytes. */
export const SIZE_UNIT_BYTES = { MB: 1024 ** 2, GB: 1024 ** 3 } as const;

/**
 * A size in words: GB from one GB up, to a tenth, without the tenth when it
 * is whole; MB below, whole from 10 MB and to a tenth under it; "<0.1 MB" for
 * less than a tenth, "0 MB" for nothing, and "--" for a size that is no
 * finite number.
 */
export function formatBytes(bytes: number): string {
  // Before any comparison: NaN passes none of them, and negative infinity would read as nothing.
  if (!Number.isFinite(bytes)) return "--";
  if (bytes >= SIZE_UNIT_BYTES.GB) {
    const tenths = Math.round((bytes / SIZE_UNIT_BYTES.GB) * 10) / 10;
    return Number.isInteger(tenths) ? `${tenths.toFixed(0)} GB` : `${tenths.toFixed(1)} GB`;
  }
  if (bytes <= 0) return "0 MB";
  const mb = bytes / SIZE_UNIT_BYTES.MB;
  if (mb >= 10) return `${Math.round(mb)} MB`;
  const tenth = Math.round(mb * 10) / 10;
  return tenth === 0 ? "<0.1 MB" : `${tenth} MB`;
}
