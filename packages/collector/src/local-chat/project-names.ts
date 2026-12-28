/**
 * What the chat reads of the record itself: when it begins, and the names of its
 * projects. The names say which project a question means, so that a question about
 * one run does not fold a period of history to learn that.
 */
import { NON_REPO_PROJECT_ID, NON_REPO_PROJECT_LABEL, type ProjectMerges } from "@seorak/types";
import { recordStart } from "../local-readings/record-start.ts";
import { DISPLAYABLE_SESSION_SQL, openLocalHistory } from "../local-store.ts";
import { projectFoldOn, projectIdOf } from "../project-fold.ts";
import { loadRepoIdentityLedger, neverRepoIdsIn } from "../repo-identity.ts";

export interface ProjectName {
  /** The project that it is merged into, or its own id. */
  repoId: string;
  project: string;
  /** The project that the overview counts this one in, for a folder that never was a repo. */
  countedIn?: string;
}

/**
 * Every name that a project has had, the newest first, with those of the projects merged
 * into it. A folder that never was a repo is also there under the name of the row that
 * holds them all.
 */
export function listLocalProjectNames(merges: ProjectMerges, directory?: string): ProjectName[] {
  const database = openLocalHistory(directory);
  try {
    const rows = database
      .prepare(
        `SELECT repo_id, repo_label
           FROM local_session
          WHERE ${DISPLAYABLE_SESSION_SQL}
          GROUP BY repo_id, repo_label
          ORDER BY MAX(last_event_at) DESC, repo_id, repo_label`,
      )
      .all() as Array<{ repo_id: unknown; repo_label: unknown }>;
    const names = new Map<string, ProjectName>();
    for (const row of rows) {
      const name = { repoId: projectIdOf(merges, String(row.repo_id)), project: String(row.repo_label) };
      const key = JSON.stringify(name);
      if (!names.has(key)) names.set(key, name);
    }
    const neverRepo = neverRepoIdsIn(loadRepoIdentityLedger().ledger);
    return [...names.values()].flatMap((name): ProjectName[] => {
      if (!neverRepo.has(name.repoId)) return [name];
      const folder = { ...name, countedIn: NON_REPO_PROJECT_ID };
      return [folder, { ...folder, project: NON_REPO_PROJECT_LABEL }];
    });
  } finally {
    database.close();
  }
}

/** The rows, each under the id and the name of the project that it counts in. */
export function inLocalProjects<Row extends { repoId: string; project: string }>(
  rows: readonly Row[],
  merges: ProjectMerges,
  directory?: string,
): Row[] {
  if (rows.length === 0) return [];
  const database = openLocalHistory(directory);
  try {
    return rows.map(projectFoldOn(database, merges).inProject);
  } finally {
    database.close();
  }
}

/** When the record begins. The overview says so only for the agents of its own period. */
export function readLocalRecordStart(directory?: string): string | null {
  const database = openLocalHistory(directory);
  try {
    return recordStart(database);
  } finally {
    database.close();
  }
}
