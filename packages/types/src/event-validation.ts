/**
 * Publish-safe runtime contract for collector -> worker event ingestion.
 *
 * The TypeScript interfaces in events.ts protect code we compile together. This
 * module protects the HTTP boundary, old local logs, and independently upgraded
 * collectors. It contains only public wire shapes and resource limits: no
 * secrets, thresholds, or worker-only behavior.
 */
import { z } from "zod";
import { ACCOUNT_REF_PATTERN } from "./accounts.ts";
import { EVENT_BATCH_SCHEMA_VERSION } from "./event-protocol.ts";
import {
  GITHUB_REPOSITORY_PATTERN,
  LINE_SURVIVAL_RUNGS,
  SESSION_COMPACT_TRIGGERS,
  SESSION_END_REASONS,
  SESSION_TURN_OUTCOMES,
  UNDO_KINDS,
  type EventBatch,
  type SessionEvent,
} from "./events.ts";
import {
  INTEGRITY_EVENT_LIMITS,
  RUN_VERIFICATION_STATUSES,
  VERIFICATION_CHECK_KINDS,
} from "./integrity.ts";
import {
  MACHINE_COMMAND_DESCRIPTOR_PATTERN,
  MACHINE_EVENT_LIMITS,
  MACHINE_HOUR_BUCKET_PATTERN,
  MACHINE_PLATFORMS,
} from "./machine.ts";

export { EVENT_BATCH_SCHEMA_VERSION } from "./event-protocol.ts";
export const EVENT_BATCH_EVENT_LIMIT = 128;
export const EVENT_BATCH_BYTE_LIMIT = 524_288;
export const EVENT_MODEL_LIMIT = 16;
export const EVENT_QUOTA_WINDOW_LIMIT = 8;
export const EVENT_LINE_SURVIVAL_COMMIT_LIMIT = 100;

export const EVENT_STRING_LIMITS = {
  id: 256,
  label: 255,
  agent: 64,
  version: 64,
  model: 64,
  timestamp: 64,
} as const;

const nonNegativeInt = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positiveInt = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const nonNegativeNumber = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const boundedId = z.string().min(1).max(EVENT_STRING_LIMITS.id);
// basename("/") and a missing cwd can honestly produce an empty display
// label. The field remains present and bounded; consumers already render ids as
// the fallback rather than inventing a name.
const boundedLabel = z
  .string()
  .max(EVENT_STRING_LIMITS.label)
  .refine((value) => !value.includes("/") && !value.includes("\\"));
const boundedAgent = z
  .string()
  .min(1)
  .max(EVENT_STRING_LIMITS.agent)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const timestamp = z
  .iso
  .datetime({ offset: true })
  .max(EVENT_STRING_LIMITS.timestamp);
const modelId = z
  .string()
  .min(1)
  .max(EVENT_STRING_LIMITS.model)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const agentVersion = z
  .string()
  .min(1)
  .max(EVENT_STRING_LIMITS.version)
  .regex(/^[0-9A-Za-z._+-]+$/);
const saltedHash = z.string().regex(/^[0-9a-f]{64}$/);
const accountRef = z.string().regex(ACCOUNT_REF_PATTERN);

const gitContext = z.enum([
  "no-repo",
  "clean",
  "dirty-at-start",
  "detached",
  "no-remote",
]);

const envelope = {
  eventId: boundedId,
  sessionId: boundedId,
  at: timestamp,
} as const;

const capabilitiesSchema = z
  .object({
    hasTokens: z.boolean(),
    hasCacheTokens: z.boolean(),
    cost: z.enum(["billed", "estimated", "none"]),
    toolResult: z.enum(["both", "failures-only", "passes-only", "none"]),
    endReason: z.boolean().optional(),
    duration: z.enum(["measured", "inferred"]).optional(),
    verification: z.enum(["both", "failures-only", "passes-only", "none"]).optional(),
    costScope: z.enum(["call", "session"]).optional(),
    usageWindow: z.enum(["count", "ratio", "both", "none"]).optional(),
  })
  .strict();

