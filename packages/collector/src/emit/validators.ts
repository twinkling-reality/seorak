/**
 * emit/validators.ts — the DEEP per-kind validators.
 *
 * `assertEmitSafe` (emit.ts) key-checks the top level against the registry. That check
 * cannot see INSIDE a nested object or array, and it says nothing about VALUES — so
 * every kind that carries either gets a validator here, and each one is a pure
 * function of the event that throws EmitAllowlistError or returns.
 *
 * The validators are keyed by kind and dispatched once, which is exactly what the
 * chain of mutually-exclusive `if (kind === …)` blocks did before: at most one ever
 * ran. Each function's internal check ORDER is load-bearing, because the message a
 * refusal produces is the record a redaction audit reads.
 *
 * A kind ABSENT from DEEP_VALIDATORS is not an oversight — it is the statement that
 * the top-level key-check is the whole guarantee for it (session.end,
 * session.notification, session.delta, session.prompt carry no nested shape and no
 * value the collector could smuggle content through).
 */
import {
  ACCOUNT_REF_PATTERN,
  GITHUB_REPOSITORY_PATTERN,
  INTEGRITY_EVENT_LIMITS,
  MACHINE_COMMAND_DESCRIPTOR_PATTERN,
  MACHINE_EVENT_LIMITS,
  MACHINE_HOUR_BUCKET_PATTERN,
  MACHINE_PLATFORMS,
  SESSION_COMPACT_TRIGGERS,
  SESSION_TURN_OUTCOMES,
  type SessionEvent,
} from "@seorak/types";
import { EVENT_LINE_SURVIVAL_COMMIT_LIMIT, EVENT_MODEL_LIMIT, EVENT_QUOTA_WINDOW_LIMIT } from "@seorak/types/event-validation";
import { EmitAllowlistError, isNonNegativeInt, isPlainObject } from "./guard.ts";
import {
  AGENT_IDS,
  AGENT_VERSION_SHAPE,
  BRANCH_WORK_TYPES,
  CAPABILITIES_ALLOWLIST,
  CAPABILITY_ENUMS,
  FILE_LANGUAGES,
  FRAMEWORKS,
  GIT_CONTEXTS,
  INTEGRITY_CHECK_KINDS,
  INTEGRITY_HYGIENE_ALLOWLIST,
  INTEGRITY_RECEIPT_ALLOWLIST,
  INTEGRITY_STATUSES,
  LINE_SURVIVAL_COMMIT_ALLOWLIST,
  LINE_SURVIVAL_FATES,
  LINE_SURVIVAL_RUNGS,
  MACHINE_AGENT_SLICE_ALLOWLIST,
  MACHINE_ARCH_SHAPE,
  MACHINE_CHIP_SHAPE,
  MACHINE_HARDWARE_ALLOWLIST,
  MACHINE_PROJECT_SLICE_ALLOWLIST,
  MACHINE_SATURATION_WINDOW_ALLOWLIST,
  MODEL_ID_SHAPE,
  MODEL_ITEM_ALLOWLIST,
  OPEN_AGENT_ID_SHAPE,
  PACKAGE_MANAGERS,
  QUOTA_WINDOW_ALLOWLIST,
  REPO_AGE_BANDS,
  REPO_SHAPE_ALLOWLIST,
  REPO_SIZE_BANDS,
  SALTED_HASH_RE,
  SESSION_TOKENS_MODEL_ALLOWLIST,
  TOOL_NAMES,
  UNDO_KINDS,
} from "./registry.ts";

/**
 * What a validator actually receives: an event whose kind is already established and
 * whose top-level keys are already allowlisted, but whose VALUES are still untrusted.
 *
 * Typing it as a bag of unknowns rather than as the narrowed event is the honest
 * signature, and it is the point of the tripwire: the declared type is exactly the
 * thing under suspicion here. A validator that trusted `SessionEvent` would be
 * checking what the compiler already believes instead of what the data says.
 */
export type EmitCandidate = Record<string, unknown>;

/**
 * Deep-validate the only nested object on session.start: capabilities. Booleans,
 * plus two closed string enums — a smuggled path/model/content key, an
 * off-enum value, or a non-boolean where a boolean belongs, all throw. Then the two
 * free-text-shaped scalars: agentVersion (an env var read verbatim by
 * hook-events/session-start.ts) and branchWorkType (a closed enum, never a branch name).
 */
