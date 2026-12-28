/**
 * What a query over stored receipts and calls needs to know of them, without the engine in
 * `integrity/` that derives a receipt. A hook that runs at every start loads this.
 */
import type { SessionHygieneFacts } from "@seorak/types";

/** The names of the edit family, for a query that leaves the other calls in the store. */
export const EDIT_TOOL_NAME_LIST: readonly string[] = [
  "Edit",
  "MultiEdit",
  "Write",
  "ApplyPatch",
  "NotebookEdit",
];

export function hasHygieneWarning(hygiene: SessionHygieneFacts): boolean {
  return (
    hygiene.testFilesDeleted > 0 ||
    hygiene.testCasesDeleted > 0 ||
    hygiene.skipsAdded > 0 ||
    hygiene.suppressionsAdded > 0 ||
    hygiene.editThrashFiles > 0 ||
    (hygiene.assertionsWeakened ?? 0) > 0 ||
    (hygiene.gateFilesModified ?? 0) > 0 ||
    (hygiene.emptyCatchesAdded ?? 0) > 0
  );
}
