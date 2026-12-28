/**
 * Version order, for `superseded_version` (ADR 011): which of two versions of
 * one tool is newer. Pure.
 *
 * Numeric parts compare as digit strings, so no part is too long to order
 * (`0.0.99` is older than `0.0.424`, and a twenty-digit part orders as
 * plainly as a short one). Missing parts are zero (`1.2` is `1.2.0`). Build
 * metadata after `+` is ignored. A pre-release (`2.0.0-beta.1`) is older
 * than its release, and pre-release identifiers order as semver orders them.
 *
 * Anything else is not a version, and its order is null: a name that does
 * not parse is never older than another, so it is never superseded.
 */

const VERSION = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Longer than any real version; past it nothing parses. */
const VERSION_MAX_LENGTH = 128;

interface Version {
  core: string[];
  pre: string[] | null;
}

function parseVersion(text: string): Version | null {
  if (text.length > VERSION_MAX_LENGTH) return null;
  const match = VERSION.exec(text);
  if (match === null) return null;
  return { core: match[1]!.split("."), pre: match[2] === undefined ? null : match[2].split(".") };
}

const sign = (value: number): -1 | 0 | 1 => (value < 0 ? -1 : value > 0 ? 1 : 0);

/** Two runs of digits by value, however long: fewer significant digits is smaller. */
function compareDigits(a: string, b: string): -1 | 0 | 1 {
  const x = a.replace(/^0+(?=\d)/, "");
  const y = b.replace(/^0+(?=\d)/, "");
  if (x.length !== y.length) return sign(x.length - y.length);
  return x < y ? -1 : x > y ? 1 : 0;
}

const NUMERIC = /^\d+$/;

/** Semver's pre-release order: numbers by value and below words, words by ASCII, more parts newer when the rest agree. */
function comparePre(a: readonly string[], b: readonly string[]): -1 | 0 | 1 {
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const x = a[index]!;
    const y = b[index]!;
    const xNumber = NUMERIC.test(x);
    const yNumber = NUMERIC.test(y);
    let order: -1 | 0 | 1;
    if (xNumber && yNumber) order = compareDigits(x, y);
    else if (xNumber !== yNumber) order = xNumber ? -1 : 1;
    else order = x < y ? -1 : x > y ? 1 : 0;
    if (order !== 0) return order;
  }
  return sign(a.length - b.length);
}

/** -1 when `a` is older, 1 when newer, 0 when the same version; null when either is not a version. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (x === null || y === null) return null;
  for (let index = 0; index < Math.max(x.core.length, y.core.length); index += 1) {
    const order = compareDigits(x.core[index] ?? "0", y.core[index] ?? "0");
    if (order !== 0) return order;
  }
  if (x.pre === null || y.pre === null) return x.pre === y.pre ? 0 : x.pre === null ? 1 : -1;
  return comparePre(x.pre, y.pre);
}