function validateSessionStart(event: EmitCandidate): void {
  const capabilities = (event as { capabilities?: unknown }).capabilities;
  if (capabilities !== undefined) {
    if (!isPlainObject(capabilities)) {
      throw new EmitAllowlistError(`emit blocked: session.start capabilities is not an object`);
    }
    for (const [key, value] of Object.entries(capabilities)) {
      if (!CAPABILITIES_ALLOWLIST.includes(key)) {
        throw new EmitAllowlistError(
          `emit blocked: un-allowlisted key "${key}" on session.start capabilities`,
        );
      }
      const permitted = CAPABILITY_ENUMS[key];
      if (permitted) {
        // VALUE-pin the enum: a free string here could carry anything.
        if (typeof value !== "string" || !permitted.includes(value)) {
          throw new EmitAllowlistError(
            `emit blocked: capabilities.${key} ${JSON.stringify(value)} not in the closed enum`,
          );
        }
      } else if (typeof value !== "boolean") {
        throw new EmitAllowlistError(
          `emit blocked: capabilities.${key} must be a boolean`,
        );
      }
    }
  }

  // agentVersion VALUE-pin: a version-looking string, bounded length. The key
  // was allowlisted with no value check, and Claude Code fills it from an env
  // var read verbatim (hook-events/session-start.ts).
  const agentVersion = (event as { agentVersion?: unknown }).agentVersion;
  if (
    agentVersion !== undefined &&
    (typeof agentVersion !== "string" || !AGENT_VERSION_SHAPE.test(agentVersion))
  ) {
    throw new EmitAllowlistError(
      `emit blocked: session.start agentVersion ${JSON.stringify(agentVersion)} is not a version shape`,
    );
  }

  // githubRepository VALUE-pin: the strict lowercase owner/name, never a url, a
  // host, a path, or a credential. Present only under the owner's opt-in.
  const githubRepository = (event as { githubRepository?: unknown }).githubRepository;
  if (
    githubRepository !== undefined &&
    (typeof githubRepository !== "string" || !GITHUB_REPOSITORY_PATTERN.test(githubRepository))
  ) {
    throw new EmitAllowlistError(
      `emit blocked: session.start githubRepository is not a GitHub owner/name`,
    );
  }

  // branchWorkType VALUE-pin (CAPTURE-FOUNDATION ADR-CF4): a closed enum, never
  // a branch name (the classifier discards the branch string on-machine).
  const branchWorkType = (event as { branchWorkType?: unknown }).branchWorkType;
  if (
    branchWorkType !== undefined &&
    (typeof branchWorkType !== "string" || !BRANCH_WORK_TYPES.includes(branchWorkType))
  ) {
    throw new EmitAllowlistError(
      `emit blocked: session.start branchWorkType ${JSON.stringify(branchWorkType)} not in the closed enum`,
    );
  }

  const startedIntoFullMachine = (event as { startedIntoFullMachine?: unknown })
    .startedIntoFullMachine;
  if (
    startedIntoFullMachine !== undefined &&
    typeof startedIntoFullMachine !== "boolean"
  ) {
    throw new EmitAllowlistError(
      `emit blocked: session.start startedIntoFullMachine must be a boolean`,
    );
  }

  const agent = (event as { agent?: unknown }).agent;
  if (typeof agent !== "string" || !OPEN_AGENT_ID_SHAPE.test(agent)) {
    throw new EmitAllowlistError(
      `emit blocked: session.start agent is not a valid bounded identifier`,
    );
  }

  for (const field of ["parentSessionId", "rootSessionId"] as const) {
    const val = (event as Record<string, unknown>)[field];
    if (val !== undefined && !isBoundedId(val)) {
      throw new EmitAllowlistError(
        `emit blocked: session.start ${field} must be a bounded id`,
      );
    }
  }
  const depth = (event as { depth?: unknown }).depth;
  if (depth !== undefined && (!isNonNegativeInt(depth) || depth > 64)) {
    throw new EmitAllowlistError(
      `emit blocked: session.start depth must be an integer in 0..64`,
    );
  }
  const accountRef = (event as { accountRef?: unknown }).accountRef;
  if (
    accountRef !== undefined &&
    (typeof accountRef !== "string" || !ACCOUNT_REF_PATTERN.test(accountRef))
  ) {
    throw new EmitAllowlistError(
      `emit blocked: session.start accountRef must be an opaque acct_<32 hex> id`,
    );
  }
}

const isIntegrityCheckKind = (kind: unknown): boolean =>
  typeof kind === "string" && INTEGRITY_CHECK_KINDS.includes(kind);

/** The other kinds a command line proves: closed enum, each once, on a check that did not fail. */
function validateAlsoPassedKinds(event: EmitCandidate): void {
  const { alsoPassedKinds: others, verificationKind, verificationPassed, errored } = event as {
    alsoPassedKinds?: unknown;
    verificationKind?: unknown;
    verificationPassed?: unknown;
    errored?: unknown;
  };
  if (others === undefined) return;
  if (
    !Array.isArray(others) ||
    others.length === 0 ||
    // `Array.from` also shows the holes of an array.
    Array.from(others).some((kind) => !isIntegrityCheckKind(kind)) ||
    new Set(others).size !== others.length ||
    !isIntegrityCheckKind(verificationKind) ||
    others.includes(verificationKind) ||
    verificationPassed === false ||
    errored === true
  ) {
    throw new EmitAllowlistError("emit blocked: tool.call alsoPassedKinds invalid");
  }
}

/** The kinds in a command line without a known result: closed enum, each once, named nowhere else. */
function validateUnresolvedKinds(event: EmitCandidate): void {
  const { unresolvedKinds: open, alsoPassedKinds, verificationKind } = event as {
    unresolvedKinds?: unknown;
    alsoPassedKinds?: unknown[];
    verificationKind?: unknown;
  };
  if (open === undefined) return;
  if (
    !Array.isArray(open) ||
    open.length === 0 ||
    Array.from(open).some(
      (kind) =>
        !isIntegrityCheckKind(kind) || kind === verificationKind || alsoPassedKinds?.includes(kind),
    ) ||
    new Set(open).size !== open.length
  ) {
    throw new EmitAllowlistError("emit blocked: tool.call unresolvedKinds invalid");
  }
}

/** Deep-validate the only nested object array on tool.call: models[], plus the three
 *  closed enums this kind carries. */
