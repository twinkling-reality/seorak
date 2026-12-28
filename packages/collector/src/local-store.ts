/**
 * Local history write authority: public facade over `./local-store/` modules
 * (types, schema, migrations, events, launcher-label, legacy-import, queries,
 * accounts) plus sibling store re-exports.
 *
 * Sibling stores own adjacent tables against the same database file:
 *   local-intervention-store.ts - intervention ledger
 *   local-sync-store.ts         - managed compact-sync persistence
 *   local-integration-store.ts  - private integration authority
 */

export {
  DISPLAYABLE_SESSION_SQL,
  LOCAL_HISTORY_SCHEMA_VERSION,
  LOCAL_SESSION_SYNC_CADENCE_MS,
  MEASURED_SESSION_SQL,
  isDisplayableLocalSession,
  mapLocalSessionRow,
  type LocalHistoryCounts,
  type LocalHourRow,
  type LocalSessionRow,
  type LocalTransitionRow,
} from "./local-store/types.ts";

export { openLocalHistory } from "./local-store/schema.ts";

export { LAUNCHER_LABEL_PATTERN } from "./local-store/launcher-label.ts";

export {
  appendLocalEvent,
  appendLocalEvents,
  readLocalSessionLaunchersIn,
  recordLocalSessionLauncher,
} from "./local-store/events.ts";

export {
  importLegacyEventLog,
  type LegacyHistoryImport,
} from "./local-store/legacy-import.ts";

export {
  decodeLocalSessionCursor,
  encodeLocalSessionCursor,
  listLocalSessionPage,
  listLocalSessionPageOn,
  listLocalSessions,
  localHistoryCounts,
  replayLocalSession,
  type LocalSessionQuery,
} from "./local-store/queries.ts";

export {
  readLocalAccountSessionsIn,
  readLocalSessionAccountsIn,
  recordLocalSessionAccount,
  recordLocalSessionAccountsIfMissing,
  type LocalAccountSessions,
} from "./local-store/accounts.ts";

// Thin compatibility facade: preferred homes are the sibling store modules.
// New call sites should import those directly (same pattern as
// local-integration-store.ts). Kept so existing `./local-store.ts` imports of
// ledger/sync APIs keep resolving without a second working implementation.
export {
  LOCAL_INTERVENTION_HISTORY_LIMIT,
  LOCAL_INTERVENTION_WINDOW_MS,
  listLocalInterventionFires,
  recordLocalInterventionFire,
} from "./local-intervention-store.ts";
export {
  acknowledgeLocalSyncCandidate,
  acknowledgePendingCompactSync,
  applyLocalRebaseline,
  buildLocalSyncCandidate,
  cacheLocalDataPlaneStatus,
  cacheLocalEntitlement,
  compactSyncActivated,
  localHistoryFrom,
  localHistoryThrough,
  type LocalManagedBacklog,
  type LocalManagedSyncState,
  type LocalRebaselineResult,
  type LocalSyncCandidate,
  persistPendingCompactSync,
  readLocalBaselineEpoch,
  readLocalManagedBacklog,
  readLocalManagedSyncState,
  recordLocalSyncAttempt,
  recordLocalSyncError,
} from "./local-sync-store.ts";