const toolModelSchema = z
  .object({
    model: modelId,
    inputTokens: nonNegativeInt,
    outputTokens: nonNegativeInt,
    cacheReadTokens: nonNegativeInt,
    cacheWriteTokens: nonNegativeInt,
    cacheWrite1hTokens: nonNegativeInt.optional(),
    costUsd: nonNegativeNumber,
  })
  .strict()
  .refine((entry) => (entry.cacheWrite1hTokens ?? 0) <= entry.cacheWriteTokens, {
    path: ["cacheWrite1hTokens"],
    message: "cacheWrite1hTokens is a part of cacheWriteTokens and cannot be more",
  });

const sessionTokenModelSchema = z
  .object({
    model: modelId,
    inputTokens: nonNegativeInt,
    outputTokens: nonNegativeInt,
    cacheReadTokens: nonNegativeInt,
    cacheWriteTokens: nonNegativeInt,
  })
  .strict();

const lineSurvivalCommitSchema = z
  .object({
    id: saltedHash,
    added: nonNegativeInt,
    contested: nonNegativeInt,
    authored: nonNegativeInt,
  })
  .strict()
  .refine((commit) => commit.authored + commit.contested <= commit.added);

export const SessionStartEventSchema = z
  .object({
    kind: z.literal("session.start"),
    ...envelope,
    repoId: saltedHash,
    repoLabel: boundedLabel,
    agent: boundedAgent,
    agentVersion,
    capabilities: capabilitiesSchema.optional(),
    branchWorkType: z.enum(["feature", "fix", "refactor", "chore", "other"]).optional(),
    githubRepository: z.string().regex(GITHUB_REPOSITORY_PATTERN).optional(),
    parentSessionId: boundedId.optional(),
    rootSessionId: boundedId.optional(),
    depth: nonNegativeInt.optional(),
    startedIntoFullMachine: z.boolean().optional(),
    accountRef: accountRef.optional(),
  })
  .strict();

