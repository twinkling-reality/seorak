/**
 * Classifier fixtures (ADR 011 decision 4). The ASK table is the owner's
 * audit's ASK tier, row by row: each item must classify exactly as the ADR
 * states. Beside it, one fixture per safe reason with its proof, and one for
 * every other reason, so every reason the types name is produced by some
 * fixture. Paths are fixture strings under an invented home; nothing here is
 * read from disk.
 */
import type { ResourceKind, ResourceReason, ResourceState } from "@seorak/types";
import type { ClassifierContext, ClassifierEvidence, GitEvidence } from "../../../src/resources/classifier.ts";
import { resourceIdFor } from "../../../src/resources/ids.ts";
import type { ResourceRecord } from "../../../src/resources/store.ts";

export const HOME = "/Users/dev";
export const ALPHA = `${HOME}/code/alpha`;
export const NOW_MS = Date.parse("2026-12-06T12:00:00.000Z");
export const NOW = new Date(NOW_MS);

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

export const CONTEXT: ClassifierContext = {
  platform: "darwin",
  home: HOME,
  seorakDir: `${HOME}/.seorak`,
  registeredCheckouts: [ALPHA],
  // The temp names discovery matched with S1: learned prefixes and the registered repository's label.
  tempPatterns: ["vitest-*", "harness-*", "alpha-*"],
  // Paths that are not there: whether their volume folds case is unknown, and identity sites compare exactly.
  foldsCase: () => null,
};

/** A folder git ignores and that holds no tracked file. */
export const IGNORED = { ignored: true, trackedInside: false };

/** Git facts of a clean worktree whose HEAD is merged and on a remote. */
export function cleanGit(overrides: Partial<GitEvidence> = {}): GitEvidence {
  return {
    broken: false,
    head: "1".repeat(40),
    upstream: "origin/feature",
    hasRemote: true,
    merged: true,
    pushed: true,
    dirty: false,
    statusDigest: "clean",
    staleLocks: 0,
    linkedToRegistered: true,
    linked: true,
    locked: false,
    ...overrides,
  };
}

/** Evidence where every check ran and passed. */
export function goodEvidence(path: string, overrides: Partial<ClassifierEvidence> = {}): ClassifierEvidence {
  return {
    realPath: path,
    stat: { uid: 501, socket: false },
    placement: { underRoot: true, sameDevice: true, mountPoint: false },
    keep: false,
    processInside: false,
    appRunning: false,
    credentialFiles: 0,
    synced: false,
    checkoutInside: false,
    ownerEndedAtMs: null,
    git: null,
    restore: null,
    build: null,
    siblingExists: null,
    currentVersion: null,
    appRestartedSinceStaged: null,
    ...overrides,
  };
}

export interface RecordShape {
  kind: ResourceKind;
  path: string;
  tool: string;
  root?: string;
  ruleId?: string | null;
  pattern?: string | null;
  attribution?: ResourceRecord["owner"]["attribution"];
  ownerState?: ResourceRecord["owner"]["state"];
  sessionId?: string | null;
  privateBytes?: number | null;
  lastActivityAgoMs?: number | null;
  bornAgoMs?: number | null;
}

export function record(shape: RecordShape): ResourceRecord {
  const location = { type: "path" as const, path: shape.path };
  const attribution = shape.attribution ?? (shape.ruleId ? "pattern" : "none");
  return {
    resourceId: resourceIdFor(shape.kind, location),
    kind: shape.kind,
    tool: shape.tool,
    scope: shape.path.startsWith(ALPHA) ? "project" : "machine",
    repoId: shape.path.startsWith(ALPHA) ? "r".repeat(64) : null,
    repoLabel: shape.path.startsWith(ALPHA) ? "alpha" : null,
    location,
    root: shape.root ?? shape.path,
    device: 1,
    inode: 4242,
    label: shape.path.slice(HOME.length + 1),
    layer: null,
    ruleId: shape.ruleId ?? null,
    pattern: shape.pattern ?? null,
    owner: {
      sessionId: shape.sessionId ?? (attribution === "recorded" || attribution === "lineage" ? "s-1" : null),
      agent: null,
      attribution,
      state: shape.ownerState ?? "unknown",
      command: null,
    },
    bytes: {
      apparent: 4_000_000,
      private: shape.privateBytes === undefined ? 3_000_000 : shape.privateBytes,
      basis: "apfs_private",
      measuredAt: iso(NOW_MS - HOUR),
      topMtimeMs: NOW_MS - 10 * DAY,
    },
    cloneGroup: null,
    group: null,
    firstSeenAt: iso(NOW_MS - 20 * DAY),
    bornAt: shape.bornAgoMs === null ? null : iso(NOW_MS - (shape.bornAgoMs ?? 20 * DAY)),
    lastActivityAt: shape.lastActivityAgoMs === null ? null : iso(NOW_MS - (shape.lastActivityAgoMs ?? 10 * DAY)),
    lastSeenAt: iso(NOW_MS - HOUR),
    goneAt: null,
    classification: { state: "needs_review", reasons: ["unverified"], checkedAt: iso(NOW_MS - HOUR), fingerprint: "0".repeat(64) },
    fix: null,
    prevent: null,
    facts: {},
  };
}

