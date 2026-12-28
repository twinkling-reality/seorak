/**
 * Where the resource ledger lives (ADR 011 decision 11): its own file beside
 * the collector's other state, never inside `history.sqlite`. Honors
 * SEORAK_DIR through `collectorDir()`, so tests point it at a temp dir.
 */
import { join } from "node:path";
import { collectorDir } from "../paths.ts";

export const RESOURCES_DATABASE_FILE = "resources.sqlite";

export function resourcesDatabasePath(directory: string = collectorDir()): string {
  return join(directory, RESOURCES_DATABASE_FILE);
}