export const ToolCallEventSchema = z
  .object({
    kind: z.literal("tool.call"),
    ...envelope,
    toolName: z.enum([
      "Task",
      "Bash",
      "BashOutput",
      "KillShell",
      "KillBash",
      "Glob",
      "Grep",
      "Read",
      "Edit",
      "MultiEdit",
      "Write",
      "NotebookEdit",
      "WebFetch",
      "WebSearch",
      "TodoWrite",
      "ExitPlanMode",
      "SlashCommand",
      "ListMcpResources",
      "ReadMcpResource",
      "Shell",
      "ApplyPatch",
      "mcp",
      "other",
    ]),
    inputTokens: nonNegativeInt,
    outputTokens: nonNegativeInt,
    cacheReadTokens: nonNegativeInt,
    cacheWriteTokens: nonNegativeInt,
    costUsd: nonNegativeNumber,
    errored: z.boolean().optional(),
    models: z.array(toolModelSchema).min(1).max(EVENT_MODEL_LIMIT).optional(),
    linesAdded: nonNegativeInt.optional(),
    linesRemoved: nonNegativeInt.optional(),
    fileId: saltedHash.optional(),
    dirId: saltedHash.optional(),
    fileCategory: z
      .enum(["source", "test", "config", "styles", "docs", "data", "other"])
      .optional(),
    fileLabel: boundedLabel.optional(),
    dirLabel: boundedLabel.optional(),
    verificationKind: z.enum(["test", "build", "typecheck", "lint"]).optional(),
    verificationPassed: z.boolean().optional(),
    alsoPassedKinds: z
      .array(z.enum(VERIFICATION_CHECK_KINDS))
      .min(1)
      .max(VERIFICATION_CHECK_KINDS.length - 1)
      .optional(),
    unresolvedKinds: z
      .array(z.enum(VERIFICATION_CHECK_KINDS))
      .min(1)
      .max(VERIFICATION_CHECK_KINDS.length)
      .optional(),
    fileLanguage: z
      .enum([
        "typescript",
        "javascript",
        "python",
        "rust",
        "go",
        "java",
        "kotlin",
        "swift",
        "c",
        "cpp",
        "csharp",
        "ruby",
        "php",
        "shell",
        "lua",
        "html",
        "css",
        "sql",
        "markdown",
        "json",
        "yaml",
        "toml",
        "vue",
        "svelte",
      ])
      .optional(),
    undoKind: z.enum(UNDO_KINDS).optional(),
    spawnedSessionId: boundedId.optional(),
    spawnedSessionIds: z
      .array(boundedId)
      .min(1)
      .max(INTEGRITY_EVENT_LIMITS.maxSpawnedSessionIds)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    durationMs: z.number().int().min(0).max(86_400_000).optional(),
  })
  .strict()
  .superRefine((call, ctx) => {
    const others = call.alsoPassedKinds;
    const named = [...(others ?? []), ...(call.verificationKind ? [call.verificationKind] : [])];
    const open = call.unresolvedKinds ?? [];
    if (new Set(open).size !== open.length || open.some((kind) => named.includes(kind))) {
      ctx.addIssue({
        code: "custom",
        message: "unresolvedKinds names each kind once, and none that has a word of its own",
      });
    }
    if (others === undefined) return;
    if (
      call.verificationKind === undefined ||
      others.includes(call.verificationKind) ||
      new Set(others).size !== others.length
    ) {
      ctx.addIssue({
        code: "custom",
        message: "alsoPassedKinds names each other kind once, beside a verificationKind",
      });
    }
    if (call.errored === true || call.verificationPassed === false) {
      ctx.addIssue({ code: "custom", message: "a call that failed proves no other kind" });
    }
  });

export const SessionEndEventSchema = z
  .object({
    kind: z.literal("session.end"),
    ...envelope,
    reason: z.enum(SESSION_END_REASONS),
  })
  .strict();

export const SessionNotificationEventSchema = z
  .object({
    kind: z.literal("session.notification"),
    ...envelope,
    notificationType: z.enum(["permission_prompt", "idle_prompt", "other"]),
  })
  .strict();

export const SessionTurnEventSchema = z
  .object({
    kind: z.literal("session.turn"),
    ...envelope,
    outcome: z.enum(SESSION_TURN_OUTCOMES),
  })
  .strict();

export const GitMomentumEventSchema = z
  .object({
    kind: z.literal("git.momentum"),
    ...envelope,
    repoId: saltedHash,
    repoLabel: boundedLabel,
    gitContext,
    windowDays: positiveInt,
    commits: nonNegativeInt,
    filesTouched: nonNegativeInt,
    linesAdded: nonNegativeInt,
    linesDeleted: nonNegativeInt,
    generatedLinesExcluded: nonNegativeInt,
    repoShape: z
      .object({
        monorepo: z.boolean(),
        sizeBand: z.enum(["xs", "s", "m", "l", "xl"]),
        ageBand: z.enum(["new", "recent", "established", "mature"]),
      })
      .strict()
      .optional(),
  })
  .strict();

export const SessionDeltaEventSchema = z
  .object({
    kind: z.literal("session.delta"),
    ...envelope,
    repoId: saltedHash,
    repoLabel: boundedLabel,
    gitContext,
    startGitContext: gitContext,
    commitsLanded: nonNegativeInt.optional(),
    headMoved: z.boolean(),
    filesTouchedUncommitted: nonNegativeInt,
    linesAddedUncommitted: nonNegativeInt,
    linesDeletedUncommitted: nonNegativeInt,
    generatedLinesExcludedUncommitted: nonNegativeInt,
  })
  .strict();

