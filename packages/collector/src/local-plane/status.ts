import {
  DATA_PLANE_PROTOCOL_VERSION,
  backlogIsEmpty,
  type DataPlaneStatus,
  type DataPlaneSurface,
  type ManagedSyncCoverage,
} from "@seorak/types/data-plane";
import {
  localManagedLifecycleWindow,
  localManagedSyncCoverage,
} from "../compact-sync.ts";
import { localHistoryThrough } from "../local-sync-store.ts";

export function buildLocalDataPlaneStatus(
  surfaces: readonly DataPlaneSurface[],
  options: { directory?: string; nowMs?: number } = {},
): DataPlaneStatus {
  const at = { ...options, nowMs: options.nowMs ?? Date.now() };
  const lifecycle = localManagedLifecycleWindow(at);
  return {
    schemaVersion: DATA_PLANE_PROTOCOL_VERSION,
    descriptor: {
      protocolVersion: DATA_PLANE_PROTOCOL_VERSION,
      authority: "local",
      operator: "local-machine",
      surfaces: [...surfaces],
      credentialRequired: false,
    },
    coverage: lifecycle === null ? null : localManagedSyncCoverage(at),
    lifecycle,
    rebaseline: null,
  };
}

export function buildSelfHostedDataPlaneStatus(
  surfaces: readonly DataPlaneSurface[],
  options: { directory?: string; nowMs?: number } = {},
): DataPlaneStatus {
  const nowMs = options.nowMs ?? Date.now();
  const observedAt = new Date(nowMs).toISOString();
  const through = localHistoryThrough(options.directory, nowMs);
  const synchronizedThrough =
    through !== null && Date.parse(through) <= nowMs ? through : null;
  const backlog = { sessions: 0, hours: 0, archives: 0 };
  const coverage: ManagedSyncCoverage = {
    schemaVersion: DATA_PLANE_PROTOCOL_VERSION,
    state: "current",
    synchronizedThrough,
    pendingFrom: null,
    backlog,
    lastAcceptedAt: null,
    lastAttemptAt: null,
    lastError: null,
    managedCopyComplete: synchronizedThrough !== null && backlogIsEmpty(backlog),
    observedAt,
  };
  return {
    schemaVersion: DATA_PLANE_PROTOCOL_VERSION,
    descriptor: {
      protocolVersion: DATA_PLANE_PROTOCOL_VERSION,
      authority: "remote",
      operator: "self-hosted",
      surfaces: [...surfaces],
      credentialRequired: true,
    },
    coverage,
    lifecycle: null,
    rebaseline: null,
  };
}
