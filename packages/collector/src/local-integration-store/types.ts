/**
 * Shared constants, credential/boundary types, error classes, and clock/hash
 * helpers for local private integration storage.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  LOCAL_INTEGRATION_SCOPES,
  LOCAL_ONLY_INTEGRATION_SCOPES,
  type ExternalCursor,
  type ExternalProjectRef,
  type ExternalSessionRef,
  type LocalIntegrationScope,
  type SessionCapabilities,
} from "@seorak/types";
import type { LocalSessionRow } from "../local-store.ts";


export const LOCAL_INTEGRATION_REQUESTS_PER_MINUTE = 60;
export const LOCAL_INTEGRATION_ROUTE_REQUESTS_PER_MINUTE = 600;
export const LOCAL_INTEGRATION_MAX_LIFETIME_DAYS = 366;
export const LOCAL_INTEGRATION_ACTIVE_CREDENTIAL_LIMIT = 100;
export const LOCAL_INTEGRATION_CURSOR_TTL_MS = 15 * 60_000;
export const LOCAL_INTEGRATION_AUDIT_ROWS_PER_CREDENTIAL = 500;
export const LOCAL_INTEGRATION_INACTIVE_CREDENTIAL_LIMIT = 500;
export const LOCAL_INTEGRATION_CURSOR_LIMIT =
  LOCAL_INTEGRATION_ROUTE_REQUESTS_PER_MINUTE +
  (LOCAL_INTEGRATION_ROUTE_REQUESTS_PER_MINUTE / 60) *
    (LOCAL_INTEGRATION_CURSOR_TTL_MS / 1_000);

export const DAY_MS = 24 * 60 * 60 * 1_000;
export const TOKEN_PATTERN = /^srkx_([0-9a-f]{32})_([0-9a-f]{64})$/;
export const PROJECT_REF_PATTERN = /^prj_[0-9a-f]{32}$/;
export const SESSION_REF_PATTERN = /^ses_[0-9a-f]{32}$/;
export const CURSOR_PATTERN = /^cur_[0-9a-f]{32}_[0-9a-f]{64}$/;
export const REPO_ID_PATTERN = /^[0-9a-f]{64}$/;

export const EXPECTED_LOCAL_SESSION_AUTHORITY_COLUMNS = [
  "session_id",
  "revision",
  "started_at",
  "last_event_at",
  "ended_at",
  "repo_id",
  "repo_label",
  "agent",
  "awaiting_input",
  "event_count",
  "tool_call_count",
  "errored_tool_call_count",
  "prompt_count",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "cost_usd",
  "cost_known",
  "dirty",
  "next_sync_at_ms",
  "synced_revision",
  "archive_digest",
  "archive_synced",
  "parent_session_id",
  "root_session_id",
  "depth",
] as const;

export type LocalIntegrationRouteClass = "read" | "aggregate";

export interface LocalIntegrationRestrictions {
  repoId: string | null;
  dataNotBefore: string | null;
  dataNotAfter: string | null;
}

export interface LocalIntegrationPrincipal {
  credentialId: string;
  audience: string;
  scopes: readonly LocalIntegrationScope[];
  expiresAt: string;
  restrictions: LocalIntegrationRestrictions;
  authorizedAt: string;
}

export type LocalIntegrationDenialReason =
  | "invalid"
  | "expired"
  | "revoked"
  | "audience"
  | "scope"
  | "rate_limited"
  | "route_rate_limited";

export type LocalIntegrationAuthorization =
  | { ok: true; principal: LocalIntegrationPrincipal }
  | { ok: false; reason: LocalIntegrationDenialReason };

export interface CreateLocalIntegrationCredentialInput {
  audience: string;
  scopes: readonly LocalIntegrationScope[];
  expiresAt: string;
  repoId?: string;
  dataNotBefore?: string;
  dataNotAfter?: string;
  directory?: string;
  nowMs?: number;
}

export interface CreatedLocalIntegrationCredential {
  credentialId: string;
  token: string;
  audience: string;
  scopes: readonly LocalIntegrationScope[];
  createdAt: string;
  expiresAt: string;
  restrictions: LocalIntegrationRestrictions;
}

export interface CredentialRow {
  credential_id: string;
  secret_hash: string;
  audience: string;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  repo_id: string | null;
  data_not_before: string | null;
  data_not_after: string | null;
  scopes_csv: string;
}

/** Which rows a read may reach, without saying whose read it is. */
export interface LocalIntegrationReadScope {
  repoId: string | null;
  requestedSince: string;
  requestedUntil: string;
  confidentialSince: string | null;
  confidentialUntil: string | null;
}

export interface LocalIntegrationReadBoundary extends LocalIntegrationReadScope {
  credentialId: string;
}

export interface LocalIntegrationSessionPage {
  rows: Array<{
    sessionRef: ExternalSessionRef;
    projectRef: ExternalProjectRef;
    session: LocalSessionRow;
    declaredCapabilities: SessionCapabilities | undefined;
    /** The recorded launcher label, or null when none was declared (ADR 007). */
    launcher: string | null;
    /** Grounded full-machine start fact, or null when unobserved at start (ADR 009). */
    startedIntoFullMachine: boolean | null;
  }>;
  nextCursor: ExternalCursor | null;
  boundary: LocalIntegrationReadBoundary;
  totalMatched: number;
  /** Monotonic authority time used by the page transaction. */
  queryTime: string;
}

