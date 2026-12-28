/**
 * What the session-start hook builds: session.start, the repository's toolchain, its entry in
 * the local registry, and the local cursors that later events are measured against.
 */
import { fileURLToPath } from "node:url";
import type { RepoToolchainEvent, SessionEvent } from "@seorak/types";
import { ACCOUNT_REF_PATTERN, CAPABILITY_REGISTRY, resolveCapabilities } from "@seorak/types";
import { resolveHookAccountRef } from "../accounts/hook-ref.ts";
import { SESSION_ID_SHAPE, type CanonicalInput } from "../adapters/types.ts";
import { classifyBranchWorkType } from "../branch-work-type.ts";
import { captureSettings } from "../capture-settings.ts";
import { AGENT_VERSION_SHAPE } from "../emit.ts";
import {
  currentBranch,
  forgetSessionStartCount,
  gitContext,
  githubRepositoryOf,
  momentumEnabled,
  readSessionStartGit,
  repoIdentity,
  repoIdentityOrCwd,
  writeSessionStartGit,
} from "../git.ts";
import { readLiveMachineFullState } from "../machine-hardware.ts";
import { openWorkOnRecord } from "../open-work.ts";
import { registerRepoFromCwd } from "../registry.ts";
import { detectToolchain } from "../toolchain.ts";
import { newEventId, nowIso } from "./envelope.ts";

/**
 * The Claude-Code agentVersion leg: process.env.CLAUDE_CODE_VERSION is an env var
 * anyone can set, so a non-conforming value (e.g. "2.0.14 (nightly)") shipped
 * verbatim would hit the emit pin (AGENT_VERSION_SHAPE) and THROW. The hook would
 * then record `hook-failed` and exit 1, with the session's start and its repo
 * registration lost. Degrade to "unknown" HERE at derivation, exactly as the codex
 * adapter's sanitizeVersion does, and against the EXACT same exported pin so the
 * two can never drift. The emit throw stays as the code-bug backstop.
 */
function agentVersionFromEnv(): string {
  const raw = process.env.CLAUDE_CODE_VERSION;
  return typeof raw === "string" && AGENT_VERSION_SHAPE.test(raw) ? raw : "unknown";
}

function resolveHookAgentVersion(input: CanonicalInput, agent: string): string {
  if (input.agentVersion !== undefined) {
    return AGENT_VERSION_SHAPE.test(input.agentVersion) ? input.agentVersion : "unknown";
  }
  if (agent === "claude-code") {
    return agentVersionFromEnv();
  }
  return "unknown";
}

export function toSessionStart(
  input: CanonicalInput,
): SessionEvent | undefined {
  if (!input.sessionId || !SESSION_ID_SHAPE.test(input.sessionId) || input.phase !== "start") {
    return undefined;
  }
  // The raw cwd is used LOCALLY only (git cwd + repo registration); the emitted
  // event carries the salted repoId + basename repoLabel, NEVER the absolute path.
  const cwd = input.cwd ?? process.cwd();
  const { repoId, repoLabel } = repoIdentityOrCwd(cwd);
  // Work-type from the branch-name prefix (classified on-machine, branch string
  // discarded — ADR-DM6). Gated by git capture; absent off a branch (non-repo /
  // detached / git off) so a non-git session carries no noisy "other".
  const branch = momentumEnabled() ? currentBranch(cwd) : null;
  const branchWorkType = branch ? classifyBranchWorkType(branch) : undefined;
  // The owner's default-OFF GitHub name opt-in: git reads the origin only when on.
  const githubRepository = captureSettings().githubRepository ? githubRepositoryOf(cwd) : null;
  const startedIntoFullMachine = readLiveMachineFullState();
  const agent = input.agent ?? "claude-code";
  const capabilities = CAPABILITY_REGISTRY[agent] ?? resolveCapabilities(agent);
  const parentSessionId =
    typeof input.parentSessionId === "string" && SESSION_ID_SHAPE.test(input.parentSessionId)
      ? input.parentSessionId
      : undefined;
  const rootSessionId =
    typeof input.rootSessionId === "string" && SESSION_ID_SHAPE.test(input.rootSessionId)
      ? input.rootSessionId
      : undefined;
  const depth =
    typeof input.depth === "number" &&
    Number.isInteger(input.depth) &&
    input.depth >= 0 &&
    input.depth <= 64
      ? input.depth
      : undefined;
  const accountRef =
    typeof input.accountRef === "string" && ACCOUNT_REF_PATTERN.test(input.accountRef)
      ? input.accountRef
      : resolveHookAccountRef({
          agent,
          argv: process.argv,
          env: process.env,
          ...(input.transcriptPath !== undefined
            ? { transcriptPath: input.transcriptPath }
            : {}),
        });
  return {
    kind: "session.start",
    eventId: newEventId(),
    sessionId: input.sessionId,
    at: nowIso(),
    repoId,
    repoLabel,
    agent,
    agentVersion: resolveHookAgentVersion(input, agent),
    capabilities,
    ...(branchWorkType !== undefined ? { branchWorkType } : {}),
    ...(githubRepository !== null ? { githubRepository } : {}),
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    ...(rootSessionId !== undefined ? { rootSessionId } : {}),
    ...(depth !== undefined ? { depth } : {}),
    ...(startedIntoFullMachine !== undefined ? { startedIntoFullMachine } : {}),
    ...(accountRef !== undefined ? { accountRef } : {}),
  };
}