function validateToolCall(event: EmitCandidate): void {
  // toolName VALUE-pin (CAPTURE-FOUNDATION ADR-CF2): the raw name is sanitized
  // to a closed set at the adapter (tool-name.ts); this is the runtime backstop
  // that a private `mcp__<server>__…` / any raw name can never ship.
  const toolName = (event as { toolName?: unknown }).toolName;
  if (typeof toolName !== "string" || !TOOL_NAMES.includes(toolName)) {
    throw new EmitAllowlistError(
      `emit blocked: tool.call toolName ${JSON.stringify(toolName)} not in the closed set`,
    );
  }

  // fileLanguage / undoKind VALUE-pins (CAPTURE-FOUNDATION ADR-CF5/CF6): closed
  // enums derived-and-discarded on-machine (extension family / a discarded git
  // command). Fingerprint-sensitive enough to earn a value-check fileCategory
  // was allowed to skip.
  const fileLanguage = (event as { fileLanguage?: unknown }).fileLanguage;
  if (
    fileLanguage !== undefined &&
    (typeof fileLanguage !== "string" || !FILE_LANGUAGES.includes(fileLanguage))
  ) {
    throw new EmitAllowlistError(
      `emit blocked: tool.call fileLanguage ${JSON.stringify(fileLanguage)} not in the closed enum`,
    );
  }

  const spawnedSessionId = (event as { spawnedSessionId?: unknown }).spawnedSessionId;
  if (spawnedSessionId !== undefined && !isBoundedId(spawnedSessionId)) {
    throw new EmitAllowlistError(
      `emit blocked: tool.call spawnedSessionId must be a bounded id`,
    );
  }
  validateAlsoPassedKinds(event);
  validateUnresolvedKinds(event);
  const spawnedSessionIds = (event as { spawnedSessionIds?: unknown }).spawnedSessionIds;
  if (spawnedSessionIds !== undefined) {
    if (
      !Array.isArray(spawnedSessionIds) ||
      spawnedSessionIds.length === 0 ||
      spawnedSessionIds.length > INTEGRITY_EVENT_LIMITS.maxSpawnedSessionIds
    ) {
      throw new EmitAllowlistError(
        `emit blocked: tool.call spawnedSessionIds must be a non-empty bounded array`,
      );
    }
    const seenSpawned = new Set<string>();
    for (const id of spawnedSessionIds) {
      if (!isBoundedId(id) || seenSpawned.has(id)) {
        throw new EmitAllowlistError(
          `emit blocked: tool.call spawnedSessionIds contains invalid or duplicate id`,
        );
      }
      seenSpawned.add(id);
    }
  }
  const undoKind = (event as { undoKind?: unknown }).undoKind;
  if (undoKind !== undefined && (typeof undoKind !== "string" || !UNDO_KINDS.includes(undoKind))) {
    throw new EmitAllowlistError(
      `emit blocked: tool.call undoKind ${JSON.stringify(undoKind)} not in the closed enum`,
    );
  }

  const durationMs = (event as { durationMs?: unknown }).durationMs;
  if (durationMs !== undefined && (!isNonNegativeInt(durationMs) || durationMs > 86_400_000)) {
    throw new EmitAllowlistError(
      `emit blocked: tool.call durationMs must be an integer in 0..86400000`,
    );
  }

  const models = (event as { models?: unknown }).models;
  if (models !== undefined) {
    if (!Array.isArray(models)) {
      throw new EmitAllowlistError(`emit blocked: tool.call models is not an array`);
    }
    if (models.length > EVENT_MODEL_LIMIT) {
      throw new EmitAllowlistError(
        `emit blocked: tool.call models exceeds the ${EVENT_MODEL_LIMIT} cap`,
      );
    }
    for (const item of models) {
      if (!isPlainObject(item)) {
        throw new EmitAllowlistError(`emit blocked: tool.call models item is not an object`);
      }
      for (const key of Object.keys(item)) {
        if (!MODEL_ITEM_ALLOWLIST.includes(key)) {
          throw new EmitAllowlistError(
            `emit blocked: un-allowlisted key "${key}" on tool.call models item`,
          );
        }
      }
      const { cacheWrite1hTokens: hourWrites, cacheWriteTokens: writes = 0 } = item;
      if (
        hourWrites !== undefined &&
        !(isNonNegativeInt(hourWrites) && hourWrites <= Number(writes))
      ) {
        throw new EmitAllowlistError(
          `emit blocked: cacheWrite1hTokens is a part of cacheWriteTokens and cannot be more`,
        );
      }
    }
  }
}

/**
 * Deep-validate session.tokens.models[] (CODEX-CAPTURE ADR-C2). Same reason as
 * tool.call's: the top-level key-check cannot see inside an array. Stricter than
 * tool.call's, because this carrier is fed by TAILING A FILE rather than by a hook we
 * shaped, so the model id gets a VALUE pin and every count must be a non-negative
 * integer. A negative token count is not a measurement, it is a bug escaping.
 */
function validateSessionTokens(event: EmitCandidate): void {
  const models = (event as { models?: unknown }).models;
  if (!Array.isArray(models)) {
    throw new EmitAllowlistError(`emit blocked: session.tokens models is not an array`);
  }
  if (models.length > EVENT_MODEL_LIMIT) {
    throw new EmitAllowlistError(
      `emit blocked: session.tokens models exceeds the ${EVENT_MODEL_LIMIT} cap`,
    );
  }
  for (const item of models) {
    if (!isPlainObject(item)) {
      throw new EmitAllowlistError(`emit blocked: session.tokens models item is not an object`);
    }
    for (const key of Object.keys(item)) {
      if (!SESSION_TOKENS_MODEL_ALLOWLIST.includes(key)) {
        throw new EmitAllowlistError(
          `emit blocked: un-allowlisted key "${key}" on session.tokens models item`,
        );
      }
    }
    const model = (item as { model?: unknown }).model;
    if (typeof model !== "string" || !MODEL_ID_SHAPE.test(model)) {
      throw new EmitAllowlistError(
        `emit blocked: session.tokens model ${JSON.stringify(model)} is not a model-id shape`,
      );
    }
    for (const field of [
      "inputTokens",
      "outputTokens",
      "cacheReadTokens",
      "cacheWriteTokens",
    ] as const) {
      if (!isNonNegativeInt((item as Record<string, unknown>)[field])) {
        throw new EmitAllowlistError(
          `emit blocked: session.tokens ${field} is not a non-negative integer`,
        );
      }
    }
  }
}

/**
 * Deep-VALUE-validate agent.quota (ADR-C15). Same posture as session.tokens.models[]:
 * the top-level key-check cannot see into an array, so every item key is pinned, and
 * every value is magnitude-checked. `rate_limits` is the densest un-audited surface
 * Codex hands us — it carries `plan_type`, a `credits.balance`, a `limit_id` — and NONE
 * of that travels. Only three numbers per window do, and this is what enforces it.
 */
/** session.turn VALUE-pin: the closed outcome enum, never a provider error string. */
function validateSessionTurn(event: EmitCandidate): void {
  const outcome = (event as { outcome?: unknown }).outcome;
  if (
    typeof outcome !== "string" ||
    !(SESSION_TURN_OUTCOMES as readonly string[]).includes(outcome)
  ) {
    throw new EmitAllowlistError(
      `emit blocked: session.turn outcome ${JSON.stringify(outcome)} not in the closed enum`,
    );
  }
}

