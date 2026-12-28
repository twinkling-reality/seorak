/**
 * The readings a chat gets only on the owner's own machine: in the terminal, and
 * from the plane on its loopback binding.
 */
import type { ProjectMerges } from "@seorak/types";
import { buildLocalAccountsSnapshot } from "../accounts-snapshot.ts";
import type { MachinePosture } from "../capacity-sampling.ts";
import { buildCliPreflight, sampleForPreflight } from "../local-readings/cli-preflight.ts";
import {
  LOCAL_OWNER_RESOURCE_READER,
  queryDaemonCapacity,
  queryDaemonFootprint,
  queryLocalCapacity,
  queryLocalFootprint,
  queryLocalLeaks,
  queryLocalResources,
  type DaemonCapacityReader,
  type LocalCapacityReader,
} from "../local-resource-queries.ts";
import { skippedRepositoriesNote } from "../resources/skipped.ts";
import type { LocalChatReadAdapters } from "./types.ts";

const preflightFor = (
  repoId: string | null | undefined,
  options: Parameters<typeof buildCliPreflight>[0],
) => buildCliPreflight({ ...options, repoId: repoId ?? null });

export function createOwnerReadingAdapters(
  { merges, ...dirOpt }: { directory?: string; merges: ProjectMerges },
  nowMs: number,
  readCapacity?: LocalCapacityReader,
): Partial<LocalChatReadAdapters> {
  const at = { ...dirOpt, now: new Date(nowMs) };
  return {
    getAccounts: () => buildLocalAccountsSnapshot(at),
    getPreflight: (repoId) => preflightFor(repoId, { ...dirOpt, nowMs, merges }),
    getFootprint: () => queryLocalFootprint(LOCAL_OWNER_RESOURCE_READER, {}, at).footprint,
    getSkippedRepositories: () => skippedRepositoriesNote(process.platform, dirOpt.directory),
    getCapacity: () =>
      queryLocalCapacity(
        LOCAL_OWNER_RESOURCE_READER,
        { sessions: 1 },
        { ...at, ...(readCapacity !== undefined ? { readCapacity } : {}) },
      ).reading,
    // Without a ledger there are no findings because nothing looked for any.
    getLeaks: (days) => {
      const { availability, findings } = queryLocalLeaks(LOCAL_OWNER_RESOURCE_READER, days, at);
      return availability.reason === null ? findings : null;
    },
    getResources: () =>
      queryLocalResources(LOCAL_OWNER_RESOURCE_READER, { limit: 12 }, at).resources,
  };
}

/**
 * The same readings for the plane, which shares its thread with capture: those that
 * read the machine wait for it.
 */
export function createPlaneReadingAdapters(
  { merges, ...dirOpt }: { directory?: string; merges: ProjectMerges },
  nowMs: number,
  machine: {
    readCapacity: DaemonCapacityReader;
    readMachinePosture: () => Promise<MachinePosture>;
  },
): Partial<LocalChatReadAdapters> {
  const at = { ...dirOpt, now: new Date(nowMs), readCapacity: machine.readCapacity };
  return {
    ...createOwnerReadingAdapters({ ...dirOpt, merges }, nowMs),
    getPreflight: async (repoId) => {
      const sampled = await sampleForPreflight({ ...dirOpt, nowMs }, machine.readMachinePosture);
      return preflightFor(repoId, { ...dirOpt, ...sampled, merges });
    },
    getFootprint: async () =>
      (await queryDaemonFootprint(LOCAL_OWNER_RESOURCE_READER, {}, at)).footprint,
    getCapacity: async () =>
      (await queryDaemonCapacity(LOCAL_OWNER_RESOURCE_READER, { sessions: 1 }, at)).reading,
  };
}
