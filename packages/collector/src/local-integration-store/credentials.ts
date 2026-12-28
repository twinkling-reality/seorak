/**
 * Local private integration credential issuance, authorization, rate-budget
 * accounting, listing, and revocation.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  INTEGRATION_API_VERSION,
  LOCAL_INTEGRATION_SCOPES,
  LOCAL_ONLY_INTEGRATION_SCOPES,
  type ExternalProjectRef,
  type IntegrationCredentialList,
  type IntegrationCredentialSummary,
  type LocalIntegrationScope,
} from "@seorak/types";
import { openLocalHistory } from "../local-store.ts";
import {
  DAY_MS,
  LOCAL_INTEGRATION_ACTIVE_CREDENTIAL_LIMIT,
  LOCAL_INTEGRATION_INACTIVE_CREDENTIAL_LIMIT,
  LOCAL_INTEGRATION_MAX_LIFETIME_DAYS,
  LOCAL_INTEGRATION_REQUESTS_PER_MINUTE,
  LOCAL_INTEGRATION_ROUTE_REQUESTS_PER_MINUTE,
  LocalIntegrationAuthorityChangedError,
  LocalIntegrationCredentialLimitError,
  REPO_ID_PATTERN,
  TOKEN_PATTERN,
  advanceIntegrationClock,
  assertLocalIntegrationPersonalAuthority,
  canonicalTimestamp,
  integrationClock,
  LocalIntegrationCredentialEndedError,
  randomHex,
  scopesFrom,
  secretMatches,
  sha256,
  transaction,
  validateAudience,
  validateScopes,
  type CreateLocalIntegrationCredentialInput,
  type CreatedLocalIntegrationCredential,
  type CredentialRow,
  type LocalIntegrationAuthorization,
  type LocalIntegrationDenialReason,
  type LocalIntegrationPrincipal,
  type LocalIntegrationRestrictions,
  type LocalIntegrationRouteClass,
} from "./types.ts";
import {
  ensureLocalIntegrationProjectRefIn,
  readLocalIntegrationProjectRefIn,
} from "./refs.ts";


interface BudgetPlan {
  state: "spent" | "first_limited" | "limited";
  tokens: number;
  updatedAt: string;
}

function planBudget(
  database: DatabaseSync,
  table:
    "local_integration_credential_budget" | "local_integration_route_budget",
  keyColumn: "credential_id" | "route_class",
  key: string,
  now: string,
): BudgetPlan {
  const capacity =
    table === "local_integration_credential_budget"
      ? LOCAL_INTEGRATION_REQUESTS_PER_MINUTE
      : LOCAL_INTEGRATION_ROUTE_REQUESTS_PER_MINUTE;
  const refillPerSecond = capacity / 60;
  const existing = database
    .prepare(
      `SELECT tokens, updated_at, limited FROM ${table} WHERE ${keyColumn} = ?`,
    )
    .get(key) as
    { tokens?: unknown; updated_at?: unknown; limited?: unknown } | undefined;
  const nowMs = Date.parse(now);
  const previousMs =
    existing === undefined ? nowMs : Date.parse(String(existing.updated_at));
  const effectiveNowMs = Math.max(nowMs, previousMs);
  const available =
    existing === undefined
      ? capacity
      : Math.min(
          capacity,
          Number(existing.tokens) +
            ((effectiveNowMs - previousMs) / 1_000) * refillPerSecond,
        );
  if (available < 1) {
    return {
      state: Number(existing?.limited ?? 0) === 1 ? "limited" : "first_limited",
      tokens: Math.max(0, available),
      updatedAt: canonicalTimestamp(effectiveNowMs, "budget time"),
    };
  }
  return {
    state: "spent",
    tokens: available - 1,
    updatedAt: canonicalTimestamp(effectiveNowMs, "budget time"),
  };
}

function applyBudgetPlan(
  database: DatabaseSync,
  table:
    "local_integration_credential_budget" | "local_integration_route_budget",
  keyColumn: "credential_id" | "route_class",
  key: string,
  plan: BudgetPlan,
): void {
  if (plan.state !== "spent") {
    if (plan.state === "first_limited") {
      database
        .prepare(
          `UPDATE ${table} SET limited = 1 WHERE ${keyColumn} = ? AND limited = 0`,
        )
        .run(key);
    }
    return;
  }
  database
    .prepare(
      `INSERT INTO ${table} (${keyColumn}, tokens, updated_at, limited)
       VALUES (?, ?, ?, 0)
       ON CONFLICT (${keyColumn}) DO UPDATE SET
         tokens = excluded.tokens, updated_at = excluded.updated_at, limited = 0`,
    )
    .run(key, plan.tokens, plan.updatedAt);
}

function pruneInactiveCredentials(database: DatabaseSync, now: string): void {
  database
    .prepare(
      `DELETE FROM local_integration_credential
        WHERE credential_id IN (
          SELECT credential_id FROM local_integration_credential
           WHERE revoked_at IS NOT NULL OR expires_at <= ?
           ORDER BY COALESCE(revoked_at, expires_at) DESC, credential_id DESC
           LIMIT -1 OFFSET ?
        )`,
    )
    .run(now, LOCAL_INTEGRATION_INACTIVE_CREDENTIAL_LIMIT);
}

function recordAuthorization(
  database: DatabaseSync,
  credentialId: string,
  action: "issued" | "revoked" | "authorized" | "denied" | "rate_limited",
  scope: LocalIntegrationScope | null,
  reason: Exclude<LocalIntegrationDenialReason, "invalid"> | null,
  now: string,
): void {
  database
    .prepare(
      `INSERT INTO local_integration_authorization_audit (
         credential_id, action, scope, reason, at
       ) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(credentialId, action, scope, reason, now);
}

export function createLocalIntegrationCredential(
  input: CreateLocalIntegrationCredentialInput,
): CreatedLocalIntegrationCredential {
  validateAudience(input.audience);
  const scopes = validateScopes(input.scopes);
  const expiresAt = canonicalTimestamp(input.expiresAt, "expiresAt");
  const repoId = input.repoId ?? null;
  if (repoId !== null && !REPO_ID_PATTERN.test(repoId)) {
    throw new TypeError("integration repository restriction invalid");
  }
  const dataNotBefore =
    input.dataNotBefore === undefined
      ? null
      : canonicalTimestamp(input.dataNotBefore, "dataNotBefore");
  const dataNotAfter =
    input.dataNotAfter === undefined
      ? null
      : canonicalTimestamp(input.dataNotAfter, "dataNotAfter");
  if (
    (dataNotBefore === null) !== (dataNotAfter === null) ||
    (dataNotBefore !== null &&
      dataNotAfter !== null &&
      dataNotBefore >= dataNotAfter)
  ) {
    throw new TypeError("integration date restriction invalid");
  }
  // A provider account's quota belongs to no project and cannot be cut to dates, so
  // a restricted limits:read grant could only ever answer unavailable.
  if (
    scopes.includes("limits:read") &&
    (repoId !== null || dataNotBefore !== null || dataNotAfter !== null)
  ) {
    throw new TypeError("limits:read is account-wide and cannot be limited to a project or dates");
  }
  // The machine footprint and its resource ledger belong to no project and no date
  // window; ADR 011 issues these grants unrestricted only.
  if (repoId !== null || dataNotBefore !== null || dataNotAfter !== null) {
    const machineWide = LOCAL_ONLY_INTEGRATION_SCOPES.find((scope) => scopes.includes(scope));
    if (machineWide !== undefined) {
      throw new TypeError(`${machineWide} is machine-wide and cannot be limited to a project or dates`);
    }
  }

  const database = openLocalHistory(input.directory);
  try {
    assertLocalIntegrationPersonalAuthority(database);
    // Time is authority state, not part of issuance. Commit the observation
    // before any fallible expiry/cap validation so a rejected request cannot
    // roll time back and resurrect an older credential.
    const proposedNowMs = input.nowMs ?? Date.now();
    transaction(database, () =>
      advanceIntegrationClock(database, proposedNowMs),
    );
    return transaction(database, () => {
      assertLocalIntegrationPersonalAuthority(database);
      const createdAt = canonicalTimestamp(
        advanceIntegrationClock(database, proposedNowMs),
        "creation time",
      );
      if (
        expiresAt <= createdAt ||
        Date.parse(expiresAt) - Date.parse(createdAt) >
          LOCAL_INTEGRATION_MAX_LIFETIME_DAYS * DAY_MS
      ) {
        throw new TypeError("integration expiry invalid");
      }
      pruneInactiveCredentials(database, createdAt);
      const active = database
        .prepare(
          `SELECT COUNT(*) AS count FROM local_integration_credential
            WHERE revoked_at IS NULL AND expires_at > ?`,
        )
        .get(createdAt) as { count?: unknown } | undefined;
      if (
        Number(active?.count ?? 0) >= LOCAL_INTEGRATION_ACTIVE_CREDENTIAL_LIMIT
      ) {
        throw new LocalIntegrationCredentialLimitError();
      }
      const credentialId = randomHex(16);
      const secret = randomHex(32);
      database
        .prepare(
          `INSERT INTO local_integration_credential (
             credential_id, secret_hash, audience, created_at, expires_at,
             last_used_at, revoked_at, repo_id, data_not_before, data_not_after
           ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          credentialId,
          sha256(secret),
          input.audience,
          createdAt,
          expiresAt,
          repoId,
          dataNotBefore,
          dataNotAfter,
        );
      const insertScope = database.prepare(
        `INSERT INTO local_integration_credential_scope (credential_id, scope)
         VALUES (?, ?)`,
      );
      for (const scope of scopes) insertScope.run(credentialId, scope);
      recordAuthorization(
        database,
        credentialId,
        "issued",
        null,
        null,
        createdAt,
      );
      return {
        credentialId,
        token: `srkx_${credentialId}_${secret}`,
        audience: input.audience,
        scopes,
        createdAt,
        expiresAt,
        restrictions: { repoId, dataNotBefore, dataNotAfter },
      };
    });
  } finally {
    database.close();
  }
}

function presentedToken(
  authorization: string | undefined,
): RegExpMatchArray | null {
  if (authorization === undefined) return null;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(authorization.trim());
  return match?.[1]?.match(TOKEN_PATTERN) ?? null;
}

export function authorizeLocalIntegrationCredential(
  authorization: string | undefined,
  request: {
    audience: string;
    scope: LocalIntegrationScope | null;
    routeClass: LocalIntegrationRouteClass;
    directory?: string;
    nowMs?: number;
  },
): LocalIntegrationAuthorization {
  const token = presentedToken(authorization);
  if (
    !token ||
    (request.scope !== null && !LOCAL_INTEGRATION_SCOPES.includes(request.scope))
  ) {
    return { ok: false, reason: "invalid" };
  }
  const database = openLocalHistory(request.directory);
  try {
    return transaction(database, () => {
      assertLocalIntegrationPersonalAuthority(database);
      const row = database
        .prepare(
          `SELECT credential.credential_id, credential.secret_hash,
                  credential.audience, credential.created_at,
                  credential.expires_at, credential.last_used_at,
                  credential.revoked_at, credential.repo_id,
                  credential.data_not_before, credential.data_not_after,
                  COALESCE(group_concat(scope.scope, ','), '') AS scopes_csv
             FROM local_integration_credential AS credential
             LEFT JOIN local_integration_credential_scope AS scope
               ON scope.credential_id = credential.credential_id
            WHERE credential.credential_id = ?
            GROUP BY credential.credential_id`,
        )
        .get(token[1]!) as CredentialRow | undefined;
      if (!row || !secretMatches(row.secret_hash, token[2]!)) {
        return { ok: false, reason: "invalid" } as const;
      }
      const persistedNowMs = integrationClock(database);
      const effectiveNowMs = Math.max(
        persistedNowMs,
        Math.trunc(request.nowMs ?? Date.now()),
      );
      const now = canonicalTimestamp(effectiveNowMs, "authorization time");
      const deny = (reason: "expired" | "revoked" | "audience" | "scope") => {
        const observed = database
          .prepare(
            `SELECT 1 AS present FROM local_integration_denial_state
              WHERE credential_id = ? AND reason = ?`,
          )
          .get(row.credential_id, reason) as { present?: unknown } | undefined;
        if (!observed) {
          advanceIntegrationClock(database, effectiveNowMs);
          const inserted = database
            .prepare(
              `INSERT OR IGNORE INTO local_integration_denial_state (
                 credential_id, reason, at
               ) VALUES (?, ?, ?)`,
            )
            .run(row.credential_id, reason, now);
          if (Number(inserted.changes) > 0) {
            recordAuthorization(
              database,
              row.credential_id,
              "denied",
              request.scope,
              reason,
              now,
            );
          }
        }
        return { ok: false, reason } as const;
      };
      if (row.revoked_at !== null) return deny("revoked");
      if (row.expires_at <= now) return deny("expired");
      if (row.audience !== request.audience) {
        return deny("audience");
      }
      const scopes = scopesFrom(row);
      if (request.scope !== null && !scopes.includes(request.scope)) {
        return deny("scope");
      }
      // The machine-wide reads belong to no project and no date window (ADR 011
      // decision 7), so a grant limited to either cannot use their scopes.
      // Issuance refuses such a grant; this denies one that exists anyway,
      // before any budget is spent, and the read layer refuses it again.
      if (
        request.scope !== null &&
        (LOCAL_ONLY_INTEGRATION_SCOPES as readonly string[]).includes(request.scope) &&
        (row.repo_id !== null || row.data_not_before !== null || row.data_not_after !== null)
      ) {
        return deny("scope");
      }

      const tokenBudget = planBudget(
        database,
        "local_integration_credential_budget",
        "credential_id",
        row.credential_id,
        now,
      );
      if (tokenBudget.state !== "spent") {
        applyBudgetPlan(
          database,
          "local_integration_credential_budget",
          "credential_id",
          row.credential_id,
          tokenBudget,
        );
        if (tokenBudget.state === "first_limited") {
          advanceIntegrationClock(database, effectiveNowMs);
          recordAuthorization(
            database,
            row.credential_id,
            "rate_limited",
            request.scope,
            "rate_limited",
            now,
          );
        }
        return { ok: false, reason: "rate_limited" } as const;
      }
      const routeBudget = planBudget(
        database,
        "local_integration_route_budget",
        "route_class",
        request.routeClass,
        now,
      );
      if (routeBudget.state !== "spent") {
        applyBudgetPlan(
          database,
          "local_integration_route_budget",
          "route_class",
          request.routeClass,
          routeBudget,
        );
        if (routeBudget.state === "first_limited") {
          advanceIntegrationClock(database, effectiveNowMs);
          recordAuthorization(
            database,
            row.credential_id,
            "rate_limited",
            request.scope,
            "route_rate_limited",
            now,
          );
        }
        return { ok: false, reason: "route_rate_limited" } as const;
      }

      advanceIntegrationClock(database, effectiveNowMs);
      applyBudgetPlan(
        database,
        "local_integration_credential_budget",
        "credential_id",
        row.credential_id,
        tokenBudget,
      );
      applyBudgetPlan(
        database,
        "local_integration_route_budget",
        "route_class",
        request.routeClass,
        routeBudget,
      );

      // Re-check mutable lifecycle and record success in the same write
      // transaction. A revoke that commits first makes this update change zero;
      // a revoke that commits after it is allowed to linearize after this request.
      // A read that lets go of the thread before it answers asks again:
      // assertLocalIntegrationCredentialStands.
      const used = database
        .prepare(
          `UPDATE local_integration_credential
              SET last_used_at = ?
            WHERE credential_id = ?
              AND revoked_at IS NULL
              AND expires_at > ?`,
        )
        .run(now, row.credential_id, now);
      if (Number(used.changes) === 0) {
        return { ok: false, reason: "revoked" } as const;
      }
      recordAuthorization(
        database,
        row.credential_id,
        "authorized",
        request.scope,
        null,
        now,
      );
      return {
        ok: true,
        principal: {
          credentialId: row.credential_id,
          audience: row.audience,
          scopes,
          expiresAt: row.expires_at,
          restrictions: {
            repoId: row.repo_id,
            dataNotBefore: row.data_not_before,
            dataNotAfter: row.data_not_after,
          },
          authorizedAt: now,
        },
      } as const;
    });
  } finally {
    database.close();
  }
}

/**
 * Ask again whether an admitted credential still stands, for a read that let go of
 * the thread after its admission: a revoke can commit while the read is waiting.
 *
 * Time is the later of the store's own clock, which has passed the expiry only when a
 * later operation did, and the time at the end of the read, when it gives one.
 */
