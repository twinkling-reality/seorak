/**
 * Audit of B1 (22a1bd3b), S1: the nine code points whose Unicode full case
 * folding is more than one character and all ASCII, each beside that
 * expansion, in code point order. A volume that ignores case takes each for
 * its expansion (the audit's fold probe).
 */
export const AUDIT_B1_ASCII_FOLDS: ReadonlyArray<readonly [string, string]> = [
  ["ß", "ss"],
  ["ẞ", "ss"],
  ["ﬀ", "ff"],
  ["ﬁ", "fi"],
  ["ﬂ", "fl"],
  ["ﬃ", "ffi"],
  ["ﬄ", "ffl"],
  ["ﬅ", "st"],
  ["ﬆ", "st"],
];

/**
 * Names a volume that ignores case opens as names of the credential catalog
 * through a ligature, each beside its ASCII spelling. The last needs both its
 * expansions: the sharp s lies in the pattern's wildcard part and the
 * ligature in its literal part.
 */
export const AUDIT_B1_LIGATURE_SPELLINGS: ReadonlyArray<readonly [string, string]> = [
  ["kubeconﬁg", "kubeconfig"],
  ["KUBECONﬁG", "KUBECONFIG"],
  ["a.tfﬆate", "a.tfstate"],
  ["a.tfﬅate", "a.tfstate"],
  ["a.tfﬆate.backup", "a.tfstate.backup"],
  ["a.keyﬆore", "a.keystore"],
  ["ß.tfﬆate", "ss.tfstate"],
];