export interface ClassifierFixture {
  item: string;
  record: ResourceRecord;
  evidence: ClassifierEvidence;
  expected: { state: ResourceState; reasons: ResourceReason[] };
}

function fixture(item: string, shape: RecordShape, evidence: Partial<ClassifierEvidence>, state: ResourceState, reasons: ResourceReason[]): ClassifierFixture {
  return { item, record: record(shape), evidence: goodEvidence(shape.path, evidence), expected: { state, reasons } };
}

const WT = `${ALPHA}/.claude/worktrees`;
const ownedEnded = { attribution: "recorded" as const, ownerState: "ended" as const };
const endedLongAgo = { ownerEndedAtMs: NOW_MS - 5 * DAY };

/** The audit's ASK tier (ADR 011 "Seed catalog"), in the ADR's order. Reasons in enum order. */
export const ASK_TABLE: readonly ClassifierFixture[] = [
  fixture(
    "A21 clean worktree, HEAD on a remote but not merged",
    { kind: "worktree", path: `${WT}/a21`, tool: "claude-code", root: ALPHA, ...ownedEnded },
    { ...endedLongAgo, git: cleanGit({ merged: false }) },
    "needs_review",
    ["unmerged"],
  ),
  fixture(
    "A18 lead worktree with 6 commits on no remote",
    { kind: "worktree", path: `${WT}/a18`, tool: "claude-code", root: ALPHA, ...ownedEnded },
    { ...endedLongAgo, git: cleanGit({ merged: false, pushed: false }) },
    "needs_review",
    ["unmerged", "unpushed"],
  ),
  fixture(
    "A20 backup folder with 179 uncommitted changes",
    { kind: "worktree", path: `${HOME}/code/alpha-backup`, tool: "git", root: `${HOME}/code/alpha-backup` },
    { git: cleanGit({ dirty: true, statusDigest: "179", linkedToRegistered: false }) },
    "needs_review",
    ["dirty", "only_copy"],
  ),
  fixture(
    "A30 Antigravity sandbox, no remote, dirty, unique commits",
    { kind: "worktree", path: `${HOME}/.gemini/antigravity/scratch/sb1`, tool: "antigravity" },
    { git: cleanGit({ hasRemote: false, upstream: null, merged: null, pushed: false, dirty: true, linkedToRegistered: false }) },
    "needs_review",
    ["unpushed", "dirty", "only_copy"],
  ),
  fixture(
    "A25 Codex worktree whose .git points into a deleted repository",
    { kind: "worktree", path: `${HOME}/.codex/worktrees/c1/gone`, tool: "codex" },
    { git: cleanGit({ broken: true, head: null, upstream: null, merged: null, pushed: false, linkedToRegistered: false }) },
    "needs_review",
    ["broken"],
  ),
  fixture(
    "A34 harness data folder with token and key files inside",
    { kind: "temp_dir", path: "/private/var/folders/xy/T/harness-data-1", tool: "test-harness", ruleId: "S1", pattern: "$TMP/harness-*", lastActivityAgoMs: 5 * DAY },
    { credentialFiles: 2 },
    "needs_review",
    ["holds_credentials"],
  ),
  fixture(
    "A32 transcripts of a repository that no longer exists",
    { kind: "agent_data", path: `${HOME}/.claude/projects/-Users-dev-code-gone`, tool: "claude-code", lastActivityAgoMs: 30 * DAY },
    {},
    "needs_review",
    ["only_copy"],
  ),
  fixture(
    "A32 memory/ inside those transcripts",
    { kind: "agent_data", path: `${HOME}/.claude/projects/-Users-dev-code-gone/memory`, tool: "claude-code", lastActivityAgoMs: 30 * DAY },
    {},
    "protected",
    ["app_managed"],
  ),
  fixture(
    "A28 node_modules where another session works",
    { kind: "dependencies", path: `${ALPHA}/node_modules`, tool: "npm", root: ALPHA },
    { processInside: true, restore: { source: "lockfile", tracked: true }, build: IGNORED },
    "needs_review",
    ["in_use"],
  ),
  fixture(
    "uv cache while uvx MCP servers run from it",
    { kind: "cache", path: `${HOME}/Library/Caches/uv`, tool: "uv", ruleId: "S6", pattern: "~/Library/Caches/uv" },
    { processInside: true },
    "needs_review",
    ["in_use"],
  ),
  fixture(
    "A9 venv with no lockfile or manifest",
    { kind: "dependencies", path: `${ALPHA}/tools/.venv`, tool: "pip", root: ALPHA },
    { restore: { source: null, tracked: false }, build: IGNORED },
    "needs_review",
    ["not_reproducible"],
  ),
  fixture(
    "A23 repository with a three-month-old index.lock",
    { kind: "worktree", path: `${WT}/a23`, tool: "claude-code", root: ALPHA, ...ownedEnded },
    { ...endedLongAgo, git: cleanGit({ pushed: false, dirty: true, statusDigest: "a23", staleLocks: 1 }) },
    "needs_review",
    ["unpushed", "dirty", "stale_lock"],
  ),
  fixture(
    "A50 folder under iCloud-synced Documents",
    { kind: "dependencies", path: `${HOME}/Documents/site/node_modules`, tool: "npm", root: `${HOME}/Documents/site` },
    { synced: true, restore: { source: "lockfile", tracked: true }, build: IGNORED },
    "needs_review",
    ["synced"],
  ),
  fixture(
    "A31 Antigravity conversation database",
    { kind: "agent_data", path: `${HOME}/.gemini/antigravity/conversations`, tool: "antigravity" },
    {},
    "protected",
    ["app_managed"],
  ),
  fixture(
    "A31 Antigravity brain folder",
    { kind: "agent_data", path: `${HOME}/.gemini/antigravity/brain/b1`, tool: "antigravity" },
    {},
    "protected",
    ["app_managed"],
  ),
  fixture(
    "A10 root-owned framework",
    { kind: "cache", path: "/Library/Frameworks/Fixture.framework", tool: "unknown" },
    { stat: { uid: 0, socket: false } },
    "protected",
    ["needs_root"],
  ),
  fixture(
    "Lane D temp folder older than 2 days at the top with files written today",
    { kind: "temp_dir", path: "/private/var/folders/xy/T/vitest-lane-d", tool: "test-harness", ruleId: "S1", pattern: "$TMP/vitest-*", bornAgoMs: 4 * DAY, lastActivityAgoMs: 2 * HOUR },
    {},
    "needs_review",
    ["recently_active"],
  ),
];