export class InvalidLocalIntegrationCursorError extends Error {
  constructor() {
    super("invalid local integration cursor");
    this.name = "InvalidLocalIntegrationCursorError";
  }
}

export class LocalIntegrationPageChangedError extends Error {
  constructor() {
    super("local integration session collection changed");
    this.name = "LocalIntegrationPageChangedError";
  }
}

export class LocalIntegrationCursorCapacityError extends Error {
  constructor() {
    super("local integration cursor capacity temporarily unavailable");
    this.name = "LocalIntegrationCursorCapacityError";
  }
}

export class LocalIntegrationCredentialLimitError extends Error {
  constructor() {
    super("active integration credential limit reached");
    this.name = "LocalIntegrationCredentialLimitError";
  }
}

export class LocalIntegrationAuthorityChangedError extends Error {
  constructor() {
    super(
      "local history authority changed; integration access requires review",
    );
    this.name = "LocalIntegrationAuthorityChangedError";
  }
}

/** The credential was good when its request was admitted and is not any more. */
export class LocalIntegrationCredentialEndedError extends Error {
  readonly reason: "revoked" | "expired";
  constructor(reason: "revoked" | "expired") {
    super(`integration credential ${reason} before its answer was ready`);
    this.name = "LocalIntegrationCredentialEndedError";
    this.reason = reason;
  }
}

export function transaction<T>(database: DatabaseSync, operation: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original failure; closing releases the lock.
    }
    throw error;
  }
}

export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function secretMatches(expectedHash: string, secret: string): boolean {
  const expected = Buffer.from(expectedHash, "hex");
  const actual = Buffer.from(sha256(secret), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function canonicalTimestamp(
  value: string | number | Date,
  field: string,
): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime()))
    throw new TypeError(`${field} must be valid`);
  return date.toISOString();
}

export function validateAudience(audience: string): void {
  if (
    audience.length < 1 ||
    audience.length > 512 ||
    /[\u0000-\u0020\u007f]/.test(audience)
  ) {
    throw new TypeError("integration audience invalid");
  }
  const parsed = new URL(audience);
  if (
    (parsed.protocol !== "https:" &&
      !(
        parsed.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
      )) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "/api/v1" && parsed.pathname !== "/mcp/private") ||
    parsed.href !== audience
  ) {
    throw new TypeError(
      "integration audience must be canonical HTTPS or loopback HTTP",
    );
  }
}

export function advanceIntegrationClock(
  database: DatabaseSync,
  proposedMs: number,
): number {
  if (!Number.isFinite(proposedMs) || proposedMs < 0) {
    throw new TypeError("integration time invalid");
  }
  const row = database
    .prepare(
      `UPDATE local_integration_clock
          SET last_seen_ms = MAX(last_seen_ms, ?)
        WHERE singleton = 1
      RETURNING last_seen_ms`,
    )
    .get(Math.trunc(proposedMs)) as { last_seen_ms?: unknown } | undefined;
  if (!row) throw new Error("integration clock is unavailable");
  return Number(row.last_seen_ms);
}

export function integrationClock(database: DatabaseSync): number {
  const row = database
    .prepare(
      "SELECT last_seen_ms FROM local_integration_clock WHERE singleton = 1",
    )
    .get() as { last_seen_ms?: unknown } | undefined;
  if (!row || !Number.isSafeInteger(Number(row.last_seen_ms))) {
    throw new Error("integration clock is unavailable");
  }
  return Number(row.last_seen_ms);
}

export function validateScopes(
  scopes: readonly LocalIntegrationScope[],
): LocalIntegrationScope[] {
  if (
    scopes.length === 0 ||
    scopes.some(
      (scope) => !(LOCAL_INTEGRATION_SCOPES as readonly string[]).includes(scope),
    )
  ) {
    throw new TypeError("integration scope invalid");
  }
  return LOCAL_INTEGRATION_SCOPES.filter((scope) => scopes.includes(scope));
}

export function scopesFrom(row: CredentialRow): LocalIntegrationScope[] {
  const present = new Set(row.scopes_csv.split(","));
  return LOCAL_INTEGRATION_SCOPES.filter((scope) => present.has(scope));
}

/**
 * Collector history is one machine owner's append-only capture today. Treat the
 * exact local-session schema as that proof. A future inbound/shared provenance
 * column must make issuance and authorization fail closed until a consent model
 * is designed; it must not silently widen an existing grant.
 */
export function assertLocalIntegrationPersonalAuthority(
  database: DatabaseSync,
): void {
  const columns = database
    .prepare("PRAGMA table_info(local_session)")
    .all()
    .map((row) => String((row as { name?: unknown }).name));
  if (
    columns.length !== EXPECTED_LOCAL_SESSION_AUTHORITY_COLUMNS.length ||
    columns.some(
      (column, index) =>
        column !== EXPECTED_LOCAL_SESSION_AUTHORITY_COLUMNS[index],
    )
  ) {
    throw new LocalIntegrationAuthorityChangedError();
  }
}