export const SessionLineSurvivalEventSchema = z
  .object({
    kind: z.literal("session.linesurvival"),
    ...envelope,
    repoId: saltedHash,
    repoLabel: boundedLabel.optional(),
    gitContext,
    rung: z.enum(LINE_SURVIVAL_RUNGS),
    fate: z.enum(["retained", "overwritten", "unreachable", "unknown"]),
    commitsChecked: positiveInt,
    linesAuthored: nonNegativeInt,
    linesSurviving: nonNegativeInt,
    commits: z
      .array(lineSurvivalCommitSchema)
      .min(1)
      .max(EVENT_LINE_SURVIVAL_COMMIT_LIMIT)
      .optional(),
    filesGoneFromTip: nonNegativeInt.optional(),
  })
  .strict()
  .refine((event) => event.linesSurviving <= event.linesAuthored);

export const RepoToolchainEventSchema = z
  .object({
    kind: z.literal("repo.toolchain"),
    ...envelope,
    repoId: saltedHash,
    repoLabel: boundedLabel.optional(),
    gitContext,
    packageManager: z
      .enum([
        "npm",
        "pnpm",
        "yarn",
        "bun",
        "pip",
        "poetry",
        "uv",
        "pipenv",
        "cargo",
        "gomod",
        "bundler",
        "composer",
        "maven",
        "gradle",
      ])
      .nullable(),
    framework: z
      .enum([
        "next",
        "nuxt",
        "remix",
        "sveltekit",
        "astro",
        "react",
        "vue",
        "svelte",
        "angular",
        "solid",
        "expo",
        "react-native",
        "electron",
        "express",
        "fastify",
        "nest",
        "django",
        "flask",
        "fastapi",
        "rails",
        "laravel",
        "spring",
      ])
      .nullable(),
  })
  .strict();

export const SessionPromptEventSchema = z
  .object({
    kind: z.literal("session.prompt"),
    ...envelope,
  })
  .strict();

export const SessionTokensEventSchema = z
  .object({
    kind: z.literal("session.tokens"),
    ...envelope,
    models: z.array(sessionTokenModelSchema).min(1).max(EVENT_MODEL_LIMIT),
  })
  .strict();

export const AgentQuotaEventSchema = z
  .object({
    kind: z.literal("agent.quota"),
    ...envelope,
    // AgentId is deliberately open in the wire contract so a new collector
    // adapter does not require a coordinated @seorak/types release.
    tool: boundedAgent,
    accountRef: accountRef.optional(),
    windows: z
      .array(
        z
          .object({
            windowMinutes: positiveInt,
            usedPercent: z.number().min(0).max(100),
            resetsAt: timestamp,
          })
          .strict(),
      )
      .min(1)
      .max(EVENT_QUOTA_WINDOW_LIMIT),
  })
  .strict();

const hourBucketTimestamp = z
  .iso
  .datetime({ offset: true })
  .max(EVENT_STRING_LIMITS.timestamp)
  .regex(MACHINE_HOUR_BUCKET_PATTERN);

const machineChip = z
  .string()
  .min(1)
  .max(MACHINE_EVENT_LIMITS.chipCharacters)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,127}$/);

const machineArch = z
  .string()
  .min(1)
  .max(MACHINE_EVENT_LIMITS.archCharacters)
  .regex(/^[A-Za-z0-9._-]+$/);

const bucketSeconds = z.number().min(0).max(3600);
const logicalCoresCount = z.number().int().min(1).max(4096);

const machineHardwareSchema = z
  .object({
    chip: machineChip.nullable(),
    physicalCores: positiveInt.nullable(),
    logicalCores: logicalCoresCount,
    memoryBytes: positiveInt,
    platform: z.enum(MACHINE_PLATFORMS).nullable(),
    arch: machineArch.nullable(),
  })
  .strict();