function validateAgentQuota(event: EmitCandidate): void {
  const tool = (event as { tool?: unknown }).tool;
  // The shared wire schema keeps AgentId open for future adapters. This collector's
  // independent privacy tripwire still requires its locally registered adapter id;
  // adding an adapter updates that registry, not the published wire contract.
  if (typeof tool !== "string" || !AGENT_IDS.includes(tool)) {
    throw new EmitAllowlistError(
      `emit blocked: agent.quota tool is not a registered agent`,
    );
  }

  const accountRef = (event as { accountRef?: unknown }).accountRef;
  if (
    accountRef !== undefined &&
    (typeof accountRef !== "string" || !ACCOUNT_REF_PATTERN.test(accountRef))
  ) {
    throw new EmitAllowlistError(
      `emit blocked: agent.quota accountRef must be an opaque acct_<32 hex> id`,
    );
  }

  const windows = (event as { windows?: unknown }).windows;
  if (!Array.isArray(windows)) {
    throw new EmitAllowlistError(`emit blocked: agent.quota windows is not an array`);
  }
  if (windows.length === 0) {
    // An event with no usable window is not honest-empty, it is noise: it would land a
    // row in D1 that says nothing and would still win "newest snapshot" against a real
    // reading. The adapter drops the event instead of emitting one.
    throw new EmitAllowlistError(`emit blocked: agent.quota carries no windows`);
  }
  if (windows.length > EVENT_QUOTA_WINDOW_LIMIT) {
    throw new EmitAllowlistError(
      `emit blocked: agent.quota windows exceeds the ${EVENT_QUOTA_WINDOW_LIMIT} cap`,
    );
  }

  for (const item of windows) {
    if (!isPlainObject(item)) {
      throw new EmitAllowlistError(`emit blocked: agent.quota windows item is not an object`);
    }
    for (const key of Object.keys(item)) {
      if (!QUOTA_WINDOW_ALLOWLIST.includes(key)) {
        throw new EmitAllowlistError(
          `emit blocked: un-allowlisted key "${key}" on agent.quota windows item`,
        );
      }
    }
    if (!isNonNegativeInt(item.windowMinutes)) {
      throw new EmitAllowlistError(
        `emit blocked: agent.quota windowMinutes is not a non-negative integer`,
      );
    }
    // A share of a window is 0..100 BY DEFINITION. A value outside it is the provider
    // contradicting itself, and letting it through would overdraw (or invert) a gauge.
    const usedPercent = item.usedPercent;
    if (
      typeof usedPercent !== "number" ||
      !Number.isFinite(usedPercent) ||
      usedPercent < 0 ||
      usedPercent > 100
    ) {
      throw new EmitAllowlistError(
        `emit blocked: agent.quota usedPercent ${JSON.stringify(usedPercent)} is not 0..100`,
      );
    }
    // The liveness arbiter. A window we cannot date is one we can never tell apart from
    // the same reading a week stale, so an undateable window must never reach the wire.
    const resetsAt = item.resetsAt;
    if (
      typeof resetsAt !== "string" ||
      !Number.isFinite(Date.parse(resetsAt))
    ) {
      throw new EmitAllowlistError(
        `emit blocked: agent.quota resetsAt ${JSON.stringify(resetsAt)} is not an ISO instant`,
      );
    }
  }
}

/**
 * Deep-VALUE-validate session.linesurvival. The top-level key-check says nothing
 * about VALUES, so this event needs an explicit branch (the WS3 red-team finding):
 * the blame walk that produces these counts is the densest content surface in the
 * collector. Every COUNT is pinned to a finite non-negative int (with the
 * linesSurviving<=linesAuthored invariant) and every ENUM (fate/rung/gitContext) to
 * its closed set. The remaining string fields are content-free BY DERIVATION, not
 * pinned here: eventId/repoId are salted hashes and `at` an ISO timestamp
 * (git/identity.ts, git/line-survival.ts, survival.ts); `repoLabel` is a basename
 * behind the default-OFF opt-in (same provenance contract as fileLabel) — a basename
 * is arbitrary text and cannot be enum-checked.
 *
 * `commits[]` (ADR-H4) is the one nested shape, and the block at the end of this
 * function is what earns it: length-capped, every item key pinned, every count pinned,
 * and `id` pinned to a 64-hex SALTED hash so a raw 40-hex sha cannot ride out.
 */
