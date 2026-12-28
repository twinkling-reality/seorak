import { describe, expect, it } from 'vitest';
import { sessionToSummary, DEFAULT_THRESHOLDS } from '@seorak/types';
import type { SessionState, OverviewSnapshot } from '@seorak/types';
import { overviewSnapshotSchema, sessionSummarySchema, createEmptyOverview } from '../common.js';
import { buildBaselinePerformance } from '../../demo/baseline/performance.js';
// Not on the barrel: the nullable-leaf guard at the bottom needs the element
// schema itself, because that is the level the null lives at.
import { agentDailyPointSchema } from '../overview/agents.js';
import { heavyCommandRunSchema, machineReadingSnapshotSchema } from '../overview/machine.js';

type DeepRequired<T> = T extends readonly (infer Item)[]
  ? DeepRequired<Item>[]
  : T extends object
    ? { [Key in keyof T]-?: DeepRequired<T[Key]> }
    : T;

const deepRequiredWitness: DeepRequired<{ nested: { optional?: string } }> = {
  // @ts-expect-error The parity fixture must reject a missing nested optional.
  nested: {},
};
void deepRequiredWitness;

const PARTIAL = { unpricedTokens: 1, unreadCalls: 1, leftOutSince: '2026-06-06T09:00:00.000Z' };

// Exhaustive contract-parity guard — CONTRACT-SEAM-AUDIT.md F2 / WS2-P1.
//
// The web zod schemas are written `z.object({...}) as unknown as z.ZodType<T>`
// (common.ts). The cast defeats TypeScript's structural check, and z.object()
// runs in default STRIP mode, so any key the worker sends that is NOT declared
// in the schema is silently dropped at parse time with ZERO diagnostics —
// validateResponse (schemas/index.ts) only warns on a parse *failure*, never on
// a successful strip. So a new field added to OverviewSnapshot / SessionSummary
// and populated by the worker renders empty in production with a green CI.
//
// The schema intentionally has a small number of sparse-field and additive-enum
// transforms whose input types diverge from the output contract, so the cast
// alone cannot prove key parity. The durable guard is this round trip.
//
// These tests close the hole: round-trip a FULLY-POPULATED canonical object
// through the real schema and assert NO key is dropped. Add a field upstream and
// forget common.ts → the round-trip loses the key → this fails, turning a silent
// production strip into a red build. The overview fixture is recursively
// required, so new required or optional keys at any depth fail to compile here
// until they are carried.

// Recursively assert every key in `input` survives in `parsed` (the schema did
// not strip it). Walks nested objects + the first element of each non-empty
// array; null / primitive leaves terminate. Reports the full dotted path of any
// dropped key so a failure points straight at the missing common.ts declaration.
function assertNoKeysStripped(input: unknown, parsed: unknown, path = '$'): void {
  if (Array.isArray(input)) {
    if (input.length === 0) return;
    expect(Array.isArray(parsed), `${path} should stay an array`).toBe(true);
    assertNoKeysStripped(input[0], (parsed as unknown[])[0], `${path}[0]`);
    return;
  }
  if (input !== null && typeof input === 'object') {
    expect(
      parsed !== null && typeof parsed === 'object',
      `${path} should stay an object after parse`,
    ).toBe(true);
    for (const key of Object.keys(input)) {
      const childPath = `${path}.${key}`;
      expect(
        Object.prototype.hasOwnProperty.call(parsed as object, key),
        `schema STRIPPED ${childPath} — declare it in common.ts (z.object strip-mode silently drops undeclared keys)`,
      ).toBe(true);
      assertNoKeysStripped(
        (input as Record<string, unknown>)[key],
        (parsed as Record<string, unknown>)[key],
        childPath,
      );
    }
  }
}