const machineLoadProjectSliceSchema = z
  .object({
    repoId: saltedHash,
    repoLabel: boundedLabel,
    loggedCoreSeconds: nonNegativeNumber,
    unloggedCoreSeconds: nonNegativeNumber,
    peakCores: nonNegativeNumber,
    peakMemoryBytes: nonNegativeInt.nullable(),
    saturatedSeconds: bucketSeconds,
  })
  .strict();

const machineLoadAgentSliceSchema = z
  .object({
    agent: boundedAgent,
    coreSeconds: nonNegativeNumber,
    peakCores: nonNegativeNumber,
  })
  .strict();

const machineSaturationWindowSchema = z
  .object({
    startedAt: timestamp,
    endedAt: timestamp,
    durationSeconds: nonNegativeNumber,
    peakLoad1m: nonNegativeNumber,
    avgLoad1m: nonNegativeNumber,
    peakSwapBytes: nonNegativeInt.nullable(),
    repoIds: z.array(saltedHash).max(MACHINE_EVENT_LIMITS.repoIdsPerSaturationWindow),
    agents: z.array(boundedAgent).max(MACHINE_EVENT_LIMITS.agentsPerSaturationWindow),
  })
  .strict();

export const MachineLoadEventSchema = z
  .object({
    kind: z.literal("machine.load"),
    ...envelope,
    deviceId: boundedId,
    bucket: hourBucketTimestamp,
    hardware: machineHardwareSchema,
    latestLoad1m: nonNegativeNumber.nullable(),
    latestSwapUsedBytes: nonNegativeInt.nullable(),
    observedSeconds: bucketSeconds,
    saturatedSeconds: bucketSeconds,
    peakLoad1m: nonNegativeNumber.nullable(),
    peakAt: timestamp.nullable(),
    peakSwapBytes: nonNegativeInt.nullable(),
    unattributedCoreSeconds: nonNegativeNumber,
    byProject: z
      .array(machineLoadProjectSliceSchema)
      .max(MACHINE_EVENT_LIMITS.projectsPerBucket),
    byAgent: z
      .array(machineLoadAgentSliceSchema)
      .max(MACHINE_EVENT_LIMITS.agentsPerBucket),
    saturationWindows: z
      .array(machineSaturationWindowSchema)
      .max(MACHINE_EVENT_LIMITS.saturationWindowsPerBucket),
  })
  .strict()
  .superRefine((event, ctx) => {
    if (event.saturatedSeconds > event.observedSeconds) {
      ctx.addIssue({ code: "custom", message: "saturatedSeconds exceeds observedSeconds" });
    }
    if (Date.parse(event.bucket) > Date.parse(event.at)) {
      ctx.addIssue({ code: "custom", message: "bucket is after at" });
    }
    for (const window of event.saturationWindows) {
      if (Date.parse(window.startedAt) > Date.parse(window.endedAt)) {
        ctx.addIssue({ code: "custom", message: "saturation window ends before it starts" });
      }
    }
    for (const slice of event.byProject) {
      if (slice.saturatedSeconds > event.observedSeconds) {
        ctx.addIssue({ code: "custom", message: "project saturatedSeconds exceeds observedSeconds" });
      }
    }
  });

export const MachineCommandEventSchema = z
  .object({
    kind: z.literal("machine.command"),
    ...envelope,
    deviceId: boundedId,
    commandRunId: boundedId,
    command: z.string().regex(MACHINE_COMMAND_DESCRIPTOR_PATTERN),
    startedAt: timestamp,
    endedAt: timestamp.nullable(),
    durationSeconds: nonNegativeNumber,
    avgCores: nonNegativeNumber,
    peakCores: nonNegativeNumber,
    peakMemoryBytes: nonNegativeInt.nullable(),
    cpuCores: logicalCoresCount,
    load1mAtStart: nonNegativeNumber.nullable(),
    startedIntoFullMachine: z.boolean(),
    ranDuringSaturation: z.boolean(),
    repoId: saltedHash.nullable(),
    repoLabel: boundedLabel.nullable(),
    joinedSessionId: boundedId.nullable(),
    agent: boundedAgent.nullable(),
  })
  .strict()
  .superRefine((event, ctx) => {
    if (event.agent !== null && event.joinedSessionId === null) {
      ctx.addIssue({ code: "custom", message: "agent without a joined session" });
    }
    if (event.repoLabel !== null && event.repoId === null) {
      ctx.addIssue({ code: "custom", message: "repoLabel without repoId" });
    }
    const carrier = event.joinedSessionId ?? `machine:${event.deviceId}`;
    if (event.sessionId !== carrier) {
      ctx.addIssue({ code: "custom", message: "sessionId is not the joined session or the device carrier" });
    }
    if (event.endedAt !== null && Date.parse(event.endedAt) < Date.parse(event.startedAt)) {
      ctx.addIssue({ code: "custom", message: "endedAt is before startedAt" });
    }
  });