function validateLineSurvival(event: EmitCandidate): void {
  const e = event;
  for (const k of ["commitsChecked", "linesAuthored", "linesSurviving"]) {
    if (!isNonNegativeInt(e[k])) {
      throw new EmitAllowlistError(`emit blocked: session.linesurvival ${k} must be a non-negative integer`);
    }
  }
  if ((e.linesSurviving as number) > (e.linesAuthored as number)) {
    throw new EmitAllowlistError(`emit blocked: session.linesurvival linesSurviving exceeds linesAuthored`);
  }
  if (typeof e.fate !== "string" || !LINE_SURVIVAL_FATES.includes(e.fate)) {
    throw new EmitAllowlistError(`emit blocked: session.linesurvival fate ${JSON.stringify(e.fate)} not in the closed enum`);
  }
  if (typeof e.rung !== "string" || !LINE_SURVIVAL_RUNGS.includes(e.rung)) {
    throw new EmitAllowlistError(`emit blocked: session.linesurvival rung ${JSON.stringify(e.rung)} not in the closed enum`);
  }
  if (typeof e.gitContext !== "string" || !GIT_CONTEXTS.includes(e.gitContext)) {
    throw new EmitAllowlistError(`emit blocked: session.linesurvival gitContext ${JSON.stringify(e.gitContext)} not in the closed enum`);
  }

  // ── commits[] (ADR-H4): the ONE nested shape, and the guard that permits it ──
  if (e.commits !== undefined) {
    if (!Array.isArray(e.commits)) {
      throw new EmitAllowlistError("emit blocked: session.linesurvival commits must be an array");
    }
    if (e.commits.length > EVENT_LINE_SURVIVAL_COMMIT_LIMIT) {
      throw new EmitAllowlistError(
        `emit blocked: session.linesurvival commits exceeds the ${EVENT_LINE_SURVIVAL_COMMIT_LIMIT} cap`,
      );
    }
    for (const raw of e.commits) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new EmitAllowlistError("emit blocked: session.linesurvival commits item must be an object");
      }
      const item = raw as Record<string, unknown>;
      // The top-level key-check cannot see inside an array, so pin the item keys here.
      for (const key of Object.keys(item)) {
        if (!LINE_SURVIVAL_COMMIT_ALLOWLIST.includes(key)) {
          throw new EmitAllowlistError(
            `emit blocked: un-allowlisted key "${key}" on session.linesurvival commits item`,
          );
        }
      }
      // A raw sha is a globally-correlatable fingerprint that would defeat the salted
      // repoId. Only the 64-hex SALTED id passes; a 40-hex sha is rejected by length.
      if (typeof item.id !== "string" || !SALTED_HASH_RE.test(item.id)) {
        throw new EmitAllowlistError(
          "emit blocked: session.linesurvival commits item id must be a 64-hex salted hash (never a sha)",
        );
      }
      for (const k of ["added", "contested", "authored"]) {
        if (!isNonNegativeInt(item[k])) {
          throw new EmitAllowlistError(
            `emit blocked: session.linesurvival commits item ${k} must be a non-negative integer`,
          );
        }
      }
      if ((item.authored as number) + (item.contested as number) > (item.added as number)) {
        throw new EmitAllowlistError(
          "emit blocked: session.linesurvival commits item authored+contested exceeds added",
        );
      }
    }
  }
  if (e.filesGoneFromTip !== undefined && !isNonNegativeInt(e.filesGoneFromTip)) {
    throw new EmitAllowlistError(
      "emit blocked: session.linesurvival filesGoneFromTip must be a non-negative integer",
    );
  }
}

/**
 * repo.toolchain VALUE-check (CAPTURE-FOUNDATION ADR-CF3). A NEW event kind gets
 * ONLY the top-level key-check, so its content-safety rests HERE: the manifest is
 * read during derivation, putting a raw dep name / string one property-assign away.
 * Pin the two enums (or null) + gitContext. `repoLabel` is a basename left UNPINNED
 * (content-free by derivation, repoLabels-gated).
 */
function validateRepoToolchain(event: EmitCandidate): void {
  const e = event;
  if (
    e.packageManager !== null &&
    (typeof e.packageManager !== "string" || !PACKAGE_MANAGERS.includes(e.packageManager))
  ) {
    throw new EmitAllowlistError(
      `emit blocked: repo.toolchain packageManager ${JSON.stringify(e.packageManager)} not in the closed enum (or null)`,
    );
  }
  if (
    e.framework !== null &&
    (typeof e.framework !== "string" || !FRAMEWORKS.includes(e.framework))
  ) {
    throw new EmitAllowlistError(
      `emit blocked: repo.toolchain framework ${JSON.stringify(e.framework)} not in the closed enum (or null)`,
    );
  }
  if (typeof e.gitContext !== "string" || !GIT_CONTEXTS.includes(e.gitContext)) {
    throw new EmitAllowlistError(
      `emit blocked: repo.toolchain gitContext ${JSON.stringify(e.gitContext)} not in the closed enum`,
    );
  }
}

/**
 * git.momentum repoShape deep VALUE-check (CAPTURE-FOUNDATION ADR-CF7): the
 * FIRST-EVER deep branch on git.momentum. repoShape is the first nested object on
 * this kind, so without this an unguarded string (e.g. a workspace-glob path)
 * could ride the top-level key-check alone. Pin every sub-key + value-type.
 */
function validateGitMomentum(event: EmitCandidate): void {
  const repoShape = (event as { repoShape?: unknown }).repoShape;
  if (repoShape !== undefined) {
    if (!isPlainObject(repoShape)) {
      throw new EmitAllowlistError(`emit blocked: git.momentum repoShape is not an object`);
    }
    for (const key of Object.keys(repoShape)) {
      if (!REPO_SHAPE_ALLOWLIST.includes(key)) {
        throw new EmitAllowlistError(
          `emit blocked: un-allowlisted key "${key}" on git.momentum repoShape`,
        );
      }
    }
    if (typeof repoShape.monorepo !== "boolean") {
      throw new EmitAllowlistError(`emit blocked: git.momentum repoShape.monorepo must be a boolean`);
    }
    if (typeof repoShape.sizeBand !== "string" || !REPO_SIZE_BANDS.includes(repoShape.sizeBand)) {
      throw new EmitAllowlistError(
        `emit blocked: git.momentum repoShape.sizeBand ${JSON.stringify(repoShape.sizeBand)} not in the closed enum`,
      );
    }
    if (typeof repoShape.ageBand !== "string" || !REPO_AGE_BANDS.includes(repoShape.ageBand)) {
      throw new EmitAllowlistError(
        `emit blocked: git.momentum repoShape.ageBand ${JSON.stringify(repoShape.ageBand)} not in the closed enum`,
      );
    }
  }
}

function isNonNegativeNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
  );
}

function isBucketSeconds(value: unknown): value is number {
  return isNonNegativeNumber(value) && value <= 3600;
}

function isBoundedId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 256;
}

function isBoundedLabel(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 255 &&
    !value.includes("/") &&
    !value.includes("\\")
  );
}

function isIsoInstant(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    Number.isFinite(Date.parse(value))
  );
}