describe('contract parity — SessionSummary survives the web schema', () => {
  it('every key sessionToSummary emits round-trips through sessionSummarySchema', () => {
    // A fully-populated canonical session. endedAt + currentTool + awaitingInput
    // are set so all THREE conditional projection keys are exercised
    // (sessionToSummary only emits them when present). `satisfies SessionState`
    // forces every REQUIRED canonical field — a new one fails to compile here until
    // carried. awaitingInput is the live-glanceable optional field the audit's F5
    // names as the canonical drop-risk: it round-trips here or the guard goes red.
    const state = {
      sessionId: 's1',
      startedAt: '2026-06-14T12:00:00.000Z',
      lastEventAt: '2026-06-14T12:30:00.000Z',
      endedAt: '2026-06-14T12:30:00.000Z',
      repoId: 'a'.repeat(64),
      repoLabel: 'seorak',
      agent: 'claude-code',
      member: { memberId: 'member_123', displayName: 'Alex' },
      toolCallCount: 42,
      totalInputTokens: 1000,
      totalOutputTokens: 500,
      totalCacheReadTokens: 200,
      totalCacheWriteTokens: 100,
      totalCostUsd: 1.23,
      currentTool: 'Bash',
      awaitingInput: true,
      status: 'ended',
    } satisfies SessionState;

    // sessionToSummary IS the exact shape the worker serializes to /live + /sessions
    // + overview.live, so its output is the real contract the web schema must not
    // strip. JSON round-trip mirrors the HTTP wire.
    const summary = sessionToSummary(state);
    const wire = JSON.parse(JSON.stringify(summary));
    const parsed = sessionSummarySchema.parse(wire);

    assertNoKeysStripped(summary, parsed);
  });
});

