/**
 * Every reader of a run tells the receipt fold which agent made the calls. Without it, an
 * edit made while a check of Claude Code ran reads as covered.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_NOTIFICATION_SETTINGS, type RunVerificationReceipt, type SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCliVerify } from "../src/cli-agent-tools.ts";
import { deriveSessionIntegrityEvent } from "../src/integrity/index.ts";
import {
  authorizeLocalIntegrationCredential,
  createLocalIntegrationCredential,
} from "../src/local-integration-store.ts";
import { sweepLocalInterventions } from "../src/local-intervention.ts";
import { queryLocalPrivateSessions, queryLocalPrivateVerifyRun } from "../src/local-private-queries.ts";
import { buildLocalReplay } from "../src/local-projection.ts";
import { appendLocalEvents } from "../src/local-store.ts";

const sessionId = "edit-during-check";
const repoId = "a".repeat(64);
const nowMs = Date.parse("2026-12-01T12:20:00.000Z");
const at = (seconds: number) => new Date(Date.parse("2026-12-01T12:00:00.000Z") + seconds * 1000).toISOString();
const open = { status: "stale_verification", unverifiedEditsAfterCheck: 1 };
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "edit-during-check-readers-"));
  vi.stubEnv("SEORAK_DIR", directory);
  vi.stubEnv("SEORAK_CONTROL_DIR", join(directory, "control"));
  mkdirSync(join(directory, "work"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

const base = {
  kind: "tool.call" as const, sessionId, inputTokens: 0, outputTokens: 0,
  cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, errored: false,
};
/** The first edit was made before the check began, the second three seconds into it. */
const events: SessionEvent[] = [
  { kind: "session.start", eventId: "start", sessionId, at: at(0), repoId, repoLabel: "work", agent: "claude-code", agentVersion: "2.1.358" },
  { ...base, eventId: "edit-1", at: at(10), toolName: "Edit", fileId: "1".repeat(64), durationMs: 3 },
  { ...base, eventId: "edit-2", at: at(23), toolName: "Edit", fileId: "2".repeat(64), durationMs: 3 },
  { ...base, eventId: "test", at: at(25), toolName: "Bash", verificationKind: "test", verificationPassed: true, durationMs: 5000 },
];
/** A receipt that was stored without the second edit, so that the answer counts again. */
const older: SessionEvent = {
  kind: "session.integrity", eventId: "receipt", sessionId, at: at(30), repoId, repoLabel: "work",
  receipt: {
    status: "clean", editCalls: 1, verifiedKinds: ["test"], verificationRunsTotal: 1,
    verificationRunsPassed: 1, lastVerificationPassed: true, unverifiedEditsAfterCheck: 0,
    hygiene: {
      diffInspected: true, testFilesDeleted: 0, testCasesDeleted: 0, skipsAdded: 0,
      suppressionsAdded: 0, editThrashFiles: 0, assertionsWeakened: 0, gateFilesModified: 0,
      emptyCatchesAdded: 0,
    },
  } satisfies RunVerificationReceipt,
};
const store = (...stored: SessionEvent[]) => expect(appendLocalEvents(stored, directory)).toBe(stored.length);

async function verifyRun() {
  const audience = "http://127.0.0.1:4318/api/v1";
  const { token } = createLocalIntegrationCredential({
    directory, audience, scopes: ["sessions:read"], nowMs, expiresAt: new Date(nowMs + 3_600_000).toISOString(),
  });
  const read = authorizeLocalIntegrationCredential(`Bearer ${token}`, {
    directory, audience, scope: "sessions:read", routeClass: "read", nowMs,
  });
  if (!read.ok) throw new Error("no principal");
  const now = new Date(nowMs);
  const { items } = queryLocalPrivateSessions(read.principal, { directory, limit: 1, cursor: null, now });
  return queryLocalPrivateVerifyRun(read.principal, items[0]!.sessionRef, { directory, now });
}

describe("an edit made while a check of Claude Code ran is open", () => {
  it("in the receipt that the end of the run stores", () => {
    const { receipt } = deriveSessionIntegrityEvent({ sessionId, agent: "claude-code", repoId, events });
    expect(receipt).toMatchObject(open);
  });

  it("in Replay", () => {
    store(...events);
    expect(buildLocalReplay(sessionId, { directory, nowMs })?.integrity).toMatchObject(open);
  });

  it("in seorak verify, which names the check", () => {
    store(...events);
    const result = buildCliVerify({ sessionId, directory, nowMs, cwd: join(directory, "work"), skipGit: true });
    expect(result).toMatchObject({ receipt: open, staleCheck: "test", readyToFinish: false });
  });

  it("in seorak verify and verify_run, also beside a receipt that they count again", async () => {
    store(...events);
    expect((await verifyRun()).receipt).toMatchObject(open);
    store(older);
    expect((await verifyRun()).receipt).toMatchObject(open);
    const result = buildCliVerify({ sessionId, directory, nowMs, cwd: join(directory, "work"), skipGit: true });
    expect(result).toMatchObject({ receipt: open, staleCheck: "test" });
  });

  it("in the alert of a run that waits", () => {
    store(...events);
    const settings = {
      notifications: DEFAULT_NOTIFICATION_SETTINGS, capture: {}, liveActivity: {},
      projectThemes: {}, projectMerges: {}, projectArchive: {},
    } as unknown as Parameters<typeof sweepLocalInterventions>[0];
    const fired = sweepLocalInterventions(settings, { directory, nowMs });
    expect(fired.find(({ kind }) => kind === "stale_verification")?.body).toContain("1 edit that the last passing test did not see");
  });
});