function validateMachineLoad(event: EmitCandidate): void {
  if (!isBoundedId(event.deviceId)) {
    throw new EmitAllowlistError("emit blocked: machine.load deviceId must be a bounded id");
  }
  if (typeof event.bucket !== "string" || !MACHINE_HOUR_BUCKET_PATTERN.test(event.bucket)) {
    throw new EmitAllowlistError(
      `emit blocked: machine.load bucket ${JSON.stringify(event.bucket)} is not a UTC hour bucket`,
    );
  }
  const hw = event.hardware;
  if (!isPlainObject(hw)) {
    throw new EmitAllowlistError("emit blocked: machine.load hardware is not an object");
  }
  for (const key of Object.keys(hw)) {
    if (!MACHINE_HARDWARE_ALLOWLIST.includes(key)) {
      throw new EmitAllowlistError(
        `emit blocked: un-allowlisted key "${key}" on machine.load hardware`,
      );
    }
  }
  if (hw.chip !== null && (typeof hw.chip !== "string" || !MACHINE_CHIP_SHAPE.test(hw.chip))) {
    throw new EmitAllowlistError("emit blocked: machine.load hardware.chip is invalid");
  }
  if (
    hw.physicalCores !== null &&
    (!isNonNegativeInt(hw.physicalCores) || hw.physicalCores < 1)
  ) {
    throw new EmitAllowlistError("emit blocked: machine.load hardware.physicalCores is invalid");
  }
  if (!isNonNegativeInt(hw.logicalCores) || hw.logicalCores < 1 || hw.logicalCores > 4096) {
    throw new EmitAllowlistError("emit blocked: machine.load hardware.logicalCores is invalid");
  }
  if (!isNonNegativeInt(hw.memoryBytes) || hw.memoryBytes < 1) {
    throw new EmitAllowlistError("emit blocked: machine.load hardware.memoryBytes is invalid");
  }
  if (
    hw.platform !== null &&
    (typeof hw.platform !== "string" ||
      !(MACHINE_PLATFORMS as readonly string[]).includes(hw.platform))
  ) {
    throw new EmitAllowlistError("emit blocked: machine.load hardware.platform is invalid");
  }
  if (hw.arch !== null && (typeof hw.arch !== "string" || !MACHINE_ARCH_SHAPE.test(hw.arch))) {
    throw new EmitAllowlistError("emit blocked: machine.load hardware.arch is invalid");
  }

  if (event.latestLoad1m !== null && !isNonNegativeNumber(event.latestLoad1m)) {
    throw new EmitAllowlistError("emit blocked: machine.load latestLoad1m is invalid");
  }
  if (event.latestSwapUsedBytes !== null && !isNonNegativeInt(event.latestSwapUsedBytes)) {
    throw new EmitAllowlistError("emit blocked: machine.load latestSwapUsedBytes is invalid");
  }
  if (!isBucketSeconds(event.observedSeconds)) {
    throw new EmitAllowlistError("emit blocked: machine.load observedSeconds is invalid");
  }
  if (!isBucketSeconds(event.saturatedSeconds)) {
    throw new EmitAllowlistError("emit blocked: machine.load saturatedSeconds is invalid");
  }
  if (event.peakLoad1m !== null && !isNonNegativeNumber(event.peakLoad1m)) {
    throw new EmitAllowlistError("emit blocked: machine.load peakLoad1m is invalid");
  }
  if (event.peakAt !== null && !isIsoInstant(event.peakAt)) {
    throw new EmitAllowlistError("emit blocked: machine.load peakAt is invalid");
  }
  if (event.peakSwapBytes !== null && !isNonNegativeInt(event.peakSwapBytes)) {
    throw new EmitAllowlistError("emit blocked: machine.load peakSwapBytes is invalid");
  }
  if (!isNonNegativeNumber(event.unattributedCoreSeconds)) {
    throw new EmitAllowlistError("emit blocked: machine.load unattributedCoreSeconds is invalid");
  }

  if (!Array.isArray(event.byProject)) {
    throw new EmitAllowlistError("emit blocked: machine.load byProject is not an array");
  }
  if (event.byProject.length > MACHINE_EVENT_LIMITS.projectsPerBucket) {
    throw new EmitAllowlistError("emit blocked: machine.load byProject exceeds cap");
  }
  for (const item of event.byProject) {
    if (!isPlainObject(item)) {
      throw new EmitAllowlistError("emit blocked: machine.load byProject item is not an object");
    }
    for (const key of Object.keys(item)) {
      if (!MACHINE_PROJECT_SLICE_ALLOWLIST.includes(key)) {
        throw new EmitAllowlistError(
          `emit blocked: un-allowlisted key "${key}" on machine.load byProject item`,
        );
      }
    }
    if (typeof item.repoId !== "string" || !SALTED_HASH_RE.test(item.repoId)) {
      throw new EmitAllowlistError(
        "emit blocked: machine.load byProject repoId must be a 64-hex salted hash",
      );
    }
    if (!isBoundedLabel(item.repoLabel)) {
      throw new EmitAllowlistError(
        "emit blocked: machine.load byProject repoLabel must be a slash-free basename",
      );
    }
    if (
      !isNonNegativeNumber(item.loggedCoreSeconds) ||
      !isNonNegativeNumber(item.unloggedCoreSeconds) ||
      !isNonNegativeNumber(item.peakCores)
    ) {
      throw new EmitAllowlistError("emit blocked: machine.load byProject core metrics invalid");
    }
    if (item.peakMemoryBytes !== null && !isNonNegativeInt(item.peakMemoryBytes)) {
      throw new EmitAllowlistError("emit blocked: machine.load byProject peakMemoryBytes invalid");
    }
    if (!isBucketSeconds(item.saturatedSeconds)) {
      throw new EmitAllowlistError("emit blocked: machine.load byProject saturatedSeconds invalid");
    }
  }

  if (!Array.isArray(event.byAgent)) {
    throw new EmitAllowlistError("emit blocked: machine.load byAgent is not an array");
  }
  if (event.byAgent.length > MACHINE_EVENT_LIMITS.agentsPerBucket) {
    throw new EmitAllowlistError("emit blocked: machine.load byAgent exceeds cap");
  }
  for (const item of event.byAgent) {
    if (!isPlainObject(item)) {
      throw new EmitAllowlistError("emit blocked: machine.load byAgent item is not an object");
    }
    for (const key of Object.keys(item)) {
      if (!MACHINE_AGENT_SLICE_ALLOWLIST.includes(key)) {
        throw new EmitAllowlistError(
          `emit blocked: un-allowlisted key "${key}" on machine.load byAgent item`,
        );
      }
    }
    if (typeof item.agent !== "string" || !AGENT_IDS.includes(item.agent)) {
      throw new EmitAllowlistError("emit blocked: machine.load byAgent agent not registered");
    }
    if (!isNonNegativeNumber(item.coreSeconds) || !isNonNegativeNumber(item.peakCores)) {
      throw new EmitAllowlistError("emit blocked: machine.load byAgent core metrics invalid");
    }
  }

  if (!Array.isArray(event.saturationWindows)) {
    throw new EmitAllowlistError("emit blocked: machine.load saturationWindows is not an array");
  }
  if (event.saturationWindows.length > MACHINE_EVENT_LIMITS.saturationWindowsPerBucket) {
    throw new EmitAllowlistError("emit blocked: machine.load saturationWindows exceeds cap");
  }
  for (const win of event.saturationWindows) {
    if (!isPlainObject(win)) {
      throw new EmitAllowlistError(
        "emit blocked: machine.load saturationWindows item is not an object",
      );
    }
    for (const key of Object.keys(win)) {
      if (!MACHINE_SATURATION_WINDOW_ALLOWLIST.includes(key)) {
        throw new EmitAllowlistError(
          `emit blocked: un-allowlisted key "${key}" on machine.load saturationWindows item`,
        );
      }
    }
    if (!isIsoInstant(win.startedAt) || !isIsoInstant(win.endedAt)) {
      throw new EmitAllowlistError("emit blocked: machine.load window timestamps invalid");
    }
    if (
      !isNonNegativeNumber(win.durationSeconds) ||
      !isNonNegativeNumber(win.peakLoad1m) ||
      !isNonNegativeNumber(win.avgLoad1m)
    ) {
      throw new EmitAllowlistError("emit blocked: machine.load window metrics invalid");
    }
    if (win.peakSwapBytes !== null && !isNonNegativeInt(win.peakSwapBytes)) {
      throw new EmitAllowlistError("emit blocked: machine.load window peakSwapBytes invalid");
    }
    if (
      !Array.isArray(win.repoIds) ||
      win.repoIds.length > MACHINE_EVENT_LIMITS.repoIdsPerSaturationWindow ||
      win.repoIds.some((id) => typeof id !== "string" || !SALTED_HASH_RE.test(id))
    ) {
      throw new EmitAllowlistError("emit blocked: machine.load window repoIds invalid");
    }
    if (
      !Array.isArray(win.agents) ||
      win.agents.length > MACHINE_EVENT_LIMITS.agentsPerSaturationWindow ||
      win.agents.some((agent) => typeof agent !== "string" || !AGENT_IDS.includes(agent))
    ) {
      throw new EmitAllowlistError("emit blocked: machine.load window agents invalid");
    }
  }
}