/** One fixture per safe reason, with the proof it needs and nothing else in the way. */
export const SAFE_TABLE: readonly (ClassifierFixture & { fix: string | null; prevent: string | null })[] = [
  {
    ...fixture(
      "node_modules with a tracked lockfile",
      { kind: "dependencies", path: `${ALPHA}/node_modules`, tool: "npm", root: ALPHA },
      { restore: { source: "lockfile", tracked: true }, build: IGNORED },
      "safe",
      ["restores_from_lockfile"],
    ),
    fix: "clean",
    prevent: null,
  },
  {
    ...fixture(
      "cargo target beside Cargo.toml, ignored by git",
      { kind: "build_output", path: `${ALPHA}/crates/x/target`, tool: "cargo", root: ALPHA, ruleId: "S3", pattern: "<repo>/**/target", lastActivityAgoMs: 2 * DAY },
      { build: IGNORED, siblingExists: true },
      "safe",
      ["rebuilds_from_source"],
    ),
    fix: "clean",
    prevent: null,
  },
  {
    ...fixture(
      "a Next.js build folder, ignored by git",
      { kind: "build_output", path: `${ALPHA}/web/.next`, tool: "nextjs", root: ALPHA, ruleId: "S5", pattern: "<repo>/**/.next", lastActivityAgoMs: 2 * DAY },
      { build: IGNORED },
      "safe",
      ["rebuilds_from_source"],
    ),
    fix: "clean",
    prevent: null,
  },
  {
    ...fixture(
      "a dist folder git ignores, which no catalog rule names",
      { kind: "build_output", path: `${ALPHA}/dist`, tool: "unknown", root: ALPHA, lastActivityAgoMs: 2 * DAY },
      { build: IGNORED },
      "safe",
      ["rebuilds_from_source"],
    ),
    fix: "clean",
    prevent: null,
  },
  {
    ...fixture(
      "the uv cache with no uvx server running from it",
      { kind: "cache", path: `${HOME}/Library/Caches/uv`, tool: "uv", ruleId: "S6", pattern: "~/Library/Caches/uv" },
      {},
      "safe",
      ["refetches_from_registry"],
    ),
    // It prunes through uv's own binary, and this context finds none Seorak trusts, so no clean is offered (A2).
    fix: null,
    prevent: null,
  },
  {
    ...fixture(
      "the Maven repository with no process inside it",
      { kind: "cache", path: `${HOME}/.m2/repository`, tool: "maven", ruleId: "S6", pattern: "~/.m2/repository" },
      {},
      "safe",
      ["refetches_from_registry"],
    ),
    // A cache under an entry whose one precondition the runner checks, so its clean stays (U7w).
    fix: "clean",
    prevent: null,
  },
  {
    ...fixture(
      "the Codex cache with Codex not running",
      { kind: "cache", path: `${HOME}/.codex/cache`, tool: "codex", ruleId: "S9", pattern: "~/.codex/{.tmp,cache}" },
      {},
      "safe",
      ["refetches_from_registry"],
    ),
    // The runner does not build this entry's preconditions, so no clean is offered (U7w).
    fix: null,
    prevent: null,
  },
  {
    ...fixture(
      "Claude Code logs older than a day",
      { kind: "cache", path: `${HOME}/Library/Caches/claude-cli-nodejs`, tool: "claude-code", ruleId: "S10", pattern: "~/Library/Caches/claude-cli-nodejs", lastActivityAgoMs: 2 * DAY },
      {},
      "safe",
      ["refetches_from_registry"],
    ),
    // The runner does not build this entry's preconditions, so no clean is offered (U7w).
    fix: null,
    prevent: null,
  },
  {
    ...fixture(
      "a Cursor extension listed as obsolete, Cursor not running",
      { kind: "cache", path: `${HOME}/.cursor/extensions/old.ext-1.0.0`, tool: "cursor", ruleId: "S8", pattern: "~/.cursor/extensions/*" },
      { currentVersion: false },
      "safe",
      ["superseded_version"],
    ),
    // The runner does not build this entry's preconditions, so no clean is offered (U7w).
    fix: null,
    prevent: null,
  },
  {
    ...fixture(
      "an Electron update staged before the app restarted on a newer one",
      { kind: "cache", path: `${HOME}/Library/Caches/com.example.App.ShipIt/update.abc`, tool: "electron", ruleId: "S11", pattern: "~/Library/Caches/*.ShipIt/update.*" },
      { appRestartedSinceStaged: true },
      "safe",
      ["superseded_version"],
    ),
    // The runner does not build this entry's preconditions, so no clean is offered (U7w).
    fix: null,
    prevent: null,
  },
  {
    ...fixture(
      "Chrome cache with Chrome not running",
      { kind: "cache", path: `${HOME}/Library/Caches/Google/Chrome`, tool: "chrome", ruleId: "S2", pattern: "~/Library/Caches/Google/Chrome" },
      {},
      "safe",
      ["refetches_from_registry"],
    ),
    // The runner does not build this entry's preconditions, so no clean is offered (U7w).
    fix: null,
    prevent: null,
  },
  {
    ...fixture(
      "a Claude Code version the launcher no longer targets",
      { kind: "cache", path: `${HOME}/.local/share/claude/versions/2.0.1`, tool: "claude-code", ruleId: "S10", pattern: "~/.local/share/claude/versions/*" },
      { currentVersion: false },
      "safe",
      ["superseded_version"],
    ),
    // The runner does not build this entry's preconditions, so no clean is offered (U7w).
    fix: null,
    prevent: null,
  },
  {
    ...fixture(
      "a quiet harness temp folder",
      { kind: "temp_dir", path: "/private/var/folders/xy/T/vitest-quiet", tool: "test-harness", ruleId: "S1", pattern: "$TMP/vitest-*", lastActivityAgoMs: 3 * DAY },
      {},
      "safe",
      ["unreferenced_temp"],
    ),
    // temp_dir is not a kind the runner cleans as a path row, so no clean is offered (U7w); S1's name_not is not built either.
    fix: null,
    prevent: null,
  },
  {
    ...fixture(
      "a clean worktree, merged and pushed, its session ended two days ago",
      { kind: "worktree", path: `${WT}/done`, tool: "claude-code", root: ALPHA, ...ownedEnded, lastActivityAgoMs: 5 * DAY },
      { ownerEndedAtMs: NOW_MS - 2 * DAY, git: cleanGit() },
      "safe",
      ["recreatable_worktree"],
    ),
    fix: "remove_worktree",
    prevent: null,
  },
];