describe('contract parity — OverviewSnapshot survives the web schema', () => {
  it('every declared OverviewSnapshot field round-trips with no silent strip', () => {
    const base = createEmptyOverview(7);
    // Fully populate every array + nullable so each element/leaf schema is
    // exercised (an empty array would never reach its element schema). Built off
    // the honest-empty base then overridden.
    //
    // DA-08/F-05: DeepRequired forces every optional key at every depth into
    // this fixture. A newly added nested optional therefore fails typecheck
    // until the fixture carries it, after which assertNoKeysStripped proves the
    // web schema carries it too.
    const full = {
      ...base,
      notificationAvailability: base.notificationAvailability!,
      performance: buildBaselinePerformance(0, 7),
      live: [
        {
          partial: PARTIAL,
          sessionId: 's1',
          project: 'seorak',
          repoId: 'r1',
          agent: 'claude-code',
          accountRef: 'acct_11111111111111111111111111111111',
          member: { memberId: 'member_123', displayName: 'Alex' },
          parentSessionId: 's0',
          rootSessionId: 's0',
          depth: 1,
          status: 'ended',
          startedAt: '2026-06-14T12:00:00.000Z',
          lastEventAt: '2026-06-14T12:30:00.000Z',
          endedAt: '2026-06-14T12:30:00.000Z',
          elapsedSeconds: 1800,
          toolCallCount: 42,
          currentTool: 'Bash',
          awaitingInput: false,
          tokens: {
            input: 1000,
            output: 500,
            cacheRead: 200,
            cacheWrite: 100,
            total: 1500,
          },
          costUsd: 1.23,
          burnRateUsdPerMin: 0.041,
        },
      ],
      // DA-08: explicit (not via ...base) so the type is InterventionThresholds,
      // not `| undefined`. Required<OverviewSnapshot> needs every optional present.
      thresholds: DEFAULT_THRESHOLDS,
      // Usage-headroom readings — a new optional top-level field; carried here (and
      // declared in common.ts) so the parity guard proves it round-trips.
      //
      // BOTH LEGS are exercised (CODEX-CAPTURE ADR-C15). A fixture carrying only the
      // count leg would let a missing `usedPercent` declaration sail through STRIP mode
      // green while erasing Codex's entire reading on the live path. The fixture must
      // hold every shape the contract can take, or it is not a parity guard.
      usageAllowances: [
        // COUNT leg: a real numerator, no ceiling anyone publishes, so no % can render.
        {
          tool: 'claude-code',
          accountRef: 'acct_11111111111111111111111111111111',
          period: 'rolling-5h',
          consumed: 42000,
          unit: 'tokens',
          allowance: null,
          usedPercent: null,
          resetsAt: null,
          observedAt: null,
          source: 'none',
          coverageComplete: false,
        },
        {
          tool: 'claude-code',
          accountRef: 'acct_11111111111111111111111111111111',
          period: 'weekly',
          consumed: 310000,
          unit: 'tokens',
          allowance: null,
          usedPercent: null,
          resetsAt: null,
          observedAt: null,
          source: 'none',
          coverageComplete: false,
        },
        // RATIO leg: a provider-given percentage and neither term, so no count can
        // render. Complete (it counts ChatGPT too) but observed in the past.
        {
          tool: 'codex',
          accountRef: 'acct_22222222222222222222222222222222',
          period: 'weekly',
          consumed: null,
          unit: null,
          allowance: null,
          usedPercent: 2,
          resetsAt: '2026-07-19T19:24:52.000Z',
          observedAt: '2026-07-13T01:51:31.461Z',
          source: 'provider-auth',
          coverageComplete: true,
        },
      ],
      usage: {
        ...base.usage,
        partial: PARTIAL,
        cost: {
          totalUsd: 12.5,
          sessionsWithCost: 3,
          costPartial: true,
          unpricedModels: [
            { model: 'claude-fable-5', tokensTotal: 3500 },
          ],
          delta: { current: 12.5, previous: 8.0, previousPartial: PARTIAL },
        },
        lines: { added: 540, removed: 120, delta: { current: 540, previous: 300 } },
        dailyTrends: [{ partial: PARTIAL, day: '2026-06-14', sessions: 3, costUsd: 12.5, tokensTotal: 42_000 }],
        projects: [
          {
            partial: PARTIAL,
            project: 'seorak',
            repoId: 'r1',
            // Populated so a schema that forgets to declare `archived` strips it
            // here and fails, rather than shipping a dashboard where archiving a
            // project silently does nothing.
            archived: true,
            sessions: 4,
            sessionsDelta: { current: 4, previous: 3 },
            activeSessions: 1,
            toolCalls: 99,
            tokensTotal: 5000,
            costUsd: 2.1,
            lastEventAt: '2026-06-14T12:00:00.000Z',
            errorRate: 0.05,
            cacheReuseRatio: 0.8,
            shipRate: 0.75,
            oneShotRate: 0.5,
            costDelta: { current: 2.1, previous: 1.4, previousPartial: PARTIAL },
            endReasons: [{ reason: 'clear', count: 5 }],
            stuckness: { rate: 0.25, stuckCount: 1, inFlight: 4, stuckSessionIds: ['s1'] },
            byTool: [{ tool: 'Bash', calls: 40, sessions: 3 }],
            byModel: [{ model: 'claude-opus-4', calls: 3, tokensTotal: 1000, costUsd: 0.5 }],
            byAgent: [],
            hourlyDistribution: [{ dow: 5, hour: 12, sessions: 3 }],
            lineSurvival: {
              rate: 0.82,
              linesAuthored: 540,
              linesSurviving: 443,
              commitsChecked: 10,
              sessionsRated: 4,
              retained: 3,
              overwritten: 1,
              unreachable: 1,
              unknown: 0,
            },
            endReasonsByHour: [{ hour: 12, reasons: [{ reason: 'clear', count: 5 }] }],
            codebaseFiles: [],
            codebaseDirectories: [],
            codebaseRework: [],
            verification: [],
            agentOutcomes: [],
            agentOutcomesUnusable: 0,
            agentModels: [],
            // Was `[]` until 2026-08-17, so the PER-PROJECT element schema was
            // never reached — the comment above about empty arrays applied to
            // this very field. [0] stays fully populated for the strip walk; [1]
            // is an unmeasured day, which is what the local plane actually
            // serves and what the schema used to reject.
            agentDaily: [
              {
                partial: PARTIAL,
                agent: 'claude-code',
                day: '2026-06-14',
                sessions: 2,
                lines: { added: 40, removed: 5 },
                tokensTotal: 61_000,
              },
              {
                partial: PARTIAL,
                agent: 'claude-code',
                day: '2026-06-15',
                sessions: 1,
                lines: null,
                tokensTotal: null,
              },
            ],
            dailyTrends: [],
            agentHourly: [],
            cacheReadTokens: 4000,
            cacheInputTokens: 1000,
            shipped: 3,
            shipDeterminable: 4,
            oneShots: 2,
            oneShotDeterminable: 4,
            toolErrors: 3,
            toolCallsReturned: 60,
            editCalls: 40,
            dirEditsTotal: 35,
            commitsFromSessions: 3,
            lines: {
              added: 400,
              removed: 80,
              priorAdded: 300,
            },
            character: {
              repoShape: { monorepo: false, sizeBand: 'm', ageBand: 'established' },
              packageManager: 'pnpm',
              framework: 'react',
              observedAt: '2026-06-14T12:00:00.000Z',
            },
            workMix: {
              fileLanguageMix: [{ language: 'typescript', editCalls: 40 }],
              branchWorkTypeMix: [{ workType: 'feature', sessions: 3 }],
              fileCategoryMix: [{ category: 'source', editCalls: 35 }],
              peakHour: { dow: 5, hour: 14, sessions: 2 },
              sessionDurationMedianSeconds: 3600,
            },
            interventionFires: 2,
            integrity: {
              sessionsEvaluated: 4,
              cleanCount: 3,
              staleVerificationCount: 1,
              hygieneWarningCount: 0,
              unverifiedCount: 0,
              rescueCount: 1,
            },
          },
        ],
        momentum: [
          {
            repoId: 'r1',
            repoLabel: 'seorak',
            gitContext: 'clean',
            windowDays: 7,
            commits: 12,
            filesTouched: 34,
            linesAdded: 600,
            linesDeleted: 60,
            netLines: 540,
            generatedLinesExcluded: 14632,
          },
        ],
        portfolio: {
          windowDays: 7,
          reposTotal: 2,
          reposMoved: 1,
          reposQuiet: 1,
          repos: [
            {
              repoId: 'r1',
              repoLabel: 'seorak',
              gitContext: 'clean',
              temperature: 'heating',
              quietDays: null,
              commits: 12,
              filesTouched: 34,
              netLines: 540,
              generatedLinesExcluded: 14632,
              baseline: { commits: 5, filesTouched: 18 },
            },
          ],
        },
        cacheReuseRatio: 0.42,
        costPerEdit: 0.03,
      },
      codebase: {
        files: [
          {
            fileId: 'f1',
            label: 'projections.ts',
            edits: 7,
            linesAdded: 80,
            linesRemoved: 12,
            sessions: 2,
            projects: [
              { repoId: 'r1', project: 'seorak', edits: 7, sessions: 2 },
            ],
          },
        ],
        directories: [
          {
            dirId: 'd1',
            label: 'src',
            edits: 12,
            share: 0.6,
            projects: [
              { repoId: 'r1', project: 'seorak', edits: 12, sessions: 3 },
            ],
          },
        ],
        rework: [
          {
            fileId: 'f1',
            label: 'projections.ts',
            sessions: 3,
            edits: 9,
            projects: [
              { repoId: 'r1', project: 'seorak', edits: 9, sessions: 3 },
            ],
          },
        ],
        commitStats: {
          windowDays: 7,
          commits: 12,
          filesTouched: 34,
          linesAdded: 600,
          linesDeleted: 60,
          generatedLinesExcluded: 14632,
          commitsFromSessions: 4,
        },
        filesInPlay: {
          distinctFiles: 2,
          files: [
            {
              fileId: 'f1',
              label: 'projections.ts',
              category: 'source',
              edits: 7,
              lastEditedAt: '2026-06-14T12:00:00.000Z',
              projects: [{ repoId: 'r1', project: 'seorak', edits: 7, sessions: 1 }],
            },
          ],
        },
      },
      outcomes: {
        ...base.outcomes,
        endReasons: [{ reason: 'clear', count: 5 }],
        activeCount: 1,
        endedCount: 5,
        stuckness: { rate: 0.2, stuckCount: 1, inFlight: 5, stuckSessionIds: ['s1'] },
        endReasonsByDay: [{ day: '2026-06-14', reasons: [{ reason: 'clear', count: 5 }] }],
        oneShotRate: 0.5,
        shipRate: 0.75,
        lineSurvival: {
          rate: 0.82,
          linesAuthored: 540,
          linesSurviving: 443,
          commitsChecked: 10,
          sessionsRated: 4,
          retained: 3,
          overwritten: 1,
          unreachable: 1,
          unknown: 0,
        },
        bySession: [
          {
            sessionId: 's1',
            project: 'seorak',
            repoId: 'r1',
            endedAt: '2026-06-14T12:30:00.000Z',
            status: 'overwritten',
          },
        ],
      },
      activity: {
        hourlyDistribution: [{ dow: 5, hour: 12, sessions: 3 }],
        agentHourly: [{ agent: 'claude-code', hour: 12, calls: 40 }],
        endReasonsByHour: [{ hour: 12, reasons: [{ reason: 'clear', count: 5 }] }],
      },
      tools: {
        byTool: [{ tool: 'Bash', calls: 40, sessions: 3 }],
        callStats: { totalCalls: 99, errorRate: 0.076 },
        byModel: [{ model: 'claude-opus-4', calls: 3, tokensTotal: 1000, costUsd: 0.5 }],
        byAgent: [
          {
            partial: PARTIAL,
            agent: 'claude-code',
            sessions: 4,
            activeSessions: 1,
            toolCalls: 99,
            tokensTotal: 5000,
            costUsd: 2.1,
            lines: { added: 400, removed: 80 },
            lastEventAt: '2026-06-14T12:00:00.000Z',
            firstSeenAt: '2026-06-01T12:00:00.000Z',
            capabilities: {
              hasTokens: true,
              hasCacheTokens: true,
              cost: 'estimated',
              toolResult: 'both',
              endReason: true,
              duration: 'measured',
              verification: 'both',
              costScope: 'call',
              usageWindow: 'count',
            },
            erroredPresent: true,
            errorRate: {
              rate: 0.05,
              errored: 3,
              returned: 60,
              calls: 99,
            },
          },
        ],
        agentDaily: [
          {
            partial: PARTIAL,
            agent: 'claude-code',
            day: '2026-06-14',
            sessions: 4,
            lines: { added: 400, removed: 80 },
            tokensTotal: 120_000,
          },
          // An UNMEASURED day: a session started, no carrier reported tokens.
          // Populating every nullable leaf with a value — this fixture's stated
          // goal — can never reach a nullable's null branch, so this second row
          // is what covers it. See the nullable-leaf describe at the bottom.
          {
            partial: PARTIAL,
            agent: 'claude-code',
            day: '2026-06-15',
            sessions: 1,
            lines: null,
            tokensTotal: null,
          },
        ],
        agentModels: [
          {
            partial: PARTIAL,
            agent: 'claude-code',
            model: 'claude-opus-4',
            calls: 3,
            tokensTotal: 1000,
            costUsd: 0.5,
          },
        ],
        // Per-agent OUTCOMES from git — every leg populated, so a schema that forgets any
        // one of them (and would therefore render it empty in production) fails HERE.
        agentOutcomes: [
          {
            agent: 'claude-code',
            linesAuthored: 800,
            linesSurviving: 600,
            survivalRate: 0.75,
            commits: 5,
            sessionsRated: 3,
            ratedCostUsd: 4.2,
            costPerSurvivingLine: 0.007,
            unreachableSessions: 1,
            unknownSessions: 0,
            filesGoneFromTip: 2,
            coverage: {
              linesInCommits: 1000,
              linesAuthored: 800,
              linesOtherAgents: 50,
              linesContested: 30,
              linesUnattributed: 120,
            },
          },
        ],
        agentOutcomesUnusable: 2,
        verification: [{ kind: 'test', passRate: null, runs: 5, passed: 0 }],
      },
      machine: {
        machines: [
          {
            deviceKey: 'dev_1',
            hardware: {
              chip: 'Apple M5 Max',
              physicalCores: 14,
              cpuCores: 18,
              memoryBytes: 68_719_476_736,
            },
            live: {
              observedAt: '2026-06-14T12:30:00.000Z',
              load1m: 24.6,
              swapUsedBytes: 8_589_934_592,
              saturated: true,
            },
            saturation: {
              observedSeconds: 86_400,
              saturatedSeconds: 9_300,
              peakLoad1m: 68.4,
              peakAt: '2026-06-14T03:12:00.000Z',
              peakSwapBytes: 31_997_493_248,
            },
            windows: [
              {
                startedAt: '2026-06-14T01:40:00.000Z',
                endedAt: '2026-06-14T04:15:00.000Z',
                durationSeconds: 9_300,
                peakLoad1m: 68.4,
                avgLoad1m: 34.2,
                peakSwapBytes: 31_997_493_248,
                repoIds: ['r1'],
                agents: ['claude-code'],
                cpuCores: 18,
              },
            ],
            hours: [
              {
                hour: '2026-06-14T02:00:00.000Z',
                cpuCores: 18,
                observedSeconds: 3_600,
                saturatedSeconds: 3_600,
                peakLoad1m: 68.4,
                peakSwapBytes: 31_997_493_248,
              },
            ],
          },
        ],
        byProject: [
          {
            repoId: 'r1',
            project: 'seorak',
            loggedCoreSeconds: 38_400,
            unloggedCoreSeconds: 9_600,
            peakCores: 12.4,
            peakMemoryBytes: 17_179_869_184,
            saturatedSeconds: 7_200,
            heavyCommandCount: 3,
          },
        ],
        byAgent: [
          {
            agent: 'claude-code',
            coreSeconds: 38_400,
            peakCores: 12.4,
            heavyCommandCount: 2,
            startedIntoFullMachineCount: 1,
          },
        ],
        unattributedCoreSeconds: 4_800,
        heavyCommands: [
          {
            commandRunId: 'cmd_1',
            deviceKey: 'dev_1',
            command: 'python3:pytest',
            startedAt: '2026-06-14T02:10:00.000Z',
            endedAt: '2026-06-14T02:32:00.000Z',
            durationSeconds: 1_320,
            avgCores: 6.4,
            peakCores: 8.2,
            peakMemoryBytes: 6_442_450_944,
            cpuCores: 18,
            load1mAtStart: 31.5,
            startedIntoFullMachine: true,
            ranDuringSaturation: true,
            repoId: 'r1',
            project: 'seorak',
            sessionId: 's1',
            agent: 'claude-code',
          },
        ],
      },
      integrity: {
        sessionsEvaluated: 4,
        cleanCount: 2,
        staleVerificationCount: 1,
        hygieneWarningCount: 1,
        unverifiedCount: 0,
        totalUnverifiedEditsAfterCheck: 3,
        hygieneTotals: {
          diffInspectedSessions: 3,
          testFilesDeleted: 0,
          testCasesDeleted: 0,
          skipsAdded: 1,
          suppressionsAdded: 0,
          editThrashFiles: 1,
          assertionsWeakened: 1,
          gateFilesModified: 1,
          emptyCatchesAdded: 1,
        },
        recentReceipts: [
          {
            sessionId: 's1',
            repoId: 'r1',
            project: 'seorak',
            agent: 'claude-code',
            at: '2026-06-14T12:30:00.000Z',
            receipt: {
              status: 'clean',
              editCalls: 6,
              verifiedKinds: ['test', 'typecheck'],
              verificationRunsTotal: 2,
              verificationRunsPassed: 2,
              lastVerificationPassed: true,
              unverifiedEditsAfterCheck: 0,
              hygiene: {
                diffInspected: true,
                testFilesDeleted: 0,
                testCasesDeleted: 0,
                skipsAdded: 0,
                suppressionsAdded: 0,
                editThrashFiles: 0,
                assertionsWeakened: 0,
                gateFilesModified: 0,
                emptyCatchesAdded: 0,
              },
            },
            rescuedFromAgent: 'codex',
            rescuedFilesCount: 2,
          },
        ],
        rescues: {
          totalCount: 1,
          byAgent: [
            {
              agent: 'claude-code',
              rescuesPerformed: 1,
              rescuesNeeded: 0,
              rescuedFiles: 2,
            },
          ],
        },
        contention: {
          activeFileCollisions: [
            {
              fileId: 'f'.repeat(64),
              label: 'overview.ts',
              category: 'source',
              repoId: 'r1',
              project: 'seorak',
              sessionIds: ['s1', 's2'],
              agents: ['claude-code', 'antigravity'],
              sameRootTree: false,
            },
          ],
          concurrentRepos: [
            {
              repoId: 'r1',
              project: 'seorak',
              activeSessions: 2,
              agents: ['claude-code', 'antigravity'],
              overlappingFiles: 1,
            },
          ],
          subagentTrees: [
            {
              rootSessionId: 's0',
              repoId: 'r1',
              project: 'seorak',
              rootAgent: 'antigravity',
              totalNodes: 3,
              activeNodes: 2,
              maxDepth: 1,
              fanOut: 2,
              siblingCollisionRate: 0.5,
              totalCostUsd: 2.5,
              evaluatedNodes: 2,
              cleanNodes: 1,
              cleanRate: 0.5,
              verifiedNodes: 2,
              verifiedRate: 1,
              shipDeterminableNodes: 2,
              shippedNodes: 1,
              shipRate: 0.5,
              agents: ['antigravity'],
              sessionIds: ['s0', 's1', 's2'],
            },
          ],
        },
      },
    } satisfies DeepRequired<OverviewSnapshot>;

    const wire = JSON.parse(JSON.stringify(full));
    const parsed = overviewSnapshotSchema.parse(wire);

    assertNoKeysStripped(full, parsed);
  });
});

