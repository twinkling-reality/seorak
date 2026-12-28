/**
 * Windowed overview projection fold over local SQLite event history.
 */
import type { DatabaseSync } from "node:sqlite";
import type {
  LocalOverviewOptions,
  LocalOverviewProjection,
} from "./shared.ts";
import { assembleOverview } from "./overview/assembly.ts";
import { deriveSessionInputs } from "./overview/session-inputs.ts";
import { foldCurrentWindow } from "./overview/current-window.ts";
import { foldPriorWindow } from "./overview/prior-window.ts";
import { foldResidentSessions } from "./overview/resident.ts";
import { overviewFoldContext } from "./overview/context.ts";

/** Canonical local overview plus private-only, window-accurate token legs from
 * the same per-call and reconciled session-carrier fold. The wrapper above
 * keeps them off the public wire. */
export function buildLocalOverviewProjectionOn(
  database: DatabaseSync,
  options: LocalOverviewOptions,
): LocalOverviewProjection {
  const ctx = overviewFoldContext(database, options);
  foldPriorWindow(ctx);
  foldCurrentWindow(ctx);
  const residentAgentCapabilities = foldResidentSessions(ctx);
  const inputs = deriveSessionInputs(ctx, residentAgentCapabilities);
  return assembleOverview(ctx, inputs, options);
}
