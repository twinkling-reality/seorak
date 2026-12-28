/**
 * Opaque project and session reference mapping in `history.sqlite` for the
 * local private integration API.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  INTEGRATION_API_VERSION,
  type ExternalProjectRef,
  type ExternalSessionRef,
  type IntegrationProjectList,
} from "@seorak/types";
import { DISPLAYABLE_SESSION_SQL, openLocalHistory } from "../local-store.ts";
import {
  PROJECT_REF_PATTERN,
  REPO_ID_PATTERN,
  SESSION_REF_PATTERN,
  assertLocalIntegrationPersonalAuthority,
  canonicalTimestamp,
  randomHex,
  transaction,
} from "./types.ts";


export function ensureLocalIntegrationProjectRefIn(
  database: DatabaseSync,
  repoId: string,
  now: string,
): ExternalProjectRef {
  database
    .prepare(
      `INSERT OR IGNORE INTO local_integration_project_ref (
         external_ref, repo_id, created_at
       ) VALUES (?, ?, ?)`,
    )
    .run(`prj_${randomHex(16)}`, repoId, now);
  const row = database
    .prepare(
      "SELECT external_ref FROM local_integration_project_ref WHERE repo_id = ?",
    )
    .get(repoId) as { external_ref?: unknown } | undefined;
  if (!row)
    throw new Error("local integration project reference allocation failed");
  return String(row.external_ref) as ExternalProjectRef;
}

/** The project ref already held for `repoId`, minting none: null when it has none. */
export function readLocalIntegrationProjectRefIn(
  database: DatabaseSync,
  repoId: string,
): ExternalProjectRef | null {
  const row = database
    .prepare(
      "SELECT external_ref FROM local_integration_project_ref WHERE repo_id = ?",
    )
    .get(repoId) as { external_ref?: unknown } | undefined;
  return row ? (String(row.external_ref) as ExternalProjectRef) : null;
}

export function ensureLocalIntegrationProjectRef(
  repoId: string,
  options: { directory?: string; nowMs?: number } = {},
): ExternalProjectRef {
  if (!REPO_ID_PATTERN.test(repoId))
    throw new TypeError("invalid repository id");
  const database = openLocalHistory(options.directory);
  try {
    return ensureLocalIntegrationProjectRefIn(
      database,
      repoId,
      canonicalTimestamp(options.nowMs ?? Date.now(), "reference time"),
    );
  } finally {
    database.close();
  }
}

export function resolveLocalIntegrationProjectRef(
  projectRef: string,
  directory?: string,
): string | null {
  if (!PROJECT_REF_PATTERN.test(projectRef)) return null;
  const database = openLocalHistory(directory);
  try {
    const row = database
      .prepare(
        "SELECT repo_id FROM local_integration_project_ref WHERE external_ref = ?",
      )
      .get(projectRef) as { repo_id?: unknown } | undefined;
    return row ? String(row.repo_id) : null;
  } finally {
    database.close();
  }
}

export function listLocalIntegrationProjects(
  options: { directory?: string; nowMs?: number } = {},
): IntegrationProjectList {
  const database = openLocalHistory(options.directory);
  try {
    const now = canonicalTimestamp(
      options.nowMs ?? Date.now(),
      "reference time",
    );
    const rows = database
      .prepare(
        `SELECT repo_id, MAX(repo_label) AS repo_label
           FROM local_session
          WHERE ${DISPLAYABLE_SESSION_SQL}
          GROUP BY repo_id
          ORDER BY lower(MAX(repo_label)), repo_id
          LIMIT 500`,
      )
      .all() as Array<{ repo_id?: unknown; repo_label?: unknown }>;
    return {
      apiVersion: INTEGRATION_API_VERSION,
      projects: rows.map((row) => ({
        projectRef: ensureLocalIntegrationProjectRefIn(database, String(row.repo_id), now),
        label: String(row.repo_label),
      })),
    };
  } finally {
    database.close();
  }
}


export function ensureLocalIntegrationSessionRefIn(
  database: DatabaseSync,
  sessionId: string,
  now: string,
): ExternalSessionRef {
  database
    .prepare(
      `INSERT OR IGNORE INTO local_integration_session_ref (
         external_ref, session_id, created_at
       ) VALUES (?, ?, ?)`,
    )
    .run(`ses_${randomHex(16)}`, sessionId, now);
  const row = database
    .prepare(
      "SELECT external_ref FROM local_integration_session_ref WHERE session_id = ?",
    )
    .get(sessionId) as { external_ref?: unknown } | undefined;
  if (!row)
    throw new Error("local integration session reference allocation failed");
  return String(row.external_ref) as ExternalSessionRef;
}

export function resolveLocalIntegrationSessionRef(
  sessionRef: string,
  directory?: string,
): string | null {
  if (!SESSION_REF_PATTERN.test(sessionRef)) return null;
  const database = openLocalHistory(directory);
  try {
    return resolveLocalIntegrationSessionRefIn(database, sessionRef);
  } finally {
    database.close();
  }
}

export function resolveLocalIntegrationSessionRefIn(
  database: DatabaseSync,
  sessionRef: string,
): string | null {
  if (!SESSION_REF_PATTERN.test(sessionRef)) return null;
  const row = database
    .prepare(
      "SELECT session_id FROM local_integration_session_ref WHERE external_ref = ?",
    )
    .get(sessionRef) as { session_id?: unknown } | undefined;
  return row ? String(row.session_id) : null;
}

