/**
 * The twelve name pairs the U6b3b audit (362068bc, N1, harness h7) made on
 * this Mac's case-insensitive APFS and found to name one folder each: eight
 * that NFC plus lower case kept apart (long s, sharp s twice, the fi
 * ligature, final sigma twice, iota subscript, n preceded by apostrophe) and
 * four it already joined. Every matching site takes each pair as one name.
 */
export const AUDIT_U6B3B_FOLD_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["ſtest", "stest"],
  ["straße", "STRASSE"],
  ["straße", "strasse"],
  ["ﬁle", "file"],
  ["οδος", "οδοσ"],
  ["ΟΔΟΣ", "οδοσ"],
  ["ᾳx", "αιx"],
  ["ŉx", "ʼnx"],
  ["Twin", "tWIN"],
  ["café", "café"],
  ["Kelvin", "kelvin"],
  ["İx", "i̇x"],
];

/**
 * The pairs the re-check of 344c033c (B3) found the volume takes for one name
 * and NFC, upper case, lower case and NFC kept apart: the capital sharp s
 * (U+1E9E) is already upper case and lowers to the sharp s (U+00DF), where
 * the sharp s uppers to SS.
 */
export const AUDIT_344C033C_B3_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["ẞ", "ss"],
  ["ẞ", "ß"],
  ["STRAẞE", "strasse"],
  ["Straẞe", "Straße"],
  ["MEẞAGES", "Messages"],
  ["Meẞages", "Meſſages"],
];