const sessionHygieneSchema = z
  .object({
    diffInspected: z.boolean(),
    testFilesDeleted: nonNegativeInt,
    testCasesDeleted: nonNegativeInt,
    skipsAdded: nonNegativeInt,
    suppressionsAdded: nonNegativeInt,
    editThrashFiles: nonNegativeInt,
    assertionsWeakened: nonNegativeInt.optional().default(0),
    gateFilesModified: nonNegativeInt.optional().default(0),
    emptyCatchesAdded: nonNegativeInt.optional().default(0),
  })
  .strict();

const runVerificationReceiptSchema = z
  .object({
    status: z.enum(RUN_VERIFICATION_STATUSES),
    editCalls: nonNegativeInt,
    verifiedKinds: z.array(z.enum(VERIFICATION_CHECK_KINDS)).max(VERIFICATION_CHECK_KINDS.length),
    verificationRunsTotal: nonNegativeInt,
    verificationRunsPassed: nonNegativeInt,
    lastVerificationPassed: z.boolean().nullable(),
    unverifiedEditsAfterCheck: nonNegativeInt,
    hygiene: sessionHygieneSchema,
  })
  .strict()
  .superRefine((receipt, ctx) => {
    if (receipt.verificationRunsPassed > receipt.verificationRunsTotal) {
      ctx.addIssue({
        code: "custom",
        message: "verificationRunsPassed exceeds verificationRunsTotal",
      });
    }
    if (receipt.unverifiedEditsAfterCheck > receipt.editCalls) {
      ctx.addIssue({
        code: "custom",
        message: "unverifiedEditsAfterCheck exceeds editCalls",
      });
    }
    if (new Set(receipt.verifiedKinds).size !== receipt.verifiedKinds.length) {
      ctx.addIssue({
        code: "custom",
        message: "verifiedKinds contains duplicates",
      });
    }
  });

export const SessionIntegrityEventSchema = z
  .object({
    kind: z.literal("session.integrity"),
    ...envelope,
    repoId: saltedHash,
    repoLabel: boundedLabel,
    receipt: runVerificationReceiptSchema,
    rescuedFromSessionId: boundedId.optional(),
    rescuedFromAgent: boundedAgent.optional(),
    rescuedFilesCount: positiveInt.optional(),
  })
  .strict()
  .superRefine((event, ctx) => {
    const hasSession = event.rescuedFromSessionId !== undefined;
    const hasAgent = event.rescuedFromAgent !== undefined;
    const hasCount = event.rescuedFilesCount !== undefined;
    if (hasSession !== hasAgent || hasSession !== hasCount) {
      ctx.addIssue({
        code: "custom",
        message: "rescue attribution fields must all be present or all absent",
      });
    }
    if (event.rescuedFromSessionId === event.sessionId) {
      ctx.addIssue({
        code: "custom",
        message: "session cannot rescue itself",
      });
    }
  });

export const SessionCompactEventSchema = z
  .object({
    kind: z.literal("session.compact"),
    ...envelope,
    trigger: z.enum(SESSION_COMPACT_TRIGGERS).optional(),
  })
  .strict();

