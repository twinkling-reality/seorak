/**
 * local-integration-store.ts - public facade for persistent authority, opaque
 * references, cursor paging, and audit storage for local private integrations
 * implemented under `./local-integration-store/`.
 */
export {
  InvalidLocalIntegrationCursorError,
  LOCAL_INTEGRATION_ACTIVE_CREDENTIAL_LIMIT,
  LOCAL_INTEGRATION_AUDIT_ROWS_PER_CREDENTIAL,
  LOCAL_INTEGRATION_CURSOR_LIMIT,
  LOCAL_INTEGRATION_CURSOR_TTL_MS,
  LOCAL_INTEGRATION_INACTIVE_CREDENTIAL_LIMIT,
  LOCAL_INTEGRATION_MAX_LIFETIME_DAYS,
  LOCAL_INTEGRATION_REQUESTS_PER_MINUTE,
  LOCAL_INTEGRATION_ROUTE_REQUESTS_PER_MINUTE,
  LocalIntegrationAuthorityChangedError,
  LocalIntegrationCredentialEndedError,
  LocalIntegrationCredentialLimitError,
  LocalIntegrationCursorCapacityError,
  LocalIntegrationPageChangedError,
  assertLocalIntegrationPersonalAuthority,
  type CreateLocalIntegrationCredentialInput,
  type CreatedLocalIntegrationCredential,
  type LocalIntegrationAuthorization,
  type LocalIntegrationDenialReason,
  type LocalIntegrationPrincipal,
  type LocalIntegrationReadBoundary,
  type LocalIntegrationReadScope,
  type LocalIntegrationRestrictions,
  type LocalIntegrationRouteClass,
  type LocalIntegrationSessionPage,
} from "./local-integration-store/types.ts";

export {
  assertLocalIntegrationCredentialStands,
  authorizeLocalIntegrationCredential,
  createLocalIntegrationCredential,
  listLocalIntegrationCredentials,
  revokeLocalIntegrationCredential,
} from "./local-integration-store/credentials.ts";

export {
  ensureLocalIntegrationProjectRef,
  ensureLocalIntegrationProjectRefIn,
  ensureLocalIntegrationSessionRefIn,
  listLocalIntegrationProjects,
  readLocalIntegrationProjectRefIn,
  resolveLocalIntegrationProjectRef,
  resolveLocalIntegrationSessionRef,
  resolveLocalIntegrationSessionRefIn,
} from "./local-integration-store/refs.ts";

export { readLocalDeclaredCapabilitiesIn } from "./local-integration-store/capabilities.ts";

export {
  listLocalIntegrationLiveRows,
  listLocalIntegrationProjectRepositories,
  listLocalIntegrationSessionPage,
  localIntegrationObservedWindow,
  localIntegrationObservedWindowIn,
  readLocalIntegrationSession,
  readLocalIntegrationSessionByNativeIn,
  readLocalIntegrationSessionIn,
  recordLocalIntegrationQueryAudit,
  type LocalIntegrationLiveRows,
  type LocalIntegrationProjectRepositories,
} from "./local-integration-store/queries.ts";