/**
 * toRepoToolchain(input) — a repo-scoped RepoToolchainEvent (packageManager +
 * framework), appended alongside session.start. Undefined when the `toolchain`
 * capture setting is off or nothing is detected (no signal). ENUMS + salted id
 * only: the lockfile is existsSync'd, the manifest is read on-machine to match a
 * closed table and discarded. repoLabel rides only under the default-OFF
 * repoLabels opt-in (world-open read stays re-id-safe).
 */
export function toRepoToolchain(input: CanonicalInput): RepoToolchainEvent | undefined {
  if (!input.sessionId || input.phase !== "start" || !captureSettings().toolchain) {
    return undefined;
  }
  const cwd = input.cwd ?? process.cwd();
  const { packageManager, framework } = detectToolchain(cwd);
  if (packageManager === null && framework === null) return undefined;
  const { repoId, repoLabel } = repoIdentityOrCwd(cwd);
  return {
    kind: "repo.toolchain",
    eventId: newEventId(),
    sessionId: input.sessionId,
    at: nowIso(),
    repoId,
    gitContext: gitContext(cwd),
    packageManager,
    framework,
    ...(captureSettings().repoLabels ? { repoLabel } : {}),
  };
}

/**
 * registerSessionStartRepo(input) — register the repo behind this session's cwd
 * into the LOCAL daemon registry at session-start time, so the daemon records
 * its momentum soon after and in each sweep. Replaces the daemon's old
 * event-driven registration (the emitted session.start no longer carries the
 * absolute path). Side-effect only (no event); the absolute cwd is used as a git
 * cwd and stays LOCAL. No-op when momentum is disabled or the cwd is not a git repo (registerRepoFromCwd guards).
 */
function extractSessionStartCwd(input: unknown): string {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    const raw =
      (typeof obj.cwd === "string" && obj.cwd.length > 0 ? obj.cwd : undefined) ??
      (typeof obj.project_dir === "string" && obj.project_dir.length > 0
        ? obj.project_dir
        : undefined) ??
      (Array.isArray(obj.workspace_roots) &&
      typeof obj.workspace_roots[0] === "string" &&
      obj.workspace_roots[0].length > 0
        ? obj.workspace_roots[0]
        : undefined);
    if (raw) {
      if (raw.startsWith("file://")) {
        try {
          return fileURLToPath(raw);
        } catch {
          return process.cwd();
        }
      }
      return raw;
    }
  }
  return process.cwd();
}

export function registerSessionStartRepo(
  input: CanonicalInput | Record<string, unknown>,
): void {
  if (!momentumEnabled()) return;
  registerRepoFromCwd(extractSessionStartCwd(input), nowIso(), { isStart: true });
}

/**
 * Remember the session's start HEAD + git context in a LOCAL cursor so the
 * session.end hook can compute the session-bounded delta. Side-effect only (no
 * event); the stored sha never ships. Gated by SEORAK_MOMENTUM and a session id.
 */
export function recordSessionStartGit(input: CanonicalInput): void {
  // A compaction begins nothing: the commits since the real start are still to be counted.
  if (!input.sessionId || input.afterCompaction) return;
  const { sessionId, cwd = process.cwd() } = input;
  if (momentumEnabled()) {
    const repoId = repoIdentity(cwd)?.repoId ?? null;
    writeSessionStartGit(sessionId, cwd, repoId, openWorkOnRecord(sessionId, repoId));
    return;
  }
  // The commits until capture is on again are not the session's, so none count from the old start.
  const start = readSessionStartGit(sessionId);
  if (start !== null) forgetSessionStartCount(sessionId, start);
}