function validateMachineCommand(event: EmitCandidate): void {
  if (!isBoundedId(event.deviceId) || !isBoundedId(event.commandRunId)) {
    throw new EmitAllowlistError(
      "emit blocked: machine.command deviceId and commandRunId must be bounded ids",
    );
  }
  if (
    typeof event.command !== "string" ||
    !MACHINE_COMMAND_DESCRIPTOR_PATTERN.test(event.command)
  ) {
    throw new EmitAllowlistError(
      `emit blocked: machine.command command ${JSON.stringify(event.command)} is not a sanitized descriptor`,
    );
  }
  if (!isIsoInstant(event.startedAt)) {
    throw new EmitAllowlistError("emit blocked: machine.command startedAt is invalid");
  }
  if (event.endedAt !== null && !isIsoInstant(event.endedAt)) {
    throw new EmitAllowlistError("emit blocked: machine.command endedAt is invalid");
  }
  if (
    !isNonNegativeNumber(event.durationSeconds) ||
    !isNonNegativeNumber(event.avgCores) ||
    !isNonNegativeNumber(event.peakCores)
  ) {
    throw new EmitAllowlistError("emit blocked: machine.command core metrics invalid");
  }
  if (event.peakMemoryBytes !== null && !isNonNegativeInt(event.peakMemoryBytes)) {
    throw new EmitAllowlistError("emit blocked: machine.command peakMemoryBytes invalid");
  }
  if (!isNonNegativeInt(event.cpuCores) || event.cpuCores < 1 || event.cpuCores > 4096) {
    throw new EmitAllowlistError("emit blocked: machine.command cpuCores invalid");
  }
  if (event.load1mAtStart !== null && !isNonNegativeNumber(event.load1mAtStart)) {
    throw new EmitAllowlistError("emit blocked: machine.command load1mAtStart invalid");
  }
  if (
    typeof event.startedIntoFullMachine !== "boolean" ||
    typeof event.ranDuringSaturation !== "boolean"
  ) {
    throw new EmitAllowlistError("emit blocked: machine.command flags must be booleans");
  }
  if (
    event.repoId !== null &&
    (typeof event.repoId !== "string" || !SALTED_HASH_RE.test(event.repoId))
  ) {
    throw new EmitAllowlistError(
      "emit blocked: machine.command repoId must be a 64-hex salted hash or null",
    );
  }
  if (event.repoLabel !== null && !isBoundedLabel(event.repoLabel)) {
    throw new EmitAllowlistError(
      "emit blocked: machine.command repoLabel must be a slash-free basename or null",
    );
  }
  if (event.joinedSessionId !== null && !isBoundedId(event.joinedSessionId)) {
    throw new EmitAllowlistError("emit blocked: machine.command joinedSessionId invalid");
  }
  if (
    event.agent !== null &&
    (typeof event.agent !== "string" || !AGENT_IDS.includes(event.agent))
  ) {
    throw new EmitAllowlistError("emit blocked: machine.command agent not registered");
  }
}

