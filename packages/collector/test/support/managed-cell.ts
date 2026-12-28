/** A managed owner cell that takes every compact sync batch. */
import {
  ENTITLEMENT_SCHEMA_VERSION,
  hostedCapabilitiesForAuthority,
  LOCAL_CAPABILITIES,
  type CompactSyncBatch,
} from "@seorak/types";

/** What the cell answers with status 200, or null for a request it does not know. */
export function managedCellAnswer(
  path: string,
  method: string | undefined,
  body: string,
  nowMs: number,
  sent: CompactSyncBatch[],
): unknown {
  if (path === "/sync/health") {
    return {
      ok: true,
      compactSync: {
        currentProtocolVersion: 1,
        acceptedProtocolVersions: [1],
        limits: {
          batchBytes: 2 * 1024 * 1024,
          sessionsPerBatch: 64,
          hoursPerBatch: 24,
          archivesPerBatch: 8,
          transitionsPerBatch: 64,
          archiveCiphertextBytes: 1024 * 1024,
          modelsPerSession: 16,
          idCharacters: 256,
          labelCharacters: 255,
        },
      },
    };
  }
  if (path === "/entitlements") {
    return {
      schemaVersion: ENTITLEMENT_SCHEMA_VERSION,
      authority: "server",
      subject: { kind: "personal", id: "owner-1" },
      plan: "pro",
      state: "active",
      revision: 1,
      issuedAt: new Date(nowMs).toISOString(),
      refreshAfter: new Date(nowMs + 6 * 60 * 60_000).toISOString(),
      expiresAt: new Date(nowMs + 24 * 60 * 60_000).toISOString(),
      local: { ...LOCAL_CAPABILITIES },
      hosted: hostedCapabilitiesForAuthority("pro", "active"),
    };
  }
  if (method !== "POST" || path !== "/sync/v1/batches") return null;
  const batch = JSON.parse(body) as CompactSyncBatch;
  sent.push(batch);
  const { protocolVersion, installationId, sequence, batchId, batchSha256 } = batch;
  return {
    ...{ protocolVersion, installationId, sequence, batchId, batchSha256 },
    accepted: true,
    receivedAt: new Date(nowMs).toISOString(),
    entitlementRevision: 1,
  };
}
