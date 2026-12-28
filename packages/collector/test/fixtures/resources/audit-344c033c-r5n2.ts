/**
 * Re-check of 344c033c, round 5, R5-N2: a volume that takes \u00df and \u1e9e for
 * ss opens these names as names of the credential catalog. Each is given
 * beside its ss spelling.
 */
export const AUDIT_R5N2_CREDENTIAL_SPELLINGS: ReadonlyArray<readonly [string, string]> = [
  [".pgpa\u00df", ".pgpass"],
  [".PGPA\u1e9e", ".PGPASS"],
  [".pgpa\u1e9e", ".pgpass"],
  [".PGPA\u00df", ".PGPASS"],
  ["credential\u00df", "credentialss"],
  ["CREDENTIAL\u1e9e.json", "CREDENTIALSS.json"],
  [".\u00dfh", ".ssh"],
  [".\u1e9eh", ".ssh"],
  [".pa\u00dfword-store", ".password-store"],
];

/**
 * Other names holding a sharp s whose ss spelling is NOT in the credential
 * catalog, so neither spelling matches.
 */
export const AUDIT_R5N2_OTHER_SPELLINGS: ReadonlyArray<readonly [string, string]> = [
  [".a\u00dfets", ".assets"],
  [".A\u1e9eETS", ".ASSETS"],
  ["cla\u00df-cache", "class-cache"],
];