describe('usageAllowances degrade element-wise, never the dashboard', () => {
  // A future enum member may cost only that gauge because dropping it cannot
  // fabricate a required measurement. The required array itself remains strict.
  function snapshotWithAllowances(allowances: unknown) {
    const snap = structuredClone(createEmptyOverview(7)) as Record<string, any>;
    snap.usage.totals = { sessions: 12, toolCalls: 340, sessionsDelta: null };
    snap.usageAllowances = allowances;
    return snap;
  }

  const clean = {
    tool: 'claude-code',
    period: 'weekly',
    consumed: 310000,
    unit: 'tokens',
    allowance: null,
    usedPercent: null,
    resetsAt: null,
    observedAt: null,
    source: 'none',
    coverageComplete: false,
  };

  it('one out-of-enum element costs ONLY that gauge; the rest still parse', () => {
    const drifted = snapshotWithAllowances([
      clean,
      { ...clean, tool: 'codex', period: 'daily-from-the-future' },
    ]);
    const parsed: any = overviewSnapshotSchema.parse(drifted);
    // The clean gauge survives, the drifted one is dropped, the dashboard keeps
    // its real worker data instead of the honest-empty fallback.
    expect(parsed.usageAllowances).toEqual([clean]);
    expect(parsed.usage.totals.sessions).toBe(12);
  });

  it('a non-array current usageAllowances field rejects the response', () => {
    const mangled = snapshotWithAllowances('not-an-array');
    expect(overviewSnapshotSchema.safeParse(mangled).success).toBe(false);
  });
});

