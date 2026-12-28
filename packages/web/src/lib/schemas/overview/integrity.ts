// Deterministic Run Verification Receipts, diff hygiene, cross-agent rescues,
// live file collisions, and subagent tree schemas on OverviewSnapshot.integrity.
import { z } from 'zod';
import {
  RUN_VERIFICATION_STATUSES,
  VERIFICATION_CHECK_KINDS,
} from '@seorak/types';
import type {
  ActiveFileCollision,
  AgentRescueRollup,
  ConcurrentRepoActivity,
  IntegrityReadingSnapshot,
  ProjectIntegrityRollup,
  RunVerificationReceipt,
  SessionHygieneFacts,
  SessionIntegrityRow,
  SubagentTreeSummary,
} from '@seorak/types';

export const sessionHygieneFactsSchema = z.object({
  diffInspected: z.boolean(),
  testFilesDeleted: z.number(),
  testCasesDeleted: z.number(),
  skipsAdded: z.number(),
  suppressionsAdded: z.number(),
  editThrashFiles: z.number(),
  assertionsWeakened: z.number().optional().default(0),
  gateFilesModified: z.number().optional().default(0),
  emptyCatchesAdded: z.number().optional().default(0),
}) as unknown as z.ZodType<SessionHygieneFacts>;

export const runVerificationReceiptSchema: z.ZodType<RunVerificationReceipt> = z.object({
  status: z.enum(RUN_VERIFICATION_STATUSES),
  editCalls: z.number(),
  verifiedKinds: z.array(z.enum(VERIFICATION_CHECK_KINDS)),
  verificationRunsTotal: z.number(),
  verificationRunsPassed: z.number(),
  lastVerificationPassed: z.boolean().nullable(),
  unverifiedEditsAfterCheck: z.number(),
  hygiene: sessionHygieneFactsSchema,
});

export const activeFileCollisionSchema: z.ZodType<ActiveFileCollision> = z.object({
  fileId: z.string(),
  label: z.string().nullable(),
  category: z
    .enum(['source', 'test', 'config', 'styles', 'docs', 'data', 'other'])
    .nullable(),
  repoId: z.string(),
  project: z.string(),
  sessionIds: z.array(z.string()),
  agents: z.array(z.string()),
  sameRootTree: z.boolean(),
});

export const concurrentRepoActivitySchema: z.ZodType<ConcurrentRepoActivity> = z.object({
  repoId: z.string(),
  project: z.string(),
  activeSessions: z.number(),
  agents: z.array(z.string()),
  overlappingFiles: z.number(),
});

export const subagentTreeSummarySchema = z.object({
  rootSessionId: z.string(),
  repoId: z.string(),
  project: z.string(),
  rootAgent: z.string(),
  totalNodes: z.number(),
  activeNodes: z.number(),
  maxDepth: z.number(),
  fanOut: z.number().optional().default(0),
  siblingCollisionRate: z.number().nullable().optional().default(null),
  totalCostUsd: z.number().nullable().optional().default(null),
  evaluatedNodes: z.number().optional().default(0),
  cleanNodes: z.number().optional().default(0),
  cleanRate: z.number().nullable().optional().default(null),
  verifiedNodes: z.number().optional().default(0),
  verifiedRate: z.number().nullable().optional().default(null),
  shipDeterminableNodes: z.number().optional().default(0),
  shippedNodes: z.number().optional().default(0),
  shipRate: z.number().nullable().optional().default(null),
  agents: z.array(z.string()),
  sessionIds: z.array(z.string()),
}) as unknown as z.ZodType<SubagentTreeSummary>;

export const agentRescueRollupSchema: z.ZodType<AgentRescueRollup> = z.object({
  agent: z.string(),
  rescuesPerformed: z.number(),
  rescuesNeeded: z.number(),
  rescuedFiles: z.number(),
});

export const sessionIntegrityRowSchema: z.ZodType<SessionIntegrityRow> = z.object({
  sessionId: z.string(),
  repoId: z.string(),
  project: z.string(),
  agent: z.string(),
  at: z.string(),
  receipt: runVerificationReceiptSchema,
  rescuedFromAgent: z.string().nullable(),
  rescuedFilesCount: z.number(),
});

export const projectIntegrityRollupSchema: z.ZodType<ProjectIntegrityRollup> = z.object({
  sessionsEvaluated: z.number(),
  cleanCount: z.number(),
  staleVerificationCount: z.number(),
  hygieneWarningCount: z.number(),
  unverifiedCount: z.number(),
  rescueCount: z.number(),
});

export const integrityReadingSnapshotSchema = z.object({
  sessionsEvaluated: z.number(),
  cleanCount: z.number(),
  staleVerificationCount: z.number(),
  hygieneWarningCount: z.number(),
  unverifiedCount: z.number(),
  totalUnverifiedEditsAfterCheck: z.number(),
  hygieneTotals: z.object({
    diffInspectedSessions: z.number(),
    testFilesDeleted: z.number(),
    testCasesDeleted: z.number(),
    skipsAdded: z.number(),
    suppressionsAdded: z.number(),
    editThrashFiles: z.number(),
    assertionsWeakened: z.number().optional().default(0),
    gateFilesModified: z.number().optional().default(0),
    emptyCatchesAdded: z.number().optional().default(0),
  }),
  recentReceipts: z.array(sessionIntegrityRowSchema),
  rescues: z.object({
    totalCount: z.number(),
    byAgent: z.array(agentRescueRollupSchema),
  }),
  contention: z.object({
    activeFileCollisions: z.array(activeFileCollisionSchema),
    concurrentRepos: z.array(concurrentRepoActivitySchema),
    subagentTrees: z.array(subagentTreeSummarySchema),
  }),
}) as unknown as z.ZodType<IntegrityReadingSnapshot>;