/** Every other reason, one fixture each where the ASK table does not already show it. */
export const REASON_TABLE: readonly ClassifierFixture[] = [
  fixture(
    "the main checkout of a registered repository",
    { kind: "worktree", path: ALPHA, tool: "git" },
    { git: cleanGit() },
    "protected",
    ["source"],
  ),
  fixture(
    "a build folder that holds tracked files",
    { kind: "build_output", path: `${ALPHA}/build`, tool: "unknown", root: ALPHA, lastActivityAgoMs: 5 * DAY },
    { build: { ignored: false, trackedInside: true } },
    "protected",
    ["source"],
  ),
  fixture(
    "a folder inside Seorak's own store",
    { kind: "temp_dir", path: `${HOME}/.seorak/actions`, tool: "unknown" },
    {},
    "protected",
    ["seorak_store"],
  ),
  fixture(
    "the ssh folder",
    { kind: "cache", path: `${HOME}/.ssh`, tool: "unknown" },
    {},
    "protected",
    ["credential_home"],
  ),
  fixture(
    "a folder holding a credential home",
    { kind: "agent_data", path: `${HOME}/.codex`, tool: "codex" },
    {},
    "protected",
    ["credential_home"],
  ),
  fixture(
    "a folder reached outside its declared root",
    { kind: "cache", path: `${HOME}/Library/Caches/Google/Chrome`, tool: "chrome", ruleId: "S2", pattern: "~/Library/Caches/Google/Chrome" },
    { placement: { underRoot: false, sameDevice: true, mountPoint: false } },
    "protected",
    ["outside_roots"],
  ),
  fixture(
    "a mount point",
    { kind: "cache", path: `${HOME}/Library/Caches/Google/Chrome`, tool: "chrome", ruleId: "S2", pattern: "~/Library/Caches/Google/Chrome" },
    { placement: { underRoot: true, sameDevice: false, mountPoint: true } },
    "protected",
    ["outside_roots"],
  ),
  fixture(
    "an item on the keep list",
    { kind: "temp_dir", path: "/private/var/folders/xy/T/vitest-kept", tool: "test-harness", ruleId: "S1", pattern: "$TMP/vitest-*", lastActivityAgoMs: 3 * DAY },
    { keep: true },
    "protected",
    ["keep_list"],
  ),
  fixture(
    "a cache no catalog rule names, made by nobody Seorak knows",
    { kind: "cache", path: `${HOME}/Library/Caches/ms-playwright`, tool: "playwright" },
    {},
    "needs_review",
    ["owner_unknown"],
  ),
  fixture(
    "a cache whose app is running",
    { kind: "cache", path: `${HOME}/Library/Caches/Google/Chrome`, tool: "chrome", ruleId: "S2", pattern: "~/Library/Caches/Google/Chrome" },
    { appRunning: true },
    "needs_review",
    ["in_use"],
  ),
  fixture(
    "a worktree whose session is live",
    { kind: "worktree", path: `${WT}/live`, tool: "claude-code", root: ALPHA, attribution: "recorded", ownerState: "live" },
    { git: cleanGit() },
    "needs_review",
    ["in_use"],
  ),
  fixture(
    "a worktree whose session ended an hour ago",
    { kind: "worktree", path: `${WT}/recent`, tool: "claude-code", root: ALPHA, ...ownedEnded },
    { ownerEndedAtMs: NOW_MS - HOUR, git: cleanGit() },
    "needs_review",
    ["recently_active"],
  ),
  fixture(
    "an item whose size was never measured",
    { kind: "temp_dir", path: "/private/var/folders/xy/T/vitest-unmeasured", tool: "test-harness", ruleId: "S1", pattern: "$TMP/vitest-*", lastActivityAgoMs: 3 * DAY, privateBytes: null },
    {},
    "needs_review",
    ["unverified"],
  ),
  fixture(
    "a build folder git does not ignore",
    { kind: "build_output", path: `${ALPHA}/out`, tool: "unknown", root: ALPHA, lastActivityAgoMs: 5 * DAY },
    { build: { ignored: false, trackedInside: false } },
    "needs_review",
    ["dirty"],
  ),
];

export { DAY, HOUR };