export function assertLocalIntegrationCredentialStands(
  principal: LocalIntegrationPrincipal,
  options: { directory?: string; nowMs?: number } = {},
): void {
  const database = openLocalHistory(options.directory);
  try {
    const row = database
      .prepare(
        `SELECT credential.revoked_at, credential.expires_at, clock.last_seen_ms
           FROM local_integration_credential AS credential,
                local_integration_clock AS clock
          WHERE credential.credential_id = ? AND clock.singleton = 1`,
      )
      .get(principal.credentialId) as
      | { revoked_at: string | null; expires_at: string; last_seen_ms: number }
      | undefined;
    // An ended credential is pruned once there are enough of them.
    if (row === undefined || row.revoked_at !== null) {
      throw new LocalIntegrationCredentialEndedError("revoked");
    }
    const atMs = Math.max(row.last_seen_ms, options.nowMs ?? row.last_seen_ms);
    if (row.expires_at <= canonicalTimestamp(atMs, "authority time")) {
      throw new LocalIntegrationCredentialEndedError("expired");
    }
  } finally {
    database.close();
  }
}

export function revokeLocalIntegrationCredential(
  credentialId: string,
  options: { directory?: string; nowMs?: number } = {},
): boolean {
  if (!/^[0-9a-f]{32}$/.test(credentialId)) return false;
  const database = openLocalHistory(options.directory);
  try {
    return transaction(database, () => {
      const at = canonicalTimestamp(
        advanceIntegrationClock(database, options.nowMs ?? Date.now()),
        "revocation time",
      );
      const result = database
        .prepare(
          `UPDATE local_integration_credential
              SET revoked_at = ?
            WHERE credential_id = ? AND revoked_at IS NULL`,
        )
        .run(at, credentialId);
      if (Number(result.changes) > 0) {
        recordAuthorization(database, credentialId, "revoked", null, null, at);
        pruneInactiveCredentials(database, at);
      }
      return Number(result.changes) > 0;
    });
  } finally {
    database.close();
  }
}