// A SECOND class of drift, which the key-parity guard above structurally cannot
// catch. That guard asks "is every key carried?" and answers it with a fixture
// that populates every leaf. This one asks "is every declared VALUE DOMAIN
// admitted?" — and for a leaf the contract declares `X | null`, the honest-empty
// null is exactly the value a maximally-populated fixture never supplies.
//
// TypeScript cannot stand in for it. `z.ZodType<T>` is covariant in its output,
// so a schema STRICTER than the contract (`z.number()` where `number | null` is
// declared) is assignable and type-checks clean; only a WRONG type is caught.
// Verified with tsc on 2026-08-17 while fixing the bug below.
//
// The bug this encodes: agentDailyPointSchema required a number for
// `tokensTotal`. The collector's local projection and the worker both emit null
// for a day no carrier measured, so ONE unmeasured day threw
// SchemaValidationError for the WHOLE overview. validateOverview returns nothing
// on throw, so polling.ts never assigned overviewData — every project vanished
// and Settings → Alerts rendered zero per-project rows. Measured on the local
// plane: 13 null leaves, 24 projects lost.
describe('honest-empty nullable leaves are admitted, not rejected', () => {
  it('an unmeasured tokensTotal parses and stays null — never coerced to 0', () => {
    const unmeasured = {
      agent: 'claude-code',
      day: '2026-08-11',
      sessions: 1,
      lines: null,
      tokensTotal: null,
    };
    const parsed = agentDailyPointSchema.parse(unmeasured);
    expect(parsed.tokensTotal).toBeNull();
    // 0 would be a lie: it claims a carrier measured zero tokens that day.
    expect(parsed.tokensTotal).not.toBe(0);
    // A measured zero still round-trips as 0, so the two stay distinguishable.
    expect(agentDailyPointSchema.parse({ ...unmeasured, tokensTotal: 0 }).tokensTotal).toBe(0);
  });

  it('one unmeasured day does not reject the whole overview', () => {
    const snap = structuredClone(createEmptyOverview(7)) as Record<string, any>;
    snap.usage.totals = { sessions: 9, toolCalls: 120, sessionsDelta: null };
    snap.tools.agentDaily = [
      { agent: 'claude-code', day: '2026-08-11', sessions: 1, lines: null, tokensTotal: null },
    ];
    const result = overviewSnapshotSchema.safeParse(snap);
    expect(
      result.success,
      result.success ? '' : JSON.stringify(result.error.issues),
    ).toBe(true);
    // The real regression: the rest of the snapshot survives rather than the
    // dashboard falling back to "no data".
    expect((result as { data: any }).data.usage.totals.sessions).toBe(9);
  });

  it('honest-empty and unmeasured machine nullable leaves parse and stay null', () => {
    const emptyParsed = machineReadingSnapshotSchema.parse(createEmptyOverview(7).machine);
    expect(emptyParsed.machines).toEqual([]);
    expect(emptyParsed.unattributedCoreSeconds).toBeNull();

    const nullableDevice = machineReadingSnapshotSchema.parse({
      machines: [
        {
          deviceKey: 'dev_unmeasured',
          hardware: { chip: null, physicalCores: null, cpuCores: 16, memoryBytes: 34_359_738_368 },
          live: null,
          saturation: {
            observedSeconds: 0,
            saturatedSeconds: 0,
            peakLoad1m: null,
            peakAt: null,
            peakSwapBytes: null,
          },
          windows: [],
          hours: [
            {
              hour: '2026-06-14T03:00:00.000Z',
              cpuCores: 16,
              observedSeconds: 0,
              saturatedSeconds: 0,
              peakLoad1m: null,
              peakSwapBytes: null,
            },
          ],
        },
      ],
      byProject: [],
      byAgent: [],
      unattributedCoreSeconds: null,
      heavyCommands: [],
    });
    expect(nullableDevice.machines[0]!.hardware.chip).toBeNull();
    expect(nullableDevice.machines[0]!.live).toBeNull();
    expect(nullableDevice.machines[0]!.saturation.peakLoad1m).toBeNull();
    expect(nullableDevice.machines[0]!.hours[0]!.peakLoad1m).toBeNull();

    const unloggedInFlightCommand = heavyCommandRunSchema.parse({
      commandRunId: 'cmd_unlogged',
      deviceKey: 'dev_unmeasured',
      command: 'chrome-headless',
      startedAt: '2026-06-14T03:00:00.000Z',
      endedAt: null,
      durationSeconds: 420,
      avgCores: 3.1,
      peakCores: 4.5,
      peakMemoryBytes: null,
      cpuCores: 18,
      load1mAtStart: null,
      startedIntoFullMachine: false,
      ranDuringSaturation: true,
      repoId: null,
      project: null,
      sessionId: null,
      agent: null,
    });
    expect(unloggedInFlightCommand.endedAt).toBeNull();
    expect(unloggedInFlightCommand.peakMemoryBytes).toBeNull();
    expect(unloggedInFlightCommand.load1mAtStart).toBeNull();
    expect(unloggedInFlightCommand.repoId).toBeNull();
    expect(unloggedInFlightCommand.sessionId).toBeNull();
    expect(unloggedInFlightCommand.agent).toBeNull();
  });
});

describe('contract parity — the guard itself has teeth', () => {
  it('assertNoKeysStripped fails when a nested key is dropped', () => {
    const input = { a: 1, nested: { b: 2, c: 3 }, list: [{ d: 4 }] };
    const strippedKey = { a: 1, nested: { b: 2 }, list: [{ d: 4 }] }; // nested.c gone
    expect(() => assertNoKeysStripped(input, strippedKey)).toThrow();

    const strippedInArray = { a: 1, nested: { b: 2, c: 3 }, list: [{}] }; // list[0].d gone
    expect(() => assertNoKeysStripped(input, strippedInArray)).toThrow();
  });
});