function validateSessionIntegrity(event: EmitCandidate): void {
  if (typeof event.repoId !== "string" || !SALTED_HASH_RE.test(event.repoId)) {
    throw new EmitAllowlistError(
      "emit blocked: session.integrity repoId must be a 64-hex salted hash",
    );
  }
  if (!isBoundedLabel(event.repoLabel)) {
    throw new EmitAllowlistError(
      "emit blocked: session.integrity repoLabel must be a slash-free basename",
    );
  }
  if (!isPlainObject(event.receipt)) {
    throw new EmitAllowlistError("emit blocked: session.integrity receipt is not an object");
  }
  for (const key of Object.keys(event.receipt)) {
    if (!INTEGRITY_RECEIPT_ALLOWLIST.includes(key)) {
      throw new EmitAllowlistError(
        `emit blocked: un-allowlisted key "${key}" on session.integrity receipt`,
      );
    }
  }
  const receipt = event.receipt;
  if (typeof receipt.status !== "string" || !INTEGRITY_STATUSES.includes(receipt.status)) {
    throw new EmitAllowlistError("emit blocked: session.integrity receipt.status invalid");
  }
  if (
    !isNonNegativeInt(receipt.editCalls) ||
    !isNonNegativeInt(receipt.verificationRunsTotal) ||
    !isNonNegativeInt(receipt.verificationRunsPassed) ||
    !isNonNegativeInt(receipt.unverifiedEditsAfterCheck) ||
    receipt.verificationRunsPassed > receipt.verificationRunsTotal ||
    receipt.unverifiedEditsAfterCheck > receipt.editCalls
  ) {
    throw new EmitAllowlistError("emit blocked: session.integrity receipt counts invalid");
  }
  if (
    receipt.lastVerificationPassed !== null &&
    typeof receipt.lastVerificationPassed !== "boolean"
  ) {
    throw new EmitAllowlistError(
      "emit blocked: session.integrity receipt.lastVerificationPassed invalid",
    );
  }
  if (
    !Array.isArray(receipt.verifiedKinds) ||
    receipt.verifiedKinds.length > INTEGRITY_CHECK_KINDS.length ||
    receipt.verifiedKinds.some(
      (k) => typeof k !== "string" || !INTEGRITY_CHECK_KINDS.includes(k),
    ) ||
    new Set(receipt.verifiedKinds).size !== receipt.verifiedKinds.length
  ) {
    throw new EmitAllowlistError(
      "emit blocked: session.integrity receipt.verifiedKinds invalid",
    );
  }
  if (!isPlainObject(receipt.hygiene)) {
    throw new EmitAllowlistError(
      "emit blocked: session.integrity receipt.hygiene is not an object",
    );
  }
  for (const key of Object.keys(receipt.hygiene)) {
    if (!INTEGRITY_HYGIENE_ALLOWLIST.includes(key)) {
      throw new EmitAllowlistError(
        `emit blocked: un-allowlisted key "${key}" on session.integrity hygiene`,
      );
    }
  }
  const hygiene = receipt.hygiene;
  if (
    typeof hygiene.diffInspected !== "boolean" ||
    !isNonNegativeInt(hygiene.testFilesDeleted) ||
    !isNonNegativeInt(hygiene.testCasesDeleted) ||
    !isNonNegativeInt(hygiene.skipsAdded) ||
    !isNonNegativeInt(hygiene.suppressionsAdded) ||
    !isNonNegativeInt(hygiene.editThrashFiles) ||
    (hygiene.assertionsWeakened !== undefined &&
      !isNonNegativeInt(hygiene.assertionsWeakened)) ||
    (hygiene.gateFilesModified !== undefined &&
      !isNonNegativeInt(hygiene.gateFilesModified)) ||
    (hygiene.emptyCatchesAdded !== undefined &&
      !isNonNegativeInt(hygiene.emptyCatchesAdded))
  ) {
    throw new EmitAllowlistError("emit blocked: session.integrity hygiene counts invalid");
  }

  const hasSession = event.rescuedFromSessionId !== undefined;
  const hasAgent = event.rescuedFromAgent !== undefined;
  const hasCount = event.rescuedFilesCount !== undefined;
  if (hasSession !== hasAgent || hasSession !== hasCount) {
    throw new EmitAllowlistError(
      "emit blocked: session.integrity rescue tuple must be complete or absent",
    );
  }
  if (hasSession) {
    if (
      !isBoundedId(event.rescuedFromSessionId) ||
      event.rescuedFromSessionId === event.sessionId ||
      typeof event.rescuedFromAgent !== "string" ||
      !OPEN_AGENT_ID_SHAPE.test(event.rescuedFromAgent) ||
      !isNonNegativeInt(event.rescuedFilesCount) ||
      event.rescuedFilesCount < 1
    ) {
      throw new EmitAllowlistError("emit blocked: session.integrity rescue fields invalid");
    }
  }
}

/**
 * The deep validator for each kind that has one. Kinds absent here are guarded by the
 * top-level key-check alone, deliberately — see the module header.
 *
 * `null`-prototype so a kind string that happens to name an Object.prototype member
 * ("toString", "constructor") can never resolve to a function here. `assertEmitSafe`
 * already refuses any kind outside EMIT_ALLOWLIST, so this is belt-and-braces on a
 * lookup keyed by attacker-adjacent data.
 */
function validateSessionCompact(event: EmitCandidate): void {
  const trigger = (event as { trigger?: unknown }).trigger;
  if (
    trigger !== undefined &&
    (typeof trigger !== "string" ||
      !(SESSION_COMPACT_TRIGGERS as readonly string[]).includes(trigger))
  ) {
    throw new EmitAllowlistError(
      `emit blocked: session.compact trigger ${JSON.stringify(trigger)} not in the closed enum`,
    );
  }
}

export const DEEP_VALIDATORS: Readonly<
  Partial<Record<SessionEvent["kind"], (event: EmitCandidate) => void>>
> = Object.assign(Object.create(null), {
  "session.start": validateSessionStart,
  "tool.call": validateToolCall,
  "session.tokens": validateSessionTokens,
  "agent.quota": validateAgentQuota,
  "session.turn": validateSessionTurn,
  "session.linesurvival": validateLineSurvival,
  "repo.toolchain": validateRepoToolchain,
  "git.momentum": validateGitMomentum,
  "machine.load": validateMachineLoad,
  "machine.command": validateMachineCommand,
  "session.integrity": validateSessionIntegrity,
  "session.compact": validateSessionCompact,
});