export function listLocalIntegrationCredentials(
  options: { directory?: string; nowMs?: number } = {},
): IntegrationCredentialList<LocalIntegrationScope> {
  const database = openLocalHistory(options.directory);
  try {
    return transaction(database, () => {
      const now = canonicalTimestamp(
        advanceIntegrationClock(database, options.nowMs ?? Date.now()),
        "inventory time",
      );
      const rows = database
        .prepare(
          `WITH selected AS (
           SELECT * FROM local_integration_credential
            WHERE revoked_at IS NULL AND expires_at > ?
           UNION ALL
           SELECT * FROM (
             SELECT * FROM local_integration_credential
              WHERE revoked_at IS NOT NULL OR expires_at <= ?
              ORDER BY created_at DESC, credential_id DESC
              LIMIT ?
           )
         )
         SELECT credential.credential_id, credential.secret_hash,
                credential.audience, credential.created_at,
                credential.expires_at, credential.last_used_at,
                credential.revoked_at, credential.repo_id,
                credential.data_not_before, credential.data_not_after,
                COALESCE(group_concat(scope.scope, ','), '') AS scopes_csv
           FROM selected AS credential
           LEFT JOIN local_integration_credential_scope AS scope
             ON scope.credential_id = credential.credential_id
          GROUP BY credential.credential_id
          ORDER BY credential.created_at DESC, credential.credential_id DESC
          `,
        )
        .all(
          now,
          now,
          LOCAL_INTEGRATION_INACTIVE_CREDENTIAL_LIMIT,
        ) as unknown as CredentialRow[];
      const credentials: IntegrationCredentialSummary<LocalIntegrationScope>[] = rows.map((row) => {
        const projectRefs =
          row.repo_id === null
            ? undefined
            : [ensureLocalIntegrationProjectRefIn(database, row.repo_id, row.created_at)];
        const dateRange =
          row.data_not_before === null || row.data_not_after === null
            ? undefined
            : {
                from: row.data_not_before.slice(0, 10),
                through: row.data_not_after.slice(0, 10),
              };
        return {
          apiVersion: INTEGRATION_API_VERSION,
          credentialRef: `icr_${row.credential_id}`,
          audience: row.audience,
          scopes: scopesFrom(row),
          issuedAt: row.created_at,
          expiresAt: row.expires_at,
          lastUsedAt: row.last_used_at,
          revokedAt: row.revoked_at,
          ...(projectRefs === undefined && dateRange === undefined
            ? {}
            : {
                restrictions: {
                  ...(projectRefs === undefined ? {} : { projectRefs }),
                  ...(dateRange === undefined ? {} : { dateRange }),
                },
              }),
          rateLimit: {
            requestsPerMinute: LOCAL_INTEGRATION_REQUESTS_PER_MINUTE,
            burst: LOCAL_INTEGRATION_REQUESTS_PER_MINUTE,
          },
        };
      });
      return { apiVersion: INTEGRATION_API_VERSION, credentials };
    });
  } finally {
    database.close();
  }
}

