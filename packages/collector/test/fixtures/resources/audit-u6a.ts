/**
 * The U6a audit's reproduced inputs (findings 1 to 8), each with the outcome
 * the fix gives. Every one of them came out `safe` before, or was offered the
 * wrong action; each must now classify exactly as below. Fixture strings
 * under the same invented home as the ASK table; nothing is read from disk.
 */
import type { ResourceFixAction, ResourceReason, ResourceState } from "@seorak/types";
import type { ClassifierContext, ClassifierEvidence } from "../../../src/resources/classifier.ts";
import type { ResourceRecord } from "../../../src/resources/store.ts";
import { ALPHA, CONTEXT, DAY, HOME, HOUR, IGNORED, NOW_MS, cleanGit, goodEvidence, record, type RecordShape } from "./ask.ts";

export interface AuditFixture {
  finding: number;
  item: string;
  record: ResourceRecord;
  evidence: ClassifierEvidence;
  context: ClassifierContext;
  expected: { state: ResourceState; reasons: ResourceReason[]; fix: ResourceFixAction | null };
}

const TMP = "/private/var/folders/xy/T";

function audit(
  finding: number,
  item: string,
  shape: RecordShape,
  evidence: Partial<ClassifierEvidence>,
  expected: AuditFixture["expected"],
  context: Partial<ClassifierContext> = {},
): AuditFixture {
  return { finding, item, record: record(shape), evidence: goodEvidence(shape.path, evidence), context: { ...CONTEXT, ...context }, expected };
}

const cloneInTemp: RecordShape = {
  kind: "temp_dir",
  path: `${TMP}/alpha-fix-123`,
  tool: "test-harness",
  ruleId: "S1",
  pattern: "$TMP/alpha-*",
  lastActivityAgoMs: 3 * DAY,
};
const dirtyNoRemote = cleanGit({ dirty: true, pushed: false, hasRemote: false, upstream: null, merged: null, linkedToRegistered: false });
const chrome: RecordShape = { kind: "cache", path: `${HOME}/Library/Caches/Google/Chrome`, tool: "chrome", ruleId: "S2", pattern: "~/Library/Caches/Google/Chrome" };
const node: RecordShape = { kind: "dependencies", path: `${ALPHA}/node_modules`, tool: "npm", root: ALPHA };
const lockfile = { source: "lockfile" as const, tracked: true };

export const AUDIT_U6A: readonly AuditFixture[] = [
  audit(1, "a temp folder named like the repository holds a dirty clone with no remote", cloneInTemp, { checkoutInside: true, git: dirtyNoRemote }, {
    state: "protected",
    reasons: ["source"],
    fix: null,
  }),
  audit(1, "the same temp folder when no complete walk said whether it holds a checkout", cloneInTemp, { checkoutInside: null }, {
    state: "needs_review",
    reasons: ["unverified"],
    // A temp path row: the runner builds neither clean nor trash for one, so nothing is offered (U7w). The scanner makes temp rows only as groups.
    fix: null,
  }),
  audit(
    1,
    "a temp entry no catalog rule names, made by nobody Seorak knows",
    { kind: "temp_dir", path: `${TMP}/TemporaryItems`, tool: "unknown", lastActivityAgoMs: 3 * DAY },
    {},
    // A temp path row: the runner builds neither clean nor trash for one, so nothing is offered (U7w). The scanner makes temp rows only as groups.
    { state: "needs_review", reasons: ["owner_unknown"], fix: null },
  ),
  audit(2, "node_modules holding a tracked file", node, { restore: lockfile, build: { ignored: true, trackedInside: true } }, {
    state: "protected",
    reasons: ["source"],
    fix: null,
  }),
  audit(2, "node_modules git does not ignore", node, { restore: lockfile, build: { ignored: false, trackedInside: false } }, {
    state: "needs_review",
    reasons: ["unverified"],
    fix: "trash",
  }),
  audit(
    3,
    "a temp folder whose recorded session ended two hours ago, with files written ten minutes ago",
    { ...cloneInTemp, path: `${TMP}/vitest-owned`, pattern: "$TMP/vitest-*", attribution: "recorded", ownerState: "ended", lastActivityAgoMs: 10 * 60 * 1000 },
    { ownerEndedAtMs: NOW_MS - 2 * HOUR },
    // A temp path row: the runner builds neither clean nor trash for one, so nothing is offered (U7w). The scanner makes temp rows only as groups.
    { state: "needs_review", reasons: ["recently_active"], fix: null },
  ),
  audit(4, "a Chrome cache whose real path is inside a registered checkout", chrome, { realPath: `${ALPHA}/src` }, {
    state: "protected",
    reasons: ["outside_roots"],
    fix: null,
  }),
  audit(
    6,
    "a standalone clone whose HEAD is merged and pushed",
    { kind: "worktree", path: `${HOME}/code/clone`, tool: "git" },
    { git: cleanGit({ linkedToRegistered: false }) },
    { state: "needs_review", reasons: ["owner_unknown"], fix: "trash" },
  ),
  audit(
    6,
    "a linked worktree whose HEAD could not be read",
    { kind: "worktree", path: `${ALPHA}/.claude/worktrees/nohead`, tool: "claude-code", root: ALPHA, attribution: "recorded", ownerState: "ended" },
    { ownerEndedAtMs: NOW_MS - 5 * DAY, git: cleanGit({ head: null }) },
    { state: "needs_review", reasons: ["unverified"], fix: "remove_worktree" },
  ),
  audit(
    7,
    "the ssh folder when the home is spelled with a trailing slash",
    { kind: "cache", path: `${HOME}/.ssh`, tool: "unknown" },
    {},
    { state: "protected", reasons: ["credential_home"], fix: null },
    { home: `${HOME}/` },
  ),
  audit(
    7,
    "the ssh folder spelled through .. with no real path",
    { kind: "cache", path: `${HOME}/Library/Caches/../../.ssh`, tool: "unknown" },
    { realPath: null },
    { state: "protected", reasons: ["credential_home"], fix: null },
  ),
  audit(
    7,
    "a path spelled through .. that lands nowhere protected",
    { kind: "cache", path: `${HOME}/Library/Caches/x/../y`, tool: "unknown" },
    { realPath: `${HOME}/Library/Caches/y` },
    { state: "needs_review", reasons: ["unverified"], fix: "trash" },
  ),
  audit(
    8,
    "Claude Code logs written ten minutes ago, on a row with no pattern",
    { kind: "cache", path: `${HOME}/Library/Caches/claude-cli-nodejs`, tool: "claude-code", ruleId: "S10", pattern: null, lastActivityAgoMs: 10 * 60 * 1000 },
    { currentVersion: false },
    { state: "needs_review", reasons: ["unverified"], fix: "trash" },
  ),
];

/** Finding 5: credential names the catalog missed. Mixed case on purpose: names compare folded. */
export const AUDIT_CREDENTIAL_NAMES: readonly string[] = [
  "AuthKey_ABC123XYZ.p8",
  "signing.p8",
  "client_secret.json",
  "client_secret_1234.apps.googleusercontent.com.json",
  "release.asc",
  "backup.gpg",
  "terraform.tfstate",
  "terraform.tfstate.backup",
  ".vault-token",
  "login.keychain-db",
  "kubeconfig",
  "KUBECONFIG",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  "cert.p12",
  "cert.pfx",
  "release.jks",
  "upload.keystore",
];
