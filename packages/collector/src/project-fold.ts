/**
 * Which project a stored repository id counts in: the one fold of every read that the
 * dashboard and the terminal show projects from.
 *
 * It holds the merges that the owner chose in the settings. The rows stay as they were
 * stored, so taking a merge back gives the old projects back. The private API does not
 * take it: a credential for one repository reads that one, whatever is merged into it.
 */
import type { DatabaseSync } from "node:sqlite";
import { resolveCanonicalRepoId, type ProjectMerges } from "@seorak/types";
import { DISPLAYABLE_SESSION_SQL } from "./local-store.ts";

export interface ProjectFold {
  /** The id of the project that `repoId` counts in, which is its own where nothing is merged. */
  idOf(repoId: string): string;
  /** Every id that counts in the same project as `repoId`, itself included. */
  membersOf(repoId: string): string[];
  /** The row with the id and the name of the project it counts in; the same row when that
   *  is its own. */
  inProject<Row extends { repoId: string; project: string }>(row: Row): Row;
  /** The same for a row or an event that carries the name as `repoLabel`. */
  labelled<Row extends { repoId: string; repoLabel?: string }>(row: Row): Row;
}

const NOTHING_MERGED: ProjectFold = {
  idOf: (repoId) => repoId,
  membersOf: (repoId) => [repoId],
  inProject: (row) => row,
  labelled: (row) => row,
};

const NEWEST_NAME_SQL = `
  SELECT repo_label AS label, last_event_at AS at FROM local_session
   WHERE repo_id = ? AND repo_label <> '' AND ${DISPLAYABLE_SESSION_SQL}
   ORDER BY last_event_at DESC LIMIT 1
`;

/** The id alone, for a reader that needs no name. */
export function projectIdOf(merges: ProjectMerges, repoId: string): string {
  const target = resolveCanonicalRepoId(merges, repoId);
  // Merges that lead in a circle name no project, so each id in it stays its own.
  return resolveCanonicalRepoId(merges, target) === target ? target : repoId;
}

export function projectFoldOn(database: DatabaseSync, merges: ProjectMerges | undefined): ProjectFold {
  const merged = Object.keys(merges?.byRepo ?? {});
  if (merges === undefined || merged.length === 0) return NOTHING_MERGED;

  const idOf = (repoId: string): string => projectIdOf(merges, repoId);
  const membersOf = (repoId: string): string[] => {
    const target = idOf(repoId);
    return [target, ...merged.filter((id) => id !== target && idOf(id) === target)];
  };

  const newestName = database.prepare(NEWEST_NAME_SQL);
  const names = new Map<string, string | null>();
  /** The newest name of the project's own id, else the newest one of an id merged into it. */
  const nameOf = (target: string): string | null => {
    let name = names.get(target);
    if (name === undefined) {
      const read = (id: string) => newestName.get(id) as { label: string; at: string } | undefined;
      name =
        (read(target) ??
          membersOf(target)
            .flatMap((id) => read(id) ?? [])
            .sort((a, b) => (a.at < b.at ? 1 : -1))[0])?.label ?? null;
      names.set(target, name);
    }
    return name;
  };

  return {
    idOf,
    membersOf,
    inProject: (row) => {
      const repoId = idOf(row.repoId);
      return repoId === row.repoId ? row : { ...row, repoId, project: nameOf(repoId) ?? row.project };
    },
    labelled: (row) => {
      const repoId = idOf(row.repoId);
      if (repoId === row.repoId) return row;
      const repoLabel = nameOf(repoId) ?? row.repoLabel;
      return { ...row, repoId, ...(repoLabel === undefined ? {} : { repoLabel }) };
    },
  };
}