/**
 * Keep the runtime schema inventory compile-exhaustive with SessionEvent.
 * Adding or removing an event kind in events.ts must update this map.
 */
export const SESSION_EVENT_SCHEMAS = {
  "session.start": SessionStartEventSchema,
  "tool.call": ToolCallEventSchema,
  "session.end": SessionEndEventSchema,
  "session.notification": SessionNotificationEventSchema,
  "git.momentum": GitMomentumEventSchema,
  "session.delta": SessionDeltaEventSchema,
  "session.linesurvival": SessionLineSurvivalEventSchema,
  "repo.toolchain": RepoToolchainEventSchema,
  "session.prompt": SessionPromptEventSchema,
  "session.tokens": SessionTokensEventSchema,
  "agent.quota": AgentQuotaEventSchema,
  "session.turn": SessionTurnEventSchema,
  "machine.load": MachineLoadEventSchema,
  "machine.command": MachineCommandEventSchema,
  "session.integrity": SessionIntegrityEventSchema,
  "session.compact": SessionCompactEventSchema,
} as const satisfies Record<SessionEvent["kind"], z.ZodType>;

export const SESSION_EVENT_KINDS = Object.freeze(
  Object.keys(SESSION_EVENT_SCHEMAS) as SessionEvent["kind"][],
);

export const SessionEventSchema = z.discriminatedUnion("kind", [
  SessionStartEventSchema,
  ToolCallEventSchema,
  SessionEndEventSchema,
  SessionNotificationEventSchema,
  GitMomentumEventSchema,
  SessionDeltaEventSchema,
  SessionLineSurvivalEventSchema,
  RepoToolchainEventSchema,
  SessionPromptEventSchema,
  SessionTokensEventSchema,
  AgentQuotaEventSchema,
  SessionTurnEventSchema,
  MachineLoadEventSchema,
  MachineCommandEventSchema,
  SessionIntegrityEventSchema,
  SessionCompactEventSchema,
]);

/**
 * Strict envelope schema for staged server validation. Events remain unknown
 * here so the worker can distinguish a malformed envelope (400) from an invalid
 * event (422) without exposing validation details.
 */
export const EventBatchEnvelopeSchema = z
  .object({
    schemaVersion: z.literal(EVENT_BATCH_SCHEMA_VERSION),
    collectorVersion: z.string().min(1).max(EVENT_STRING_LIMITS.version),
    deviceId: boundedId,
    events: z.array(z.unknown()).max(EVENT_BATCH_EVENT_LIMIT),
  })
  .strict();

/** A machine event names the computer that observed it, and that is the
 *  computer sending the batch. */
export function machineEventMatchesBatchDevice(
  event: SessionEvent,
  batchDeviceId: string,
): boolean {
  return (
    (event.kind !== "machine.load" && event.kind !== "machine.command") ||
    event.deviceId === batchDeviceId
  );
}

export const EventBatchSchema = EventBatchEnvelopeSchema.extend({
  events: z.array(SessionEventSchema).max(EVENT_BATCH_EVENT_LIMIT),
})
  .strict()
  .superRefine((batch, ctx) => {
    for (const event of batch.events) {
      if (!machineEventMatchesBatchDevice(event as SessionEvent, batch.deviceId)) {
        ctx.addIssue({ code: "custom", message: "machine event deviceId differs from the batch deviceId" });
      }
    }
  });

/** Validate without ever turning Zod's paths or rejected values into output. */
export function parseSessionEvent(value: unknown): SessionEvent | null {
  const result = SessionEventSchema.safeParse(value);
  return result.success ? (result.data as SessionEvent) : null;
}

/** Accepts only the current, explicitly versioned wire envelope. */
export function parseEventBatch(value: unknown): EventBatch | null {
  const result = EventBatchSchema.safeParse(value);
  return result.success ? (result.data as EventBatch) : null;
}
